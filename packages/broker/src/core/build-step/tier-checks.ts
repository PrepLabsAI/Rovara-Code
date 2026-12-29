// The lighter flow after each push: for a task whose planning steps were skipped (`flow.skippedSteps`), the checks that stand in for them run on the CURRENT head of its pull requests, read from the code host
// with the merge gate's own read (`readReviewInput`), never from the worker, the agent or a cached copy:
//   - the tier of that head (only up; a head the post-push writer has not tiered, such as a person's own push, is tiered here), and the growth past the level the planning steps were chosen at;
//   - the reviewer floor on a small change (`applyReviewerFloor`), once per head and patch;
//   - a code review of a small change whose head no review step saw (a person's push), on the same patch;
//   - the quick checks by kind (secret scan, tests, dependency source, install link pairs, CI file);
//   - for a change that grew: the stop in plain words (`tierGrowthSentence`), then the code and security reviews of the GROWN tier on the current head, and `recordTierReview` only when both ran and found
//     nothing that must be fixed. A failed or unanswered review is recorded for the head and never asked again for it (no shopping for a clean review); a new push gets a new review.
// The record is written under `flowIs` (the record read), re-applied to the newer record when another writer got in first, so a yes is never lost to a race. It reads the record, never the switch: a task that
// skipped steps owes these checks whether or not the lighter flow is still on.
import { GROWTH_WORDS, OUTSIDE_PLAN_FILES_MAX, change, hostRateLimitRetryAt, promptLocationsOf, when, type FlowQuickCheck, type FlowTierKind, type HostScope, type TransactItem, type WorkflowFlow, type WorkflowSnapshot } from "@agentx/contracts";
import { codeHostForRecord } from "../../plugins/routing.js";
import {
  DOCS_ROUTE_LINES_MAX, TIER_RULES_VERSION, capReasons, higherLevel, raiseTier, tierGrowthPhrase, type TierReason, plannedPathsExceeded, planningLevelOf, recordGrowth, recordTier, recordTierReview, skippedPlanning, tierFromDiff, tierGrowthSentence, tierRank, tierReviewRecorded, type ChangeTier, type TierFile, type TierLevel,
} from "../decisions/change-tier.js";
import { floorOwed, reviewTextOf, withoutTierReviews } from "../decisions/tier-floor-state.js";
import { REVIEW_TIMEOUT_MS, applyReviewerFloor, recordReviewerFloor, type ReviewerFloorResult } from "../decisions/tier-reviewer.js";
import { ASK_AGAIN_TOKEN, REVIEW_RUNS_MAX, askedAgainByItself, failureKindsOf, owedLevelOf, reviewAttempt, type CapLimit } from "../merge/grown-owed.js";
import { baseCommitsOf, boundCommits, readTierInput, seenHeadsOf, unseenCommits, type TierReadTarget, type UnseenCommitsRead } from "../merge/change-tier-read.js";
import { changeRequestRef } from "../merge/host-port.js";
import { inertLine } from "../proof/inert-text.js";
import { SessionStore } from "../sessions/store.js";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import { flowIs } from "../task-flow/flow-guard.js";
import { taskKey } from "../task-flow/keys.js";
import { readTask } from "../task-flow/reads.js";
import type { TaskRecord } from "../task-flow/records.js";
import { namedPaths, ownQuickChecks, quickCheckEntry, withQuickChecks } from "../task-flow/stage-selection.js";
import { iso, log } from "../task-flow/support.js";
import { isOutageOnly, planScopeQuestion, readScopeQuestion, scopeBanner, scopeHolds, withScopeBanner, type ScopeQuestionRecord } from "./scope-question.js";
import { loadWorkflowDocument } from "../../developer/plan-document-reader.js";
import { textReaderOf } from "./plan-input.js";
import { planChangeFilesOf } from "../decisions/plan-risk.js";
import { fileTypeOf } from "../decisions/sensitive-list.js";
import { changeDescription, pushDescription, type DescriptionSink } from "./description-text.js";
import { fileListsOf } from "./repository-coverage.js";
import { logTierStop, noteLevel, noteTierUnavailable, type TierWhere } from "./tier-unavailable.js";
import { DEFERRED, checkingModelOf, runCodeReview, runGrownReviews, tierReviewTask, tierReviewerOf, type CheckingModel, type GrownReviewResult, type TierMeterAnswer, type TierReviewCall, type TierReviewPurpose, type RoleAsks } from "./tier-review-calls.js";
import type { ReplyFormat } from "./review-reply-schemas.js";
import { REVIEWER_CALLS_PER_HEAD_MAX, REVIEWER_CALLS_PER_TASK_MAX, UNREVIEWED_SMALL_LEVEL, grownReviewsOnce, reserveReviewerCall, roleAskMarks, roleReviewKeep } from "./tier-review-budget.js";
import { createHash } from "node:crypto";

/** `deferred`: a review was left for the next pass because this pass had no time left to see its call through (nothing was recorded for it). */
export type TierChecksOutcome = "not_owed" | "checked" | "unavailable" | "deferred";

/** The least time a pass must have left to start a review call that follows another one in the same round (a call the function's end cuts off is paid for and lost; the first call of a pass always starts). */
export const REVIEW_START_MIN_MS = 10_000;
/**
 * OP 1229: how far past the pass's end a review call with the reply format may run. The pass is sized for a 30 s run and ends 10 s before that (`exitMarginMs`, core-host/jobs.ts), inside a function of 60 s (`CORE_BROKER_TIMEOUT_SECONDS`): 40 s
 * are left after it. 25 of them are the call's (a review may then take 45 s from the start of the pass: a slow answer with a format is not cut and paid for twice), and 15 stay for keeping the answer and writing the record. Such a call ends
 * inside the function that asked it, and before the next minute's pass. The first use of a format can take about 90 seconds, longer than any function here: that call is still cut, and asked plain. A call without a format has the time it always had.
 */
export const FORMAT_CALL_PAST_PASS_MS = 25_000;
/** The least time a review call with the reply format is given: with less, the review is asked plain. */
export const FORMAT_CALL_MIN_MS = 15_000;

/** How many times the record is written before the pass gives up (the next pass reads it again). */
const WRITE_ATTEMPTS = 5;

/** The reasons a tier carries that a quick check reads. */
const SECRET_REASONS = new Set(["secret_like_text"]);
const SOURCE_REASONS = new Set(["dependency_source", "registry_source_changed", "package_source_setting"]);

const inert = (text: string, max = 120): string => inertLine(text, max);

/** The old and new install commands or links a change shows, side by side, from the host's patch text: each removed line that holds a link or an install command beside the added one in its place. */
export function installLinkPairs(files: readonly TierFile[]): Array<{ path: string; before: string; after: string }> {
  const LINK = /https?:\/\/|\b(?:curl|wget|pip3? install|npm (?:i|install)|brew install|apt(?:-get)? install|go install|cargo install)\b/iu;
  const pairs: Array<{ path: string; before: string; after: string }> = [];
  for (const file of files) {
    const removed: string[] = [];
    const added: string[] = [];
    for (const line of (file.patch ?? "").split("\n")) {
      if (line.startsWith("-") && !line.startsWith("---") && LINK.test(line)) removed.push(line.slice(1).trim());
      if (line.startsWith("+") && !line.startsWith("+++") && LINK.test(line)) added.push(line.slice(1).trim());
    }
    for (let index = 0; index < Math.max(removed.length, added.length); index += 1) pairs.push({ path: file.path, before: removed[index] ?? "(none)", after: added[index] ?? "(none)" });
  }
  return pairs;
}

/** The quick checks of a head, by the kinds the change touches. A failed one blocks the merge (the caller raises the tier and never writes a review record for the head while it stands); not_run is never a pass. */
function quickChecksOf(input: { kinds: readonly FlowTierKind[]; tier: ChangeTier; head: string; workflow: WorkflowSnapshot; files: readonly TierFile[]; checking: CheckingModel; floorAnswered: boolean; at: string }): FlowQuickCheck[] {
  const at = input.at;
  const head = `head=${input.head}`;
  const reasons = (codes: Set<string>) => input.tier.reasons.filter((reason) => codes.has(reason.code));
  const results = input.workflow.verification?.results ?? [];
  const tests: FlowQuickCheck["outcome"] = results.length === 0 ? "not_run" : results.every((result) => result.status === "PASS") ? "passed" : "failed";
  const model = input.checking.model === undefined ? "the install's model" : `${input.checking.model.provider}/${input.checking.model.modelId}`;
  const entries: FlowQuickCheck[] = [];
  for (const kind of input.kinds) {
    if (kind === "docs") {
      const found = reasons(SECRET_REASONS);
      entries.push(quickCheckEntry({ kind, outcome: found.length > 0 ? "failed" : "passed", at,
        detail: found.length > 0 ? `docs secret scan ${head} found text that looks like a credential in ${inert(found[0]!.path ?? "a file", 80)}` : `docs secret scan ${head} found nothing` }));
    } else if (kind === "code_config") {
      entries.push(quickCheckEntry({ kind, outcome: tests, at, detail: `code_config tests ${tests} ${head}; reviewer ${inert(model, 80)}, same model as the build: ${input.checking.sameModelAsChecked ? "yes" : "no"}` }));
    } else if (kind === "dependency") {
      const source = reasons(SOURCE_REASONS);
      const outcome: FlowQuickCheck["outcome"] = source.length > 0 ? "failed" : tests;
      entries.push(quickCheckEntry({ kind, outcome, at, detail: source.length > 0 ? `dependency source ${head} changed where packages come from (${inert(source[0]!.path ?? "a lock file", 80)})` : `dependency install in the test run ${tests} ${head}` }));
    } else if (kind === "install_link") {
      const pairs = installLinkPairs(input.files).slice(0, 3);
      entries.push(quickCheckEntry({ kind, outcome: pairs.length > 0 ? "passed" : "not_run", at,
        detail: `install_link ${head} ${pairs.length === 0 ? "no command or link was found in the patch" : pairs.map((pair) => `${inert(pair.path, 60)}: old ${inert(pair.before, 100)} | new ${inert(pair.after, 100)}`).join("; ")}` }));
    } else {
      entries.push(quickCheckEntry({ kind, outcome: input.floorAnswered ? "passed" : "not_run", at, detail: `ci_file reviewer questions (secrets and data sent out) ${input.floorAnswered ? "answered" : "not answered"} ${head}` }));
    }
  }
  return entries;
}

/** The tier with a failed quick check: at least standard, with the reason in front (only up). */
function raisedByCheck(tier: ChangeTier, failed: FlowQuickCheck): ChangeTier {
  const level: TierLevel = tierRank(tier.level) >= tierRank("standard") ? tier.level : "standard";
  return { ...tier, level, reasons: [{ code: "quick_check_failed", path: inert((failed.detail ?? "").replace(/^check /u, ""), 200) }, ...tier.reasons].slice(0, 50) };
}

/**
 * The words a commit flagged between checks is named with (DEC 213): the commit's short id, what the rules found and in which file (never the text itself), and for a credential what to do about it. Deterministic: the
 * phrase is the rule's, the path the host's (inert).
 */
export function flaggedCommitLines(flagged: UnseenCommitsRead["flagged"]): TierReason[] {
  const lines: TierReason[] = [];
  for (const entry of flagged) {
    const seenHere = new Set<string>();
    for (const reason of entry.reasons) {
      if (seenHere.has(reason.code) || seenHere.size >= 3) continue;
      seenHere.add(reason.code);
      const phrase = tierGrowthPhrase({ level: "risky", reasons: [{ code: reason.code }] }, (path) => path);
      const where = reason.path === undefined ? "" : ` in ${inert(reason.path, 120)}`;
      const advice = reason.code === "secret_like_text" ? "; rotate that credential: it stays in the branch's history even after a later commit takes it out" : "";
      lines.push({ code: "unseen_commit_flagged", path: `commit ${entry.commit.slice(0, 7)}: ${phrase}${where}${advice}` });
    }
  }
  return lines;
}

/**
 * The head's tier with the versions pushed before it that no check read (DEC 213). Each was scanned on its own diff: a flagged one raises the head to risky (`raiseTier`), named. The head is escalated as not scanned
 * (`unscanned_commits`, risky) only when the walk hit its limit, or a commit could not be scanned (no read, a host that could not answer, a cut list, too many parents). Only up.
 */
export function withUnseenCommits(tier: ChangeTier, unseen: Pick<UnseenCommitsRead, "count" | "capped"> & Partial<Pick<UnseenCommitsRead, "unscanned" | "flagged">>): ChangeTier {
  const flagged = flaggedCommitLines(unseen.flagged ?? []);
  // A read without per-commit results (an older caller) counts every unseen commit as not scanned.
  const unscanned = unseen.unscanned ?? unseen.count;
  let next = tier;
  if (flagged.length > 0) next = raiseTier(next, { ...next, level: "risky", kinds: [], reasons: capReasons(flagged, 20) });
  if (!unseen.capped && unscanned === 0) return next;
  const path = unseen.capped ? "commits pushed between checks, down to none Rovara saw" : `${String(unscanned)} ${unscanned === 1 ? "commit" : "commits"} pushed between checks that Rovara could not read in full`;
  return { ...next, level: "risky", reasons: capReasons([{ code: "unscanned_commits", path }, ...next.reasons], 50) };
}

/**
 * The head's tier with the walk's reasons its recorded tier holds (a head tiered on an earlier pass is not walked again): the commits flagged between checks, and the ones not scanned, so the scope question still
 * names them. Only up.
 */
export function withRecordedUnseen(tier: ChangeTier, recorded: Pick<ChangeTier, "reasons"> | undefined): ChangeTier {
  const carried = (recorded?.reasons ?? []).filter((reason) => reason.code === "unseen_commit_flagged" || reason.code === "unscanned_commits");
  if (carried.length === 0) return tier;
  return { ...tier, level: "risky", reasons: capReasons([...carried, ...tier.reasons.filter((reason) => !carried.some((kept) => kept.code === reason.code && kept.path === reason.path))], 50) };
}

/** The deps the reviewer-call count and the kept answers are written through (`runTierChecks`' `paidStore`). */
const payingDeps = (deps: TaskFlowDeps, paidStore: TaskFlowDeps["store"] | undefined): TaskFlowDeps => (paidStore === undefined ? deps : { ...deps, store: paidStore });

/** The change requests the tier is read from, each with the head the host shows now and the project's own base branch: or why this pass owes nothing ("not_owed": one is not open) or could not read them ("unavailable", logged). */
async function tierTargetsOf(deps: TaskFlowDeps, task: TaskRecord, input: { open: ReadonlyArray<{ repositoryId: string; number: number }>; project: Awaited<ReturnType<TaskFlowDeps["projects"]["revision"]>>; scope: HostScope; where: TierWhere; beforeRequest?: (() => void) | undefined }): Promise<Array<TierReadTarget & { headSha: string; baseBranch?: string }> | "not_owed" | "unavailable"> {
  const { open, project, scope, where, beforeRequest } = input;
  const targets: Array<TierReadTarget & { headSha: string; baseBranch?: string }> = [];
  for (const entry of open) {
    const definition = project?.definition.repositories.find((repository) => repository.name === entry.repositoryId);
    if (definition === undefined) return logTierStop(deps, task, where, { kind: "no_repository", message: "the project's saved version does not name the pull request's repository" });
    const host = codeHostForRecord(deps.codeHosts!, definition);
    beforeRequest?.();
    const remote = await host.getChangeRequest(changeRequestRef(definition.url, entry.number), scope);
    if (remote.state !== "open") return "not_owed";
    // The base branch's history counts as seen only for the project's own base branch: a pull request retargeted at another branch does not make that branch's commits seen.
    const baseBranch = definition.defaultBranch !== undefined && remote.targetBranch === definition.defaultBranch ? definition.defaultBranch : undefined;
    targets.push({ host, repositoryId: entry.repositoryId, repositoryUrl: definition.url, number: entry.number, headSha: remote.headRevision, ...(baseBranch === undefined ? {} : { baseBranch }) });
  }
  return targets;
}

/** One pass of the lighter flow's checks for a task. Never throws for a host or a model that cannot answer: the record then stays as it was (the merge gate refuses what is owed). */
export function runTierChecks(deps: TaskFlowDeps, task: TaskRecord, beforeRequest?: () => void, paidStore?: TaskFlowDeps["store"], endsAt?: number): Promise<TierChecksOutcome> {
  return tierReviewTask.run({ taskId: task.taskId }, () => tierChecksOf(deps, task, beforeRequest, paidStore, endsAt));
}

/**
 * `paidStore`: the store the reviewer-call count and the kept answers are written to. A deployed pass bounds its own store to its time (`aws/core-job-pass.ts`), and a model call outlasts that bound: the answer came back, and
 * every write after it was refused (`PassBudgetExhausted`), so it was never kept and the next pass paid for the same reviews again until the call count stopped them (beta 12-12: two tasks sat for 29 and 58 minutes, then stopped).
 * These few small writes go to the store the pass is built on, so a review that was paid for is kept; the record write after it stays inside the pass and is made by the next one from the kept answer.
 * `endsAt`: when the pass ends (ms since the epoch). The grown tier's two reviews are kept one by one as each returns, and the second one is not started when less than `REVIEW_START_MIN_MS` is left: the next pass asks it.
 */
async function tierChecksOf(deps: TaskFlowDeps, task: TaskRecord, beforeRequest?: () => void, paidStore?: TaskFlowDeps["store"], endsAt?: number): Promise<TierChecksOutcome> {
  const workflow = task.workflow;
  // The lighter flow owes its checks on every head. A task that ran its whole plan owes ONLY the higher level's reviews, and only once it grew (`flow.grewAfterBuild`): TIER-GROWTH-MERGE.
  const lighter = skippedPlanning(workflow?.flow);
  const owedLevel = owedLevelOf(workflow);
  if (workflow === undefined || owesNothing(deps, task, lighter, owedLevel)) return "not_owed";
  const open = (workflow.pullRequests ?? []).filter((entry) => entry.state === "OPEN" || entry.state === "UNKNOWN");
  if (open.length === 0) return "not_owed";
  // A review the task's spending limit stopped waits one fixed time before it is asked again: said before anything is read from the code host, so a waiting task costs no host reads on each pass.
  if (capWaiting(workflow.flow, owedLevel, Date.parse(iso(deps)))) return "not_owed";
  const call = deps.tierReviewCall;
  const scope: HostScope = { orgId: deps.companyId };
  const at = iso(deps);
  // Where a thrown pass stopped (and what the reviews are owed on, once known): its log line and the person's card say so.
  const where: TierWhere = { phase: "start", level: lighter ? undefined : owedLevel };
  try {
    where.phase = "read_host";
    const project = await deps.projects.revision(task.project, task.startingRevision);
    const targets = await tierTargetsOf(deps, task, { open, project, scope, where, beforeRequest });
    if (typeof targets === "string") return targets;
    // L4-EVP: the project's confirmed prompt locations, at the revision the task started on.
    const promptLocations = promptLocationsOf(project?.definition.promptLocations);
    const bound = boundCommits(targets.map((target) => ({ repositoryId: target.repositoryId, headSha: target.headSha, baseCommitSha: workflow.reviewBase?.find((base) => base.repositoryId === target.repositoryId)?.baseCommitSha })));
    const head = bound.headSha;
    if (head === undefined) return logTierStop(deps, task, where, { kind: "no_head", message: "the pull requests' heads are not commit ids a tier can be bound to" });
    where.head = head;
    where.phase = "read_changes";
    // A task that ran its whole plan owes nothing more once the higher level's reviews are on the record for this head.
    if (!lighter && owedLevel !== undefined && tierReviewRecorded(workflow.flow, owedLevel, head)) return "not_owed";
    // The gate's own read of the change at the pinned heads, once: the reviewer is given exactly its patch (the form `readReviewInput` gives), and the tier reads the head facts the same read returned.
    const read = await readTierInput(targets, scope, beforeRequest);
    // OP-ALLREPOS 1226: a change in several repositories is reviewed with the files of every repository it changed, or the host's proof that one is truly empty (`fileListsOf`); a list not known yet is read again, bounded (`filesNotListed`): the tier and its reviews are bound to every head, so they must be of every repository's code.
    if ((await fileListsOf(workflow, read.diff.files, targets, scope, beforeRequest)).unknown.length > 0) return filesNotListed(deps, task, { ...where, level: where.level ?? owedLevel }, workflow.flow, at);
    const input = { ...reviewTextOf(read.diff), diff: read.diff };
    // A head the record has no tier for (a person's push, or one the post-push writer could not read) is tiered here, from the same files.
    const flow = workflow.flow;
    // A reviewer outage holds the head it happened on, not the next ones: the head of the first tier an outage raised.
    const outageOnly = flow?.tier !== undefined && isOutageOnly(flow.tier.reasons);
    const outageHead = [...(flow?.tierHistory ?? []), ...(flow?.tier === undefined ? [] : [flow.tier])].find((tier) => tier.reasons.some((reason) => reason.code === "reviewer_unavailable"))?.headSha;
    const outageElsewhere = outageOnly && outageHead !== head;
    const needsTier = flow?.tier?.headSha !== head || flow.tier.source === "estimate" || outageElsewhere;
    // Versions pushed between two passes (a credential added in one push and taken out in the next leaves a clean final diff): each is scanned on its own diff, and a flagged one, or one that could not be scanned, makes the
    // head risky (only up, so it stays). Walked only when this head is tiered here: a head already tiered keeps what its tier recorded (its walk's reasons are on that tier), and nothing is read again.
    where.phase = "read_commits";
    const unseen = needsTier ? await unseenCommits(targets, seenHeadsOf(workflow), scope, beforeRequest, baseCommitsOf(workflow)) : undefined;
    const headTierOf = (): ChangeTier => {
      const own = tierFromDiff(read.diff, { ...bound, at, head: read.head, ...(promptLocations.length === 0 ? {} : { promptLocations }) });
      return unseen !== undefined ? withUnseenCommits(own, unseen) : withRecordedUnseen(own, flow?.tier?.headSha === head ? flow.tier : undefined);
    };
    const fresh = needsTier ? headTierOf() : undefined;
    // The heads must not have moved while they were read.
    for (const target of targets) {
      beforeRequest?.();
      const again = await target.host.getChangeRequest(changeRequestRef(target.repositoryUrl, target.number), scope);
      if (again.state === "open" && again.headRevision !== target.headSha) return logTierStop(deps, task, where, { kind: "head_moved", message: "the pull request's head moved while it was being read" });
    }
    const planned: TierLevel = planningLevelOf(flow) ?? "small";
    const withTier = (current: WorkflowFlow | undefined): WorkflowFlow | undefined => {
      if (fresh === undefined) return current;
      // A reviewer outage holds the head it happened on, not the next ones: a tier raised by nothing but an outage on another head does not carry over (the new head is asked again).
      const previous = current?.tier;
      if (current !== undefined && previous !== undefined && outageElsewhere && isOutageOnly(previous.reasons)) {
        // The outage's raise is kept in the history (it is what happened on that head); the growth it alone caused does not stand for the new head.
        const { grewAfterBuild: _grew, ...rest } = current;
        void _grew;
        const next: WorkflowFlow = { ...rest, tier: fresh, tierHistory: [...(current.tierHistory ?? []), previous].slice(-20) };
        return tierRank(fresh.level) > tierRank(planned) ? recordGrowth(next, planned, fresh.level, at) : next;
      }
      const recorded = recordTier(current, fresh);
      return tierRank(recorded.tier.level) > tierRank(planned) ? recordGrowth(recorded.flow, planned, recorded.tier.level, at) : recorded.flow;
    };
    // The docs route carries at most 300 changed lines for the WHOLE change (additions plus deletions, against the base), not per document: a change of only documents past that takes the standard flow.
    const docsLines = input.diff.files.reduce((total, file) => total + file.additions + file.deletions, 0);
    const withDocsTotal = (current: WorkflowFlow | undefined): WorkflowFlow | undefined => {
      const tier = current?.tier;
      if (tier === undefined || tier.level !== "small" || tier.headSha !== head || tier.kinds.some((kind) => kind !== "docs") || docsLines <= DOCS_ROUTE_LINES_MAX) return current;
      const recorded = recordTier(current, { ...tier, level: "standard", reasons: [{ code: "docs_large", path: `${String(docsLines)} changed document lines in all` }, ...tier.reasons].slice(0, 50) });
      return tierRank(recorded.tier.level) > tierRank(planned) ? recordGrowth(recorded.flow, planned, recorded.tier.level, at) : recorded.flow;
    };
    // The plan's own files: a code file the plan (or the request and Understand) did not name is at least standard; in a change planned as documents only, it is risky (and so asks the scope question).
    where.phase = "read_plan";
    const plannedFiles = await plannedPathsOf(deps, workflow, task.requestText);
    const docsPlan = docsPlanOf(flow);
    const outside = plannedFiles === undefined ? [] : outsidePlanCodeFiles(plannedFiles, read.diff.files, docsPlan);
    const withPlanScope = (current: WorkflowFlow | undefined): WorkflowFlow | undefined => {
      const tier = current?.tier;
      if (current === undefined || tier === undefined || tier.headSha !== head || outside.length === 0) return current;
      const level: TierLevel = docsPlan ? "risky" : tierRank(tier.level) >= tierRank("standard") ? tier.level : "standard";
      if (tierRank(level) <= tierRank(tier.level) && tier.reasons.some((reason) => reason.code === "outside_plan_code")) return current;
      const recorded = recordTier(current, { ...tier, level: higherLevel(tier.level, level), reasons: [...outside.slice(0, 5).map((path) => ({ code: "outside_plan_code", path: path.slice(0, 200) })), ...tier.reasons].slice(0, 50) });
      return tierRank(recorded.tier.level) > tierRank(planned) ? recordGrowth(recorded.flow, planned, recorded.tier.level, at) : recorded.flow;
    };
    // The lighter flow's other checks (the docs total, the plan's files) are its own; a task that ran its whole plan has only its tier kept up to date for this head.
    // 2.3: on every flow the finished change's unplanned code files are a note (never a block, never a raise by itself): the reviewers and the proof read it. The lighter flow also raises its tier above.
    const withOutsideNote = (current: WorkflowFlow | undefined): WorkflowFlow | undefined => (current === undefined || plannedFiles === undefined ? current : withOutsidePlanFiles(current, outside));
    const tierOf = (current: WorkflowFlow | undefined): WorkflowFlow | undefined => withOutsideNote(lighter ? withPlanScope(withDocsTotal(withTier(current))) : withTier(current));
    let draft = tierOf(flow);
    where.phase = "choose_model";
    const checking = await checkingModelOf(deps, task.workspaceId);
    where.phase = "floor";
    const paying = payingDeps(deps, paidStore);
    // Every reviewer call is counted against the task's spend when the install meters it; a refusal is an unavailable reviewer (fail closed).
    // Every call is also COUNTED, before it is made and whether or not this pass can write its result (`tier-review-budget.ts`): a pass whose result never lands pays again on the next tick, and only a count stops that.
    const meterFor = (purpose: TierReviewPurpose) => async (prompt?: string, format?: ReplyFormat): Promise<TierMeterAnswer> => {
      const room = deps.tierReviewMeter === undefined ? true : await deps.tierReviewMeter({ taskId: task.taskId, purpose, model: checking.model, promptChars: input.patchText.length, ...(prompt === undefined ? {} : { prompt }), ...(format === undefined ? {} : { format }) });
      if (room !== true) return room;
      const reserved = await reserveReviewerCall(paying, { taskId: task.taskId, head });
      if (reserved === "ok") return true;
      if (reserved === "unreadable") return "unavailable";
      log(deps, { event: "tier_review.call_limit", taskId: task.taskId, purpose, limit: reserved, max: reserved === "head" ? REVIEWER_CALLS_PER_HEAD_MAX : REVIEWER_CALLS_PER_TASK_MAX, head });
      return reserved === "task" ? "task_call_limit" : "call_limit";
    };
    // The floor: a small change is put to the one strongest-available reviewer once per head and patch. Without a reviewer wired, nothing is asked and the gate keeps refusing.
    let floor: ReviewerFloorResult | undefined;
    if (lighter && draft?.tier !== undefined && draft.tier.level === "small" && draft.tier.headSha === head && floorOwed(draft, head, input.patchText) && call !== undefined) {
      floor = await applyReviewerFloor({ tier: draft.tier, reviewer: tierReviewerOf({ call, model: checking.model, refused: checking.refused, meter: meterFor("questions") }), files: input.files, patchText: input.patchText });
      draft = recordReviewerFloor(draft, floor, at) ?? draft;
    }
    // A head no review step saw (it is not the head Rovara published for the reviewed code): the small change's one code reviewer reads the same patch the floor was asked about.
    const reviewedHead = open.every((entry) => entry.candidateDigest === workflow.candidate?.digest && targets.some((target) => target.repositoryId === entry.repositoryId && target.headSha === entry.headSha));
    let unreviewed: GrownReviewResult | undefined;
    if (lighter && !reviewedHead && draft?.tier?.level === "small" && call !== undefined && !ownQuickChecks(draft).some((check) => check.detail?.includes(reviewAttempt("small", head)) === true)) {
      // Kept and reused like the grown reviews (its own level word): a pass whose write does not land reads the review it paid for instead of asking again.
      unreviewed = await grownReviewsOnce(paying, { taskId: task.taskId, head, level: UNREVIEWED_SMALL_LEVEL }, () => runCodeReview({ call, model: checking, files: input.files, patchText: input.patchText, meter: (purpose, prompt) => meterFor(purpose)(prompt) }));
    }
    // The quick checks of this head, by kind.
    const tierNow = draft?.tier;
    const floorAnswered = draft?.quickChecks?.some((check) => check.detail?.startsWith(`tier_questions head=${head} `) === true) === true;
    const checks = tierNow === undefined || !lighter ? [] : quickChecksOf({ kinds: tierNow.kinds, tier: tierNow, head, workflow, files: input.diff.files, checking, floorAnswered, at });
    if (unreviewed !== undefined) {
      checks.push(quickCheckEntry({ kind: "code_config", outcome: unreviewed.completed && unreviewed.mustFix === 0 ? "passed" : "failed", at,
        detail: `${reviewAttempt("small", head)} code review of a version no review step saw: ${unreviewed.completed ? `${String(unreviewed.mustFix)} must be fixed` : `did not run (${unreviewed.failure ?? "unknown"})`}` }));
    }
    const withChecks = (current: WorkflowFlow | undefined): WorkflowFlow | undefined => {
      if (current === undefined || checks.length === 0) return current;
      let next = withQuickChecks(current, checks);
      const failed = blockingFailure(next, head);
      if (failed !== undefined && next.tier !== undefined) {
        const recorded = recordTier(next, raisedByCheck(next.tier, failed));
        next = tierRank(recorded.tier.level) > tierRank(planned) ? recordGrowth(recorded.flow, planned, recorded.tier.level, at) : recorded.flow;
      }
      return next;
    };
    draft = withChecks(draft);
    // The grow-after-build stop: the grown tier's reviews on this head, once.
    let grown: { level: TierLevel; result: GrownReviewResult } | undefined;
    let deferred = false;
    let recordedAsks: () => TransactItem[] = () => [];
    const level = draft?.tier?.level;
    const grew = level !== undefined && (tierRank(level) > tierRank(planned) || draft?.grewAfterBuild !== undefined);
    noteLevel(where, level, grew);
    where.phase = "reviews";
    // A review that could not run (an outage, nothing found) is run again on a later pass, once the reviewer is back: it gave no answer, so running it again cannot shop for one. One that ran is not.
    // At most `REVIEW_RUNS_MAX` runs on one head, each a while after the one before (10, 20, 40 minutes...); then only Retry or a new push runs it again.
    const attempted = level !== undefined && reviewAttempted(draft, level, head, Date.parse(at));
    // A failed check of this head (a failed review included) holds it: nothing is asked again for it, and no review record is written while it stands.
    // An install with no reviewer to call (Code's laptop) cannot run them: for a task that ran its whole plan that is recorded for the head, so the person is told and the task never waits on a run that cannot happen.
    if (grew && level !== "small" && draft?.tier?.headSha === head && !tierReviewRecorded(draft, level, head) && !attempted && blockingFailure(draft, head) === undefined && (call !== undefined || !lighter)) {
      // Reviews of this head and level that already RAN and were paid for (a pass whose write of their result did not land) are used as they were, never asked again; a fresh run is kept at once, before the record is written.
      const asks = grownAsksOf(deps, paying, { task, head, level, model: checking.model, endsAt });
      recordedAsks = asks.recorded;
      const result = await grownReviewsOnce(paying, { taskId: task.taskId, head, level }, () => grownReviewsOf({
        call, model: checking, level, files: input.files, patchText: input.patchText, meter: (purpose, prompt, format) => meterFor(purpose)(prompt, format), asks, passed: passedRolesOf(draft, level, head),
        keep: roleReviewKeep(paying, { taskId: task.taskId, head, level }), canStart: timeForAnotherCall(deps, endsAt),
      }, input.diff.files, lighter));
      // Left for the next pass (no time to see the second review through): nothing is recorded for the round, and the review that answered is already kept.
      if (result.failure === DEFERRED) deferred = true; else grown = { level, result };
    }
    const withReview = (current: WorkflowFlow | undefined): WorkflowFlow | undefined => {
      if (current === undefined || grown === undefined) return current;
      // Only up: a review of this head and level that failed (in this pass or another one that ran at the same time) is never overwritten by a clean one, and takes away any review record of the head.
      const failedBefore = ownQuickChecks(current).some((check) => check.outcome === "failed" && check.detail?.includes(reviewAttempt(grown.level, head)) === true && !isOutageEntry(check));
      if (failedBefore) return withoutTierReviews(current, head);
      const passed = grown.result.completed && grown.result.mustFix === 0;
      if (!passed) {
        const earlier = ownQuickChecks(current).find((check) => check.detail?.includes(reviewAttempt(grown.level, head)) === true && isOutageEntry(check));
        // The task's spending limit is not a run of the reviewer: it does not use up the runs (the review is asked again once the limit lets it through).
        const runs = (earlier === undefined ? 0 : runsOf(earlier)) + (grown.result.failure === "cap" ? 0 : 1);
        const noted = withQuickChecks(current, [...rolePassEntries(current, grown.result, grown.level, head, at), quickCheckEntry({ kind: "code_config", outcome: "failed", at,
          detail: `${reviewAttempt(grown.level, head)} ${String(grown.result.findings)} findings, ${String(grown.result.mustFix)} must be fixed${grown.result.completed ? "" : `; did not run (${grown.result.failure ?? "unknown"}); runs=${String(runs)}${limitToken(grown.result)}${askAgainToken(grown.result)}`}` })]);
        return withoutTierReviews(noted, head);
      }
      const noted = withQuickChecks(current, [quickCheckEntry({ kind: "code_config", outcome: passed ? "passed" : "failed", at,
        detail: `${reviewAttempt(grown.level, head)} ${String(grown.result.findings)} findings, ${String(grown.result.mustFix)} must be fixed${grown.result.completed ? "" : `; did not run (${grown.result.failure ?? "unknown"})`}` })]);
      // Only reviews that ran, both, at the grown level, on this head, with nothing to fix, are recorded as the review of that tier.
      return passed ? recordTierReview(noted, { level: grown.level, headSha: head, findings: grown.result.findings, mustFix: grown.result.mustFix, at }) : noted;
    };
    where.phase = "write";
    const headTier = headTierOf();
    const earlierQuestion = await readScopeQuestion(deps, task.taskId);
    let scoped: ReturnType<typeof planScopeQuestion> = { asked: false };
    // Written under the record read, with the scope question in the SAME commit; another writer that got in first gets the same results applied to its record.
    let current: WorkflowSnapshot = workflow;
    let written = false;
    let finalFlow: WorkflowFlow | undefined = flow;
    for (let attempt = 0; attempt < WRITE_ATTEMPTS && !written; attempt += 1) {
      const base = current.flow;
      const tiered = tierOf(base);
      const next = withReview(withChecks(floor === undefined ? tiered : recordReviewerFloor(tiered, floor, at) ?? tiered));
      finalFlow = next ?? base;
      scoped = finalFlow === undefined ? { asked: false } : planScopeQuestion(attempt === 0 ? earlierQuestion : await readScopeQuestion(deps, task.taskId), task, {
        flow: finalFlow, headTier, files: read.diff.files, head, at,
        reviewsDown: finalFlow.tier !== undefined && finalFlow.tier.headSha === head && tierRank(finalFlow.tier.level) > tierRank(planned) && !tierReviewRecorded(finalFlow, finalFlow.tier.level, head)
          && ownQuickChecks(finalFlow).some((check) => isOutageEntry(check) && check.detail?.includes(reviewAttempt(finalFlow!.tier!.level, head)) === true),
      });
      const flowChanged = next !== undefined && JSON.stringify(next) !== JSON.stringify(base);
      // The round goes on the record with its marks taken away: an answer it could not read is counted here, once, and the next run asks for a new one.
      const asked = grown === undefined ? [] : recordedAsks();
      if (!flowChanged && scoped.item === undefined && asked.length === 0) { written = true; break; }
      written = await deps.store.transact([
        ...(flowChanged ? [{ kind: "update" as const, key: taskKey(task.taskId), ops: [change.set(["workflow", "flow"], JSON.parse(JSON.stringify(next)) as never)], condition: when.and(when.notExists("closedAt"), flowIs(base)) }] : []),
        ...(scoped.item === undefined ? [] : [scoped.item]), ...asked,
      ]).then((result) => result.applied).catch(() => false);
      if (!written) {
        const again = await readTask(deps, task.taskId);
        if (again?.workflow === undefined || again.closedAt !== undefined) break;
        current = again.workflow;
      }
    }
    if (!written) return logTierStop(deps, task, where, { kind: "record_busy", message: "the task's record kept changing under the write (or the task closed)" });
    where.phase = "notice";
    // A small change that grew to risky: the scope question (from the head's own deterministic reasons), the banner on the pull request, and the notice, once per question.
    if (finalFlow !== undefined && scoped.question !== undefined) await scopeNotice(deps, task, { flow: finalFlow, question: scoped.question, asked: scoped.asked, at, targets });
    // The person is told what grew, once per head and level (the review's own record says whether it passed).
    if (grown !== undefined && draft?.tier !== undefined) await growthNotice(deps, task, { tier: draft.tier, lighter, grown, head, at });
    logDone(deps, task, { level: draft?.tier?.level, floor, grown, reviewer: call === undefined ? "missing" : "wired" });
    return deferred ? "deferred" : "checked";
  } catch (error) {
    if (hostRateLimitRetryAt(error) !== undefined) throw error;
    await noteTierUnavailable(deps, task, where, error);
    return "unavailable";
  }
}

/** Whether a pass that ends at `endsAt` has the time to start another review call (`REVIEW_START_MIN_MS`); a pass with no end known always has. */
const timeForAnotherCall = (deps: Pick<TaskFlowDeps, "now">, endsAt: number | undefined) => (): boolean => endsAt === undefined || endsAt - (deps.now?.() ?? new Date()).getTime() >= REVIEW_START_MIN_MS;

/**
 * OP 1229: what the grown tier's two reviews are asked with: the mark of each review's ask (`roleAskMarks`, kept in the store a paid answer is kept in), the time a call with the reply format has in this pass (none for a model that takes no
 * format, or whose format is paused now, `tierReviewTakesFormat`: it is asked as it always was, with the time it always had), and the log line of an answer that could not be read.
 */
export function grownAsksOf(deps: Pick<TaskFlowDeps, "tierReviewTakesFormat" | "now" | "log" | "companyId">, paying: Pick<TaskFlowDeps, "store" | "companyId" | "now">, at: { task: Pick<TaskRecord, "taskId">; head: string; level: TierLevel; model: CheckingModel["model"]; endsAt: number | undefined }): RoleAsks & { recorded: () => TransactItem[] } {
  return {
    ...roleAskMarks(paying, { taskId: at.task.taskId, head: at.head, level: at.level }),
    formatWindowMs: async () => {
      if (await deps.tierReviewTakesFormat?.(at.model, { now: true }).catch(() => false) !== true) return undefined;
      const left = (at.endsAt ?? Number.POSITIVE_INFINITY) + FORMAT_CALL_PAST_PASS_MS - (deps.now?.() ?? new Date()).getTime();
      return left < FORMAT_CALL_MIN_MS ? undefined : Math.min(REVIEW_TIMEOUT_MS, left);
    },
    onUnreadable: (role, note) => { log(deps, { event: "tier_review.unreadable", taskId: at.task.taskId, purpose: role, level: at.level, head: at.head, ...note }); },
  };
}

/** The pass's one line of what it did: the floor, the grown reviews, and whether a reviewer is wired. */
function logDone(deps: TaskFlowDeps, task: TaskRecord, done: { level: TierLevel | undefined; floor: ReviewerFloorResult | undefined; grown: { result: GrownReviewResult } | undefined; reviewer: "missing" | "wired" }): void {
  const { floor, grown } = done;
  log(deps, { event: "tier_checks.done", taskId: task.taskId, level: done.level, floor: floor === undefined ? "not_asked" : floor.answered === true ? (floor.raised ? "yes" : "no") : "failed_closed", grown: grown === undefined ? "none" : grown.result.completed ? "ran" : "did_not_run", ...failureOf(grown?.result), reviewer: done.reviewer });
}

/** The kind of failure a review that did not run says (`cap`, `unavailable`, `refused`, ...), for the pass's log line: nothing when it ran or was not asked. */
const failureOf = (result: GrownReviewResult | undefined): { failure?: string } => (result === undefined || result.completed ? {} : { failure: result.failure ?? "unknown" });

/** The banner at the top of the pull request description (only a description Rovara wrote and nobody edited since) and the person's notice, once per question. Best effort: the question itself is already recorded. */
async function scopeNotice(deps: TaskFlowDeps, task: TaskRecord, input: { flow: WorkflowFlow; question: ScopeQuestionRecord; asked: boolean; at: string; targets: ReadonlyArray<TierReadTarget & { headSha: string }> }): Promise<void> {
  try {
    const { question, asked } = input;
    const banner = scopeBanner(question, scopeHolds(input.flow, question));
    for (const target of input.targets) {
      const sink: DescriptionSink = {
        host: target.host, store: deps.store, companyId: deps.companyId, workspaceId: task.workspaceId, repositoryId: target.repositoryId, number: target.number,
        ref: changeRequestRef(target.repositoryUrl, target.number), scope: { orgId: deps.companyId }, now: () => (deps.now?.() ?? new Date()).getTime(),
      };
      const record = await changeDescription(sink, (now) => {
        const body = withScopeBanner(now.body, banner);
        return body === now.body ? undefined : { body };
      });
      if (record?.textOwedAt !== undefined) await pushDescription(sink);
    }
    if (asked && task.sessionId !== undefined) {
      const text = question.kind === "couldnt_check"
        ? "Rovara could not check this change, so it stays a draft. Retry the check from the task page, or stop the task."
        : `This grew from small to risky. It also changed ${question.area}: ${question.files.map((file) => `${file.path} (+${String(file.additions)} -${String(file.deletions)})`).join(", ")}. It stays a draft: keep these files, remove them, or stop the task on the task page.`;
      const eventId = `evt_${createHash("sha256").update(`scope-question\u0000${task.taskId}\u0000${String(question.version)}`).digest("hex").slice(0, 24)}`;
      await new SessionStore(deps.store).appendEvent(deps.companyId, task.sessionId, { eventId, at: input.at, type: "status", actor: { kind: "system" }, text });
    }
  } catch (error) {
    log(deps, { event: "tier_checks.scope_notice_failed", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" });
  }
}

/** Whether the task was planned as documents only (the first estimate's kinds are all documents). */
export function docsPlanOf(flow: WorkflowFlow | undefined): boolean {
  const firstEstimate = [...(flow?.tierHistory ?? []), ...(flow?.tier === undefined ? [] : [flow.tier])].find((tier) => tier.source === "estimate");
  return firstEstimate !== undefined && firstEstimate.kinds.length > 0 && firstEstimate.kinds.every((kind) => kind === "docs");
}

/** A planned path in the workspace's own form: `repo/<name>/src/a.ts` is the repository `<name>`'s file `src/a.ts`. A name that starts with a dot is a tool's folder (`repo/.github/ci.yml`), never a repository's. */
const PLANNED_IN_REPOSITORY = /^repo\/(?!\.)([^/]+)\/(.+)$/u;
/** The name a changed file's repository goes by in the plan (`org/name` and `name` are the same repository). */
const repositoryNameOf = (repository: string | undefined): string | undefined => {
  const name = repository?.split("/").at(-1);
  return name === undefined || name === "" ? undefined : name;
};
/** A planned entry with a wildcard, as a pattern over a repository's own paths: `*` stays inside one folder, `**` crosses folders, `?` is one character. Nothing but wildcards and slashes is no pattern (it would cover everything). */
function globOf(entry: string): RegExp | undefined {
  if (!/[*?]/u.test(entry) || !/[^*?/]/u.test(entry)) return undefined;
  const source = entry.replace(/[.+^${}()|[\]\\]/gu, "\\$&").replace(/\*\*\/|\*\*|\*|\?/gu, (token) => (token === "**/" ? "(?:.*/)?" : token === "**" ? ".*" : token === "*" ? "[^/]*" : "[^/]"));
  return new RegExp(`^${source}$`, "u");
}

/**
 * The code files a change touched that the plan did not name (never a document, never a test beside a planned file unless the task was planned as documents only). Each file is compared with the plan's files OF ITS OWN REPOSITORY:
 * a plan path `repo/<name>/src/a.ts` is the file `src/a.ts` of repository `<name>` (the diff's paths are the repository's own), and it never covers the same path in another repository. A plan path with no repository covers a file only
 * when the change is in one repository (it cannot say which one it means in several). A planned folder (a trailing `/`) covers what is under it, and a planned pattern (`src/**` + `/*.ts`) what it matches.
 */
export function outsidePlanCodeFiles(plannedFiles: readonly string[], files: ReadonlyArray<{ path: string; previousPath?: string | undefined; repository?: string | undefined }>, docsPlan: boolean): string[] {
  const several = new Set(files.flatMap((file) => repositoryNameOf(file.repository) ?? [])).size > 1;
  const entries = plannedFiles.map((entry) => { const found = PLANNED_IN_REPOSITORY.exec(entry.replaceAll("\\", "/")); return found === null ? { path: entry } : { repository: found[1]!, path: found[2]! }; });
  const outside: string[] = [];
  for (const file of files) {
    const name = repositoryNameOf(file.repository);
    const mine = entries.filter((entry) => (entry.repository === undefined ? !several : name === undefined ? !several : entry.repository === name)).map((entry) => entry.path);
    const patterns = mine.flatMap((entry) => globOf(entry) ?? []);
    const planned = [...mine.filter((entry) => globOf(entry) === undefined), ...(patterns.some((pattern) => pattern.test(file.path)) ? [file.path] : [])];
    for (const path of plannedPathsExceeded(planned, [file])) {
      if (path === file.path && fileTypeOf(path) !== "prose" && !(!docsPlan && testOfPlannedFile(path, planned)) && !outside.includes(path)) outside.push(path);
    }
  }
  return outside;
}

/** The flow with the unplanned files as the note the reviewers and the proof read (bounded; the field is left out when there are none). Unchanged when it already says the same. */
export function withOutsidePlanFiles(current: WorkflowFlow | undefined, outside: readonly string[]): WorkflowFlow | undefined {
  const names = outside.slice(0, OUTSIDE_PLAN_FILES_MAX).map((path) => path.slice(0, 200));
  const had = current?.outsidePlanFiles ?? [];
  if (names.length === had.length && names.every((name, index) => name === had[index])) return current;
  const { outsidePlanFiles: _old, ...rest } = current ?? { rulesVersion: TIER_RULES_VERSION };
  void _old;
  return names.length === 0 ? (current === undefined ? undefined : rest) : { ...rest, outsidePlanFiles: names };
}

/**
 * The unplanned code files of a build that has just finished, read from the worker's own diff, before any pull request exists (so the reviewers and the first pull request description already carry the note).
 * Undefined when the plan or the diff cannot be read: then nothing is said (the note is never guessed).
 */
export async function outsidePlanFilesOfBuild(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot, read: { files: ReadonlyArray<{ path: string; previousPath?: string | undefined; repository?: string | undefined }> } | undefined): Promise<string[] | undefined> {
  if (read === undefined) return undefined;
  const plannedFiles = await plannedPathsOf(deps, workflow, task.requestText);
  return plannedFiles === undefined ? undefined : outsidePlanCodeFiles(plannedFiles, read.files, docsPlanOf(workflow.flow));
}

/** The workflow with the unplanned-files note of a build that has just finished (see `outsidePlanFilesOfBuild`); the workflow itself when nothing can be said. Never blocks. */
export async function withBuildOutsidePlanNote(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot, read: Parameters<typeof outsidePlanFilesOfBuild>[3]): Promise<WorkflowSnapshot> {
  const unplanned = await outsidePlanFilesOfBuild(deps, task, workflow, read);
  const flow = unplanned === undefined ? undefined : withOutsidePlanFiles(workflow.flow, unplanned);
  return flow === undefined ? workflow : { ...workflow, flow };
}

/**
 * The files the plan changes, as its approval card lists them (`planChangeFilesOf`: `filesChanged`, else what the plan's claims and work items change, never what it keeps or only cites), each with the `repo/<name>/` folder of its repository
 * kept, and the files the request and Understand's reading name. Undefined: the plan cannot be read (nothing is judged by it). A plan's cited evidence and every path its prose mentions are NOT planned files.
 */
export async function plannedPathsOf(deps: TaskFlowDeps, workflow: WorkflowSnapshot, requestText: string | undefined): Promise<string[] | undefined> {
  const artifact = workflow.artifacts.filter((entry) => entry.type === "plan").at(-1);
  if (artifact === undefined) return undefined;
  const loaded = await loadWorkflowDocument(textReaderOf(deps.artifacts), artifact, {}).catch(() => undefined);
  if (loaded === undefined) return undefined;
  return [...new Set([...planChangeFilesOf(loaded, true), ...namedPaths(requestText, workflow.intent?.assessment)])];
}

/** The grown tier's two reviews, or the fixed result when this install has no reviewer to call (Code's laptop): recorded for the head, so the person is told and the task never waits on a run that cannot happen. */
export async function grownReviewsOf(input: Omit<Parameters<typeof runGrownReviews>[0], "call"> & { call: TierReviewCall | undefined }, files: readonly TierFile[], lighter: boolean): Promise<GrownReviewResult> {
  const { call, ...rest } = input;
  if (call === undefined) return { completed: false, findings: 0, mustFix: 0, failure: "no_reviewer" };
  // For a task that ran its whole plan (the lighter flow keeps what it did): a file the host listed with no patch (binary, or over the host's size) would be put to the reviewers as nothing: a clean answer about nothing is not a review of it.
  if (!lighter && files.some((file) => file.patch === undefined && !(file.status === "renamed" && file.additions + file.deletions === 0))) return { completed: false, findings: 0, mustFix: 0, failure: "too_large" };
  return runGrownReviews({ ...rest, call });
}

/** Nothing is owed or nothing can be done: the task is closed, there is no code host to read, or it ran its whole plan and never grew. */
const owesNothing = (deps: TaskFlowDeps, task: TaskRecord, lighter: boolean, owedLevel: TierLevel | undefined): boolean => task.closedAt !== undefined || (!lighter && owedLevel === undefined) || deps.codeHosts === undefined;

/** The error of a pass that read a change in several repositories and found one repository's file list not known yet (the host listed none and its head is not shown to hold its base's tree). */
class FilesNotListedError extends Error { constructor() { super("the code host has listed no file for a repository the change is in"); this.name = "FilesNotListed"; } }

/**
 * A repository's file list is not known yet: nothing is judged, and the pass answers "unavailable". For a head whose reviews are owed at a level it is recorded as one run of them that could not run, by the same limit and the same wait as
 * any other outage of the reviews (`reviewAttempted`: a run is counted at most once per wait, then at most `REVIEW_RUNS_MAX`), so the task reaches the existing "needs you" end and Retry; a lighter flow that owes no level has no such record (as for
 * any stop of it), and its press refuses by itself while the list is not known (`tierGate`).
 */
async function filesNotListed(deps: TaskFlowDeps, task: TaskRecord, where: TierWhere, flow: WorkflowFlow | undefined, at: string): Promise<"unavailable"> {
  const waiting = where.level === undefined || where.head === undefined || reviewAttempted(flow, where.level, where.head, Date.parse(at));
  if (waiting) return logTierStop(deps, task, where, { kind: "no_files", message: "the code host has listed no file for a repository the change is in" });
  await noteTierUnavailable(deps, task, where, new FilesNotListedError());
  return "unavailable";
}

/** Whether the grown review of this level on the head the record holds was stopped by the task's spending limit and its fixed wait has not passed. */
function capWaiting(flow: WorkflowFlow | undefined, level: TierLevel | undefined, nowMs: number): boolean {
  const head = flow?.tier?.headSha;
  return head !== undefined && level !== undefined && ownQuickChecks(flow).some((check) => check.detail?.includes(reviewAttempt(level, head)) === true && isOutageEntry(check) && failureKindsOf(check.detail).every((kind) => kind === "cap") && nowMs - Date.parse(check.at) < REVIEW_RERUN_WAIT_MS);
}

const rolePassDetail = (level: TierLevel, head: string, role: string) => `review-role level=${level} head=${head} role=${role} passed`;

/** The reviews of this level that already passed on this head (one of the two did not complete last time): not asked, and not paid for, again. */
function passedRolesOf(flow: WorkflowFlow | undefined, level: TierLevel, head: string): Array<"code_review" | "security_review"> {
  return (["code_review", "security_review"] as const).filter((role) => ownQuickChecks(flow).some((check) => check.outcome === "passed" && check.detail?.includes(rolePassDetail(level, head, role)) === true));
}

/** The record of each review that completed with nothing to fix in a round that did not complete as a whole. */
function rolePassEntries(flow: WorkflowFlow, result: GrownReviewResult, level: TierLevel, head: string, at: string): FlowQuickCheck[] {
  const already = new Set(passedRolesOf(flow, level, head));
  return (["code_review", "security_review"] as const).filter((role) => result.roles?.[role]?.completed === true && result.roles[role].mustFix === 0 && !already.has(role))
    .map((role) => quickCheckEntry({ kind: "code_config", outcome: "passed", at, detail: rolePassDetail(level, head, role) }));
}

/**
 * Whether the grown review of this level and head has been asked and is not to be asked again now. A review that could not run (an outage, nothing found) is run again on a later pass, once the reviewer is back: it gave no
 * answer, so running it again cannot shop for one. So is one whose answer could not be read and can hold no must-fix (OP 1229). One that ran is not. At most `REVIEW_RUNS_MAX` runs on one head, each a while after the one before (10, 20, 40 minutes...); then only Retry or a new push runs it again. A
 * spending-limit stop is asked again, for free (nothing is called while the limit holds), with no count: the person has been told, and the review runs once the limit lets it through.
 */
function reviewAttempted(flow: WorkflowFlow | undefined, level: TierLevel, head: string, nowMs: number): boolean {
  return ownQuickChecks(flow).some((check) => {
    if (check.detail?.includes(reviewAttempt(level, head)) !== true) return false;
    if (!isOutageEntry(check)) return true;
    const runs = runsOf(check);
    const capOnly = failureKindsOf(check.detail ?? "").every((kind) => kind === "cap");
    // A spending-limit stop is asked again after the one fixed wait (it never grows with the runs: nothing was run), an outage after a wait that doubles.
    return (!capOnly && runs >= REVIEW_RUNS_MAX) || nowMs - Date.parse(check.at) < REVIEW_RERUN_WAIT_MS * (capOnly ? 1 : 2 ** Math.min(runs - 1, 5));
  });
}

/** The separate `limit=` token of an attempt's detail: whose limit (or which unreadable spend) stopped the reviews. Only for a stop by a limit; the failure kind stays `cap`, so an older build reads the record as it always did. */
const limitToken = (result: GrownReviewResult): string => (result.failure === "cap" && result.capLimit !== undefined ? `; limit=${result.capLimit}` : "");

/** The separate token of an attempt whose answer could not be read and may be asked again by itself (`ASK_AGAIN_TOKEN`). */
const askAgainToken = (result: GrownReviewResult): string => (result.askAgain === true ? `; ${ASK_AGAIN_TOKEN}` : "");

/** The words of a stop for the person's status line, one per cause. */
const stopWords: Readonly<Record<CapLimit, string>> = {
  task: "The task's spending limit", project: "The project's per-task spending limit", day: "The company's spending limit for today",
  spend_unknown: "Not being able to work out what has been spent", no_room: "The task having no spending room left (or its room not being readable)", room_short: "What is left of the task's spending limit being less than the reviews could cost",
};

/** What the grown reviews found, in one sentence for the person. Several causes at once: the one the card names (`grown-owed.ts` `afterAttempt`, in its order). */
export function growthOutcome(level: TierLevel, result: GrownReviewResult): string {
  if (result.mustFix > 0) return `The ${level} reviews found ${String(result.mustFix)} things that must be fixed before it can merge.`;
  if (result.completed) return `The ${level} reviews ran on the current version and found nothing that must be fixed.`;
  const kinds = result.failure?.split(", ") ?? [];
  if (kinds.includes("task_call_limit")) return `Rovara has already asked the reviewer as many times as it will for this task by itself, so the ${level} reviews were not run. Retry the reviews to let it ask again, send the change back to coding, or close the task.`;
  if (kinds.includes("call_limit")) return `Rovara has already asked the reviewer as many times as it will for this version, so the ${level} reviews were not run again. It can't be merged until a new version is reviewed.`;
  if (kinds.includes("malformed") && !kinds.includes("unsupported")) return `The reviewer's answer could not be read, so it can't be merged until the ${level} reviews have run.`;
  return result.failure === "cap" ? `${stopWords[result.capLimit ?? "task"]} stopped the ${level} reviews, so it can't be merged until they have run.` : `The ${level} reviews could not run, so it can't be merged until a new version is reviewed.`;
}

/** The person is told what grew and what the reviews found, once per head and level (a status line of the session). Best effort. */
async function growthNotice(deps: TaskFlowDeps, task: TaskRecord, input: { tier: ChangeTier; lighter: boolean; grown: { level: TierLevel; result: GrownReviewResult }; head: string; at: string }): Promise<void> {
  if (task.sessionId === undefined) return;
  const sentence = input.lighter ? tierGrowthSentence(input.tier, (path) => inertLine(path, 80)) : GROWTH_WORDS.running(input.grown.level);
  const eventId = `evt_${createHash("sha256").update(`tier-growth\u0000${task.taskId}\u0000${input.grown.level}\u0000${input.head}`).digest("hex").slice(0, 24)}`;
  await new SessionStore(deps.store).appendEvent(deps.companyId as never, task.sessionId as never, { eventId, at: input.at, type: "status", actor: { kind: "system" }, text: `${sentence} ${growthOutcome(input.grown.level, input.grown.result)}` })
    .catch((error: unknown) => log(deps, { event: "tier_checks.notice_not_written", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" }));
}

/** A grown review that could not run (an outage, or an answer that could not be read and can hold no must-fix: `askedAgainByItself`) and found nothing that must be fixed: it holds nothing by itself, and is run again. */
export function isOutageEntry(check: FlowQuickCheck): boolean {
  const detail = check.detail ?? "";
  return check.outcome === "failed" && /\breview level=/u.test(detail) && askedAgainByItself(detail) && /\b0 must be fixed/u.test(detail);
}

/** A failed check of this head that blocks it: every failed own entry except an outage of a review (which is run again). */
function blockingFailure(flow: WorkflowFlow | undefined, head: string): FlowQuickCheck | undefined {
  return ownQuickChecks(flow).find((check) => check.outcome === "failed" && (check.detail ?? "").includes(`head=${head}`) && !isOutageEntry(check));
}

/** The extensions of test code (a shell script, a JSON or YAML file named like a test is not one). */
const TEST_EXTENSIONS = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|rb|java|kt|kts|rs|cs|swift|php|scala|ex|exs|c|cc|cpp|h|hpp)$/u;
const TEST_FOLDERS = new Set(["tests", "test", "__tests__", "spec"]);
/** The usual buckets inside a tests folder (`tests/unit/...`). */
const TEST_BUCKETS = new Set(["unit", "integration", "e2e", "functional"]);
/** The usual source folders a tests folder mirrors (`src/a.ts` is tested by `tests/a.test.ts`). */
const SOURCE_FOLDERS = new Set(["src", "lib", "app"]);

/**
 * Whether a file is the test of a CODE file the plan names: test code (`*.test.*`, `*.spec.*`, `*_test.*`, `test_*`, with a code extension) with the planned file's name, either beside it, or in the tests
 * folder of the same package at the mirrored path (`src/a.ts` and `tests/a.test.ts`, `tests/unit/a.test.ts` or `tests/src/a.test.ts`; `packages/ui/src/a.ts` and `packages/ui/test/a.test.ts`). Never for a
 * planned document. A lock file a planned manifest changes is covered already (`plannedPathsExceeded`).
 */
export function testOfPlannedFile(path: string, planned: readonly string[]): boolean {
  if (!TEST_EXTENSIONS.test(path)) return false;
  const parts = path.split("/");
  const name = parts.at(-1) ?? "";
  const folder = parts.slice(0, -1);
  const isTest = /(?:^test_|[._-](?:test|spec)\.[A-Za-z0-9]+$)/u.test(name);
  const match = /^(?:test_)?(.+?)(?:[._-](?:test|spec))?\.[A-Za-z0-9]+$/u.exec(name);
  if (!isTest || match === null) return false;
  const stem = match[1]!;
  return planned.some((entry) => {
    if (fileTypeOf(entry) !== "code") return false;
    const plannedParts = entry.split("/");
    if ((plannedParts.at(-1) ?? "").replace(/\.[A-Za-z0-9]+$/u, "") !== stem) return false;
    const plannedFolder = plannedParts.slice(0, -1);
    if (plannedFolder.join("/") === folder.join("/")) return true;
    const at = folder.findIndex((part) => TEST_FOLDERS.has(part));
    if (at < 0) return false;
    const root = folder.slice(0, at);
    let rest = folder.slice(at + 1);
    if (rest.length > 0 && TEST_BUCKETS.has(rest[0]!)) rest = rest.slice(1);
    // The same package: the tests folder sits where the planned file's package starts.
    if (root.some((part, index) => plannedFolder[index] !== part)) return false;
    let remainder = plannedFolder.slice(root.length);
    if (remainder.length > 0 && SOURCE_FOLDERS.has(remainder[0]!) && rest[0] !== remainder[0]) remainder = remainder.slice(1);
    return rest.join("/") === remainder.join("/");
  });
}

/** The wait before the second run of a review that could not run on one head (doubling after it; the number of runs is `REVIEW_RUNS_MAX`). */
const REVIEW_RERUN_WAIT_MS = 10 * 60_000;

/** The runs an outage entry counts (an entry from before the count was kept is one run). */
function runsOf(check: FlowQuickCheck): number {
  const found = /\bruns=(\d+)/u.exec(check.detail ?? "");
  return found === null ? 1 : Number(found[1]);
}

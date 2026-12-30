import { prepareLinesOf, setupFailureOf, setupPullRequestLineOf } from "../setup-agent/recheck-rows.js";
import { modelPickContext, picksOfTask } from "../task-flow/model-picks.js";
import { VISION_NOT_RUN_REASON, modelPickLines as modelPickLinesOf } from "@agentx/contracts";
import { workspaceKeys } from "../task-flow/workspace-location.js";
// Lane L12: the files the checked code changes, for the pull request's description and the risk it shows.
//
// THE RULE (L12 review H3): a list the WORKER reports is never believed. The worker saves `workspace.diff` with each run, and nothing checks that it names what the commit holds; a worker that omits a
// sensitive file would lower the risk. So:
//   - the worker's list is kept only as "reported by the worker, not checked" (`reportedChangedFiles`) and shown as such;
//   - the risk and the description's list come from the CODE HOST, after the push: the files changed between the pull request's base and the pushed, checked head (`verifyPublishedChanges`);
//   - without a verified list the risk is HIGH (`riskUntilVerified`), never lower, and says why.
import { createHash } from "node:crypto";
import { change, hostRateLimitRetryAt, promptLocationsOf, readSetupOutcomeOrUnfinished, when, type ChangeRequestFile, type CodeHost, type HostScope, type SetupFailureView, type WorkflowSnapshot } from "@agentx/contracts";
import { codeHostForRecord } from "../../plugins/routing.js";
import { flowIs } from "../task-flow/flow-guard.js";
import { boundCommits, readHeadFacts, tierFilesOfRead } from "../merge/change-tier-read.js";
import { changeRequestRef, readChangeRequestFiles } from "../merge/host-port.js";
import { recordGrowth, recordTier, tierFromDiff, type DocumentFacts, type HeadFacts, type TierFile } from "../decisions/change-tier.js";
import { changedFilesFromHostFiles, parseChangedFiles } from "../proof/changed-files.js";
import { recomputeRisk, type ChangedFilesRead, type LessonsUsedSection, type PullRequestBodyContext } from "../proof/pull-request-body.js";
import { linearIssueKeyOfBindings } from "../proof/linear-close.js";
import type { ProofRow } from "../proof/proof-table.js";
import { pullRequestEnded, taskHasEnded } from "../proof/review-owed.js";
import { proofParts } from "../proof/proof-section.js";
import { acceptedByOf } from "../task-flow/finding-accept.js";
import { overrideContext, readOverrideLines } from "../task-flow/overrides.js";
import { workflowPullRequestBody } from "../proof/workflow-pull-request-body.js";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import { workspaceOperations } from "../task-flow/reads.js";
import { taskKey } from "../task-flow/keys.js";
import type { TaskRecord } from "../task-flow/records.js";
import { iso, log } from "../task-flow/support.js";
import { strengthenTestsAfterReview } from "./test-strengthening.js";
import { approvedCodingPlan } from "./plan-input.js"; import { lateChecksAfterEnd, proofWithKeptTestRules, reviewClockOf, runTestReviews, TEST_REVIEW_GIVE_UP_MS, testReviewsKey, testReviewsState, type TestReviewRunInput, type TestReviewRunOutcome } from "./test-review-run.js"; import { REVIEW_CONTEXT_FILE_MAX_CHARS, type HeadFileReader } from "./test-review-context.js"; import { kindReviewsOwed, runKindReviews } from "./kind-review-run.js"; import { visionReviewsState } from "./vision-review.js"; import { OWED_REVIEW_KINDS, anyReviewHeld, anyReviewOwed, endHeldTestReviews, testReviewHeldOf, type OwedReviewKind } from "./owed-reviews.js";
import { flagUnplannedMocks, mockFactsOf, mockPrLines } from "../plan/plan-setup.js";
import { evalSetupNeededLine } from "../setup-agent/eval-wrapper-card.js";
import { bodyWithKeptLines, changeDescription, keepTextSource, pushDescription, type DescriptionSink } from "./description-text.js"; import { followDecision, followMarkAfter, followMarksOf, pendingOf, proofReadingOf, type FollowMark, type ProofReading } from "./description-source.js"; import { pullRequestRecordOf } from "./records.js";
import { commandText } from "../proof/documented-command-text.js";
import { setupReachedOf, type DocumentedCommandSetup } from "../proof/documented-commands.js";
import { environmentOfPins } from "../environment/derive.js";
import { environmentRepositoriesOf } from "../environment/store.js";

export const WORKSPACE_DIFF_ARTIFACT = "workspace.diff";
const DIFF_READ_MAX_BYTES = 210_000;
/** The reason a risk carries while the changed files have not been read from the code host. */
export const RISK_UNVERIFIED_REASON = "Rovara has not yet checked which files changed against the code host.";

/** The row a worker's artifact is recorded under (`callbacks.ts` writes it; the key is the flow's own scheme). */
export const artifactRowKey = (workspace: { pk: string }, operationId: string, name: string) => ({ pk: workspace.pk, sk: `ARTIFACT#${operationId}#${name}` });
export { verifiedFilesKey, verifiedChangedFiles } from "./verified-files.js";
import { planOfTask, proofOfTaskInputs, watchedProofInputs } from "./proof-inputs.js";
import { watchUnavailable } from "../read-unavailable.js";
import { lookOfRow, verifiedFilesKey, verifiedReadOfRow, type VerifiedLook } from "./verified-files.js";
import { emptyListIsTrue, everyChangedRepositoryHasPullRequest, fileListsOf, isSeveralRepositories, VERIFIED_FILES_KEPT_MAX, verifiedReadCovers } from "./repository-coverage.js";

/** Where the diff of ONE pull request is kept at the moment it was published (`recordPublishedDiff`), for the code with this digest. */
export const publishedDiffKey = (workspace: { pk: string }, candidateDigest: string, repositoryId: string) => ({ pk: workspace.pk, sk: `PUBLISHED_DIFF#${candidateDigest}#${repositoryId}` });

/** The most characters one published diff is kept at (a larger diff is not kept: the sweep reads it from the host instead). Documents-only changes, the case it exists for, are far below it. */
export const PUBLISHED_DIFF_MAX_CHARS = 150_000;

/** The facts of `readHeadFacts` as plain data, so they can be kept. */
interface KeptFacts { documents: Array<[string, DocumentFacts]>; instructionImports: string[]; links: string[]; submodules: string[]; unchecked: string[]; importsKnown?: boolean; docsSite?: boolean }

/** What a publication read from the code host about one pull request, bound to the head commit it read. Trusted exactly as far as the host's own `/files` read is: it IS that read, made at publish time. */
interface PublishedDiff { headSha: string; complete: boolean; files: ChangeRequestFile[]; facts: KeptFacts }

const keptFactsOf = (facts: HeadFacts): KeptFacts => ({
  documents: [...(facts.documents ?? new Map<string, DocumentFacts>())], instructionImports: [...(facts.instructionImports ?? [])], links: [...(facts.links ?? [])], submodules: [...(facts.submodules ?? [])], unchecked: [...(facts.unchecked ?? [])],
  ...(facts.importsKnown === undefined ? {} : { importsKnown: facts.importsKnown }), ...(facts.docsSite === undefined ? {} : { docsSite: facts.docsSite }),
});

/** The facts of several pull requests as one `HeadFacts`: a path kept unknown by any of them stays unknown (a missing answer is never "fine"). */
const headFactsOfKept = (kept: readonly KeptFacts[]): HeadFacts => ({
  documents: new Map(kept.flatMap((entry) => entry.documents)), instructionImports: new Set(kept.flatMap((entry) => entry.instructionImports)), links: new Set(kept.flatMap((entry) => entry.links)),
  submodules: new Set(kept.flatMap((entry) => entry.submodules)), unchecked: new Set(kept.flatMap((entry) => entry.unchecked)),
  ...(kept.some((entry) => entry.importsKnown === false) ? { importsKnown: false } : kept.some((entry) => entry.importsKnown === true) ? { importsKnown: true } : {}),
  ...(kept.some((entry) => entry.docsSite === true) ? { docsSite: true } : kept.some((entry) => entry.docsSite === false) ? { docsSite: false } : {}),
});

const stringsOf = (value: unknown): string[] | undefined => Array.isArray(value) && value.every((entry) => typeof entry === "string") ? value : undefined;

/** The diff kept for a pull request, only when it is for exactly this candidate and the head the workflow recorded (a pull request that moved is not what was read). Any row that does not read as whole is no row. */
async function publishedDiffOf(deps: Pick<TaskFlowDeps, "store">, workspace: { pk: string }, candidateDigest: string, pullRequest: { repositoryId: string; number: number; headSha?: string | undefined }): Promise<PublishedDiff | undefined> {
  if (pullRequest.headSha === undefined) return undefined;
  const row = await deps.store.get(publishedDiffKey(workspace, candidateDigest, pullRequest.repositoryId)).catch(() => undefined);
  if (row === undefined || row["candidateDigest"] !== candidateDigest || row["headSha"] !== pullRequest.headSha || row["number"] !== pullRequest.number || typeof row["complete"] !== "boolean" || !Array.isArray(row["files"])) return undefined;
  const facts = row["facts"] as Record<string, unknown> | null | undefined;
  const documents = facts?.["documents"];
  const [instructionImports, links, submodules, unchecked] = [stringsOf(facts?.["instructionImports"]), stringsOf(facts?.["links"]), stringsOf(facts?.["submodules"]), stringsOf(facts?.["unchecked"])];
  if (facts === undefined || facts === null || !Array.isArray(documents) || instructionImports === undefined || links === undefined || submodules === undefined || unchecked === undefined) return undefined;
  return {
    headSha: pullRequest.headSha, complete: row["complete"], files: row["files"] as ChangeRequestFile[],
    facts: { documents: documents as KeptFacts["documents"], instructionImports, links, submodules, unchecked, ...(typeof facts["importsKnown"] === "boolean" ? { importsKnown: facts["importsKnown"] } : {}), ...(typeof facts["docsSite"] === "boolean" ? { docsSite: facts["docsSite"] } : {}) },
  };
}

/** The kept diffs of the pull requests, only when EVERY one has its own for this candidate and its recorded head (a part of the change from a kept diff and a part from the host is never mixed). */
async function publishedDiffsOf(deps: Pick<TaskFlowDeps, "store">, workspace: { pk: string }, candidateDigest: string, pullRequests: ReadonlyArray<{ repositoryId: string; number: number; headSha?: string | undefined }>): Promise<Map<string, PublishedDiff> | undefined> {
  const published = new Map<string, PublishedDiff>();
  for (const pullRequest of pullRequests) {
    const kept = await publishedDiffOf(deps, workspace, candidateDigest, pullRequest);
    if (kept !== undefined) published.set(pullRequest.repositoryId, kept);
  }
  return published.size === pullRequests.length ? published : undefined;
}

/**
 * The files one pull request changes: the kept diff when there is one, else the host's own list. Either way the head the host shows NOW must be the head Rovara recorded and checked (one request a pull request): a kept diff is
 * of the recorded head, and a pull request someone pushed to since is not that code.
 */
async function pullRequestFilesOf(deps: TaskFlowDeps, input: { host: CodeHost; url: string; pullRequest: { number: number; headSha?: string | undefined }; kept: PublishedDiff | undefined; beforeRequest?: (() => void) | undefined }): Promise<{ files: ChangeRequestFile[]; complete: boolean } | "not_open" | "head_moved"> {
  const { host, url, pullRequest, kept, beforeRequest } = input;
  const ref = changeRequestRef(url, pullRequest.number);
  beforeRequest?.();
  const remote = await host.getChangeRequest(ref, { orgId: deps.companyId });
  if (remote.state !== "open") return "not_open";
  if (remote.headRevision !== pullRequest.headSha) return "head_moved";
  return kept !== undefined ? { files: kept.files, complete: kept.complete } : readChangeRequestFiles(host, ref, { orgId: deps.companyId }, beforeRequest, pullRequest.headSha);
}

/** What the host knows of the code at the heads (the text of the documents, what the instruction files import, symbolic links), then each head read again: the tier is for the code Rovara checked, so a head that moved while they were read answers `head_moved`. */
async function headFactsRead(deps: TaskFlowDeps, targets: Parameters<typeof readHeadFacts>[0], files: readonly TierFile[], beforeRequest?: () => void): Promise<HeadFacts | "head_moved"> {
  const facts = await readHeadFacts(targets, files, { orgId: deps.companyId }, beforeRequest);
  for (const target of targets) {
    beforeRequest?.();
    const again = await target.host.getChangeRequest(changeRequestRef(target.repositoryUrl, target.number), { orgId: deps.companyId });
    if (again.state === "open" && again.headRevision !== target.headSha) return "head_moved";
  }
  return facts;
}

/** The most files the kept list holds (the description is made from the whole list, so a kept list this long may have been cut). */
export { VERIFIED_FILES_KEPT_MAX };

/** The "Lessons used" section of a description on an install with no lessons: it says so, so the section is there and a reader knows why it is empty. */
export const NO_LESSONS_USED: LessonsUsedSection = { count: 0, taskUrl: "", entries: [], none: true };

/**
 * The "Lessons used" section of the description of the task's pull request in one repository. An install with no lessons says so (`NO_LESSONS_USED`); one with lessons asks them (`TaskFlowDeps.lessonsUsed`), which
 * counts what the task was given and names it only where the repository's readers may read it. A failure is no section: a description never waits on, or fails because of, lessons.
 */
export async function lessonsUsedOf(deps: Pick<TaskFlowDeps, "lessonsUsed">, task: { taskId: string; project: string; startingRevision: number }, repositoryId: string): Promise<LessonsUsedSection | undefined> {
  if (deps.lessonsUsed === undefined) return NO_LESSONS_USED;
  try { return await deps.lessonsUsed(task, repositoryId); } catch { return undefined; }
}

/** The workflow with its risk judged for the code, from the files the CODE HOST gave; with none (`undefined`) the risk is high and says why. */
export function riskFromFiles(workflow: WorkflowSnapshot, verified: ChangedFilesRead | undefined): WorkflowSnapshot {
  const judged = recomputeRisk(workflow, verified, {});
  if (verified !== undefined || judged.risk === undefined) return judged;
  return { ...judged, risk: { ...judged.risk, level: "high", reasons: [RISK_UNVERIFIED_REASON, ...judged.risk.reasons.filter((reason) => reason !== RISK_UNVERIFIED_REASON)].slice(0, 8) } };
}

/** What the worker reported it changed (its `workspace.diff`), NOT checked: shown as such and never used for the risk. Never throws. */
export async function reportedChangedFiles(deps: Pick<TaskFlowDeps, "store" | "artifacts" | "companyId">, workspaceId: string): Promise<ChangedFilesRead | undefined> {
  if (deps.artifacts === undefined) return undefined;
  try {
    const finished = (await workspaceOperations(deps, workspaceId)).filter((operation) => operation.status === "SUCCEEDED" && (operation.workflowMode === "IMPLEMENT" || operation.workflowMode === "CHECKS")).reverse();
    const location = await workspaceKeys(deps, workspaceId);
    for (const operation of finished) {
      const row = await deps.store.get(artifactRowKey(location.workspaceKey, operation.id, WORKSPACE_DIFF_ARTIFACT));
      if (row === undefined || typeof row["objectKey"] !== "string" || typeof row["sha256"] !== "string") continue;
      const bytes = await deps.artifacts.get(row["objectKey"], DIFF_READ_MAX_BYTES);
      if (bytes === undefined || createHash("sha256").update(bytes).digest("hex") !== row["sha256"]) continue;
      return parseChangedFiles(new TextDecoder().decode(bytes));
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * What the worker's diff says it changed, for the plan-checked test changes, and whether that is the whole diff. Never throws and never reports "nothing" for a diff it could not read: an oversized, cut, missing or
 * digest-failing diff is `{ files: [], complete: false }`, so the caller can tell the difference. Undefined only when no artifact reader is wired (a host that cannot read diffs at all). It stops at the newest
 * saved diff: an older run's diff is never read in its place.
 */
export async function reportedDiffRead(deps: Pick<TaskFlowDeps, "store" | "artifacts" | "companyId">, workspaceId: string): Promise<ChangedFilesRead | undefined> {
  if (deps.artifacts === undefined) return undefined;
  const unreadable = { files: [], complete: false };
  try {
    const finished = (await workspaceOperations(deps, workspaceId)).filter((operation) => operation.status === "SUCCEEDED" && (operation.workflowMode === "IMPLEMENT" || operation.workflowMode === "CHECKS")).reverse();
    const location = await workspaceKeys(deps, workspaceId);
    for (const operation of finished) {
      const row = await deps.store.get(artifactRowKey(location.workspaceKey, operation.id, WORKSPACE_DIFF_ARTIFACT));
      // A rerun of the checks saves no diff, so it is passed over; a coding run whose diff was not saved stops here (its code is not what an older run's diff shows).
      if (row === undefined || typeof row["objectKey"] !== "string" || typeof row["sha256"] !== "string") { if (operation.workflowMode === "CHECKS") continue; return unreadable; }
      const bytes = await deps.artifacts.get(row["objectKey"], DIFF_READ_MAX_BYTES);
      if (bytes === undefined || createHash("sha256").update(bytes).digest("hex") !== row["sha256"]) return unreadable;
      return parseChangedFiles(new TextDecoder().decode(bytes));
    }
  } catch {
    return unreadable;
  }
  return unreadable;
}

/**
 * The files one change request changes between its base and its head, as the code host reports them (`changedFiles`), in the shape the risk rules read. The host's counts are kept; the flags the risk rules
 * read from the diff (a removed or skipped test, a changed test command, a route) come from the patch the host gave for the file, when it gave one. `complete` is false when the host's list was cut or a file had a path that cannot be listed.
 */
export async function hostChangedFiles(host: CodeHost, input: { repositoryId: string; repositoryUrl: string; number: number; scope: HostScope; beforeRequest?: (() => void) | undefined }): Promise<ChangedFilesRead> {
  const read = await readChangeRequestFiles(host, changeRequestRef(input.repositoryUrl, input.number), input.scope, input.beforeRequest);
  return changedFilesFromHostFiles(input.repositoryId, read.files, read.complete);
}

export type VerifyOutcome = "verified" | "already" | "not_applicable" | "unavailable";

/**
 * What a bounded pass gives the verification for the reviews of Rovara's own tests (`runTestReviews`): the store it is built on (a review's writes go there, so a paid answer is kept), when it ends (a review is not started too late),
 * and a note that a review is still owed and waits for a later pass (the caller reads the row again soon). All absent where the pass has no time bound.
 */
export interface VerifyPassOptions {
  paidStore?: TaskFlowDeps["store"] | undefined; endsAt?: number | undefined; onReviewWaiting?: (() => void) | undefined;
  /** E2E-C r2 alarm 1: this pass asked a review and kept its answer (a model call spent the pass's time), so the caller reads the row again soon to commit what the answer changed. */
  onReviewAsked?: (() => void) | undefined;
  /** Batch TR: a review was not started because the pass's time left could not cover its call (its estimate from its prompt), so the review pass gives the task the first claim at the start of its next pass. */
  onReviewNeedsTime?: (() => void) | undefined;
  /**
   * Lane R (E2E-C r3): the reviews of Rovara's own tests are asked in a pass of their own (`test-review-pass.ts`, the `test-reviews` job), never here. Set by the merge job: a review this code may still owe is never
   * started; the task is put on that pass's due list (this callback), and the job reads only the answers kept. Absent (the publication): the reviews are asked here, as before.
   */
  reviewsOwed?: (() => Promise<void>) | undefined;
}

/**
 * The code was verified before: `"already"` after the owed work of a verified row is done (a review still owed, the strengthening round, a description still owed), or `undefined` when there is no row to rely on, which is read as before.
 * OP-ALLREPOS 1226: a row kept from only some of the change's repositories (an earlier release verified it while the others had no pull request yet) is no row: the reviews judged on it are dropped with it and the list is read again
 * (`"unavailable"` when the drop did not land: the next pass tries again, and nothing is read as final meanwhile).
 */
async function alreadyVerified(deps: TaskFlowDeps, task: TaskRecord, input: { workflow: WorkflowSnapshot; candidate: { digest: string }; location: Awaited<ReturnType<typeof workspaceKeys>>; beforeRequest?: (() => void) | undefined; pass: VerifyPassOptions }): Promise<VerifyOutcome | undefined> {
  const { workflow, candidate, location, beforeRequest, pass } = input;
  const kept = await deps.store.get(verifiedFilesKey(location.workspaceKey, candidate.digest));
  if (kept === undefined) return undefined;
  if (keptRowIsHalf(workflow, kept)) return await droppedHalfReviews(deps, location.workspaceKey, candidate.digest) ? undefined : unavailable(deps, task, "half_row_not_dropped");
  await clearEndMark(deps, { key: verifiedFilesKey(location.workspaceKey, candidate.digest), kept });
  // The proof is gathered ONCE for the pass: the look at the reviews owed, the follow of the texts and the retry of a text read the same inputs (`proofLookOf`), each dropped where the pass writes something the proof reads.
  const look = proofLookOf(deps, task, { workflow, candidate, kept });
  // Rung 1: a review of Rovara's own test still owed for this code (none was asked at publish) is asked now, with the files the publication kept; Lane R: by the review pass, when this is the merge job.
  await owedReviewsOfVerified(deps, task, { workflow, candidate, kept, location, beforeRequest, pass }, look);
  // P6 (C9): a requirement the settled review said the test does not check starts the builder's one strengthening round (never more than once a task; `test-strengthening.ts`).
  if ((await strengthenTestsAfterReview(deps, task, { workspaceKey: location.workspaceKey, candidateDigest: candidate.digest, proof: async () => (await look.inputs()).proof, files: keptReadOf(kept) })).started) look.drop();
  // A description that could not be written last time (the pass's request allowance ran out, a code host that did not answer) is asked again, a few times: the list and the risk are already kept, only the words are owed.
  await retryDescriptions(deps, task, { workflow, candidate, kept: await followProofInTexts(deps, task, { workflow, candidate, kept, location, pass, look }), location, beforeRequest, look });
  return "already";
}

/**
 * Reads the changed files of the task's pull requests from the code host and judges the risk from them, once for the code the pull requests hold. Only when every pull request is open, holds the checked candidate, and the
 * host shows the very head Rovara recorded (a pull request that moved is not what was checked). It then records the risk, keeps the verified list, and brings each pull request's description up to date (only a description nobody
 * edited since Rovara wrote it). `beforeRequest` is the caller's read allowance. Never throws for a host that cannot answer: the risk then stays high.
 */
export async function verifyPublishedChanges(deps: TaskFlowDeps, task: TaskRecord, beforeRequest?: () => void, pass: VerifyPassOptions = {}): Promise<VerifyOutcome> {
  const workflow = task.workflow;
  const candidate = workflow?.candidate;
  if (workflow === undefined || workflow.definitionVersion !== "1.1.0" || candidate === undefined || deps.codeHosts === undefined || task.closedAt !== undefined) return "not_applicable";
  const pullRequests = workflow.pullRequests ?? [];
  const notOpen = await unlessAllOpen(deps, task, { workflow, candidate: { digest: candidate.digest }, beforeRequest });
  if (notOpen !== undefined) return notOpen;
  const location = await workspaceKeys(deps, task.workspaceId);
  const already = await alreadyVerified(deps, task, { workflow, candidate: { digest: candidate.digest }, location, beforeRequest, pass });
  if (already !== undefined) return already;
  const project = await deps.projects.revision(task.project, task.startingRevision);
  // What the publication read from the host about each pull request, at the head it recorded (`recordPublishedDiff`). With one for EVERY pull request the sweep needs no read of the files or the facts, only one read of each
  // head (is it still the recorded one?), so a small request allowance cannot stop the tier from being recorded. With any missing, the host is read as before.
  const published = await publishedDiffsOf(deps, location.workspaceKey, candidate.digest, pullRequests);
  const all: ChangedFilesRead["files"][number][] = [];
  // The change tier is read from the same list the host gave: the files with the host's own patch text.
  const tierFiles: TierFile[] = [];
  let tierComplete = true;
  const tierTargets: Array<Parameters<typeof readHeadFacts>[0][number]> = [];
  let headFacts: HeadFacts | undefined;
  // OP-ALLREPOS 1226: each changed repository's list is in hand, confirmed empty (`empty`), or not known yet (`unknown`): see `fileListsOf`.
  let lists: Awaited<ReturnType<typeof fileListsOf>>;
  let complete = true;
  const hosts: Array<{ host: CodeHost; url: string; number: number; repositoryId: string; url_: string }> = [];
  try {
    for (const pullRequest of pullRequests) {
      const definition = project?.definition.repositories.find((entry) => entry.name === pullRequest.repositoryId);
      if (definition === undefined) return unavailable(deps, task, "repository_unknown");
      const host = codeHostForRecord(deps.codeHosts, definition);
      const raw = await pullRequestFilesOf(deps, { host, url: definition.url, pullRequest, kept: published?.get(pullRequest.repositoryId), beforeRequest });
      if (typeof raw === "string") return unavailable(deps, task, raw);
      const read = changedFilesFromHostFiles(pullRequest.repositoryId, raw.files, raw.complete);
      const tierRead = tierFilesOfRead(pullRequest.repositoryId, raw);
      all.push(...read.files);
      tierFiles.push(...tierRead.files);
      complete &&= read.complete;
      tierComplete &&= tierRead.complete;
      hosts.push({ host, url: definition.url, number: pullRequest.number, repositoryId: pullRequest.repositoryId, url_: pullRequest.url });
      tierTargets.push({ host, repositoryId: pullRequest.repositoryId, repositoryUrl: definition.url, number: pullRequest.number, headSha: pullRequest.headSha ?? "" });
    }
    const facts = published !== undefined ? headFactsOfKept([...published.values()].map((entry) => entry.facts)) : await headFactsRead(deps, tierTargets, tierFiles, beforeRequest);
    if (facts === "head_moved") return unavailable(deps, task, "head_moved");
    headFacts = facts;
    lists = await fileListsOf(workflow, tierFiles, tierTargets, { orgId: deps.companyId }, beforeRequest);
  } catch (error) {
    // A host that cannot answer (a rate limit included) leaves the risk high; the caller's pause logic sees the rate limit again on its own read.
    if (hostRateLimitRetryAt(error) !== undefined) throw error;
    log(deps, { event: "build_step.changed_files_unavailable", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" });
    return "unavailable";
  }
  // A host that lists no file for a pull request that holds a change has not finished reading it (a list can be empty for a moment after the pull request opens): never judge, or keep, an empty list.
  // OP-ALLREPOS 1226: and a change in several repositories has the files of EVERY repository it changed, or the host's proof that one is truly empty: the files of one never stand for another whose list is not known yet (read again by the next pass).
  if (all.length === 0 || lists.unknown.length > 0) return unavailable(deps, task, "no_files");
  // L4-SC (DEC 254z c): the coding agent never writes its own mock. A mock source the approved plan did not name is marked here, from the plan the broker read back by digest and the project's fakes, so the risk below is high.
  const plan = await approvedCodingPlan(deps.artifacts, workflow).catch(() => undefined);
  const read: ChangedFilesRead = { files: flagUnplannedMocks(all, mockFactsOf(project?.definition, plan?.setupChanges)), complete };
  const judged = riskFromFiles(workflow, read);
  // The tier of the code the host shows, bound to the head commits Rovara checked and the base they were built on. It only goes up, and the growth after the build is recorded.
  const at = iso(deps);
  // L4-EVP: the prompt locations the project confirmed, at the revision the task started on; none is today's tier, byte for byte.
  const promptLocations = promptLocationsOf(project?.definition.promptLocations);
  const fresh = tierFromDiff({ files: tierFiles, complete: tierComplete && hosts.length > 0 }, { ...boundCommits(pullRequests.map((entry) => ({ repositoryId: entry.repositoryId, headSha: entry.headSha ?? "", baseCommitSha: workflow.reviewBase?.find((base) => base.repositoryId === entry.repositoryId)?.baseCommitSha }))), at, ...(headFacts === undefined ? {} : { head: headFacts }), ...(promptLocations.length === 0 ? {} : { promptLocations }) });
  const tiered = recordTier(workflow.flow, fresh);
  const previousLevel = workflow.flow?.tier?.level;
  const flow = tiered.grew && previousLevel !== undefined ? recordGrowth(tiered.flow, previousLevel, tiered.tier.level, at) : tiered.flow;
  const written = await deps.store.update({
    key: taskKey(task.taskId), ops: [change.set(["workflow", "risk"], JSON.parse(JSON.stringify(judged.risk)) as never), change.set(["workflow", "flow"], JSON.parse(JSON.stringify(flow)) as never)],
    // The revision does not move (a row of the step in flight waits for it); a writer that holds the whole older workflow is stopped by its own `flowIs` condition, and this write by the same one.
    condition: when.and(when.eq(["workflow", "revision"], workflow.revision), when.notExists("closedAt"), flowIs(workflow.flow)),
  });
  if (!written.applied) return unavailable(deps, task, "workflow_moved");
  // Lane R: verified by the merge job, the reviews are the review pass's from the start (`testReviewsByPass`): no publication asks them, so the pass does not leave them a quiet time (`TEST_REVIEW_QUIET_MS`).
  const verifiedAt = iso(deps);
  const marked = repositoriesMark(workflow, tierFiles, lists.empty);
  // OP-EVIDENCE-HOLD 1226: the texts are owed from the moment the row exists, and cleared only for a text written from the settled state (below): a stop between keeping a review's answer and writing its text, or an older text written after a newer one, leaves them owed (`retryDescriptions`).
  const verifiedRow = { ...verifiedFilesKey(location.workspaceKey, candidate.digest), entityType: "VERIFIED_FILES", candidateDigest: candidate.digest, complete, verifiedAt, descriptionPending: hosts.map((entry) => entry.number), descriptionTries: 0, files: JSON.parse(JSON.stringify(all.slice(0, VERIFIED_FILES_KEPT_MAX))) as never, ...marked, ...reviewsByPassMark(pass) };
  await deps.store.put({ item: verifiedRow });
  // The row just written is what a read of it would find: handed on, so the description's proof does not read it again (OP-HOLD 1225).
  const justVerified: VerifiedLook = { state: "found", row: { read: { files: verifiedRow.files, complete }, verifiedAt: Date.parse(verifiedAt), ...marked } };
  // The description says what changed, read from the host, with the tier just recorded for it (G1204-100: the old snapshot holds only the forecast, which the proof table never reads, so a documents-only change would be judged
  // by the list alone here and by list and diff tier on the task page). A description a person edited is left as they left it.
  let inputs = await descriptionInputsOf(deps, task, workflow, candidate.digest, justVerified);
  // Rung 1: before any description with a Proof table is written for this code, the independent review of each test Rovara wrote in its own change is asked for (once; kept), so a requirement a test carries is Proven only after it passed review.
  const reviewed = await firstTestReviews(deps, task, { workflow, proof: inputs.proof, read, files: tierFiles, readHeadFile: headFileReader(deps, hosts, pullRequests) }, pass);
  if (reviewed === "reviewed") inputs = { ...inputs, proof: await proofWithKeptTestRules(deps, task, workflow, inputs.proof, { verified: justVerified }) };
  await writeTextsAndSettle(deps, task, { workflow: { ...workflow, flow, ...(judged.risk === undefined ? {} : { risk: judged.risk }) }, candidate, inputs, hosts, read: { files: verifiedRow.files as ChangedFilesRead["files"], complete }, location, beforeRequest });
  // P6 (C9): the description now says what the review found; the requirements it said the tests do not check start the one strengthening round.
  await strengthenTestsAfterReview(deps, task, { workspaceKey: location.workspaceKey, candidateDigest: candidate.digest, proof: async () => inputs.proof, files: { files: verifiedRow.files as ChangedFilesRead["files"], complete } });
  return "verified";
}

/** Runs the reviews of Rovara's own tests with what the pass gives them (the store it is built on, its end), and tells the pass when one waits for a later pass. */
async function testReviewsInPass(deps: TaskFlowDeps, task: TaskRecord, input: TestReviewRunInput, pass: VerifyPassOptions): Promise<TestReviewRunOutcome> {
  // OP-EVIDENCE-HOLD 1226: while an input of the proof cannot be READ nothing is asked and nothing is ended (a paid review judged on a proof that lost its inputs, an end that keeps a final "couldn't check" for rows only the read hid): the task stays due, at
  // its normal place (no `onReviewWaiting`: the front of the order is for a review that waits on another asker, not for a read that fails), and the pass that reads the inputs asks.
  if (input.proof?.readsFailed === true) return "waiting";
  // OP-FIVE: a re-ask after a cut test-review answer waits while the kind review or an owed review (a measure review, the picture check) is still owed (`TestReviewRunInput.othersOwed`).
  const kindsEnded = input.kindsEnded === true && input.giveUp !== true;
  const othersOwed = anyReviewOwed(input.proof) || (!kindsEnded && await kindReviewsOwed(deps, task, input));
  const tests = await runTestReviews(deps, task, { ...input, ...(othersOwed ? { othersOwed: true as const } : {}), paidStore: pass.paidStore, endsAt: pass.endsAt, onNeedsTime: pass.onReviewNeedsTime });
  // P3 (owner D3, D4): the kind review of the detail and file-text rows no test carries, kept in the same row (so the sweep's "settled" counts it); asked after the test reviews, which clear a row kept under older rules first.
  const kinds: TestReviewRunOutcome = kindsEnded ? "not_applicable" : await runKindReviews(deps, task, { ...input, paidStore: pass.paidStore, endsAt: pass.endsAt, onNeedsTime: pass.onReviewNeedsTime });
  // BV (wiring item 5) and BV9P: the owed reviews beside the test reviews (`owed-reviews.ts`): the independent review of the plan's measure checks and the picture check, each with its own claim and kept row, the pass's time and
  // the same estimate gate. BV9W: the test reviews' end (W9/D2, timed from the verify) ends one only once its OWN time is past (`pastOwnTime`, from when it was first owed), so a review first owed late (a task in flight at the
  // release, pictures read late) is asked, never given up unasked; it still always ends, by its attempts or its own time.
  let reviewed = combinedReviewOutcome(tests, kinds);
  for (const kind of OWED_REVIEW_KINDS) {
    const giveUp = input.giveUp === true && await pastOwnTime(deps, task, kind, { workflow: input.workflow, proof: input.proof });
    reviewed = combinedReviewOutcome(reviewed, await kind.run(deps, task, { workflow: input.workflow, proof: input.proof, paidStore: pass.paidStore, endsAt: pass.endsAt, ...(giveUp ? { giveUp: true as const } : {}), onNeedsTime: pass.onReviewNeedsTime }));
  }
  if (reviewed === "waiting") pass.onReviewWaiting?.();
  if (reviewed === "reviewed") pass.onReviewAsked?.();
  return reviewed;
}

/**
 * The first verify's reviews of Rovara's own tests: asked here (the publication), or, Lane R, left to the review pass when this is the merge job: the task goes on that pass's due list and nothing is asked here (the descriptions
 * say "being reviewed" until the pass keeps the answers and rewrites them).
 */
async function firstTestReviews(deps: TaskFlowDeps, task: TaskRecord, input: TestReviewRunInput, pass: VerifyPassOptions): Promise<TestReviewRunOutcome> {
  if (pass.reviewsOwed === undefined) return await testReviewsInPass(deps, task, input, pass);
  await pass.reviewsOwed();
  return "waiting";
}

/** Lane R: a code the merge job verified has its reviews left to the review pass from the start (`testReviewsByPass`), so the pass leaves no quiet time for a publication that will not ask them. */
const reviewsByPassMark = (pass: VerifyPassOptions): { testReviewsByPass?: true } => (pass.reviewsOwed === undefined ? {} : { testReviewsByPass: true });

/** A verified code's owed reviews: asked here (the publication's own verify, `reviewOwedTests`), or, Lane R, only noted for the review pass when this is the merge job. */
async function owedReviewsOfVerified(deps: TaskFlowDeps, task: TaskRecord, input: SweepReviewInput, look: ProofLook): Promise<void> {
  // The publication asks the review here and keeps its answer, and reads the proof again after each write it makes: it never reads the pass's one gathering of it (`look`), which is for the merge job's look, where nothing is written.
  if (input.pass.reviewsOwed === undefined) await reviewOwedTests(deps, task, input);
  else await noteReviewsOwed(deps, task, input, input.pass.reviewsOwed, look);
}

/**
 * Lane R: the merge job's read of a verified code's reviews: when one may still be owed (none given up on, and the kept row not settled), the task goes on the review pass's due list; nothing is asked or counted here. A
 * read that fails puts it on the list too (the pass reads again).
 */
async function noteReviewsOwed(deps: TaskFlowDeps, task: TaskRecord, input: SweepReviewInput, reviewsOwed: () => Promise<void>, look: ProofLook): Promise<void> {
  const owed = (): Promise<boolean> => reviewsOwedNow(deps, task, input, look);
  // BV9P review F2: the test reviews ended (W9/D2) or settled do not end a picture check the proof still owes: a held row always has its task on the pass's due list.
  if (input.kept["testReviewGaveUp"] === true) { if (await owed()) await reviewsOwed(); return; }
  const state = await reviewsStateOf(deps, input.location.workspaceKey, input.candidate.digest, owed).catch(() => "unread" as const);
  if (state !== "settled") await reviewsOwed();
}

/**
 * BV9P review F2, BV9W: whether the proof every surface reads (`descriptionInputsOf`, the same `proofWithKeptTestRules`) still owes an owed review a row (`owed-reviews.ts`: a picture check, a measure review, and, Issue 5, a test
 * review the table holds whatever the kept row says): exactly the rows the table can hold. A read that fails says owed (the pass then looks, and finds nothing to ask if there is none).
 */
async function reviewsOwedNow(deps: TaskFlowDeps, task: TaskRecord, input: Pick<SweepReviewInput, "workflow" | "candidate" | "kept">, look?: ProofLook): Promise<boolean> {
  try {
    return anyReviewHeld(input.workflow, (await (look?.inputs() ?? descriptionInputsOf(deps, task, input.workflow, input.candidate.digest, lookOfRow(input.kept, input.workflow)))).proof, keptReadOf(input.kept));
  } catch {
    return true;
  }
}

/** BV9P review F2, BV9W: whether this code's owed review of this kind has been owed at least `TEST_REVIEW_GIVE_UP_MS` (its `owedSince`); with nothing noted yet, never. Never throws. */
async function pastOwnTime(deps: TaskFlowDeps, task: TaskRecord, kind: OwedReviewKind, at: Parameters<OwedReviewKind["owedSince"]>[2]): Promise<boolean> {
  try {
    const since = await kind.owedSince(deps.store, (await workspaceKeys(deps, task.workspaceId)).workspaceKey, at);
    return since !== undefined && (deps.now?.() ?? new Date()).getTime() - since >= TEST_REVIEW_GIVE_UP_MS;
  } catch {
    return false;
  }
}

/**
 * BV9P: the state of every review the pass owes for this code: the reviews of Rovara's own tests (`testReviewsState`), and the picture check: settled only when both are. The picture check is owed when its kept row says so
 * (`visionReviewsState`), and (review F2) when `picturesOwed` says the proof still owes a row one that no asker has noted yet (a task in flight at the release, pictures read only after the pass looked): a held row is never
 * left with nothing due. PCV: when `picturesOwed` is given (the proof every surface reads), it alone decides: the kept note can name rows nobody will ask again (the card became final, no read could change them).
 */
export async function reviewsStateOf(deps: TaskFlowDeps, workspace: Awaited<ReturnType<typeof workspaceKeys>>["workspaceKey"], digest: string, picturesOwed?: () => Promise<boolean>): Promise<"settled" | "unsettled" | "none"> {
  const tests = await testReviewsState(deps, workspace, digest);
  if (tests !== "settled") return tests;
  // PCV: the proof decides when it is asked (`picturesOwed`): a note an earlier pass wrote for rows that are no longer owed (the card became final, no read could change a row) never keeps the task on the due list.
  if (picturesOwed !== undefined) return await picturesOwed() ? "unsettled" : "settled";
  return await visionReviewsState(deps, workspace, digest) === "unsettled" ? "unsettled" : "settled";
}

/** The pass's outcome over both reviews: "reviewed" when either kept an answer (the descriptions are rewritten), then "waiting", then the test reviews' own outcome (or the kind review's, when no test review applies). */
export function combinedReviewOutcome(tests: TestReviewRunOutcome, kinds: TestReviewRunOutcome): TestReviewRunOutcome {
  if (tests === "reviewed" || kinds === "reviewed") return "reviewed";
  if (tests === "waiting" || kinds === "waiting") return "waiting";
  return tests === "not_applicable" ? kinds : tests;
}

/** The reason a pass could not judge the change, in fixed words (these returns were silent: a task stuck at "not judged" said nothing about why). */
function unavailable(deps: TaskFlowDeps, task: TaskRecord, reason: "repository_unknown" | "not_open" | "head_moved" | "no_files" | "workflow_moved" | "half_row_not_dropped"): "unavailable" {
  log(deps, { event: "build_step.changed_files_unavailable", taskId: task.taskId, reason });
  return "unavailable";
}

/**
 * Keeps what the code host says about one pull request at the moment it was published: its changed files (with the host's patch text) and the facts the tier reads at its head (`readHeadFacts`), bound to the head commit
 * the broker verified and recorded. It is the host's own read, made by the publication itself with no sweep's allowance, so `verifyPublishedChanges` can judge the change and record the tier from it however little the
 * later pass may read (beta 2026-12-08: a sweep's allowance ended after one `/files` read and the tier was never recorded, so a documents-only change showed "not tested"). The worker's own list is never used here.
 * Nothing is kept when the host lists no file yet, shows another head, or the diff is too large to keep: the sweep then reads the host. Never throws.
 */
export async function recordPublishedDiff(deps: TaskFlowDeps, task: TaskRecord, input: { host: CodeHost; repositoryUrl: string; repositoryId: string; number: number; headSha: string; candidateDigest: string; beforeRequest?: (() => void) | undefined }): Promise<"recorded" | "unavailable"> {
  const { host, repositoryUrl, repositoryId, number, headSha, candidateDigest, beforeRequest } = input;
  const scope = { orgId: deps.companyId };
  const ref = changeRequestRef(repositoryUrl, number);
  try {
    beforeRequest?.();
    const remote = await host.getChangeRequest(ref, scope);
    if (remote.state !== "open" || remote.headRevision !== headSha) return noteDiffNotKept(deps, task, repositoryId, remote.state !== "open" ? "not_open" : "head_moved");
    const raw = await readChangeRequestFiles(host, ref, scope, beforeRequest, headSha);
    // A list can be empty for a moment after the pull request opens: never keep an empty list.
    if (raw.files.length === 0) return noteDiffNotKept(deps, task, repositoryId, "no_files");
    const tierRead = tierFilesOfRead(repositoryId, raw);
    const facts = await readHeadFacts([{ host, repositoryId, repositoryUrl, number, headSha }], tierRead.files, scope, beforeRequest);
    // The head must not have moved while the files and the facts were read.
    beforeRequest?.();
    const again = await host.getChangeRequest(ref, scope);
    if (again.state === "open" && again.headRevision !== headSha) return noteDiffNotKept(deps, task, repositoryId, "head_moved");
    const location = await workspaceKeys(deps, task.workspaceId);
    const row = { ...publishedDiffKey(location.workspaceKey, candidateDigest, repositoryId), entityType: "PUBLISHED_DIFF", candidateDigest, repositoryId, number, headSha, complete: raw.complete, recordedAt: iso(deps), files: JSON.parse(JSON.stringify(raw.files)) as never, facts: JSON.parse(JSON.stringify(keptFactsOf(facts))) as never };
    if (JSON.stringify(row).length > PUBLISHED_DIFF_MAX_CHARS) return noteDiffNotKept(deps, task, repositoryId, "too_large");
    await deps.store.put({ item: row });
    return "recorded";
  } catch (error) {
    log(deps, { event: "build_step.published_diff_not_kept", taskId: task.taskId, repositoryId, error: error instanceof Error ? error.name : "unknown" });
    return "unavailable";
  }
}

function noteDiffNotKept(deps: TaskFlowDeps, task: TaskRecord, repositoryId: string, reason: "not_open" | "head_moved" | "no_files" | "too_large"): "unavailable" {
  log(deps, { event: "build_step.published_diff_not_kept", taskId: task.taskId, repositoryId, reason });
  return "unavailable";
}

/**
 * OP-EVIDENCE-HOLD 1226: the descriptions still owed after a text was written: those that failed, and all of them while the text written still says a review is owed or could not be read (a newer text may have been written meanwhile;
 * this one must not be the last word).
 */
const textsStillOwed = (workflow: WorkflowSnapshot, proof: Parameters<typeof anyReviewHeld>[1], input: { read: ChangedFilesRead; numbers: readonly number[]; failed: readonly number[] }): readonly number[] => (anyReviewHeld(workflow, proof, input.read) ? input.numbers : input.failed);

/** The descriptions owed are kept on the row (an empty list clears them) and asked again by a later pass (the row says the list and the risk are done; only the words are owed). `tries`: the failed tries so far (`DESCRIPTION_TRIES_MAX`). */
async function keepPendingDescriptions(deps: TaskFlowDeps, key: ReturnType<typeof verifiedFilesKey>, owed: readonly number[], tries = 0, fresh = false): Promise<void> {
  // None owed: the row of a first verify that wrote everything has no field; a row that owed a text before keeps the empty list it was settled with.
  const ops = owed.length === 0 ? [fresh ? change.remove("descriptionPending") : change.set("descriptionPending", []), change.remove("descriptionTries")] : [change.set("descriptionPending", [...owed]), change.set("descriptionTries", tries)];
  await deps.store.update({ key, ops, condition: when.present() }).catch(() => undefined);
}

/**
 * OP-EVIDENCE-HOLD 1226: the ONE way a text is written and its mark settled, for the first verify, the rewrite after a review and the retry. The texts are written from `inputs`; the mark is then cleared only for the texts that were written
 * from a settled proof: those that failed stay owed, and so do all of them while the proof the text was written from still says a review is owed or could not be read, so no writer can clear it for a text a newer one has replaced.
 * `tries`: the retry's failed tries so far (a try is a host that failed; a pass's own allowance, or a read that failed so that nothing was written, is none); undefined: a fresh round (no tries).
 */
async function writeTextsAndSettle(deps: TaskFlowDeps, task: TaskRecord, input: { workflow: WorkflowSnapshot; candidate: { digest: string }; inputs: DescriptionInputs; hosts: readonly DescriptionTarget[]; read: ChangedFilesRead; location: Awaited<ReturnType<typeof workspaceKeys>>; beforeRequest?: (() => void) | undefined; tries?: number; settleOn?: TaskFlowDeps }): Promise<void> {
  const { workflow, candidate, inputs, hosts, read, location } = input;
  const { failed, allowanceOnly } = await updateDescriptions(deps, task, { workflow, inputs, hosts, read, location, ...(input.beforeRequest === undefined ? {} : { beforeRequest: input.beforeRequest }) });
  const owed = textsStillOwed(workflow, inputs.proof, { read, numbers: hosts.map((entry) => entry.number), failed });
  const tries = input.tries === undefined ? 0 : failed.length > 0 && !allowanceOnly ? input.tries + 1 : input.tries;
  await keepPendingDescriptions(input.settleOn ?? deps, verifiedFilesKey(location.workspaceKey, candidate.digest), owed, tries, input.tries === undefined && input.settleOn === undefined);
}

/** The most times a description that could not be written is asked again (a code host that keeps refusing is not asked for ever). */
export const DESCRIPTION_TRIES_MAX = 5;

interface DescriptionTarget { host: CodeHost; url: string; number: number; repositoryId: string; url_: string }

/** The names of an error that is the pass's own allowance running out (it says nothing about the host): not counted as a try of a description. */
const PASS_STOP_NAMES: ReadonlySet<string> = new Set(["GithubBudgetExhaustedError", "AbortError", "PassBudgetExhausted"]);

/** A text is not written from inputs that could not all be read: the proof's own records (`readsFailed`) or a record the text names (`linesFailed`). Logged by reason only. */
function descriptionsHeld(deps: TaskFlowDeps, task: TaskRecord, inputs: DescriptionInputs): boolean {
  if (inputs.proof?.readsFailed !== true && !inputs.linesFailed) return false;
  log(deps, { event: "build_step.description_not_updated", taskId: task.taskId, reason: inputs.linesFailed ? "text_read_failed" : "proof_read_failed" });
  return true;
}

/** One repository's description written from the inputs: nothing when there is nothing to write or a person's edit is left alone. A host that fails throws. */
async function writeDescription(deps: TaskFlowDeps, task: TaskRecord, entry: DescriptionTarget, input: { workflow: WorkflowSnapshot; inputs: DescriptionInputs; read: ChangedFilesRead; location: Awaited<ReturnType<typeof workspaceKeys>>; beforeRequest?: (() => void) | undefined }): Promise<void> {
  const { workflow, inputs, read, beforeRequest } = input;
  // Each repository's description names the lessons that repository's readers may read.
  const lessonsUsed = await lessonsUsedOf(deps, task, entry.repositoryId);
  // MR3b and MR4: the order lines are about the whole task; each description adds the words about its own repository's CI.
  const mergeOrderLines = await deps.mergeOrderLines?.(task, entry.repositoryId).catch(() => []) ?? [];
  const written = workflowPullRequestBody(task, workflow, inputs.plan?.text, undefined, descriptionContextOf(inputs, { changedFiles: read, mergeOrderLines, lessonsUsed }));
  // OP-FIX-DESCRIPTION 1227: what this text is written from, kept with it (`description-source.ts`), so a later pass can tell that the proof reads differently now.
  const reading = proofReadingOf(workflow, inputs.proof, read);
  const sink: DescriptionSink = {
    host: entry.host, store: deps.store, companyId: deps.companyId, workspaceId: task.workspaceId, repositoryId: entry.repositoryId, number: entry.number, scope: { orgId: deps.companyId }, beforeRequest,
    ref: { repository: { url: entry.url }, id: String(entry.number), url: entry.url_ }, now: () => (deps.now?.() ?? new Date()).getTime(),
  };
  // The lines merge tracking wrote ("No CI ran on this pull request", `no-ci-line.ts`; the customer's own eval result, `eval-ci.ts`) are kept as the record says them: only tracking, which reads the CI, takes them out.
  const record = await changeDescription(sink, (now) => {
    const body = bodyWithKeptLines(written, now);
    return body === now.body ? undefined : { body };
  });
  // The text the record holds is now the one the proof reads: its source is kept (nothing is sent to the host for it).
  if (reading !== undefined && record !== undefined && record.body === bodyWithKeptLines(written, record)) await keepTextSource(sink, record, reading);
  // The text the host is known to hold is this text: nothing to ask it (a text that stays owed while a review is, is asked again each pass). A pull request that ended meanwhile is never written.
  if (record?.textOwedAt === undefined) return;
  await pushDescription(sink, { openOnly: true });
}

/** Brings each listed pull request's description up to date (only one nobody edited since Rovara wrote it). Returns the numbers whose update FAILED (not those left alone because a person edited them), and whether a failure was the pass's own allowance. */
async function updateDescriptions(deps: TaskFlowDeps, task: TaskRecord, input: { workflow: WorkflowSnapshot; inputs: DescriptionInputs; hosts: readonly DescriptionTarget[]; read: ChangedFilesRead; location: Awaited<ReturnType<typeof workspaceKeys>>; beforeRequest?: (() => void) | undefined }): Promise<{ failed: number[]; allowanceOnly: boolean }> {
  const { inputs, hosts } = input;
  // OP-HOLD 1225 (second review, B): a read of the proof's own records failed, so the proof holds every requirement for the moment and says nothing of what is owed. No description is written from it (it would say a review is owed
  // when none is, and be taken as the settled text): every one is left pending, tried again as any other that could not be written (`retryDescriptions`, at most `DESCRIPTION_TRIES_MAX` times).
  if (descriptionsHeld(deps, task, inputs)) {
    // OP-EVIDENCE-HOLD 1226: nothing was asked of the host, so this is no try of its (`DESCRIPTION_TRIES_MAX` bounds a host that keeps refusing): the texts stay owed for as long as the read fails, and are written by the first pass that reads.
    return { failed: hosts.map((entry) => entry.number), allowanceOnly: true };
  }
  const failed: number[] = [];
  let allowanceOnly = true;
  for (const entry of hosts) {
    try {
      await writeDescription(deps, task, entry, input);
    } catch (error) {
      failed.push(entry.number);
      allowanceOnly &&= error instanceof Error && PASS_STOP_NAMES.has(error.name);
      log(deps, { event: "build_step.description_not_updated", taskId: task.taskId, number: entry.number, error: error instanceof Error ? error.name : "unknown" });
    }
  }
  return { failed, allowanceOnly: failed.length > 0 && allowanceOnly };
}

/** The descriptions a verified task still owes (the numbers its row keeps): asked again with the pass's allowance, at most `DESCRIPTION_TRIES_MAX` times for a host that fails. Never throws but for a code host's rate limit. */
async function retryDescriptions(deps: TaskFlowDeps, task: TaskRecord, input: { workflow: WorkflowSnapshot; candidate: { digest: string }; kept: Record<string, unknown>; location: Awaited<ReturnType<typeof workspaceKeys>>; beforeRequest?: (() => void) | undefined; look?: ProofLook | undefined }): Promise<void> {
  const { workflow, candidate, kept, location, beforeRequest, look } = input;
  const pending = pendingOf(kept);
  const tries = typeof kept["descriptionTries"] === "number" ? kept["descriptionTries"] : 0;
  if (pending.length === 0 || tries >= DESCRIPTION_TRIES_MAX || deps.codeHosts === undefined) return;
  try {
    const project = await deps.projects.revision(task.project, task.startingRevision);
    const hosts: DescriptionTarget[] = [];
    for (const pullRequest of (workflow.pullRequests ?? []).filter((entry) => pending.includes(entry.number) && !pullRequestEnded(entry))) {
      const definition = project?.definition.repositories.find((entry) => entry.name === pullRequest.repositoryId);
      if (definition !== undefined) hosts.push({ host: codeHostForRecord(deps.codeHosts, definition), url: definition.url, number: pullRequest.number, repositoryId: pullRequest.repositoryId, url_: pullRequest.url });
    }
    const files = Array.isArray(kept["files"]) ? kept["files"] as ChangedFilesRead["files"] : [];
    const inputs = await (look?.inputs() ?? descriptionInputsOf(deps, task, workflow, candidate.digest, lookOfRow(kept, workflow)));
    await writeTextsAndSettle(deps, task, { workflow, candidate, inputs, hosts, read: { files, complete: kept["complete"] === true }, location, beforeRequest, tries });
  } catch (error) {
    if (hostRateLimitRetryAt(error) !== undefined) throw error;
    log(deps, { event: "build_step.description_retry_failed", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" });
  }
}

/**
 * The proof as every surface reads it (`descriptionInputsOf`), gathered once for a pass and shared by what reads it in turn: the look at the reviews owed, the follow of the texts and the retry of a text. Each of those read it on its
 * own before, and every read is several calls to the store. `drop` after a step that writes something the proof reads (a review asked and kept), so no step reads a proof gathered before such a write. A read that fails is not kept.
 */
interface ProofLook { inputs(): Promise<DescriptionInputs>; drop(): void }
function proofLookOf(deps: TaskFlowDeps, task: TaskRecord, input: { workflow: WorkflowSnapshot; candidate: { digest: string }; kept: Record<string, unknown> }): ProofLook {
  let held: Promise<DescriptionInputs> | undefined;
  return {
    inputs: () => (held ??= descriptionInputsOf(deps, task, input.workflow, input.candidate.digest, lookOfRow(input.kept, input.workflow)).catch((error: unknown) => { held = undefined; throw error; })),
    drop: () => { held = undefined; },
  };
}

/**
 * OP-FIX-DESCRIPTION 1227: the ONE place the texts follow the proof, whatever moved it. Each open pull request's text was written FROM a reading of the proof (`textFrom`, `description-source.ts`); when the proof reads differently now (a
 * new release's rules, a record that could be read again, an end, a kept review: any cause), the text is marked owed on the verified row (`descriptionPending`, a fresh round of tries for this new difference), and the bounded retry
 * (`retryDescriptions`, `DESCRIPTION_TRIES_MAX`) writes it in the same pass. Never from a proof whose reads failed (`descriptionsHeld`'s own test, here too: no reading, no mark); a merged or closed pull request is not listed; a text a person
 * edited is theirs (`updateDescriptions`). A pass where the reading is the one the text was written from asks the host nothing, and writes nothing but a missing source. A pull request with no recorded source is marked once. Returns the row as it
 * now stands. Never throws (a mark that is not kept is made again by the next pass).
 */
async function followProofInTexts(deps: TaskFlowDeps, task: TaskRecord, input: { workflow: WorkflowSnapshot; candidate: { digest: string }; kept: Record<string, unknown>; location: Awaited<ReturnType<typeof workspaceKeys>>; pass?: VerifyPassOptions; look?: ProofLook | undefined }): Promise<Record<string, unknown>> {
  const { workflow, candidate, kept, location, look } = input;
  const open = (workflow.pullRequests ?? []).filter((entry) => !pullRequestEnded(entry));
  if (open.length === 0 || deps.codeHosts === undefined) return kept;
  try {
    const inputs = await (look?.inputs() ?? descriptionInputsOf(deps, task, workflow, candidate.digest, lookOfRow(kept, workflow)));
    // A proof whose reads failed says nothing of what is owed: no text is written from it, so none is marked from it either.
    if (inputs.proof?.readsFailed === true || inputs.linesFailed) return kept;
    const reading = proofReadingOf(workflow, inputs.proof, keptReadOf(kept));
    if (reading === undefined) return kept;
    const { owed, marks } = await differingTexts(deps, task, { open, reading, marks: followMarksOf(kept), pending: pendingOf(kept) });
    if (owed.length === 0) return kept;
    const pending = [...new Set([...pendingOf(kept), ...owed])];
    const marked = await (input.pass?.paidStore ?? deps.store).update({
      key: verifiedFilesKey(location.workspaceKey, candidate.digest), ops: [change.set("descriptionPending", pending), change.set("descriptionTries", 0), change.set("descriptionFollow", JSON.parse(JSON.stringify(marks)) as never)], condition: when.present(),
    });
    log(deps, { event: "build_step.description_follow_marked", taskId: task.taskId, numbers: owed, kept: marked.applied });
    return marked.applied ? { ...kept, descriptionPending: pending, descriptionTries: 0, descriptionFollow: marks } : kept;
  } catch (error) {
    // Only reads of the store and the proof are made here, and a code host that is rate limited is met by the retry right after, which asks it itself.
    log(deps, { event: "build_step.description_follow_failed", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" });
    return kept;
  }
}

/** The numbers of the open pull requests whose recorded text was written from another reading than `reading`, and the marks as they are once those are marked. A pull request with no record is none (nothing to write). */
async function differingTexts(deps: TaskFlowDeps, task: TaskRecord, input: { open: NonNullable<WorkflowSnapshot["pullRequests"]>; reading: ProofReading; marks: Record<string, FollowMark>; pending: number[] }): Promise<{ owed: number[]; marks: Record<string, FollowMark> }> {
  const nowMs = (deps.now?.() ?? new Date()).getTime();
  const marks = { ...input.marks };
  const owed: number[] = [];
  for (const entry of input.open) {
    const record = await pullRequestRecordOf(deps, task.workspaceId, entry.repositoryId, entry.number);
    const decision = record === undefined ? undefined : followDecision(record, input.reading, marks[String(entry.number)], nowMs, input.pending.includes(entry.number));
    if (decision?.mark !== true) {
      if (decision?.why === "slowed") log(deps, { event: "build_step.description_follow_slowed", taskId: task.taskId, number: entry.number });
      continue;
    }
    owed.push(entry.number);
    marks[String(entry.number)] = followMarkAfter(marks[String(entry.number)], input.reading, decision, nowMs);
  }
  return { owed, marks };
}

/**
 * Whether every pull request is open and holds the checked code, and there is one for every repository the change is in, as the verify needs: `undefined` then. Otherwise the outcome ("not_applicable"). A task with some pull requests ended and some open is never verified again (the code
 * host's files are for open pull requests only), but the texts of the open ones are still owed the end's reading (`rewriteTextsOfMixedTask`).
 */
async function unlessAllOpen(deps: TaskFlowDeps, task: TaskRecord, input: { workflow: WorkflowSnapshot; candidate: { digest: string }; beforeRequest?: (() => void) | undefined }): Promise<VerifyOutcome | undefined> {
  const pullRequests = input.workflow.pullRequests ?? [];
  if (pullRequests.length === 0 || pullRequests.some((entry) => entry.candidateDigest !== input.candidate.digest)) return "not_applicable";
  if (pullRequests.some(pullRequestEnded)) return await rewriteTextsOfMixedTask(deps, task, input);
  // OP-ALLREPOS 1226: a change in several repositories is read only once every one of them has its pull request: a list read while another repository's is still to be registered is not the whole change, and a review of it would be kept as final.
  return everyChangedRepositoryHasPullRequest(input.workflow) ? undefined : "not_applicable";
}

/** OP-MUSTFIX 1225 (L2): every pull request is open again (a closed one was reopened), so the once-only mark of the rewrite an end makes (`rewriteTextsOfMixedTask`) is cleared: the next end is marked and its texts rewritten again. Best effort; no read (the row is the one in hand). */
async function clearEndMark(deps: TaskFlowDeps, input: { key: ReturnType<typeof verifiedFilesKey>; kept: Record<string, unknown> }): Promise<void> {
  if (input.kept["descriptionEndMarked"] === undefined) return;
  await deps.store.update({ key: input.key, ops: [change.remove("descriptionEndMarked")], condition: when.present() }).catch(() => undefined);
}

/**
 * OP-REPOS 1225: a task with a pull request merged or closed and another still open reads its unasked reviews as "Couldn't check" (`taskHasEnded`), but the open pull request's text was written while they read "being reviewed", and the
 * merge job never verifies such a task again. Once (the row's `descriptionEndMarked`), when the proof now reads a review that was never asked, the texts of the OPEN pull requests are marked owed on the verified row and written by the
 * existing bounded retry (`retryDescriptions`, `DESCRIPTION_TRIES_MAX`); a merged or closed one is never written, and a text a person edited is theirs (`updateDescriptions`). It asks no review, reads no file list and verifies nothing.
 * Never throws but for a code host's rate limit; always "not_applicable" (the task is not verified).
 */
async function rewriteTextsOfMixedTask(deps: TaskFlowDeps, task: TaskRecord, input: { workflow: WorkflowSnapshot; candidate: { digest: string }; beforeRequest?: (() => void) | undefined }): Promise<VerifyOutcome> {
  const { workflow, candidate, beforeRequest } = input;
  const open = (workflow.pullRequests ?? []).filter((entry) => !pullRequestEnded(entry));
  if (open.length === 0 || deps.codeHosts === undefined) return "not_applicable";
  try {
    const location = await workspaceKeys(deps, task.workspaceId);
    const key = verifiedFilesKey(location.workspaceKey, candidate.digest);
    const row = await deps.store.get(key);
    if (row === undefined) return "not_applicable";
    const look = proofLookOf(deps, task, { workflow, candidate, kept: row });
    const kept = endMarkIsCurrent(row) ? row : await markEndTexts(deps, task, { workflow, candidate, row, key, numbers: open.map((entry) => entry.number), look });
    if (kept !== undefined) await retryDescriptions(deps, task, { workflow, candidate, kept: await followProofInTexts(deps, task, { workflow, candidate, kept, location, look }), location, beforeRequest, look });
  } catch (error) {
    if (hostRateLimitRetryAt(error) !== undefined) throw error;
    log(deps, { event: "build_step.mixed_text_rewrite_failed", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" });
  }
  return "not_applicable";
}

/** Whether a row's verdict is one the end of the task made final: a test review never asked, a browser check's review never asked, a picture check that did not run (`review-owed.ts` `withEndedReviews`). OP-SMOKEFIX 1227: the last two read like the first. */
const endedReadOf = (verdict: ProofRow["ruleVerdict"]): boolean => verdict !== undefined && ((verdict.kind === "test" && verdict.reason === "review_not_checked") || ((verdict.kind === "page" || verdict.kind === "signed_in") && verdict.reason === "review_gave_up") || verdict.reason === VISION_NOT_RUN_REASON);

/**
 * OP-FIX-PROOFWORDS 1227: the reading of an end that a mark was made for, carried BY the mark (`descriptionEndMarked`): 2 is the one that covers a test review, a browser check's review and a picture check (`endedReadOf`). A row marked by the first
 * release (the mark is `true`) was made for the test review alone and owed nothing for the others, so it is read once more: no model is asked, and the host is asked only when a text is owed. The rule is the mark's own value, so a mark
 * an older build clears or writes again can never leave a rule behind that makes a later older mark look current.
 */
export const END_TEXT_RULE = 2;
/** Whether the row's mark was made for the reading this build gives an end. */
const endMarkIsCurrent = (row: Record<string, unknown>): boolean => row["descriptionEndMarked"] === END_TEXT_RULE;

/**
 * The once-only mark of `rewriteTextsOfMixedTask`: the row says it was done, and, where the proof now reads a review that was never asked, that the open pull requests' texts are owed (a fresh round of tries). The row as it is now; `undefined` if the mark was not kept.
 * OP-FIX-PROOFWORDS 1227: a reading that could not be made (a record of the proof or of a line of the text could not be read) says nothing of what is owed, so it is no mark: the next pass reads again.
 */
async function markEndTexts(deps: TaskFlowDeps, task: TaskRecord, input: { workflow: WorkflowSnapshot; candidate: { digest: string }; row: Record<string, unknown>; key: ReturnType<typeof verifiedFilesKey>; numbers: readonly number[]; look: ProofLook }): Promise<Record<string, unknown> | undefined> {
  const { workflow, row, key, numbers } = input;
  const inputs = await input.look.inputs();
  if (inputs.proof?.readsFailed === true || inputs.linesFailed) return undefined;
  const unasked = proofParts(workflow, inputs.proof, keptReadOf(row))?.table.rows.some((entry) => endedReadOf(entry.ruleVerdict)) === true;
  const owed = unasked ? { descriptionPending: [...numbers], descriptionTries: 0 } : {};
  const marked = await deps.store.update({ key, ops: [change.set("descriptionEndMarked", END_TEXT_RULE), ...Object.entries(owed).map(([field, value]) => change.set(field, value as never))], condition: when.present() }).catch(() => undefined);
  return marked?.applied === true ? { ...row, ...owed, descriptionEndMarked: END_TEXT_RULE } : undefined;
}

/** The most sweeps that look for an owed test review when none is kept for the code (a change with no test of Rovara's own owes none, so it is not read for ever). */
export const TEST_REVIEW_SWEEPS_MAX = 5;
/**
 * The most sweep passes in which a review that waits (`waiting`: another asker holds it, the pass was short, its allowance ran out) has its row read again in one poll, first. Past it the row keeps its normal place in the due order
 * and its wait: a row that waits on every pass would otherwise take the first slot of every pass, ahead of every other row. A wait is still never a try (`TEST_REVIEW_SWEEPS_MAX`): the review stays owed and is asked when a pass has the time.
 */
export const TEST_REVIEW_PRIORITY_WAITS_MAX = 12;
/** E2E-C W9: the longest an owed review stays unsettled after the code was verified (`test-review-run.ts` defines it, so the proof readers end a hold at the same time with no import cycle). */
export { TEST_REVIEW_GIVE_UP_MS };
/** How long after the publication verified the code a sweep leaves the review to it: the publication asks right after it keeps the files, and a sweep in that time would ask (and pay) twice. */
export const TEST_REVIEW_QUIET_MS = 2 * 120_000;

/** The description targets of the task's open pull requests (the project's repositories that hold them). */
async function descriptionTargetsOf(deps: TaskFlowDeps, task: TaskRecord, pullRequests: readonly NonNullable<WorkflowSnapshot["pullRequests"]>[number][]): Promise<DescriptionTarget[]> {
  const project = await deps.projects.revision(task.project, task.startingRevision);
  const hosts: DescriptionTarget[] = [];
  for (const pullRequest of pullRequests) {
    const definition = project?.definition.repositories.find((entry) => entry.name === pullRequest.repositoryId);
    if (definition !== undefined && deps.codeHosts !== undefined) hosts.push({ host: codeHostForRecord(deps.codeHosts, definition), url: definition.url, number: pullRequest.number, repositoryId: pullRequest.repositoryId, url_: pullRequest.url });
  }
  return hosts;
}

/**
 * Beta 1212 (fx-db-app, GET /version): the review of Rovara's own test was asked ONLY at publish (`verifyPublishedChanges` before the files were kept). That publication read no test proof (it ran before the reader took the
 * worker's own key), so nothing was owed then and nothing was kept; once the proof was read, every page said "nobody has reviewed Rovara's test yet" and nothing ever asked again. So the merge sweep asks here too, for a
 * verified code with no settled review: the same `runTestReviews` (same model, same task meter and call caps, kept once), from the patches the publication kept (`PUBLISHED_DIFF`). A review it keeps rewrites the
 * descriptions with the new words. Short of a settled review it looks at most `TEST_REVIEW_SWEEPS_MAX` times without keeping one; a kept one that is settled is never asked again. Never throws but for a code host's rate limit.
 */
async function reviewOwedTests(deps: TaskFlowDeps, task: TaskRecord, input: SweepReviewInput): Promise<OwedReviewsOutcome> {
  const { kept } = input;
  const tries = countOf(kept["testReviewSweeps"]);
  const waits = countOf(kept["testReviewWaits"]);
  // BV9P review F2, BV9W: with the test reviews ended or settled, only an owed review (a picture check, a measure review) can still hold a row: each is asked on its own path (`owedReviewsAfterTests`, its own attempts and time),
  // never left owed with the task off the list.
  // Issue 5: unless a test review the table still holds is ended first (`afterTestsEnded`).
  if (kept["testReviewGaveUp"] === true) return await afterTestsEnded(deps, task, input);
  if (!quietSinceVerified(deps, kept)) return "quiet";
  try {
    const read = await testReviewsStateOfTable(deps, task, input);
    if (read.state === "settled") return await owedReviewsAfterTests(deps, task, input, read.inputs);
    const { state } = read;
    // W9: an owed review always ends. Its looks used up, or its time past (a review that keeps waiting, a diff that cannot be read), every review still owed is kept as a final "couldn't check", once.
    // Bounded for any state but settled: a kept row whose open entry the rule no longer owes (an older row's requirement-id key, a plan that moved on) stays "unsettled" for good, and the end is tried for it once too.
    if (tries >= TEST_REVIEW_SWEEPS_MAX || pastReviewTime(deps, input)) return await endOwedTestReviews(deps, task, input, state);
    // Past `TEST_REVIEW_PRIORITY_WAITS_MAX` waits the caller is no longer told: the row goes back to its normal place in the due order, so a row that waits on every pass cannot starve the others.
    const prioritised = waits < TEST_REVIEW_PRIORITY_WAITS_MAX;
    const outcome = await askOwedTestReviews(deps, task, prioritised ? input : { ...input, pass: { ...input.pass, onReviewWaiting: undefined } });
    log(deps, { event: "test_review.sweep", taskId: task.taskId, outcome });
    // A review that waits for a later pass (another asker holds it, the pass was short) is not a try: an owed review is never given up because a pass was short. It is counted apart, only to end its row's priority.
    // W9: no diff to show a reviewer (none kept, the host not read this pass) is not a try either: it says nothing about the review. The time bound ends it.
    if (outcome === "reviewed" || outcome === "no_diff" || (outcome === "waiting" && !prioritised)) return outcome;
    await countOnVerifiedRow(deps, input, outcome === "waiting" ? ["testReviewWaits", waits + 1] : ["testReviewSweeps", tries + 1]);
    return outcome;
  } catch (error) {
    if (hostRateLimitRetryAt(error) !== undefined) throw error;
    log(deps, { event: "test_review.sweep_failed", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" });
    return "failed";
  }
}

/** The verified file list the row keeps, as the proof table reads it. */
const keptReadOf = (kept: Record<string, unknown>): ChangedFilesRead => ({ files: Array.isArray(kept["files"]) ? kept["files"] as ChangedFilesRead["files"] : [], complete: kept["complete"] === true });

/**
 * Issue 5 (beta BV-17): the state of the test reviews as the TABLE reads them. The kept row reads "settled" when every answer it holds is settled (`testReviewsState`), but the proof can still hold a requirement on a test review
 * that no asker was asked or noted (on beta a page check proved two requirements after the ask, which took them past the naming rule to the review). Such a code is "unsettled" here, so its review is asked within W9's
 * looks, or ended at W9's time with no call, like any owed test review. Settled, the proof read is handed on to `owedReviewsAfterTests`.
 */
async function testReviewsStateOfTable(deps: TaskFlowDeps, task: TaskRecord, input: SweepReviewInput): Promise<{ state: "settled"; inputs: DescriptionInputs } | { state: "unsettled" | "none" }> {
  const state = await testReviewsState(deps, input.location.workspaceKey, input.candidate.digest);
  if (state !== "settled") return { state };
  const inputs = await descriptionInputsOf(deps, task, input.workflow, input.candidate.digest, lookOfRow(input.kept, input.workflow));
  return testReviewHeldOf(input.workflow, inputs.proof, keptReadOf(input.kept)).length > 0 ? { state: "unsettled" } : { state, inputs };
}

/**
 * Issue 5: a code whose test reviews W9 ended (`testReviewGaveUp`) can still hold a row on a test review: one an older end never saw (it read only the picture and measure holds), or one that came to the review after the end.
 * Its looks are used up or W9's time is past (either sets the mark), so it is ended the same way, with no call, and the end is marked again only once nothing is held (`endOwedTestReviews`); otherwise the owed reviews of the other kinds are asked (`owedReviewsAfterTests`).
 */
async function afterTestsEnded(deps: TaskFlowDeps, task: TaskRecord, input: SweepReviewInput): Promise<OwedReviewsOutcome> {
  try {
    const inputs = await descriptionInputsOf(deps, task, input.workflow, input.candidate.digest, lookOfRow(input.kept, input.workflow));
    if (testReviewHeldOf(input.workflow, inputs.proof, keptReadOf(input.kept)).length === 0) return await owedReviewsAfterTests(deps, task, input, inputs);
    return await endOwedTestReviews(deps, task, input, await testReviewsState(deps, input.location.workspaceKey, input.candidate.digest) === "none" ? "none" : "unsettled");
  } catch (error) {
    if (hostRateLimitRetryAt(error) !== undefined) throw error;
    log(deps, { event: "owed_review.sweep_failed", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" });
    return "failed";
  }
}

/**
 * What one look at a verified code's owed reviews did: `quiet` (the publication's time to ask them, `TEST_REVIEW_QUIET_MS`), `settled` (nothing owed: every answer kept, or ended), `ended` (W9: the reviews still owed were
 * kept as a final "couldn't check"), `failed` (a read threw), else what the run of the reviews answered (`reviewed`: an answer was kept).
 */
export type OwedReviewsOutcome = TestReviewRunOutcome | "no_diff" | "quiet" | "settled" | "ended" | "failed";

/** What the review pass sees of one task: its verified code's owed reviews, or why it has none to look at (the task is not at a verified, open code: the merge job puts it on the list again when it is). */
export type TaskReviewsOutcome = OwedReviewsOutcome | "not_verified";

/**
 * Lane R (E2E-C r3, owner choice (a)): the review pass's look at one task (`test-review-pass.ts`). The reviews of Rovara's own tests that the verified code still owes are asked here, with the pass's own time (`endsAt`: none
 * is started with less than `TEST_REVIEW_START_MIN_MS` left), its own request allowance (`beforeRequest`) and the store it is built on (`paidStore`: a paid answer is kept). Exactly what the merge sweep did before (`reviewOwedTests`:
 * the publication's quiet time, the looks, W9/D2's end at `TEST_REVIEW_GIVE_UP_MS`, the descriptions rewritten). Never throws but for a code host's rate limit.
 */
export async function reviewOwedTestsOfTask(deps: TaskFlowDeps, task: TaskRecord, pass: VerifyPassOptions & { beforeRequest?: (() => void) | undefined }): Promise<TaskReviewsOutcome> {
  const workflow = task.workflow;
  const candidate = workflow?.candidate;
  if (workflow === undefined || candidate === undefined || !publishedAndOpen(deps, task)) return "not_verified";
  const location = await workspaceKeys(deps, task.workspaceId);
  const kept = await deps.store.get(verifiedFilesKey(location.workspaceKey, candidate.digest));
  if (kept === undefined || keptRowIsHalf(workflow, kept)) return "not_verified";
  // P6's strengthening round is the merge job's, as before: the pass wakes the task's merge row when an answer is kept, and that job's verify starts it from the kept answers (`strengthenTestsAfterReview`).
  return await reviewOwedTests(deps, task, { workflow, candidate: { digest: candidate.digest }, kept, location, beforeRequest: pass.beforeRequest, pass });
}

/** OP-ALLREPOS 1226: the repositories a verified list was read from (those it has files of, and those confirmed truly empty), kept on the row for a change in several (a change in one repository keeps nothing new). */
const repositoriesMark = (workflow: WorkflowSnapshot, files: ReadonlyArray<{ repository?: string | undefined }>, empty: readonly string[]): { repositories?: string[] } => (isSeveralRepositories(workflow) ? { repositories: [...new Set([...files.flatMap((file) => file.repository ?? []), ...empty])] } : {});

/** OP-ALLREPOS 1226: whether a kept verified row was read from only some of the repositories the change is in (never for a change in one repository). */
function keptRowIsHalf(workflow: WorkflowSnapshot, row: Record<string, unknown>): boolean {
  const read = verifiedReadOfRow(row);
  return read !== undefined && !verifiedReadCovers(read, workflow);
}

/** OP-ALLREPOS 1226: the reviews kept for this code are dropped with the half list they were judged on (the test reviews' row holds the kind answers too), so every requirement is asked again on the whole change. False when the drop did not land: nothing is then read again, and the next pass tries again. */
async function droppedHalfReviews(deps: TaskFlowDeps, workspace: Parameters<typeof testReviewsKey>[0], digest: string): Promise<boolean> {
  try {
    await deps.store.delete({ key: testReviewsKey(workspace, digest) });
    return true;
  } catch {
    return false;
  }
}

/** The task's code is what its open pull requests hold (`verifyPublishedChanges`'s own test): only then are its reviews the ones its pull requests show. */
function publishedAndOpen(deps: Pick<TaskFlowDeps, "codeHosts">, task: TaskRecord): boolean {
  const workflow = task.workflow;
  const pullRequests = workflow?.pullRequests ?? [];
  if (workflow?.definitionVersion !== "1.1.0" || deps.codeHosts === undefined || task.closedAt !== undefined || pullRequests.length === 0) return false;
  // OP-SMOKEFIX 1227: a task that has ended (`taskHasEnded`: also a stage already merged or closed) is asked nothing: the proof reads its holds as final by that same test (`withEndedReviews`), so the pass never changes what they read.
  if (taskHasEnded(task, workflow)) return false;
  // OP-ALLREPOS 1226: and the change's every repository has its pull request (see `unlessAllOpen`).
  return pullRequests.every((entry) => entry.candidateDigest === workflow.candidate?.digest && !pullRequestEnded(entry)) && everyChangedRepositoryHasPullRequest(workflow);
}

/** Whether the reviews of the code have been counted `TEST_REVIEW_GIVE_UP_MS` (from the later of its verify and its checks: `reviewClockOf`; a row with no time of its own never is: it is bounded by its looks). */
function pastReviewTime(deps: Pick<TaskFlowDeps, "now">, input: Pick<SweepReviewInput, "workflow" | "candidate" | "kept">): boolean {
  const verifiedAt = typeof input.kept["verifiedAt"] === "string" ? Date.parse(input.kept["verifiedAt"]) : Number.NaN;
  const from = reviewClockOf(input.workflow, input.candidate.digest, verifiedAt);
  return !Number.isNaN(from) && (deps.now?.() ?? new Date()).getTime() - from >= TEST_REVIEW_GIVE_UP_MS;
}

/**
 * W9: ends every review still owed for this code: each is kept as a final "couldn't check" (`TEST_REVIEW_GAVE_UP`, no call), and the descriptions get the new words. Marked done on the verified row once it ended (or found
 * nothing owed), so it is not read again; one that waits (another asker holds a claim) or found no diff to read is tried again by a later sweep (the Check's own limit is the last word on the card).
 */
async function endOwedTestReviews(deps: TaskFlowDeps, task: TaskRecord, input: SweepReviewInput, state: "unsettled" | "none"): Promise<OwedReviewsOutcome> {
  // A kept row holds the test text of this code (`noteOwed`), so the end needs no diff; with no row, the diff is read first.
  const outcome = await askOwedTestReviews(deps, task, input, { giveUp: true, rowKept: state === "unsettled" });
  log(deps, { event: "test_review.gave_up", taskId: task.taskId, outcome });
  if (outcome !== "reviewed" && outcome !== "already" && outcome !== "not_applicable") return outcome;
  // BV9P review F1, BV9W: the combined outcome reads "reviewed" when the test reviews ended even if an owed review could not be ended (its claim held elsewhere, no time, a read that failed). Marking the end then took the task
  // off the pass for good while a row stayed held. The end is marked only once no owed review holds a row; a later sweep ends it (`owedReviewsAfterTests`).
  if (await reviewsOwedNow(deps, task, input) && (await endTableHeldTests(deps, task, input) === 0 || await reviewsOwedNow(deps, task, input))) return "waiting";
  await countOnVerifiedRow(deps, input, ["testReviewGaveUp", true]);
  return "ended";
}

/** REVIEW-LB-2318: the end's last word on a test review the table still holds under keys its asker did not write (`endHeldTestReviews`, no call), on the store the pass is built on. Never throws (0: nothing kept). */
async function endTableHeldTests(deps: TaskFlowDeps, task: TaskRecord, input: SweepReviewInput): Promise<number> {
  try {
    const { proof } = await descriptionInputsOf(deps, task, input.workflow, input.candidate.digest, lookOfRow(input.kept, input.workflow));
    const kept = await endHeldTestReviews({ ...deps, store: input.pass.paidStore ?? deps.store }, input.location.workspaceKey, input.workflow, proof, keptReadOf(input.kept));
    if (kept > 0) {
      log(deps, { event: "test_review.held_ended", taskId: task.taskId, kept });
      await markTextsForRewrite(deps, task, input);
    }
    return kept;
  } catch {
    return 0;
  }
}

/**
 * OP-TICK 1225: an end the table made changes what every surface reads, and the pull request's text (written while those rows were still held, or not at all when a read failed) must follow. The ending writes no text itself: it marks
 * the descriptions owed on the verified row, and the existing bounded retry (`retryDescriptions`, `DESCRIPTION_TRIES_MAX`) writes them from the proof as it is then. Never throws (a mark that is not kept is the end's last word as before).
 */
async function markTextsForRewrite(deps: TaskFlowDeps, task: TaskRecord, input: SweepReviewInput): Promise<void> {
  try {
    const hosts = await descriptionTargetsOf(deps, task, input.workflow.pullRequests ?? []);
    if (hosts.length === 0) return;
    await keepPendingDescriptions(input.pass.paidStore === undefined ? deps : { ...deps, store: input.pass.paidStore }, verifiedFilesKey(input.location.workspaceKey, input.candidate.digest), hosts.map((host) => host.number));
  } catch {
    // The mark could not be kept: the text is read again whenever a later verify rewrites it.
  }
}

/** Whether the publication verified this code at least `TEST_REVIEW_QUIET_MS` ago (the review is its to ask until then); a row with no time of its own never is. */
function quietSinceVerified(deps: Pick<TaskFlowDeps, "now">, kept: Record<string, unknown>): boolean {
  // Lane R: the merge job verified this code and left its reviews to the review pass (no publication asks them): there is no quiet time to leave.
  if (kept["testReviewsByPass"] === true) return true;
  const verifiedAt = typeof kept["verifiedAt"] === "string" ? Date.parse(kept["verifiedAt"]) : Number.NaN;
  return !Number.isNaN(verifiedAt) && (deps.now?.() ?? new Date()).getTime() - verifiedAt >= TEST_REVIEW_QUIET_MS;
}

const countOf = (value: unknown): number => (typeof value === "number" ? value : 0);

/** Writes one of the sweep's counts on the verified row, on the store the pass is built on: a count the spent pass refused never counted, and the sweep asked (and paid) on every pass (beta 1214). */
const countOnVerifiedRow = (deps: TaskFlowDeps, input: SweepReviewInput, [field, value]: ["testReviewSweeps" | "testReviewWaits", number] | ["testReviewGaveUp", true]): Promise<unknown> =>
  (input.pass.paidStore ?? deps.store).update({ key: verifiedFilesKey(input.location.workspaceKey, input.candidate.digest), ops: [change.set(field, value)], condition: when.present() }).catch(() => undefined);

/**
 * Fix 4 (1214): reads one file of a pull request's repository at the head commit Rovara checked, for the test review's context (the whole test files and the files they read). A repository with no pull request or no head is
 * not read. Throws what the host throws; the context reader stops at the first failure.
 */
function headFileReader(deps: Pick<TaskFlowDeps, "companyId">, targets: ReadonlyArray<{ host: CodeHost; url: string; repositoryId: string }>, pullRequests: ReadonlyArray<{ repositoryId: string; headSha?: string | undefined }>): HeadFileReader {
  return async (repository, path) => {
    const target = targets.find((entry) => entry.repositoryId === repository) ?? (repository === undefined && targets.length === 1 ? targets[0] : undefined);
    const head = target === undefined ? undefined : pullRequests.find((entry) => entry.repositoryId === target.repositoryId)?.headSha;
    if (target === undefined || head === undefined || head === "") return undefined;
    return target.host.fileAtRevision({ url: target.url }, path, head, { orgId: deps.companyId }, { maxBytes: REVIEW_CONTEXT_FILE_MAX_CHARS * 4, timeoutMs: 10_000 });
  };
}

/**
 * One pull request's files read from the host: `"empty"` when its empty list is the truth (`emptyListIsTrue`: the candidate says the repository is unchanged, or the head holds its base's tree), undefined when it cannot be read now
 * (not open, moved, no repository, or an empty list not shown to be true: read again later).
 */
async function hostDiffOf(deps: TaskFlowDeps, task: TaskRecord, input: { project: Awaited<ReturnType<TaskFlowDeps["projects"]["revision"]>>; pullRequest: NonNullable<WorkflowSnapshot["pullRequests"]>[number]; beforeRequest: (() => void) | undefined }): Promise<{ files: ChangeRequestFile[]; complete: boolean } | "empty" | undefined> {
  const { project, pullRequest, beforeRequest } = input;
  const definition = project?.definition.repositories.find((entry) => entry.name === pullRequest.repositoryId);
  if (definition === undefined || deps.codeHosts === undefined) return undefined;
  const host = codeHostForRecord(deps.codeHosts, definition);
  const raw = await pullRequestFilesOf(deps, { host, url: definition.url, pullRequest, kept: undefined, beforeRequest });
  if (typeof raw === "string") return undefined;
  if (raw.files.length > 0) return raw;
  const target = { host, repositoryId: pullRequest.repositoryId, repositoryUrl: definition.url, number: pullRequest.number, headSha: pullRequest.headSha ?? "" };
  return await emptyListIsTrue(task.workflow ?? {}, target, { orgId: deps.companyId }, beforeRequest) ? "empty" : undefined;
}

/**
 * W9: the files of each pull request read from the host at the head Rovara recorded (`pullRequestFilesOf`), for a code whose diff was not kept (a follow-up push before its diff was recorded). Undefined when any cannot be read
 * now (a pull request not open or moved, a repository not in the project, the pass's allowance used up, a host that did not answer): a later sweep reads again. Throws only a code host's rate limit.
 */
async function hostDiffsOf(deps: TaskFlowDeps, task: TaskRecord, pullRequests: NonNullable<WorkflowSnapshot["pullRequests"]>, beforeRequest: (() => void) | undefined): Promise<Map<string, { files: ChangeRequestFile[]; complete: boolean }> | undefined> {
  if (deps.codeHosts === undefined || pullRequests.length === 0) return undefined;
  try {
    const project = await deps.projects.revision(task.project, task.startingRevision);
    const read = new Map<string, { files: ChangeRequestFile[]; complete: boolean }>();
    for (const pullRequest of pullRequests) {
      const diff = await hostDiffOf(deps, task, { project, pullRequest, beforeRequest });
      if (diff === undefined) return undefined;
      if (diff !== "empty") read.set(pullRequest.repositoryId, diff);
    }
    return read;
  } catch (error) {
    if (hostRateLimitRetryAt(error) !== undefined) throw error;
    log(deps, { event: "test_review.diff_unread", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" });
    return undefined;
  }
}

interface SweepReviewInput { workflow: WorkflowSnapshot; candidate: { digest: string }; kept: Record<string, unknown>; location: Awaited<ReturnType<typeof workspaceKeys>>; beforeRequest?: (() => void) | undefined; pass: VerifyPassOptions}

/**
 * Asks the owed reviews from the patches the publication kept and, when one was kept, rewrites the descriptions with the new words. W9: a follow-up head whose diff was not kept has its files read from the host (as
 * `verifyPublishedChanges` does); with neither, there is no test text to show a reviewer (asking would keep "nothing to read" for good), so nothing is asked: `no_diff`. `giveUp`: every review still owed is ended (`endOwedTestReviews`).
 */
async function askOwedTestReviews(deps: TaskFlowDeps, task: TaskRecord, input: SweepReviewInput, mode: { giveUp?: true; rowKept?: boolean } = {}): Promise<TestReviewRunOutcome | "no_diff"> {
  const { workflow, candidate, kept, location, beforeRequest, pass } = input;
  const pullRequests = workflow.pullRequests ?? [];
  const stored = await publishedDiffsOf(deps, location.workspaceKey, candidate.digest, pullRequests);
  // OP-EVIDENCE-HOLD 1226 (round 3): with no diff kept the host would be read for the files and the heads; a proof held by an input that could not be read asks nothing of it, so the hold is looked at first (the inputs are read once, as below).
  let inputs = stored === undefined ? await descriptionInputsOf(deps, task, workflow, candidate.digest, lookOfRow(kept, workflow)) : undefined;
  if (inputs?.proof?.readsFailed === true) return "waiting";
  const published = stored ?? await hostDiffsOf(deps, task, pullRequests, beforeRequest)
    // Ending the reviews of a kept row asks nothing and reads its test text from the row (`sourcesFor`): no diff is needed.
    ?? (mode.giveUp === true && mode.rowKept === true ? new Map<string, { files: ChangeRequestFile[]; complete: boolean }>() : undefined);
  if (published === undefined) return "no_diff";
  const files = [...published].flatMap(([repositoryId, diff]) => tierFilesOfRead(repositoryId, diff).files);
  inputs ??= await descriptionInputsOf(deps, task, workflow, candidate.digest, lookOfRow(kept, workflow));
  const read: ChangedFilesRead = { files: Array.isArray(kept["files"]) ? kept["files"] as ChangedFilesRead["files"] : [], complete: kept["complete"] === true };
  const hosts = await descriptionTargetsOf(deps, task, pullRequests);
  // Ending the reviews makes no call, so it reads no file at the head for a reviewer.
  const late = lateChecksAfterEnd(workflow, candidate.digest, typeof input.kept["verifiedAt"] === "string" ? Date.parse(input.kept["verifiedAt"]) : Number.NaN);
  const reviewed = await testReviewsInPass(deps, task, { workflow, proof: inputs.proof, read, files, ...(late ? { kindsEnded: true as const } : {}), ...(mode.giveUp === true ? { giveUp: true as const } : { readHeadFile: headFileReader(deps, hosts, pullRequests) }) }, pass);
  if (reviewed !== "reviewed") return reviewed;
  await rewriteAfterReview(deps, task, input, { inputs, read, hosts });
  return reviewed;
}

/** A kept answer changes the words: every description of the code is rewritten (noted first on the pass's own store, so a pass that runs out leaves them to `retryDescriptions`, not stale for good). */
async function rewriteAfterReview(deps: TaskFlowDeps, task: TaskRecord, input: SweepReviewInput, at: { inputs: DescriptionInputs; read: ChangedFilesRead; hosts: Awaited<ReturnType<typeof descriptionTargetsOf>> }): Promise<void> {
  const { workflow, candidate, location, beforeRequest, pass } = input;
  const paying: TaskFlowDeps = pass.paidStore === undefined ? deps : { ...deps, store: pass.paidStore };
  const verifiedKey = verifiedFilesKey(location.workspaceKey, candidate.digest);
  await keepPendingDescriptions(paying, verifiedKey, at.hosts.map((host) => host.number));
  await writeTextsAndSettle(deps, task, { workflow, candidate, inputs: { ...at.inputs, proof: await proofWithKeptTestRules(deps, task, workflow, at.inputs.proof, { verified: lookOfRow(input.kept, input.workflow) }) }, hosts: at.hosts, read: at.read, location, beforeRequest, settleOn: paying });
}

/** What follows the owed reviews' run: the pass waits, ends with the run's outcome, or (reviewed) writes the texts again from the settled proof. */
async function afterOwedRun(deps: TaskFlowDeps, task: TaskRecord, input: SweepReviewInput, inputs: DescriptionInputs, looked: TestReviewRunOutcome): Promise<OwedReviewsOutcome> {
  const { workflow, kept, pass } = input;
  if (looked === "waiting") { pass.onReviewWaiting?.(); return "waiting"; }
  if (looked !== "reviewed") return looked === "unavailable" ? "failed" : looked;
  pass.onReviewAsked?.();
  const read: ChangedFilesRead = { files: Array.isArray(kept["files"]) ? kept["files"] as ChangedFilesRead["files"] : [], complete: kept["complete"] === true };
  await rewriteAfterReview(deps, task, input, { inputs, read, hosts: await descriptionTargetsOf(deps, task, workflow.pullRequests ?? []) });
  return "reviewed";
}

/**
 * BV9P review F2, BV9W: the owed reviews (`owed-reviews.ts`: the measure review, the picture check) a code still owes once its test reviews are settled or ended (W9/D2). Read from the proof every surface reads, so a row the
 * table holds is always asked here: a task in flight at the release, a review cut by an outage after the tests settled, pictures read late. Each is asked as on the pass (its claim, its time, the estimate gate) and ends as
 * there: an answer, a final failure, its attempts, or (`pastOwnTime`, from when it was first owed) a final "couldn't check" with no call. Nothing owed: `settled`. Never throws but for a code host's rate limit.
 */
async function owedReviewsAfterTests(deps: TaskFlowDeps, task: TaskRecord, input: SweepReviewInput, inputs: DescriptionInputs): Promise<OwedReviewsOutcome> {
  const { workflow, pass } = input;
  // OP-EVIDENCE-HOLD 1226: a proof whose input could not be read asks no owed review and ends none (its pictures and measures are what the read lost); the task stays due.
  if (inputs.proof?.readsFailed === true) return "waiting";
  try {
    const owing = OWED_REVIEW_KINDS.filter((kind) => kind.owedOf(inputs.proof).length > 0);
    if (owing.length === 0) return "settled";
    let looked: TestReviewRunOutcome = "already";
    for (const kind of owing) {
      const giveUp = await pastOwnTime(deps, task, kind, { workflow, proof: inputs.proof });
      const outcome = await kind.run(deps, task, { workflow, proof: inputs.proof, paidStore: pass.paidStore, endsAt: pass.endsAt, ...(giveUp ? { giveUp: true as const } : {}), onNeedsTime: pass.onReviewNeedsTime });
      log(deps, { event: "owed_review.sweep", taskId: task.taskId, review: kind.name, outcome, giveUp });
      looked = combinedReviewOutcome(looked, outcome);
    }
    return await afterOwedRun(deps, task, input, inputs, looked);
  } catch (error) {
    if (hostRateLimitRetryAt(error) !== undefined) throw error;
    log(deps, { event: "owed_review.sweep_failed", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" });
    return "failed";
  }
}

/** What a description of the task's code is built from that does not depend on the repository: the plan, the proof, the second review, the Linear key, who accepted what, the browser lines. Read once for a task's code. */
export interface DescriptionInputs {
  plan: Awaited<ReturnType<typeof approvedCodingPlan>> | undefined;
  proof: Awaited<ReturnType<NonNullable<NonNullable<TaskFlowDeps["designReview"]>["proofContext"]>>> | undefined;
  secondLines: readonly string[];
  /** What Rovara picked for each job of the task and why, as plain lines (none before any pick). */
  modelPickLines: readonly string[];
  secondStatus: ReturnType<NonNullable<NonNullable<TaskFlowDeps["secondReview"]>["prStatus"]>> | undefined;
  linearIssueKey: string | undefined;
  acceptedBy: Awaited<ReturnType<typeof acceptedByOf>> | undefined;
  /** Owner decision 2026-12-11: the safety checks a named person went past with a reason ("Approved anyway by <name>: <reason>", "Hold released by <name>: <reason>"): shown on the description and the proof, never hidden. */
  overrideLines: readonly string[];
  browserLines: readonly string[];
  /** L4-SC (#916): one line per mock the plan approved for this task (task-only, made by Rovara, not yet the project's setup). */
  setupLines: readonly string[];
  /** L4-U5: the one line about the setup when it was re-checked for this task (none when there was no drift). */
  setupLine: string | undefined;
  /** W-PREP: what the task's own preparation could not do with the project's setup (none when it did it all, or no outcome was reported). */
  prepareLines: readonly string[];
  /** The step that stopped the task's own setup, with its command and the scrubbed end of its output (none when the setup finished or no outcome was reported). */
  setupFailure: SetupFailureView | undefined;
  /** The setup this task ran (its pinned Environment's install steps, how far they got) and each repository's folder: what a documented command is matched against (absent when not known: none is reported as run). */
  documentedSetup: { setup: DocumentedCommandSetup; repositoryPaths: Record<string, string> } | undefined;
  /** L4-EVW4 (DEC 254zzz43): "Eval not read: setup needed", when the project's eval card was set aside with "Not now" and an eval is still not readable. */
  evalSetupLines: readonly string[];
  /** OP-EVIDENCE-HOLD 1226: a record the text names (who accepted a finding, a safety check gone past, the browser run's lines) could not be read: no text is written from these inputs. */
  linesFailed: boolean;
}

/**
 * Reads the description's inputs for one candidate. The one place both the description (`verifyPublishedChanges`) and the "Rovara" Check's verdict (`pull-request-verdict.ts`) take them from, so the two say the same words
 * (design pr-redesign.md rule 2.1.7). Every read that fails leaves its input out (a description never waits on, or fails because of, one of them).
 */
export async function descriptionInputsOf(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot, candidateDigest: string, known?: VerifiedLook): Promise<DescriptionInputs> {
  // Rung 1: the reviews of Rovara's own tests kept for this code (none yet on the pass that asks for them), so every page words a requirement the same way.
  // OP-EVIDENCE-HOLD 1226: the inputs of the proof are read under the one watch (`proof-inputs.ts`): a read that failed holds every requirement (`readsFailed`) and no text is written from it.
  const { plan, proof } = (await watchedProofInputs(deps, async (watched, failures) => {
    const read = await planOfTask(watched, workflow, failures);
    return { plan: read.plan, proof: await proofOfTaskInputs(watched, task, workflow, candidateDigest, { plan: read.plan, planFailed: read.failed, failures, known }) };
  })).value;
  const secondLines = deps.secondReview?.prLines(task, candidateDigest, workflow.acceptedFindings) ?? []; const secondStatus = deps.secondReview?.prStatus?.(task, candidateDigest, workflow.acceptedFindings);
  const linearIssueKey = await ticketIssueKeyOf(deps, task);
  // Who accepted which finding is shown when it can be read; a read that fails leaves it out of the description (logged by error name only).
  // OP-EVIDENCE-HOLD 1226 (round 2): a line whose read FAILED is not a line there is none of (the records of a safety check gone past, who accepted a finding, the browser run's lines): the text is then not written (`linesFailed`), the mark stays, and the next pass writes it.
  let linesFailed = false;
  const unread = (event: string) => (error: unknown): undefined => { linesFailed = true; log(deps, { event, taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" }); return undefined; };
  const acceptedBy = await acceptedByOf(deps.store, task.taskId, candidateDigest).catch(unread("build_step.accepted_by_unreadable"));
  const overrideLines = await readOverrideLines(deps.store, task.taskId, candidateDigest).catch(unread("build_step.overrides_unreadable")) ?? [];
  // TE-H1: what the browser evidence run showed for exactly this code, as fixed text lines (none on an install without it, or for a run that took none).
  const browserLines: readonly string[] = (await watchUnavailable(() => { linesFailed = true; }, () => Promise.resolve(deps.browserEvidence?.linesOf(task, candidateDigest)).catch(unread("build_step.browser_lines_unreadable")))) ?? [];
  const setupLines = mockPrLines(plan?.setupChanges);
  // L4-U5: the one line about the setup when it was re-checked for this task (none when there was no drift).
  const setupLine = await setupPullRequestLineOf(deps, task.project, task.taskId).catch(() => undefined);
  const evalSetupLine = await evalSetupNeededLine(deps, task.project);
  const documentedSetup = await documentedSetupOf(deps, task).catch(() => undefined);
  const modelPickLines = modelPickLinesOf(await picksOfTask(deps, task));
  return { plan, proof, documentedSetup, secondLines, modelPickLines, secondStatus, linearIssueKey, acceptedBy, overrideLines, browserLines, setupLines, setupLine, prepareLines: prepareLinesOf(task), setupFailure: setupFailureOf(task), evalSetupLines: evalSetupLine === undefined ? [] : [evalSetupLine], linesFailed };
}

/**
 * The setup THIS task ran, for the documented commands: the install steps of the Environment the task pinned when it started (the list its worker is sent; the project's own `definition.setup` is never run), with the folder
 * each ran in, and how far they got by the task's own recorded outcome. No pin or no project revision: not known.
 */
export async function documentedSetupOf(deps: Pick<TaskFlowDeps, "store" | "companyId" | "projects">, task: Pick<TaskRecord, "project" | "startingRevision" | "environmentPin" | "setupOutcome">): Promise<DescriptionInputs["documentedSetup"]> {
  if (task.environmentPin === undefined) return undefined;
  const revision = await deps.projects.revision(task.project, task.startingRevision);
  if (revision === undefined) return undefined;
  const repositories = environmentRepositoriesOf(revision.definition.repositories);
  const use = await environmentOfPins(deps.store, deps.companyId, task.project, task.environmentPin, repositories);
  return {
    setup: { steps: use.setup.map((command) => ({ cwd: command.cwd, text: commandText(command) })), reached: setupReachedOf(readSetupOutcomeOrUnfinished(task.setupOutcome)) },
    repositoryPaths: Object.fromEntries(repositories.map((repository) => [repository.name, repository.path])),
  };
}

/** The description's context for one repository: the inputs, plus what depends on the repository (its changed files, the order lines, the lessons its readers may read). */
export function descriptionContextOf(inputs: DescriptionInputs, own: { changedFiles?: ChangedFilesRead | undefined; mergeOrderLines: readonly string[]; lessonsUsed: LessonsUsedSection | undefined }): PullRequestBodyContext {
  const { acceptedBy, overrideLines, linearIssueKey, secondLines, modelPickLines, secondStatus, proof, browserLines, setupLines, setupLine, prepareLines, setupFailure, evalSetupLines, documentedSetup } = inputs;
  return {
    ...(documentedSetup === undefined ? {} : { documentedCommandSetup: documentedSetup.setup, repositoryPaths: documentedSetup.repositoryPaths }),
    ...(setupLine === undefined ? {} : { setupLine }),
    ...(prepareLines.length === 0 ? {} : { prepareLines }),
    ...(setupFailure === undefined ? {} : { setupFailure }),
    ...(setupLines.length === 0 ? {} : { setupLines }),
    ...(evalSetupLines.length === 0 ? {} : { evalSetupLines }),
    ...(own.changedFiles === undefined ? {} : { changedFiles: own.changedFiles }),
    ...(own.mergeOrderLines.length === 0 ? {} : { mergeOrderLines: own.mergeOrderLines }), ...(acceptedBy === undefined ? {} : { acceptedBy }), ...overrideContext(overrideLines), ...(linearIssueKey === undefined ? {} : { linearIssueKey }),
    ...(own.lessonsUsed === undefined ? {} : { lessonsUsed: own.lessonsUsed }), ...(secondLines.length === 0 ? {} : { secondReviewLines: secondLines }), ...modelPickContext(modelPickLines), ...(secondStatus === undefined ? {} : { secondReview: secondStatus }),
    ...(proof === undefined ? {} : { proof }), ...(browserLines.length === 0 ? {} : { browserEvidenceLines: browserLines }),
  };
}


/**
 * The Linear issue the task's session follows (the ticket intake started it from): the pull request's description then says `Fixes <KEY>`, which Linear's own GitHub integration closes the issue on when it merges.
 * A read that fails leaves the line out (the next rewrite of the description adds it). 51 gap: the closing line is Linear's; a second tracker would need its own behind the Tracker port.
 */
export async function ticketIssueKeyOf(deps: Pick<TaskFlowDeps, "sessionBindings" | "companyId">, task: Pick<TaskRecord, "sessionId">): Promise<string | undefined> {
  if (deps.sessionBindings === undefined || task.sessionId === undefined) return undefined;
  try {
    return linearIssueKeyOfBindings(await deps.sessionBindings.read(deps.companyId, task.sessionId));
  } catch {
    return undefined;
  }
}

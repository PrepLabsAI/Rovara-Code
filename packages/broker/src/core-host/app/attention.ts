// Lane L12, slice 4: what the owner needs to see about a task besides its plan, in Rovara's fixed words: why it stopped and asks, where its pull request stands, what it is doing about it, and the questions it waits on.
// One reader for the task page and for the session views (the sessions' "step" and status), so they cannot say different things. A name from CI or a worker is redacted and flattened to one line; no sentence here is
// a worker's or a person's.
import {
  CI_FIX_ROUNDS_MAX, CI_STATE_WORDS, ciNoneWords, blockReasonSentence, rovaraWords, WORKFLOW_BLOCK_REASONS, redactText, workflowFixRounds,
  mergeBoxProofWords, proofChecksSentence, provedByWords, type MergeTrackingItem, type ProofSummary, type TaskStatus, type WorkflowSnapshot,
} from "@agentx/contracts";
import type { AttentionView } from "../../core/page-views.js";
import { readyToMerge } from "../../core/merge/merge-tracking.js";
import { ownChecksOf } from "../../core/merge/merge.js";
import { growthOwedOf, growthStepOf } from "../../core/merge/grown-owed.js";
import { readMergeTracking } from "../../core/merge/store.js";
import { personMergeView, readTaskStandings, type PersonMergeView } from "../../core/merge/merge-standing.js";
import { CHANGED_OUTSIDE_NOTE } from "../../core/build-step/head-check.js";
import { pullRequestRecordOf } from "../../core/build-step/records.js";
import { AutoFixAskSchema, autoFixAskReasonSentence, autoFixCodeSentence, disputedCheckLines } from "../../developer/autofix-messages.js";
import { blockedWhyOf, type KeepGoingFacts } from "../../core/task-view/blocked-why.js";
import { mergeStandingStatus } from "../../core/task-view/status.js";
import { keepGoingFactsOf } from "../keep-going-card.js";
import { TASK_STATUS_NEXT_MAX, TASK_STATUS_REASON_MAX } from "@preplabsai/rovara-code-api";
import type { TaskFlowDeps } from "../../core/task-flow/deps.js";
import type { TaskRecord } from "../../core/task-flow/records.js";

/** A sentence cut to a limit on one line, with an ellipsis when it was longer. */
const cut = (text: string, max: number): string => { const one = text.replace(/\s+/gu, " ").trim(); return Array.from(one).length <= max ? one : `${Array.from(one).slice(0, max - 3).join("").trimEnd()}...`; };
const line = (text: string, max = 200): string => Array.from(redactText(text).replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim()).slice(0, max).join("");
/** The stages whose blocked step the owner can run again from the page. */
const RETRY_STAGES = new Set(["UNDERSTAND", "PLAN", "PLAN_CRITIQUE", "IMPLEMENT", "VERIFY", "REVIEW", "PULL_REQUEST"]);

export const retryableBlock = (workflow: WorkflowSnapshot): boolean =>
  workflow.state === "BLOCKED" && (RETRY_STAGES.has(workflow.stage) || (workflow.stage === "WAIT_FOR_MERGE" && workflow.blockReason === WORKFLOW_BLOCK_REASONS.pullRequestUpdateFailed));

export { readyToMerge };

const CI_WORDS: Record<MergeTrackingItem["ci"], string> = { none: `${CI_STATE_WORDS.none}: no checks run on it`, unreadable: CI_STATE_WORDS.unreadable, required_missing: CI_STATE_WORDS.required_missing, pending: "its checks are running", passing: "its checks pass", failing: "its checks are failing" };
/** What the pull request's CI stands at, in words: a settled "none" says why (no CI on the repository, or nothing ran on this pull request where the repository has workflow files). */
const ciWordsOf = (item: Pick<MergeTrackingItem, "ci" | "ciNoneReason">): string => (item.ci === "none" ? `${ciNoneWords(item.ciNoneReason)}: no checks run on it` : CI_WORDS[item.ci]);
/** The pull request words for a settled "none" across the task's items: "nothing ran" is true of every one of them, so it is said as soon as one of them reads so. */
const noCiWordsOfItems = (items: readonly MergeTrackingItem[]): string => ciNoneWords(items.some((entry) => entry.ci === "none" && entry.ciNoneReason === "nothing_ran") ? "nothing_ran" : undefined);
const REVIEW_WORDS: Record<MergeTrackingItem["review"], string> = { not_requested: "no review asked for yet", requested: "waiting for a review", approved: "approved", changes_requested: "changes were requested" };

export interface TaskAttention {
  view: AttentionView;
  /** The one line the sessions show for the step (absent: the plan stages' own words apply). */
  step?: string;
  /** The status model's words, when the pull request or an ask changes what the default would say. */
  display?: TaskStatus;
}

/** What a pull request that is not ready yet is waiting for, in the one line the sessions show. */
function waitingStepOf(items: readonly MergeTrackingItem[]): string {
  if (items.some((entry) => entry.ci === "failing")) return "Waiting to fix failing checks";
  if (items.some((entry) => entry.ci === "unreadable")) return "CI not readable";
  if (items.some((entry) => entry.ci === "required_missing")) return CI_STATE_WORDS.required_missing;
  if (items.some((entry) => entry.ci === "none" && entry.draft)) return `${noCiWordsOfItems(items.filter((entry) => entry.ci === "none" && entry.draft))}: left as a draft`;
  if (items.some((entry) => entry.ci === "pending" || entry.draft)) return "Waiting for the pull request's checks";
  if (items.some((entry) => entry.review === "changes_requested")) return "Changes requested on the pull request";
  if (items.some((entry) => entry.review === "requested")) return items.some((entry) => entry.ci === "none") ? `${noCiWordsOfItems(items.filter((entry) => entry.ci === "none"))}; waiting for a review` : "Checks pass; waiting for a review";
  return "Watching the pull request";
}

/** Active work takes precedence over the pull request's previous readiness. */
function activeMergeStep(workflow: WorkflowSnapshot, items: readonly MergeTrackingItem[]): string | undefined {
  const sync = workflow.branchSync;
  if (sync !== undefined) {
    const base = items.find((item) => item.repositoryId === sync.repositoryId && item.number === sync.number)?.baseBranch;
    return `Updating the branch with ${line(base ?? "its base", 80)}`;
  }
  if (workflow.fixSource === "ci") {
    const checks = (workflow.fixProblems ?? []).slice(0, 3).map((name) => line(name, 60)).join(", ") || "a check";
    return `Fixing failing checks, round ${String(workflowFixRounds(workflow).ci)} of ${String(CI_FIX_ROUNDS_MAX)}: ${checks}`;
  }
  if (workflow.fixSource === "tests") return "Strengthening a test the review said does not check its requirement";
  return workflow.fixSource === "conflict" ? "Resolving a conflict" : undefined;
}

/**
 * What the "Needs you" status says about a blocked task. The words come from the one stop record (`blocked-why.ts`), so the page, Slack and the sessions never say different things about why a task stopped; a task with no record
 * keeps the words it had.
 */
function blockedDisplay(task: TaskRecord, workflow: WorkflowSnapshot, current: NonNullable<Parameters<typeof blockedWhyOf>[0]["autofixAsk"]> | undefined, keepGoing: KeepGoingFacts | undefined): TaskStatus {
  const why = blockedWhyOf({ workflow, taskId: task.taskId, ...(keepGoing === undefined ? {} : { keepGoing }), ...(task.planUnreadable === undefined ? {} : { planUnreadable: task.planUnreadable }), ...(current === undefined ? {} : { autofixAsk: current }) });
  if (why !== undefined) return { state: "needs_you", reason: cut(why.reason, TASK_STATUS_REASON_MAX), next: cut(why.next, TASK_STATUS_NEXT_MAX) };
  return {
    state: "needs_you",
    reason: current === undefined ? "the task is blocked" : autoFixAskReasonSentence(current.reason, current.capUsd, true, current.codes),
    next: retryableBlock(workflow) ? "Retry the step from the task page, or ask for changes." : "Look at the task page.",
  };
}

/**
 * ONE-PLAN 1210 (PLAN.md 5.5, C.8 moment 2): the merge box's proof line, from the task's proof record (`mergeBoxProofWords`, the same words the task page, the description and Slack say), so "Ready to merge" never stands alone beside a
 * proof that is not complete: "Proof: Proven 2 of 2." or "Proof: Not proven: no check covers 2 requirements. Ask for more checks." The record's checks sentence follows.
 */
export function mergeBoxProofLine(summary: ProofSummary): string {
  const words = mergeBoxProofWords(summary);
  const checks = [provedByWords(summary), proofChecksSentence(summary)].filter((part): part is string => part !== undefined).join(" ");
  return [`Proof: ${words.sentence.replace(/\.$/u, "")}.`, ...(words.canAskForChecks ? ["Ask for more checks."] : []), ...(checks === "" ? [] : [checks])].join(" ");
}

/** What the owner sees and answers, and the words the sessions use, for one task. */
/** The line that says which fix Rovara is making, while it is not blocked. */
function fixingLineOf(workflow: WorkflowSnapshot, ciRound: number): string | undefined {
  if (workflow.state === "BLOCKED") return undefined;
  if (workflow.fixSource === "ci") return `Rovara is fixing failing checks (round ${String(ciRound)} of ${String(CI_FIX_ROUNDS_MAX)}).`;
  if (workflow.fixSource === "conflict") return `Rovara is resolving a conflict with the base branch.`;
  return workflow.fixSource === "tests" ? `Rovara is strengthening a test the review said does not check its requirement (round 1 of 1).` : undefined;
}

/**
 * The merge box's line and the sessions' step and status for a task that waits for its merge. A change that grew says what it still owes. Otherwise `merge` is the stored standing's view (undefined: the pull requests do not
 * read ready yet): Ready to merge only where the standing is (the Check is green); Review needed says the card's own ask as the step ("Review before merging", "Waiting on a GitHub review") and is a "Needs you" with the
 * card's headline as the next step; a head Rovara is still checking says so.
 */
function mergeStatusOf(growth: ReturnType<typeof growthOwedOf>, merge: PersonMergeView | undefined, items: readonly MergeTrackingItem[]): { line: string; step: string; display: TaskStatus } {
  if (growth !== undefined) return { line: growth.words, step: growthStepOf(growth), display: { state: growth.state === "reviewing" ? "checking" : "needs_you", reason: growth.reason, next: growth.next } };
  if (merge?.kind === "ready") return { line: "Ready to merge. Rovara never merges by itself: a person merges it on the code host.", step: "Ready to merge", display: { state: "ready_to_merge", next: "Review the pull request and merge it on the code host." } };
  // Batch RV: Review needed and Checking say the served status's own words (`mergeStandingStatus`, the task view's rule), so the session lists, MCP get_task and the Code API rows say the same line.
  const words = merge === undefined ? undefined : { kind: merge.kind, ask: merge.ask.ask, headline: merge.ask.headline };
  if (merge?.kind === "review") return { line: merge.ask.headline, step: merge.ask.ask, display: mergeStandingStatus(words) };
  if (merge !== undefined) return { line: "Rovara is watching it. It is not ready to merge yet.", step: merge.ask.ask, display: mergeStandingStatus(words) };
  const step = waitingStepOf(items);
  return { line: "Rovara is watching it. It is not ready to merge yet.", step, display: { state: "checking", reason: step.toLowerCase(), next: "Rovara keeps watching; it tells you when the pull request is ready to merge." } };
}

export async function attentionOf(deps: Pick<TaskFlowDeps, "store" | "companyId" | "mergeOrderLines" | "ciWaitLines"> & Partial<Pick<TaskFlowDeps, "taskMaximumUsd" | "taskCapUsd" | "taskSpendUsd">> & { proofSummary?: ((task: TaskRecord) => Promise<ProofSummary | undefined>) | undefined }, task: TaskRecord): Promise<TaskAttention> {
  const workflow = task.workflow;
  if (workflow === undefined) return { view: {} };
  const view: AttentionView = {};
  let step: string | undefined;
  let display: TaskStatus | undefined;

  // ---- Rovara's ask
  if (workflow.state === "BLOCKED") {
    const ask = AutoFixAskSchema.safeParse(task.autofixAsk);
    const current = ask.success && ask.data.workflowRevision === workflow.revision ? ask.data : undefined;
    const lines = [
      ...(workflow.blockReason === undefined ? [] : [blockReasonSentence(line(rovaraWords(workflow.blockReason), 400))]),
      ...(current === undefined ? [] : [`Why I'm asking you: ${autoFixAskReasonSentence(current.reason, current.capUsd, true, current.codes)}`, ...disputedCheckLines(workflow, current.reason), ...current.codes.slice(0, 5).map((code) => autoFixCodeSentence(code))]),
    ];
    if (lines.length > 0) view.ask = { lines, retry: retryableBlock(workflow) };
    display = blockedDisplay(task, workflow, current, await keepGoingFactsOf(deps, task));
  }

  // ---- questions
  const asked = workflow.intent?.assessment;
  if (workflow.stage === "UNDERSTAND" && workflow.state === "WAITING" && asked?.kind === "questions" && workflow.intent !== undefined) {
    view.questions = { round: workflow.intent.rounds, items: asked.questions.map((question) => ({ id: question.id, text: question.text, options: (question.options ?? []).map((option) => ({ id: option.id, label: option.label })) })) };
  }

  // ---- the pull request
  if ((workflow.pullRequests ?? []).length > 0 && workflow.stage !== "MERGED" && workflow.stage !== "CLOSED") {
    const items = await readMergeTracking(deps.store, task.taskId, deps.companyId).catch(() => []);
    const lines: string[] = [];
    const rounds = workflowFixRounds(workflow);
    const fixing = fixingLineOf(workflow, rounds.ci);
    if (fixing !== undefined) lines.push(fixing);
    for (const pullRequest of workflow.pullRequests ?? []) {
      const item = items.find((entry) => entry.repositoryId === pullRequest.repositoryId && entry.number === pullRequest.number);
      const record = await pullRequestRecordOf(deps, task.workspaceId, pullRequest.repositoryId, pullRequest.number);
      const name = `${line(pullRequest.repositoryId, 80)} pull request #${String(pullRequest.number)}`;
      if (pullRequest.state === "MERGED") { lines.push(`${name}: merged.`); continue; }
      if (item === undefined) { lines.push(`${name}: not read yet.`); continue; }
      const failing = item.ci === "failing" && item.failingChecks.length > 0 ? `: ${item.failingChecks.slice(0, 3).map((name_) => line(name_, 60)).join(", ")}` : "";
      lines.push(`${name}: ${item.state === "open" ? (item.draft ? "a draft" : "ready for review") : item.state}; ${ciWordsOf(item)}${failing}; ${REVIEW_WORDS[item.review]}; ${item.branch === "conflicted" ? "it conflicts with its base" : item.branch === "behind" ? "it is behind its base" : "it is up to date with its base"}.`);
      // MR4: a failing CI that tests this repository alone, while a repository it depends on waits.
      if (item.ci === "failing") lines.push(...await deps.ciWaitLines?.(task, pullRequest.repositoryId).catch(() => [] as string[]) ?? []);
      if (!item.headByRovara) lines.push("Someone else pushed to it, so Rovara has stopped changing it and only watches.");
      if (record?.changedOutside !== undefined) lines.push(`${CHANGED_OUTSIDE_NOTE.charAt(0).toUpperCase()}${CHANGED_OUTSIDE_NOTE.slice(1)}.`);
    }
    // MR3b: the order the pull requests merge in, and what Rovara does when one was merged ahead of the one it depends on (nothing for one repository or without dependency facts).
    lines.push(...await deps.mergeOrderLines?.(task).catch(() => [] as string[]) ?? []);
    // TIER-GROWTH-MERGE: a change that grew owes the higher level's reviews on its current head. Never "Ready to merge" while it does (the merge view and the press say the same words).
    const growth = growthOwedOf(workflow, items);
    const ready = growth === undefined && items.length > 0 && items.length === (workflow.pullRequests ?? []).length && items.every((entry) => readyToMerge(entry, ownChecksOf(workflow, entry))) && workflow.stage === "WAIT_FOR_MERGE" && workflow.state === "WAITING";
    if (workflow.stage === "WAIT_FOR_MERGE" && workflow.state === "WAITING") {
      // Batch RR (PROD-SMOKE-1219): the pull requests reading ready is only the precondition. Whether it is Ready to merge is the STORED merge standing's (`personMergeView`, the card's and the Check's one projection,
      // merge-standing.ts:1-12), never worked out here: a head whose proof is not complete, or that the code host holds, reads Review needed with the card's own ask.
      const merge = ready ? personMergeView(await readTaskStandings(deps.store, deps.companyId, task.taskId).catch(() => undefined), { pullRequests: workflow.pullRequests }) : undefined;
      const said = mergeStatusOf(growth, merge, items);
      lines.push(said.line);
      const recorded = await deps.proofSummary?.(task).catch(() => undefined);
      if (recorded !== undefined) lines.push(mergeBoxProofLine(recorded));
      step = said.step;
      display = said.display;
    } else if (workflow.state !== "BLOCKED") {
      step = activeMergeStep(workflow, items);
      if (workflow.branchSync !== undefined) display = { state: "building", next: "Checks and reviews follow the branch update." };
    }
    if (lines.length > 0) view.merge = { lines };
  }
  return { view, ...(step === undefined ? {} : { step }), ...(display === undefined ? {} : { display }) };
}

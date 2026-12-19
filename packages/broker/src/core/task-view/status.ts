// F2-A: the person-free status of a task in the ONE status model (`TaskStatus`: a state key, a reason sentence where the state needs one, the next step). This is the switch `core/sessions/display.ts` (K4) held, moved here so the
// stored session summary and the served standing read ONE rule (`stateOf` in `state.ts` calls it). The state key of every case it had is unchanged (it is the stable contract); the sentences now come from the words table
// (`STATUS_LINES`) and a state that needs a person also says what anyone else reads (`nextOthers`). Fixed words only: never task content.
import { STATUS_LINES, TASK_STATUS_NEXT_MAX, TASK_STATUS_REASON_MAX, failureCause, taskStatusFromSession, type SessionStatus, type TaskStatus } from "@agentx/contracts";

export const BUDGET_PAUSE_REASON = STATUS_LINES.spendStopped.reason;
export const BUDGET_PAUSE_NEXT = STATUS_LINES.spendStopped.next;

/** What the status reads of a task: the same facts a session summary holds (`SessionTaskFacts` fits it). */
export interface StatusFacts {
  workflow?: { stage: string; state: string; outcome?: string | undefined; blockReason?: string | undefined; pullRequests?: readonly unknown[] | undefined } | undefined;
  failedPrepare?: { at?: string | undefined; /** The preparation never got a machine in time (not a repository fault). */ noMachine?: true } | undefined;
  budgetPaused?: boolean | undefined;
  /** A person pressed Stop and nothing has started the work again (the standing's own fact): the line says the run finished and waits, never that a person is needed. */
  stoppedByPerson?: boolean | undefined;
  failureCategory?: string | undefined;
}

export interface StatusInput { lastRunFailed?: true | undefined; ended?: boolean; step?: string | undefined }

/**
 * Whether the workflow, read as it is now, asks a person for something (a block, a plan to approve, questions to answer): the one rule `workflowStatus` uses for `needs_you`, so a queued "needs you" notice can be checked against the live
 * task before it is sent (`taskMovedOn`), and a plan that was approved meanwhile is never nagged about.
 */
export function workflowAsksPerson(workflow: { stage: string; state: string }): boolean {
  return workflow.state === "BLOCKED" || (workflow.stage === "PLAN_REVIEW" && workflow.state === "WAITING") || (workflow.stage === "UNDERSTAND" && workflow.state === "WAITING");
}

/** What the workflow's own stage and state say, once nothing outside it (an ended task, a prepare that failed, a budget pause) has spoken. */
function workflowStatus(workflow: NonNullable<StatusFacts["workflow"]>): TaskStatus {
  if (workflowAsksPerson(workflow)) return { state: "needs_you", ...(workflow.state === "BLOCKED" ? STATUS_LINES.blocked : workflow.stage === "PLAN_REVIEW" ? STATUS_LINES.planWaiting : STATUS_LINES.questionsWaiting) };
  if (workflow.stage === "WAIT_FOR_MERGE") return { state: "ready_to_merge", ...STATUS_LINES.readyToMerge };
  switch (workflow.stage) {
    case "UNDERSTAND": return { state: "understanding", ...STATUS_LINES.understanding };
    case "PLAN": case "PLAN_CRITIQUE": case "PLAN_REVIEW": return { state: "planning", ...STATUS_LINES.planning };
    // A fix round after the pull request was opened says only that the checks follow.
    case "IMPLEMENT": return { state: "building", ...((workflow.pullRequests?.length ?? 0) > 0 ? STATUS_LINES.buildingAfterPullRequest : STATUS_LINES.building) };
    case "VERIFY": case "REVIEW": case "PULL_REQUEST": return { state: "checking", ...STATUS_LINES.checking };
    default: return { state: "building" };
  }
}

export function statusOfTask(facts: StatusFacts, status: SessionStatus, input: StatusInput = {}): TaskStatus {
  const workflow = facts.workflow;
  if (workflow?.stage === "MERGED") return { state: "merged", ...STATUS_LINES.merged };
  if (workflow?.outcome === "ANSWERED") return { state: "closed", ...STATUS_LINES.answered };
  if (facts.failedPrepare !== undefined) return { state: "failed", ...(facts.failedPrepare.noMachine === true ? STATUS_LINES.prepareNoMachine : STATUS_LINES.prepareFailed) };
  if (input.ended === true) {
    if (status === "failed") return { state: "failed", reason: failureCause(facts.failureCategory), ...STATUS_LINES.endedFailed };
    return { state: "closed", ...STATUS_LINES.endedClosed };
  }
  if (facts.budgetPaused === true) return { state: "paused_budget", ...STATUS_LINES.spendStopped };
  if (facts.stoppedByPerson === true) return { state: "finished_run", ...STATUS_LINES.stoppedByPerson };
  if (workflow === undefined) return taskStatusFromSession({ status, ...(input.lastRunFailed === undefined ? {} : { lastRunFailed: input.lastRunFailed }), ...(input.step === undefined ? {} : { step: input.step }) });
  return workflowStatus(workflow);
}

/** The stored merge standing of a task whose pull requests wait to be merged, as `personMergeView` (the card's, the notice's and the "Rovara" Check's one projection) classes it: its kind and the card's own ask and headline. */
export interface MergeStandingWords { kind: "ready" | "review" | "checking"; ask: string; headline: string }

const clipped = (text: string, max: number): string => (Array.from(text).length <= max ? text : `${Array.from(text).slice(0, max - 1).join("")}…`);

/**
 * Batch RV: the person-free status of a task whose pull requests wait to be merged and read mergeable, from the STORED merge standing (merge-standing.ts:1-12: every reader reads that record, none works readiness out on its own). The
 * pull requests reading mergeable (`pullRequestMergeableOf`) is only the precondition, and it is an INPUT of the standing, so the standing is read after it, never inside it.
 *   - ready (every stored standing ready, every Check green): Ready to merge, the one place it is said;
 *   - review (every Check finished, not green: proof not complete, a failed requirement, the code host holds it): Needs you, with the card's own ask as the reason ("Review before merging", "Waiting on a GitHub review") and its
 *     headline as the next step ("Review needed: 3 of 5 requirements proven. ..."); anyone else reads that the pull request is in review;
 *   - checking, or nothing known (no standing stored for every open pull request, a head not judged yet, a read that failed: `undefined`): Checking, never Ready.
 * The session summary (`attention.ts`) says Review needed and Checking with these same words.
 */
export function mergeStandingStatus(merge: MergeStandingWords | undefined): TaskStatus {
  if (merge?.kind === "ready") return { state: "ready_to_merge", ...STATUS_LINES.readyToMerge };
  if (merge?.kind === "review") return { state: "needs_you", reason: clipped(merge.ask, TASK_STATUS_REASON_MAX), next: clipped(merge.headline, TASK_STATUS_NEXT_MAX), nextOthers: STATUS_LINES.readyToMerge.nextOthers };
  return { state: "checking", reason: merge === undefined ? STATUS_LINES.pullRequestChecking.reason : clipped(merge.ask, TASK_STATUS_REASON_MAX).toLowerCase(), next: STATUS_LINES.pullRequestChecking.next, nextOthers: STATUS_LINES.pullRequestChecking.nextOthers };
}

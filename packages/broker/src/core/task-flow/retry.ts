// Lane L9-wire: the retry of a blocked step. Lane L10 adds the steps after the plan (coding, the checks, the reviews, the pull request): each is the build step's own move, on the same plan and the same code.
// The retry of a blocked Understand or Plan step. L6a leaves "the retry entry point for a BLOCKED Understand/Plan" to the sessions (L6b): a blocked step becomes READY again at the next
// revision, with a dispatch row in the same commit, and the row is run at once (the recovery sweep does it otherwise).
import { change, WORKFLOW_BLOCK_REASONS, stepNameOfStage, redactText, isBranchConflictStopReason, WorkflowSnapshotSchema, WorkflowTransitionError, agentXError, isBranchSyncGiveUpReason, isCiFixRetryReason, oneMoreSyncTry, retryWorkflowBranchSync, retryWorkflowCiFix, when, workflowMergeWaitRetryOffered, type TransactItem, type WorkflowDecision, type WorkflowSnapshot } from "@agentx/contracts";
import { wakeMergeTrackingForPerson } from "../../services/merge-tracking.js";
import { askForSync } from "../branch-sync/human-activity.js";
import { recoveryRowKey } from "../merge/store.js";
import { taskOwnerKey } from "../../developer/task-records.js";
import type { TaskFlowDeps } from "./deps.js";
import { dispatchRowItem } from "./dispatch-rows.js";
import { readTask } from "./reads.js";
import type { TaskRecord } from "./records.js";
import { commitWorkflow, runDispatchRow } from "./stage-machine.js";
import { requireRoomUnderCap, requireStartableWorkspace } from "./owner-round.js";
import { readWorkspace } from "./stage-machine.js";
import { startFirstPrepareAgain } from "./re-prepare.js";
import { iso } from "./support.js";
import { pushStopped, recordLandedPushes } from "../build-step/maintain.js";
import { startPublication } from "../build-step/publish.js";
import { startChecksRerun, startReview } from "../build-step/start.js";

/**
 * The actor the checks rerun is recorded under: the task's CURRENT owner (the person its next step runs for), not the person who started it. A host that names no owner (the local one), or one that does not allow the
 * step now, leaves the workflow's own owner, as it always was.
 */
export async function retryActorOf(deps: TaskFlowDeps, task: { taskId: string; developerId: string; project: string; workflow?: { ownerId: string } | undefined }): Promise<string> {
  const verdict = await deps.access.checkStep(task);
  return verdict.allowed && verdict.owner !== undefined ? taskOwnerKey(verdict.owner.personId, task.taskId) : task.workflow?.ownerId ?? taskOwnerKey(task.developerId, task.taskId);
}

/** PR-SYNC-3: a Retry of the block that says Rovara stopped fixing a conflict (its fix failed the project's checks twice, at the check step): refused in words, no third paid try. */
export const CONFLICT_FIX_STOPPED_RETRY = "Rovara stopped fixing this conflict (its fix failed the project's checks twice, or its failures could not be counted). Resolve the conflict on GitHub, or close the task.";
export const NOTHING_TO_RETRY_STEP = "There is nothing to retry: the task is not blocked at a step Rovara can run again.";
/** A Retry pressed while the step is already going again (a second press, or a teammate's): the words say that, so the person knows their first press worked. */
export const STEP_ALREADY_RUNNING = "This step is already running again. Nothing more to do: it shows its progress on the task page.";

/** The step names a Retry line says, by the stage the retry runs: the one step-name set (JOURNEY-CODE: Plan, Build, Proof, Pull request), the same on every surface. A stage with no step of its own has no line. */
const retryStepName = (stage: string): string | undefined => (["UNDERSTAND", "PLAN", "PLAN_CRITIQUE", "IMPLEMENT", "VERIFY", "REVIEW", "PULL_REQUEST", "WAIT_FOR_MERGE"].includes(stage) ? stepNameOfStage(stage) : undefined);

/**
 * The activity line a person's Retry writes with the step it starts: "<name> asked to retry the Plan step". Undefined when the step has no name here. The person's name is one line, no control characters, at most 60 characters; with no
 * name the line says "A person".
 */
export function retryActivityLine(name: string | undefined, stage: string): string | undefined {
  const step = retryStepName(stage);
  if (step === undefined) return undefined;
  const who = redactText(name ?? "").replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/gu, " ").trim().slice(0, 60);
  return `${who === "" ? "A person" : who} asked to retry the ${step} step`;
}

/**
 * LOST-RUN-ACTUAL-SPEND: on a deployed install an owner's Retry reads the SAME spend figure the plan Approve does (settled runs only; a run still owed its figure refuses, never reads as nothing spent) and is held to the
 * task's live cap. A lost run counts what it actually spent, so Retry is open whenever that leaves room. The laptop (no money stop) and an automatic resume (which holds itself to the cap) are unchanged.
 */
async function requireRoomForOwnerRetry(deps: TaskFlowDeps, task: TaskRecord, automatic: boolean): Promise<void> {
  const { taskCapUsd, taskSpendUsd } = deps;
  if (automatic || deps.moneyStop === undefined || taskSpendUsd === undefined || taskCapUsd === undefined) return;
  await requireRoomUnderCap({ roundCap: async (current) => { const limitUsd = await taskCapUsd(current); return limitUsd === undefined ? undefined : { limitUsd, spentUsd: await taskSpendUsd(current.taskId) }; } }, task);
}

/**
 * The Retry of a stopped push of an approved fix. A push that landed and could not be recorded is recorded now, from the host, not pushed again (`recordLandedPushes`); whatever is still to be pushed is due again, and its push
 * checks the head again first.
 */
async function retryStoppedPush(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot, now: string, by: string | undefined): Promise<boolean> {
  const landed = await recordLandedPushes(deps, task);
  if (landed === "refused") throw agentXError("CONFIG_INVALID", "The task changed while you were retrying. Read it again.");
  // The task as it is now (a person may have merged the pull request, and a close that followed may have failed): only a task still stopped at this push is due again; any other is not the press's to move.
  const after = await readTask(deps, task.taskId);
  if (after?.workflow === undefined || after.closedAt !== undefined || !pushStopped(after.workflow)) return true;
  const { blockReason: _reason, pullRequestUpdateFailure: _failure, ...open } = after.workflow;
  void _reason; void _failure;
  const due = WorkflowSnapshotSchema.parse({ ...open, revision: after.workflow.revision + 1, stage: "PULL_REQUEST", state: "READY", updatedAt: now });
  if (!(await commitWorkflow(deps, after, due, [dispatchRowItem(deps, after.taskId, due.revision, "PUBLISH", now, now, undefined, undefined, undefined, by)]))) throw agentXError("CONFIG_INVALID", "The task changed while you were retrying. Read it again.");
  await runDispatchRow(deps, { taskId: task.taskId, workflowRevision: due.revision, kind: "PUBLISH" });
  return true;
}

/**
 * A block at the merge wait that a person's press lets Rovara go on from; false when the block is not one of them.
 * - The push of an approved fix to the open pull request stopped (its head moved, the push was refused): the fix is still the reviewed one, so it is due again, and the push checks the head again first.
 * - MARK-READY round 2: Rovara asked before changing the branch (it conflicts, or a CI fix waited for a person) or gave up bringing it up to date: the workflow waits for the merge again with the go-ahead for the heads
 *   the open pull requests hold now, and the tracking pass is woken so the round starts at once (it decides again, whatever the autonomy, for those heads).
 */
async function retryAtMergeWait(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot, now: string, by: string | undefined): Promise<boolean> {
  if (workflow.stage !== "WAIT_FOR_MERGE") return false;
  if (workflow.blockReason === WORKFLOW_BLOCK_REASONS.pullRequestUpdateFailed) return retryStoppedPush(deps, task, workflow, now, by);
  if (!workflowMergeWaitRetryOffered(workflow.blockReason)) return false;
  let again: WorkflowSnapshot;
  try { again = isCiFixRetryReason(workflow.blockReason) ? retryWorkflowCiFix(workflow, now) : retryWorkflowBranchSync(workflow, now); }
  catch (error) {
    if (error instanceof WorkflowTransitionError) throw agentXError("CONFIG_INVALID", NOTHING_TO_RETRY_STEP);
    throw error;
  }
  if (!(await commitWorkflow(deps, task, again, []))) throw agentXError("CONFIG_INVALID", "The task changed while you were retrying. Read it again.");
  const nowMs = deps.now?.().getTime() ?? Date.now();
  // "Update the branch again" is a person's ask for a sync (PR-SYNC-1): the automatic holds (quiet or running base) must not delay it. Best effort, like the wake.
  if (isBranchSyncGiveUpReason(workflow.blockReason)) await askForSync(deps.store, task.taskId, nowMs);
  // Best effort (review L1): the go-ahead is stored; a failed wake only leaves the round to the next sweep.
  await wakeMergeTrackingForPerson(deps.store, task.taskId, nowMs).catch(() => undefined);
  return true;
}

/**
 * PR-SYNC-2: a person's "Update now" on a task blocked at the merge wait because Rovara asked first about a conflict, or gave up bringing the branch up to date: the same go-ahead as the Retry of that block (the same money
 * check, the same state change and wake), never a second path. False when the task is not blocked that way (the caller then records the ask in the tracking row instead).
 */
export async function goAheadOnBranchSync(deps: TaskFlowDeps, taskId: string): Promise<boolean> {
  const task = await readTask(deps, taskId);
  const workflow = task?.workflow;
  if (task === undefined || task.closedAt !== undefined || workflow === undefined || workflow.stage !== "WAIT_FOR_MERGE" || workflow.state !== "BLOCKED" || isCiFixRetryReason(workflow.blockReason) || !workflowMergeWaitRetryOffered(workflow.blockReason)) return false;
  await requireRoomForOwnerRetry(deps, task, false);
  return retryAtMergeWait(deps, task, workflow, iso(deps), undefined);
}

/** The same ask again within a minute is the same ask (a second press, or two at once). */
const SAME_ASK_MS = 60_000;

/**
 * A person's ask to bring the branch up to date (the Merge press that found it behind, or "Update now"): the standing ask (`askForSync`), and, when Rovara had given up on this head (`syncFailures` at its stop, whatever
 * stopped it), one more try (`oneMoreSyncTry`, the step the Retry of a blocked give-up takes too). One ask is one try: the ask stands for the tracking pass, but a failure of that try stops again and the stop is not reopened until
 * the person asks again (a repeat within a minute is the same ask). Returns what `askForSync` returns; the one more try is best effort (a task that moved meanwhile is left as it is).
 */
export async function askForSyncAgain(deps: TaskFlowDeps, taskId: string, at: number): Promise<boolean> {
  const prior = (await deps.store.get(recoveryRowKey(taskId)).catch(() => undefined))?.["syncAskedAt"];
  const repeat = typeof prior === "number" && at - prior >= 0 && at - prior < SAME_ASK_MS;
  const asked = await askForSync(deps.store, taskId, at);
  if (!asked || repeat) return asked;
  const task = await readTask(deps, taskId);
  if (task === undefined || task.closedAt !== undefined || task.closeOperationId !== undefined || task.workflow === undefined) return asked;
  let reopened = true;
  try {
    const again = oneMoreSyncTry(task.workflow, new Date(at).toISOString());
    if (again !== undefined) reopened = await commitWorkflow(deps, task, again, []);
  } catch (error) {
    if (!(error instanceof WorkflowTransitionError)) { await takeAskBackIfStopped(deps, taskId, at, prior); throw error; }
  }
  // The ask is not recorded as done when the try it was for could not be let go: the person's press again (within the minute too) is a new ask.
  if (!reopened) await takeAskBackIfStopped(deps, taskId, at, prior);
  return asked;
}

/**
 * A commit that lost, or threw, takes the ask back only when the task is STILL at the stop: two asks at the same moment both find it stopped, one reopens it and the other's commit loses, and that other ask must not erase the
 * standing ask the winner's try is running for. A task that is no longer at the stop (reopened by the other ask, or moved on) keeps the ask as it stands.
 */
async function takeAskBackIfStopped(deps: TaskFlowDeps, taskId: string, at: number, prior: unknown): Promise<void> {
  const fresh = await readTask(deps, taskId).catch(() => undefined);
  const stopped = ((): boolean => { try { return fresh?.workflow !== undefined && oneMoreSyncTry(fresh.workflow, new Date(at).toISOString()) !== undefined; } catch { return false; } })();
  if (stopped) await takeAskBack(deps, taskId, at, prior);
}

/** Puts the standing ask back as it was before this ask (best effort; only while it still is this ask's). */
async function takeAskBack(deps: TaskFlowDeps, taskId: string, at: number, prior: unknown): Promise<void> {
  await deps.store.update({ key: recoveryRowKey(taskId), ops: [typeof prior === "number" ? change.set("syncAskedAt", prior) : change.remove("syncAskedAt")], condition: when.eq("syncAskedAt", at) }).catch(() => undefined);
}

/** A block that says Rovara stopped fixing a conflict at the check step is not offered another paid try. */
function refuseStoppedConflictFix(workflow: WorkflowSnapshot): void {
  if (workflow.stage !== "WAIT_FOR_MERGE" && isBranchConflictStopReason(workflow.blockReason)) throw agentXError("CONFIG_INVALID", CONFLICT_FIX_STOPPED_RETRY);
}

/** The activity line a retry's first event carries: an automatic resume's own, else the person's press. */
const retryFirstEvent = (autoResume: { firstEvent: string } | undefined, askedLine: string | undefined): string | undefined => autoResume?.firstEvent ?? askedLine;

/**
 * A workspace whose first preparation a person stopped (a Stop while the task was starting) is prepared again by the Retry of its first step, and the task goes on as it does after a new start (`startFirstPrepareAgain`). A workspace that cannot
 * be prepared again (the preparation failed on its own, or the task gave its place back) is refused in the words the other steps use (`requireStartableWorkspace`).
 */
async function prepareAgainIfStopped(deps: TaskFlowDeps, task: TaskRecord): Promise<void> {
  const workspace = await readWorkspace(deps, task.workspaceId);
  if (workspace === undefined || await startFirstPrepareAgain(deps, task, workspace)) return;
  await requireStartableWorkspace(deps, (await readWorkspace(deps, task.workspaceId)) ?? workspace);
}

/**
 * `autoResume`: Rovara's own resume of a blocked coding step (never a person's press). It runs only while the block is still `expectedBlockReason` and nobody asked to stop; `automaticDecision` (an AUTO_RETRY decision made by
 * `workflowAutomaticRetryDecision`, which holds the limits) is appended to the workflow in the same write that starts the step, so the one automatic retry is counted where the next one is refused.
 */
type AutoResume = { expectedBlockReason: string; extra: readonly TransactItem[]; firstEvent: string; automaticDecision?: WorkflowDecision };

/** The decisions the resumed workflow keeps: the automatic decision is added once (a repeat of the same call finds it already there). */
const decisionsWith = (workflow: WorkflowSnapshot, decision: WorkflowDecision | undefined): WorkflowSnapshot["decisions"] =>
  (decision === undefined || workflow.decisions.some((entry) => entry.requestId === decision.requestId) ? workflow.decisions : [...workflow.decisions, decision]);

export async function retryBlockedStep(deps: TaskFlowDeps, taskId: string, expectedRevision?: number, autoResume?: AutoResume, by?: string, askedLine?: string): Promise<void> {
  const task = await readTask(deps, taskId);
  const workflow = task?.workflow;
  if (task === undefined || task.closedAt !== undefined || workflow === undefined || workflow.state !== "BLOCKED") throw agentXError("CONFIG_INVALID", NOTHING_TO_RETRY_STEP);
  // The page the owner pressed Retry on was for one revision: a task that moved on since is not retried by a button that was for something else.
  if (expectedRevision !== undefined && workflow.revision !== expectedRevision) throw agentXError("CONFIG_INVALID", "This changed since you read it. Read the latest and try again.");
  if (autoResume !== undefined && (workflow.stage !== "IMPLEMENT" || workflow.blockReason !== autoResume.expectedBlockReason || task.stopRequest !== undefined)) throw agentXError("CONFIG_INVALID", NOTHING_TO_RETRY_STEP);
  // A blocked design review (a round, or the planner's answer to its findings) resumes through the review's own move; its blocked round's spend is already counted.
  refuseStoppedConflictFix(workflow);
  if (autoResume === undefined && await deps.designReview?.retryBlocked(deps, task, expectedRevision)) return;
  await requireRoomForOwnerRetry(deps, task, autoResume !== undefined);
  const ref = { taskId, workflowRevision: workflow.revision, by };
  const now = iso(deps);
  /** What the owner's Retry started: "STALE" means the step is not one that can be run again from where the task is. */
  const started = async (): Promise<string> => {
    switch (workflow.stage) {
      case "VERIFY": return startChecksRerun(deps, ref, { requestId: `retry-${taskId}-${String(workflow.revision)}`, actorId: await retryActorOf(deps, task) });
      case "REVIEW": return startReview(deps, ref, { retry: true });
      case "PULL_REQUEST": return startPublication(deps, ref, { ownerRetry: true });
      default: return "STALE";
    }
  };
  if (workflow.stage === "VERIFY" || workflow.stage === "REVIEW" || workflow.stage === "PULL_REQUEST") {
    const result = await started();
    if (result === "STALE" || result === "WAITING") throw agentXError("CONFIG_INVALID", result === "WAITING" ? "The workspace is not ready yet. Try again in a moment." : NOTHING_TO_RETRY_STEP);
    return;
  }
  if (await retryAtMergeWait(deps, task, workflow, now, by)) return;
  if (workflow.stage !== "UNDERSTAND" && workflow.stage !== "PLAN" && workflow.stage !== "PLAN_CRITIQUE" && workflow.stage !== "IMPLEMENT") throw agentXError("CONFIG_INVALID", NOTHING_TO_RETRY_STEP);
  await prepareAgainIfStopped(deps, task);
  const { blockReason: _blockReason, ...rest } = workflow;
  void _blockReason;
  const next = WorkflowSnapshotSchema.parse({ ...rest, revision: workflow.revision + 1, state: "READY", decisions: decisionsWith(workflow, autoResume?.automaticDecision), updatedAt: now });
  // The plan check is run again (the critiques kept so far stay): Cloud's Retry plan check.
  const kind = workflow.stage === "UNDERSTAND" ? "UNDERSTAND" as const : workflow.stage === "PLAN" ? "PLAN" as const : workflow.stage === "PLAN_CRITIQUE" ? "CRITIQUE" as const : "IMPLEMENT" as const;
  // An automatic resume says its own line; a person's press says who asked (`retryActivityLine`).
  const firstEvent = retryFirstEvent(autoResume, askedLine);
  const dispatch = dispatchRowItem(deps, taskId, next.revision, kind, now, now, undefined, undefined, firstEvent, by);
  if (!(await commitWorkflow(deps, task, next, [dispatch, ...(autoResume?.extra ?? [])], [], autoResume === undefined ? undefined : when.notExists("stopRequest")))) throw agentXError("CONFIG_INVALID", "The task changed while you were retrying. Read it again.");
  await runDispatchRow(deps, { taskId, workflowRevision: next.revision, kind, ...(firstEvent === undefined ? {} : { firstEvent }) });
}

import { dispatchRowKey, taskKey } from "./keys.js";
import { workspaceKeys } from "./workspace-location.js";
import { blockWorkflow, change, when } from "@agentx/contracts";
import type { TaskFlowDeps } from "./deps.js";
import { finishCancellation } from "./cancel-active.js";
import { readTask } from "./reads.js";
import { fromDocument, type OperationRecord, type WorkspaceRecord } from "./records.js";
import { iso } from "./support.js";
import { commitWorkflow } from "./stage-machine.js";
import { resolveRowItem } from "./dispatch-rows.js";

/** The two sentences a person's Stop blocks a step with. Exported so the standing reads the stop's OWN block by these words (a block for any other reason near the stop is not the Stop). */
export const STOPPED_STEP_REASON = "You stopped this step. Retry to run it again.";
export const STOPPED_CHECKS_REASON = "You stopped the checks. Retry to run them again.";

async function stopQueuedChecks(deps: TaskFlowDeps, task: NonNullable<Awaited<ReturnType<typeof readTask>>>, workspace: WorkspaceRecord, location: Awaited<ReturnType<typeof workspaceKeys>>): Promise<{ nothingRunning: boolean; raced?: boolean }> {
  // A managed round may still be due, before the dispatcher has acquired a worker. Stop invalidates that
  // revision atomically with its due row, so recovery and an admission already being prepared cannot revive it.
  const workflow = task.workflow;
  if (workflow?.stage === "VERIFY" && workflow.state === "WAITING" && workflow.e2e?.required === true) {
    const stopped = blockWorkflow(workflow, STOPPED_CHECKS_REASON, iso(deps));
    const applied = await commitWorkflow(deps, task, stopped, [resolveRowItem(deps, task.taskId, workflow.revision),
      { kind: "check", key: location.workspaceKey, condition: when.and(when.eq("activeOperationId", null), when.eq("fence", workspace.fence)) }]);
    return { nothingRunning: !applied };
  }
  // A step that is due but has no run yet (the dispatcher has not got it a machine: the task is "starting"): the stop blocks it and takes its due row away, in one write, so it is not started later. Retry runs it again.
  if (workflow !== undefined && stepIsDueNotStarted(workflow)) {
    const stopped = blockWorkflow(workflow, STOPPED_STEP_REASON, iso(deps));
    const applied = await commitWorkflow(deps, task, stopped, [resolveRowItem(deps, task.taskId, workflow.revision),
      { kind: "check", key: location.workspaceKey, condition: when.and(when.eq("activeOperationId", null), when.eq("fence", workspace.fence)) }]);
    return applied ? { nothingRunning: false } : { nothingRunning: true, raced: true };
  }
  // BETA FIX 1: a step that is RUNNING while no run holds the workspace (its run ended and its own move has not landed yet, or the run was lost). The person's Stop still owns it: the step is blocked as a running one is, in one write
  // fenced on the workflow's revision (a move that lands first wins and the stop is made once more against it), so the view lists Retry the moment the stop answers and never "Waiting for the task owner" with only Close.
  // A run that ended on its own gives the workspace back BEFORE its result makes the step's move (results.ts: the release, then `onOperationEnded`), and the worker repeats its end for half a minute: a Stop in that time must
  // not take the move's place (a plan written, or a pull request opened, would be dropped). So the stop blocks only a step that is due again (its row at this revision, e.g. the planner's automatic second run) or one whose
  // workspace has been idle longer than any move takes (a run that was lost). In between it answers as before: the move lands and the view follows it.
  if (workflow !== undefined && workflow.state === "RUNNING" && await runningStepIsOrphaned(deps, task.taskId, workflow.revision, workspace)) {
    const stopped = blockWorkflow(workflow, workflow.stage === "VERIFY" ? STOPPED_CHECKS_REASON : STOPPED_STEP_REASON, iso(deps));
    const applied = await commitWorkflow(deps, task, stopped, [resolveRowItem(deps, task.taskId, workflow.revision),
      { kind: "check", key: location.workspaceKey, condition: when.and(when.eq("activeOperationId", null), when.eq("fence", workspace.fence)) }]);
    return applied ? { nothingRunning: false } : { nothingRunning: true, raced: true };
  }
  return { nothingRunning: true };
}

/** How long after a run gave its workspace back its own move may still be on its way (the result's handling, and the worker's repeats of its end for half a minute). */
export const MOVE_IN_FLIGHT_MS = 2 * 60_000;

/** A RUNNING step with no run on its workspace whose move is not on its way: due again from its row at this revision, or idle past `MOVE_IN_FLIGHT_MS`. */
async function runningStepIsOrphaned(deps: TaskFlowDeps, taskId: string, revision: number, workspace: WorkspaceRecord): Promise<boolean> {
  if (await deps.store.get(dispatchRowKey(deps.companyId, taskId, revision)) !== undefined) return true;
  const idleSince = Date.parse(workspace.updatedAt);
  return Number.isFinite(idleSince) && Date.parse(iso(deps)) - idleSince >= MOVE_IN_FLIGHT_MS;
}

/** The steps whose run is started by the dispatcher from a due row (`dispatchRowItem`) and that a person's Retry runs again: understanding, planning, the plan check and coding. READY is their "due, not started" state. */
export const stepIsDueNotStarted = (workflow: { stage: string; state: string }): boolean =>
  workflow.state === "READY" && (workflow.stage === "UNDERSTAND" || workflow.stage === "PLAN" || workflow.stage === "PLAN_CRITIQUE" || workflow.stage === "IMPLEMENT");

/** Cancels the active operation. The host must authorize the caller before invoking this task-level action. */
export async function cancelTask(deps: TaskFlowDeps, taskId: string, expectedOperationId?: string): Promise<{ nothingRunning: boolean; message?: string }> {
  const answer = await cancelOnce(deps, taskId, expectedOperationId);
  // A due step the dispatcher started in the same moment (its start won the write): the stop is made once more, now against the run that holds the workspace, so a Stop never lets a step it saw due run on.
  if (answer.raced !== true) return { nothingRunning: answer.nothingRunning };
  const again = await cancelOnce(deps, taskId, expectedOperationId);
  return { nothingRunning: again.nothingRunning };
}

async function cancelOnce(deps: TaskFlowDeps, taskId: string, expectedOperationId?: string): Promise<{ nothingRunning: boolean; raced?: boolean }> {
  const task = await readTask(deps, taskId);
  if (task === undefined || task.closedAt !== undefined || task.closeOperationId !== undefined) return { nothingRunning: true };
  const location = await workspaceKeys({ store: deps.store, companyId: task.companyId }, task.workspaceId);
  const workspace = fromDocument<WorkspaceRecord>(await deps.store.get(location.workspaceKey));
  if (workspace === undefined || (expectedOperationId !== undefined && workspace.activeOperationId !== expectedOperationId)) return { nothingRunning: true };
  if (workspace.activeOperationId === null) {
    return stopQueuedChecks(deps, task, workspace, location);
  }
  const operation = fromDocument<OperationRecord>(await deps.store.get(location.operationKey(workspace.activeOperationId)));
  if (operation === undefined || ["SUCCEEDED", "FAILED", "CANCELLED", "INTERRUPTED"].includes(operation.status)) return { nothingRunning: true };
  // The stop is asked for first, so the result that follows reads as a stop the flow asked for and not as the worker giving up on its own.
  const stopped = await deps.store.transact([
    { kind: "check", key: taskKey(task.taskId), condition: when.notExists("closeOperationId") },
    { kind: "update",
    key: location.operationKey(operation.id), ops: [change.set("status", "CANCEL_REQUESTED"), change.set("updatedAt", iso(deps))],
    condition: when.and(when.eq("fence", operation.fence), when.not(when.or(when.eq("status", "SUCCEEDED"), when.eq("status", "FAILED"), when.eq("status", "CANCELLED"), when.eq("status", "INTERRUPTED")))),
    },
  ]);
  if (!stopped.applied) return { nothingRunning: true };
  return finishCancellation(deps, taskId, workspace, operation, STOPPED_STEP_REASON, expectedOperationId);
}

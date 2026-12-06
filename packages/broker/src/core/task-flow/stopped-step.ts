// A workflow step whose run was stopped (a Stop, or the per-run dollar stop) has nothing running: the step is blocked with its reason and waits for the owner's Retry.
import { WorkflowSnapshotSchema, type Stop, WorkflowTransitionError, blockWorkflow, stopWords } from "@agentx/contracts";
import type { TaskFlowDeps } from "./deps.js";
import { readTask } from "./reads.js";
import type { OperationRecord } from "./records.js";
import { blockTaskWorkflow, commitWorkflow, readWorkspace } from "./stage-machine.js";
import { keepGoingStopOf } from "./keep-going.js";
import { noteKeepGoingForAdmins } from "./keep-going-admin.js";
import { iso } from "./support.js";
import { progressAfterStoppedRun } from "../work-breakdown/results.js";

/**
 * Whether `operation` is the run the workspace is on now. A repeat or late end of an older run (the worker's terminal callback retries for half a minute) must not block the step a Retry has started since: every new hold of the
 * workspace takes the next fence, so only the current run's fence is the workspace's.
 */
export async function isCurrentRun(deps: Pick<TaskFlowDeps, "store" | "companyId">, operation: Pick<OperationRecord, "workspaceId" | "fence">): Promise<boolean> {
  return (await readWorkspace(deps, operation.workspaceId))?.fence === operation.fence;
}

/** Blocks the step the stopped run was on, and answers the words it was blocked with (the keep-going stop's own when the task hit its limit), for the line the run's activity says them in. */
export async function blockStoppedStep(deps: TaskFlowDeps, taskId: string, operation: OperationRecord, reason: string, stop?: Stop): Promise<string> {
  const after = await readTask(deps, taskId);
  const workflow = after?.workflow;
  if (after === undefined || workflow === undefined || (workflow.state !== "RUNNING" && workflow.state !== "READY")) return reason;
  // A task that hit its limit waits on the "Keep going?" card, whose words say so (no Spending limits there).
  const keepGoing = await keepGoingStopOf(deps, after, stop);
  if (keepGoing !== undefined) { reason = stopWords(keepGoing); stop = keepGoing; }
  // An ordered run (spec 059) that was stopped marks the item it was on as unknown in the same write that blocks the task, so Retry resumes only from what was acknowledged as done.
  const now = iso(deps);
  const marked = operation.workflowMode === "IMPLEMENT" && workflow.stage === "IMPLEMENT" ? progressAfterStoppedRun(workflow, operation, now) : undefined;
  if (marked !== undefined && marked.length > (workflow.workflowDependenciesProgress ?? []).length) {
    try {
      await commitWorkflow(deps, after, WorkflowSnapshotSchema.parse({ ...blockWorkflow(workflow, reason, now, { stop }), workflowDependenciesProgress: marked }));
    } catch (error) {
      if (!(error instanceof WorkflowTransitionError)) throw error;
    }
  } else await blockTaskWorkflow(deps, taskId, workflow.revision, reason, stop);
  // An amount past twice the ceiling is an admin's to give: the card is pointed to for the company's admins too.
  await noteKeepGoingForAdmins(deps, after, keepGoing);
  return reason;
}

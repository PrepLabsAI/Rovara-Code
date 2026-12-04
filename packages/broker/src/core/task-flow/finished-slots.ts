// A task whose work has ended gives its open-task place back right then. A task that was answered (nothing to build), whose plan was rejected, or that was closed without a merge ends with its workflow COMPLETE in the CLOSED
// stage, and a merged task in the MERGED stage; none of those has anything left to do, so it no longer counts against the person's limit. Nothing is closed: the task stays open, visible and as it was, and only the DEVELOPER_LIMIT
// counter and the task's marker go back. The give-back is one transaction that holds only while the task is still at the revision that ended it and still holds its marker, so a second call (or a close that finishes at the same moment)
// gives back nothing more, and a task whose workflow moved on in between keeps its place. The limit itself is never raised. A repair at the next start gives back the places of tasks that ended before this existed.
import { change, when } from "@agentx/contracts";
import type { TaskFlowDeps } from "./deps.js";
import { releaseItems } from "./limits.js";
import { chargeMarkerKey, taskKey, type WorkspaceCharge } from "./keys.js";
import { readTask } from "./reads.js";
import type { TaskRecord } from "./records.js";
import { iso, log } from "./support.js";

/** The most place markers one repair reads. */
const MARKERS_READ_MAX = 100;
const GIVE_BACK_TRIES = 2;

/** Whether the task's workflow ended with nothing left to do: every pull request merged, or the workflow ended in its CLOSED stage (answered, plan rejected, closed). */
export function workflowEnded(task: Pick<TaskRecord, "workflow">): boolean {
  const workflow = task.workflow;
  if (workflow?.state !== "COMPLETE") return false;
  return workflow.stage === "CLOSED" || (workflow.stage === "MERGED" && workflow.outcome === "MERGED");
}

/**
 * Gives the task's place back when its work has ended. False when it is not (or no longer) the case, when the place was already given back, or when the task is closed (the close gave it back). Then the oldest queued task of the
 * person is started if there is room. Never throws.
 */
export async function releaseFinishedPlace(deps: TaskFlowDeps, taskId: string): Promise<boolean> {
  try {
    for (let attempt = 1; attempt <= GIVE_BACK_TRIES; attempt += 1) {
      const task = await readTask(deps, taskId);
      if (task?.workflow === undefined || task.companyId !== deps.companyId || task.queued !== undefined || task.closedAt !== undefined || task.closeOperationId !== undefined || task.placeFreedAt !== undefined || !workflowEnded(task)) return false;
      if (await deps.store.get(chargeMarkerKey(task.charge, taskId)) === undefined) return false;
      const result = await deps.store.transact([
        {
          kind: "update", key: taskKey(taskId), ops: [change.set("placeFreedAt", iso(deps))],
          condition: when.and(when.eq("companyId", deps.companyId), when.notExists("closedAt"), when.notExists("closeOperationId"), when.notExists("placeFreedAt"), when.eq(["workflow", "revision"], task.workflow.revision), when.eq(["workflow", "state"], "COMPLETE")),
        },
        ...releaseItems(task.charge, taskId),
      ]);
      if (result.applied) {
        log(deps, { event: "task_flow.place_freed", taskId });
        await deps.afterPlaceFreed?.(task.charge);
        return true;
      }
    }
    return false;
  } catch (error) {
    log(deps, { event: "task_flow.place_free_failed", taskId, error: error instanceof Error ? error.name : "unknown" });
    return false;
  }
}

/** After a workflow write: the place goes back when that write ended the work (and the task's workflow was not already ended). Never throws. */
export async function freeAfterWorkflowWrite(deps: TaskFlowDeps, taskId: string, before: Pick<TaskRecord, "workflow">, after: Pick<TaskRecord, "workflow">): Promise<void> {
  if (workflowEnded(after) && !workflowEnded(before)) await releaseFinishedPlace(deps, taskId);
}

/** The repair at a start: gives back the places of the person's tasks that ended before places were freed on finish. Release only: nothing is closed. Answers how many it gave back. */
export async function releaseFinishedPlacesOf(deps: TaskFlowDeps, charge: WorkspaceCharge): Promise<number> {
  const page = await deps.store.query({ pk: chargeMarkerKey(charge, "").pk, sk: { op: "beginsWith", prefix: "TASK#" }, limit: MARKERS_READ_MAX });
  let freed = 0;
  for (const row of page.items) {
    const taskId = typeof row["taskId"] === "string" ? row["taskId"] : undefined;
    if (taskId !== undefined && await releaseFinishedPlace(deps, taskId)) freed += 1;
  }
  return freed;
}

// A task whose work has ended gives its open-task place back. A task that was answered (nothing to build), whose plan was rejected, or that was closed without a merge ends with its
// workflow COMPLETE in the CLOSED stage, and a merged task in the MERGED stage; none of those has anything left to do, but until now only a person's Close gave the place back, so a start
// at the limit was refused for tasks that were really done. When a start finds the person at the limit, each such task they still hold a place for is closed as the system (the same close a
// merged task gets), then the limit is checked again. The limit itself is never raised, and a task that is still working, waiting for a person or stopped is never touched.
import type { TaskFlowDeps } from "./deps.js";
import { closeLoadedTask } from "./close.js";
import { limitReached } from "./limits.js";
import { chargeMarkerKey, type WorkspaceCharge } from "./keys.js";
import { readTask } from "./reads.js";
import type { TaskRecord } from "./records.js";
import { log } from "./support.js";

/** The most finished tasks one refused start closes, so the start stays quick. */
export const FINISHED_SLOTS_MAX = 10;
/** The most place markers one refused start reads. */
const MARKERS_READ_MAX = 100;

/** Whether the task's workflow ended with nothing left to do: every pull request merged, or the workflow ended in its CLOSED stage (answered, plan rejected, closed). */
export function workflowEnded(task: Pick<TaskRecord, "workflow">): boolean {
  const workflow = task.workflow;
  if (workflow?.state !== "COMPLETE") return false;
  return workflow.stage === "CLOSED" || (workflow.stage === "MERGED" && workflow.outcome === "MERGED");
}

/** Closes the finished tasks the person still holds a place for. Answers how many it closed. Best effort: a task that cannot be closed now is left for the next start or a person's Close. */
export async function closeFinishedTasksOf(deps: TaskFlowDeps, charge: WorkspaceCharge): Promise<number> {
  const marker = chargeMarkerKey(charge, "");
  const page = await deps.store.query({ pk: marker.pk, sk: { op: "beginsWith", prefix: marker.sk }, limit: MARKERS_READ_MAX });
  let closed = 0;
  for (const row of page.items) {
    if (closed >= FINISHED_SLOTS_MAX) break;
    const taskId = typeof row["taskId"] === "string" ? row["taskId"] : undefined;
    if (taskId === undefined) continue;
    try {
      const task = await readTask(deps, taskId);
      if (task === undefined || task.companyId !== deps.companyId || task.closedAt !== undefined || task.closeOperationId !== undefined || !workflowEnded(task)) continue;
      await closeLoadedTask(deps, task, "finished-task-release", "system");
      closed += 1;
    } catch (error) {
      log(deps, { event: "task_flow.close_finished_failed", taskId, error: error instanceof Error ? error.name : "unknown" });
    }
  }
  return closed;
}

/**
 * Which counter is full, if one is. At the limit, a task of theirs whose work has ended (answered, plan rejected, closed, merged) gives its place back first and the limit is checked again;
 * the limit itself stays as it is.
 */
export async function limitAfterFinishedTasks(deps: TaskFlowDeps, charge: WorkspaceCharge, limits: { member: number; organization: number }): Promise<"member" | "organization" | undefined> {
  const full = await limitReached(deps.store, charge, limits);
  if (full === undefined || await closeFinishedTasksOf(deps, charge) === 0) return full;
  return limitReached(deps.store, charge, limits);
}

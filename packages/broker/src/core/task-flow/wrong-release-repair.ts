// OP-FIX 1227: a task whose preparation made again failed used to be marked `releasedAt` (the mark of an ended task) with its place given back (`prepare-result.ts` before this repair). Tasks stored by then read as closed to every merge,
// tracking, gateway and tool read although their pull request is fine. This puts such a task back where a task that waits on a person is: `releasedAt` goes, the task is PARKED (it holds no place, which is true: the failure gave it back, and
// the counters already say so), and its next run takes a place under the person's limit like any resume (`resume-line.ts`). Nothing is counted twice and no place is taken here.
//
// A task is repaired only when ALL of this is read, so nothing else is ever touched: it is open (no close, no close in progress, not queued), its work has not ended (not MERGED or CLOSED, not COMPLETE), it holds no place and none is
// parked or freed, its start recorded a base (a first preparation that failed never did), and its workspace has a preparation made again that did not succeed and ended no more than a minute before the mark was written (the same request
// wrote both). A first preparation or an install that failed is the task's end and keeps `releasedAt`; a close writes `closedAt` too; a finished task is COMPLETE. None of those reads as repairable.
import { change, when } from "@agentx/contracts";
import type { TaskFlowDeps } from "./deps.js";
import { workflowEnded } from "./finished-slots.js";
import { chargeMarkerKey, taskKey } from "./keys.js";
import { parkedRowKey } from "./parked-volumes.js";
import { workspaceOperations } from "./reads.js";
import { fromDocument, type TaskRecord, type WorkspaceRecord } from "./records.js";
import { isTerminalStatus } from "./results.js";
import { iso, log } from "./support.js";
import { locateWorkspace } from "./workspace-location.js";

/** How long before the mark a preparation made again may have ended for the mark to be its doing: both are written in the request that records its result. */
const MARK_WITHIN_MS = 60_000;

/** Whether the record reads as a task a failed preparation made again marked ended by mistake. Pure but for the one read of its operations. */
async function wronglyReleased(deps: TaskFlowDeps, task: TaskRecord): Promise<boolean> {
  const releasedAt = task.releasedAt;
  const workflow = task.workflow;
  if (releasedAt === undefined || workflow === undefined || task.companyId !== deps.companyId) return false;
  if (task.closedAt !== undefined || task.closeOperationId !== undefined || task.queued !== undefined || task.placeParkedAt !== undefined || task.placeFreedAt !== undefined) return false;
  if (workflowEnded(task) || workflow.state === "COMPLETE" || workflow.stage === "MERGED" || workflow.stage === "CLOSED") return false;
  if (task.preparedBase === undefined || task.purpose !== undefined) return false;
  const markedMs = Date.parse(releasedAt);
  if (!Number.isFinite(markedMs)) return false;
  const operations = await workspaceOperations(deps, task.workspaceId);
  return operations.some((operation) => {
    if (operation.kind !== "prepare" || operation.rePrepare !== true || !isTerminalStatus(operation.status) || operation.status === "SUCCEEDED") return false;
    const endedMs = Date.parse(operation.updatedAt);
    return Number.isFinite(endedMs) && endedMs <= markedMs && markedMs - endedMs <= MARK_WITHIN_MS;
  });
}

/**
 * Repairs one task a failed preparation made again marked ended by mistake. Answers the task as it is after (the repaired one, or the one given when it is not such a task or the write did not hold). Safe to repeat and to run from two
 * places at once: one transaction, held only while the task is as it was read. Never throws.
 */
export async function repairWrongRelease(deps: TaskFlowDeps, task: TaskRecord): Promise<TaskRecord> {
  try {
    if (task.releasedAt === undefined || !(await wronglyReleased(deps, task))) return task;
    // The marker is gone (the failure gave the place back): if one is there, the task was not marked by that failure, and nothing is written.
    if (await deps.store.get(chargeMarkerKey(task.charge, task.taskId)) !== undefined) return task;
    const workspace = fromDocument<WorkspaceRecord>((await locateWorkspace(deps, task.workspaceId))?.workspace);
    const at = iso(deps);
    const holdsNoVolume = workspace?.volumeReleasedAt !== undefined && workspace.machine === undefined;
    const result = await deps.store.transact([
      {
        kind: "update", key: taskKey(task.taskId), ops: [change.remove("releasedAt"), change.set("placeParkedAt", at), change.set("updatedAt", at)],
        condition: when.and(when.eq("companyId", deps.companyId), when.eq("releasedAt", task.releasedAt), when.notExists("closedAt"), when.notExists("closeOperationId"), when.notExists("queued"), when.notExists("placeParkedAt"), when.notExists("placeFreedAt"), when.eq(["workflow", "revision"], task.workflow!.revision)),
      },
      { kind: "check", key: chargeMarkerKey(task.charge, task.taskId), condition: when.absent() },
      { kind: "put", item: { ...parkedRowKey(task.charge, task.taskId), entityType: "DEVELOPER_LIMIT_TASK", taskId: task.taskId, memberSk: task.charge.member.sk, parkedAt: at, ...(holdsNoVolume ? { volumeReleasedAt: workspace.volumeReleasedAt } : {}) }, condition: when.absent() },
    ]);
    if (!result.applied) return (fromDocument<TaskRecord>(await deps.store.get(taskKey(task.taskId)))) ?? task;
    log(deps, { event: "task_flow.wrong_release_repaired", taskId: task.taskId });
    return fromDocument<TaskRecord>(await deps.store.get(taskKey(task.taskId))) ?? task;
  } catch (error) {
    log(deps, { event: "task_flow.wrong_release_repair_failed", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" });
    return task;
  }
}

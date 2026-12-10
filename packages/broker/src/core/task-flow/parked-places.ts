// A task that waits on a person holds no open-task place while nothing runs for it (G1204-81). Blocked at "Needs a person", a plan or questions waiting for the owner, a pull request waiting for review or merge: none of these
// executes anything, yet each used to count against the person's limit, so one stuck task silently kept a customer from starting new work.
//
// PARKING gives the place back (the member and organization counters go down by one and the task's marker goes, in ONE transaction that also writes a `PARKED#<task>` row in the same partition and marks the task `placeParkedAt`).
// The task stays open, visible and as it was: its workspace, saved files and (if still up) machine are untouched. A RESUME (the workflow is no longer waiting on a person: an answer, an approval, a retry, a fix round) needs a place
// again, and it takes one only while the person is under the limit: the next run of the task asks for it (`resume-line.ts`, in the dispatch). A resume over the limit is never lost and never failed: its run waits in the person's one
// first-in-first-out line (the same line a new start waits in) and starts by itself, oldest first, when a place is given back. A task whose resume waits holds no place, so the count never stands above the limit.
//
// Parking is made where the count is read to decide something (a start, and the pump of waiting tasks): `syncParkedPlaces` parks the tasks that now wait on a person, so the count is exact at the moment it is judged, with no hook
// at every place the workflow is written. `parkAfterWrite` parks the task a write just put on a person at once, so a waiting task is started without waiting for the next pass.
import { change, when, type StoredDocument, type TransactItem } from "@agentx/contracts";
import type { TaskFlowDeps } from "./deps.js";
import { chargeMarkerKey, taskKey, type WorkspaceCharge } from "./keys.js";
import { chargeRowPages } from "./charge-rows.js";
import { hasRoom, releaseItems } from "./limits.js";
import { workflowEnded } from "./finished-slots.js";
import { PARKED_PREFIX, boundParkedVolumes, parkedRowKey } from "./parked-volumes.js";
import { personWaitOf, waitsOnPerson } from "./waits-on-person.js";
import { fromDocument, type TaskRecord, type WorkspaceRecord } from "./records.js";
import { iso, log } from "./support.js";
import { locateWorkspace } from "./workspace-location.js";

export { PARKED_VOLUMES_MAX, parkedRowKey } from "./parked-volumes.js";

const taskOf = (document: StoredDocument | undefined): TaskRecord | undefined => fromDocument<TaskRecord>(document);
const stillOpen = (task: TaskRecord, companyId: string): boolean => task.companyId === companyId && task.closedAt === undefined && task.closeOperationId === undefined && task.queued === undefined;

/** Parks one task that waits on a person: its place goes back and the parked row is written, in one transaction fenced on the workflow revision it was judged at. True when it was parked. */
async function parkOne(deps: TaskFlowDeps, task: TaskRecord): Promise<boolean> {
  const workflow = task.workflow;
  if (workflow === undefined || !stillOpen(task, deps.companyId) || task.placeParkedAt !== undefined || task.placeFreedAt !== undefined || !waitsOnPerson(workflow)) return false;
  if (await deps.store.get(chargeMarkerKey(task.charge, task.taskId)) === undefined) return false;
  const at = iso(deps);
  // A task re-parked after a resume whose workspace was released and not prepared again holds no volume: its row says so, so the bound does not count it.
  const workspace = fromDocument<WorkspaceRecord>((await locateWorkspace(deps, task.workspaceId))?.workspace);
  const holdsNoVolume = workspace?.volumeReleasedAt !== undefined && workspace.machine === undefined;
  const result = await deps.store.transact([
    {
      kind: "update", key: taskKey(task.taskId), ops: [change.set("placeParkedAt", at)],
      condition: when.and(when.eq("companyId", deps.companyId), when.notExists("closedAt"), when.notExists("closeOperationId"), when.notExists("queued"), when.notExists("placeParkedAt"), when.notExists("placeFreedAt"), when.eq(["workflow", "revision"], workflow.revision), when.eq(["workflow", "state"], workflow.state)),
    },
    ...releaseItems(task.charge, task.taskId),
    { kind: "put", item: { ...parkedRowKey(task.charge, task.taskId), entityType: "DEVELOPER_LIMIT_TASK", taskId: task.taskId, memberSk: task.charge.member.sk, parkedAt: at, ...(holdsNoVolume ? { volumeReleasedAt: workspace.volumeReleasedAt } : {}) }, condition: when.absent() },
  ]);
  if (result.applied) log(deps, { event: "task_flow.park", taskId: task.taskId, reason: personWaitOf(workflow) });
  return result.applied;
}

/**
 * The steps that give a parked task its place back: the marker, both counters (each only while it is under its limit, when `limits` is given), the parked row gone. Fenced on the workflow revision the resume was judged at: a task
 * whose work ended (or went back to a person) in between takes no place it would keep. It also clears the mark of a run that waited for this place (`resume-line.ts`).
 */
export function retakeItems(task: TaskRecord, at: string, limits?: { member: number; organization: number }): TransactItem[] {
  const workflow = task.workflow!;
  const entity = (key: { pk: string }): string => (key.pk.startsWith("DEVELOPER_LIMIT#") ? "DEVELOPER_LIMIT" : "ORG_LIMIT");
  return [
    { kind: "update", key: taskKey(task.taskId), ops: [change.remove("placeParkedAt"), change.remove("placeWaiting")], condition: when.and(when.exists("placeParkedAt"), when.notExists("closedAt"), when.notExists("closeOperationId"), when.eq(["workflow", "revision"], workflow.revision), when.eq(["workflow", "state"], workflow.state)) },
    { kind: "delete", key: parkedRowKey(task.charge, task.taskId), condition: when.present() },
    { kind: "put", item: { ...chargeMarkerKey(task.charge, task.taskId), entityType: "DEVELOPER_LIMIT_TASK", taskId: task.taskId, memberSk: task.charge.member.sk, chargedAt: at }, condition: when.absent() },
    { kind: "update", key: task.charge.organization, ops: [change.add("count", 1), change.set("entityType", entity(task.charge.organization))], ...(limits === undefined ? {} : { condition: hasRoom(limits.organization) }) },
    { kind: "update", key: task.charge.member, ops: [change.add("count", 1), change.set("entityType", entity(task.charge.member))], ...(limits === undefined ? {} : { condition: hasRoom(limits.member) }) },
  ];
}

/** A parked row whose task is closed, gone or finished has nothing to take back: the row goes (the task's own place was given back when it was parked). */
const dropRow = async (deps: TaskFlowDeps, charge: WorkspaceCharge, taskId: string): Promise<void> => { await deps.store.transact([{ kind: "delete", key: parkedRowKey(charge, taskId) }]); };

/**
 * Drops the rows of the person's parked tasks that ended (a closed, gone or finished task has nothing to take back: its place went back when it parked). One page of rows a pass, oldest first, so a person with very many parked tasks costs a
 * bounded number of reads on every start; the bound pass drops the dead rows it meets as well.
 */
async function dropDeadParkedRows(deps: TaskFlowDeps, charge: WorkspaceCharge): Promise<void> {
  const { rows } = await chargeRowPages(deps, charge, PARKED_PREFIX);
  for (const row of rows.slice(0, DEAD_ROWS_CHECKED_MAX)) {
    const taskId = typeof row["taskId"] === "string" ? row["taskId"] : undefined;
    if (taskId === undefined) continue;
    const task = taskOf(await deps.store.get(taskKey(taskId)));
    if (task === undefined || !stillOpen(task, deps.companyId) || task.workflow === undefined || workflowEnded(task) || task.charge.member.pk !== charge.member.pk) await dropRow(deps, charge, taskId);
  }
}
/** The most parked rows one pass looks at for a task that ended. */
const DEAD_ROWS_CHECKED_MAX = 100;

/**
 * Brings the person's count in step with what their tasks do now: EVERY task that waits on a person gives its place back, however many are parked (the places of tasks that resume are taken at their next run, `resume-line.ts`). What
 * is bounded is the workspace volumes parked tasks keep (`parked-volumes.ts`), not the places. Called before the count is read to decide a start or to start a waiting task. Never throws (a pass that fails leaves the count as it was, which is
 * never more room than there is; the next pass tries again). Answers how many places it gave back.
 */
export async function syncParkedPlaces(deps: TaskFlowDeps, charge: WorkspaceCharge): Promise<number> {
  try {
    await dropDeadParkedRows(deps, charge);
    let freed = 0;
    const { rows: markers } = await chargeRowPages(deps, charge, "TASK#");
    for (const marker of markers) {
      const taskId = typeof marker["taskId"] === "string" ? marker["taskId"] : undefined;
      const task = taskId === undefined ? undefined : taskOf(await deps.store.get(taskKey(taskId)));
      if (task !== undefined && await parkOne(deps, task)) freed += 1;
    }
    if (freed > 0) await boundParkedVolumes(deps, charge);
    return freed;
  } catch (error) {
    log(deps, { event: "task_flow.place_sync_failed", error: error instanceof Error ? error.name : "unknown" });
    return 0;
  }
}

/** After a workflow write that put the task on a person: its place goes back at once, and the person's oldest waiting task is started if there is room. Never throws. */
export async function parkAfterWrite(deps: TaskFlowDeps, taskId: string, before: Pick<TaskRecord, "workflow">, after: Pick<TaskRecord, "workflow">): Promise<void> {
  if (!waitsOnPerson(after.workflow) || waitsOnPerson(before.workflow)) return;
  try {
    const task = taskOf(await deps.store.get(taskKey(taskId)));
    if (task === undefined || !(await parkOne(deps, task))) return;
    await boundParkedVolumes(deps, task.charge);
    await deps.afterPlaceFreed?.(task.charge);
  } catch (error) {
    log(deps, { event: "task_flow.place_park_failed", taskId, error: error instanceof Error ? error.name : "unknown" });
  }
}

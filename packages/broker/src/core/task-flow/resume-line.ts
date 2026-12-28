// A run resumed after its task waited on a person needs an open-task place again (`parked-places.ts`). When the person is full the run is not refused, failed or dropped: it waits in the person's one first-in-first-out line, the
// same line a new start waits in (`task-queue.ts`), and starts by itself, oldest first, when a place is given back (a task finished, was closed, or was parked because it waits on a person).
//
//   - `placeForResume` is asked by the dispatch before it starts a machine for a task's run. A task that holds its place goes on. A parked task takes its place in one transaction that only holds while both counters are under their
//     limits, and only when nobody waits ahead of it; otherwise its run joins the line (an entry with `resume` set, and `placeWaiting` on the task, in one transaction) and its message is acknowledged.
//   - `grantResume` is the pump's step for the head of the line when it is a resume: the entry leaves the line, the place is taken (counters conditioned on room) and the run's dispatch message is sent again through the outbox,
//     all in one transaction, so two places freed at once, or a close at the same moment, can never start a run twice or over the limit.
//   - A resume entry holds no count of `QUEUE_PER_PERSON_MAX` (a resume is never refused); each parked task has at most one entry, and no cap limits how many tasks a person may have parked (the volumes they keep are bounded instead: `parked-volumes.ts`).
import { change, when, type Condition, type TransactItem } from "@agentx/contracts";
import type { TaskFlowDeps } from "./deps.js";
import type { DispatchMessage } from "./accept.js";
import { retakeItems } from "./parked-places.js";
import { taskKey } from "./keys.js";
import { limitReached } from "./limits.js";
import { readTask } from "./reads.js";
import { workflowEnded } from "./finished-slots.js";
import { isTerminalStatus, readOperation, recordOperationResult } from "./results.js";
import { readWorkspace } from "./stage-machine.js";
import { listQueue, queueEntryKey, queuePersonKey, type QueueEntry } from "./task-queue-read.js";
import { dispatchQueueName, iso, limitsOf, log } from "./support.js";
import { workspaceKeys } from "./workspace-location.js";
import { keepPrepareWatchWhileWaiting, prepareWatchKey, restartPrepareWatch } from "./prepare-watch.js";
import { waitsOnPerson } from "./waits-on-person.js";
import type { OperationRecord, TaskRecord, WorkspaceRecord } from "./records.js";

export type ResumeAnswer = "go" | "waiting";

/** The entry a resume leaves in the line. */
const entryOf = (deps: TaskFlowDeps, task: TaskRecord, operation: OperationRecord, at: string): QueueEntry => ({
  ...queueEntryKey(deps.companyId, task.developerId, at, task.taskId), entityType: "TASK_QUEUE_ENTRY", companyId: deps.companyId, developerId: task.developerId, taskId: task.taskId, title: task.title, queuedAt: at,
  request: null, caller: null, resume: { workspaceId: operation.workspaceId, operationId: operation.id, kind: operation.kind },
});

/** The task a run belongs to (undefined for a workspace with no task: a check, an eval run, a rebuild). */
async function taskOfRun(deps: TaskFlowDeps, operation: OperationRecord): Promise<TaskRecord | undefined> {
  const pointer = await deps.store.get((await workspaceKeys({ store: deps.store, companyId: operation.companyId }, operation.workspaceId)).taskPointerKey());
  return typeof pointer?.["taskId"] === "string" && pointer["taskId"] !== "" ? readTask(deps, pointer["taskId"]) : undefined;
}

/** Joins the line: the entry, the person's marker and the task's `placeWaiting`, in one transaction. False when the task changed meanwhile (the caller reads it again). */
async function joinLine(deps: TaskFlowDeps, task: TaskRecord, operation: OperationRecord): Promise<boolean> {
  const at = iso(deps);
  const result = await deps.store.transact([
    { kind: "put", item: entryOf(deps, task, operation, at), condition: when.absent() },
    { kind: "put", item: { ...queuePersonKey(deps.companyId, task.developerId), entityType: "TASK_QUEUE_PERSON", companyId: deps.companyId, developerId: task.developerId } },
    {
      kind: "update", key: taskKey(task.taskId), ops: [change.set("placeWaiting", { at, operationId: operation.id }), change.set("updatedAt", at)],
      condition: when.and(when.exists("placeParkedAt"), when.notExists("placeWaiting"), when.notExists("closedAt"), when.notExists("closeOperationId"), when.eq(["workflow", "revision"], task.workflow!.revision)),
    },
  ]);
  if (result.applied) {
    log(deps, { event: "task_flow.resume_waiting", taskId: task.taskId });
    // A preparation waiting in the person's line is not running: its 50 minutes start at the grant (`grantResume`), not at its creation.
    await keepPrepareWatchWhileWaiting(deps, operation);
  }
  return result.applied;
}

/** The run the task waits with is a newer one: the entry keeps its place in line (first in, first out) and now names the newer run, together with the task's mark, in one transaction. False when either changed meanwhile (the caller reads again). */
async function takeOverEntry(deps: TaskFlowDeps, task: TaskRecord, operation: OperationRecord): Promise<boolean> {
  const waiting = task.placeWaiting!;
  const result = await deps.store.transact([
    { kind: "update", key: queueEntryKey(deps.companyId, task.developerId, waiting.at, task.taskId), ops: [change.set("resume", { workspaceId: operation.workspaceId, operationId: operation.id, kind: operation.kind })], condition: when.present() },
    { kind: "update", key: taskKey(task.taskId), ops: [change.set("placeWaiting", { at: waiting.at, operationId: operation.id }), change.set("updatedAt", iso(deps))], condition: when.and(when.eq(["placeWaiting", "operationId"], waiting.operationId), when.notExists("closedAt"), when.notExists("closeOperationId")) },
  ]);
  if (result.applied) {
    log(deps, { event: "task_flow.resume_line_run_replaced", taskId: task.taskId });
    await keepPrepareWatchWhileWaiting(deps, operation);
  }
  return result.applied;
}

/** Takes the place at once when the person has room and nobody is in line ahead. True when taken. */
async function takeIfRoom(deps: TaskFlowDeps, task: TaskRecord): Promise<boolean> {
  const limits = await limitsOf(deps);
  if (await limitReached(deps.store, task.charge, limits) !== undefined) return false;
  if ((await listQueue(deps, task.developerId, 1)).length > 0) return false;
  return (await deps.store.transact(retakeItems(task, iso(deps), limits))).applied;
}

/** Whether the run's task is a parked, open task whose workflow moves again: only such a run needs to take an open-task place before it goes on. */
const needsPlace = (task: TaskRecord | undefined): task is TaskRecord =>
  task?.workflow !== undefined && task.placeParkedAt !== undefined && task.closedAt === undefined && task.closeOperationId === undefined && !waitsOnPerson(task.workflow) && !workflowEnded(task);

/**
 * Whether a task's run may go on to its machine. "go": the task holds its place (or is not one the limit counts). "waiting": the run is in the person's line and its message must be acknowledged; the pump sends it again at its
 * turn. A fault throws (the message comes back and nothing is lost).
 */
export async function placeForResume(deps: TaskFlowDeps, operation: OperationRecord): Promise<ResumeAnswer> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const task = await taskOfRun(deps, operation);
    if (!needsPlace(task)) return "go";
    if (task.placeWaiting !== undefined) {
      if (task.placeWaiting.operationId === operation.id) return "waiting";
      // A newer run of the task (the older one was replaced) takes the older run's place in line, so it never goes on without a place.
      if (await takeOverEntry(deps, task, operation)) { await deps.afterPlaceFreed?.(task.charge); return "waiting"; }
      continue;
    }
    if (await takeIfRoom(deps, task)) return "go";
    if (await joinLine(deps, task, operation)) {
      // A place may have been given back while this run was joining: the head of the line starts now rather than at the next sweep.
      await deps.afterPlaceFreed?.(task.charge);
      return "waiting";
    }
  }
  throw new Error("the run could not be put in line or given its place just now");
}

/** What the decision about an entry was made from, as a condition on the task: still true when the entry is dropped, or the drop is not made. */
function taskStill(task: TaskRecord): Condition {
  return when.and(
    task.workflow === undefined ? when.notExists("workflow") : when.eq(["workflow", "revision"], task.workflow.revision),
    task.closedAt === undefined ? when.notExists("closedAt") : when.exists("closedAt"),
    task.closeOperationId === undefined ? when.notExists("closeOperationId") : when.exists("closeOperationId"),
    task.placeWaiting === undefined ? when.notExists("placeWaiting") : when.eq(["placeWaiting", "operationId"], task.placeWaiting.operationId),
  );
}

/** The entry still names this run (not taken over by a newer one, not gone): the only entry a drop or a grant of this run may delete. */
const namesRun = (resume: NonNullable<QueueEntry["resume"]>): Condition => when.eq(["resume", "operationId"], resume.operationId);

/** The items that take an entry out of the line: the entry (only while it still names the run), the task's mark when it is this run's, and a check that the task still is what the decision was made from. */
function dropItems(deps: TaskFlowDeps, entry: QueueEntry, developerId: string, task: TaskRecord | undefined): TransactItem[] {
  const resume = entry.resume!;
  const items: TransactItem[] = [{ kind: "delete", key: queueEntryKey(deps.companyId, developerId, entry.queuedAt, entry.taskId), condition: namesRun(resume) }];
  if (task === undefined) return items;
  const mine = task.placeWaiting?.operationId === resume.operationId;
  items.push(mine
    ? { kind: "update", key: taskKey(task.taskId), ops: [change.remove("placeWaiting")], condition: taskStill(task) }
    : { kind: "check", key: taskKey(task.taskId), condition: taskStill(task) });
  return items;
}

/**
 * Takes a stale entry (its task closed or moved on, or its run ended) out of the line and clears the task's mark. Never a count: a resume entry has none. The entry was the only thing that would ever send its run again (the run's
 * dispatch message was acknowledged when it joined), so a run that is still accepted and still holds the workspace is ended as failed, and ended IN THE SAME TRANSACTION that deletes the entry: only the pump that owns the entry can
 * end its run, so a run another pump granted a moment ago (entry gone, place taken, message sent) is never ended by a pump that read the entry earlier, and a person's Retry, a close or a Stop that came in between wins as it does
 * anywhere else. False when something else already did what the drop was for (nothing was changed). Fenced to the run's own hold.
 */
async function dropEntry(deps: TaskFlowDeps, entry: QueueEntry, developerId: string, task: TaskRecord | undefined): Promise<boolean> {
  const resume = entry.resume!;
  const key = queueEntryKey(deps.companyId, developerId, entry.queuedAt, entry.taskId);
  const stillHere = async (): Promise<boolean> => {
    const row = await deps.store.get(key);
    const fresh = task === undefined ? undefined : await readTask(deps, task.taskId);
    return row !== undefined && (row["resume"] as { operationId?: string } | undefined)?.operationId === resume.operationId && (task === undefined || (fresh !== undefined && taskStillHolds(task, fresh)));
  };
  const live = await runIsLive(deps, resume) ? await readOperation(deps, resume.workspaceId, resume.operationId) : undefined;
  if (live !== undefined) {
    const ended = await recordOperationResult(
      deps, { workspaceId: live.workspaceId, operationId: live.id, fence: live.fence, status: "FAILED", error: "it gave up its place in line: the task no longer waits for a place" }, undefined,
      { items: dropItems(deps, entry, developerId, task), operationStatus: "ACCEPTED", holds: stillHere },
    );
    if (ended.withdrawn === true) return false;
    log(deps, { event: "task_flow.resume_line_run_ended", taskId: entry.taskId });
    // Ended by someone else meanwhile (the run is no longer live): the entry is dropped as any stale one is.
    if (await deps.store.get(key) === undefined) return true;
  }
  return (await deps.store.transact(dropItems(deps, entry, developerId, task))).applied;
}

/** Whether a task read again still is what an earlier read was decided from (the facts `taskStill` names). */
const taskStillHolds = (was: TaskRecord, now: TaskRecord): boolean =>
  was.workflow?.revision === now.workflow?.revision && (was.closedAt === undefined) === (now.closedAt === undefined) && (was.closeOperationId === undefined) === (now.closeOperationId === undefined) && was.placeWaiting?.operationId === now.placeWaiting?.operationId;

/** Whether the run an entry waits for can still go: its workspace is open, it is still the workspace's active run, and it has not ended. */
async function runIsLive(deps: TaskFlowDeps, resume: NonNullable<QueueEntry["resume"]>): Promise<boolean> {
  const workspace = await readWorkspace(deps, resume.workspaceId);
  const operation = await readOperation(deps, resume.workspaceId, resume.operationId);
  if (workspace === undefined || operation === undefined || workspace.status === "CLOSED" || workspace.status === "CLOSING") return false;
  return workspace.activeOperationId === operation.id && workspace.fence === operation.fence && !isTerminalStatus(operation.status) && operation.status === "ACCEPTED";
}

/**
 * Whether the task's step must not be blocked for waiting: its run waits in the person's line for a place and could still be sent when one is given back (the task names that run, which is still accepted and holds the workspace), or
 * the workspace's run is a live preparation made again that still has its watch row (it may have waited in the line for over an hour before its grant, or for a machine; the watch ends it, 50 minutes after it started, so a
 * preparation that hangs is still ended). Such a wait is not a workspace that never became free: the step's row waits (`processDueDispatchRow`), and the page keeps its own words.
 */
export async function waitsInPlaceLine(deps: TaskFlowDeps, taskId: string): Promise<boolean> {
  const task = await readTask(deps, taskId);
  if (task === undefined || task.closedAt !== undefined || task.closeOperationId !== undefined) return false;
  const workspace = await readWorkspace(deps, task.workspaceId);
  if (workspace === undefined) return false;
  if (task.placeWaiting !== undefined && workspace.activeOperationId === task.placeWaiting.operationId && await runIsLive(deps, { workspaceId: workspace.id, operationId: task.placeWaiting.operationId, kind: "prepare" })) return true;
  return (await watchedRePreparation(deps, workspace)) !== undefined;
}

/**
 * What an overdue due row (older than the longest wait) finds when it asks whether to block its task: "waits" (the run waits in the line, or a preparation made again is under way), "free" (the workspace is no longer busy:
 * the preparation ended between the row's two reads, so the step can be asked again at the next pass), or "stuck" (nothing is going to free it).
 */
export async function overdueRowVerdict(deps: TaskFlowDeps, taskId: string): Promise<"waits" | "free" | "stuck"> {
  if (await waitsInPlaceLine(deps, taskId)) return "waits";
  const task = await readTask(deps, taskId);
  const workspace = task === undefined ? undefined : await readWorkspace(deps, task.workspaceId);
  return workspace !== undefined && (workspace.status === "READY" || workspace.status === "PREPARATION_FAILED") ? "free" : "stuck";
}

/** The workspace's run when it is a preparation made again that is not over and still has its watch row (so something will end it if it hangs). */
async function watchedRePreparation(deps: TaskFlowDeps, workspace: WorkspaceRecord): Promise<OperationRecord | undefined> {
  const active = workspace.activeOperationId === null ? undefined : await readOperation(deps, workspace.id, workspace.activeOperationId);
  if (active === undefined || active.kind !== "prepare" || active.rePrepare !== true || isTerminalStatus(active.status) || active.fence !== workspace.fence) return undefined;
  return await deps.store.get(prepareWatchKey(deps.companyId, active.createdAt, active.workspaceId)) === undefined ? undefined : active;
}

/**
 * The head of the line is a resume: its place is taken and its run sent again, or the entry is dropped when it is stale. True when the line moved (the entry left it); false when nothing changed (another pump took it, or no room:
 * the pump reads again).
 */
export async function grantResume(deps: TaskFlowDeps, entry: QueueEntry, developerId: string): Promise<boolean> {
  const resume = entry.resume!;
  const task = await readTask(deps, entry.taskId);
  const mine = task?.placeWaiting?.operationId === resume.operationId;
  if (task === undefined || !mine || task.workflow === undefined || task.closedAt !== undefined || task.closeOperationId !== undefined || waitsOnPerson(task.workflow) || workflowEnded(task) || !(await runIsLive(deps, resume))) {
    return dropEntry(deps, entry, developerId, task);
  }
  const at = iso(deps);
  const message: DispatchMessage = { v: 1, companyId: deps.companyId, workspaceId: resume.workspaceId, operationId: resume.operationId };
  const outboxId = `${resume.operationId}:place:${Date.parse(at)}`;
  const result = await deps.store.transact([
    { kind: "delete", key: queueEntryKey(deps.companyId, developerId, entry.queuedAt, entry.taskId), condition: namesRun(resume) },
    ...retakeItems(task, at, await limitsOf(deps)),
    deps.outbox.stage({ id: outboxId, companyId: deps.companyId, queue: dispatchQueueName(deps), body: { ...message }, attributes: { kind: resume.kind } }),
  ]).catch((error: unknown) => { log(deps, { event: "task_flow.resume_grant_failed", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" }); return undefined; });
  if (result?.applied !== true) return false;
  log(deps, { event: "task_flow.resume_started", taskId: task.taskId });
  // The run's own 50 minutes start now: the time it waited in line was not running (a run that is not a preparation has no watch).
  const granted = await readOperation(deps, resume.workspaceId, resume.operationId);
  if (granted !== undefined) await restartPrepareWatch(deps, granted);
  await deps.outbox.relay({ companyId: deps.companyId, ids: [outboxId] }).catch((error: unknown) => log(deps, { event: "task_flow.resume_relay_failed", error: error instanceof Error ? error.name : "unknown" }));
  return true;
}

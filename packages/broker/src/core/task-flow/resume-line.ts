// A run resumed after its task waited on a person needs an open-task place again (`parked-places.ts`). When the person is full the run is not refused, failed or dropped: it waits in the person's one first-in-first-out line, the
// same line a new start waits in (`task-queue.ts`), and starts by itself, oldest first, when a place is given back (a task finished, was closed, or was parked because it waits on a person).
//
//   - `placeForResume` is asked by the dispatch before it starts a machine for a task's run. A task that holds its place goes on. A parked task takes its place in one transaction that only holds while both counters are under their
//     limits, and only when nobody waits ahead of it; otherwise its run joins the line (an entry with `resume` set, and `placeWaiting` on the task, in one transaction) and its message is acknowledged.
//   - `grantResume` is the pump's step for the head of the line when it is a resume: the entry leaves the line, the place is taken (counters conditioned on room) and the run's dispatch message is sent again through the outbox,
//     all in one transaction, so two places freed at once, or a close at the same moment, can never start a run twice or over the limit.
//   - A resume entry holds no count of `QUEUE_PER_PERSON_MAX` (a resume is never refused); each parked task has at most one entry, and no cap limits how many tasks a person may have parked (the volumes they keep are bounded instead: `parked-volumes.ts`).
import { change, when, type TransactItem } from "@agentx/contracts";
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
import { keepPrepareWatchWhileWaiting, restartPrepareWatch } from "./prepare-watch.js";
import { waitsOnPerson } from "./waits-on-person.js";
import type { OperationRecord, TaskRecord } from "./records.js";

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

/**
 * Takes a stale entry (its task closed or moved on, or its run ended) out of the line and clears the task's mark. Never a count: a resume entry has none. The entry was the only thing that would ever send its run again (the run's
 * dispatch message was acknowledged when it joined), so a run that is still accepted and still holds the workspace is ended as failed first, fenced to its own hold: nothing is left live with nobody to send it, and the person's Retry
 * prepares again. Done before the entry goes, so an end that fails leaves the entry to be dropped again by the next pass.
 */
async function dropEntry(deps: TaskFlowDeps, entry: QueueEntry, developerId: string, task: TaskRecord | undefined): Promise<void> {
  const resume = entry.resume!;
  if (await runIsLive(deps, resume)) {
    const live = await readOperation(deps, resume.workspaceId, resume.operationId);
    if (live !== undefined) await recordOperationResult(deps, { workspaceId: live.workspaceId, operationId: live.id, fence: live.fence, status: "FAILED", error: "it gave up its place in line: the task no longer waits for a place" });
    log(deps, { event: "task_flow.resume_line_run_ended", taskId: entry.taskId });
  }
  const items: TransactItem[] = [{ kind: "delete", key: queueEntryKey(deps.companyId, developerId, entry.queuedAt, entry.taskId), condition: when.present() }];
  if (task?.placeWaiting?.operationId === entry.resume?.operationId) items.push({ kind: "update", key: taskKey(task!.taskId), ops: [change.remove("placeWaiting")], condition: when.exists("placeWaiting") });
  await deps.store.transact(items);
}

/** Whether the run an entry waits for can still go: its workspace is open, it is still the workspace's active run, and it has not ended. */
async function runIsLive(deps: TaskFlowDeps, resume: NonNullable<QueueEntry["resume"]>): Promise<boolean> {
  const workspace = await readWorkspace(deps, resume.workspaceId);
  const operation = await readOperation(deps, resume.workspaceId, resume.operationId);
  if (workspace === undefined || operation === undefined || workspace.status === "CLOSED" || workspace.status === "CLOSING") return false;
  return workspace.activeOperationId === operation.id && workspace.fence === operation.fence && !isTerminalStatus(operation.status) && operation.status === "ACCEPTED";
}

/**
 * Whether the task's run waits in the person's line for a place and could still be sent when one is given back: the task is open, names that run as the one waiting, and the run is still accepted and holds the workspace. Such a wait
 * is the person's line and not a preparation that hangs: the step's row does not block the task for it (`processDueDispatchRow`), and the wait keeps its own words on the page.
 */
export async function waitsInPlaceLine(deps: TaskFlowDeps, taskId: string): Promise<boolean> {
  const task = await readTask(deps, taskId);
  if (task?.placeWaiting === undefined || task.closedAt !== undefined || task.closeOperationId !== undefined) return false;
  const workspace = await readWorkspace(deps, task.workspaceId);
  return workspace !== undefined && workspace.activeOperationId === task.placeWaiting.operationId && runIsLive(deps, { workspaceId: workspace.id, operationId: task.placeWaiting.operationId, kind: "prepare" });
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
    await dropEntry(deps, entry, developerId, task);
    return true;
  }
  const at = iso(deps);
  const message: DispatchMessage = { v: 1, companyId: deps.companyId, workspaceId: resume.workspaceId, operationId: resume.operationId };
  const outboxId = `${resume.operationId}:place:${Date.parse(at)}`;
  const result = await deps.store.transact([
    { kind: "delete", key: queueEntryKey(deps.companyId, developerId, entry.queuedAt, entry.taskId), condition: when.present() },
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

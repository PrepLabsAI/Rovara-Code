// The person's queue of tasks that could not start yet. A person may hold DEVELOPER_LIMIT open places; a start made when every place is taken is not refused, it waits in line:
//   - the task is made at once as a QUEUED task (a task record with `queued` set, its index row and its start-request record), with the quote and the limit it will start with fixed now; it holds no workspace, no place and no money,
//   - when one of the person's places is given back (a task finished, was closed, or its preparation failed) the OLDEST queued task of that person is started, by the same start every task goes through,
//   - a person can cancel a queued task any time (nothing is spent, so nothing is owed), and each person queues at most QUEUE_PER_PERSON_MAX tasks; beyond that the start is refused in words,
//   - the start of a queued task checks the project, the AI settings and the allowances again: a task that can no longer start is stopped with the reason in plain words, never started over a limit.
// The queue applies to the person's own limit. When the whole install is full the start is refused as it always was, and a setup run or a wiki build (which are not a person's tasks) is never queued.
import { AgentXError, agentXError, change, when, type Condition, type DocumentKey, type JsonValue, type TransactItem } from "@agentx/contracts";
import { recordAudit, stageAudit } from "./admission.js";
import type { TaskFlowDeps, TaskStartCaller } from "./deps.js";
import { QUEUE_PER_PERSON_MAX, developerOfCharge, listQueue, queueEntryKey, queuePlaceOf, type QueueEntry } from "./task-queue-read.js";
import { releaseFinishedPlacesOf } from "./finished-slots.js";
import { limitReached } from "./limits.js";
import { taskIndexKey, taskKey, type WorkspaceCharge } from "./keys.js";
import { readTask, taskViewOf } from "./reads.js";
import { toDocument, type TaskRecord } from "./records.js";
import { iso, limitsOf, log, newId } from "./support.js";

export const QUEUE_FULL_WORDS = `you already have ${String(QUEUE_PER_PERSON_MAX)} tasks waiting to start; cancel one, or wait for a task to finish`;
/** What a start from the queue needs from the entry: the ids the queued task already has, and the quote it was given. */
export interface QueuedStart { taskId: string; workspaceId: string; conversationId: string; queuedAt: string; startComparison: TaskRecord["startComparison"] }

/** The start's own facts the queue needs to make the queued task and its entry. */
export interface QueueFacts {
  caller: TaskStartCaller;
  value: unknown;
  taskId: string;
  payloadHash: string;
  idempotencyKey: DocumentKey;
  project: string;
  title: string;
  revision: number;
  ownerKey: string;
  requestText: string;
  client: string;
  origin: NonNullable<TaskRecord["origin"]>;
  share: TaskRecord["share"];
  charge: WorkspaceCharge;
  quote: () => Promise<TaskRecord["startComparison"]>;
  limitFor: (comparison: TaskRecord["startComparison"]) => Pick<TaskRecord, "taskLimitMicros" | "planningAllowanceMicros">;
}

/** An id the queued task already has (a start from the queue), or a new one. */
export const idOr = (deps: Pick<TaskFlowDeps, "newId">, existing: string | undefined): string => existing ?? newId(deps);

export function limitError(full: "member" | "organization", limits: { member: number; organization: number }): AgentXError {
  return full === "member"
    ? agentXError("WORKSPACE_LIMIT", `you have reached the limit of ${String(limits.member)} open workspaces per person; close a task to start another`)
    : agentXError("WORKSPACE_LIMIT", `this install has reached its limit of ${String(limits.organization)} open workspaces; close a task, or ask an admin`);
}

/** The caller as it is kept in the queue: the person and the trusted facts the start was made with. Nothing a request body could carry. */
const callerRecord = (caller: TaskStartCaller): JsonValue => JSON.parse(JSON.stringify({
  principal: caller.principal, origin: caller.origin, client: caller.client, slackUserId: caller.slackUserId, ticket: caller.ticket, scriptToken: caller.scriptToken, webApp: caller.webApp,
})) as JsonValue;
const callerOf = (entry: QueueEntry): TaskStartCaller => entry.caller as unknown as TaskStartCaller;

/** The answer for a task that waits. */
export async function queuedResult(deps: TaskFlowDeps, task: TaskRecord, duplicate: boolean) {
  const place = await queuePlaceOf(deps, task);
  return { task: await taskViewOf(deps, task), duplicate, ...(place === undefined ? {} : { queued: place }) };
}

/** Tells the host. Best effort. */
async function notify(deps: TaskFlowDeps, event: Parameters<NonNullable<TaskFlowDeps["queueNotice"]>>[0]): Promise<void> {
  try {
    await deps.queueNotice?.(event);
  } catch (error) {
    log(deps, { event: "task_flow.queue_notice_failed", kind: event.kind, error: error instanceof Error ? error.name : "unknown" });
  }
}

/** Makes the queued task, its index row, its start-request entry and its idempotency record in one transaction. */
async function enqueue(deps: TaskFlowDeps, facts: QueueFacts) {
  const { caller, taskId } = facts;
  const developerId = caller.principal.personId;
  const ahead = await listQueue(deps, developerId);
  if (ahead.length >= QUEUE_PER_PERSON_MAX) {
    await recordAudit(deps, { eventId: `task.start_refused:${taskId}`, actor: { type: "person", id: developerId }, action: "task.start_refused", subject: { type: "task", id: taskId }, details: { project: facts.project, code: "WORKSPACE_LIMIT", queueFull: true } });
    throw agentXError("WORKSPACE_LIMIT", QUEUE_FULL_WORDS);
  }
  const comparison = await facts.quote();
  const at = iso(deps);
  const task: TaskRecord = {
    ...taskKey(taskId), entityType: "DEVELOPER_TASK", companyId: deps.companyId, taskId, developerId, provider: caller.principal.provider, developerName: caller.principal.displayName,
    ...(caller.slackUserId === undefined ? {} : { slackUserId: caller.slackUserId }),
    ...(comparison === undefined ? {} : { startComparison: comparison }),
    ...facts.limitFor(comparison),
    origin: facts.origin, client: facts.client, project: facts.project, title: facts.title, workspaceId: newId(deps), ownerKey: facts.ownerKey, conversationId: newId(deps), startingRevision: facts.revision,
    charge: facts.charge, shared: facts.share !== undefined, ...(facts.share === undefined ? {} : { share: facts.share }), requestText: facts.requestText, createdAt: at, updatedAt: at, queued: { at },
  };
  const entry: QueueEntry = {
    ...queueEntryKey(deps.companyId, developerId, at, taskId), entityType: "TASK_QUEUE_ENTRY", companyId: deps.companyId, developerId, taskId, title: facts.title, queuedAt: at,
    request: JSON.parse(JSON.stringify(facts.value ?? null)) as JsonValue, caller: callerRecord(caller),
  };
  const result = await deps.store.transact([
    { kind: "put", item: entry, condition: when.absent() },
    { kind: "put", item: toDocument(task), condition: when.absent() },
    { kind: "put", item: { ...taskIndexKey(developerId, at, taskId), entityType: "DEVELOPER_TASK_INDEX", taskId, orgId: deps.companyId, project: facts.project, title: facts.title, client: facts.client, status: "STARTING", shared: task.shared, startingRevision: facts.revision, workspaceId: task.workspaceId, createdAt: at, updatedAt: at }, condition: when.absent() },
    { kind: "put", item: { ...facts.idempotencyKey, entityType: "IDEMPOTENCY", taskId, payloadHash: facts.payloadHash }, condition: when.absent() },
    ...stageAudit(deps, { eventId: `task.queued:${taskId}`, actor: { type: "person", id: developerId }, action: "task.queued", subject: { type: "task", id: taskId }, details: { project: facts.project } }),
  ]);
  if (!result.applied) throw agentXError("WORKSPACE_BUSY", "Rovara could not queue the task just now; try again with the same request_id");
  await notify(deps, { kind: "queued", task });
  return queuedResult(deps, task, false);
}

export interface LimitGateInput {
  charge: WorkspaceCharge;
  limits: { member: number; organization: number };
  fromQueue: QueuedStart | undefined;
  /** A setup run or a wiki build: never queued. */
  queueable: boolean;
  facts: QueueFacts;
  refuse: (error: AgentXError) => Promise<never>;
}

/**
 * The open-task limit at a start. Undefined: there is room, go on and start. A start made while the person's places are all taken waits in line and answers that (a task of the person's that already ended has given its place back at
 * that moment; the ones that ended before that existed are given back here first, release only). A start from the queue that finds no room stays queued. The install being full refuses, as it always did.
 */
export async function limitGate(deps: TaskFlowDeps, input: LimitGateInput) {
  const { charge, limits, fromQueue } = input;
  let full = await limitReached(deps.store, charge, limits);
  if (fromQueue !== undefined) return full === undefined ? undefined : stillQueued(deps, fromQueue.taskId);
  full = await freeRoom(deps, charge, limits, full, input.facts.caller.principal.personId);
  return full === undefined ? undefined : queueOrRefuse(deps, input, full);
}

/** Gives back the places of tasks that ended before places were freed on finish, and lets older queued tasks start first: a new start never jumps the line. */
async function freeRoom(deps: TaskFlowDeps, charge: WorkspaceCharge, limits: { member: number; organization: number }, full: "member" | "organization" | undefined, developerId: string) {
  if (full === "organization") return full;
  if (full === "member") await releaseFinishedPlacesOf(deps, charge);
  else if ((await listQueue(deps, developerId, 1)).length === 0) return undefined;
  await deps.afterPlaceFreed?.(charge);
  return limitReached(deps.store, charge, limits);
}

/** Queues the start when it is the person's own limit that is full and it may be queued; otherwise refuses in words. */
export async function queueOrRefuse(deps: TaskFlowDeps, input: Pick<LimitGateInput, "limits" | "queueable" | "facts" | "refuse">, full: "member" | "organization") {
  if (full === "member" && input.queueable) return enqueue(deps, input.facts);
  return input.refuse(limitError(full, input.limits));
}

async function stillQueued(deps: TaskFlowDeps, taskId: string) {
  const task = await readTask(deps, taskId);
  if (task === undefined) throw agentXError("TASK_NOT_FOUND", "no such task");
  return queuedResult(deps, task, true);
}

/** After a start from the queue lost its transaction: another call started it, it was cancelled, or a place was taken meanwhile. The task as it stands is the answer. */
export async function queuedStartLost(deps: TaskFlowDeps, taskId: string) {
  const task = await readTask(deps, taskId);
  return task === undefined ? undefined : queuedResult(deps, task, true);
}

/** The items a start from the queue adds to its transaction: the entry leaves the queue (so a cancel and a start cannot both win) and the queued index row is replaced by the started task's. */
export function queueStartItems(deps: Pick<TaskFlowDeps, "companyId">, developerId: string, from: QueuedStart, startedAt: string): TransactItem[] {
  return [
    { kind: "delete", key: queueEntryKey(deps.companyId, developerId, from.queuedAt, from.taskId), condition: when.present() },
    // The queued index row is replaced by the started one; started in the very instant it queued, it is the same row, which the start writes over.
    ...(from.queuedAt === startedAt ? [] : [{ kind: "delete" as const, key: taskIndexKey(developerId, from.queuedAt, from.taskId) }]),
  ];
}

/** The condition of the started task's index row: a new row, unless it writes over the queued task's own. */
export const indexCondition = (from: QueuedStart | undefined): { condition: Condition } | Record<string, never> => (from === undefined ? { condition: when.absent() } : {});

/** Stops a queued task that was cancelled or can no longer start: the task is closed (it never held anything), leaves the line, and says why when it was stopped. Answers false when it was not waiting any more. */
async function endQueued(deps: TaskFlowDeps, task: TaskRecord, how: { kind: "cancelled" | "stopped"; actorId: string; reason?: string }): Promise<boolean> {
  const at = iso(deps);
  const queuedAt = task.queued?.at;
  if (queuedAt === undefined) return false;
  const result = await deps.store.transact([
    { kind: "delete", key: queueEntryKey(deps.companyId, task.developerId, queuedAt, task.taskId), condition: when.present() },
    {
      kind: "update", key: taskKey(task.taskId),
      ops: [change.set("closedAt", at), change.set("updatedAt", at), change.remove("queued"), ...(how.reason === undefined ? [] : [change.set("queueStopped", how.reason)])],
      condition: when.and(when.exists("queued"), when.notExists("closedAt")),
    },
    { kind: "update", key: taskIndexKey(task.developerId, task.createdAt, task.taskId), ops: [change.set("status", "CLOSED"), change.set("updatedAt", at)], condition: when.present() },
    ...stageAudit(deps, { eventId: `task.queue_${how.kind}:${task.taskId}`, actor: { type: how.kind === "cancelled" ? "person" : "system", id: how.actorId }, action: how.kind === "cancelled" ? "task.queue_cancelled" : "task.queue_stopped", subject: { type: "task", id: task.taskId }, details: { project: task.project } }),
  ]);
  if (result.applied && how.kind === "stopped") await notify(deps, { kind: "stopped", task, ...(how.reason === undefined ? {} : { reason: how.reason }) });
  return result.applied;
}

/** A person cancels a task that is waiting: free, and at any time. A task that was started in the meantime is closed instead (the close of any started task). False when it was not waiting. */
export async function cancelQueuedTask(deps: TaskFlowDeps, task: TaskRecord, actorId: string): Promise<boolean> {
  return endQueued(deps, task, { kind: "cancelled", actorId });
}

/**
 * The stop of a task that waits (the cancel Cloud's Stop press sends): it leaves the line, free. The task as it is after, or undefined when it was not waiting (not queued, closed, or started in the meantime), so the caller goes on with
 * the ordinary stop.
 */
export async function cancelWaitingOnStop(deps: TaskFlowDeps, task: TaskRecord, actorId: string): Promise<TaskRecord | undefined> {
  if (task.queued === undefined || task.closedAt !== undefined) return undefined;
  if (!(await cancelQueuedTask(deps, task, actorId))) return undefined;
  return (await readTask(deps, task.taskId)) ?? task;
}

/** The words a refused start of a queued task gives the person: the refusal's own sentence (fixed words, no codes). */
const stopReasonOf = (error: unknown): string => {
  if (!(error instanceof AgentXError)) return "it could not be started";
  return error.message.replace(`${error.code}: `, "").slice(0, 300);
};

type QueueStarter = (deps: TaskFlowDeps, caller: TaskStartCaller, value: unknown, run: { fromQueue: QueuedStart }) => Promise<unknown>;

/** A fault that says nothing about whether the task may start (a store or network fault, a lost race after every try): the task keeps its place in line rather than being stopped for it. */
const isPassingFault = (error: unknown): boolean => !(error instanceof AgentXError) || error.code === "WORKSPACE_BUSY";

/**
 * Starts one waiting task through the flow's own start; one that can no longer start is stopped with the reason (never left in the line, never spending). A passing fault leaves it waiting, first in line, for the next place given
 * back or the next start; false then, so the caller stops for now.
 */
async function startOne(deps: TaskFlowDeps, entry: QueueEntry, task: TaskRecord, queuedAt: string, start: QueueStarter): Promise<boolean> {
  try {
    await start(deps, callerOf(entry), entry.request, { fromQueue: { taskId: task.taskId, workspaceId: task.workspaceId, conversationId: task.conversationId, queuedAt, startComparison: task.startComparison } });
    const now = await readTask(deps, task.taskId);
    if (now !== undefined && now.queued === undefined && now.closedAt === undefined) await notify(deps, { kind: "started", task: now });
    return true;
  } catch (error) {
    if (isPassingFault(error)) {
      log(deps, { event: "task_flow.queued_start_deferred", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" });
      return false;
    }
    log(deps, { event: "task_flow.queued_start_stopped", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" });
    await endQueued(deps, task, { kind: "stopped", actorId: "queue", reason: stopReasonOf(error) });
    return true;
  }
}

/**
 * One place was given back: starts the oldest task the person has waiting, again while there is room. A task that can no longer start (the project, the AI settings or an allowance changed while it waited) is stopped with the reason.
 * `start` is the flow's own start. Never throws.
 */
export async function startNextQueued(deps: TaskFlowDeps, charge: WorkspaceCharge, start: QueueStarter): Promise<void> {
  const developerId = developerOfCharge(charge);
  try {
    const limits = await limitsOf(deps);
    for (let started = 0; started <= QUEUE_PER_PERSON_MAX; started += 1) {
      if (await limitReached(deps.store, charge, limits) !== undefined) return;
      const [entry] = await listQueue(deps, developerId, 1);
      if (entry === undefined) return;
      const task = await readTask(deps, entry.taskId);
      if (task?.queued === undefined || task.closedAt !== undefined) {
        await deps.store.delete({ key: queueEntryKey(deps.companyId, developerId, entry.queuedAt, entry.taskId) });
        continue;
      }
      if (!(await startOne(deps, entry, task, task.queued.at, start))) return;
    }
  } catch (error) {
    log(deps, { event: "task_flow.queue_pump_failed", error: error instanceof Error ? error.name : "unknown" });
  }
}

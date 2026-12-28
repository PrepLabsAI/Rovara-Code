import { checkStartRoom, isPublicCompany, publicStartItems } from "../public-compute.js";
// The person's queue of tasks that could not start yet. A person may hold DEVELOPER_LIMIT open places; a start made when every place is taken is not refused, it waits in line:
//   - the task is made at once as a QUEUED task (a task record with `queued` set, its index row and its start-request record), with the quote and the limit it will start with fixed now; it holds no workspace, no place and no money,
//   - when one of the person's places is given back (a task finished, was closed, or its preparation failed) the OLDEST queued task of that person is started, by the same start every task goes through,
//   - a person can cancel a queued task any time (nothing is spent, so nothing is owed), and each person queues at most QUEUE_PER_PERSON_MAX tasks; beyond that the start is refused in words,
//   - the start of a queued task checks the project, the AI settings and the allowances again: a task that can no longer start is stopped with the reason in plain words, never started over a limit.
// The queue applies to the person's own limit and to the install's: a start made while the install is full waits in the person's line too (the sweep starts it when a place frees anywhere, the oldest waiting task of anyone first, so nobody is passed over for ever). A setup run or a wiki build (which are not a person's tasks) is never queued.
// The same line holds a run resumed after its task waited on a person, when the person is full (`resume-line.ts`): one first-in-first-out line, oldest first.
import { AgentXError, agentXError, change, when, type Condition, type DocumentKey, type JsonValue, type TransactItem } from "@agentx/contracts";
import { admissionRefusal, admissionStopOf, recordAudit, stageAudit } from "./admission.js";
import type { StartResult } from "./start.js";
import type { TaskFlowDeps, TaskStartCaller } from "./deps.js";
import { QUEUE_PER_PERSON_MAX, LINE_READ_MAX, developerOfCharge, listQueue, startsOf, queueCountKey, queueEntryKey, queuePersonKey, queuePlaceOf, queuedPeopleWalk, readSweepCursor, writeSweepCursor, QUEUE_SWEEP_PAGES_MAX, type QueueEntry } from "./task-queue-read.js";
import { releaseFinishedPlacesOf } from "./finished-slots.js";
import { syncParkedPlaces } from "./parked-places.js";
import { grantResume } from "./resume-line.js";
import { limitReached } from "./limits.js";
import { developerCharge, taskIndexKey, taskKey, type WorkspaceCharge } from "./keys.js";
import { readTask, taskViewOf } from "./reads.js";
import { toDocument, type QueueRecordFields, type TaskRecord } from "./records.js";
import { iso, limitsOf, log, newId } from "./support.js";
import { startFenceItems, withoutStartFence } from "./start-fence.js";
import { queuedRunLeaveItem } from "../environment/queued-run.js";
import { SETUP_AGENT_BUSY } from "../environment/run-state.js";

export const QUEUE_FULL_WORDS = `you already have ${String(QUEUE_PER_PERSON_MAX)} tasks waiting to start; cancel one, or wait for a task to finish`;
/** The same refusal for a Get ready press (a sentence a page shows as it is: capitalised and ended, and it says what to do next). */
export const QUEUE_FULL_SETUP_WORDS = `You already have ${String(QUEUE_PER_PERSON_MAX)} tasks waiting to start. Cancel one, or wait for a task to finish, then press Get ready again.`;
/** What a start from the queue needs from the entry: the ids the queued task already has, and the quote it was given. */
export interface QueuedStart { taskId: string; workspaceId: string; conversationId: string; queuedAt: string; startComparison: TaskRecord["startComparison"] }

/** The start's own facts the queue needs to make the queued task and its entry. */
export interface QueueFacts {
  caller: TaskStartCaller;
  value: unknown;
  taskId: string;
  payloadHash: string;
  idempotencyKey: DocumentKey;
  replay: () => Promise<StartResult | undefined>;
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
  limitFor: (comparison: TaskRecord["startComparison"]) => Pick<TaskRecord, "taskLimitMicros">;
  /**
   * A Get ready run that waits (owner decision 8, 2026-12-15): what the queued run keeps. `run` is its line entry's own facts (`QueuedSetupRun`, plain data), `fields` the task record's setup fields (the same ones the started task has), `items`
   * the writes that go in the queueing transaction (the project's queued-run marker), and `taken` whether the project already has a Get ready run waiting (a lost transaction then means that, not a full line).
   */
  setup?: { run: JsonValue; fields: Pick<TaskRecord, "purpose" | "setupAgentLimits" | "setupAgentCarryOver" | "environmentRun">; items: (taskId: string, at: string) => TransactItem[]; taken: () => Promise<boolean> };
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

/** One more waiting task on the person's count: the store itself refuses it when the count is already at the most, so two starts at once cannot both take the last place. */
const countUp = (companyId: string, developerId: string): TransactItem => ({
  kind: "update", key: queueCountKey(companyId, developerId),
  ops: [change.add("count", 1)],
  condition: when.or(when.notExists("count"), when.lt("count", QUEUE_PER_PERSON_MAX)),
});
/** One fewer: in the very transaction that takes an entry out of the line. (A line that began before the count existed has none to lower; it is left as it is.) */
const countDown = (companyId: string, developerId: string): TransactItem => ({
  kind: "update", key: queueCountKey(companyId, developerId), ops: [change.add("count", -1)], condition: when.or(when.notExists("count"), when.gte("count", 1)),
});

/** The start's refusal when the line is full: audited, then the fixed words. */
async function refuseQueueFull(deps: TaskFlowDeps, facts: QueueFacts): Promise<never> {
  const developerId = facts.caller.principal.personId;
  await recordAudit(deps, { eventId: `task.start_refused:${facts.taskId}`, actor: { type: "person", id: developerId }, action: "task.start_refused", subject: { type: "task", id: facts.taskId }, details: { project: facts.project, code: "WORKSPACE_LIMIT", queueFull: true } });
  throw agentXError("WORKSPACE_LIMIT", facts.setup === undefined ? QUEUE_FULL_WORDS : QUEUE_FULL_SETUP_WORDS);
}

/** A Get ready press that lost its transaction because the project already has a run waiting: the one answer is that it is busy (the marker is there), not a full line. */
async function refuseIfRunWaiting(facts: QueueFacts): Promise<void> {
  if (facts.setup !== undefined && await facts.setup.taken()) throw agentXError("WORKSPACE_BUSY", SETUP_AGENT_BUSY);
}

async function admitQueuedStart(deps: TaskFlowDeps, facts: QueueFacts): Promise<"task" | "setup"> {
  if (isPublicCompany(deps.companyId)) {
    const verdict = await deps.admission.admit({ companyId: deps.companyId, idempotencyKey: `queue:${facts.taskId}`, action: "queue.start", projectName: facts.project });
    if (!verdict.allowed) throw admissionRefusal(verdict);
  }
  return facts.setup === undefined ? "task" : "setup";
}

async function reconcileQueue(deps: TaskFlowDeps, facts: QueueFacts, startKind: "task" | "setup", at: string): Promise<void> {
  const developerId = facts.caller.principal.personId;
  await refuseIfRunWaiting(facts);
  await checkStartRoom(deps.store, deps.companyId, startKind, at);
  const waiting = startsOf(await listQueue(deps, developerId));
  if (waiting.length >= QUEUE_PER_PERSON_MAX) return refuseQueueFull(deps, facts);
  await deps.store.transact([{ kind: "update", key: queueCountKey(deps.companyId, developerId), ops: [change.set("count", waiting.length)], condition: when.gte("count", QUEUE_PER_PERSON_MAX) }]);
}

/** Makes the queued task, its index row, its start-request entry and its idempotency record in one transaction. The most a person may have waiting is held by the transaction itself, not by a read before it. */
async function enqueue(deps: TaskFlowDeps, facts: QueueFacts) {
  const { caller, taskId } = facts;
  const developerId = caller.principal.personId;
  if (startsOf(await listQueue(deps, developerId)).length >= QUEUE_PER_PERSON_MAX) return refuseQueueFull(deps, facts);
  const startKind = await admitQueuedStart(deps, facts);
  const comparison = await facts.quote();
  const at = iso(deps);
  const task: TaskRecord = {
    ...taskKey(taskId), entityType: "DEVELOPER_TASK", companyId: deps.companyId, taskId, developerId, provider: caller.principal.provider, developerName: caller.principal.displayName,
    ...(caller.slackUserId === undefined ? {} : { slackUserId: caller.slackUserId }),
    ...(comparison === undefined ? {} : { startComparison: comparison }),
    ...facts.limitFor(comparison),
    ...(facts.setup?.fields ?? {}),
    origin: facts.origin, client: facts.client, project: facts.project, title: facts.title, workspaceId: newId(deps), ownerKey: facts.ownerKey, conversationId: newId(deps), startingRevision: facts.revision,
    charge: facts.charge, shared: facts.share !== undefined, ...(facts.share === undefined ? {} : { share: facts.share }), requestText: facts.requestText, createdAt: at, updatedAt: at, queued: { at },
  };
  const entry: QueueEntry = {
    ...queueEntryKey(deps.companyId, developerId, at, taskId), entityType: "TASK_QUEUE_ENTRY", companyId: deps.companyId, developerId, taskId, title: facts.title, queuedAt: at,
    request: JSON.parse(JSON.stringify(facts.value ?? null)) as JsonValue, caller: callerRecord(caller),
    ...(facts.setup === undefined ? {} : { setup: facts.setup.run }),
  };
  const items: TransactItem[] = [
    { kind: "put", item: entry, condition: when.absent() },
    countUp(deps.companyId, developerId),
    ...publicStartItems(deps.companyId, startKind, at),
    // The company's list of people with a line, for the sweep that starts what a freed place anywhere makes room for.
    { kind: "put", item: { ...queuePersonKey(deps.companyId, developerId), entityType: "TASK_QUEUE_PERSON", companyId: deps.companyId, developerId } },
    { kind: "put", item: toDocument(task), condition: when.absent() },
    ...(facts.setup?.items(taskId, at) ?? []),
    // The caller's fence (a Slack thread's guard row, the checks of the host's view of the company) is part of THIS transaction too: the start from the queue runs later, outside the caller's call, so a fence not written here is never written
    // (a queued Slack task had no guard row, and its thread's replies were taken for new questions; beta 2026-12-15).
    ...startFenceItems({ taskId, workspaceId: task.workspaceId, project: facts.project, title: facts.title, principal: caller.principal, client: facts.client, receivedAt: at, origin: facts.origin, ...(caller.ticket === undefined ? {} : { ticket: caller.ticket }) }),
    { kind: "put", item: { ...taskIndexKey(developerId, at, taskId), entityType: "DEVELOPER_TASK_INDEX", taskId, orgId: deps.companyId, project: facts.project, title: facts.title, client: facts.client, status: "STARTING", shared: task.shared, startingRevision: facts.revision, workspaceId: task.workspaceId, createdAt: at, updatedAt: at }, condition: when.absent() },
    { kind: "put", item: { ...facts.idempotencyKey, entityType: "IDEMPOTENCY", taskId, payloadHash: facts.payloadHash }, condition: when.absent() },
    ...stageAudit(deps, { eventId: `task.queued:${taskId}`, actor: { type: "person", id: developerId }, action: "task.queued", subject: { type: "task", id: taskId }, details: { project: facts.project } }),
  ];
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if ((await deps.store.transact(items)).applied) {
      await notify(deps, { kind: "queued", task });
      return queuedResult(deps, task, false);
    }
    // Lost: another Get ready run of the project queued first (its marker is there), the line filled up meanwhile (another start took the last place), or the count had drifted above the real line. A full line refuses; a count
    // above the line is put right and the start tried once more.
    // A concurrent retry may have taken the last daily place for this very request.
    const winner = await facts.replay();
    if (winner !== undefined) return winner;
    await reconcileQueue(deps, facts, startKind, at);
  }
  throw agentXError("WORKSPACE_BUSY", "Rovara could not queue the task just now; try again with the same request_id");
}

export interface LimitGateInput {
  charge: WorkspaceCharge;
  limits: { member: number; organization: number };
  fromQueue: QueuedStart | undefined;
  /** A wiki build is never queued; a Get ready run is, when it brings its own facts (`QueueFacts.setup`). */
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
  // Tasks that wait on a person hold no place: the count is brought in step with what the person's tasks do now before it is judged.
  await syncParkedPlaces(deps, charge);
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
  if (input.queueable) return enqueue(deps, input.facts);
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
    countDown(deps.companyId, developerId),
    // The queued index row is replaced by the started one; started in the very instant it queued, it is the same row, which the start writes over.
    ...(from.queuedAt === startedAt ? [] : [{ kind: "delete" as const, key: taskIndexKey(developerId, from.queuedAt, from.taskId) }]),
  ];
}

/** The condition of the started task's index row: a new row, unless it writes over the queued task's own. */
export const indexCondition = (from: QueuedStart | undefined): { condition: Condition } | Record<string, never> => (from === undefined ? { condition: when.absent() } : {});

/** Stops a queued task that was cancelled or can no longer start: the task is closed (it never held anything), leaves the line, and says why when it was stopped. Answers false when it was not waiting any more. */
async function endQueued(deps: TaskFlowDeps, task: TaskRecord, how: { kind: "cancelled" | "stopped"; actorId: string; reason?: string; stopKind?: string }): Promise<boolean> {
  const at = iso(deps);
  const queuedAt = task.queued?.at;
  if (queuedAt === undefined) return false;
  const result = await deps.store.transact([
    { kind: "delete", key: queueEntryKey(deps.companyId, task.developerId, queuedAt, task.taskId), condition: when.present() },
    countDown(deps.companyId, task.developerId),
    {
      kind: "update", key: taskKey(task.taskId),
      ops: [change.set("closedAt", at), change.set("updatedAt", at), change.remove("queued"), ...(how.reason === undefined ? [] : [change.set("queueStopped", how.reason)]), ...(how.stopKind === undefined ? [] : [change.set("queueStopKind", how.stopKind)])],
      condition: when.and(when.exists("queued"), when.notExists("closedAt")),
    },
    { kind: "update", key: taskIndexKey(task.developerId, task.createdAt, task.taskId), ops: [change.set("status", "CLOSED"), change.set("updatedAt", at)], condition: when.present() },
    // A Get ready run that leaves the line takes the project's queued-run marker with it, in the same transaction.
    ...(task.purpose === "setup_agent" ? [queuedRunLeaveItem(deps.companyId, task.project)] : []),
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

/** B3: the refusal's typed stop reason (an admission refusal's `detail.stop`), kept beside its words, so a reader never tells the kind from the sentence. */
const stopKindOf = (error: unknown): { stopKind?: string } => {
  const kind = error instanceof AgentXError ? admissionStopOf(error)?.limit : undefined;
  return kind === undefined ? {} : { stopKind: kind };
};

/** `setup`: a Get ready run's own facts (`QueueEntry.setup`); the flow starts such an entry through the host (`TaskFlowDeps.queuedSetupStart`), any other through its own start. */
export type QueueStarter = (deps: TaskFlowDeps, caller: TaskStartCaller, value: unknown, run: { fromQueue: QueuedStart; setup?: JsonValue }) => Promise<unknown>;

/**
 * An entry that cannot start JUST NOW for a reason of its own that will pass (a Get ready run whose project has another run going, or whose person's standing could not be read): it keeps its place and is tried first on the next
 * pass, but it does not hold up the entries behind it, which are looked at in their order (`pumpOnce`'s `skip`). Not an `AgentXError`: it never stops the entry.
 */
export class QueuedEntryBlocked extends Error {
  override name = "QueuedEntryBlocked";
}

/** A fault that says nothing about whether the task may start (a store or network fault, a lost race after every try): the task keeps its place in line rather than being stopped for it. */
const isPassingFault = (error: unknown): boolean => !(error instanceof AgentXError) || error.code === "WORKSPACE_BUSY";

/**
 * Starts one waiting task through the flow's own start; one that can no longer start is stopped with the reason (never left in the line, never spending). A passing fault leaves it waiting, first in line, for the next place given
 * back or the next start; false then, so the caller stops for now.
 */
async function startOne(deps: TaskFlowDeps, entry: QueueEntry, task: TaskRecord, queuedAt: string, start: QueueStarter): Promise<boolean | "blocked"> {
  try {
    // The queued task's own start: never under the fence of the call that set it off (another person's or another thread's start); its own fence was written when it queued.
    await withoutStartFence(() => start(deps, callerOf(entry), entry.request, { fromQueue: { taskId: task.taskId, workspaceId: task.workspaceId, conversationId: task.conversationId, queuedAt, startComparison: task.startComparison }, ...(entry.setup === undefined ? {} : { setup: entry.setup }) }));
    const now = await readTask(deps, task.taskId);
    if (now !== undefined && now.queued === undefined && now.closedAt === undefined) await notify(deps, { kind: "started", task: now });
    return true;
  } catch (error) {
    if (error instanceof QueuedEntryBlocked) {
      log(deps, { event: "task_flow.queued_start_blocked", taskId: task.taskId });
      return "blocked";
    }
    if (isPassingFault(error)) {
      log(deps, { event: "task_flow.queued_start_deferred", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" });
      return false;
    }
    log(deps, { event: "task_flow.queued_start_stopped", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" });
    await endQueued(deps, task, { kind: "stopped", actorId: "queue", reason: stopReasonOf(error), ...stopKindOf(error) });
    return true;
  }
}

/** What one step of a person's line did: the head left the line ("moved"), the line is empty or has no room ("stop"), or nothing changed and the line is read again ("again"). */
type PumpStep = "moved" | "again" | "stop";

/**
 * One step of the person's line: the first entry not blocked in this pass (`skip`: the entries that answered `QueuedEntryBlocked`) is started (a start), granted its place (a resume) or dropped when stale, while the person and the
 * install have room. A blocked entry keeps its place (it is only passed over in this pass, so it is tried first on the next) and the step answers "again", so the entry behind it is looked at; entries that can start keep their order.
 */
async function pumpOnce(deps: TaskFlowDeps, charge: WorkspaceCharge, limits: { member: number; organization: number }, start: QueueStarter, skip: Set<string> = new Set()): Promise<PumpStep> {
  const developerId = developerOfCharge(charge);
  if (await limitReached(deps.store, charge, limits) !== undefined) return "stop";
  const entry = skip.size === 0 ? (await listQueue(deps, developerId, 1))[0] : (await listQueue(deps, developerId)).find((candidate) => !skip.has(candidate.taskId));
  if (entry === undefined) return "stop";
  // A run resumed after its task waited on a person: its place is taken and its run sent again (`resume-line.ts`).
  // An entry whose grant or end keeps failing (a store that refuses its write) must not hold up the line: it is logged and passed over for this pass, kept where it is (never deleted on a failure), and the entry behind it is looked at.
  if (entry.resume !== undefined) {
    try { return (await grantResume(deps, entry, developerId)) ? "moved" : "again"; } catch (error) {
      log(deps, { event: "task_flow.resume_entry_failed", taskId: entry.taskId, error: error instanceof Error ? error.name : "unknown" });
      skip.add(entry.taskId);
      return "again";
    }
  }
  const task = await readTask(deps, entry.taskId);
  if (task?.queued === undefined || task.closedAt !== undefined) {
    await deps.store.transact([{ kind: "delete", key: queueEntryKey(deps.companyId, developerId, entry.queuedAt, entry.taskId), condition: when.present() }, countDown(deps.companyId, developerId)]);
    return "moved";
  }
  const started = await startOne(deps, entry, task, task.queued.at, start);
  if (started === "blocked") { skip.add(entry.taskId); return "again"; }
  return started ? "moved" : "stop";
}

/**
 * One place was given back: starts the oldest task the person has waiting, again while there is room. A task that can no longer start (the project, the AI settings or an allowance changed while it waited) is stopped with the reason.
 * `start` is the flow's own start. Never throws.
 */
export async function startNextQueued(deps: TaskFlowDeps, charge: WorkspaceCharge, start: QueueStarter): Promise<void> {
  try {
    const limits = await limitsOf(deps);
    await syncParkedPlaces(deps, charge);
    const skip = new Set<string>();
    for (let steps = 0; steps <= LINE_READ_MAX; steps += 1) if (await pumpOnce(deps, charge, limits, start, skip) === "stop") return;
  } catch (error) {
    log(deps, { event: "task_flow.queue_pump_failed", error: error instanceof Error ? error.name : "unknown" });
  }
}

// ---- the limit, read again when the task starts

/** The Activity line of a task that started under a limit lowered while it waited (the words live in `task-queue-read.ts`, which the task view reads too). */
export { limitLoweredWords, limitLoweredCardWords } from "./task-queue-read.js";

/**
 * The task ceiling read again when a queued task starts, never cut quietly. The limit it queued with stands unless its project's ceiling is now lower: then the task starts under the lower ceiling (it is the limit the task runs under, and
 * `limitLoweredWords` says so in its Activity). A ceiling that cannot be read is a passing fault: the task keeps its place and its limit.
 */
export async function recheckQueuedLimit(deps: TaskFlowDeps, taskId: string): Promise<{ limitMicros: number } | undefined> {
  const task = await readTask(deps, taskId);
  if (task?.taskLimitMicros === undefined || deps.taskCeilingUsd === undefined) return undefined;
  const ceilingUsd = await deps.taskCeilingUsd(task);
  if (ceilingUsd === undefined) return undefined;
  const ceilingMicros = Math.floor(ceilingUsd * 1_000_000);
  return ceilingMicros >= task.taskLimitMicros ? undefined : { limitMicros: ceilingMicros };
}

/** The limit a task from the queue starts under, read again: undefined for any other start, and the refusal (words) thrown through `refuse` when the estimate no longer fits. */
export async function limitLoweredAtStart(deps: TaskFlowDeps, taskId: string, fromQueue: unknown, refuse: (error: AgentXError) => Promise<never>): Promise<{ limitMicros: number } | undefined> {
  if (fromQueue === undefined) return undefined;
  try {
    return await recheckQueuedLimit(deps, taskId);
  } catch (error) {
    if (error instanceof AgentXError) return refuse(error);
    throw error;
  }
}

/** The task's limit fields and the admission's allowance, with the lowered limit in place of the queued one. */
export function loweredStartLimit<T extends { task: object; admission: object }>(lowered: { limitMicros: number } | undefined, queued: T): T | { task: { taskLimitMicros: number }; admission: { planningAllowanceMicros: number } } {
  return lowered === undefined ? queued : { task: { taskLimitMicros: lowered.limitMicros }, admission: { planningAllowanceMicros: lowered.limitMicros } };
}

/** What the started task records about a lowered limit, for its Activity. */
export const loweredRecordFields = (lowered: { limitMicros: number } | undefined, at: string): Pick<QueueRecordFields, "limitLoweredWhileQueued"> => (lowered === undefined ? {} : { limitLoweredWhileQueued: { at, limitMicros: lowered.limitMicros } });

// ---- starting what a freed place makes room for, wherever it was freed

const sweeping = new WeakSet<object>();

/** Takes a person's marker away once their line is empty; a line that gained a task in the meantime gets it back, so no waiting task is ever left out of the sweep. */
async function clearPersonMarker(deps: TaskFlowDeps, developerId: string): Promise<void> {
  if ((await listQueue(deps, developerId, 1)).length > 0) return;
  await deps.store.transact([{ kind: "delete", key: queuePersonKey(deps.companyId, developerId) }]);
  if ((await listQueue(deps, developerId, 1)).length > 0) await deps.store.transact([{ kind: "put", item: { ...queuePersonKey(deps.companyId, developerId), entityType: "TASK_QUEUE_PERSON", companyId: deps.companyId, developerId } }]);
}

/** Walks the people's pages from `from`, at most `maxPages` of them: who is on them, and the cursor of the page it stopped before (to go on from), or undefined when it reached the last page. */
async function walkPeople(deps: TaskFlowDeps, from: string | undefined, maxPages: number): Promise<{ people: string[]; resumeAt: string | undefined }> {
  const people: string[] = [];
  let walked = 0;
  for await (const page of queuedPeopleWalk(deps, from)) {
    people.push(...page.people);
    walked += 1;
    if (walked >= maxPages && page.next !== undefined) return { people, resumeAt: page.next };
  }
  return { people, resumeAt: undefined };
}

/** A person whose line the sweep still pumps: the time their head entry joined, and how many steps their line has taken this sweep. */
interface LineHead { developerId: string; at: string; steps: number; /** The entries of this line blocked in this sweep (`QueuedEntryBlocked`): passed over until the next sweep. */ skip: Set<string> }

const chargeOf = (deps: TaskFlowDeps, developerId: string): WorkspaceCharge => developerCharge({ companyId: deps.companyId, developerId });
const headAt = async (deps: TaskFlowDeps, developerId: string): Promise<string | undefined> => (await listQueue(deps, developerId, 1))[0]?.queuedAt;
const olderFirst = (left: LineHead, right: LineHead): number => left.at.localeCompare(right.at) || left.developerId.localeCompare(right.developerId);

/** The heads of the people's lines (the parked places of each brought in step first); a person whose line is empty loses their marker. */
async function lineHeads(deps: TaskFlowDeps, people: readonly string[]): Promise<LineHead[]> {
  const heads: LineHead[] = [];
  for (const developerId of new Set(people)) {
    await syncParkedPlaces(deps, chargeOf(deps, developerId));
    const at = await headAt(deps, developerId);
    if (at === undefined) await clearPersonMarker(deps, developerId);
    else heads.push({ developerId, at, steps: 0, skip: new Set() });
  }
  return heads;
}

/**
 * Starts waiting tasks across the people, the OLDEST head of any line first, one step at a time, while there is room. A place the install frees therefore goes to whoever has waited longest, never back to the person who freed it nor to
 * whoever's id sorts first: a person held up by the whole install being full cannot be passed over for ever by people who keep queueing. A person with no room (their own limit, or the install's) leaves the walk.
 */
async function pumpOldestFirst(deps: TaskFlowDeps, people: readonly string[], start: QueueStarter): Promise<void> {
  const limits = await limitsOf(deps);
  const heads = await lineHeads(deps, people);
  while (heads.length > 0) {
    heads.sort(olderFirst);
    const head = heads[0]!;
    head.steps += 1;
    const step = await pumpOnce(deps, chargeOf(deps, head.developerId), limits, start, head.skip).catch((error: unknown) => {
      log(deps, { event: "task_flow.queue_pump_failed", error: error instanceof Error ? error.name : "unknown" });
      return "stop" as const;
    });
    const at = step === "stop" || head.steps > LINE_READ_MAX ? undefined : await headAt(deps, head.developerId);
    if (at !== undefined) { head.at = at; continue; }
    heads.shift();
    await clearPersonMarker(deps, head.developerId);
  }
}

/**
 * Starts the waiting tasks of every person who has a line, the oldest first across all of them (`pumpOldestFirst`), reading the people's markers page by page (a sweep never stops at the first page). A place freed anywhere (a task of
 * someone else finishing, stopping or closing, a worker freeing) can make room for a person whose line was held by the whole install being full, and nothing else would start it; this is also the one-minute safety net. `include` is a
 * person whose place was just freed: their line is looked at even when the pages this sweep walks do not reach them.
 * One sweep walks at most `QUEUE_SWEEP_PAGES_MAX` pages (`maxPages`); when it stops before the last page it saves the cursor, and the next sweep goes on from there (the walk ends at the last page, and the sweep after that starts
 * again from the first). Never throws. A sweep started inside a sweep does nothing and answers false (the caller pumps its own person's line instead).
 */
export async function sweepQueues(deps: TaskFlowDeps, start: QueueStarter, options: { include?: string; maxPages?: number } = {}): Promise<boolean> {
  if (sweeping.has(deps)) return false;
  sweeping.add(deps);
  let saved: string | undefined;
  try {
    saved = await readSweepCursor(deps);
    const walk = await walkPeople(deps, saved, options.maxPages ?? QUEUE_SWEEP_PAGES_MAX);
    await pumpOldestFirst(deps, options.include === undefined ? walk.people : [options.include, ...walk.people], start);
    if (walk.resumeAt !== saved) await writeSweepCursor(deps, walk.resumeAt);
  } catch (error) {
    log(deps, { event: "task_flow.queue_sweep_failed", error: error instanceof Error ? error.name : "unknown" });
    // A saved cursor the store no longer accepts must not stop every later sweep: start again from the first page.
    if (saved !== undefined) await writeSweepCursor(deps, undefined).catch(() => undefined);
  } finally {
    sweeping.delete(deps);
  }
  return true;
}

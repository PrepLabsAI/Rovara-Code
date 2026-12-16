// The per-run dollar stop and the usage flush on Stop (lane core-money-stop). A deployed install's worker reports a model run's usage only through its events (core-host/usage-booking.ts),
// so two things must hold there that the laptop (which books every call at its model proxy) does not need:
//
//   1. A run is stopped at its cap while it runs. The worker reports its usage as it goes (`usageCheckpoints`); each booking is followed by the admission's reading of the task's and the
//      day's spend (core-host/hosted-modules.ts `runSpendState`), and a run past a cap is asked to stop (`requestSpendStop`): the operation becomes CANCEL_REQUESTED with its reason, and
//      the worker is sent a cancel. The worker then stops, sends what it spent, and reports CANCELLED; that end blocks the step with a fixed reason the owner reads (`SPEND_STOP_REASON`),
//      and the owner is told the way any step that needs them is (the session's "Needs you" notice). Before each model run is handed to a worker, the same reading is asked
//      (`RUN_START_ACTION`), so a task at its cap starts no new run.
//   2. A Stop (and a close of a task with a run going) never loses spend. The worker is asked to stop and send its usage first (`askWorkerToFlush`), and the flow waits for its end a bounded
//      time (`USAGE_FLUSH_WAIT_MS`). When the worker's end does not come in time, the run's usage is taken as lost: the operation says so (`usageUnflushed`) and NOTHING is booked as spend
//      (LOST-RUN-ACTUAL-SPEND: Rovara counts only what was actually spent). The task's hold stays open; the actual figure comes from the model gateway's own record of the run's calls on the next
//      read of the task's spend (core-host/unreported-run-settle.ts), which books it and then gives the hold back.
//
// Absent `moneyStop` (the laptop, and any install that does not wire it), Stop, close and dispatch are exactly as before.
import { createHash } from "node:crypto";
import { AGENTX_PROTOCOL_VERSION, CANCEL_REASON_MAX_CHARS, INDEX_EXPIRY_ATTRIBUTE, SPEND_READ_FAILED_STOP_REASON, SPEND_UNKNOWN_STOP_REASON, SPEND_WARNING_PERCENTS, change, readStop, spendWarningReached, spendWarningWords, stopSentence, stopWords, when, type Stop, type WorkerInvocation, type TransactItem } from "@agentx/contracts";
import { CallbackCapabilities } from "../../callbacks.js";
import type { TaskFlowDeps } from "./deps.js";
import { workspaceKeys } from "./workspace-location.js";
import { readTask } from "./reads.js";
import type { OperationRecord, WorkspaceRecord } from "./records.js";
import { dispatchQueueName, iso, log } from "./support.js";

/** The writes that keep a spend stop's figures on the operation (the task's own limits only); none otherwise. */
export const figureOps = (code: SpendStopCode, figures: SpendFigures | undefined): Array<ReturnType<typeof change.set>> =>
  figures !== undefined && (code === "task_cap" || code === "project_task_cap") ? [change.set("stopSpentMicros", figures.spentMicros), change.set("stopLimitMicros", figures.limitMicros), ...(figures.nextMicros === undefined ? [] : [change.set("stopNextMicros", figures.nextMicros)])] : [];

/** The admission action asked before each model run is handed to a worker (it holds nothing). */
export const RUN_START_ACTION = "run.start";
/** How long a Stop waits for the worker to send its usage and end, by default (a Stop runs inside one HTTP request, which API Gateway ends at about 29 s). */
export const USAGE_FLUSH_WAIT_MS = 15_000;
const FLUSH_POLL_MS = 250;
/** A cancel capability for no callback at all: the cancel is answered on its own request. */
const CANCEL_CAPABILITY_SECONDS = 120;

/**
 * Why a run was stopped for money: the cap it reached (the install's task cap, the project's own per-task limit when that is the lower, or the company's day), spend that could not be read as dollars, or (B3) the staff emergency stop
 * (`install_paused`: no limit at all, its own kind and words).
 */
export type SpendStopCode = "task_cap" | "project_task_cap" | "company_day_cap" | "install_paused" | "spend_unknown" | "spend_read_failed";
const SPEND_STOP_CODES: ReadonlySet<string> = new Set<SpendStopCode>(["task_cap", "project_task_cap", "company_day_cap", "install_paused", "spend_unknown", "spend_read_failed"]);
export const isSpendStopCode = (value: unknown): value is SpendStopCode => typeof value === "string" && SPEND_STOP_CODES.has(value);

/** The short words of a task's own stop, where a line is only a reason (a reviewer that did not run for want of room). The run's own end says which limit (`spendStopReason`). */
export const SPEND_STOP_REASON = "Stopped: this task reached its spending limit";
/**
 * The fixed words a run stopped because its spend could not be read ends with, and those of a run that did not start because a gateway read FAILED (the pricing service did not answer, after the run was asked for again a few times:
 * `SPEND_READ_RETRIES`). Both are stop reasons of their own now (B3, contracts stop-reason.ts: `spend_unknown`, `spend_read_failed`), worded there; re-exported under their old names.
 */
export { SPEND_READ_FAILED_STOP_REASON, SPEND_UNKNOWN_STOP_REASON };
/** How many times the run-start gate asks again (the run is redelivered, with backoff) after a gateway read failed, before the run ends with `SPEND_READ_FAILED_STOP_REASON`. */
export const SPEND_READ_RETRIES = 3;
/** The refusal code (and stop code) of a run-start check whose gateway read failed. */
export const SPEND_READ_FAILED_CODE = "spend_read_failed";
/** B3: the typed stop reason of each spend stop (contracts stop-reason.ts): the limit it reached, the emergency stop, or the money read that failed closed. Every spend stop has one, so none reaches a surface as a bare failure. */
const SPEND_STOP_LIMITS = { task_cap: "task", project_task_cap: "project_task", company_day_cap: "company_day", install_paused: "install_paused", spend_unknown: "spend_unknown", spend_read_failed: "spend_read_failed" } as const satisfies Record<SpendStopCode, string>;
/** What a task had spent and the limit it was held to when its run was stopped (micro-dollars): the task's own limits only (PRICING-REVIEW-1202 PR2). */
export interface SpendFigures { spentMicros: number; limitMicros: number; /** TODAY-SPEED 1214: the pre-call check stopped the run: what the next call was estimated to cost (micro-dollars). Absent: the limit was reached by real spend. */ nextMicros?: number }
/** The figures a stopped operation kept (`stopSpentMicros`, `stopLimitMicros`), or none: both are needed, and only for the task's own limits. */
export const figuresOf = (operation: { stopReason?: string | undefined; stopSpentMicros?: number | undefined; stopLimitMicros?: number | undefined; stopNextMicros?: number | undefined }): SpendFigures | undefined =>
  operation.stopSpentMicros !== undefined && operation.stopLimitMicros !== undefined && (operation.stopReason === "task_cap" || operation.stopReason === "project_task_cap") ? { spentMicros: operation.stopSpentMicros, limitMicros: operation.stopLimitMicros, ...(operation.stopNextMicros === undefined ? {} : { nextMicros: operation.stopNextMicros }) } : undefined;
/** The typed stop of a spend stop (W-STOP, B3): its kind, with the task's own figures when it has them. */
export const spendStopOf = (code: SpendStopCode, figures?: SpendFigures): Stop | undefined => readStop({ limit: SPEND_STOP_LIMITS[code], ...figures });
export const spendStopReason = (code: SpendStopCode, figures?: SpendFigures): string => { const stop = spendStopOf(code, figures); return stop === undefined ? SPEND_UNKNOWN_STOP_REASON : stopWords(stop); };

export interface MoneyStop {
  /** Accepted-close accounting: stage the immutable amount AND hold closure in the close's receipt transaction. */
  planUnflushed?: (reservationId: string | undefined, mark: { operationId: string; taskId: string }) => Promise<{ plan: UnflushedPlan; items: readonly TransactItem[] }>;
  /** Replay-safe booking from that persisted decision; never recompute room/rates after a crash. */
  applyUnflushed?: (plan: UnflushedPlan, mark: { operationId: string; taskId: string }) => Promise<void>;
  /** How long a Stop waits for the worker's end. Default `USAGE_FLUSH_WAIT_MS`. */
  flushWaitMs?: number;
  /** How often the wait reads the operation. */
  pollMs?: number;
  /** Waits (tests drive the clock). */
  sleep?: (ms: number) => Promise<void>;
  /**
   * SPEND-UNREPORTED-RUN: books the settled figure of an ended run that sent no usage report, when that figure is KNOWN to add nothing to the task's total (`gateway_record`: the gateway's own record of the
   * run's calls is already in the total; `no_call`: it is provable that the run made no model call). Books a marker entry at $0 under the run (once: telling it again counts nothing more) and touches no hold.
   * The third case, nothing knowable, is `endUnflushed`'s (the hold's amount kept as an estimate).
   * NO-KEY-RUN-SETTLE: `no_key`: the broker never issued the run a model key, so the gateway served it no call; the marker is a proven $0 and the task's hold (`reservationId`) is given back, as an actual figure's is.
   */
  settleUnreported?(mark: { operationId: string; taskId: string }, how: UnreportedSettlement, reservationId?: string): Promise<void>;
  /**
   * SPEND-UNREPORTED-RUN, case (iii): nothing about the run's spend is knowable, so the task's hold ROOM, and only that, is booked as a PENDING ESTIMATE (ESTIMATE-PENDING, owner decision 4: never spend, never against the
   * task's limit, never on the company's day; core/cost/ledger.ts `recordPendingEstimate`) under the run's settlement id, and the hold is given back. A task with no hold of its own books a pending $0. Once per run.
   */
  keepHoldAsEstimate?(reservationId: string | undefined, mark: { operationId: string; taskId: string }): Promise<void>;
  /**
   * ESTIMATE-PENDING: takes a run's pending estimate out once its real figures are known: `reported` (the worker's report arrived; it is in the total already), `gateway_actual` (the gateway's own record: what the worker's
   * bookings do not hold is booked as spend, once), `no_key` (the run's key record proves it never had a model key, and the gateway has no record of it).
   */
  resolveEstimate?(mark: { operationId: string; taskId: string }, resolution: { kind: "reported" | "no_key" } | { kind: "gateway_actual"; actualMicros: number; final: boolean }): Promise<void>;
  /**
   * LOST-RUN-ACTUAL-SPEND: books the ACTUAL spend of an ended run from the model gateway's own record of its calls (`actualMicros`: the sum of the gateway's per-call amounts; `final`: every call is settled, none
   * is the gateway's own estimate). Only what the worker's own bookings for the run (its end report and checkpoints) do not already hold is added, so a call is never counted twice; a worker figure above the
   * gateway's stays (over-counting is the safe side). Booked once per run (`usage:<run>:settled`), drawn from the task's hold, and the hold is then given back. Not final: the booking is marked an estimate.
   */
  settleFromGateway?(reservationId: string | undefined, mark: { operationId: string; taskId: string }, charge: { actualMicros: number; final: boolean }): Promise<void>;
}

/** How an ended run with no usage report was settled at $0 (the third case, an estimate, is `endUnflushed`). `no_key`: no model key was ever issued for the run (NO-KEY-RUN-SETTLE). */
export type UnreportedSettlement = "gateway_record" | "no_call" | "no_key";

export interface UnflushedPlan { schemaVersion: 1; at: string; restMicros: number; covered: boolean }

const ENDED: ReadonlySet<string> = new Set(["SUCCEEDED", "FAILED", "CANCELLED", "INTERRUPTED"]);
const elapsedSince = (deps: Pick<TaskFlowDeps, "now">, started: number): number => (deps.now?.() ?? new Date()).getTime() - started;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** The id of one cancel of `operation`, asked at `at` (a uuid): each Stop, close or spend stop is its own cancel at the worker. */
function cancelIdOf(operation: Pick<OperationRecord, "id">, at: string): string {
  const hex = createHash("sha256").update(`cancel\n${operation.id}\n${at}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** The worker's cancel invocation of `operation`: no callback right (it is answered on its own request). Built by the dispatcher, which holds the worker's address. */
export function cancelInvocation(deps: Pick<TaskFlowDeps, "callbackSigningKey">, workspace: Pick<WorkspaceRecord, "id" | "projectRevision">, operation: Pick<OperationRecord, "id" | "fence">, cancelId: string, reason?: string): WorkerInvocation {
  return {
    protocolVersion: AGENTX_PROTOCOL_VERSION, kind: "cancel", operationId: cancelId, workspaceId: workspace.id, fence: operation.fence, projectRevision: workspace.projectRevision,
    callbackCapability: new CallbackCapabilities(Buffer.from(deps.callbackSigningKey)).issue({ workspaceId: workspace.id, operationId: cancelId, fence: operation.fence, actions: [], expiresInSeconds: CANCEL_CAPABILITY_SECONDS }),
    // The reason (the words of the limit that stopped the run) is given only when the caller has checked that the worker lists CANCEL_REASON_FEATURE.
    payload: { targetOperationId: operation.id, ...(reason === undefined ? {} : { reason: reason.slice(0, CANCEL_REASON_MAX_CHARS) }) },
  };
}

/** The words a cancel tells the worker for a run being stopped for money (its limit's words); none for any other cancel (a person's Stop, a close). */
export const cancelReasonOf = (operation: Pick<OperationRecord, "stopReason" | "stopSpentMicros" | "stopLimitMicros" | "stopNextMicros">): string | undefined => (isSpendStopCode(operation.stopReason) ? spendStopReason(operation.stopReason, figuresOf(operation)) : undefined);

const EVENT_KEEP_SECONDS = 14 * 86_400;
/** How many of the run's latest lines are looked at to tell whether the worker already said the stop's words. */
const RECENT_LINES = 8;
const STOP_LINE_ATTEMPTS = 3;

/**
 * A run stopped for money says so on the task's own activity, in the limit's words (the ones the blocked step carries), so every client that shows the run's lines names the limit, not only the page that reads the step.
 * The worker's own last line carries the same words when its image lists CANCEL_REASON_FEATURE (`stopSentence` of them), so a line that is already there is not written twice. Written exactly once: the line, the run's event counter and a
 * once-marker go in one transaction, so a worker's result racing the sweep's end cannot write it twice. Best effort: the stop is recorded already, so a failure here is only logged.
 */
export async function recordSpendStopLine(deps: Pick<TaskFlowDeps, "store" | "companyId" | "now" | "log">, operation: OperationRecord, words: string): Promise<void> {
  try {
    const location = await workspaceKeys({ store: deps.store, companyId: operation.companyId }, operation.workspaceId);
    const marker = location.row(`EVENTONCE#${operation.id}#stop-line`);
    const said = (item: Record<string, unknown>): boolean => { const message = (item["payload"] as { message?: unknown } | null | undefined)?.message; return typeof message === "string" && (message.includes(words) || message.includes(stopSentence(words))); };
    for (let attempt = 0; attempt < STOP_LINE_ATTEMPTS; attempt += 1) {
      if (await deps.store.get(marker) !== undefined) return;
      const recent = await deps.store.query({ pk: location.workspaceKey.pk, sk: { op: "beginsWith", prefix: `EVENT#${operation.id}#` }, descending: true, limit: RECENT_LINES });
      if (recent.items.some(said)) return;
      const current = (await deps.store.get(location.operationKey(operation.id)))?.["eventSequence"];
      if (typeof current !== "number") return;
      const at = iso(deps);
      const expiry = { [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(Date.parse(at) / 1000) + EVENT_KEEP_SECONDS };
      const written = await deps.store.transact([
        { kind: "update", key: location.operationKey(operation.id), ops: [change.set("eventSequence", current + 1)], condition: when.eq("eventSequence", current) },
        { kind: "put", item: { ...location.operationEventKey(operation.id, current + 1), entityType: "OPERATION_EVENT", operationId: operation.id, sequence: current + 1, ...expiry, type: "progress", timestamp: at, payload: { message: words } }, condition: when.absent() },
        { kind: "put", item: { ...marker, entityType: "OPERATION_EVENT", operationId: operation.id, ...expiry }, condition: when.absent() },
      ]);
      if (written.applied) return;
    }
  } catch (error) {
    log(deps, { event: "task_flow.spend_stop_line_not_recorded", error: error instanceof Error ? error.name : "unknown" });
  }
}

/** The cancel a dispatch message carries (`cancel`: the cancel's own id), or undefined for an ordinary dispatch message. */
export function queuedCancelOf(body: unknown): string | undefined {
  const cancel = (body as { cancel?: unknown } | null | undefined)?.cancel;
  return typeof cancel === "string" && UUID.test(cancel) ? cancel : undefined;
}

/**
 * Queues the worker's cancel of `operation` (the broker never reaches a worker itself: the dispatcher, which does, delivers it). The message is staged in the outbox and relayed at once;
 * a relay that fails here is left to the outbox's own relay (the State stream with lane L9, else the 1-minute backstop). True when the message was staged.
 */
async function queueCancel(deps: TaskFlowDeps, operation: OperationRecord): Promise<boolean> {
  const cancelId = cancelIdOf(operation, iso(deps));
  try {
    const staged = await deps.store.transact([deps.outbox.stage({
      id: cancelId, companyId: deps.companyId, queue: dispatchQueueName(deps), attributes: { kind: "cancel" },
      body: { v: 1, companyId: deps.companyId, workspaceId: operation.workspaceId, operationId: operation.id, cancel: cancelId },
    })]);
    if (!staged.applied) return false;
  } catch (error) {
    log(deps, { event: "task_flow.cancel_not_queued", error: error instanceof Error ? error.name : "unknown" });
    return false;
  }
  await deps.outbox.relay({ companyId: deps.companyId, ids: [cancelId] }).catch((error: unknown) => log(deps, { event: "task_flow.relay_failed", error: error instanceof Error ? error.name : "unknown" }));
  return true;
}

/** Whether an operation is a model run whose usage only its worker can report (a task run handed to a machine). */
export const reportsUsage = (operation: Pick<OperationRecord, "kind" | "machineId">): boolean => operation.kind === "task" && operation.machineId !== undefined;

/**
 * Asks the worker running `operation` (already CANCEL_REQUESTED) to stop and send its usage, and waits for the operation's end (the worker's result) a bounded time.
 * `flushed`: it ended (its usage came before its result). `not_flushed`: the worker could not be told, or did not end in time. `nothing_to_flush`: no model run of a worker.
 */
export async function askWorkerToFlush(deps: TaskFlowDeps, workspace: Pick<WorkspaceRecord, "id" | "projectRevision">, operation: OperationRecord): Promise<"flushed" | "not_flushed" | "nothing_to_flush"> {
  const stop = deps.moneyStop;
  if (stop === undefined || !reportsUsage(operation) || ENDED.has(operation.status)) return "nothing_to_flush";
  void workspace;
  const waitMs = stop.flushWaitMs ?? USAGE_FLUSH_WAIT_MS;
  const sleep = stop.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  const started = (deps.now?.() ?? new Date()).getTime();
  const queued = await queueCancel(deps, operation);
  const location = await workspaceKeys({ store: deps.store, companyId: operation.companyId }, operation.workspaceId);
  for (let current = await deps.store.get(location.operationKey(operation.id)); ; current = await deps.store.get(location.operationKey(operation.id))) {
    const status = current?.["status"];
    if (typeof status === "string" && ENDED.has(status)) return "flushed";
    const left = waitMs - elapsedSince(deps, started);
    // Not ended in time: taken as not flushed, even for a run that never reported an event (its worker may have spent while its sends failed; over-counting is the safe side).
    if (!queued || left <= 0) return "not_flushed";
    await sleep(Math.min(stop.pollMs ?? FLUSH_POLL_MS, left));
  }
}

/**
 * Before a task is closed with a model run going (a deployed install): the run is asked to stop and send its usage, as a Stop does, and waited for a bounded time. A run whose end did not
 * come is marked `usageUnflushed` (its hold is kept as spent when the task closes, `releaseOrKeep`); the close then ends it INTERRUPTED as before.
 */
export async function flushBeforeClose(deps: TaskFlowDeps, workspace: WorkspaceRecord | undefined): Promise<void> {
  if (deps.moneyStop === undefined || workspace === undefined || workspace.activeOperationId == null) return;
  const operation = await deps.store.get((await workspaceKeys({ store: deps.store, companyId: workspace.companyId }, workspace.id)).operationKey(workspace.activeOperationId)) as unknown as OperationRecord | undefined;
  if (operation === undefined || operation.companyId !== deps.companyId || !reportsUsage(operation) || ENDED.has(operation.status)) return;
  await deps.store.update({
    key: (await workspaceKeys({ store: deps.store, companyId: operation.companyId }, workspace.id)).operationKey(operation.id), ops: [change.set("status", "CANCEL_REQUESTED"), change.set("updatedAt", iso(deps))],
    condition: when.and(when.eq("fence", operation.fence), when.not(when.or(when.eq("status", "SUCCEEDED"), when.eq("status", "FAILED"), when.eq("status", "CANCELLED"), when.eq("status", "INTERRUPTED")))),
  });
  if (await askWorkerToFlush(deps, workspace, operation) === "not_flushed") await endUnflushed(deps, operation);
}

/** The task a workspace's operation belongs to. */
async function taskOfOperation(deps: Pick<TaskFlowDeps, "store">, operation: Pick<OperationRecord, "workspaceId" | "companyId">) {
  const taskId = (await deps.store.get((await workspaceKeys({ store: deps.store, companyId: operation.companyId }, operation.workspaceId)).taskPointerKey()))?.["taskId"];
  return typeof taskId === "string" && taskId !== "" ? await readTask(deps, taskId) : undefined;
}

/**
 * A model run ended without its usage (a Stop or a close the worker did not answer in time, a lost worker): the operation is marked `usageUnflushed`, once. Nothing is booked and the hold stays
 * open (LOST-RUN-ACTUAL-SPEND): the run is owed a figure, which the next read of the task's spend settles from the gateway's record (a task closed before that keeps the hold as spent, `releaseOrKeep`).
 * Best effort: a failure leaves the run unmarked, and the spend read still finds it owing (no usage entry).
 */
export async function endUnflushed(deps: Pick<TaskFlowDeps, "store" | "companyId" | "moneyStop" | "log">, operation: OperationRecord): Promise<void> {
  if (deps.moneyStop === undefined || !reportsUsage(operation)) return;
  try {
    // Once per run: a run already taken as unflushed has kept its hold or its estimate.
    const marked = await deps.store.update({ key: (await workspaceKeys({ store: deps.store, companyId: operation.companyId }, operation.workspaceId)).operationKey(operation.id), ops: [change.set("usageUnflushed", true)], condition: when.and(when.present(), when.notExists("usageUnflushed")) });
    if (!marked.applied) return;
    const task = await taskOfOperation(deps, operation);
    if (task === undefined || task.companyId !== deps.companyId) return;
    log(deps, { event: "task_flow.usage_not_flushed", taskId: task.taskId });
  } catch (error) {
    log(deps, { event: "task_flow.usage_not_flushed_unkept", error: error instanceof Error ? error.name : "unknown" });
  }
}

/**
 * Stops a run at its cap (called after its usage was booked): the operation becomes CANCEL_REQUESTED with the reason, and its worker is sent a cancel. Nothing waits here (the caller is
 * the worker's own events callback). True when this asked for the stop; false when the run had already ended or was already being stopped.
 */
export async function requestSpendStop(deps: TaskFlowDeps, operation: OperationRecord, code: SpendStopCode, figures?: SpendFigures): Promise<boolean> {
  if (deps.moneyStop === undefined || !isSpendStopCode(code)) return false;
  const now = iso(deps);
  const asked = await deps.store.update({
    key: (await workspaceKeys({ store: deps.store, companyId: operation.companyId }, operation.workspaceId)).operationKey(operation.id),
    ops: [change.set("status", "CANCEL_REQUESTED"), change.set("stopReason", code), ...figureOps(code, figures), change.set("stopRequestedAt", now), change.set("updatedAt", now)],
    condition: when.and(when.eq("fence", operation.fence), when.or(when.eq("status", "ACCEPTED"), when.eq("status", "DISPATCHING"), when.eq("status", "RUNNING"))),
  });
  if (!asked.applied) return false;
  log(deps, { event: "task_flow.spend_stop_requested", code });
  await queueCancel(deps, operation);
  return true;
}

/**
 * The spend warnings (owner decision D7, 2026-12-10): a task says so on its own activity when its spend reaches 75% and again at 90% of its limit, once each, before the hard stop at the limit. Said as a progress line
 * (the same event the stop's own line is), so every client that shows the run's lines shows it. Called with the figures the run's usage booking read (`RunSpendReading.taskFigures`: the task's spend and the limit it is held to,
 * the project's own when lower). Once per task and share: the line, the run's event counter and a once-marker per share go in one transaction (a booking racing another cannot say it twice), and a spend that jumps past both
 * shares says the higher one only (the lower is marked said, a stale 75% line after a 90% is noise). The once-marker is per TASK and per LIMIT (a workspace may carry more than one task, and Keep going raises the limit): a raised limit is a new
 * ladder, so 75% and 90% of the NEW limit are said again once the spend reaches them. A task already at its limit is the stop's, never a warning (`spendWarningReached`). Best effort: the spend is booked and the
 * stop still holds, so a failure here is only logged.
 */
export async function recordSpendWarning(deps: Pick<TaskFlowDeps, "store" | "companyId" | "now" | "log">, operation: OperationRecord, taskId: string, figures: SpendFigures): Promise<void> {
  const percent = spendWarningReached(figures.spentMicros, figures.limitMicros);
  if (percent === undefined) return;
  try {
    const location = await workspaceKeys({ store: deps.store, companyId: operation.companyId }, operation.workspaceId);
    const marker = (share: number) => location.row(`EVENTONCE#spend-warning#${taskId}#${String(figures.limitMicros)}#${String(share)}`);
    for (let attempt = 0; attempt < STOP_LINE_ATTEMPTS; attempt += 1) {
      if (await deps.store.get(marker(percent)) !== undefined) return;
      const current = (await deps.store.get(location.operationKey(operation.id)))?.["eventSequence"];
      if (typeof current !== "number") return;
      const at = iso(deps);
      const expiry = { [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(Date.parse(at) / 1000) + EVENT_KEEP_SECONDS };
      const lower = SPEND_WARNING_PERCENTS.filter((share) => share < percent);
      const written = await deps.store.transact([
        { kind: "update", key: location.operationKey(operation.id), ops: [change.set("eventSequence", current + 1)], condition: when.eq("eventSequence", current) },
        { kind: "put", item: { ...location.operationEventKey(operation.id, current + 1), entityType: "OPERATION_EVENT", operationId: operation.id, sequence: current + 1, ...expiry, type: "progress", timestamp: at, payload: { message: spendWarningWords(percent, figures.spentMicros, figures.limitMicros) } } },
        { kind: "put", item: { ...marker(percent), entityType: "OPERATION_EVENT", operationId: operation.id, ...expiry }, condition: when.absent() },
        ...lower.map((share) => ({ kind: "put" as const, item: { ...marker(share), entityType: "OPERATION_EVENT", operationId: operation.id, ...expiry } })),
      ]);
      if (written.applied) { log(deps, { event: "task_flow.spend_warning_recorded", percent }); return; }
    }
  } catch (error) {
    log(deps, { event: "task_flow.spend_warning_not_recorded", error: error instanceof Error ? error.name : "unknown" });
  }
}

/**
 * The backstop of a spend stop whose worker never ended the run (the run-lost sweep): past the flush wait, the machine is stopped, the run is taken as unflushed, and its end is
 * recorded CANCELLED with the reason. True when it is time to; the caller records the end.
 */
export function spendStopOverdue(deps: TaskFlowDeps, operation: OperationRecord): boolean {
  if (deps.moneyStop === undefined || operation.status !== "CANCEL_REQUESTED" || !isSpendStopCode(operation.stopReason) || typeof operation.stopRequestedAt !== "string") return false;
  const asked = Date.parse(operation.stopRequestedAt);
  return Number.isFinite(asked) && elapsedSince(deps, asked) >= (deps.moneyStop.flushWaitMs ?? USAGE_FLUSH_WAIT_MS);
}

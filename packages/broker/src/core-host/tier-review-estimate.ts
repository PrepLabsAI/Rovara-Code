// E2E-C-R7 INV3 (Fix A), TE2 (exact attribution): a tier review call whose cost the broker cannot know (the broker's own deadline cut it before anything came back, or the gateway answered with no figure) is HELD, never
// booked as spend, and is then settled at the gateway's own figure for THAT call, read from the call's own run.
//
//   OWN RUN  Every tier review call is its own billing run: its key's `op` is the call's own id (`callId`, a fresh UUID; hosted-tier-review.ts), never the task's run. The key is used for this one request and expires
//            (`keyExpiresAt`), so the gateway's record of that run (`gateway-run-charges-http.ts`, the reader every lost run is settled by) is exactly this call's receipt(s): no other call of the task, no other review and no
//            worker call can be in it. There is no time window and no guess about which receipt is whose (TE2 F1: two reviews at once on one shared run were each counted twice). The task's run no longer holds review
//            calls either, so the run-level gateway settle cannot count them a second time (TE2 F3).
//   HOLD     The call's worst case is a PENDING ESTIMATE on the task's ledger (`recordPendingEstimate`, entry `tier-review:estimate:<call>`, provider `rovara-unflushed-estimate`): never spend, never on the page or the
//            company's day, but held against the task's limit by admission and the reviewers' room (`admittedTaskSpend`, ADMISSION-SAFETY), so the cap stays protected until the real figure is known. During the call
//            itself the gateway holds the grant's ceiling inside the task's limit and the company's cap, as before.
//   SETTLE   Once the key can no longer be used (`keyExpiresAt` plus the clock skew: nothing can be added to the run after that) and the gateway says the run is complete (no call of it still open): the sum of the run's
//            receipts, never above the worst case, is booked as spend (`tier-review:settled:<call>`, provider `rovara-tier-review-settle`, model `gateway-actual`), then the estimate is taken out. A $0 figure books nothing and
//            takes the estimate out. More than one receipt, or one the gateway still estimates (a review session's hold is shown so), is logged as not final (`final: false`).
//   WAIT     No reader, a read that fails, a route that is not served (a plain 404 or a 501: it cannot tell "never called" from "route not served", so it is never read as $0), a run that is not complete, an open
//            receipt (`awaiting_usage`), a run indexed after the call, a record with no receipts, or a key still usable (the gateway is not even asked): nothing is booked and the estimate stays held (never spend). A
//            call that cannot be attributed stays held; it is never guessed.
//   GIVE UP  TE3, two bounded ends for a call that would otherwise wait forever, each with one `tier_review.estimate_released` audit line:
//            (A) the gateway never held the call (the broker held it on a status or a cut that could have come after the send, but nothing reached the meter): once `HELD_GIVE_UP_MS` (2 h) have passed since the key
//                expired AND the gateway's signed "run unknown" answer says the route is served and every hold of a call begun after `allHeldSince` is in its run index (written in the hold's own transaction), a call sent
//                after that time with no record was never held. The estimate is taken out at $0 (`no_gateway_record`), nothing booked. 2 h is above the gateway's hold sweep (75 minutes) plus a review session (10.5
//                minutes), so any real hold of the call is closed and readable by then. A plain 404 (an older gateway, a load balancer) proves nothing: the call keeps waiting.
//            (B) the gateway held the call and cannot read its run (its own "run_unreadable" 503: an old review session's hold with no run receipt): once `HELD_UNREADABLE_BOOK_MS` (7 days) have passed since the key
//                expired, the worst case is booked as an ESTIMATED settlement (`tier-review:settled:<call>`, status estimated, model `gateway-estimate`) and the estimate taken out (`run_unreadable`): the gateway's own
//                rule for a session it cannot read is that it cost its whole ceiling, and $0 would under-bill a call that was charged.
//   PACE     TE3 (the sweep can never be starved): the sweep keeps a cursor between passes (`SWEEP_CURSOR_SK`, the last row it looked at) and goes round the partition from there; a row whose key is still usable is
//            passed without a read; a row the gateway answered "wait" is not asked again before its `nextTryAt` (1 minute, doubling, at most 30 minutes); every gateway read is held to the time the pass has left. So
//            many rows that wait forever cannot keep a closed task's held call from being reached. The spend read's hook keeps the same pace and is held to `HELD_TASK_SETTLE_MAX_MS`.
//   WHEN     The next tier review meter call of the task (hosted-tier-review.ts), every read of the task's spend (the lost-run settler's hook, core-engine-root.ts) and the tier-checks pass every minute
//            (`sweepHeldReviewCalls`, core-job-services.ts), so the last held call of a task that closed, merged or ended is settled too (TE2 F2) and its admission hold given back.
//   ONCE     Every step is keyed on the call: the estimate and the settlement each book once (the company's once-guard on the entry id) and the estimate is taken out once (a conditional update). A repeat, a retry or a
//            second process settling the same call books nothing more.
//   ROWS     One row per held call in the company's partition `TIER_REVIEW_HELD#<company>`, sort key `TASK#<task>#CALL#<call>` (a task's calls are one prefix; the sweep reads the company's whole partition), and the
//            sweep's cursor row `SWEEP#CURSOR` (ids only). Only this company's runtime reads or writes it; a row that names another company, or does not read, is never settled.
import type { DocumentStore, MeterEntry, OrgId, QueryRequest } from "@agentx/contracts";
import { recordPendingEstimate, resolvePendingEstimate } from "../core/cost/ledger.js";
import { isRunUnknown, isRunUnreadable, type GatewayRunReader, type RunCharges, type RunUnknown } from "./gateway-run-charges-http.js";
import { GATEWAY_ACTUAL_MODEL_ID, UNFLUSHED_ESTIMATE_PROVIDER, createHostedLedger } from "./hosted-modules.js";

/** The provider a tier review call settled at the gateway's figure is booked under. */
export const TIER_REVIEW_SETTLE_PROVIDER = "rovara-tier-review-settle";
/** How far the broker's clock and the gateway's may differ: the key is taken as still usable this long after its expiry. */
export const RECEIPT_CLOCK_SKEW_MS = 1_000;
/** The most held calls one sweep reads (a page each), and the time it may take, so a pass is bounded. */
export const HELD_SWEEP_PAGE = 50;
export const HELD_SWEEP_MAX_MS = 5_000;
/** TE3 (A): how long after a call's key expired the gateway's signed "run unknown" releases its estimate at $0: above the gateway's hold sweep (75 min) plus a review session (10.5 min). */
export const HELD_GIVE_UP_MS = 2 * 60 * 60_000;
/** TE3 (B): how long after a call's key expired a run the gateway cannot read is booked at the worst case, as an estimate (the gateway's own rule for a session it cannot read). */
export const HELD_UNREADABLE_BOOK_MS = 7 * 24 * 60 * 60_000;
/** TE3: a call the gateway answered "wait" is not asked again for this long, doubling each time, never more than the cap. */
export const HELD_BACKOFF_BASE_MS = 60_000;
export const HELD_BACKOFF_MAX_MS = 30 * 60_000;
/** TE3 (L2): the most one spend read's settle of a task's held calls may take, gateway reads included. */
export const HELD_TASK_SETTLE_MAX_MS = 1_500;
/** TE3: the sweep's cursor row in the company's partition (outside the `TASK#` prefix every call row has). */
export const SWEEP_CURSOR_SK = "SWEEP#CURSOR";
/** The model a worst case booked for an unreadable run is labelled with (TE3 B): an estimate, never the gateway's actual. */
export const GATEWAY_ESTIMATE_MODEL_ID = "gateway-estimate";

export const tierReviewEstimateEntryId = (callId: string): string => `tier-review:estimate:${callId}`;
export const tierReviewSettledEntryId = (callId: string): string => `tier-review:settled:${callId}`;
/** The company's partition of held calls, and one call's sort key in it (a task's calls are the prefix `TASK#<task>#CALL#`). */
export const heldReviewCallsPk = (companyId: string): string => `TIER_REVIEW_HELD#${companyId}`;
export const heldReviewCallSk = (taskId: string, callId: string): string => `TASK#${taskId}#CALL#${callId}`;

/** One tier review call whose cost is not known yet: what it may have cost at most, where the gateway records it (its own run, `callId`), and when it was sent and ended and its key expires. */
export interface HeldReviewCall {
  /** The call's id, which is also its own billing run: the `op` its key was bound to. */
  callId: string;
  companyId: OrgId;
  taskId: string;
  modelId: string;
  worstMicros: number;
  sentAt: string;
  endedAt: string;
  /** When the call's key stops being accepted: after it (and the skew) nothing can be added to the call's run. */
  keyExpiresAt: string;
  /** TE3: how many gateway reads of the call answered "wait", and when it may be asked again (absent: at once). */
  tries?: number | undefined;
  nextTryAt?: string | undefined;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const ID = /^[A-Za-z0-9_-]{1,200}$/u;
const time = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));

/** A stored row as a held call of this company, or undefined when it does not read (it is then never settled). */
export function readHeldReviewCall(row: Record<string, unknown>, companyId: string): HeldReviewCall | undefined {
  const { callId, taskId, modelId, worstMicros, sentAt, endedAt, keyExpiresAt, tries, nextTryAt } = row;
  if (row["companyId"] !== companyId || typeof callId !== "string" || !UUID.test(callId) || typeof taskId !== "string" || !ID.test(taskId) || typeof modelId !== "string" || modelId === "") return undefined;
  if (typeof worstMicros !== "number" || !Number.isSafeInteger(worstMicros) || worstMicros <= 0 || !time(sentAt) || !time(endedAt) || !time(keyExpiresAt)) return undefined;
  // The pace fields are advice only: one that does not read is ignored (the call is asked at once), never a reason to leave the call unsettled.
  const pace = typeof tries === "number" && Number.isSafeInteger(tries) && tries > 0 && time(nextTryAt) ? { tries, nextTryAt } : {};
  return { callId, companyId, taskId, modelId, worstMicros, sentAt, endedAt, keyExpiresAt, ...pace };
}

/** When a call the gateway has answered "wait" `tries` times may be asked again: the base, doubled each time, at most the cap. Pure. */
export function nextTryAfter(nowMs: number, tries: number): string {
  return new Date(nowMs + Math.min(HELD_BACKOFF_MAX_MS, HELD_BACKOFF_BASE_MS * 2 ** Math.min(Math.max(tries - 1, 0), 20))).toISOString();
}

/** Keeps the call's row (so a restart does not forget it). Throws what the store throws. */
export async function keepHeldReviewCall(store: DocumentStore, call: HeldReviewCall): Promise<void> {
  const { callId, companyId, taskId, modelId, worstMicros, sentAt, endedAt, keyExpiresAt } = call;
  await store.put({ item: { pk: heldReviewCallsPk(companyId), sk: heldReviewCallSk(taskId, callId), entityType: "TIER_REVIEW_HELD", callId, companyId, taskId, modelId, worstMicros, sentAt, endedAt, keyExpiresAt } });
}

/** Notes on the call's row that the gateway answered "wait" once more, and when to ask again. Only a row that is still there (never brings back a settled call's row). Never throws. */
async function paceHeldReviewCall(store: DocumentStore, call: HeldReviewCall, nowMs: number): Promise<void> {
  const tries = (call.tries ?? 0) + 1;
  await store.update({ key: { pk: heldReviewCallsPk(call.companyId), sk: heldReviewCallSk(call.taskId, call.callId) }, condition: { op: "exists", path: ["callId"] },
    ops: [{ op: "set", path: ["tries"], value: tries }, { op: "set", path: ["nextTryAt"], value: nextTryAfter(nowMs, tries) }] }).catch(() => undefined);
}

/** The company's held calls: one task's, or (no task) the first `limit` of the whole partition. Rows that do not read are left out. */
export async function readHeldReviewCalls(store: DocumentStore, companyId: string, taskId?: string, limit = HELD_SWEEP_PAGE): Promise<HeldReviewCall[]> {
  const read = await store.query({ pk: heldReviewCallsPk(companyId), sk: { op: "beginsWith", prefix: taskId === undefined ? "TASK#" : `TASK#${taskId}#CALL#` }, limit });
  return read.items.flatMap((row) => { const call = readHeldReviewCall(row, companyId); return call === undefined || (taskId !== undefined && call.taskId !== taskId) ? [] : [call]; });
}

/** Holds the call's worst case as a pending estimate (once). Throws what the ledger throws. */
export async function holdReviewCall(store: DocumentStore, call: HeldReviewCall): Promise<void> {
  await recordPendingEstimate(store, { companyId: call.companyId, taskId: call.taskId, entryId: tierReviewEstimateEntryId(call.callId), at: call.endedAt, provider: UNFLUSHED_ESTIMATE_PROVIDER, modelId: call.modelId, micros: call.worstMicros });
}

/** What the gateway's record of the call's own run says it came to: its figure and whether it is final, or undefined when it cannot be told yet. Pure. */
export function callFigure(call: Pick<HeldReviewCall, "sentAt" | "keyExpiresAt" | "worstMicros">, charges: RunCharges, nowMs: number): { micros: number; final: boolean } | undefined {
  const sent = Date.parse(call.sentAt), expires = Date.parse(call.keyExpiresAt);
  const receipts = charges.receipts;
  if (!Number.isFinite(sent) || !Number.isFinite(expires) || receipts === undefined || receipts.length === 0) return undefined;
  // The key may still be used (a call could still be added to the run), the gateway still holds a call of the run open, or it began indexing after the call was sent: unknown.
  if (nowMs < expires + RECEIPT_CLOCK_SKEW_MS || !charges.complete || sent - RECEIPT_CLOCK_SKEW_MS < charges.indexedSinceMs) return undefined;
  if (receipts.some((receipt) => receipt.status === "awaiting_usage")) return undefined;
  const sum = receipts.reduce((total, receipt) => total + receipt.micros, 0);
  return { micros: Math.min(call.worstMicros, sum), final: receipts.length === 1 && receipts[0]!.status === "final" };
}

export interface ReviewSettleDeps {
  store: DocumentStore;
  /** The gateway's record of a run (the wide reader: it also says "run unknown" and "run unreadable"; a narrow reader is taken too and never gives up a call). */
  runCharges: GatewayRunReader | undefined;
  now: () => Date;
}

/** `promise`, or undefined once `ms` have passed (the read goes on unwatched; whatever it answers later is dropped). Never rejects. */
async function within<T>(promise: Promise<T>, ms: number | undefined): Promise<T | undefined> {
  const guarded = promise.catch(() => undefined);
  if (ms === undefined) return await guarded;
  if (!(ms > 0)) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([guarded, new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms); })]); } finally { clearTimeout(timer); }
}

/** The ledger a settlement is booked through: the figure it carries, drawn from the task's hold like any booked dollar. */
function settleLedger(deps: ReviewSettleDeps) {
  return createHostedLedger({
    store: deps.store, now: deps.now,
    metering: { async price() { return null; }, async record(entry: MeterEntry) { return { cost: entry.usage.provider === TIER_REVIEW_SETTLE_PROVIDER ? entry.reportedCost ?? null : null, source: "unknown" as const }; } },
  });
}

export type ReviewSettleOutcome =
  | { outcome: "settled"; micros: number; final: boolean }
  /** TE3 (A): the gateway proved it never held the call: the estimate is taken out at $0. `resolved`: this settle took it out (a second process finds it gone and writes no second audit line). */
  | { outcome: "released"; reason: "no_gateway_record"; resolved: boolean }
  /** TE3 (B): the gateway cannot read the call's run, past the wait: the worst case is booked as an estimate (once, on the settlement's id). */
  | { outcome: "estimated"; micros: number; reason: "run_unreadable"; resolved: boolean }
  /** Not yet; `asked`: the gateway was read (its answer paces the next try), else it was not asked (the key is still usable, or there is no reader). */
  | { outcome: "wait"; asked: boolean };

/** Whether the gateway's "run unknown" proves the call was never held: past the give-up time, and sent after every hold is in the run index. Pure. */
export function provablyNeverHeld(call: Pick<HeldReviewCall, "sentAt" | "keyExpiresAt">, answer: RunUnknown, nowMs: number): boolean {
  const sent = Date.parse(call.sentAt), expires = Date.parse(call.keyExpiresAt);
  return Number.isFinite(sent) && Number.isFinite(expires) && nowMs >= expires + HELD_GIVE_UP_MS && sent - RECEIPT_CLOCK_SKEW_MS > answer.allHeldSinceMs;
}

/** TE3 (A): the estimate taken out at $0, nothing booked. Throws what the ledger throws. */
async function releaseNeverHeld(deps: ReviewSettleDeps, call: HeldReviewCall): Promise<ReviewSettleOutcome> {
  const resolved = await resolvePendingEstimate(deps.store, { companyId: call.companyId, taskId: call.taskId, entryId: tierReviewEstimateEntryId(call.callId), resolution: "no_gateway_record", at: deps.now().toISOString() });
  return { outcome: "released", reason: "no_gateway_record", resolved };
}

/** TE3 (B): the worst case booked as an estimated settlement (once, on the settlement's own id), then the estimate taken out. Throws what the ledger throws. */
async function bookUnreadable(deps: ReviewSettleDeps, call: HeldReviewCall): Promise<ReviewSettleOutcome> {
  const at = deps.now().toISOString();
  await settleLedger(deps).recordUsage({
    companyId: call.companyId, taskId: call.taskId, entryId: tierReviewSettledEntryId(call.callId), at,
    usage: { provider: TIER_REVIEW_SETTLE_PROVIDER, modelId: GATEWAY_ESTIMATE_MODEL_ID, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
    reportedCost: { micros: call.worstMicros, currency: "USD" },
  }, { status: "estimated" });
  const resolved = await resolvePendingEstimate(deps.store, { companyId: call.companyId, taskId: call.taskId, entryId: tierReviewEstimateEntryId(call.callId), resolution: "run_unreadable", at });
  return { outcome: "estimated", micros: call.worstMicros, reason: "run_unreadable", resolved };
}

/**
 * Settles one held call at the gateway's figure for its own run when it can be had ("settled"), gives it up where the gateway proves it was never held or cannot read it past the wait (TE3: "released", "estimated"), else
 * leaves it held ("wait"). A key still usable is not read at all. `readMs` holds the gateway read to a time (past it: "wait"). Throws what the ledger throws (the call stays held and is tried again).
 */
export async function settleReviewCall(deps: ReviewSettleDeps, call: HeldReviewCall, readMs?: number): Promise<ReviewSettleOutcome> {
  const nowMs = deps.now().getTime(), expires = Date.parse(call.keyExpiresAt);
  // A key that can still be used (or a time that does not read): nothing about the call's run can be known yet, so the gateway is not asked.
  if (deps.runCharges === undefined || !(nowMs >= expires + RECEIPT_CLOCK_SKEW_MS)) return { outcome: "wait", asked: false };
  const charges = await within(deps.runCharges(call.companyId, call.taskId, call.callId), readMs);
  if (isRunUnknown(charges)) return provablyNeverHeld(call, charges, deps.now().getTime()) ? await releaseNeverHeld(deps, call) : { outcome: "wait", asked: true };
  if (isRunUnreadable(charges)) return deps.now().getTime() >= expires + HELD_UNREADABLE_BOOK_MS ? await bookUnreadable(deps, call) : { outcome: "wait", asked: true };
  if (charges === undefined || charges === "not_served") return { outcome: "wait", asked: true };
  const figure = callFigure(call, charges, deps.now().getTime());
  if (figure === undefined) return { outcome: "wait", asked: true };
  const at = deps.now().toISOString();
  if (figure.micros > 0) {
    await settleLedger(deps).recordUsage({
      companyId: call.companyId, taskId: call.taskId, entryId: tierReviewSettledEntryId(call.callId), at,
      usage: { provider: TIER_REVIEW_SETTLE_PROVIDER, modelId: GATEWAY_ACTUAL_MODEL_ID, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
      reportedCost: { micros: figure.micros, currency: "USD" },
    });
  }
  // The figure is in (or proven nothing): the estimate is taken out. Once: a second settle finds it no longer pending.
  await resolvePendingEstimate(deps.store, { companyId: call.companyId, taskId: call.taskId, entryId: tierReviewEstimateEntryId(call.callId), resolution: "gateway_actual", at });
  return { outcome: "settled", ...figure };
}

export interface HeldSettleDeps extends ReviewSettleDeps {
  companyId: OrgId;
  log?: ((entry: Record<string, unknown>) => void) | undefined;
}

/** How one settle of held calls is paced (TE3): `paced` skips a call whose `nextTryAt` has not come (it is held, not asked); `endsAt` (ms) stops asking the gateway at that time and holds each read to what is left. */
export interface HeldSettlePace { paced?: boolean; endsAt?: number }

/** The audit line of a call that settled or was given up. Never throws. */
function noteSettled(deps: HeldSettleDeps, call: HeldReviewCall, result: Exclude<ReviewSettleOutcome, { outcome: "wait" }>): void {
  const base = { taskId: call.taskId, callId: call.callId, worstMicros: call.worstMicros };
  try {
    if (result.outcome === "settled") deps.log?.({ event: "tier_review.estimate_settled", ...base, settledMicros: result.micros, final: result.final });
    else if (result.resolved) deps.log?.({ event: "tier_review.estimate_released", ...base, reason: result.reason, bookedMicros: result.outcome === "estimated" ? result.micros : 0, keyExpiresAt: call.keyExpiresAt });
  } catch { /* a log never changes a settlement */ }
}

/** Whether a paced settle should not ask the gateway about the call now (its next try has not come). Pure. */
const notDue = (call: HeldReviewCall, pace: HeldSettlePace, nowMs: number): boolean => pace.paced === true && call.nextTryAt !== undefined && Date.parse(call.nextTryAt) > nowMs;

/** One call of a settle: held (unless it already is), then asked about where it is due, and its row taken away once settled or given up (or paced where the gateway said "wait"). Never throws. */
async function settleOneHeld(deps: HeldSettleDeps, call: HeldReviewCall, held: boolean, pace: HeldSettlePace): Promise<"settled" | "left" | "hold_failed"> {
  if (!held) {
    try { await holdReviewCall(deps.store, call); } catch { return "hold_failed"; }
  }
  const nowMs = deps.now().getTime();
  const readMs = pace.endsAt === undefined ? undefined : pace.endsAt - nowMs;
  if (notDue(call, pace, nowMs) || (readMs !== undefined && readMs <= 0)) return "left";
  const result = await settleReviewCall(deps, call, readMs).catch((): ReviewSettleOutcome => ({ outcome: "wait", asked: true }));
  if (result.outcome === "wait") {
    if (result.asked) await paceHeldReviewCall(deps.store, call, deps.now().getTime());
    return "left";
  }
  noteSettled(deps, call, result);
  await deps.store.delete({ key: { pk: heldReviewCallsPk(call.companyId), sk: heldReviewCallSk(call.taskId, call.callId) } }).catch(() => undefined);
  return "settled";
}

/**
 * Each call: its worst case held (`holdFailed` lists those whose hold could not be written: the task's next paid call is then refused), then settled where its run's figure can be had (or given up, TE3), and its row taken
 * away. A call not settled stays held and kept (`left`); one the gateway answered "wait" is paced on its row. Never throws for one call: the others are still tried.
 */
export async function settleHeldReviewCalls(deps: HeldSettleDeps, calls: readonly HeldReviewCall[], alreadyHeld: (call: HeldReviewCall) => boolean = () => false, pace: HeldSettlePace = {}): Promise<{ left: HeldReviewCall[]; holdFailed: HeldReviewCall[]; settled: number }> {
  const left: HeldReviewCall[] = [], holdFailed: HeldReviewCall[] = [];
  let settled = 0;
  for (const call of calls) {
    if (call.companyId !== deps.companyId) continue;
    const outcome = await settleOneHeld(deps, call, alreadyHeld(call), pace);
    if (outcome === "settled") settled += 1;
    else left.push(call);
    if (outcome === "hold_failed") holdFailed.push(call);
  }
  return { left, holdFailed, settled };
}

/** One task's held calls, settled where they can be (the spend read's hook), paced and held to `maxMs` as a whole (L2: a spend read is never held up by the gateway). Never throws. */
export async function settleTaskHeldReviewCalls(deps: HeldSettleDeps, taskId: string, maxMs = HELD_TASK_SETTLE_MAX_MS): Promise<number> {
  const endsAt = deps.now().getTime() + maxMs;
  const work = (async () => (await settleHeldReviewCalls(deps, await readHeldReviewCalls(deps.store, deps.companyId, taskId), () => false, { paced: true, endsAt })).settled)();
  return (await within(work, maxMs)) ?? 0;
}

/** The spend read's settle (L2): `first` (the lost-run settler), then the task's held calls, which run even when `first` throws (its fault still reaches the read) and within their own time. */
export async function settleSpendRead(deps: HeldSettleDeps, taskId: string, first: () => Promise<unknown>, maxMs = HELD_TASK_SETTLE_MAX_MS): Promise<void> {
  try { await first(); } finally { await settleTaskHeldReviewCalls(deps, taskId, maxMs); }
}

/** The row the last pass stopped after (its sort key), or undefined to start at the top. Never throws. */
async function readSweepCursor(store: DocumentStore, companyId: string): Promise<string | undefined> {
  const row = await store.get({ pk: heldReviewCallsPk(companyId), sk: SWEEP_CURSOR_SK }).catch(() => undefined);
  const after = row?.["after"];
  return typeof after === "string" && after.startsWith("TASK#") ? after : undefined;
}

/** Keeps where this pass stopped (undefined: it went all the way round; the next pass starts at the top). Never throws. */
async function keepSweepCursor(store: DocumentStore, companyId: string, after: string | undefined): Promise<void> {
  const key = { pk: heldReviewCallsPk(companyId), sk: SWEEP_CURSOR_SK };
  await (after === undefined ? store.delete({ key }) : store.put({ item: { ...key, entityType: "TIER_REVIEW_HELD_CURSOR", companyId, after } })).catch(() => undefined);
}

/** The query of one page of a leg of a sweep: after the cursor to the end, or from the top up to (and with) the cursor, or the whole partition. Pure. */
function legQuery(companyId: string, leg: { after: string | undefined; upTo: string | undefined }, cursor: string | undefined): QueryRequest {
  const page = { limit: HELD_SWEEP_PAGE, ...(cursor === undefined ? {} : { cursor }) };
  if (leg.after !== undefined) return { pk: heldReviewCallsPk(companyId), sk: { op: "gt", value: leg.after }, ...page };
  if (leg.upTo !== undefined) return { pk: heldReviewCallsPk(companyId), sk: { op: "between", low: "TASK#", high: leg.upTo }, ...page };
  return { pk: heldReviewCallsPk(companyId), sk: { op: "beginsWith", prefix: "TASK#" }, ...page };
}

type SweepReport = { settled: number; waiting: number; complete: boolean };

/** One row of a sweep: noted as looked at, then (a call of this company) held, and settled where it is due. */
async function sweepRow(deps: HeldSettleDeps, row: Record<string, unknown>, endsAt: number, report: SweepReport, seen: (sk: string) => void): Promise<void> {
  if (typeof row["sk"] === "string" && row["sk"].startsWith("TASK#")) seen(row["sk"]);
  const call = readHeldReviewCall(row, deps.companyId);
  if (call === undefined) return;
  const result = await settleHeldReviewCalls(deps, [call], () => false, { paced: true, endsAt });
  report.settled += result.settled; report.waiting += result.left.length;
}

/** One leg of a sweep, page by page, until its end ("done") or the pass's time ("out"); `seen` is told each row's sort key as it is looked at. Throws what the store throws. */
async function sweepLeg(deps: HeldSettleDeps, leg: { after: string | undefined; upTo: string | undefined }, endsAt: number, report: SweepReport, seen: (sk: string) => void): Promise<"done" | "out"> {
  let cursor: string | undefined;
  do {
    if (deps.now().getTime() >= endsAt) return "out";
    const page = await deps.store.query(legQuery(deps.companyId, leg, cursor));
    for (const row of page.items) {
      if (deps.now().getTime() >= endsAt) return "out";
      await sweepRow(deps, row, endsAt, report, seen);
    }
    cursor = page.cursor;
  } while (cursor !== undefined);
  return "done";
}

/**
 * The company's held calls, whatever their task's state (closed, merged, ended), settled where they can be, within `maxMs` (the periodic pass). TE3: the pass starts after the row the last one stopped at and goes round the
 * partition once at most, so calls that wait forever can never starve the ones behind them; a call whose key is still usable or whose next try has not come is passed without a gateway read; each read is held to the time
 * the pass has left. `complete`: every row was looked at in this pass. Never throws.
 */
export async function sweepHeldReviewCalls(deps: HeldSettleDeps, maxMs = HELD_SWEEP_MAX_MS): Promise<SweepReport> {
  const endsAt = deps.now().getTime() + Math.min(maxMs, HELD_SWEEP_MAX_MS);
  const report: SweepReport = { settled: 0, waiting: 0, complete: false };
  const start = await readSweepCursor(deps.store, deps.companyId);
  let last = start;
  // Two legs: from the cursor to the end of the partition, then (when there was a cursor) from the top up to the cursor.
  const legs = start === undefined ? [{ after: undefined, upTo: undefined }] : [{ after: start, upTo: undefined }, { after: undefined, upTo: start }];
  try {
    for (const leg of legs) if (await sweepLeg(deps, leg, endsAt, report, (sk) => { last = sk; }) === "out") return report;
    report.complete = true;
    last = undefined;
  } catch { /* a store that does not answer: tried again on the next pass, from where this one got to */ } finally {
    await keepSweepCursor(deps.store, deps.companyId, last);
  }
  return report;
}

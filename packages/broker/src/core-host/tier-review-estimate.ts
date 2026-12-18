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
//   WAIT     No reader, a read that fails, a route that is not served or a run it does not know (404: the gateway's answer cannot tell "never called" from "route not served", so it is never read as $0), a run that is not
//            complete, an open receipt (`awaiting_usage`), a run indexed after the call, a record with no receipts, or a key still usable: nothing is booked and the estimate stays held (never spend). A call that cannot
//            be attributed stays held; it is never guessed.
//   WHEN     The next tier review meter call of the task (hosted-tier-review.ts), every read of the task's spend (the lost-run settler's hook, core-engine-root.ts) and the tier-checks pass every minute
//            (`sweepHeldReviewCalls`, core-job-services.ts), so the last held call of a task that closed, merged or ended is settled too (TE2 F2) and its admission hold given back.
//   ONCE     Every step is keyed on the call: the estimate and the settlement each book once (the company's once-guard on the entry id) and the estimate is taken out once (a conditional update). A repeat, a retry or a
//            second process settling the same call books nothing more.
//   ROWS     One row per held call in the company's partition `TIER_REVIEW_HELD#<company>`, sort key `TASK#<task>#CALL#<call>` (a task's calls are one prefix; the sweep reads the company's whole partition). Only this
//            company's runtime reads or writes it; a row that names another company, or does not read, is never settled.
import type { DocumentStore, MeterEntry, OrgId } from "@agentx/contracts";
import { recordPendingEstimate, resolvePendingEstimate } from "../core/cost/ledger.js";
import type { GatewayRunChargesReader, RunCharges } from "./gateway-run-charges-http.js";
import { GATEWAY_ACTUAL_MODEL_ID, UNFLUSHED_ESTIMATE_PROVIDER, createHostedLedger } from "./hosted-modules.js";

/** The provider a tier review call settled at the gateway's figure is booked under. */
export const TIER_REVIEW_SETTLE_PROVIDER = "rovara-tier-review-settle";
/** How far the broker's clock and the gateway's may differ: the key is taken as still usable this long after its expiry. */
export const RECEIPT_CLOCK_SKEW_MS = 1_000;
/** The most held calls one sweep reads (a page each), and the time it may take, so a pass is bounded. */
export const HELD_SWEEP_PAGE = 50;
export const HELD_SWEEP_MAX_MS = 5_000;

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
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const ID = /^[A-Za-z0-9_-]{1,200}$/u;
const time = (value: unknown): boolean => typeof value === "string" && Number.isFinite(Date.parse(value));

/** A stored row as a held call of this company, or undefined when it does not read (it is then never settled). */
export function readHeldReviewCall(row: Record<string, unknown>, companyId: string): HeldReviewCall | undefined {
  const { callId, taskId, modelId, worstMicros } = row;
  if (row["companyId"] !== companyId || typeof callId !== "string" || !UUID.test(callId) || typeof taskId !== "string" || !ID.test(taskId) || typeof modelId !== "string" || modelId === "") return undefined;
  if (typeof worstMicros !== "number" || !Number.isSafeInteger(worstMicros) || worstMicros <= 0 || !time(row["sentAt"]) || !time(row["endedAt"]) || !time(row["keyExpiresAt"])) return undefined;
  return { callId, companyId: companyId as OrgId, taskId, modelId, worstMicros, sentAt: row["sentAt"] as string, endedAt: row["endedAt"] as string, keyExpiresAt: row["keyExpiresAt"] as string };
}

/** Keeps the call's row (so a restart does not forget it). Throws what the store throws. */
export async function keepHeldReviewCall(store: DocumentStore, call: HeldReviewCall): Promise<void> {
  await store.put({ item: { pk: heldReviewCallsPk(call.companyId), sk: heldReviewCallSk(call.taskId, call.callId), entityType: "TIER_REVIEW_HELD", ...call } });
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
  runCharges: GatewayRunChargesReader | undefined;
  now: () => Date;
}

/** The ledger a settlement is booked through: the figure it carries, drawn from the task's hold like any booked dollar. */
function settleLedger(deps: ReviewSettleDeps) {
  return createHostedLedger({
    store: deps.store, now: deps.now,
    metering: { async price() { return null; }, async record(entry: MeterEntry) { return { cost: entry.usage.provider === TIER_REVIEW_SETTLE_PROVIDER ? entry.reportedCost ?? null : null, source: "unknown" as const }; } },
  });
}

/** Settles one held call at the gateway's figure for its own run when it can be had ("settled"), else leaves it held ("wait"). Throws what the ledger throws (the call stays held and is tried again). */
export async function settleReviewCall(deps: ReviewSettleDeps, call: HeldReviewCall): Promise<{ outcome: "settled"; micros: number; final: boolean } | { outcome: "wait" }> {
  if (deps.runCharges === undefined) return { outcome: "wait" };
  const charges = await deps.runCharges(call.companyId, call.taskId, call.callId).catch(() => undefined);
  if (charges === undefined || charges === "not_served") return { outcome: "wait" };
  const figure = callFigure(call, charges, deps.now().getTime());
  if (figure === undefined) return { outcome: "wait" };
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

/**
 * Each call: its worst case held (`holdFailed` lists those whose hold could not be written: the task's next paid call is then refused), then settled where its run's figure can be had, and its row taken away. A call not
 * settled stays held and kept (`left`). Never throws for one call: the others are still tried.
 */
export async function settleHeldReviewCalls(deps: HeldSettleDeps, calls: readonly HeldReviewCall[], alreadyHeld: (call: HeldReviewCall) => boolean = () => false): Promise<{ left: HeldReviewCall[]; holdFailed: HeldReviewCall[]; settled: number }> {
  const left: HeldReviewCall[] = [], holdFailed: HeldReviewCall[] = [];
  let settled = 0;
  for (const call of calls) {
    if (call.companyId !== deps.companyId) continue;
    if (!alreadyHeld(call)) {
      try { await holdReviewCall(deps.store, call); } catch { holdFailed.push(call); left.push(call); continue; }
    }
    const result = await settleReviewCall(deps, call).catch(() => ({ outcome: "wait" as const }));
    if (result.outcome === "wait") { left.push(call); continue; }
    settled += 1;
    try { deps.log?.({ event: "tier_review.estimate_settled", taskId: call.taskId, callId: call.callId, settledMicros: result.micros, final: result.final, worstMicros: call.worstMicros }); } catch { /* a log never changes a settlement */ }
    await deps.store.delete({ key: { pk: heldReviewCallsPk(call.companyId), sk: heldReviewCallSk(call.taskId, call.callId) } }).catch(() => undefined);
  }
  return { left, holdFailed, settled };
}

/** One task's held calls, settled where they can be (the spend read's hook). Never throws. */
export async function settleTaskHeldReviewCalls(deps: HeldSettleDeps, taskId: string): Promise<number> {
  try { return (await settleHeldReviewCalls(deps, await readHeldReviewCalls(deps.store, deps.companyId, taskId))).settled; } catch { return 0; }
}

/** The company's held calls, whatever their task's state (closed, merged, ended), settled where they can be, page by page within `maxMs` (the periodic pass; calls that still wait never starve later pages). Never throws. */
export async function sweepHeldReviewCalls(deps: HeldSettleDeps, maxMs = HELD_SWEEP_MAX_MS): Promise<{ settled: number; waiting: number; complete: boolean }> {
  const started = deps.now().getTime();
  const report = { settled: 0, waiting: 0, complete: false };
  let cursor: string | undefined;
  try {
    do {
      const page = await deps.store.query({ pk: heldReviewCallsPk(deps.companyId), sk: { op: "beginsWith", prefix: "TASK#" }, limit: HELD_SWEEP_PAGE, ...(cursor === undefined ? {} : { cursor }) });
      for (const row of page.items) {
        const call = readHeldReviewCall(row, deps.companyId);
        if (call === undefined) continue;
        if (deps.now().getTime() - started >= maxMs) return report;
        const result = await settleHeldReviewCalls(deps, [call]);
        report.settled += result.settled; report.waiting += result.left.length;
      }
      cursor = page.cursor;
    } while (cursor !== undefined && deps.now().getTime() - started < maxMs);
    report.complete = cursor === undefined;
  } catch { /* a store that does not answer: tried again on the next pass */ }
  return report;
}

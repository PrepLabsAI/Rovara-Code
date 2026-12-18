// E2E-C-R7 INV3 (Fix A): a tier review call whose cost the broker cannot know (the broker's own deadline cut it before anything came back, or the gateway answered with no figure) is HELD, never booked as spend,
// and is then settled at the gateway's own figure for that call.
//
//   HOLD     The call's worst case is a PENDING ESTIMATE on the task's ledger (`recordPendingEstimate`, entry `tier-review:estimate:<call>`, provider `rovara-unflushed-estimate`): never spend, never on the page or the
//            company's day, but held against the task's limit by admission and the reviewers' room (`admittedTaskSpend`, ADMISSION-SAFETY), so the cap stays protected until the real figure is known. During the call
//            itself the gateway holds the grant's ceiling inside the task's limit and the company's cap, as before.
//   SETTLE   The gateway's record of the run the call's token was bound to (`gateway-run-charges-http.ts`, the reader every lost run is settled by). The call is the receipt(s) the gateway took between the moment the
//            request was sent and the moment it ended (each receipt's `occurredAt` is when the gateway took the call), with `RECEIPT_CLOCK_SKEW_MS` either side. Their sum, never above the worst case, is booked as spend
//            (`tier-review:settled:<call>`, provider `rovara-tier-review-settle`, model `gateway-actual`, the way a run is settled at `usage:<run>:settled`), then the estimate is taken out. No receipt in the window is a
//            proven $0 (the gateway took no call then): nothing is booked and the estimate is taken out. A sum of more than one receipt, or one the gateway still estimates, is logged as not final (`final: false`).
//   WAIT     No reader, a read that fails, a route that is not served, a run the gateway never saw or began indexing after the call, a call in the window still open (`awaiting_usage`), or a window that has not closed yet:
//            nothing is booked and the estimate stays held (never spend).
//   ONCE     Every step is keyed on the call: the estimate and the settlement each book once (the company's once-guard on the entry id) and the estimate is taken out once (a conditional update). A repeat, a retry or a
//            second process settling the same call books nothing more.
import type { DocumentStore, MeterEntry, OrgId } from "@agentx/contracts";
import { recordPendingEstimate, resolvePendingEstimate } from "../core/cost/ledger.js";
import type { GatewayRunChargesReader, RunCharges } from "./gateway-run-charges-http.js";
import { GATEWAY_ACTUAL_MODEL_ID, UNFLUSHED_ESTIMATE_PROVIDER, createHostedLedger } from "./hosted-modules.js";

/** The provider a tier review call settled at the gateway's figure is booked under. */
export const TIER_REVIEW_SETTLE_PROVIDER = "rovara-tier-review-settle";
/** How far the broker's clock and the gateway's may differ when a receipt's time is compared with a call's: a receipt this much before the send or after the end still belongs to the call's window. */
export const RECEIPT_CLOCK_SKEW_MS = 1_000;

export const tierReviewEstimateEntryId = (callId: string): string => `tier-review:estimate:${callId}`;
export const tierReviewSettledEntryId = (callId: string): string => `tier-review:settled:${callId}`;

/** One tier review call whose cost is not known yet: what it may have cost at most, where the gateway records it, and when it was sent and ended. */
export interface HeldReviewCall {
  callId: string;
  companyId: OrgId;
  taskId: string;
  /** The run the call's token was bound to (the gateway records the call under it). */
  operationId: string;
  modelId: string;
  worstMicros: number;
  sentAt: string;
  endedAt: string;
}

/** Holds the call's worst case as a pending estimate (once). Throws what the ledger throws. */
export async function holdReviewCall(store: DocumentStore, call: HeldReviewCall): Promise<void> {
  await recordPendingEstimate(store, { companyId: call.companyId, taskId: call.taskId, entryId: tierReviewEstimateEntryId(call.callId), at: call.endedAt, provider: UNFLUSHED_ESTIMATE_PROVIDER, modelId: call.modelId, micros: call.worstMicros });
}

/** What the gateway's record says the call came to: its figure and whether it is final, or undefined when it cannot be told yet. Pure. */
export function callFigure(call: Pick<HeldReviewCall, "sentAt" | "endedAt" | "worstMicros">, charges: RunCharges, nowMs: number): { micros: number; final: boolean } | undefined {
  const sent = Date.parse(call.sentAt), ended = Date.parse(call.endedAt);
  if (!Number.isFinite(sent) || !Number.isFinite(ended) || charges.receipts === undefined) return undefined;
  // The call began before the gateway indexed by run, or its window is still open (a receipt may still be taken in it): unknown.
  if (sent - RECEIPT_CLOCK_SKEW_MS < charges.indexedSinceMs || nowMs < ended + RECEIPT_CLOCK_SKEW_MS) return undefined;
  const window = charges.receipts.filter((receipt) => receipt.occurredAtMs >= sent - RECEIPT_CLOCK_SKEW_MS && receipt.occurredAtMs <= ended + RECEIPT_CLOCK_SKEW_MS);
  if (window.some((receipt) => receipt.status === "awaiting_usage")) return undefined;
  const sum = window.reduce((total, receipt) => total + receipt.micros, 0);
  return { micros: Math.min(call.worstMicros, sum), final: window.length <= 1 && window.every((receipt) => receipt.status === "final") };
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

/** Settles one held call at the gateway's figure when it can be had ("settled"), else leaves it held ("wait"). Throws what the ledger throws (the call stays held and is tried again). */
export async function settleReviewCall(deps: ReviewSettleDeps, call: HeldReviewCall): Promise<{ outcome: "settled"; micros: number; final: boolean } | { outcome: "wait" }> {
  if (deps.runCharges === undefined) return { outcome: "wait" };
  const charges = await deps.runCharges(call.companyId, call.taskId, call.operationId).catch(() => undefined);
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

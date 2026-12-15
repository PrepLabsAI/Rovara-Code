import { chargeReceiptContent, chargeValue, parseChargeReceiptV1, type ChargeReceiptV1 } from "./charge-receipt.js";
import type { EstimatedSettlement, MeterScope } from "./meter.js";
export function receiptIdentity(r: ChargeReceiptV1): string {
  return chargeReceiptContent({ issuer: r.issuer, companyId: r.companyId, project: r.project, taskId: r.taskId, operationId: r.operationId, callId: r.callId, originalReservationMicros: r.originalReservationMicros, model: r.model, source: r.source, payer: r.payer, requesterId: r.requesterId, billing: r.billing, occurredAt: r.occurredAt, accountingDay: r.accountingDay, accountingMonth: r.accountingMonth });
}
export function readSettlementReceipt(input: unknown): ChargeReceiptV1 {
  const r = parseChargeReceiptV1(input);
  if (r === undefined || chargeValue(r.amountMicros) === undefined) throw new Error("invalid charge receipt");
  return r;
}
/**
 * GATEWAY-LIMIT-1215: how far a call on the company's OWN Bedrock may bill above its hold before the overage latches a source stop. Such a call is spend-first:
 * its hold is an estimate (its text input counted by size, `inputTokensOfSize`, at the same list price the bill uses), not a worst case, so a bill a little above
 * it is estimate noise (the 2026-12-15 beta stop: held 2,019, billed 2,114 micros, 95 over) and never a reason to pause the project. The bound is the larger of
 * one US cent and five percent of the hold: the cent covers tiny calls, where any token miscount is a large share of the hold; five percent covers the size
 * estimate's error on large ones. The whole bill is still recorded against every cap; the tolerance only decides whether the source is paused. An overage
 * beyond it is a hold that was really wrong (a stale price, a runaway call), and it still stops the source.
 * OpenRouter keeps no tolerance: its bill is the provider's own figure, and a "free" model that charges anything (review F5) must stop at once.
 */
export const SOURCE_STOP_TOLERANCE_FLOOR_MICROS = 10_000;
export const SOURCE_STOP_TOLERANCE_PERCENT = 5;
export const sourceStopTolerance = (heldMicros: number): number => Math.max(SOURCE_STOP_TOLERANCE_FLOOR_MICROS, Math.floor((Math.max(0, heldMicros) * SOURCE_STOP_TOLERANCE_PERCENT) / 100));
/** True when a bill passed its hold by more than the tolerance (both whole micro-dollars). */
export const overageBeyondTolerance = (costMicros: number, heldMicros: number): boolean => costMicros - heldMicros > sourceStopTolerance(heldMicros);
/** Customer-paid provider costs are recorded in full and latch admission closed above the hold: own Bedrock beyond the tolerance (`sourceStopTolerance`), OpenRouter on any overage. */
export function customerSourceOverage(r: ChargeReceiptV1 | undefined): boolean {
  if (r === undefined || r.billing !== "external_provider" || (r.model.provider !== "bedrock" && r.model.provider !== "openrouter")) return false;
  const cost = chargeValue(r.amountMicros) ?? 0, held = chargeValue(r.originalReservationMicros);
  if (held === undefined) return false;
  return r.model.provider === "bedrock" ? overageBeyondTolerance(cost, held) : cost > held;
}
export function checkReceiptScope(r: ChargeReceiptV1, scope: MeterScope, id: string, estimate: number, month: string): void {
  if (r.revision !== 1 || r.issuer !== scope.iss || r.companyId !== scope.cid || r.project !== scope.pid || r.taskId !== scope.tid || r.callId !== id || chargeValue(r.originalReservationMicros) !== estimate || r.accountingMonth !== month) throw new Error("charge receipt scope mismatch");
}
export function estimatedReceipt(r: ChargeReceiptV1, kind: EstimatedSettlement["kind"] = "chat"): EstimatedSettlement | undefined {
  // A call on a model with no known price that reported nothing is recorded as $0 and is not a pending estimate: nothing can ever re-price it.
  // A project's own gateway (provider `endpoint`, GATEWAY-PRICING-1) has no price row to correct against either: its estimate is the receipt's own status, never a pending correction.
  if (r.status === "final" || r.priceUnknown === true || r.model.provider === "endpoint") return undefined;
  const u = chargeValue(r.usage);
  return { provider: r.model.provider, model: r.model.modelId, kind, settledAt: Date.parse(r.occurredAt), ...(u === undefined ? {} : { usage: { input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite5m + u.cacheWrite1h + u.cacheWriteUnknown, ...(u.cacheWriteUnknown > 0 ? {} : { cacheWrite5m: u.cacheWrite5m, cacheWrite1h: u.cacheWrite1h }) } }) };
}
export function receiptRevision(old: ChargeReceiptV1, next: ChargeReceiptV1): "duplicate" | "older" | "applied" {
  if (receiptIdentity(old) !== receiptIdentity(next)) throw new Error("charge identity changed");
  if (old.revision === next.revision) {
    if (chargeReceiptContent(old) !== chargeReceiptContent(next)) throw new Error("conflicting charge revision");
    return "duplicate";
  }
  return old.revision > next.revision ? "older" : "applied";
}

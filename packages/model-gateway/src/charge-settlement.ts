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
 * B5-HOLDS: whether a customer-paid bill passed the most the call could have cost, which latches the source stop (source-stop.ts `stoppedBy`). That most is the call's CEILING (`ReserveInput.ceilingMicros`):
 * its text input counted at one token per UTF-8 byte (no tokenizer emits more tokens than bytes: byte-level BPE and byte-fallback models emit at least one byte per token, and the JSON a message is
 * framed in is longer than its framing tokens), plus the tool and image allowances, plus every output token the call may make, all at the dearest rate the call can reach. A bill above it means the
 * price, the usage or the bound itself is wrong, never estimate noise, so it stops the source at once. Absent (`ceilingMicros` undefined): the hold is the ceiling (an OpenRouter hold already counts
 * input that way; a call whose input could not be bounded; a hold taken before). A free-model OpenRouter hold is 0, so any charge on it stops (review F5).
 */
export function customerSourceOverage(r: ChargeReceiptV1 | undefined, ceilingMicros?: number): boolean {
  if (r === undefined || r.billing !== "external_provider" || (r.model.provider !== "bedrock" && r.model.provider !== "openrouter")) return false;
  const cost = chargeValue(r.amountMicros) ?? 0, held = chargeValue(r.originalReservationMicros);
  if (held === undefined) return false;
  const ceiling = typeof ceilingMicros === "number" && Number.isSafeInteger(ceilingMicros) && ceilingMicros > held ? ceilingMicros : held;
  return cost > ceiling;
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

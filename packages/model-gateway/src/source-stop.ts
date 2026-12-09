import type { ChargeReceiptV1 } from "./charge-receipt.js";
import { chargeValue } from "./charge-receipt.js";
import { customerSourceOverage } from "./charge-settlement.js";
import { COMPANY, PROJECT, record, whole } from "./model-gateway-token.js";
export type CustomerSource = "bedrock_byo" | "openrouter";
export const validCustomerSource = (source: unknown): source is CustomerSource => source === "bedrock_byo" || source === "openrouter";
export type RouteClass = "product" | "agent";
/** `legacy` explicitly selects the pre-migration, class-less stop for operator clear only. */
export type ClearRouteClass = RouteClass | "legacy";
export const validRouteClass = (value: unknown): value is RouteClass => value === "product" || value === "agent";
/**
 * The tuple of the sticky-overrun sentinel row an OpenRouter hold adds (a reserved key of the spend-row kind "task"). Both classes carry the project
 * (AI-STORES V3-1): one project's sticky stop never stops another's. A PRODUCT-class source is the project's own (PRODUCT-AI S4: every project's source
 * id is `src_openrouter`), so its row is `[..., source, pid]`; an AGENT-class source is the company's coding source, so its row is `[..., source, pid, "agent"]`
 * (the trailing class keeps it apart from the product row when the two sources share an id). The company-wide agent row `[..., source]` that older
 * gateways wrote is only READ (`legacyAgentRowParts`), never written.
 */
export const openRouterRowParts = (routeClass: RouteClass | undefined, pid: string, sourceId: string): string[] =>
  routeClass === "product" ? ["task", "", "openrouter", sourceId, pid] : routeClass === "agent" ? ["task", "", "openrouter", sourceId, pid, "agent"] : ["task", "", "openrouter", sourceId];
/** The company-wide agent sentinel row of the versions before per-project stops: honoured (fails closed) until an operator clears it. */
export const legacyAgentRowParts = (sourceId: string): string[] => ["task", "", "openrouter", sourceId];
/**
 * BYO-SLOTS-1209 (owner-approved): how many calls on a company's OWN provider account may be in flight at once per company, source, route class and project. It was one. Every call still
 * takes its own budget hold (the rows' `committed` counts all of them, and a new call is admitted only while every row is under its cap), so the limit bounds only how many calls can still
 * be unsettled when a call's bill lands over its hold and latches the stop. A project's row counts them in `slots`; the older single `inFlight` id (a call of a gateway from before this
 * limit) still blocks the row until that call settles.
 */
export const CUSTOMER_SOURCE_SLOTS = 4;
/** True while a project's (or an old company-wide) row has no room for another call: an older gateway's `inFlight` id, or every slot taken. */
export const sourceSlotsFull = (row: SourceStop | undefined): boolean => row !== undefined && (row.inFlight !== undefined || (row.slots ?? 0) >= CUSTOMER_SOURCE_SLOTS);
/** True while any call is in flight on the row (the operator clear waits for none). */
export const sourceSlotsUsed = (row: SourceStop | undefined): boolean => row !== undefined && (row.inFlight !== undefined || (row.slots ?? 0) > 0);
/**
 * `SOURCESTOP#<source>#<class>#<pid>` is a project's stop and its in-flight slots (AI-STORES V3-1; BYO-SLOTS-1209 made the one slot a count). The two shorter keys are the company-wide rows of
 * the versions before: they are read (a stop there still stops every project) and cleared or written by the operator CLI only, never by a gateway call.
 */
export const sourceStopKey = (source: CustomerSource, routeClass?: RouteClass, pid?: string): string => `SOURCESTOP#${source}${routeClass === undefined ? "" : `#${routeClass}`}${pid === undefined ? "" : `#${pid}`}`;
export interface SourceStop {
  routeClass?: RouteClass; pid?: string; source: CustomerSource; stopped: boolean; stopId?: string; stoppedAt?: number; callId?: string; costMicros?: number; heldMicros?: number; inFlight?: string; slots?: number; promotedFrom?: string;
  clearedBy?: string; clearedAt?: number; clearReason?: string;
}
/** `pid` names a project row; without it the old company-wide row of the class (or `legacy`) is cleared. */
export interface ClearSourceStop { iss: string; cid: string; source: CustomerSource; routeClass: ClearRouteClass; pid?: string; expectedStopId: string; actor: string; reason: string }
export function validClear(input: ClearSourceStop): boolean {
  return record(input) !== undefined && typeof input.iss === "string" && input.iss.length > 0 && input.iss.length <= 2048 && COMPANY.test(input.cid) && validCustomerSource(input.source) && (validRouteClass(input.routeClass) || input.routeClass === "legacy") && (input.pid === undefined || (typeof input.pid === "string" && PROJECT.test(input.pid) && input.routeClass !== "legacy")) && typeof input.expectedStopId === "string" && input.expectedStopId.length > 0 && input.expectedStopId.length <= 128 && typeof input.actor === "string" && /^arn:aws(?:-us-gov|-cn)?:iam::[0-9]{12}:user\/[A-Za-z0-9+=,.@_/-]{1,128}$/u.test(input.actor) && typeof input.reason === "string" && input.reason.trim().length > 0 && input.reason.length <= 1000 && ![...input.reason].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
}
/** Rollback step: copy one project's live stop to the old company-wide class row (`promoteSourceStop`). */
export interface PromoteSourceStop { iss: string; cid: string; source: CustomerSource; routeClass: RouteClass; pid: string; expectedStopId: string; actor: string; reason: string }
export const validPromote = (input: PromoteSourceStop): boolean => validRouteClass(input.routeClass) && typeof input.pid === "string" && validClear(input);
export function receiptCustomerSource(r: ChargeReceiptV1 | undefined): CustomerSource | undefined {
  return r?.billing !== "external_provider" ? undefined : r.model.provider === "bedrock" ? "bedrock_byo" : r.model.provider === "openrouter" ? "openrouter" : undefined;
}
export function stoppedBy(r: ChargeReceiptV1 | undefined, now: number, routeClass?: RouteClass, noWriteRoute = false, pid?: string): SourceStop | undefined {
  // A call on a model whose price is not known had no worst case to pass: its bill is "over" its one-micro hold every time and a cache write is recorded, never a reason to stop the company.
  if (r?.priceUnknown === true) return undefined;
  const source = receiptCustomerSource(r);
  // A route admitted with the no-write basis (`noWriteRoute`: the row lists no write price) never requests writes: provisional write evidence violates its bound, even when the known debit is
  // below the hold. Reuse the durable overrun stop, so the route is refused afterwards. A priced-write route (no basis) keeps latching only on an overrun.
  const u = r === undefined ? undefined : chargeValue(r.usage);
  const unexpectedWrite = source === "openrouter" && r !== undefined && r.status !== "final" && noWriteRoute && u !== undefined && u.cacheWrite5m + u.cacheWrite1h + u.cacheWriteUnknown > 0;
  if (source === undefined || (!customerSourceOverage(r) && !unexpectedWrite)) return undefined;
  return { ...(routeClass === undefined ? {} : { routeClass }), ...(pid === undefined ? {} : { pid }), source, stopped: true, stopId: `${r!.callId}:${r!.revision}`, stoppedAt: now, callId: r!.callId, costMicros: chargeValue(r!.amountMicros)!, heldMicros: chargeValue(r!.originalReservationMicros)! };
}
/** A malformed source row fails closed; no month or TTL belongs on this record. */
export function readSourceStop(value: unknown, source: CustomerSource, routeClass?: RouteClass, pid?: string): SourceStop | undefined {
  if (value === undefined) return undefined;
  const v = record(value);
  if (v === undefined || v.source !== source || v.routeClass !== routeClass || v.pid !== pid || typeof v.stopped !== "boolean" || (v.inFlight !== undefined && typeof v.inFlight !== "string") || (v.slots !== undefined && !whole(v.slots)) || (v.promotedFrom !== undefined && typeof v.promotedFrom !== "string") || (v.stopped && (typeof v.stopId !== "string" || !whole(v.stoppedAt)))) throw new Error("source stop unavailable");
  return v as unknown as SourceStop;
}

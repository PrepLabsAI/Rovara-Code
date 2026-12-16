import type { ChargeReceiptV1 } from "./charge-receipt.js";
import { chargeValue } from "./charge-receipt.js";
import { customerSourceOverage, overageBeyondTolerance } from "./charge-settlement.js";
import { COMPANY, PROJECT, record, whole } from "./model-gateway-token.js";
export type CustomerSource = "bedrock_byo" | "openrouter";
export const validCustomerSource = (source: unknown): source is CustomerSource => source === "bedrock_byo" || source === "openrouter";
/**
 * The class of route a call came in on. GATEWAY-LIMIT-1215: the company-key side calls (`answers`, `learning`) have their own class, so an overage on one of
 * them stops only that class of the project, never its agent tasks (they were class `agent` before, and one Slack answer stopped every task of the project).
 */
export type RouteClass = "product" | "agent" | "answers" | "learning";
/** `legacy` explicitly selects the pre-migration, class-less stop for operator clear only. */
export type ClearRouteClass = RouteClass | "legacy";
export const validRouteClass = (value: unknown): value is RouteClass => value === "product" || value === "agent" || value === "answers" || value === "learning";
/** The side-call classes. They are also refused by a live stop of the project's agent class (and the old company-wide agent row): stricter, never looser. */
export const sideRouteClass = (value: RouteClass | undefined): value is "answers" | "learning" => value === "answers" || value === "learning";
/**
 * The tuple of the sticky-overrun sentinel row an OpenRouter hold adds (a reserved key of the spend-row kind "task"). Both classes carry the project
 * (AI-STORES V3-1): one project's sticky stop never stops another's. A PRODUCT-class source is the project's own (PRODUCT-AI S4: every project's source
 * id is `src_openrouter`), so its row is `[..., source, pid]`; an AGENT-class source is the company's coding source, so its row is `[..., source, pid, "agent"]`
 * (the trailing class keeps it apart from the product row when the two sources share an id). The company-wide agent row `[..., source]` that older
 * gateways wrote is only READ (`legacyAgentRowParts`), never written.
 */
export const openRouterRowParts = (routeClass: RouteClass | undefined, pid: string, sourceId: string): string[] =>
  routeClass === "product" ? ["task", "", "openrouter", sourceId, pid] : routeClass !== undefined ? ["task", "", "openrouter", sourceId, pid, routeClass] : ["task", "", "openrouter", sourceId];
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
/** Why a stop latched (GATEWAY-LIMIT-1215; rows written before have none): a bill over its hold beyond the tolerance, or OpenRouter cache writes on a route admitted with no write price. */
export type SourceStopCause = "overage" | "unexpected_write";
export interface SourceStop {
  routeClass?: RouteClass; pid?: string; source: CustomerSource; stopped: boolean; stopId?: string; stoppedAt?: number; callId?: string; costMicros?: number; heldMicros?: number; inFlight?: string; slots?: number; promotedFrom?: string;
  cause?: SourceStopCause; clearedBy?: string; clearedAt?: number; clearReason?: string;
}
/**
 * GATEWAY-LIMIT-1215 (recovery without the operator CLI): an own-Bedrock overage stop lasts this long after it latched, then the source is used again (an OpenRouter or unexpected-write stop never expires: operator clear only). If the holds are still wrong,
 * the next call over its hold beyond the tolerance latches a new stop at once, so at most the project's in-flight calls (CUSTOMER_SOURCE_SLOTS per class) can run
 * over in each window. An operator can still clear it sooner (`runOperatorClear`). There is no owner or admin action in the web app yet.
 */
export const SOURCE_STOP_EXPIRES_MS = 24 * 60 * 60 * 1000;
/**
 * GATEWAY-LIMIT-1215: the words of a refusal by a source stop (`error.limit` "customer_source"). Never the company's monthly limit: no spending limit was reached, the company's own
 * provider account billed more than Rovara reserved for one call.
 */
export const CUSTOMER_SOURCE_STOP_MESSAGE = "A call on your company's own AI account cost more than the most Rovara reserved for it, so Rovara paused this project's use of that account until a company owner or admin chooses Continue. No spending limit was reached.";
/**
 * The words of a refusal by a stop that does NOT end by itself (`error.limit` "customer_source_held"): an OpenRouter stop, or an unexpected-write stop. Only the operator clears it,
 * so the words never promise a time. "billed in a way Rovara did not reserve for" is true of both causes (an overage, or cache writes on a route held with no write price).
 */
export const CUSTOMER_SOURCE_HELD_MESSAGE = "A call on your company's own AI account was billed in a way Rovara did not reserve for, so Rovara paused this project's use of that account until Rovara's team clears it. No spending limit was reached.";
/** Whether a stop ends by itself after SOURCE_STOP_EXPIRES_MS: an own-Bedrock overage stop only (GATEWAY-LIMIT-1215). Any other stop waits for the operator. */
export const stopExpires = (row: { source: CustomerSource; cause?: SourceStopCause }): boolean => row.source === "bedrock_byo" && row.cause !== "unexpected_write";
/** The refusal item of a live stop: `customer_source` (ends within 24 hours) or `customer_source_held` (until the operator clears it), so every route words it honestly. */
export const stopItemOf = (row: { source: CustomerSource; cause?: SourceStopCause }): "customer_source" | "customer_source_held" => stopExpires(row) ? "customer_source" : "customer_source_held";
/**
 * Why a row that reads `stopped` no longer refuses (nothing is written; the row keeps what it says until a new stop or a clear replaces it):
 * - `tolerated`: an own-Bedrock row whose own figures show a bill within the tolerance of its hold (a stop the versions before latched on any overage, like
 *   beta's 95-micro row). Own Bedrock latches for nothing but an overage. OpenRouter has no tolerance (charge-settlement.ts), so its rows are never read this way.
 * - `expired`: `SOURCE_STOP_EXPIRES_MS` have passed since it latched (own Bedrock overage stops only; old company-wide rows too, when they are own-Bedrock rows).
 * A row with no figures or no time stays live: unknown is never read as clear.
 */
export function dormantStop(row: SourceStop | undefined, now: number): "tolerated" | "expired" | undefined {
  // Only an own-Bedrock overage stop can go dormant. An OpenRouter stop and an unexpected-write stop stay until the operator clears them (no tolerance, no expiry).
  if (row?.stopped !== true || !stopExpires(row)) return undefined;
  if (whole(row.costMicros) && whole(row.heldMicros) && !overageBeyondTolerance(row.costMicros, row.heldMicros)) return "tolerated";
  if (whole(row.stoppedAt) && now - row.stoppedAt >= SOURCE_STOP_EXPIRES_MS) return "expired";
  return undefined;
}
/** True while a row refuses calls: stopped, and neither tolerated nor expired (`dormantStop`). */
export const liveStop = (row: SourceStop | undefined, now: number): boolean => row?.stopped === true && dormantStop(row, now) === undefined;
/** What a refusal by a stop carries for the refusal's log line and words (no secret: ids and amounts only). */
export interface SourceStopRefusal { source: CustomerSource; routeClass?: RouteClass; pid?: string; stopId?: string; stoppedAt?: number; costMicros?: number; heldMicros?: number; cause?: SourceStopCause }
export const stopRefusalOf = (row: SourceStop): SourceStopRefusal => ({ source: row.source, ...(row.routeClass === undefined ? {} : { routeClass: row.routeClass }), ...(row.pid === undefined ? {} : { pid: row.pid }), ...(row.stopId === undefined ? {} : { stopId: row.stopId }), ...(row.stoppedAt === undefined ? {} : { stoppedAt: row.stoppedAt }), ...(row.costMicros === undefined ? {} : { costMicros: row.costMicros }), ...(row.heldMicros === undefined ? {} : { heldMicros: row.heldMicros }), ...(row.cause === undefined ? {} : { cause: row.cause }) });
/** The first live stop of the rows a call reads (its own project row first), or undefined. */
export const firstLiveStop = (rows: ReadonlyArray<SourceStop | undefined>, now: number): SourceStop | undefined => rows.find(row => liveStop(row, now));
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
  const overage = customerSourceOverage(r);
  if (source === undefined || (!overage && !unexpectedWrite)) return undefined;
  return { ...(routeClass === undefined ? {} : { routeClass }), ...(pid === undefined ? {} : { pid }), source, stopped: true, stopId: `${r!.callId}:${r!.revision}`, stoppedAt: now, callId: r!.callId, costMicros: chargeValue(r!.amountMicros)!, heldMicros: chargeValue(r!.originalReservationMicros)!, cause: overage ? "overage" : "unexpected_write" };
}
/** A malformed source row fails closed; no month or TTL belongs on this record. */
export function readSourceStop(value: unknown, source: CustomerSource, routeClass?: RouteClass, pid?: string): SourceStop | undefined {
  if (value === undefined) return undefined;
  const v = record(value);
  if (v === undefined || v.source !== source || v.routeClass !== routeClass || v.pid !== pid || typeof v.stopped !== "boolean" || (v.inFlight !== undefined && typeof v.inFlight !== "string") || (v.slots !== undefined && !whole(v.slots)) || (v.promotedFrom !== undefined && typeof v.promotedFrom !== "string") || (v.cause !== undefined && v.cause !== "overage" && v.cause !== "unexpected_write") || (v.stopped && (typeof v.stopId !== "string" || !whole(v.stoppedAt)))) throw new Error("source stop unavailable");
  return v as unknown as SourceStop;
}

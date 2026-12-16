import type { ChargeReceiptV1 } from "./charge-receipt.js";
import { chargeValue } from "./charge-receipt.js";
import { customerSourceOverage } from "./charge-settlement.js";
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
/** Why a stop latched (GATEWAY-LIMIT-1215; rows written before have none): a bill over the call's ceiling, or OpenRouter cache writes on a route admitted with no write price. */
export type SourceStopCause = "overage" | "unexpected_write";
export interface SourceStop {
  routeClass?: RouteClass; pid?: string; source: CustomerSource; stopped: boolean; stopId?: string; stoppedAt?: number; callId?: string; costMicros?: number; heldMicros?: number; inFlight?: string; slots?: number; promotedFrom?: string;
  /** B5-HOLDS: the call's provable worst case (`ReserveInput.ceilingMicros`) its bill passed; absent on a row latched before (or by a call held with no ceiling: its hold was the ceiling). */
  ceilingMicros?: number;
  cause?: SourceStopCause; clearedBy?: string; clearedAt?: number; clearReason?: string;
}
/**
 * B5-HOLDS: the words of a refusal by a PROJECT's stop (`error.limit` "customer_source"). Never the company's monthly limit: no spending limit was reached. A stop no longer ends by itself:
 * it stays until a company owner or admin chooses Continue (the broker's audited `sourcestop.continue`, company-records-route.ts) or an operator clears it.
 */
export const CUSTOMER_SOURCE_STOP_MESSAGE = "A call on your company's own AI account cost more than the most Rovara reserved for it, so Rovara paused this project's use of that account until a company owner or admin chooses Continue. No spending limit was reached.";
/**
 * The words of a refusal by a stop only Rovara's operator clears (`error.limit` "customer_source_held"): an OpenRouter stop (its free-model F5 stop included), an `unexpected_write` stop of either source, or an old
 * COMPANY-WIDE row (the versions before per-project stops, or a rollback `promote` copy, which covers every project). "billed in a way Rovara did not reserve for" is true of every one of them (never "cost more"), and the words never promise a time.
 */
export const CUSTOMER_SOURCE_HELD_MESSAGE = "A call on your company's own AI account was billed in a way Rovara did not reserve for, so Rovara paused this project's use of that account until Rovara's team clears it. No spending limit was reached.";
/** Whether a company owner or admin may Continue past this stop: a project's own row only (an old company-wide row stops every project: operator clear only). */
/**
 * B5-HOLDS (owner, review of #2230): whether a company owner or admin may Continue past this stop. Only a PROJECT's own-Bedrock overage stop (a bill above the call's ceiling; a row latched before causes
 * were kept has none and is an own-Bedrock overage too). Everything else stays operator-clear only, as before: an OpenRouter stop (the free-model F5 stop included), an `unexpected_write` stop of either
 * source, and an old company-wide row (it stops every project).
 */
export const adminContinues = (row: { source: CustomerSource; pid?: string; routeClass?: RouteClass; cause?: SourceStopCause }): boolean => row.source === "bedrock_byo" && row.cause !== "unexpected_write" && row.pid !== undefined && row.routeClass !== undefined;
/** The refusal item of a live stop: `customer_source` (an admin may Continue: `adminContinues`) or `customer_source_held` (the operator clears it), so each is worded for who can end it. */
export const stopItemOf = (row: { source: CustomerSource; pid?: string; routeClass?: RouteClass; cause?: SourceStopCause }): "customer_source" | "customer_source_held" => adminContinues(row) ? "customer_source" : "customer_source_held";
/** True while a row refuses calls. B5-HOLDS: a stop is a stop until it is cleared (no tolerance, no expiry): a bill only latches one when it passed the call's provable worst case. */
export const liveStop = (row: SourceStop | undefined): boolean => row?.stopped === true;
/** What a refusal by a stop carries for the refusal's log line and words (no secret: ids and amounts only). */
export interface SourceStopRefusal { source: CustomerSource; routeClass?: RouteClass; pid?: string; stopId?: string; stoppedAt?: number; costMicros?: number; heldMicros?: number; ceilingMicros?: number; cause?: SourceStopCause }
const STOP_FIGURES = ["routeClass", "pid", "stopId", "stoppedAt", "costMicros", "heldMicros", "ceilingMicros", "cause"] as const;
export const stopRefusalOf = (row: SourceStop): SourceStopRefusal => {
  const out: Record<string, unknown> = { source: row.source };
  for (const key of STOP_FIGURES) if (row[key] !== undefined) out[key] = row[key];
  return out as unknown as SourceStopRefusal;
};
/** B5-HOLDS: a call's ceiling as a record keeps it: only a whole number above the hold it bounds (equal or absent: the hold is the ceiling). Throws on a stored value that is not a whole number (fail closed). */
export function keptCeiling(ceiling: unknown, held: number): number | undefined {
  if (ceiling === undefined) return undefined;
  if (!whole(ceiling)) throw new Error("settlement unavailable");
  return ceiling > held ? ceiling : undefined;
}
/** The first live stop of the rows a call reads (its own project row first), or undefined. */
export const firstLiveStop = (rows: ReadonlyArray<SourceStop | undefined>): SourceStop | undefined => rows.find(row => liveStop(row));
/** `pid` names a project row; without it the old company-wide row of the class (or `legacy`) is cleared. */
export interface ClearSourceStop { iss: string; cid: string; source: CustomerSource; routeClass: ClearRouteClass; pid?: string; expectedStopId: string; actor: string; reason: string }
export function validClear(input: ClearSourceStop): boolean {
  return record(input) !== undefined && typeof input.iss === "string" && input.iss.length > 0 && input.iss.length <= 2048 && COMPANY.test(input.cid) && validCustomerSource(input.source) && (validRouteClass(input.routeClass) || input.routeClass === "legacy") && (input.pid === undefined || (typeof input.pid === "string" && PROJECT.test(input.pid) && input.routeClass !== "legacy")) && typeof input.expectedStopId === "string" && input.expectedStopId.length > 0 && input.expectedStopId.length <= 128 && typeof input.actor === "string" && /^arn:aws(?:-us-gov|-cn)?:iam::[0-9]{12}:user\/[A-Za-z0-9+=,.@_/-]{1,128}$/u.test(input.actor) && typeof input.reason === "string" && input.reason.trim().length > 0 && input.reason.length <= 1000 && ![...input.reason].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
}
/**
 * B5-HOLDS: a company owner's or admin's Continue past one project's stop (company-records-route.ts `sourcestop.continue`). The broker is the only caller: it has checked the person's live role (owner or admin)
 * before it asks, as for a limits save. `by` is that person (the broker's member id, kept in the audit row); `requestId` makes a retry of the same Continue answer the same. Only a project's own-Bedrock overage stop (`adminContinues`): any other stop answers `held`.
 */
export interface ContinueSourceStop { iss: string; cid: string; source: CustomerSource; routeClass: RouteClass; pid: string; expectedStopId: string; by: string; requestId: string }
const CONTINUE_BY = /^[A-Za-z0-9_.:@-]{1,200}$/u;
export const CONTINUE_REQUEST_ID = /^[A-Za-z0-9_.:-]{8,100}$/u;
export function validContinue(input: ContinueSourceStop): boolean {
  return record(input) !== undefined && typeof input.iss === "string" && input.iss.length > 0 && input.iss.length <= 2048 && COMPANY.test(input.cid) && validCustomerSource(input.source) && validRouteClass(input.routeClass)
    && typeof input.pid === "string" && PROJECT.test(input.pid) && typeof input.expectedStopId === "string" && input.expectedStopId.length > 0 && input.expectedStopId.length <= 128
    && typeof input.by === "string" && CONTINUE_BY.test(input.by) && typeof input.requestId === "string" && CONTINUE_REQUEST_ID.test(input.requestId);
}
/** The audit actor of an admin Continue (an operator clear's actor is an IAM user ARN; the two never look alike). */
export const continueActor = (by: string): string => `member:${by}`;
/**
 * What a Continue did: `continued` (cleared now, audit row written), `duplicate` (this requestId already continued this stop), `changed` (not stopped, or another stop id now), `busy` (calls of the project are
 * still settling), `held` (the stop is one only Rovara's operator clears: `adminContinues` is false; nothing was written).
 */
export type ContinueOutcome = "continued" | "duplicate" | "changed" | "busy" | "held";
/** Rollback step: copy one project's live stop to the old company-wide class row (`promoteSourceStop`). */
export interface PromoteSourceStop { iss: string; cid: string; source: CustomerSource; routeClass: RouteClass; pid: string; expectedStopId: string; actor: string; reason: string }
export const validPromote = (input: PromoteSourceStop): boolean => validRouteClass(input.routeClass) && typeof input.pid === "string" && validClear(input);
export function receiptCustomerSource(r: ChargeReceiptV1 | undefined): CustomerSource | undefined {
  return r?.billing !== "external_provider" ? undefined : r.model.provider === "bedrock" ? "bedrock_byo" : r.model.provider === "openrouter" ? "openrouter" : undefined;
}
/**
 * The stop a settled (or corrected) call latches, or undefined. `ceilingMicros` is the call's provable worst case as its hold recorded it (B5-HOLDS, `ReserveInput.ceilingMicros`); absent, the hold itself is
 * the ceiling (an OpenRouter hold, a call whose input could not be bounded, a hold taken by a version before).
 */
export function stoppedBy(r: ChargeReceiptV1 | undefined, now: number, routeClass?: RouteClass, noWriteRoute = false, pid?: string, ceilingMicros?: number): SourceStop | undefined {
  // A call on a model whose price is not known had no worst case to pass: its bill is "over" its one-micro hold every time and a cache write is recorded, never a reason to stop the company.
  if (r?.priceUnknown === true) return undefined;
  const source = receiptCustomerSource(r);
  // A route admitted with the no-write basis (`noWriteRoute`: the row lists no write price) never requests writes: provisional write evidence violates its bound, even when the known debit is
  // below the hold. Reuse the durable overrun stop, so the route is refused afterwards. A priced-write route (no basis) keeps latching only on an overrun.
  const u = r === undefined ? undefined : chargeValue(r.usage);
  const unexpectedWrite = source === "openrouter" && r !== undefined && r.status !== "final" && noWriteRoute && u !== undefined && u.cacheWrite5m + u.cacheWrite1h + u.cacheWriteUnknown > 0;
  const overage = customerSourceOverage(r, ceilingMicros);
  if (source === undefined || (!overage && !unexpectedWrite)) return undefined;
  const held = chargeValue(r!.originalReservationMicros)!;
  return { ...(routeClass === undefined ? {} : { routeClass }), ...(pid === undefined ? {} : { pid }), source, stopped: true, stopId: `${r!.callId}:${r!.revision}`, stoppedAt: now, callId: r!.callId, costMicros: chargeValue(r!.amountMicros)!, heldMicros: held,
    ...(whole(ceilingMicros) && ceilingMicros > held ? { ceilingMicros } : {}), cause: overage ? "overage" : "unexpected_write" };
}
/** A malformed source row fails closed; no month or TTL belongs on this record. */
export function readSourceStop(value: unknown, source: CustomerSource, routeClass?: RouteClass, pid?: string): SourceStop | undefined {
  if (value === undefined) return undefined;
  const v = record(value);
  if (v === undefined || v.source !== source || v.routeClass !== routeClass || v.pid !== pid || typeof v.stopped !== "boolean" || (v.inFlight !== undefined && typeof v.inFlight !== "string") || (v.slots !== undefined && !whole(v.slots)) || (v.promotedFrom !== undefined && typeof v.promotedFrom !== "string") || (v.cause !== undefined && v.cause !== "overage" && v.cause !== "unexpected_write") || (v.ceilingMicros !== undefined && !whole(v.ceilingMicros)) || (v.stopped && (typeof v.stopId !== "string" || !whole(v.stoppedAt)))) throw new Error("source stop unavailable");
  return v as unknown as SourceStop;
}

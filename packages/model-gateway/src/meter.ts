import { adminContinues, continueActor, keptCeiling, firstLiveStop, stopItemOf, validContinue, type ContinueOutcome, type ContinueSourceStop, openRouterRowParts, sideRouteClass, sourceSlotsFull, sourceSlotsUsed, stopRefusalOf, validRouteClass, validCustomerSource, receiptCustomerSource, stoppedBy, validClear, validPromote, type RouteClass, type CustomerSource, type SourceStop, type ClearSourceStop, type PromoteSourceStop, type SourceStopRefusal } from "./source-stop.js";
import { validProvisionalContext, historyOutput, neverConfirmedReceipt, provisionalEstimate, USAGE_WAIT_MS, type ProvisionalContext, type ProvisionalEstimate } from "./provisional.js";
import { chargeValue, chargeReceiptContent, type ApplyChargeResult, type ChargeReceiptV1, type SettleV2 } from "./charge-receipt.js";
import { checkReceiptScope, estimatedReceipt, readSettlementReceipt, receiptIdentity, receiptRevision } from "./charge-settlement.js";
import { comparePosition, pendingPage, type PendingPage, type PendingPosition } from "./pending-page.js";
import { PENDING_RETENTION_DAYS, DAY_MS, CORRECTION_RUN_MS } from "./price-constants.js";
import { CALL_HARD_CEILING_MS } from "./provider.js";
import { hasUsage, validUsage } from "./reported-cost.js";
import type { TokenUsage } from "./usage.js";
import type { PriceKind, PriceOrigin } from "./price.js";
import { priceKey, validEntry, type PriceKey } from "./price-snapshot.js";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { validCaps, type Caps } from "./caps.js";
import { binding, check, latchableCap, latchCap, latches, type CapFailure } from "./limits.js";
import { COMPANY, PERSON, PROJECT, TASK, TASK_TOKEN_SECONDS, record, whole } from "./model-gateway-token.js";
/** The furthest ahead a hold may ask the sweep to wait (ReserveInput.sweepAfter). */
export const SWEEP_AFTER_MAX_MS = 24 * 60 * 60_000;
export interface MeterScope { iss: string; cid: string; pid: string; tid: string; per?: string }
/**
 * `upkeep` (lead 4 L4-E, DEC 254z(2)): the project's monthly row for AI spend whose origin is nightly upkeep. It is an ADDITIONAL row of such a
 * call (the task, person, project and company rows still count it), present only when the call's caps carry `upkeepMonth`, so it can only tighten.
 */
/**
 * `allowance` (AI-ALLOWANCE 1214): the company's ONE-TIME Rovara AI allowance row (`Caps.rovaraAllowance`): no month in its key, never reset. An ADDITIONAL row of a call billed to the company by Rovara of a company with an
 * allowance, so it can only tighten. It is always the agent meter's row, also for a combined meter's hold (learning, answers), so every Rovara AI call of the company draws down one row.
 */
/**
 * `customer_source` (GATEWAY-LIMIT-1215): never a row. It names a refusal by a project's stop on the company's OWN provider account (source-stop.ts): a bill went
 * on the company's own Bedrock over the call's ceiling, so the gateway paused that source for the project's class of route until an owner or admin chooses Continue. It is not a spending limit and is never worded as the company's month.
 * `customer_source_held`: a stop only the operator clears (an OpenRouter stop, an `unexpected_write` stop of either source, or an old company-wide row), so its words name no time (source-stop.ts `adminContinues`).
 */
export type MeterItem = "task" | "person" | "project" | "company" | "upkeep" | "allowance" | "customer_source" | "customer_source_held";
/** The allowance row's key parts after the company (no month: a one-time total). */
export const ALLOWANCE_ROW_PARTS = ["allowance", "rovara_ai"] as const;
/** The two counter rows of a call that names its step (`ReserveInput.step`): the company's month by AI source and by step. They carry no cap, are not rows of `read`, and never refuse a call. */
export type SplitItem = "source" | "step";
/** How a call must fit its limits: see `ReserveInput.fit`. */
export type Fit = "reserve" | "spend-first";
/** The amount a call must still fit under a cap: its whole hold, or one micro for a spend-first call. */
export const fitMicros = (fit: Fit | undefined, estimateMicros: number): number => fit === "spend-first" ? 1 : estimateMicros;
/**
 * LIMIT-001: what a call must still fit under ONE row. A task's own call (`holdTask`) holds the TASK row at the call's whole estimate, own key or not: parallel calls on the customer's key each reserve their bound
 * against the task's limit before they run, so N of them cannot jointly pass it by N-1 calls' room (the unused part is released when the call settles). Every other row, and every call without `holdTask`
 * (the product routes' app-test limit), follows `fitMicros`.
 */
export const fitMicrosFor = (item: MeterItem | SplitItem, fit: Fit | undefined, estimateMicros: number, holdTask = false): number => holdTask && item === "task" ? estimateMicros : fitMicros(fit, estimateMicros);
export interface MeterRow { item: MeterItem | SplitItem; company: string; spentMicros: number; estimatedMicros: number; reservedMicros: number; committed: number; overrun: boolean; provisionalMicros?: number; overrunOwner?: string }
export interface Reservation { readonly id: string; readonly appliedMaxOutputTokens?: number }
/** Which row stopped a call and by how much: the row, and its cap minus what it would hold with this call (negative when it fails). */
export interface CapLimit { item: MeterItem; headroomMicros: number; /** The row's settled spend and its cap: what a spend-first refusal says it went over by. */ spentMicros: number; capMicros: number }
export type ReserveResult = { ok: true; reservation: Reservation } | { ok: false; reason: "cap" | "overrun"; item: MeterItem; held: boolean; /** W-STOP: the row with the least headroom (a cap refusal). */ limit?: CapLimit; /** `customer_source` only: the stop that refused (its log line and words). */ stop?: SourceStopRefusal } | { ok: false; reason: "busy"; overrunInFlight?: true };
/** A refusal by a live stop on the company's own provider account (GATEWAY-LIMIT-1215). */
export const isSourceStopRefusal = (result: ReserveResult | undefined): boolean => result?.ok === false && result.reason === "overrun" && (result.item === "customer_source" || result.item === "customer_source_held");
/**
 * Which refusal a call gets when a live source stop (`stopped`, set aside before the cap rows are read) and the tightest cap failure (`blocked`) meet: a spend failure is a real
 * limit and is named, since the stop's words say no spending limit was reached; a row full only of other calls' holds (temporary) never hides the stop.
 */
/** A refusal to answer at once: any but a live source stop's, which waits for the cap rows (`stopOrLimit`). */
const refusesNow = (result: ReserveResult | undefined): result is ReserveResult => result !== undefined && !isSourceStopRefusal(result);
export const stopOrLimit = (stopped: ReserveResult | undefined, blocked: Extract<ReserveResult, { reason: "cap" | "overrun" }> | undefined): ReserveResult | undefined => blocked !== undefined && (stopped === undefined || !blocked.held) ? blocked : stopped;

export interface ReserveInput {
  /** Up to CUSTOMER_SOURCE_SLOTS calls in flight per company/source/route class/project, with a human-cleared stop per route class. */
  customerSource?: CustomerSource;
  routeClass?: RouteClass;
  scope: MeterScope; caps: Caps; estimateMicros: number; appliedMaxOutputTokens?: number;
  /**
   * B5-HOLDS: the most the call can cost (micro-dollars, at least `estimateMicros`): its text input at one token per UTF-8 byte plus the tool and image allowances and its whole output cap, at the dearest
   * rate it can reach (server.ts `ceilingOf`). Only a customer-paid call whose input is bounded names one; its source stop latches only on a bill above it (charge-settlement.ts `customerSourceOverage`).
   * The hold itself (`estimateMicros`) stays the fair estimate the task's limit is held at. Absent: the hold is the ceiling.
   */
  ceilingMicros?: number;
  /**
   * How the call must fit its limits (OPENROUTER-LIVE PR3). "reserve" (absent): its whole hold must fit under every cap, and a settle that passes a cap latches the row (Rovara's AI, billed by Rovara).
   * "spend-first": the call runs on the customer's OWN provider account; the hold is still taken at the estimate, but the call is refused only when a row is already at or over its cap (one micro must
   * fit), it settles at what it really cost even above the cap, and that settle never sets the sticky `overrun` latch (so raising the limit frees the row at once). Stored on the hold: the settle,
   * the dead-hold sweep, receipt revisions and corrections all follow it.
   */
  fit?: Fit;
  /**
   * The step the call belongs to (the task token's `stp`). A call that names one also adds, in the same transaction as its other rows, to the company's month counters by AI source and by step (`splitNames`),
   * so what a month spent can be shown by source and by step and the parts add up to the company row. Omitted: the call adds to neither (the product routes and eval stages).
   */
  step?: string;
  /** LIMIT-001: the TASK row is held at the call's whole estimate even when `fit` is "spend-first" (see `fitMicrosFor`). Set for an agent task's calls, never for the product routes. */
  holdTask?: true;
  provisional?: ProvisionalContext;
  /** Internal price kind from the admitted guard; absent on legacy chat holds. */
  charge?: { receipt: ChargeReceiptV1; requestFingerprint: string; kind?: PriceKind };
  /** Omit only when usage is bounded by the priced hold. All times are integer seconds. */
  overrun?: { deadlineSeconds: number; tokenExpiresSeconds: number };
  /**
   * A long hold (an eval stage, product-eval.ts): epoch milliseconds before which the open-hold sweep must not close it. At most
   * a day ahead. Omitted: the sweep's usual age applies.
   */
  sweepAfter?: number;
  /**
   * DEC 240b: this call is charged by Rovara to the company (Rovara's AI). Kept on the hold and written onto the call's ledger row
   * when it settles (or is swept), in the same transaction, so every settled Rovara's AI call is exactly one billable line.
   */
  line?: BillLine;
  /**
   * DEC 254zzz41: this hold is a review session's whole ceiling; `jti` names its session item (reviewer-grants.ts) in the markers table. Only the hold sweep reads it: a hold
   * whose gateway task died is then settled at what the session really debited, not at the whole ceiling. Absent: every other hold, as before.
   */
  review?: { jti: string };
  /**
   * GATEWAY-RUN-CHARGES-ROUTE: the run (the task token's `op`) this call belongs to. The hold is then findable by (company, task, run) in the SAME transaction that takes it, so a read
   * of one run's charges (`runCharges`) can never miss a call that holds money. Absent: the hold is not part of any run's record (an eval stage's, the checks').
   */
  run?: { operationId: string };
  /**
   * TE2: a review session's hold (`review`) has no charge receipt (its money is the session's, settled when the session closes). This is the receipt its run's record shows for it: as taken (`awaiting_usage`, the
   * whole ceiling) while the hold is open, and at what the hold settled at once it is closed (`sessionRunReceipt`). It never changes how the hold is held or settled. Only with `review` and `run`, never with `charge`.
   */
  runReceipt?: ChargeReceiptV1;
}
/**
 * One billable line (DEC 240b). `charge` "customer": on the company's bill; "exempt": the operator-named founders' test company
 * (never inferred). The amount is the call's settled cost on the same ledger row (list price, the Bedrock rows, dearest-of).
 */
export interface BillLine { source: "rovara_ai"; charge: "customer" | "exempt"; model: string }
export const BILL_LINE_MODEL = /^[a-z0-9][a-z0-9.:-]{0,119}$/u;
export function validLine(value: unknown): value is BillLine {
  const v = record(value);
  return v !== undefined && Object.keys(v).length === 3 && v.source === "rovara_ai" && (v.charge === "customer" || v.charge === "exempt") && typeof v.model === "string" && BILL_LINE_MODEL.test(v.model);
}
/** A settled call that carries a billable line (InMemoryMeter.billedCalls; the Dynamo ledger row holds the same fields). */
export interface BilledCall extends MeterScope { callKey: string; month: string; line: BillLine; settledMicros: number; estimated: boolean }
export interface Meter {
  /**
   * DEC 228c: true when this meter's holds ALSO count against the agent meter's company row (one combined company monthly cap,
   * `Caps.combinedCompanyMonth`) and share its one-overrun-call-in-flight marker. The product meter must; the agent meter is the
   * partner and leaves it unset.
   */
  readonly combinedCompany?: boolean;
  /**
   * PRODUCT-AI S2 (owner 2026-11-29): false on a meter that combines (shares the overrun marker and the source-stop rows) but does NOT take the
   * agent meter's company ROW, so its spend never counts toward the coding company month. The product meter. Absent or true on a combined meter:
   * the row is taken (learning, answers).
   */
  readonly combinedCompanyRow?: boolean;
  reserve(input: ReserveInput): Promise<ReserveResult>;
  /** Optional negotiated receipt capability; legacy adapters retain settle. */
  settleV2?(input: SettleV2): Promise<void>;
  applyChargeReceipt?(receipt: ChargeReceiptV1): Promise<ApplyChargeResult>;
  settle(reservation: Reservation, actualMicros: number, estimated?: EstimatedSettlement): Promise<void>;
  pendingKeys(limit: number, cursor?: string): Promise<PendingPage<PriceKey>>;
  pendingFor(key: PriceKey, limit: number, cursor?: string): Promise<PendingPage<EstimatedCall>>;
  pendingExpired(now: number, limit: number, cursor?: string): Promise<PendingPage<EstimatedCall>>;
  expire(input: ExpiryInput): Promise<CorrectionResult>;
  /** Complete or fail within signal's remaining time (and at most CORRECTION_RUN_MS).
   * Never acknowledge an unconfirmed transaction as success: return unknown; retries use status=pending. */
  correct(input: CorrectionInput): Promise<CorrectionResult>;
  /** The rows this call's scope counts on, this month. `upkeep: true` adds the project's upkeep row (zero when it has none yet). */
  read(scope: MeterScope, options?: { upkeep?: true; allowance?: true }): Promise<readonly MeterRow[]>;
  /**
   * GATEWAY-RUN-CHARGES-ROUTE: every call held for one run (`ReserveInput.run`) of one task of one company, as the gateway's own charge receipts. `{ found: false }` only when no call was ever held for the
   * run. Throws when any part does not read (a call with no receipt, a record of another company, task or run, too many calls): a figure is never built from part of a run.
   */
  runCharges?(scope: RunScope, operationId: string): Promise<RunChargesRead>;
}
export interface RunScope { iss: string; cid: string; tid: string }
/** `complete`: no call of the run holds an open reservation. `receipts` has one (the latest revision) per call, an open call's as the hold wrote it (`awaiting_usage`). */
/** `found: false` carries `indexedSince` (TE3): since then every hold of a run is indexed under it in the hold's own transaction, so "no record" of a run is proof that no call of it was held after that time. */
export type RunChargesRead = { found: false; indexedSince?: number } | { found: true; complete: boolean; receipts: ChargeReceiptV1[]; indexedSince: number; startedBeforeIndex: boolean };
/**
 * Indexing of a run's holds began at `indexedSince` (epoch ms; a per-environment marker, dynamo-meter.ts `markRunIndex`). A run whose calls from before then are not in the index, so a run whose EARLIEST indexed call is
 * at or before `indexedSince` plus this much (one call's longest life, CALL_HARD_CEILING_MS, and the sweep's quarter hour; it also covers serving tasks of the older version still draining) may have spent more than it shows:
 * it is read as `startedBeforeIndex`, never as complete. A run that began earlier and made its first indexed call later is the reader's to catch: it compares the operation's own start with `indexedSince`.
 */
export const RUN_INDEX_GRACE_MS = CALL_HARD_CEILING_MS + 15 * 60_000;
export const startedBeforeIndex = (earliestCallAt: number, indexedSince: number): boolean => earliestCallAt <= indexedSince + RUN_INDEX_GRACE_MS;
/** The most calls one run's read serves; a run with more is unreadable (a 503), never a partial figure. */
export const RUN_CALLS_MAX = 500;
const RUN_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
/** The run's calls are found under this key prefix (the meter table's `RUN#<json [task, run]>#<call id>` items; the last character is "#", the range's end is the same text with "$"). */
export const runKeyPrefix = (taskId: string, operationId: string): string => `RUN#${JSON.stringify([taskId, operationId])}#`;
export const validRunScope = (scope: unknown, operationId: unknown): scope is RunScope => {
  const s = record(scope);
  return s !== undefined && typeof s.iss === "string" && s.iss.length > 0 && s.iss.length <= 2048 && typeof s.cid === "string" && COMPANY.test(s.cid) && typeof s.tid === "string" && TASK.test(s.tid) && typeof operationId === "string" && RUN_UUID.test(operationId);
};
/** One call's receipt must be this run's own (company, task, run, call): anything else makes the whole read unreadable. */
/**
 * A run that was found but whose record cannot be read whole (a call with no receipt, a receipt that does not read or is not the run's, too many calls). Only this is `run_unreadable`; a store's
 * throttle or fault is a plain throw, which the route answers `unavailable`, so a reader keeps waiting instead of booking the worst case on a passing fault (TE3 review, Low-1).
 */
export class RunUnreadableError extends Error {
  constructor() { super("run charges unavailable"); this.name = "RunUnreadableError"; }
}
/** Runs a pure read of stored run data; any throw from it is the run's own record not reading (RunUnreadableError), never a store fault. */
export function readRunRecord<T>(read: () => T): T {
  try { return read(); } catch { throw new RunUnreadableError(); }
}
export function checkRunReceipt(r: ChargeReceiptV1, scope: RunScope, operationId: string, callId: string): ChargeReceiptV1 {
  if (r.issuer !== scope.iss || r.companyId !== scope.cid || r.taskId !== scope.tid || r.operationId !== operationId || r.callId !== callId) throw new RunUnreadableError();
  return r;
}
export interface EstimatedSettlement { provider: string; model: string; kind: PriceKind; usage?: TokenUsage; settledAt: number; priceVersion?: number }
export interface EstimatedCall extends MeterScope {
  callKey: string; month: string; provider: string; model: string; kind: PriceKind; usage: TokenUsage;
  estimateBasis?: ProvisionalEstimate["estimateBasis"]; outputEstimateBasis?: ProvisionalEstimate["outputEstimateBasis"]; estimateStatus?: "estimated"; neverConfirmed?: true;
  chargeStatus?: "estimated" | "awaiting_usage"; /** A charge receipt owns this call's money (revisions arrive through `applyChargeReceipt`); a price correction never changes it. */ receipted?: true; unresolvedAt?: number; settledMicros: number; status: "pending" | "corrected" | "expired"; settledAt: number;
  priceVersion?: number; capExceeded?: true; correctedFrom?: number; correctedTo?: number; deltaMicros?: number; correctedAt?: number; expiredAt?: number; runId?: string; priceSource?: PriceOrigin;
}
export interface ExpiryInput { callKey: string; runId: string; now: number; signal?: AbortSignal }
export interface CorrectionInput extends ExpiryInput { realMicros: number; caps: Caps; priceSource: PriceOrigin; priceVersion?: number; estimated?: boolean }
export type CorrectionResult = { status: "corrected"; deltaMicros: number; capExceeded?: true } | { status: "already" | "missing" | "expired" | "busy" | "unknown" };
export function costView(rows: readonly MeterRow[]): Array<{ item: MeterRow["item"]; spentMicros: number; estimated: boolean }> {
  return rows.map((row) => ({ item: row.item, spentMicros: row.spentMicros, estimated: row.estimatedMicros > 0 }));
}
/**
 * The cap a correction holds one stored row to: the corrections' caps for the rows they carry, the combined company cap for the partner's company row, and the cap stored with the hold for the rows the corrections' caps cannot know
 * (they carry no origin and no bill line): the upkeep row and the one-time Rovara AI allowance row. Both meters use it.
 */
export function correctionCapOf(target: { item: MeterItem | SplitItem; cap?: number | undefined; combined?: true }, caps: Caps): number | undefined {
  if (target.item === "allowance") return caps.rovaraAllowance ?? target.cap;
  if (target.combined === true) return caps.combinedCompanyMonth;
  if (target.item === "upkeep") return caps.upkeepMonth ?? target.cap;
  const ordinary: Partial<Record<MeterItem | SplitItem, number | undefined>> = { task: caps.task, person: caps.personMonth, project: caps.projectMonth, company: caps.companyMonth };
  return ordinary[target.item];
}
/** `combined`: the partner (agent) meter's company row, the one combined company monthly cap (DEC 228c). */
interface Target { key: string; item: MeterItem; cap: number | undefined; combined?: true }
interface Open { fit?: Fit; routeClass?: RouteClass; customerSource?: CustomerSource; ceiling: number | undefined; provisional?: ProvisionalContext; charge?: ReserveInput["charge"]; runReceipt?: ChargeReceiptV1 | undefined; month: string; appliedMaxOutputTokens?: number; scope: MeterScope; estimate: number; targets: Target[]; line?: BillLine }
function validScope(value: unknown): value is MeterScope {
  const s = record(value);
  return s !== undefined && typeof s.iss === "string" && s.iss.length > 0 && s.iss.length <= 2048 && typeof s.cid === "string" && COMPANY.test(s.cid) && typeof s.pid === "string" && PROJECT.test(s.pid) && typeof s.tid === "string" && TASK.test(s.tid) && (s.per === undefined || (typeof s.per === "string" && PERSON.test(s.per)));
}
function targets(scope: MeterScope, caps: Caps, month: string, combined = false, partnered = combined): Target[] {
  const key = (kind: MeterItem, ...parts: string[]) => JSON.stringify([scope.iss, scope.cid, kind, ...parts]);
  return [
    { key: key("task", scope.tid), item: "task", cap: caps.task },
    ...(scope.per === undefined ? [] : [{ key: key("person", scope.per, month), item: "person" as const, cap: caps.personMonth }]),
    { key: key("project", scope.pid, month), item: "project", cap: caps.projectMonth },
    ...(caps.upkeepMonth === undefined ? [] : [{ key: key("upkeep", scope.pid, month), item: "upkeep" as const, cap: caps.upkeepMonth }]),
    { key: key("company", month), item: "company", cap: caps.companyMonth },
    // The same key as the partner's own company row: the partner's map holds it.
    ...(combined ? [{ key: key("company", month), item: "company" as const, cap: caps.combinedCompanyMonth, combined: true as const }] : []),
    // The one-time Rovara AI allowance: the agent meter's row whatever meter holds the call (`partnered`: this meter combines with the agent meter, so the partner's map holds it).
    ...(caps.rovaraAllowance === undefined ? [] : [{ key: key(...ALLOWANCE_ROW_PARTS), item: "allowance" as const, cap: caps.rovaraAllowance, ...(partnered ? { combined: true as const } : {}) }]),
  ];
}
export interface InMemoryMeterOptions {
  /** When indexing of runs began (RunChargesRead.indexedSince). Default: when this meter was made. */
  runIndexSince?: number;
  /** DEC 228c: the agent meter whose company row and overrun marker this (product) meter's holds also take. */
  combineCompanyWith?: InMemoryMeter;
  /** PRODUCT-AI S2: false = combine (overrun marker, source stops) but take no company ROW of the partner (Meter.combinedCompanyRow). Default true. */
  combinedCompanyRow?: false;
}
/** The shape checks both meters make before taking a hold (the clock-dependent `sweepAfter` and the receipt cross-checks stay with each meter). */
export function validReserveShape(input: ReserveInput): boolean {
  if (record(input) === undefined || !validScope(input.scope) || !validCaps(input.caps) || !whole(input.estimateMicros)) return false;
  if (input.routeClass !== undefined && !validRouteClass(input.routeClass)) return false;
  if (input.customerSource !== undefined && !validCustomerSource(input.customerSource)) return false;
  if (input.appliedMaxOutputTokens !== undefined && (!whole(input.appliedMaxOutputTokens) || input.appliedMaxOutputTokens < 1)) return false;
  // B5-HOLDS: a ceiling is never below the hold it bounds.
  if (input.ceilingMicros !== undefined && (!whole(input.ceilingMicros) || input.ceilingMicros < input.estimateMicros)) return false;
  return input.fit === undefined || input.fit === "reserve" || input.fit === "spend-first";
}
/** The optional parts of a hold: its provisional context, billable line, review session and run. */
export function validReserveParts(input: ReserveInput): boolean {
  if (input.provisional !== undefined && !validProvisionalContext(input.provisional)) return false;
  if (input.line !== undefined && !validLine(input.line)) return false;
  if (input.step !== undefined && !STEP_NAME.test(input.step)) return false;
  if (input.review !== undefined && !(typeof input.review.jti === "string" && /^[0-9a-f-]{36}$/u.test(input.review.jti))) return false;
  if (input.runReceipt !== undefined && (input.charge !== undefined || input.review === undefined || input.run === undefined || record(input.runReceipt)?.operationId !== input.run.operationId)) return false;
  return input.run === undefined || (validRunScope(input.scope, input.run.operationId) && (input.charge === undefined || input.charge.receipt.operationId === input.run.operationId));
}
/** The id a hold is taken under: its charge receipt's call, else its run receipt's (TE2), else a fresh one. */
export const holdIdOf = (input: ReserveInput): string => input.charge?.receipt.callId ?? input.runReceipt?.callId ?? randomUUID();
/** TE2: whether a hold's run receipt is refused (its id is already held, or it is not the hold's own as taken: `checkRunReceiptTemplate`). No run receipt: not refused. */
export function runReceiptRefused(input: ReserveInput, scope: MeterScope, id: string, estimate: number, month: string, inUse = false): boolean {
  if (input.runReceipt === undefined) return false;
  if (inUse) return true;
  try { checkRunReceiptTemplate(input.runReceipt, scope, id, estimate, month); return false; } catch { return true; }
}
/** TE2: a review session hold's run receipt as taken: this hold's own (scope, id, the hold's amount, this month), awaiting its usage. Throws otherwise. */
export function checkRunReceiptTemplate(input: unknown, scope: MeterScope, id: string, estimate: number, month: string): ChargeReceiptV1 {
  const r = readSettlementReceipt(input);
  checkReceiptScope(r, scope, id, estimate, month);
  if (r.status !== "awaiting_usage" || !/^[0-9a-f-]{36}$/u.test(id)) throw new Error("charge receipt scope mismatch");
  return r;
}
/**
 * TE2: what the run's record shows for a CLOSED review session hold: its receipt at what the gateway settled the hold at (what the session debited, never above its ceiling), marked an estimate (`legacy_unknown`: no usage
 * is kept for a session). The ledger's own row for the call is the same figure.
 */
export function sessionRunReceipt(template: ChargeReceiptV1, settledMicros: number, settledAt: number): ChargeReceiptV1 {
  return { ...structuredClone(template), status: "estimated", reason: "legacy_unknown", amountMicros: { state: "available", value: settledMicros }, recordedAt: new Date(settledAt).toISOString() };
}
export const STEP_NAME = /^[a-z][a-z0-9_-]{0,63}$/u;
/** A month counter row's sort key (`ROW#[dim, month, name]`) and the prefix that lists every name of one dimension in one month (names are made of characters below "~"). */
export const splitRowSk = (dim: SplitItem, month: string, name: string): string => `ROW#${JSON.stringify([dim, month, name])}`;
export const splitRowRange = (dim: SplitItem, month: string): readonly [string, string] => { const low = `ROW#${JSON.stringify([dim, month]).slice(0, -1)},`; return [low, `${low}~`]; };
/** The names a hold's two counter rows carry: its AI source (the receipt's source kind and provider, `unknown` with no receipt) and its step; undefined when the call names no step. */
export function splitNames(input: Pick<ReserveInput, "step" | "charge">): { source: string; step: string } | undefined {
  if (input.step === undefined) return undefined;
  const s = input.charge?.receipt.source;
  return { source: s === undefined ? "unknown" : `${s.kind}:${s.provider}`.toLowerCase().replace(/[^a-z0-9_.:-]/gu, "_").slice(0, 96), step: input.step };
}
/** A source row's count of calls in flight after `by` more (BYO-SLOTS-1209). */
const slotsAfter = (row: SourceStop | undefined, by: 1 | -1): number => Math.max(0, (row?.slots ?? 0) + by);
/** The row with one slot given back: an older gateway's `inFlight` id when it is this call's, else one off the count (never below zero). */
function releasedBy(row: SourceStop, id: string): SourceStop {
  if (row.inFlight !== id) return { ...row, slots: slotsAfter(row, -1) };
  const next = { ...row }; delete next.inFlight; return next;
}
/** Conditional transaction fake: no await between checking all rows and writing all rows. Conflict hook writes nothing. */
export class InMemoryMeter implements Meter {
  readonly #sourceStops = new Map<string, SourceStop>();
  get #stops(): Map<string, SourceStop> { return this.#partner === undefined ? this.#sourceStops : this.#partner.#sourceStops; }
  #sourceKey(iss: string, cid: string, source: CustomerSource, routeClass?: RouteClass, pid?: string): string { return JSON.stringify([iss, cid, source, routeClass ?? "legacy", ...(pid === undefined ? [] : [pid])]); }
  async sourceStop(iss: string, cid: string, source: CustomerSource, routeClass?: RouteClass, pid?: string): Promise<SourceStop | undefined> { const row = this.#stops.get(this.#sourceKey(iss, cid, source, routeClass, pid)); return row === undefined ? undefined : { ...row }; }
  async projectSourceStops(iss: string, cid: string): Promise<SourceStop[]> { return [...this.#stops.entries()].filter(([key, row]) => row.pid !== undefined && (JSON.parse(key) as string[]).slice(0, 2).join() === [iss, cid].join()).map(([, row]) => ({ ...row })); }

  async clearSourceStop(input: ClearSourceStop): Promise<boolean> {
    if (!validClear(input)) throw new Error("operator clear refused");
    const key = this.#sourceKey(input.iss, input.cid, input.source, input.routeClass === "legacy" ? undefined : input.routeClass, input.pid), row = this.#stops.get(key);
    if (row?.stopped !== true || row.stopId !== input.expectedStopId || sourceSlotsUsed(row) || (input.pid === undefined && sourceSlotsUsed(this.#stops.get(this.#sourceKey(input.iss, input.cid, input.source))))) return false;
    this.#stops.set(key, { ...row, stopped: false, clearedBy: input.actor, clearedAt: this.now(), clearReason: input.reason }); return true;
  }
  async promoteSourceStop(input: PromoteSourceStop): Promise<boolean> {
    if (!validPromote(input)) throw new Error("operator promote refused");
    const mine = this.#stops.get(this.#sourceKey(input.iss, input.cid, input.source, input.routeClass, input.pid)), key = this.#sourceKey(input.iss, input.cid, input.source, input.routeClass);
    if (mine?.stopped !== true || mine.stopId !== input.expectedStopId || this.#stops.get(key)?.stopped === true) return false;
    // The stop itself, not the project's slot or its clear history.
    const copy: SourceStop = { source: mine.source, ...(mine.routeClass === undefined ? {} : { routeClass: mine.routeClass }), stopped: true, ...(mine.stopId === undefined ? {} : { stopId: mine.stopId }), ...(mine.stoppedAt === undefined ? {} : { stoppedAt: mine.stoppedAt }), ...(mine.callId === undefined ? {} : { callId: mine.callId }), ...(mine.costMicros === undefined ? {} : { costMicros: mine.costMicros }), ...(mine.heldMicros === undefined ? {} : { heldMicros: mine.heldMicros }), ...(mine.cause === undefined ? {} : { cause: mine.cause }), promotedFrom: input.pid };
    this.#stops.set(key, { ...this.#stops.get(key), ...copy }); return true;
  }
  async continueSourceStop(input: ContinueSourceStop): Promise<ContinueOutcome> {
    if (!validContinue(input)) throw new Error("continue refused");
    const key = this.#sourceKey(input.iss, input.cid, input.source, input.routeClass, input.pid), row = this.#stops.get(key), actor = continueActor(input.by);
    const audit = JSON.stringify([input.iss, input.cid, input.source, input.routeClass, input.pid, input.expectedStopId]), done = this.#continued.get(audit);
    if (done !== undefined) return done.requestId === input.requestId && done.actor === actor ? "duplicate" : "changed";
    if (row?.stopped !== true || row.stopId !== input.expectedStopId) return "changed";
    if (!adminContinues(row)) return "held";
    if (sourceSlotsUsed(row)) return "busy";
    const at = this.now();
    this.#stops.set(key, { ...row, stopped: false, clearedBy: actor, clearedAt: at, clearReason: "admin_continue" });
    this.#continued.set(audit, { actor, requestId: input.requestId, at, stop: { ...row } });
    return "continued";
  }
  /** The audit rows of admin Continues (the Dynamo meter's `SOURCESTOPCLEAR#` Ledger items), by JSON [iss, cid, source, class, pid, stop id]. */
  continueAudit(): Array<{ key: string; actor: string; requestId: string; at: number; stop: SourceStop }> { return [...this.#continued.entries()].map(([key, value]) => ({ key, ...value, stop: { ...value.stop } })); }
  readonly #continued = new Map<string, { actor: string; requestId: string; at: number; stop: SourceStop }>();
  #latch(receipt: ChargeReceiptV1 | undefined, routeClass?: RouteClass, noWriteRoute = false, owner?: string, ceiling?: number): void { const pid = routeClass === undefined ? undefined : owner; const stop = stoppedBy(receipt, this.now(), routeClass, noWriteRoute, pid, ceiling); if (stop !== undefined) { const key = this.#sourceKey(receipt!.issuer, receipt!.companyId, stop.source, routeClass, pid); this.#stops.set(key, { ...this.#stops.get(key), ...stop }); } }
  readonly #rows = new Map<string, MeterRow>();
  readonly #open = new Map<string, Open>();
  readonly #ledger = new Map<string, { call: EstimatedCall; targets: Target[]; fit?: Fit }>();
  readonly #pending = new Map<string, string[]>();
  readonly #keyOrder: string[] = [];
  readonly #expiryOrder: string[] = [];
  readonly #ownInFlight = new Map<string, { owner: string; expiresSeconds: number }>();
  readonly #partner: InMemoryMeter | undefined;
  readonly #takesPartnerRow: boolean;
  readonly #receipts = new Map<string, { fit?: Fit; routeClass?: RouteClass; ceiling: number | undefined; receipt: ChargeReceiptV1; kind: PriceKind; targets: Target[]; amount: number; held: boolean; cutoffAt?: number; provisional?: ProvisionalEstimate; neverConfirmed?: true }>();
  readonly #adjustments = new Map<string, { receipt: ChargeReceiptV1; deltaMicros: number }>();
  readonly #billed = new Map<string, BilledCall>();
  /** GATEWAY-RUN-CHARGES-ROUTE: the calls held for each run, by JSON [iss, cid, task, run] (the Dynamo meter's `RUN#` items). */
  readonly #runs = new Map<string, { ids: string[]; first: number }>();
  /** TE2: the run receipts of closed review session holds (`sessionRunReceipt`), by call key. */
  readonly #sessionReceipts = new Map<string, ChargeReceiptV1>();
  readonly #runIndexSince: number;
  constructor(private readonly now: () => number = Date.now, private readonly conflict: () => boolean = () => false, private readonly beforeWrite: (operation: "settle" | "correct" | "expire", rows?: MeterRow[]) => void | Promise<void> = () => undefined, options: InMemoryMeterOptions = {}) {
    if (options.combineCompanyWith !== undefined && (options.combineCompanyWith === this || options.combineCompanyWith.#partner !== undefined)) throw new Error("meter unavailable");
    this.#partner = options.combineCompanyWith;
    this.#takesPartnerRow = options.combinedCompanyRow !== false;
    this.#runIndexSince = options.runIndexSince ?? this.now();
  }
  get combinedCompany(): boolean { return this.#partner !== undefined; }
  get combinedCompanyRow(): boolean { return this.#partner !== undefined && this.#takesPartnerRow; }
  /** One overrun-capable call in flight per project across BOTH meters when combined. */
  get #inFlight(): Map<string, { owner: string; expiresSeconds: number }> { return this.#partner === undefined ? this.#ownInFlight : this.#partner.#ownInFlight; }
  #month(): string { return new Date(this.now()).toISOString().slice(0, 7); }
  #store(target: Target): Map<string, MeterRow> { return target.combined === true && this.#partner !== undefined ? this.#partner.#rows : this.#rows; }
  #row(target: Target, scope: MeterScope): MeterRow { return this.#store(target).get(target.key) ?? { item: target.item, company: scope.cid, spentMicros: 0, estimatedMicros: 0, reservedMicros: 0, committed: 0, overrun: false }; }
  /** The project's own row (`mine`), then the company-wide rows of the versions before (read-only: a stop there still stops every project, a slot there is still taken). */
  #stopRefusal(scope: MeterScope, source: CustomerSource, routeClass: RouteClass | undefined, mine: SourceStop | undefined): ReserveResult | undefined {
    const legacy = this.#stops.get(this.#sourceKey(scope.iss, scope.cid, source)), legacyClass = this.#stops.get(this.#sourceKey(scope.iss, scope.cid, source, routeClass));
    // A side call (answers, learning) is also refused by the project's agent stop and the old company-wide agent row (GATEWAY-LIMIT-1215: never looser than before, when it was class `agent`).
    const agent = sideRouteClass(routeClass) ? [this.#stops.get(this.#sourceKey(scope.iss, scope.cid, source, "agent", scope.pid)), this.#stops.get(this.#sourceKey(scope.iss, scope.cid, source, "agent"))] : [];
    const stop = firstLiveStop([mine, ...agent, legacyClass, legacy]);
    if (stop !== undefined) return { ok: false, reason: "overrun", item: stopItemOf(stop), held: false, stop: stopRefusalOf(stop) };
    return sourceSlotsFull(legacy) || sourceSlotsFull(mine) ? { ok: false, reason: "busy", overrunInFlight: true } : undefined;
  }
  async reserve(input: ReserveInput): Promise<ReserveResult> {
    if (!validReserveShape(input) || !validReserveParts(input)) return { ok: false, reason: "busy" };
    const { scope, caps, estimateMicros } = input;
    const customerSource = input.customerSource ?? receiptCustomerSource(input.charge?.receipt);
    if (customerSource !== undefined && (!validRouteClass(input.routeClass) || !validCustomerSource(customerSource) || (input.charge !== undefined && receiptCustomerSource(input.charge.receipt) !== customerSource))) return { ok: false, reason: "busy" };
    if (input.sweepAfter !== undefined && (!whole(input.sweepAfter) || input.sweepAfter > this.now() + SWEEP_AFTER_MAX_MS)) return { ok: false, reason: "busy" };
    // Fail closed: a combined meter without the combined company cap holds nothing.
    if (this.combinedCompanyRow && caps.combinedCompanyMonth === undefined) return { ok: false, reason: "busy" };
    const clock = Math.floor(this.now() / 1000);
    let expiresSeconds: number | undefined;
    if (input.overrun !== undefined) {
      const marker = record(input.overrun);
      if (marker === undefined || !whole(marker.deadlineSeconds) || !whole(marker.tokenExpiresSeconds)) return { ok: false, reason: "busy" };
      expiresSeconds = Math.min(marker.deadlineSeconds, marker.tokenExpiresSeconds, clock + TASK_TOKEN_SECONDS);
      if (expiresSeconds <= clock) return { ok: false, reason: "busy" };
    }
    const companyKey = JSON.stringify([scope.iss, scope.cid, scope.pid]);
    const month = this.#month();
    if (input.charge !== undefined) {
      try { const r = readSettlementReceipt(input.charge.receipt); checkReceiptScope(r, scope, r.callId, estimateMicros, month); if (r.status !== "awaiting_usage" || !/^[0-9a-f-]{36}$/u.test(r.callId) || !/^[a-f0-9]{64}$/u.test(input.charge.requestFingerprint) || this.#open.has(r.callId)) return { ok: false, reason: "busy" }; } catch { return { ok: false, reason: "busy" }; }
    }
    const id = holdIdOf(input);
    if (runReceiptRefused(input, scope, id, estimateMicros, month, this.#open.has(id))) return { ok: false, reason: "busy" };
    const items = targets(scope, caps, month, this.combinedCompanyRow, this.combinedCompany);
    // Existing spend-row kind, reserved non-task key: source quarantine survives month/task changes.
    // Review clears this row's sticky overrun explicitly; key rotation does not clear it.
    if (input.charge?.receipt.model.provider === "openrouter") items.push({ key: JSON.stringify([scope.iss, scope.cid, ...openRouterRowParts(input.routeClass, scope.pid, input.charge.receipt.source.id)]), item: "task", cap: undefined });
    for (let attempt = 0; attempt < 3; attempt++) {
      if (this.conflict()) continue;
      const sourceKey = customerSource === undefined ? undefined : this.#sourceKey(scope.iss, scope.cid, customerSource, input.routeClass, scope.pid);
      const sourceStop = sourceKey === undefined ? undefined : this.#stops.get(sourceKey);
      const refused = customerSource === undefined ? undefined : this.#stopRefusal(scope, customerSource, input.routeClass, sourceStop);
      // A live source stop refuses, but a spending limit the call ALSO fails on is named first (`stopOrLimit`): the stop's words say no spending limit was reached, so they never hide one.
      if (refusesNow(refused)) return refused;
      const failures: CapFailure[] = [];
      for (const target of items) {
        const row = this.#row(target, scope);
        if (row.company !== scope.cid) return { ok: false, reason: "busy" };
        if (row.overrun) return { ok: false, reason: "overrun", item: target.item, held: false };
        const failed = check(target.item, target.cap, row, fitMicrosFor(target.item, input.fit, estimateMicros, input.holdTask === true));
        if (failed === "busy") return { ok: false, reason: "busy" };
        if (failed !== undefined) failures.push(failed);
      }
      // A permanent (spend) refusal takes precedence over a temporary hold on another item, and the tightest of them is named.
      const blocked = stopOrLimit(refused, binding(failures));
      if (blocked !== undefined) return blocked;
      const marker = this.#inFlight.get(companyKey);
      // Expiry frees ONLY the concurrency marker. Open reservations and their rows stay.
      if (marker !== undefined && marker.expiresSeconds <= clock) this.#inFlight.delete(companyKey);
      if (expiresSeconds !== undefined && this.#inFlight.has(companyKey)) return { ok: false, reason: "busy", overrunInFlight: true };
      const reservation = Object.freeze({ id, ...(input.appliedMaxOutputTokens === undefined ? {} : { appliedMaxOutputTokens: input.appliedMaxOutputTokens }) });
      for (const target of items) { const row = this.#row(target, scope); this.#store(target).set(target.key, { ...row, reservedMicros: row.reservedMicros + estimateMicros, committed: row.committed + estimateMicros }); }
      if (expiresSeconds !== undefined) this.#inFlight.set(companyKey, { owner: reservation.id, expiresSeconds });
      if (input.run !== undefined) { const runKey = JSON.stringify([scope.iss, scope.cid, scope.tid, input.run.operationId]); const at = this.#runs.get(runKey); this.#runs.set(runKey, { ids: [...(at?.ids ?? []), reservation.id], first: at?.first ?? this.now() }); }
      if (customerSource !== undefined && sourceKey !== undefined) this.#stops.set(sourceKey, { source: customerSource, ...(input.routeClass === undefined ? {} : { routeClass: input.routeClass }), pid: scope.pid, stopped: false, ...sourceStop, slots: slotsAfter(sourceStop, 1) });
      this.#open.set(reservation.id, { ceiling: keptCeiling(input.ceilingMicros, estimateMicros), ...(input.fit === "spend-first" ? { fit: input.fit } : {}), ...(input.routeClass === undefined ? {} : { routeClass: input.routeClass }), ...(customerSource === undefined ? {} : { customerSource }), ...(input.provisional === undefined ? {} : { provisional: structuredClone(input.provisional) }), ...(input.charge === undefined ? {} : { charge: structuredClone(input.charge) }), runReceipt: input.runReceipt, month, ...(input.appliedMaxOutputTokens === undefined ? {} : { appliedMaxOutputTokens: input.appliedMaxOutputTokens }), scope: { ...scope }, estimate: estimateMicros, targets: items, ...(input.line === undefined ? {} : { line: { ...input.line } }) });
      return { ok: true, reservation };
    }
    return { ok: false, reason: "busy" };
  }
  async settle(reservation: Reservation, actualMicros: number, estimated?: EstimatedSettlement, receipt?: ChargeReceiptV1, provisional?: ProvisionalEstimate, noWriteRoute = false): Promise<void> {
    if (record(reservation) === undefined || typeof reservation.id !== "string") throw new Error("settlement unavailable");
    await this.beforeWrite("settle");
    const open = this.#open.get(reservation.id);
    if (open === undefined) return; // Already closed; ledger and rows stay untouched.
    if (!whole(actualMicros)) throw new Error("settlement unavailable");
    if (open.charge !== undefined && receipt === undefined) throw new Error("charge receipt required");
    if (receipt !== undefined) { checkReceiptScope(receipt, open.scope, reservation.id, open.estimate, open.month); if (open.charge !== undefined && receiptIdentity(open.charge.receipt) !== receiptIdentity(receipt)) throw new Error("charge identity changed"); }
    if (estimated !== undefined && (!validEntry({ ...estimated, inputMicrosPerMTok: 1, outputMicrosPerMTok: 1 }) || !whole(estimated.settledAt) || (estimated.priceVersion !== undefined && !whole(estimated.priceVersion)) || (estimated.usage !== undefined && !validUsage(estimated.usage)) || (actualMicros < 1 && provisional === undefined))) throw new Error("settlement unavailable");
    const held = provisional !== undefined;
    const extraEstimated = held || estimated === undefined ? 0 : actualMicros;
    const spend = held ? 0 : actualMicros;
    const release = open.estimate - (held ? actualMicros : 0);
    // All validation, ledger insertion and row writes below are one synchronous transaction.
    for (const t of open.targets) {
      const row = this.#row(t, open.scope);
      if (![row.committed - open.estimate + actualMicros, row.spentMicros + spend, row.estimatedMicros + extraEstimated].every(whole) || row.reservedMicros < open.estimate) throw new Error("settlement unavailable");
    }
    for (const target of open.targets) {
      const row = this.#row(target, open.scope); const spentMicros = row.spentMicros + spend;
      // A spend-first hold records the true bill above the cap and never latches: the next call is stopped by the one-micro fit, and a raised limit frees the row.
      const latched = latches(open.fit, latchableCap(target.item, target.cap), row.spentMicros, spentMicros, row.overrun);
      this.#store(target).set(target.key, { ...row, ...(target.item === "company" && held ? { provisionalMicros: (row.provisionalMicros ?? 0) + actualMicros } : {}), spentMicros, estimatedMicros: row.estimatedMicros + extraEstimated, reservedMicros: row.reservedMicros - release, committed: row.committed - open.estimate + actualMicros, overrun: row.overrun || latched, ...(latched ? { overrunOwner: estimated !== undefined && (!row.overrun || row.overrunOwner === JSON.stringify([open.scope.iss, open.scope.cid, reservation.id])) ? JSON.stringify([open.scope.iss, open.scope.cid, reservation.id]) : "" } : {}) });
    }
    this.#keepSessionReceipt(open, reservation.id, actualMicros, receipt);
    if (open.line !== undefined) {
      const callKey = JSON.stringify([open.scope.iss, open.scope.cid, reservation.id]);
      this.#billed.set(callKey, { ...open.scope, callKey, month: open.month, line: { ...open.line }, settledMicros: actualMicros, estimated: estimated !== undefined });
    }
    if (estimated !== undefined) {
      const callKey = JSON.stringify([open.scope.iss, open.scope.cid, reservation.id]);
      const call: EstimatedCall = { ...(provisional === undefined ? {} : { estimateBasis: provisional.estimateBasis, outputEstimateBasis: provisional.outputEstimateBasis, estimateStatus: "estimated" }), ...(receipt?.neverConfirmed === true ? { neverConfirmed: true as const } : {}), ...open.scope, callKey, month: open.month, provider: estimated.provider, model: estimated.model, kind: estimated.kind, usage: { ...(estimated.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }) }, chargeStatus: estimated.usage === undefined || !hasUsage(estimated.usage) ? "awaiting_usage" : "estimated", settledAt: estimated.settledAt, settledMicros: actualMicros, ...(estimated.priceVersion === undefined ? {} : { priceVersion: estimated.priceVersion }), status: "pending" };
      this.#ledger.set(callKey, { call, targets: open.targets.map((t) => ({ ...t })), ...(open.fit === "spend-first" ? { fit: open.fit } : {}) });
      this.#insertPending(call);
    }
    if (receipt !== undefined) {
      const callKey = JSON.stringify([receipt.issuer, receipt.companyId, receipt.callId]);
      this.#receipts.set(callKey, { ceiling: open.ceiling, ...(open.fit === "spend-first" ? { fit: open.fit } : {}), ...(open.routeClass === undefined ? {} : { routeClass: open.routeClass }), receipt: structuredClone(receipt), kind: open.charge?.kind ?? estimated?.kind ?? "chat", targets: open.targets, amount: actualMicros, held, ...(provisional === undefined ? {} : { provisional, cutoffAt: this.now() }) });
      this.#adjustments.set(`${callKey}:${receipt.revision}`, { receipt: structuredClone(receipt), deltaMicros: actualMicros });
    }
    this.#latch(receipt, open.routeClass, noWriteRoute, open.scope.pid, open.ceiling);
    if (open.customerSource !== undefined) { const key = this.#sourceKey(open.scope.iss, open.scope.cid, open.customerSource, open.routeClass, open.scope.pid), row = this.#stops.get(key); if (row !== undefined) this.#stops.set(key, releasedBy(row, reservation.id)); }
    this.#open.delete(reservation.id);
    const companyKey = JSON.stringify([open.scope.iss, open.scope.cid, open.scope.pid]);
    if (this.#inFlight.get(companyKey)?.owner === reservation.id) this.#inFlight.delete(companyKey);
  }
  /** TE2: a review session hold closed with no receipt of its own keeps its run receipt at what it settled at. */
  #keepSessionReceipt(open: Open, id: string, actualMicros: number, receipt: ChargeReceiptV1 | undefined): void {
    if (open.runReceipt !== undefined && receipt === undefined) this.#sessionReceipts.set(JSON.stringify([open.scope.iss, open.scope.cid, id]), sessionRunReceipt(open.runReceipt, actualMicros, this.now()));
  }
  /** One call's receipt as its run's record shows it: an open hold's as taken (its charge receipt, or a review session's run receipt), else the settled one. */
  #runReceiptOf(scope: RunScope, id: string): { receipt: ChargeReceiptV1 | undefined; open: boolean } {
    const open = this.#open.get(id);
    if (open !== undefined) return { receipt: open.charge?.receipt ?? open.runReceipt, open: true };
    const key = JSON.stringify([scope.iss, scope.cid, id]);
    return { receipt: this.#receipts.get(key)?.receipt ?? this.#sessionReceipts.get(key), open: false };
  }
  async runCharges(scope: RunScope, operationId: string): Promise<RunChargesRead> {
    if (!validRunScope(scope, operationId)) throw new Error("run charges unavailable");
    const run = this.#runs.get(JSON.stringify([scope.iss, scope.cid, scope.tid, operationId]));
    if (run === undefined || run.ids.length === 0) return { found: false, indexedSince: this.#runIndexSince };
    const ids = run.ids;
    if (ids.length > RUN_CALLS_MAX) throw new RunUnreadableError();
    let complete = true;
    const receipts = ids.map((id) => {
      const found = this.#runReceiptOf(scope, id);
      if (found.open) complete = false;
      if (found.receipt === undefined) throw new RunUnreadableError();
      return checkRunReceipt(structuredClone(found.receipt), scope, operationId, id);
    });
    return { found: true, complete, receipts, indexedSince: this.#runIndexSince, startedBeforeIndex: startedBeforeIndex(run.first, this.#runIndexSince) };
  }
  async settleV2(input: SettleV2): Promise<void> {
    const r = readSettlementReceipt(input.receipt);
    if (input.reservationId !== r.callId || r.revision !== 1) throw new Error("invalid charge settlement");
    const old = this.#receipts.get(JSON.stringify([r.issuer, r.companyId, r.callId]));
    if (old !== undefined) { receiptRevision(old.receipt, r); return; }
    if (!this.#open.has(input.reservationId)) throw new Error("charge reservation missing");
    const open = this.#open.get(input.reservationId)!;
    const outputs = [...this.#receipts.values()].flatMap(({ receipt }) => receipt.issuer === r.issuer && receipt.companyId === r.companyId && receipt.model.provider === r.model.provider && receipt.model.modelId === r.model.modelId && historyOutput(receipt) !== undefined ? [historyOutput(receipt)!] : []);
    for (const { call } of this.#ledger.values()) if (!this.#receipts.has(call.callKey) && call.iss === r.issuer && call.cid === r.companyId && call.provider === r.model.provider && call.model === r.model.modelId && call.chargeStatus !== "awaiting_usage" && hasUsage(call.usage)) outputs.push(call.usage.output);
    const provisional = r.status === "awaiting_usage" && open.provisional !== undefined ? provisionalEstimate(open.estimate, open.provisional, outputs, input.actualInputTokens) : undefined;
    await this.settle({ id: input.reservationId }, provisional?.amountMicros ?? chargeValue(r.amountMicros)!, estimatedReceipt(r, open.charge?.kind), r, provisional, input.noWriteRoute === true);
  }
  async applyChargeReceipt(input: ChargeReceiptV1): Promise<ApplyChargeResult> {
    const r = readSettlementReceipt(input);
    const callKey = JSON.stringify([r.issuer, r.companyId, r.callId]);
    const stored = this.#receipts.get(callKey);
    if (stored === undefined) throw new Error("charge receipt missing");
    const result = receiptRevision(stored.receipt, r);
    if (result !== "applied") {
      const prior = this.#adjustments.get(`${callKey}:${r.revision}`);
      if (result === "older" && prior !== undefined && chargeReceiptContent(prior.receipt) !== chargeReceiptContent(r)) throw new Error("conflicting charge revision");
      return { callId: r.callId, appliedRevision: stored.receipt.revision, result, deltaMicros: 0 };
    }
    const old = stored.receipt, amount = chargeValue(r.amountMicros)!, delta = amount - stored.amount;
    const spendDelta = stored.held ? amount : delta;
    const release = stored.held ? stored.amount : 0;
    const provisionalDelta = stored.provisional === undefined ? 0 : (r.status === "final" ? 0 : amount) - (old.status === "final" ? 0 : stored.amount);
    const estimatedDelta = (r.status === "final" ? 0 : chargeValue(r.amountMicros)!) - (old.status === "final" || stored.held ? 0 : stored.amount);
    // No await between CAS observation and all row/receipt writes.
    if (this.conflict()) throw new Error("charge revision busy");
    for (const t of stored.targets) {
      const row = this.#row(t, { iss: r.issuer, cid: r.companyId, pid: r.project, tid: r.taskId });
      if (![row.spentMicros + spendDelta, row.committed + delta, row.estimatedMicros + estimatedDelta, row.reservedMicros - release, ...(t.item === "company" ? [(row.provisionalMicros ?? 0) + provisionalDelta] : [])].every(whole)) throw new Error("charge accounting unavailable");
    }
    for (const t of stored.targets) {
      const scope = { iss: r.issuer, cid: r.companyId, pid: r.project, tid: r.taskId }, row = this.#row(t, scope);
      const latched = latches(stored.fit, latchableCap(t.item, t.cap), row.spentMicros, row.spentMicros + spendDelta, row.overrun);
      this.#store(t).set(t.key, { ...row, spentMicros: row.spentMicros + spendDelta, reservedMicros: row.reservedMicros - release, ...(t.item === "company" && stored.provisional !== undefined ? { provisionalMicros: (row.provisionalMicros ?? 0) + provisionalDelta } : {}), committed: row.committed + delta, estimatedMicros: row.estimatedMicros + estimatedDelta, overrun: row.overrun || latched, ...(latched ? { overrunOwner: "" } : {}) });
    }
    this.#latch(r, stored.routeClass, false, r.project, stored.ceiling);
    const pending = this.#ledger.get(callKey);
    if (pending?.call.status === "pending") this.#removePending(pending.call);
    const estimate = estimatedReceipt(r, stored.kind);
    if (estimate !== undefined) {
      const call: EstimatedCall = { ...(stored.provisional === undefined ? {} : { estimateBasis: stored.provisional.estimateBasis, outputEstimateBasis: stored.provisional.outputEstimateBasis, estimateStatus: "estimated" }), ...(r.neverConfirmed === true ? { neverConfirmed: true } : {}), iss: r.issuer, cid: r.companyId, pid: r.project, tid: r.taskId, callKey, month: r.accountingMonth, provider: r.model.provider, model: r.model.modelId, kind: estimate.kind, usage: estimate.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, chargeStatus: r.status === "awaiting_usage" ? "awaiting_usage" : "estimated", settledAt: Date.parse(r.occurredAt), settledMicros: chargeValue(r.amountMicros)!, status: "pending" };
      this.#ledger.set(callKey, { call, targets: stored.targets, ...(stored.fit === "spend-first" ? { fit: stored.fit } : {}) }); this.#insertPending(call);
    } else if (pending !== undefined) pending.call = { ...pending.call, settledMicros: chargeValue(r.amountMicros)!, status: "corrected" };
    const billed = this.#billed.get(callKey);
    if (billed !== undefined) this.#billed.set(callKey, { ...billed, settledMicros: chargeValue(r.amountMicros)!, estimated: r.status !== "final" });
    stored.receipt = structuredClone(r); stored.amount = amount; stored.held = false;
    this.#adjustments.set(`${callKey}:${r.revision}`, { receipt: structuredClone(r), deltaMicros: delta });
    return { callId: r.callId, appliedRevision: r.revision, result: "applied", deltaMicros: delta };
  }
  async sweepOpenHolds(now: number, limit: number): Promise<{ swept: number; already: number; failed: number; more: boolean }> {
    let swept = 0;
    for (const stored of this.#receipts.values()) {
      if (swept >= limit) return { swept, already: 0, failed: 0, more: true };
      if (!stored.held || stored.cutoffAt === undefined || now - stored.cutoffAt < USAGE_WAIT_MS) continue;
      await this.applyChargeReceipt(neverConfirmedReceipt(stored.receipt, stored.amount, now));
      stored.neverConfirmed = true; swept++;
    }
    return { swept, already: 0, failed: 0, more: false };
  }
  #insertPending(call: EstimatedCall): void {
    const callKey = call.callKey;
      const key = priceKey(call); const pending = this.#pending.get(key) ?? [];
      // Keep oldest first at write time; reads take bounded prefixes without scanning the ledger.
      const index = pending.findIndex((id) => comparePosition(this.#callPosition(id), [call.settledAt, callKey]) > 0);
      const expiryIndex = this.#expiryOrder.findIndex((id) => comparePosition(this.#callPosition(id), [call.settledAt, callKey]) > 0);
      this.#expiryOrder.splice(expiryIndex < 0 ? this.#expiryOrder.length : expiryIndex, 0, callKey);
      pending.splice(index < 0 ? pending.length : index, 0, callKey); this.#pending.set(key, pending); this.#orderKey(key);
  }
  #orderKey(key: string): void {
    const previous = this.#keyOrder.indexOf(key); if (previous >= 0) this.#keyOrder.splice(previous, 1);
    const first = this.#pending.get(key)?.[0]; if (first === undefined) { this.#pending.delete(key); return; }
    const at = this.#keyOrder.findIndex((k) => comparePosition(this.#keyPosition(k), this.#keyPosition(key)) > 0);
    this.#keyOrder.splice(at < 0 ? this.#keyOrder.length : at, 0, key);
  }
  #callPosition = (id: string): PendingPosition => [this.#ledger.get(id)!.call.settledAt, id];
  #keyPosition = (key: string): PendingPosition => [this.#ledger.get(this.#pending.get(key)![0]!)!.call.settledAt, key];
  async pendingKeys(limit: number, cursor?: string): Promise<PendingPage<PriceKey>> {
    return pendingPage(this.#keyOrder, this.#keyPosition, (key) => {
      const call = this.#ledger.get(this.#pending.get(key)![0]!)!.call; return { provider: call.provider, model: call.model };
    }, "keys", limit, cursor);
  }
  async pendingFor(key: PriceKey, limit: number, cursor?: string): Promise<PendingPage<EstimatedCall>> {
    if (!validEntry({ ...key, kind: "chat", inputMicrosPerMTok: 1, outputMicrosPerMTok: 1 })) throw new Error("pending unavailable");
    const id = priceKey(key);
    return pendingPage(this.#pending.get(id) ?? [], this.#callPosition, (callKey) => this.#pendingCall(callKey), id, limit, cursor);
  }
  async pendingExpired(now: number, limit: number, cursor?: string): Promise<PendingPage<EstimatedCall>> {
    if (!whole(now)) throw new Error("pending unavailable");
    return pendingPage(this.#expiryOrder, this.#callPosition, (id) => this.#pendingCall(id), "expiry", limit, cursor, now - PENDING_RETENTION_DAYS * DAY_MS);
  }
  /** A pending call as the runners read it: a copy, marked `receipted` while a charge receipt owns its money. */
  #pendingCall(callKey: string): EstimatedCall {
    const call = structuredClone(this.#ledger.get(callKey)!.call);
    if (this.#receipts.has(callKey)) call.receipted = true;
    return call;
  }
  #removePending(call: EstimatedCall): void {
    const key = priceKey(call); const pending = this.#pending.get(key)!;
    pending.splice(pending.indexOf(call.callKey), 1); this.#orderKey(key);
    this.#expiryOrder.splice(this.#expiryOrder.indexOf(call.callKey), 1);
  }
  #validTransaction(input: unknown): input is ExpiryInput {
    const v = record(input);
    return v !== undefined && typeof v.callKey === "string" && v.callKey.length > 0 && v.callKey.length <= 4096 && whole(v.now) && typeof v.runId === "string" && v.runId.length > 0 && v.runId.length <= 512 && (v.signal === undefined || v.signal instanceof AbortSignal);
  }
  async #beforeTransaction(operation: "correct" | "expire", input: ExpiryInput, rows?: MeterRow[]): Promise<boolean> {
    if (input.signal?.aborted) return false;
    let abort!: () => void;
    const stopped = new Promise<false>((resolve) => { abort = () => resolve(false); });
    input.signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, CORRECTION_RUN_MS);
    try {
      const ready = await Promise.race([Promise.resolve(this.beforeWrite(operation, rows)).then(() => true), stopped]);
      return ready && !input.signal?.aborted;
    } catch { return false; }
    finally { clearTimeout(timer); input.signal?.removeEventListener("abort", abort); }
  }
  async expire(input: ExpiryInput): Promise<CorrectionResult> {
    if (!this.#validTransaction(input)) return { status: "busy" };
    if (!await this.#beforeTransaction("expire", input) || input.signal?.aborted) return { status: "unknown" };
    const ledger = this.#ledger.get(input.callKey); if (ledger === undefined) return { status: "missing" };
    const { call } = ledger; if (call.status !== "pending") return { status: "already" };
    if (call.chargeStatus === "awaiting_usage") { call.unresolvedAt ??= input.now; return { status: "busy" }; }
    if (input.now - call.settledAt <= PENDING_RETENTION_DAYS * DAY_MS) return { status: call.neverConfirmed === true ? "already" : "busy" };
    if (this.conflict()) return { status: "busy" };
    ledger.call = { ...call, status: "expired", expiredAt: input.now, runId: input.runId };
    this.#removePending(call); return { status: "expired" };
  }
  ledger(callKey: string): EstimatedCall | undefined { const row = this.#ledger.get(callKey); return row === undefined ? undefined : structuredClone(row.call); }
  async correct(input: CorrectionInput): Promise<CorrectionResult> {
    const origin = record(record(input)?.priceSource);
    if (!this.#validTransaction(input) || (input.priceVersion !== undefined && (!whole(input.priceVersion) || typeof input.estimated !== "boolean")) || (input.estimated !== undefined && (!whole(input.priceVersion) || typeof input.estimated !== "boolean")) || !whole(input.realMicros) || input.realMicros < 1 || !validCaps(input.caps) || !whole(input.now) || typeof input.runId !== "string" || input.runId.length === 0 || input.runId.length > 512 || origin === undefined || typeof origin.source !== "string" || !["litellm", "aws", "override"].includes(origin.source) || !whole(origin.fetchedAt)) return { status: "busy" };
    const observed = this.#ledger.get(input.callKey);
    // Fake-adapter fault injection: the trusted hook can corrupt an item to prove underflow refusal.
    if (!await this.#beforeTransaction("correct", input, observed?.targets.map((target) => this.#row(target, observed.call))) || input.signal?.aborted) return { status: "unknown" };
    // Re-read after the race hook. No await until every row and the ledger have committed.
    const ledger = this.#ledger.get(input.callKey); if (ledger === undefined) return { status: "missing" };
    const { call } = ledger; if (call.status !== "pending") return { status: "already" };
    if (call.neverConfirmed === true) return { status: "already" };
    if (call.chargeStatus === "awaiting_usage" || this.#receipts.has(input.callKey)) return { status: "busy" };
    if (this.conflict()) return { status: "busy" };
    const expire = input.now - call.settledAt > PENDING_RETENTION_DAYS * DAY_MS;
    if (!expire && (input.priceVersion ?? 0) <= (call.priceVersion ?? 0)) return { status: "already" };
    const deltaMicros = input.realMicros - call.settledMicros;
    const estimatedDelta = input.estimated === true ? deltaMicros : -call.settledMicros;
    let capExceeded = false;
    if (!expire) {
      for (const target of ledger.targets) {
        const row = this.#row(target, call);
        if (row.company !== call.cid || ![row.spentMicros + deltaMicros, row.committed + deltaMicros, row.estimatedMicros + estimatedDelta].every((value) => whole(value) && value < Number.MAX_SAFE_INTEGER) || row.estimatedMicros + estimatedDelta > row.spentMicros + deltaMicros) return { status: "busy" };
      }
      for (const target of ledger.targets) {
        const row = this.#row(target, call); const spentMicros = row.spentMicros + deltaMicros; // The upkeep row's cap is not in the corrections' caps (they carry no origin): the one stored with the hold applies.
        const cap = correctionCapOf(target, input.caps);
        if (deltaMicros > 0 && cap !== undefined && row.committed + deltaMicros > cap) capExceeded = true;
        // A spend-first call's correction moves the money but never the latch: a late upward correction must not stop a row the admin has since raised the limit of.
        const limit = latchCap(ledger.fit, latchableCap(target.item, cap));
        this.#store(target).set(target.key, { ...row, spentMicros, committed: row.committed + deltaMicros, estimatedMicros: row.estimatedMicros + estimatedDelta, overrun: limit === undefined ? row.overrun : (row.overrun && row.overrunOwner !== input.callKey) || spentMicros > limit, ...(limit !== undefined && spentMicros > limit && !row.overrun ? { overrunOwner: input.callKey } : {}) });
      }
    }
    ledger.call = expire ? { ...call, status: "expired", expiredAt: input.now, runId: input.runId } : { ...call, status: input.estimated === true ? "pending" : "corrected", settledMicros: input.realMicros, ...(input.priceVersion === undefined ? {} : { priceVersion: input.priceVersion }), correctedFrom: call.settledMicros, correctedTo: input.realMicros, deltaMicros, correctedAt: input.now, runId: input.runId, priceSource: { ...input.priceSource }, ...(capExceeded ? { capExceeded: true } : {}) };
    if (expire || input.estimated !== true) this.#removePending(call);
    return expire ? { status: "expired" } : { status: "corrected", deltaMicros, ...(capExceeded ? { capExceeded: true } : {}) };
  }
  /** The billable lines of this company's settled calls (DEC 240b), oldest first. */
  billedCalls(iss: string, cid: string): BilledCall[] { return [...this.#billed.values()].filter((c) => c.iss === iss && c.cid === cid).map((c) => structuredClone(c)); }
  async read(scope: MeterScope, options?: { upkeep?: true; allowance?: true }): Promise<readonly MeterRow[]> {
    if (!validScope(scope)) throw new Error("meter unavailable");
    return targets(scope, { task: 0, projectMonth: 0, ...(options?.upkeep === true ? { upkeepMonth: 0 } : {}), ...(options?.allowance === true ? { rovaraAllowance: 0 } : {}) }, this.#month(), false, this.combinedCompany).map((t) => ({ ...this.#row(t, scope) }));
  }
}
/** Adapter-neutral executable contract. No test runner dependency; adapters must also run conflict-injection proofs. */
export async function runMeterConformance(factory: (clock: () => number) => Meter): Promise<string[]> {
  const scope = { iss: "https://install.example/v1/auth", cid: `org_${"a".repeat(20)}`, pid: "web", tid: "task_1" };
  const caps = { task: 100, projectMonth: 100, companyMonth: 100 };
  let clock = Date.UTC(2026, 0, 1);
  const meter = factory(() => clock);
  const reserved = await meter.reserve({ scope, caps, estimateMicros: 60 }); assert(reserved.ok);
  assert((await meter.read(scope)).every((r) => r.reservedMicros === 60 && r.spentMicros === 0));
  assert(!(await meter.reserve({ scope, caps, estimateMicros: 60 })).ok);
  assert((await meter.read(scope)).every((r) => r.reservedMicros === 60));
  await meter.settle(reserved.reservation, 101);
  assert((await meter.read(scope)).every((r) => r.spentMicros === 101 && r.overrun));
  await meter.settle(reserved.reservation, 50); assert((await meter.read(scope)).every((r) => r.spentMicros === 101));
  assert(!(await meter.reserve({ scope: { ...scope, tid: "task_2" }, caps, estimateMicros: 1 })).ok);
  assert((await meter.reserve({ scope: { ...scope, cid: `org_${"b".repeat(20)}` }, caps, estimateMicros: 1 })).ok);
  assert(!(await meter.read(scope)).some((r) => r.item === "person"));
  const marked = factory(() => clock);
  const args = { scope, caps, estimateMicros: 40, overrun: { deadlineSeconds: clock / 1000 + 10, tokenExpiresSeconds: clock / 1000 + 900 } };
  const old = await marked.reserve(args); assert(old.ok);
  assert.deepEqual(await marked.reserve(args), { ok: false, reason: "busy", overrunInFlight: true });
  // A bounded priced call is not serialized behind an estimated call.
  const priced = await marked.reserve({ scope, caps, estimateMicros: 10 }); assert(priced.ok);
  await marked.settle(priced.reservation, 10);
  clock += 10_000;
  const newer = await marked.reserve({ ...args, overrun: { ...args.overrun, deadlineSeconds: clock / 1000 + 10 } }); assert(newer.ok);
  assert((await marked.read(scope)).every((r) => r.reservedMicros === 80 && r.spentMicros === 10));
  await marked.settle(old.reservation, 40);
  assert.deepEqual(await marked.reserve({ ...args, estimateMicros: 1, overrun: { ...args.overrun, deadlineSeconds: clock / 1000 + 10 } }), { ok: false, reason: "busy", overrunInFlight: true });
  await marked.settle(newer.reservation, 70);
  assert((await marked.read(scope)).every((r) => r.reservedMicros === 0 && r.spentMicros === 120 && r.overrun));
  const corrections = factory(() => clock);
  const e = await corrections.reserve({ scope, caps, estimateMicros: 90 }); assert(e.ok);
  await corrections.settle(e.reservation, 80, { provider: "anthropic", model: "model", kind: "chat", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, settledAt: clock });
  assert((await corrections.read(scope)).every((r) => r.estimatedMicros === 80));
  const pending = await corrections.pendingFor({ provider: "anthropic", model: "model" }, 10); assert.equal(pending.items.length, 1);
  const correction = { callKey: pending.items[0]!.callKey, realMicros: 20, caps, priceVersion: 1, estimated: false, priceSource: { source: "litellm" as const, fetchedAt: clock }, runId: "conformance", now: clock };
  assert.deepEqual(await corrections.correct(correction), { status: "corrected", deltaMicros: -60 });
  assert.deepEqual(await corrections.correct(correction), { status: "already" });
  assert((await corrections.read(scope)).every((r) => r.spentMicros === 20 && r.estimatedMicros === 0 && r.committed === 20));
  assert((await corrections.reserve({ scope, caps, estimateMicros: 80 })).ok);
  const partials = factory(() => clock);
  const held = await partials.reserve({ scope, caps, estimateMicros: 90 }); assert(held.ok);
  await partials.settle(held.reservation, 80, { provider: "anthropic", model: "model", kind: "chat", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, settledAt: clock });
  const partialCall = (await partials.pendingFor({ provider: "anthropic", model: "model" }, 1)).items[0]!;
  const partial = { ...correction, callKey: partialCall.callKey, realMicros: 60, priceVersion: 1, estimated: true };
  assert.deepEqual(await partials.correct(partial), { status: "corrected", deltaMicros: -20 });
  assert.deepEqual(await partials.correct(partial), { status: "already" });
  assert((await partials.read(scope)).every((r) => r.spentMicros === 60 && r.estimatedMicros === 60));
  assert.equal((await partials.pendingFor({ provider: "anthropic", model: "model" }, 1)).items[0]!.settledMicros, 60);
  assert.deepEqual(await partials.correct({ ...partial, realMicros: 70, priceVersion: 2 }), { status: "corrected", deltaMicros: 10 });
  assert.deepEqual(await partials.correct(partial), { status: "already" });
  assert.deepEqual(await partials.correct({ ...partial, realMicros: 50, priceVersion: 3, estimated: false }), { status: "corrected", deltaMicros: -20 });
  assert((await partials.read(scope)).every((r) => r.spentMicros === 50 && r.estimatedMicros === 0));
  assert.equal((await partials.pendingKeys(1)).items.length, 0);
  return ["partial versioned correction", "atomic estimated ledger", "idempotent correction", "correction frees budget", "one overrun in flight", "marker expiry keeps hold", "atomic hold", "cap subtraction", "no partial write", "overrun settle", "closed settle", "company ceiling", "isolation", "optional person"];
}
/** Adapter conformance with a pause BEFORE commit. Implementations inject their transaction seam,
 * cancel it on signal, and enforce pending-status CAS when the same call is retried. */
export async function runMeterDeadlineConformance(factory: (clock: () => number, beforeWrite: (operation: "settle" | "correct" | "expire") => Promise<void>) => Meter): Promise<string[]> {
  const now = Date.UTC(2026, 3, 1);
  const scope = { iss: "https://install.example/v1/auth", cid: `org_${"a".repeat(20)}`, pid: "web", tid: "task_1" };
  const caps = { task: 100, projectMonth: 100, companyMonth: 100 };
  for (const operation of ["correct", "expire"] as const) {
    let release!: () => void; let enter!: () => void; let hang = true;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const meter = factory(() => now, async (op) => { if (op === operation && hang) { enter(); await new Promise<void>((resolve) => { release = resolve; }); } });
    const reserved = await meter.reserve({ scope, caps, estimateMicros: 80 }); assert(reserved.ok);
    await meter.settle(reserved.reservation, 80, { provider: "anthropic", model: "model", kind: "chat", usage: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 }, settledAt: operation === "expire" ? now - 63 * DAY_MS : now });
    const page = await meter.pendingFor({ provider: "anthropic", model: "model" }, 1); assert.equal(page.items.length, 1);
    const controller = new AbortController();
    const input = { callKey: page.items[0]!.callKey, now, runId: "conformance", signal: controller.signal };
    const correction = { ...input, realMicros: 20, caps, priceVersion: 1, estimated: false, priceSource: { source: "litellm" as const, fetchedAt: now } };
    const pending = operation === "correct" ? meter.correct(correction) : meter.expire(input);
    await entered; controller.abort();
    assert.deepEqual(await pending, { status: "unknown" });
    release(); await Promise.resolve();
    assert((await meter.read(scope)).every((row) => row.spentMicros === 80 && row.estimatedMicros === 80));
    assert.equal((await meter.pendingFor({ provider: "anthropic", model: "model" }, 1)).items.length, 1);
    hang = false; const signal = new AbortController().signal;
    const retried = operation === "correct" ? await meter.correct({ ...correction, signal }) : await meter.expire({ ...input, signal });
    assert.equal(retried.status, operation === "correct" ? "corrected" : "expired");
    assert.equal((await meter.pendingFor({ provider: "anthropic", model: "model" }, 1)).items.length, 0);
  }
  return ["bounded correction transaction", "no late correction write", "bounded expiry transaction", "no late expiry write"];
}

export * from "./charge-receipt.js";

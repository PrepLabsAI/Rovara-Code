// Code's broker reads and writes ONE company's limits, AI choice and lessons switch here (COMPANY-MOVE part A). The broker is the only caller: it has checked the person's live role and written the audit record before it asks.
//
//   POST /v1/service/company-records
//     authorization: Bearer <service token>   typ rovara-service+jwt, aud COMPANY_RECORDS_AUDIENCE, cid = the company, signed by the install's TASK key (verified exactly as the other service routes are);
//                                             another route's token (its own audience) never opens this one
//     body (exactly one of):
//       { company, op: "records.read" }
//       { company, op: "spend.read", month: "YYYY-MM" }         the company's month by AI source and by step (dynamo-meter.ts `monthSplit`): 200 { company, month, spentMicros, estimatedMicros, sources: [{ name, spentMicros, estimatedMicros }], steps: [...] }
//       { company, op: "limits.write",   by, requestId, rows: [{ scope: { kind, id? }, period, amountMicros | null, expectedVersion }] }
//       { company, op: "settings.write", by, requestId, ai: { expectedVersion, source, fallback? } }  or  { ..., learning: { expectedVersion, on } }
//       { company, op: "sourcestops.read" }                       B5-HOLDS: the company's live project source stops: 200 { company, stops: [{ source, routeClass, project, stopId, stoppedAt, cause?, costMicros?, heldMicros?, ceilingMicros?, settling, continuable }] }
//       { company, op: "sourcestop.continue", by, requestId, source, routeClass, project, stopId }
//                                                                 B5-HOLDS: an owner's or admin's Continue past one project's stop (the broker checked the person's role is owner or admin, as for limits.write).
//                                                                 200 { company, outcome: "continued" | "duplicate" }: the stop is cleared and its Ledger audit row (SOURCESTOPCLEAR#..., actor "member:<by>") written; a retry with
//                                                                 the same requestId answers "duplicate". 409 { error.type "conflict" }: not stopped, or another stop now (read again); 409 { error.type "settling" }: calls of
//                                                                 that project are still settling (try again shortly); 409 { error.type "held" }: an OpenRouter or unexpected_write stop, which only Rovara's team
//                                                                 clears (`continuable` false; show no Continue). The next bill over a call's ceiling latches a new stop (a new stopId) at once.
//   200 { company, ... }   409 the version a change expected is not the stored one (nothing was written)   400 the body is not the contract   404 the body names another company than the token's
//
// The token's company is THE company: a body naming another is a fixed 404 and nothing is read. Every answer is fixed words; nothing from the request or the store is echoed or logged.
import type { IncomingMessage, ServerResponse } from "node:http";
import { AGENT_AI_FALLBACK_MAX, AGENT_AI_SOURCES, aiChoiceOf, type AgentAiSource } from "./agent-ai.js";
import type { CompanyRecords} from "./company-records.js";
import { LIMITS_SAVE_MAX, validTarget, type LimitChange, type LimitRead, type LimitScope, type LimitPeriod } from "./company-records.js";
import type { MonthSplit } from "./dynamo-meter.js";
import { GATEWAY_COMPANY_BUDGET_MAX, GATEWAY_COMPANY_RECORDS } from "./deploy.js";
import type { Item, Plain } from "./dynamo.js";
import { EVAL_AUTHORITY_ANSWERS } from "./eval-authority.js";
import { COMPANY, record, whole } from "./model-gateway-token.js";
import { SERVICE_TOKEN_SECONDS, SERVICE_TOKEN_TYPE, parseServiceClaimsFor, type ServiceClaims } from "./offered-models.js";
import { serviceCallLimiter } from "./service-call.js";
import { CONTINUE_REQUEST_ID, adminContinues, sourceSlotsUsed, validContinue, validCustomerSource, validRouteClass, type ContinueOutcome, type ContinueSourceStop, type SourceStop } from "./source-stop.js";
import type { SignedTokenKind } from "./token.js";

export const COMPANY_RECORDS_PATH = "/v1/service/company-records";
export const COMPANY_RECORDS_AUDIENCE = "rovara-model-gateway-company-records";
export const COMPANY_RECORDS_BODY_MAX = 16_384;
export const COMPANY_RECORDS_OPEN = 8;
export const COMPANY_RECORDS_PER_MINUTE = 300;
export type CompanyRecordsClaims = Omit<ServiceClaims, "aud"> & { aud: typeof COMPANY_RECORDS_AUDIENCE };
export const COMPANY_RECORDS_TOKEN_KIND: SignedTokenKind<CompanyRecordsClaims> = { typ: SERVICE_TOKEN_TYPE, parse: (value) => parseServiceClaimsFor(value, COMPANY_RECORDS_AUDIENCE), maxSeconds: SERVICE_TOKEN_SECONDS };

const ANSWERS = {
  ...EVAL_AUTHORITY_ANSWERS,
  conflict: { status: 409, body: { error: { type: "conflict", message: "the record changed; nothing was written" } } },
  settling: { status: 409, body: { error: { type: "settling", message: "calls are still settling; nothing was written" } } },
  held: { status: 409, body: { error: { type: "held", message: "only Rovara's team can clear this stop; nothing was written" } } },
  unreadable: { status: 409, body: { error: { type: "unreadable", message: "a stored record does not read; nothing was written" } } },
} as const;

/** A limit as the broker reads it: a removed one has `amountMicros: null` (its version is the one a next save expects). */
export interface LimitView { id: string; scope: { kind: LimitScope; id?: string }; period: LimitPeriod; amountMicros: number | null; version: number; updatedAt: string; updatedBy: string }
export function limitView(read: LimitRead): LimitView | undefined {
  if (read.state === "unreadable") return undefined;
  if (read.state === "removed") return { id: read.id, scope: { kind: read.target.kind, ...(read.target.id === undefined ? {} : { id: read.target.id }) }, period: read.target.period, amountMicros: null, version: read.version, updatedAt: read.updatedAt, updatedBy: read.updatedBy };
  const { row } = read;
  return { id: row.id, scope: { kind: row.target.kind, ...(row.target.id === undefined ? {} : { id: row.target.id }) }, period: row.target.period, amountMicros: row.amountMicros, version: row.version, updatedAt: row.updatedAt, updatedBy: row.updatedBy };
}

export interface CompanyRecordsHandlerOptions {
  /** createSignedTokenVerifier(..., COMPANY_RECORDS_TOKEN_KIND) over this gateway's one install. */
  verify: (token: unknown) => Promise<CompanyRecordsClaims | undefined>;
  records: CompanyRecords;
  /** The agent meter, for `spend.read`. Absent: that op is unavailable. */
  spend?: { monthSplit(iss: string, cid: string, month: string): Promise<MonthSplit> };
  /** The agent meter's source stops, for `sourcestops.read` and `sourcestop.continue` (B5-HOLDS). Absent: those ops are unavailable. */
  sourceStops?: { projectSourceStops(iss: string, cid: string): Promise<SourceStop[]>; continueSourceStop(input: ContinueSourceStop): Promise<ContinueOutcome> };
  now?: () => number;
}

type Request = { method: string; headers: Readonly<Record<string, string | string[] | undefined>>; body: AsyncIterable<Uint8Array> };
type Answer = { status: number; body: unknown };

async function readBody(body: AsyncIterable<Uint8Array>, max: number): Promise<Buffer | undefined> {
  const parts: Buffer[] = []; let size = 0;
  for await (const chunk of body) { size += chunk.length; if (size > max) return undefined; parts.push(Buffer.from(chunk)); }
  return Buffer.concat(parts);
}
const exact = (r: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean => required.every((k) => Object.hasOwn(r, k)) && Object.keys(r).every((k) => required.includes(k) || optional.includes(k));
const text = (v: unknown, max: number): v is string => typeof v === "string" && v.length >= 1 && v.length <= max && !Array.from(v).some((ch) => ch.charCodeAt(0) < 32);
const REQUEST_ID = /^[A-Za-z0-9_.:-]{8,100}$/u;

/** One change of a limits save as the contract has it, or undefined when it is not exactly that. */
function oneChange(entry: unknown): LimitChange | undefined {
  const row = record(entry);
  const scope = record(row?.scope);
  if (row === undefined || scope === undefined || !exact(row, ["scope", "period", "amountMicros", "expectedVersion"]) || !exact(scope, ["kind"], ["id"])) return undefined;
  const amount = row.amountMicros;
  if (!(amount === null || (whole(amount) && amount <= GATEWAY_COMPANY_BUDGET_MAX)) || !whole(row.expectedVersion) || (scope.id !== undefined && typeof scope.id !== "string")) return undefined;
  const target = { kind: scope.kind as LimitScope, ...(scope.id === undefined ? {} : { id: scope.id }), period: row.period as LimitPeriod };
  return validTarget(target) ? { target, amountMicros: amount, expectedVersion: row.expectedVersion } : undefined;
}

function changesOf(rows: unknown): LimitChange[] | undefined {
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > LIMITS_SAVE_MAX) return undefined;
  const changes = (rows as unknown[]).map(oneChange);
  if (changes.some((change) => change === undefined)) return undefined;
  const found = changes as LimitChange[];
  return new Set(found.map((c) => JSON.stringify([c.target.kind, c.target.id ?? "", c.target.period]))).size === found.length ? found : undefined;
}

/** The AI choice item as the broker shows it: its state, and the order when it reads. */
export function aiView(item: Item | undefined, cid: string): { state: "chosen" | "none" | "unreadable"; source?: AgentAiSource; fallback?: AgentAiSource[]; version: number; updatedAt?: string; updatedBy?: string } {
  if (item === undefined) return { state: "none", version: 0 };
  try {
    const order = aiChoiceOf(item, cid);
    const version = whole(item.version) ? item.version : 0;
    if (order === undefined) return { state: "none", version };
    return { state: "chosen", source: order.source, ...(order.fallback.length === 0 ? {} : { fallback: order.fallback }), version, ...(typeof item.updatedAt === "string" ? { updatedAt: item.updatedAt } : {}), ...(typeof item.updatedBy === "string" ? { updatedBy: item.updatedBy } : {}) };
  } catch { return { state: "unreadable", version: whole(item.version) ? item.version : 0 }; }
}
/** The lessons switch as the broker shows it: absent is off, as the gateway reads it. */
export function learningView(item: Item | undefined, cid: string): { state: "set" | "none" | "unreadable"; on: boolean; version: number; updatedAt?: string; updatedBy?: string } {
  if (item === undefined) return { state: "none", on: false, version: 0 };
  if (item.companyId !== cid || typeof item.on !== "boolean" || !whole(item.version)) return { state: "unreadable", on: false, version: whole(item.version) ? item.version : 0 };
  return { state: "set", on: item.on, version: item.version, ...(typeof item.updatedAt === "string" ? { updatedAt: item.updatedAt } : {}), ...(typeof item.updatedBy === "string" ? { updatedBy: item.updatedBy } : {}) };
}

async function readAll(options: CompanyRecordsHandlerOptions, iss: string, cid: string, signal: AbortSignal): Promise<Answer> {
  const [limits, ai, learning] = await Promise.all([options.records.listLimits(iss, cid, signal), options.records.getRecord(iss, cid, GATEWAY_COMPANY_RECORDS.aiSource, signal), options.records.getRecord(iss, cid, GATEWAY_COMPANY_RECORDS.learningSwitch, signal)]);
  const rows = limits.flatMap((read) => limitView(read) ?? []);
  const unreadable = limits.flatMap((read) => (read.state === "unreadable" ? [{ key: read.key }] : []));
  return { status: 200, body: { company: cid, limits: rows, unreadable, ai: aiView(ai, cid), learning: learningView(learning, cid) } };
}

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/u;
async function readSpend(options: CompanyRecordsHandlerOptions, claims: CompanyRecordsClaims, input: Record<string, unknown>): Promise<Answer> {
  if (!exact(input, ["company", "op", "month"]) || typeof input.month !== "string" || !MONTH.test(input.month)) return ANSWERS.invalid;
  if (options.spend === undefined) return ANSWERS.unavailable;
  return { status: 200, body: { company: claims.cid, month: input.month, ...await options.spend.monthSplit(claims.iss, claims.cid, input.month) } };
}

async function writeLimits(options: CompanyRecordsHandlerOptions, claims: CompanyRecordsClaims, input: Record<string, unknown>): Promise<Answer> {
  if (!exact(input, ["company", "op", "by", "requestId", "rows"]) || !text(input.by, 200) || typeof input.requestId !== "string" || !REQUEST_ID.test(input.requestId)) return ANSWERS.invalid;
  const changes = changesOf(input.rows);
  if (changes === undefined) return ANSWERS.invalid;
  const result = await options.records.writeLimits({ iss: claims.iss, cid: claims.cid, by: input.by, requestId: input.requestId, changes });
  if (result.outcome === "stale") return ANSWERS.conflict;
  if (result.outcome === "invalid") return result.reason === "unreadable" ? ANSWERS.unreadable : ANSWERS.invalid;
  return { status: 200, body: { company: claims.cid, outcome: result.outcome, limits: result.rows.flatMap((read) => limitView(read) ?? []) } };
}

/** The AI choice a save asks for, or undefined when it is not exactly the contract (a known source, a fallback order of known sources without it or repeats). */
function aiInput(value: unknown): { expectedVersion: number; fields: Record<string, Plain> } | undefined {
  const ai = record(value);
  if (ai === undefined || !exact(ai, ["expectedVersion", "source"], ["fallback"]) || !whole(ai.expectedVersion) || !(AGENT_AI_SOURCES as readonly string[]).includes(ai.source as string)) return undefined;
  const fallback = ai.fallback;
  const known = (entry: unknown): boolean => typeof entry === "string" && entry !== ai.source && (AGENT_AI_SOURCES as readonly string[]).includes(entry);
  if (fallback !== undefined && (!Array.isArray(fallback) || fallback.length > AGENT_AI_FALLBACK_MAX || new Set(fallback).size !== fallback.length || !fallback.every(known))) return undefined;
  return { expectedVersion: ai.expectedVersion, fields: { source: ai.source as string, ...(fallback === undefined || fallback.length === 0 ? {} : { fallback: fallback as string[] }) } };
}

async function writeSetting(options: CompanyRecordsHandlerOptions, claims: CompanyRecordsClaims, input: Record<string, unknown>): Promise<Answer> {
  if (!exact(input, ["company", "op", "by", "requestId"], ["ai", "learning"]) || (input.ai === undefined) === (input.learning === undefined) || !text(input.by, 200) || typeof input.requestId !== "string" || !REQUEST_ID.test(input.requestId)) return ANSWERS.invalid;
  const base = { iss: claims.iss, cid: claims.cid, by: input.by, requestId: input.requestId };
  const learning = record(input.learning);
  const ai = input.ai === undefined ? undefined : aiInput(input.ai);
  const learningOk = learning !== undefined && exact(learning, ["expectedVersion", "on"]) && whole(learning.expectedVersion) && typeof learning.on === "boolean";
  if (input.ai !== undefined ? ai === undefined : !learningOk) return ANSWERS.invalid;
  const written = ai !== undefined
    ? await options.records.writeRecord({ ...base, sk: GATEWAY_COMPANY_RECORDS.aiSource, expectedVersion: ai.expectedVersion, fields: ai.fields })
    : await options.records.writeRecord({ ...base, sk: GATEWAY_COMPANY_RECORDS.learningSwitch, expectedVersion: learning!.expectedVersion as number, fields: { on: learning!.on as boolean } });
  if (written.outcome === "stale") return ANSWERS.conflict;
  return { status: 200, body: { company: claims.cid, outcome: written.outcome, ...(ai !== undefined ? { ai: aiView(written.item, claims.cid) } : { learning: learningView(written.item, claims.cid) }) } };
}

/** B5-HOLDS: one live project stop as the broker shows it (ids, times and amounts only). */
function stopView(row: SourceStop): Record<string, unknown> {
  const view: Record<string, unknown> = { source: row.source, routeClass: row.routeClass, project: row.pid, stopId: row.stopId, stoppedAt: row.stoppedAt, settling: sourceSlotsUsed(row), continuable: adminContinues(row) };
  for (const key of ["cause", "costMicros", "heldMicros", "ceilingMicros"] as const) if (row[key] !== undefined) view[key] = row[key];
  return view;
}
async function readSourceStops(options: CompanyRecordsHandlerOptions, claims: CompanyRecordsClaims, input: Record<string, unknown>): Promise<Answer> {
  if (!exact(input, ["company", "op"])) return ANSWERS.invalid;
  if (options.sourceStops === undefined) return ANSWERS.unavailable;
  const rows = await options.sourceStops.projectSourceStops(claims.iss, claims.cid);
  return { status: 200, body: { company: claims.cid, stops: rows.filter((row) => row.stopped && row.stopId !== undefined).map(stopView) } };
}
async function continueSourceStop(options: CompanyRecordsHandlerOptions, claims: CompanyRecordsClaims, input: Record<string, unknown>): Promise<Answer> {
  if (!exact(input, ["company", "op", "by", "requestId", "source", "routeClass", "project", "stopId"]) || !text(input.by, 200) || typeof input.requestId !== "string" || !CONTINUE_REQUEST_ID.test(input.requestId)) return ANSWERS.invalid;
  if (!validCustomerSource(input.source) || !validRouteClass(input.routeClass) || typeof input.project !== "string" || typeof input.stopId !== "string") return ANSWERS.invalid;
  const request: ContinueSourceStop = { iss: claims.iss, cid: claims.cid, source: input.source, routeClass: input.routeClass, pid: input.project, expectedStopId: input.stopId, by: input.by, requestId: input.requestId };
  if (!validContinue(request)) return ANSWERS.invalid;
  if (options.sourceStops === undefined) return ANSWERS.unavailable;
  const outcome = await options.sourceStops.continueSourceStop(request);
  if (outcome === "changed") return ANSWERS.conflict;
  if (outcome === "busy") return ANSWERS.settling;
  if (outcome === "held") return ANSWERS.held;
  return { status: 200, body: { company: claims.cid, outcome } };
}

/** The signed, well-formed body of a request, or the fixed answer that refuses it. */
async function openRequest(options: CompanyRecordsHandlerOptions, request: Request): Promise<{ claims: CompanyRecordsClaims; input: Record<string, unknown> } | Answer> {
  if (request.method !== "POST") return ANSWERS.notAllowed;
  const auth = request.headers.authorization;
  if (typeof auth !== "string" || !auth.startsWith("Bearer ") || request.headers["x-api-key"] !== undefined) return ANSWERS.refused;
  const declared = request.headers["content-length"];
  if (typeof declared === "string" && /^[0-9]+$/u.test(declared) && Number(declared) > COMPANY_RECORDS_BODY_MAX) return ANSWERS.tooLarge;
  const claims = await options.verify(auth.slice(7));
  if (claims === undefined) return ANSWERS.refused;
  const bytes = await readBody(request.body, COMPANY_RECORDS_BODY_MAX);
  if (bytes === undefined) return ANSWERS.tooLarge;
  const type = request.headers["content-type"];
  if (typeof type !== "string" || type.split(";", 1)[0]!.trim().toLowerCase() !== "application/json") return ANSWERS.invalid;
  let parsed: unknown;
  try { parsed = JSON.parse(bytes.toString("utf8")) as unknown; } catch { return ANSWERS.invalid; }
  const input = record(parsed);
  if (input === undefined || typeof input.company !== "string" || typeof input.op !== "string") return ANSWERS.invalid;
  // The token's company is THE company: a body naming another one is "not found" (nothing about either is said).
  if (input.company !== claims.cid || !COMPANY.test(claims.cid)) return ANSWERS.notFound;
  return { claims, input };
}

/** The answer to one request: status and JSON body. Exported for tests; the server writes it. */
export async function answerCompanyRecords(options: CompanyRecordsHandlerOptions, request: Request, signal: AbortSignal = new AbortController().signal): Promise<Answer> {
  const opened = await openRequest(options, request);
  if (!("claims" in opened)) return opened;
  const { claims, input } = opened;
  try {
    switch (input.op) {
      case "records.read": return exact(input, ["company", "op"]) ? await readAll(options, claims.iss, claims.cid, signal) : ANSWERS.invalid;
      case "spend.read": return await readSpend(options, claims, input);
      case "limits.write": return await writeLimits(options, claims, input);
      case "settings.write": return await writeSetting(options, claims, input);
      case "sourcestops.read": return await readSourceStops(options, claims, input);
      case "sourcestop.continue": return await continueSourceStop(options, claims, input);
      default: return ANSWERS.invalid;
    }
  } catch { return ANSWERS.unavailable; }
}

/** The HTTP handler the serving process mounts at COMPANY_RECORDS_PATH (process.ts). */
export function createCompanyRecordsHandler(options: CompanyRecordsHandlerOptions): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const limit = serviceCallLimiter(options.now ?? Date.now, COMPANY_RECORDS_OPEN, COMPANY_RECORDS_PER_MINUTE);
  return async (req, res) => {
    const controller = new AbortController(); const abort = () => controller.abort();
    res.once("close", abort);
    const release = limit.take();
    try {
      const answer = release === undefined ? ANSWERS.busy : await answerCompanyRecords(options, { method: req.method ?? "", headers: req.headers, body: req }, controller.signal);
      if (release === undefined || answer.status !== 200) req.resume();
      if (res.headersSent || res.destroyed) return;
      res.writeHead(answer.status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(answer.body));
    } finally { release?.(); res.off("close", abort); }
  };
}

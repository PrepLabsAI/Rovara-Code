// Code's broker asks the model gateway for ONE company's limits, AI choice and lessons switch, and saves them there (COMPANY-MOVE part A). The gateway owns these records (it enforces them on every call); this file is the
// only place the broker calls it for them.
//
//   POST <gateway>/v1/service/company-records   authorization: Bearer <service token>   (typ rovara-service+jwt, aud "rovara-model-gateway-company-records", cid = the company, signed by the install's TASK key)
//     { company, op: "records.read" }
//     { company, op: "spend.read", month }       the company's month by AI source and by step (the meter's counters)
//     { company, op: "limits.write",   by, requestId, rows: [{ scope, period, amountMicros | null, expectedVersion }] }
//     { company, op: "settings.write", by, requestId, ai: { expectedVersion, source, fallback? } | learning: { expectedVersion, on } }
//     { company, op: "sourcestops.read" }                                                       B3 + B5-HOLDS: the company's live project source stops
//     { company, op: "sourcestop.continue", by, requestId, source, routeClass, project, stopId } an owner's or admin's Continue past one: 200 continued | duplicate, 409 conflict | settling | held (answered, never thrown)
//
// Every answer must name the SAME company that was asked about. A 409 is `CHANGE_STALE` (nothing was written) or, when a stored record does not read, `CONFIG_INVALID`; a 400 is `CONFIG_INVALID`; everything else (a gateway that
// does not serve the route yet, a refusal, a slow or garbled answer) is `RUNTIME_UNAVAILABLE` in fixed words: nothing is guessed and nothing from the gateway is echoed.
import { z } from "zod";
import { OrgIdSchema, agentXError } from "@agentx/contracts";
import { COMPANY_RECORDS_WORDS, CompanyAiSourceViewSchema, CompanyLearningSwitchViewSchema, CompanyLimitRowSchema, type CompanyLimitChange } from "@preplabsai/rovara-code-api";
import { readGatewayUrl } from "./gateway-model-access.js";
import type { OfferedModelsHttpInputs } from "./offered-models-http.js";
import { GatewayAnswerUnusableError, gatewayRequest, readMoney, unusableStatus, type GatewayAnswer } from "./gateway-read-retry.js";

export const COMPANY_RECORDS_PATH = "/v1/service/company-records";
export const COMPANY_RECORDS_AUDIENCE = "rovara-model-gateway-company-records";
const BODY_MAX_BYTES = 262_144;
const TIMEOUT_MS = 5_000;

/** The gateway's AI choice as the read gives it: with no saved choice (`state` none) or a record that does not read (`unreadable`) there is NO `source` (company-records-route.ts aiView). A save's answer always names one. */
const AiReadView = CompanyAiSourceViewSchema.extend({ source: z.string().optional() });
const ReadAnswer = z.object({ company: OrgIdSchema, limits: z.array(CompanyLimitRowSchema), unreadable: z.array(z.object({ key: z.string() }).passthrough()), ai: AiReadView, learning: CompanyLearningSwitchViewSchema }).passthrough();
const LimitsAnswer = z.object({ company: OrgIdSchema, outcome: z.enum(["applied", "replayed"]), limits: z.array(CompanyLimitRowSchema) }).passthrough();
const AiAnswer = z.object({ company: OrgIdSchema, outcome: z.enum(["applied", "replayed"]), ai: CompanyAiSourceViewSchema }).passthrough();
const LearningAnswer = z.object({ company: OrgIdSchema, outcome: z.enum(["applied", "replayed"]), learning: CompanyLearningSwitchViewSchema }).passthrough();
const Figure = z.object({ name: z.string(), spentMicros: z.number().int().nonnegative(), estimatedMicros: z.number().int().nonnegative() });
const SpendAnswer = z.object({ company: OrgIdSchema, month: z.string(), spentMicros: z.number().int().nonnegative(), estimatedMicros: z.number().int().nonnegative(), sources: z.array(Figure).max(100), steps: z.array(Figure).max(100) }).passthrough();
/** B5-HOLDS: one live project source stop as the gateway shows it (ids, a time and amounts only); unknown fields are kept and never shown. */
const SourceStopViewSchema = z.object({
  source: z.string().min(1).max(40), routeClass: z.string().min(1).max(40), project: z.string().min(1).max(200), stopId: z.string().min(1).max(128),
  stoppedAt: z.unknown().optional(), settling: z.union([z.boolean(), z.number()]).optional(), cause: z.string().max(80).optional(),
  costMicros: z.number().int().nonnegative().optional(), heldMicros: z.number().int().nonnegative().optional(), ceilingMicros: z.number().int().nonnegative().optional(),
  /** B5-HOLDS: whether an owner's or admin's Continue may clear it (an own-Bedrock overage); false for a stop only Rovara's team clears (OpenRouter, an unexpected write). Absent (an older gateway): not assumed continuable. */
  continuable: z.boolean().optional(),
}).passthrough();
const SourceStopsAnswer = z.object({ company: OrgIdSchema, stops: z.array(SourceStopViewSchema).max(500) }).passthrough();
const ContinueAnswer = z.object({ company: OrgIdSchema, outcome: z.enum(["continued", "duplicate"]) }).passthrough();
export type SourceStopView = z.infer<typeof SourceStopViewSchema>;
/** What a Continue past a source stop came to: cleared now, cleared by this same request before, calls of the project still settling (ask again shortly), the row changed (read again), or a stop only Rovara's team clears (`held`). */
export type SourceStopContinueOutcome = "continued" | "duplicate" | "settling" | "conflict" | "held";
export interface SourceStopContinue { by: string; requestId: string; source: string; routeClass: string; project: string; stopId: string }
export type CompanyRecordsRead = z.infer<typeof ReadAnswer>;
export type CompanySpendRead = z.infer<typeof SpendAnswer>;

/** What the routes need of the gateway. */
export interface CompanyRecordsGateway {
  read(company: string): Promise<CompanyRecordsRead>;
  spend(company: string, month: string): Promise<CompanySpendRead>;
  writeLimits(company: string, input: { by: string; requestId: string; rows: readonly CompanyLimitChange[] }): Promise<z.infer<typeof LimitsAnswer>>;
  writeAi(company: string, input: { by: string; requestId: string; expectedVersion: number; source: string; fallback?: readonly string[] | undefined }): Promise<z.infer<typeof AiAnswer>>;
  writeLearning(company: string, input: { by: string; requestId: string; expectedVersion: number; on: boolean }): Promise<z.infer<typeof LearningAnswer>>;
  /** B3 + B5-HOLDS: the company's live project source stops. Optional: a test double or an older wiring without it has no owner/admin Continue. */
  readSourceStops?(company: string): Promise<SourceStopView[]>;
  /** B3 + B5-HOLDS: an owner's or admin's Continue past one project source stop (the caller checked the role and wrote its audit record first). */
  continueSourceStop?(company: string, input: SourceStopContinue): Promise<SourceStopContinueOutcome>;
}

/** The 409 kinds of `sourcestop.continue` that are answers, not refusals. */
const SOURCE_STOP_409: ReadonlySet<string> = new Set(["conflict", "settling", "held"]);
const unavailable = () => agentXError("RUNTIME_UNAVAILABLE", COMPANY_RECORDS_WORDS.unavailable);

export function companyRecordsGateway(input: Omit<OfferedModelsHttpInputs, "signer" | "issuer"> & { signing: () => { signer: OfferedModelsHttpInputs["signer"]; issuer: string } | undefined }): CompanyRecordsGateway {
  /** The answer of a 409 or 400 (fixed words and codes; nothing from the gateway is echoed). */
  const refusalOf = (answer: GatewayAnswer): Error | undefined => {
    if (answer.status === 409) return answer.errorType === "unreadable" ? agentXError("CONFIG_INVALID", "A stored limit does not read, so nothing was changed. Ask an operator to fix it.") : agentXError("CHANGE_STALE", COMPANY_RECORDS_WORDS.stale);
    return answer.status === 400 ? agentXError("CONFIG_INVALID", COMPANY_RECORDS_WORDS.invalid) : undefined;
  };
  /**
   * MONEY-READ: one request through the shared client. The two reads (`records.read`, `spend.read`) are asked once more when they FAILED (no answer in time, a dropped connection, a 5xx or 429); a write is never asked again
   * here (its own request id makes a replay safe, but a person's save is answered as it stands). Why a request got no answer is logged.
   * B3: an op whose 409 is an answer (`answered409`: a source stop's `conflict`, `settling` or `held`) returns it; every other 409 is the change refusal it always was.
   */
  async function call<S extends z.ZodType>(company: string, body: Record<string, unknown>, schema: S, options: { read?: "company_records" | "company_spend"; answered409?: ReadonlySet<string> } = {}): Promise<z.infer<S> | { conflict: string }> {
    const asked = OrgIdSchema.safeParse(company);
    if (!asked.success) throw unavailable();
    const signing = input.signing();
    if (signing === undefined) throw unavailable();
    const { read, answered409 } = options;
    let refused: Error | undefined;
    try {
      return await readMoney(read ?? "company_records", { timeoutMs: input.timeoutMs ?? TIMEOUT_MS, pauseMs: input.retryPauseMs, log: input.log, words: COMPANY_RECORDS_WORDS.unavailable, ...(read === undefined ? { retry: false as const } : {}) }, async ({ signal }): Promise<z.infer<S> | { conflict: string }> => {
        const answer = await gatewayRequest({ inputs: { ...input, ...signing }, companyId: asked.data, audience: COMPANY_RECORDS_AUDIENCE, path: COMPANY_RECORDS_PATH, maxBytes: BODY_MAX_BYTES, method: "POST", body: JSON.stringify({ company: asked.data, ...body }), words: COMPANY_RECORDS_WORDS.unavailable }, signal);
        if (answer.status === 409 && answer.errorType !== undefined && answered409?.has(answer.errorType) === true) return { conflict: answer.errorType };
        refused = refusalOf(answer);
        if (answer.status !== 200) throw unusableStatus(COMPANY_RECORDS_WORDS.unavailable, answer);
        const parsed = schema.safeParse(answer.body);
        if (!parsed.success || (parsed.data as { company?: unknown }).company !== asked.data) throw new GatewayAnswerUnusableError(COMPANY_RECORDS_WORDS.unavailable, { reason: "bad_body", status: 200 });
        return parsed.data;
      });
    } catch { throw refused ?? unavailable(); }
  }
  const plain = async <S extends z.ZodType>(company: string, body: Record<string, unknown>, schema: S, read?: "company_records" | "company_spend"): Promise<z.infer<S>> => call(company, body, schema, read === undefined ? {} : { read }) as Promise<z.infer<S>>;
  return {
    readSourceStops: async (company) => (await plain(company, { op: "sourcestops.read" }, SourceStopsAnswer)).stops,
    continueSourceStop: async (company, body) => {
      const answer = await call(company, { op: "sourcestop.continue", by: body.by, requestId: body.requestId, source: body.source, routeClass: body.routeClass, project: body.project, stopId: body.stopId }, ContinueAnswer, { answered409: SOURCE_STOP_409 });
      return "conflict" in answer ? (answer.conflict === "settling" || answer.conflict === "held" ? answer.conflict : "conflict") : answer.outcome;
    },
    read: (company) => plain(company, { op: "records.read" }, ReadAnswer, "company_records"),
    spend: (company, month) => plain(company, { op: "spend.read", month }, SpendAnswer, "company_spend"),
    writeLimits: (company, body) => plain(company, { op: "limits.write", by: body.by, requestId: body.requestId, rows: body.rows }, LimitsAnswer),
    writeAi: (company, body) => plain(company, { op: "settings.write", by: body.by, requestId: body.requestId, ai: { expectedVersion: body.expectedVersion, source: body.source, ...(body.fallback === undefined ? {} : { fallback: body.fallback }) } }, AiAnswer),
    writeLearning: (company, body) => plain(company, { op: "settings.write", by: body.by, requestId: body.requestId, learning: { expectedVersion: body.expectedVersion, on: body.on } }, LearningAnswer),
  };
}

/** The gateway client for a root: the gateway's origin from the environment and the task-key signer it already holds; undefined where either is missing (the routes then say the records are not reachable). */
export function companyRecordsGatewayFromEnvironment(env: NodeJS.ProcessEnv, tokens: (() => { signer: OfferedModelsHttpInputs["signer"]; issuer: string } | undefined) | undefined, fetchImpl?: typeof fetch): CompanyRecordsGateway | undefined {
  const url = readGatewayUrl(env);
  if (typeof url !== "string" || tokens === undefined) return undefined;
  return companyRecordsGateway({ gatewayUrl: url, signing: tokens, ...(fetchImpl === undefined ? {} : { fetch: fetchImpl }) });
}

/**
 * B3 + B5-HOLDS: the task actions' host of one company's project source stops, over the gateway client. Undefined where the client is absent or does not serve the ops (the owner/admin Continue is then not offered).
 * A stop whose row does not read is left out (never guessed at).
 */
export function sourceStopHostOf(gateway: CompanyRecordsGateway | undefined, company: string): { list(): Promise<SourceStopView[]>; continue(input: SourceStopContinue): Promise<SourceStopContinueOutcome> } | undefined {
  const read = gateway?.readSourceStops?.bind(gateway), clear = gateway?.continueSourceStop?.bind(gateway);
  if (read === undefined || clear === undefined) return undefined;
  // Only the stops an owner's or admin's Continue may clear (`continuable: true`): an operator-only stop, or one an older gateway does not mark, is never sent.
  return { list: async () => (await read(company)).filter((stop) => stop.continuable === true), continue: (input) => clear(company, input) };
}

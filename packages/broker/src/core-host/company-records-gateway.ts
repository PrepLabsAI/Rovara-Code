// Code's broker asks the model gateway for ONE company's limits, AI choice and lessons switch, and saves them there (COMPANY-MOVE part A). The gateway owns these records (it enforces them on every call); this file is the
// only place the broker calls it for them.
//
//   POST <gateway>/v1/service/company-records   authorization: Bearer <service token>   (typ rovara-service+jwt, aud "rovara-model-gateway-company-records", cid = the company, signed by the install's TASK key)
//     { company, op: "records.read" }
//     { company, op: "spend.read", month }       the company's month by AI source and by step (the meter's counters)
//     { company, op: "limits.write",   by, requestId, rows: [{ scope, period, amountMicros | null, expectedVersion }] }
//     { company, op: "settings.write", by, requestId, ai: { expectedVersion, source, fallback? } | learning: { expectedVersion, on } }
//
// Every answer must name the SAME company that was asked about. A 409 is `CHANGE_STALE` (nothing was written) or, when a stored record does not read, `CONFIG_INVALID`; a 400 is `CONFIG_INVALID`; everything else (a gateway that
// does not serve the route yet, a refusal, a slow or garbled answer) is `RUNTIME_UNAVAILABLE` in fixed words: nothing is guessed and nothing from the gateway is echoed.
import { z } from "zod";
import { OrgIdSchema, agentXError } from "@agentx/contracts";
import { COMPANY_RECORDS_WORDS, CompanyAiSourceViewSchema, CompanyLearningSwitchViewSchema, CompanyLimitRowSchema, type CompanyLimitChange } from "@preplabsai/rovara-code-api";
import { readGatewayUrl } from "./gateway-model-access.js";
import { boundedText, signServiceToken, type OfferedModelsHttpInputs } from "./offered-models-http.js";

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
export type CompanyRecordsRead = z.infer<typeof ReadAnswer>;
export type CompanySpendRead = z.infer<typeof SpendAnswer>;

/** What the routes need of the gateway. */
export interface CompanyRecordsGateway {
  read(company: string): Promise<CompanyRecordsRead>;
  spend(company: string, month: string): Promise<CompanySpendRead>;
  writeLimits(company: string, input: { by: string; requestId: string; rows: readonly CompanyLimitChange[] }): Promise<z.infer<typeof LimitsAnswer>>;
  writeAi(company: string, input: { by: string; requestId: string; expectedVersion: number; source: string; fallback?: readonly string[] | undefined }): Promise<z.infer<typeof AiAnswer>>;
  writeLearning(company: string, input: { by: string; requestId: string; expectedVersion: number; on: boolean }): Promise<z.infer<typeof LearningAnswer>>;
}

const unavailable = () => agentXError("RUNTIME_UNAVAILABLE", COMPANY_RECORDS_WORDS.unavailable);

export function companyRecordsGateway(input: Omit<OfferedModelsHttpInputs, "signer" | "issuer"> & { signing: () => { signer: OfferedModelsHttpInputs["signer"]; issuer: string } | undefined }): CompanyRecordsGateway {
  async function call<S extends z.ZodType>(company: string, body: Record<string, unknown>, schema: S): Promise<z.infer<S>> {
    const asked = OrgIdSchema.safeParse(company);
    if (!asked.success) throw unavailable();
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { abort.abort(); reject(unavailable()); }, input.timeoutMs ?? TIMEOUT_MS); });
    const run = async (): Promise<z.infer<S>> => {
      const signing = input.signing();
      if (signing === undefined) throw unavailable();
      const token = await signServiceToken({ ...signing, ...(input.now === undefined ? {} : { now: input.now }) }, asked.data, COMPANY_RECORDS_AUDIENCE);
      const response = await (input.fetch ?? fetch)(`${input.gatewayUrl.replace(/\/+$/u, "")}${COMPANY_RECORDS_PATH}`, {
        method: "POST", redirect: "error", signal: abort.signal, body: JSON.stringify({ company: asked.data, ...body }),
        headers: { accept: "application/json", "content-type": "application/json", authorization: `Bearer ${token}` },
      });
      const text = await boundedText(response, BODY_MAX_BYTES).catch(() => undefined);
      if (response.status === 409) {
        let kind: unknown;
        try { kind = (JSON.parse(text ?? "") as { error?: { type?: unknown } }).error?.type; } catch { kind = undefined; }
        throw kind === "unreadable" ? agentXError("CONFIG_INVALID", "A stored limit does not read, so nothing was changed. Ask an operator to fix it.") : agentXError("CHANGE_STALE", COMPANY_RECORDS_WORDS.stale);
      }
      if (response.status === 400) throw agentXError("CONFIG_INVALID", COMPANY_RECORDS_WORDS.invalid);
      if (response.status !== 200 || text === undefined) throw unavailable();
      const parsed = schema.safeParse(JSON.parse(text));
      if (!parsed.success || (parsed.data as { company?: unknown }).company !== asked.data) throw unavailable();
      return parsed.data;
    };
    try { return await Promise.race([run(), deadline]); } catch (error) {
      if (error !== null && typeof error === "object" && "code" in error && typeof (error).code === "string") throw error;
      throw unavailable();
    } finally { clearTimeout(timer); deadline.catch(() => undefined); }
  }
  return {
    read: (company) => call(company, { op: "records.read" }, ReadAnswer),
    spend: (company, month) => call(company, { op: "spend.read", month }, SpendAnswer),
    writeLimits: (company, body) => call(company, { op: "limits.write", by: body.by, requestId: body.requestId, rows: body.rows }, LimitsAnswer),
    writeAi: (company, body) => call(company, { op: "settings.write", by: body.by, requestId: body.requestId, ai: { expectedVersion: body.expectedVersion, source: body.source, ...(body.fallback === undefined ? {} : { fallback: body.fallback }) } }, AiAnswer),
    writeLearning: (company, body) => call(company, { op: "settings.write", by: body.by, requestId: body.requestId, learning: { expectedVersion: body.expectedVersion, on: body.on } }, LearningAnswer),
  };
}

/** The gateway client for a root: the gateway's origin from the environment and the task-key signer it already holds; undefined where either is missing (the routes then say the records are not reachable). */
export function companyRecordsGatewayFromEnvironment(env: NodeJS.ProcessEnv, tokens: (() => { signer: OfferedModelsHttpInputs["signer"]; issuer: string } | undefined) | undefined, fetchImpl?: typeof fetch): CompanyRecordsGateway | undefined {
  const url = readGatewayUrl(env);
  if (typeof url !== "string" || tokens === undefined) return undefined;
  return companyRecordsGateway({ gatewayUrl: url, signing: tokens, ...(fetchImpl === undefined ? {} : { fetch: fetchImpl }) });
}

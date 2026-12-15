// The company's per-task cap, asked of the gateway that enforces it (pricing review PR 12, finding F2). A task's limit is derived from its estimate and must never be above the company's own per-task maximum; the
// install's setting and the project's own limit are the broker's, but the company's per-task budget lives in the gateway's company settings (`task-cap-read.ts` there). This reads it, signed with the task key like the
// other service reads, and folds it into the one per-task maximum every check and screen reads (`withCompanyTaskCap`), so the limit shown is the limit the gateway will enforce.
//
// An answer that is not a number (the company sets no per-task cap, an older gateway without the route, no answer in time) is "no company cap known": the maximum is then the install's and the project's, and the
// gateway still refuses a call over its own cap. That can only make a shown limit too high for a moment, never leave a task unlimited, and never refuses a start by itself. Answers are remembered for 30 seconds
// (10 when there was none), so the per-call checks do not each ask.
import { z } from "zod";
import { OrgIdSchema, TASK_CEILING_BOOTSTRAP_USD } from "@agentx/contracts";
import type { TokenSigner } from "../developer/tokens.js";
import { readGatewayUrl } from "./gateway-model-access.js";
import { boundedText, signServiceToken, type OfferedModelsHttpInputs } from "./offered-models-http.js";
import type { ProjectTaskCap } from "./hosted-modules.js";
import { GatewayAnswerUnusableError, GatewayReadFailedError, isReadFailure, isTransientStatus, isUnusableAnswer, lastGoodMemo, withOneQuickRetry } from "./gateway-read-retry.js";

export const TASK_CAP_READ_AUDIENCE = "rovara-model-gateway-task-cap";
const micros = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
// `taskDefaultMicros`: the company's default task limit (owner decision 2026-12-06), present only when the company set one; an older gateway never sends it.
const answer = z.object({ version: z.literal(1), company: z.string(), project: z.string(), taskCapMicros: micros.nullable(), taskDefaultMicros: micros.optional() }).strict();
const PROJECT = /^[a-z][a-z0-9-]{0,62}$/u;
const KNOWN_FOR_MS = 30_000;
const UNKNOWN_FOR_MS = 10_000;
/** How long the last answer that was really read may stand in when a refresh fails to get one. */
export const LAST_GOOD_FOR_MS = 10 * 60_000;

/** The company's per-task cap in micros, or undefined when none is known. Never throws. */
export type CompanyTaskCapReader = (companyId: string, project: string, taskId?: string) => Promise<number | undefined>;
/** The company's default task limit in micros (the ceiling of a project that sets none), or undefined when it sets none or none is known. Never throws. */
export type CompanyTaskDefaultReader = CompanyTaskCapReader;
/** What one ask of the gateway answers: the per-task hard cap and the default task limit, each undefined when none is known. */
export interface CompanyTaskFigures { capMicros: number | undefined; defaultMicros: number | undefined }
const NONE: CompanyTaskFigures = { capMicros: undefined, defaultMicros: undefined };

/** The cap alone, as the first reader of this file answered it (one ask serves both figures, remembered together). */
export function companyTaskCapReader(input: OfferedModelsHttpInputs): CompanyTaskCapReader {
  const figures = companyTaskFiguresReader(input);
  return async (companyId, project) => (await figures(companyId, project)).capMicros;
}

export const COMPANY_TASK_CAP_READ_FAILED = "the company's per-task budget could not be read";
/**
 * One try of the gateway's answer: the figures, or a throw. Only an answer that was RECEIVED and cannot be used (a 4xx, a body that is not the expected shape) is `GatewayAnswerUnusableError`; every other way of not getting a figure
 * (the signature, no answer in time, a dropped connection, a 5xx or 429, a body cut off) is `GatewayReadFailedError`, which is asked once more and again at the run-start gate.
 */
async function askOnce(input: OfferedModelsHttpInputs, companyId: string, project: string, timeoutMs: number): Promise<CompanyTaskFigures> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  const unusable = (): Error => new GatewayAnswerUnusableError(COMPANY_TASK_CAP_READ_FAILED);
  try {
    const token = await signServiceToken(input, companyId, TASK_CAP_READ_AUDIENCE);
    const response = await (input.fetch ?? fetch)(`${input.gatewayUrl.replace(/\/+$/u, "")}/v1/service/companies/${companyId}/task-cap/${project}`, { method: "GET", redirect: "error", signal: abort.signal, headers: { accept: "application/json", authorization: `Bearer ${token}` } });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      throw isTransientStatus(response.status) ? new GatewayReadFailedError(COMPANY_TASK_CAP_READ_FAILED) : unusable();
    }
    let text: string;
    try { text = await boundedText(response, 4_096); } catch { throw abort.signal.aborted ? new GatewayReadFailedError(COMPANY_TASK_CAP_READ_FAILED) : unusable(); }
    let parsed: ReturnType<typeof answer.safeParse>;
    try { parsed = answer.safeParse(JSON.parse(text)); } catch { throw unusable(); }
    if (!parsed.success || parsed.data.company !== companyId || parsed.data.project !== project) throw unusable();
    return { capMicros: parsed.data.taskCapMicros ?? undefined, defaultMicros: parsed.data.taskDefaultMicros };
  } catch (error) {
    throw isUnusableAnswer(error) || isReadFailure(error) ? error : new GatewayReadFailedError(COMPANY_TASK_CAP_READ_FAILED);
  } finally { clearTimeout(timer); }
}

/**
 * One ask of the gateway, STRICT: the figures, or a throw for anything but a 200 with exactly the expected body (a company that sets no cap answers 200 with a null cap: that is a figure, not a failure). A read that FAILED
 * (`GatewayReadFailedError`: no answer in time, a dropped connection, a 5xx or 429) is asked once more, quickly and within twice the time of one try; an answer that was received and is unusable is not asked again.
 */
async function askCompanyTaskFigures(input: OfferedModelsHttpInputs, companyId: string, project: string): Promise<CompanyTaskFigures> {
  return withOneQuickRetry({ timeoutMs: input.timeoutMs ?? 4_000, pauseMs: input.retryPauseMs }, (timeoutMs) => askOnce(input, companyId, project, timeoutMs));
}

/**
 * The strict reader for one install's gateway and task key (what the helper function answers with): the figures, or a throw (fixed words) when the company or project is malformed, the gateway cannot be asked, does not
 * answer in time, or answers anything but a valid 200. Nothing is remembered: the caller decides how long an answer stands.
 */
export function companyTaskFiguresStrictReader(input: OfferedModelsHttpInputs): (companyId: string, project: string) => Promise<CompanyTaskFigures> {
  return async (companyId, project) => {
    if (!OrgIdSchema.safeParse(companyId).success || !PROJECT.test(project)) throw new GatewayAnswerUnusableError(COMPANY_TASK_CAP_READ_FAILED);
    return askCompanyTaskFigures(input, companyId, project);
  };
}

export function companyTaskFiguresReader(input: OfferedModelsHttpInputs): (companyId: string, project: string) => Promise<CompanyTaskFigures> {
  const now = input.now ?? Date.now;
  const remembered = new Map<string, { value: CompanyTaskFigures; until: number }>();
  // The last answer that was really read, kept for `LAST_GOOD_FOR_MS` and used only when a refresh FAILS to get an answer (never when the gateway answers with another figure: that figure wins at once). The gateway enforces its
  // own cap on every call whatever this says, so a company's per-task cap that changed in the last minutes can only make a SHOWN limit stale for a moment, never leave a task above the gateway's cap.
  const lastGood = lastGoodMemo<CompanyTaskFigures>(now, LAST_GOOD_FOR_MS);
  const ask = async (key: string, companyId: string, project: string): Promise<{ value: CompanyTaskFigures; stale: boolean }> => {
    try {
      const value = await askCompanyTaskFigures(input, companyId, project);
      lastGood.keep(key, value);
      return { value, stale: false };
    } catch (error) {
      const held = isReadFailure(error) ? lastGood.get(key) : undefined;
      return held === undefined ? { value: NONE, stale: false } : { value: held, stale: true };
    }
  };
  return async (companyId, project) => {
    if (!OrgIdSchema.safeParse(companyId).success || !PROJECT.test(project)) return NONE;
    const key = `${companyId}/${project}`;
    const known = remembered.get(key);
    if (known !== undefined && known.until > now()) return known.value;
    const { value, stale } = await ask(key, companyId, project);
    // A stale answer is asked for again soon (as an unknown one is), not for another 30 seconds.
    remembered.set(key, { value, until: now() + (stale || (value.capMicros === undefined && value.defaultMicros === undefined) ? UNKNOWN_FOR_MS : KNOWN_FOR_MS) });
    if (remembered.size > 500) for (const [old, entry] of remembered) if (entry.until <= now()) remembered.delete(old);
    return value;
  };
}

/** The readers (cap, default) for the install's own gateway and task key, sharing one ask, or none where either is not set up. */
export function companyTaskReadersFromEnvironment(env: NodeJS.ProcessEnv, taskTokens: (() => { signer: TokenSigner; issuer: string } | undefined) | undefined): { cap: CompanyTaskCapReader; default: CompanyTaskDefaultReader } | undefined {
  const gatewayUrl = readGatewayUrl(env);
  if (typeof gatewayUrl !== "string" || taskTokens === undefined) return undefined;
  let reader: ((companyId: string, project: string) => Promise<CompanyTaskFigures>) | undefined;
  const figures = async (companyId: string, project: string): Promise<CompanyTaskFigures> => {
    const tokens = taskTokens();
    if (tokens === undefined) return NONE;
    // One reader (and its 30-second memory) for the life of the process.
    reader ??= companyTaskFiguresReader({ gatewayUrl, ...tokens });
    return reader(companyId, project);
  };
  return { cap: async (companyId, project) => (await figures(companyId, project)).capMicros, default: async (companyId, project) => (await figures(companyId, project)).defaultMicros };
}

/**
 * The ceiling of a project's tasks, in micros (owner decision 2026-12-06): the project's own setting, else the company's default task limit, else none here (the bootstrap stands downstream), and never above the company's per-task
 * hard cap (the gateway's, which holds every task of the company to it): the cap bounds the ceiling, it is not the ceiling. With no company reader this is the project's own read. The project's own read keeps its rule (it throws when
 * it cannot be read, and the caller refuses); the company's never throws.
 */
export function withCompanyTaskCap(projectTaskCap: ProjectTaskCap, company: CompanyTaskCapReader | undefined, companyDefault?: CompanyTaskDefaultReader): ProjectTaskCap {
  if (company === undefined) return projectTaskCap;
  // The hard cap rides along (`ProjectTaskCap.hardCap`), so the most a task's limit may be raised to is never above what the gateway holds the task to.
  return Object.assign(async (companyId: string, project: string, taskId?: string) => {
    const own = await projectTaskCap(companyId, project, taskId);
    const cap = await company(companyId, project, taskId);
    const base = own ?? await companyDefault?.(companyId, project, taskId);
    // No project figure and no company default: the bootstrap ceiling is what a task has, and a lower hard cap still bounds it.
    if (base === undefined) return cap === undefined ? undefined : Math.min(cap, TASK_CEILING_BOOTSTRAP_USD * 1_000_000);
    return cap === undefined ? base : Math.min(base, cap);
  }, { hardCap: company });
}

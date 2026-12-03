// The company's per-task cap, asked of the gateway that enforces it (pricing review PR 12, finding F2). A task's limit is derived from its estimate and must never be above the company's own per-task maximum; the
// install's setting and the project's own limit are the broker's, but the company's per-task budget lives in the gateway's company settings (`task-cap-read.ts` there). This reads it, signed with the task key like the
// other service reads, and folds it into the one per-task maximum every check and screen reads (`withCompanyTaskCap`), so the limit shown is the limit the gateway will enforce.
//
// An answer that is not a number (the company sets no per-task cap, an older gateway without the route, no answer in time) is "no company cap known": the maximum is then the install's and the project's, and the
// gateway still refuses a call over its own cap. That can only make a shown limit too high for a moment, never leave a task unlimited, and never refuses a start by itself. Answers are remembered for 30 seconds
// (10 when there was none), so the per-call checks do not each ask.
import { z } from "zod";
import { OrgIdSchema } from "@agentx/contracts";
import type { TokenSigner } from "../developer/tokens.js";
import { readGatewayUrl } from "./gateway-model-access.js";
import { boundedText, signServiceToken, type OfferedModelsHttpInputs } from "./offered-models-http.js";
import type { ProjectTaskCap } from "./hosted-modules.js";

export const TASK_CAP_READ_AUDIENCE = "rovara-model-gateway-task-cap";
const answer = z.object({ version: z.literal(1), company: z.string(), project: z.string(), taskCapMicros: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable() }).strict();
const PROJECT = /^[a-z][a-z0-9-]{0,62}$/u;
const KNOWN_FOR_MS = 30_000;
const UNKNOWN_FOR_MS = 10_000;

/** The company's per-task cap in micros, or undefined when none is known. Never throws. */
export type CompanyTaskCapReader = (companyId: string, project: string) => Promise<number | undefined>;

export function companyTaskCapReader(input: OfferedModelsHttpInputs): CompanyTaskCapReader {
  const now = input.now ?? Date.now;
  const remembered = new Map<string, { value: number | undefined; until: number }>();
  const ask = async (companyId: string, project: string): Promise<number | undefined> => {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), input.timeoutMs ?? 4_000);
    try {
      const token = await signServiceToken(input, companyId, TASK_CAP_READ_AUDIENCE);
      const response = await (input.fetch ?? fetch)(`${input.gatewayUrl.replace(/\/+$/u, "")}/v1/service/companies/${companyId}/task-cap/${project}`, { method: "GET", redirect: "error", signal: abort.signal, headers: { accept: "application/json", authorization: `Bearer ${token}` } });
      if (response.status !== 200) { await response.body?.cancel().catch(() => undefined); return undefined; }
      const parsed = answer.safeParse(JSON.parse(await boundedText(response, 4_096)));
      return parsed.success && parsed.data.company === companyId && parsed.data.project === project ? parsed.data.taskCapMicros ?? undefined : undefined;
    } catch { return undefined; } finally { clearTimeout(timer); }
  };
  return async (companyId, project) => {
    if (!OrgIdSchema.safeParse(companyId).success || !PROJECT.test(project)) return undefined;
    const key = `${companyId}/${project}`;
    const known = remembered.get(key);
    if (known !== undefined && known.until > now()) return known.value;
    const value = await ask(companyId, project);
    remembered.set(key, { value, until: now() + (value === undefined ? UNKNOWN_FOR_MS : KNOWN_FOR_MS) });
    if (remembered.size > 500) for (const [stale, entry] of remembered) if (entry.until <= now()) remembered.delete(stale);
    return value;
  };
}

/** The reader for the install's own gateway and task key, or none where either is not set up. */
export function companyTaskCapReaderFromEnvironment(env: NodeJS.ProcessEnv, taskTokens: (() => { signer: TokenSigner; issuer: string } | undefined) | undefined): CompanyTaskCapReader | undefined {
  const gatewayUrl = readGatewayUrl(env);
  if (typeof gatewayUrl !== "string" || taskTokens === undefined) return undefined;
  let reader: CompanyTaskCapReader | undefined;
  return async (companyId, project) => {
    const tokens = taskTokens();
    if (tokens === undefined) return undefined;
    // One reader (and its 30-second memory) for the life of the process.
    reader ??= companyTaskCapReader({ gatewayUrl, ...tokens });
    return reader(companyId, project);
  };
}

/**
 * A project's per-task limit read together with the company's: the lower of the two, so the one maximum every check and screen reads is never above what the gateway holds the company to. The project's own read
 * keeps its rule (it throws when it cannot be read, and the caller refuses); the company's never throws.
 */
export function withCompanyTaskCap(projectTaskCap: ProjectTaskCap, company: CompanyTaskCapReader | undefined): ProjectTaskCap {
  if (company === undefined) return projectTaskCap;
  return async (companyId, project) => {
    const own = await projectTaskCap(companyId, project);
    const theirs = await company(companyId, project);
    return own === undefined ? theirs : theirs === undefined ? own : Math.min(own, theirs);
  };
}

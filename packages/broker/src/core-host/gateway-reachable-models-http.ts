import { OrgIdSchema } from "@agentx/contracts";
import { parseReachableSnapshot, proposalInput, type ProposalInput, type ReachableSnapshot } from "@preplabsai/rovara-gateway-client/reachable-models";
import { readGatewayUrl } from "./gateway-model-access.js";
import { boundedText, signServiceToken, type OfferedModelsHttpInputs } from "./offered-models-http.js";

/** The gateway's token audience for this route (its own: a token for another service route never opens it). */
export const REACHABLE_MODELS_AUDIENCE = "rovara-model-gateway-reachable-models";
const BODY_MAX_BYTES = 1_048_576;
const READ_TIMEOUT_MS = 4_000;
/** A refresh checks models (each a small real call to the company's own provider), so it is given longer than a read: above the gateway's own refresh limit (90 s) plus its write limit (15 s), so a refresh that runs to its limits is still answered. */
export const REFRESH_TIMEOUT_MS = 120_000;

/** What the gateway says of one company's reachable models: the snapshot, with whether it was just taken and whether it is over a day old. `none`: nothing connected or nothing yet read. */
export type ReachableModelsAnswer = { state: "available"; snapshot: ReachableSnapshot; refreshed: boolean; stale: boolean } | { state: "none" };
export interface ReachableModelsReader {
  /** The stored snapshot (the gateway refreshes one over a day old before answering). undefined: the read failed (the caller keeps what it had; this is never "no models"). */
  read(companyId: string): Promise<ReachableModelsAnswer | undefined>;
  /** Refresh now (on connect, or a person pressed Check again). The gateway answers the stored snapshot when one was just taken. undefined: the read failed. */
  refresh(companyId: string): Promise<ReachableModelsAnswer | undefined>;
  /** Steps A and B of the model-proposal rule over the company's snapshot (facts only: which models can be proposed and at what price on Rovara's call mix). undefined: no snapshot could be read. */
  proposalInput(companyId: string, nowMs?: number): Promise<ProposalInput | undefined>;
}

/**
 * The company's reachable models from the gateway (`GET` and `POST /v1/service/companies/<id>/reachable-models`, signed with the install's task key like every other service read). The gateway reads each source with the
 * company's OWN key or role; nothing of those reaches this process. A read that fails, or an answer that does not parse exactly, is undefined: never a partial list that looks complete.
 */
export function reachableModelsReader(input: Omit<OfferedModelsHttpInputs, "signer" | "issuer"> & { signing: () => { signer: OfferedModelsHttpInputs["signer"]; issuer: string } | undefined }): ReachableModelsReader {
  const call = async (companyId: string, method: "GET" | "POST", timeoutMs: number): Promise<ReachableModelsAnswer | undefined> => {
    if (!OrgIdSchema.safeParse(companyId).success) return undefined;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<undefined>((resolve) => { timer = setTimeout(() => { abort.abort(); resolve(undefined); }, input.timeoutMs ?? timeoutMs); });
    const read = async (): Promise<ReachableModelsAnswer | undefined> => {
      const signing = input.signing();
      if (signing === undefined) return undefined;
      const token = await signServiceToken({ ...signing, ...(input.now === undefined ? {} : { now: input.now }) }, companyId, REACHABLE_MODELS_AUDIENCE);
      const response = await (input.fetch ?? fetch)(`${input.gatewayUrl.replace(/\/+$/u, "")}/v1/service/companies/${companyId}/reachable-models`, {
        method, redirect: "error", signal: abort.signal, headers: { accept: "application/json", authorization: `Bearer ${token}` },
      });
      if (response.status !== 200) { await response.body?.cancel().catch(() => undefined); return undefined; }
      const body = JSON.parse(await boundedText(response, BODY_MAX_BYTES)) as { state?: unknown; snapshot?: unknown; refreshed?: unknown; stale?: unknown } | null;
      if (body?.state === "none") return { state: "none" };
      if (body?.state !== "available" || typeof body.refreshed !== "boolean" || typeof body.stale !== "boolean") return undefined;
      const snapshot = parseReachableSnapshot(body.snapshot);
      return snapshot === undefined || snapshot.companyId !== companyId ? undefined : { state: "available", snapshot, refreshed: body.refreshed, stale: body.stale };
    };
    try { return await Promise.race([read(), deadline]); } catch { return undefined; } finally { clearTimeout(timer); }
  };
  return {
    read: (companyId) => call(companyId, "GET", READ_TIMEOUT_MS),
    refresh: (companyId) => call(companyId, "POST", REFRESH_TIMEOUT_MS),
    async proposalInput(companyId, nowMs) {
      const answer = await call(companyId, "GET", READ_TIMEOUT_MS);
      if (answer === undefined) return undefined;
      return proposalInput(answer.state === "available" ? answer.snapshot : { models: [] }, nowMs ?? input.now?.() ?? Date.now());
    },
  };
}

/** The reader for a root: the gateway's origin and the task-key signer it already holds; undefined where either is missing. */
export function reachableModelsReaderFor(gatewayUrl: string | undefined, tokens: (() => { signer: OfferedModelsHttpInputs["signer"]; issuer: string } | undefined) | undefined): ReachableModelsReader | undefined {
  if (gatewayUrl === undefined || tokens === undefined) return undefined;
  return reachableModelsReader({ gatewayUrl, signing: tokens });
}
/** As `reachableModelsReaderFor`, with the gateway's origin read from the deployment's environment (none, or a malformed one: no reader). */
export function reachableModelsReaderFromEnvironment(env: NodeJS.ProcessEnv, tokens: (() => { signer: OfferedModelsHttpInputs["signer"]; issuer: string } | undefined) | undefined): ReachableModelsReader | undefined {
  const url = readGatewayUrl(env);
  return reachableModelsReaderFor(typeof url === "string" ? url : undefined, tokens);
}

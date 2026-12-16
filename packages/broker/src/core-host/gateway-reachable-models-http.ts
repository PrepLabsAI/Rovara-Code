import { OrgIdSchema } from "@agentx/contracts";
import { parseReachableSnapshot, proposalInput, type ProposalInput, type ReachableSnapshot } from "@preplabsai/rovara-gateway-client/reachable-models";
import type { OfferedModelsHttpInputs } from "./offered-models-http.js";
import { GatewayAnswerUnusableError, gatewayRequest, readMoney, unusableStatus } from "./gateway-read-retry.js";

/** The gateway's token audience for this route (its own: a token for another service route never opens it). */
export const REACHABLE_MODELS_AUDIENCE = "rovara-model-gateway-reachable-models";
const BODY_MAX_BYTES = 1_048_576;
const READ_TIMEOUT_MS = 4_000;
const WORDS = "the reachable models could not be read";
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
    const signing = input.signing();
    if (signing === undefined) return undefined;
    // MONEY-READ: the shared client; a read (GET) that FAILED is asked once more, a refresh (POST: it checks models with real calls) never is. Why is logged.
    try {
      return await readMoney("reachable_models", { timeoutMs: input.timeoutMs ?? timeoutMs, pauseMs: input.retryPauseMs, log: input.log, words: WORDS, ...(method === "POST" ? { retry: false as const } : {}) }, async ({ signal }) => {
        const answer = await gatewayRequest({ inputs: { ...input, ...signing }, companyId, audience: REACHABLE_MODELS_AUDIENCE, path: `/v1/service/companies/${companyId}/reachable-models`, maxBytes: BODY_MAX_BYTES, method, words: WORDS }, signal);
        if (answer.status !== 200) throw unusableStatus(WORDS, answer);
        const body = answer.body as { state?: unknown; snapshot?: unknown; refreshed?: unknown; stale?: unknown } | null;
        if (body?.state === "none") return { state: "none" as const };
        const snapshot = body?.state === "available" && typeof body.refreshed === "boolean" && typeof body.stale === "boolean" ? parseReachableSnapshot(body.snapshot) : undefined;
        if (snapshot === undefined || snapshot.companyId !== companyId) throw new GatewayAnswerUnusableError(WORDS, { reason: "bad_body", status: 200 });
        return { state: "available" as const, snapshot, refreshed: body!.refreshed as boolean, stale: body!.stale as boolean };
      });
    } catch { return undefined; }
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


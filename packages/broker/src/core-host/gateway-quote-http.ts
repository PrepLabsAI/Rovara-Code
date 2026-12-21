import { RateQuoteV1Schema, OrgIdSchema, type RateQuoteV1 } from "@agentx/contracts";
import { readGatewayUrl } from "./gateway-model-access.js";
import type { OfferedModelsHttpInputs, TaskKeyTokens } from "./offered-models-http.js";
import { GatewayAnswerUnusableError, gatewayRequest, readMoney, unusableStatus } from "./gateway-read-retry.js";

/** A quote is kept this long at most (and never past its own expiry), so a booking burst reads the gateway once. */
const QUOTE_CACHE_MS = 60_000;
/** A read that found nothing is not asked again this soon. */
const MISS_CACHE_MS = 15_000;
const BODY_MAX_BYTES = 65_536;
const WORDS = "the rate quote could not be read";

export type GatewayQuoteReader = (companyId: string, model: string) => Promise<RateQuoteV1 | undefined>;

/**
 * The gateway's full rate quote for one company's source and model (`GET /v1/service/companies/<id>/rate-quote?model=`, the route the run price already comes from; no new gateway route, token audience or permission).
 * Task cost truth: the quote prices a hosted call at the rates the gateway settles it at (source-bound, with every long-context band and both cache-write rates). It is for PRICING only; a read that fails,
 * is stale or does not parse answers undefined (the caller keeps its own price). Cached per company and model for at most a minute.
 */
export function gatewayRateQuoteReader(input: Omit<OfferedModelsHttpInputs, "signer" | "issuer"> & { signing: () => TaskKeyTokens | undefined }): GatewayQuoteReader {
  const cache = new Map<string, { until: number; quote: RateQuoteV1 | undefined }>();
  return async (companyId, model) => {
    if (!OrgIdSchema.safeParse(companyId).success || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/u.test(model)) return undefined;
    const now = input.now?.() ?? Date.now();
    const key = `${companyId}\n${model}`;
    const kept = cache.get(key);
    if (kept !== undefined && kept.until > now) return kept.quote;
    // MONEY-READ: the shared client (one try held to its time, one quick retry of a read that FAILED, why logged); every way of not getting a quote is no quote (the caller keeps its own price).
    const signing = input.signing();
    let quote: RateQuoteV1 | undefined;
    try {
      quote = signing === undefined ? undefined : await readMoney("pricing_quote", { timeoutMs: input.timeoutMs, pauseMs: input.retryPauseMs, log: input.log, words: WORDS }, async ({ signal }) => {
        const answer = await gatewayRequest({ inputs: { ...input, ...signing }, companyId, audience: "rovara-model-gateway-rate-quote", path: `/v1/service/companies/${companyId}/rate-quote?${new URLSearchParams({ model }).toString()}`, maxBytes: BODY_MAX_BYTES, words: WORDS }, signal);
        if (answer.status !== 200) throw unusableStatus(WORDS, answer);
        const body = answer.body as { state?: unknown; value?: unknown } | null;
        const parsed = body?.state === "available" ? RateQuoteV1Schema.safeParse(body.value) : undefined;
        if (parsed === undefined || !parsed.success) throw new GatewayAnswerUnusableError(WORDS, { reason: "bad_body", status: 200 });
        // PQ-1220: the quote is judged at the time its answer ARRIVES, never at the time the ask began. The gateway stamps `asOf` while it handles the ask, so it is always later than the clock read before the ask
        // went out; judged against that earlier clock, every quote looked dated in the future and was refused as "expired" (the one cause of the 4,956 `money_read.failed` lines of 7 days; the preview reader reads its clock after the answer).
        const arrived = input.now?.() ?? Date.now();
        if (Date.parse(parsed.data.asOf) > arrived || Date.parse(parsed.data.expiresAt) <= arrived) throw new GatewayAnswerUnusableError(WORDS, { reason: "expired", status: 200 });
        return parsed.data;
      });
    } catch { quote = undefined; }
    cache.set(key, { until: quote === undefined ? now + MISS_CACHE_MS : Math.min(now + QUOTE_CACHE_MS, Date.parse(quote.expiresAt)), quote });
    if (cache.size > 512) for (const [old, row] of cache) { if (row.until <= now) cache.delete(old); }
    return quote;
  };
}

/** The reader for a root: the gateway's origin and the task-key signer it already holds; undefined where either is missing (no quote, the table prices). One reader, so its cache is shared. */
export function gatewayRateQuoteReaderFor(gatewayUrl: string | undefined, tokens: (() => TaskKeyTokens | undefined) | undefined): GatewayQuoteReader | undefined {
  if (gatewayUrl === undefined || tokens === undefined) return undefined;
  const read = gatewayRateQuoteReader({ gatewayUrl, signing: tokens });
  return async (companyId, model) => { try { return await read(companyId, model); } catch { return undefined; } };
}

/** As `gatewayRateQuoteReaderFor`, with the gateway's origin read from the deployment's environment (none, or a malformed one: no reader). */
export function gatewayRateQuoteReaderFromEnvironment(env: NodeJS.ProcessEnv, tokens: (() => TaskKeyTokens | undefined) | undefined): GatewayQuoteReader | undefined {
  const url = readGatewayUrl(env);
  return gatewayRateQuoteReaderFor(typeof url === "string" ? url : undefined, tokens);
}

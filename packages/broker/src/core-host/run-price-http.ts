import { RunPriceSchema, OrgIdSchema, runPriceWithBaseBand, type RunPrice } from "@agentx/contracts";
import type { OfferedModelsHttpInputs } from "./offered-models-http.js";
import { gatewayRequest, isReadFailure, moneyReadDetailOf, readMoney, unusableStatus } from "./gateway-read-retry.js";
import { runPriceMiss, type RunPriceMiss } from "../core/model-gateway/cx-a/run-price.js";
/** The header (never a query key, which a gateway from before it would refuse) that tells the gateway this quote is for the answers purpose: it is ignored by a gateway that does not know it. */
export const QUOTE_PURPOSE_HEADER = "x-rovara-quote-purpose";
const WORDS = "the run price could not be read";
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/u;

/** The answer of a gateway that has no price for the model (rate-quote.ts): `{ state: "unavailable", reason: "missing_price" }`. */
const saysNotPriced = (body: unknown): boolean => body !== null && typeof body === "object" && (body as { state?: unknown }).state === "unavailable" && (body as { reason?: unknown }).reason === "missing_price";

/** Why a 200 body is no price for this company and model now: undefined when it is one. */
function missOfBody(body: { runPrice?: unknown } | null, companyId: string, model: string, now: number): RunPriceMiss | undefined {
  if (saysNotPriced(body)) return runPriceMiss("not_priced", { status: 200, bodyReason: "missing_price" });
  const parsed = RunPriceSchema.safeParse(body?.runPrice);
  if (!parsed.success) return runPriceMiss("unusable", { status: 200, reason: "bad_body" });
  if (parsed.data.companyId !== companyId) return runPriceMiss("other_company", { status: 200 });
  if (parsed.data.model !== model) return runPriceMiss("other_model", { status: 200, gotModel: parsed.data.model });
  if (parsed.data.expiresAt <= now) return runPriceMiss("expired", { status: 200 });
  return undefined;
}

/**
 * MONEY-READ: the signed company price read (never a display-price or cross-provider catalog substitute), with WHY when there is no price (`RunPriceMiss`: the read failed, the gateway has no price, the answer is of
 * another company or model or has expired, the read was refused before it was sent, or the gateway answered a 4xx; with the HTTP status and the gateway's own reason code). One shared client (`readMoney`): a read
 * that FAILED is asked once more, quickly; an answer that was received and is unusable is not. `purpose: "answers"` (the hosted answers and the Slack chat only) asks the gateway to quote the Claude model an
 * own-Bedrock company's answers call will use when the install's answers model is not in its connection; the quote's `model` is still the one asked for, the price is the substitute's.
 */
export function runPriceRead(input: OfferedModelsHttpInputs, purpose?: "answers"): (companyId: string, model: string) => Promise<RunPrice | RunPriceMiss> {
  return async (companyId, model) => {
    if (!OrgIdSchema.safeParse(companyId).success || !MODEL.test(model)) return runPriceMiss("bad_input");
    try {
      return await readMoney("run_price", { timeoutMs: input.timeoutMs, pauseMs: input.retryPauseMs, log: input.log, words: WORDS }, async ({ signal }) => {
        const answer = await gatewayRequest({ inputs: input, companyId, audience: "rovara-model-gateway-rate-quote", path: `/v1/service/companies/${companyId}/rate-quote?${new URLSearchParams({ model, runPrice: "1" }).toString()}`, maxBytes: 65_536, words: WORDS, ...(purpose === undefined ? {} : { headers: { [QUOTE_PURPOSE_HEADER]: purpose } }) }, signal);
        if (answer.status !== 200) throw unusableStatus(WORDS, answer);
        const body = answer.body as { runPrice?: unknown; runPriceBaseBand?: unknown } | null;
        const miss = missOfBody(body, companyId, model, input.now?.() ?? Date.now());
        if (miss !== undefined) return miss;
        // PRICE-BANDS: the quote's base band, when the gateway states one (an older gateway does not: the pooled ceiling alone, as before). One that is not inside the pooled rates is left out.
        return runPriceWithBaseBand(RunPriceSchema.parse(body?.runPrice), body?.runPriceBaseBand);
      });
    } catch (error) {
      const detail = moneyReadDetailOf(error);
      return runPriceMiss(isReadFailure(error) ? "read_failed" : detail.kind === "refused" ? "refused" : "unusable", { reason: detail.reason, ...(detail.status === undefined ? {} : { status: detail.status }), ...(detail.bodyReason === undefined ? {} : { bodyReason: detail.bodyReason }) });
    }
  };
}

/** The same read for the callers that need only the price (the answers, learning, the tier review, the setup run): no price is undefined, as before. */
export function runPriceReader(input: OfferedModelsHttpInputs, purpose?: "answers"): (companyId: string, model: string) => Promise<RunPrice | undefined> {
  const read = runPriceRead(input, purpose);
  return async (companyId, model) => { const answer = await read(companyId, model); return "priceMiss" in answer ? undefined : answer; };
}


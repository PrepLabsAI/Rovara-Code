import { RunPriceSchema, OrgIdSchema, runPriceWithBaseBand, type RunPrice } from "@agentx/contracts";
import { boundedText, signServiceToken, type OfferedModelsHttpInputs } from "./offered-models-http.js";
/** The header (never a query key, which a gateway from before it would refuse) that tells the gateway this quote is for the answers purpose: it is ignored by a gateway that does not know it. */
export const QUOTE_PURPOSE_HEADER = "x-rovara-quote-purpose";
/**
 * Existing signed company price read; never a display-price or cross-provider catalog substitute. `purpose: "answers"` (the hosted answers and the Slack chat only) asks the gateway to quote the Claude model an own-Bedrock
 * company's answers call will use when the install's answers model is not in its connection; the quote's `model` is still the one asked for, the price is the substitute's.
 */
export function runPriceReader(input: OfferedModelsHttpInputs, purpose?: "answers"): (companyId: string, model: string) => Promise<RunPrice | undefined> {
  return async (companyId, model) => {
    if (!OrgIdSchema.safeParse(companyId).success || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/u.test(model)) return undefined;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<undefined>(resolve => { timer = setTimeout(() => { abort.abort(); resolve(undefined); }, input.timeoutMs ?? 4_000); });
    const read = async () => {
      const token = await signServiceToken(input, companyId, "rovara-model-gateway-rate-quote");
      const response = await (input.fetch ?? fetch)(`${input.gatewayUrl.replace(/\/+$/u, "")}/v1/service/companies/${companyId}/rate-quote?${new URLSearchParams({ model, runPrice: "1" }).toString()}`, {
        method: "GET", redirect: "error", signal: abort.signal, headers: { accept: "application/json", authorization: `Bearer ${token}`, ...(purpose === undefined ? {} : { [QUOTE_PURPOSE_HEADER]: purpose }) },
      });
      if (response.status !== 200) { await response.body?.cancel().catch(() => undefined); return undefined; }
      const body = JSON.parse(await boundedText(response, 65_536)) as { runPrice?: unknown; runPriceBaseBand?: unknown } | null;
      const parsed = RunPriceSchema.safeParse(body?.runPrice);
      if (!parsed.success || parsed.data.companyId !== companyId || parsed.data.model !== model || parsed.data.expiresAt <= (input.now?.() ?? Date.now())) return undefined;
      // PRICE-BANDS: the quote's base band, when the gateway states one (an older gateway does not: the pooled ceiling alone, as before). One that is not inside the pooled rates is left out.
      return runPriceWithBaseBand(parsed.data, body?.runPriceBaseBand);
    };
    try { return await Promise.race([read(), timeout]); } catch { return undefined; }
    finally { clearTimeout(timer); }
  };
}

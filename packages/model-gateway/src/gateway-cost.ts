// GATEWAY-PRICING-1 (slice 1): the cost a project's own OpenAI-compatible gateway (LiteLLM and others) says a call cost. LiteLLM sends it as the response
// header `x-litellm-response-cost` (whole answers) and as `usage.cost` of the last usage chunk when the caller sends `x-litellm-include-cost-in-streaming-usage:
// true` (streams; the header is not sent on a stream because the cost is unknown when the headers go). Both are read as plain decimal DOLLARS, strictly, and
// only ever as a FLOOR for the call: the money core counts the larger of this and tokens x rate (reported-cost.ts settleChargeAmount). The gateway is the
// customer's own, so a missing or odd value never refuses a call; it just adds nothing.
import { whole } from "./model-gateway-token.js";

/** The request header that asks LiteLLM to put the cost into the stream's last usage chunk (docs.litellm.ai/docs/proxy/response_headers). Sent by the project transport only. */
export const GATEWAY_STREAM_COST_REQUEST_HEADER = "x-litellm-include-cost-in-streaming-usage";
/** The response header LiteLLM puts the call's cost in (US dollars). */
export const GATEWAY_COST_RESPONSE_HEADER = "x-litellm-response-cost";
/** Only an overflow guard of the parser ($1,000,000): a larger figure reads as exactly this. The real bound of a call's reported cost is derived from the call itself (server.ts boundedGatewayCost). */
export const GATEWAY_COST_MAX_MICROS = 1_000_000_000_000;
const DECIMAL = /^(?:\d{1,12})(?:\.\d{1,24})?(?:e[+-]?\d{1,2})?$/iu;

/** US dollars as a plain decimal (a string like "0.000123" or "1.2e-05", or a finite number) to whole micro-dollars rounded UP, or undefined when it is not one or is zero. */
export function gatewayCostMicros(value: unknown): number | undefined {
  let dollars: number;
  if (typeof value === "number") dollars = value;
  else if (typeof value === "string" && DECIMAL.test(value.trim())) dollars = Number(value.trim());
  else return undefined;
  if (!Number.isFinite(dollars) || dollars <= 0) return undefined;
  // toPrecision drops the binary noise of a float (0.000123 x 1e6 is 123.00000000000001) so a clean figure never rounds up by one micro.
  const micros = Math.ceil(Number((dollars * 1_000_000).toPrecision(12)));
  const capped = Math.min(micros, GATEWAY_COST_MAX_MICROS);
  return whole(capped) && capped > 0 ? capped : undefined;
}

/** The cost header of a 2xx answer (a repeated or comma-joined header is read as its first value), or undefined. */
export function gatewayCostFromHeaders(headers: Readonly<Record<string, string | string[] | undefined>> | undefined): number | undefined {
  const raw = headers?.[GATEWAY_COST_RESPONSE_HEADER];
  return gatewayCostMicros((Array.isArray(raw) ? raw[0] : raw)?.split(",")[0]);
}

/** A reported cost may be at most this many times the call's own worst case (its hold, or its tokens at the cautious rate); a larger figure counts as exactly that bound, and is logged. */
export const GATEWAY_COST_SAFETY_FACTOR = 4;
/**
 * The bound of one call's reported cost, derived from the call: the larger of its hold (the worst case at the model's own rate) and the tokens the answer reported at the cautious flat rate, times the safety factor.
 * `usageTokens` is every token the answer reported (0 when it reported none).
 */
export function gatewayCostBound(reservationMicros: number, usageTokens: number, cautiousMicrosPerMTok: number): number {
  const byTokens = Math.ceil((usageTokens * cautiousMicrosPerMTok) / 1_000_000);
  return Math.min(GATEWAY_COST_MAX_MICROS, GATEWAY_COST_SAFETY_FACTOR * Math.max(reservationMicros, byTokens, 1));
}

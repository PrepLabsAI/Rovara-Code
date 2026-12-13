// AI behaviour checks: the judges' model calls. A judge is one of the task's own model routes (the broker chose it and minted a key slot for it alone; the worker never picks a model), called with a text in and a text out, outside the
// sandbox. Three wire shapes are spoken, the ones a model route can have (`anthropic-messages`, `openai-completions`, `openai-responses`); the answer text is read with the same readers the bridge's answers use. Nothing here keeps a key.
// Review 1213: the judge's $0.50 is metered in DOLLARS when the access states the gateway's rates (its rate quote, else the run price signed into the token): each call is priced from the tokens its reply reports at those rates, and
// each call is estimated at its worst case before it is made. Without stated rates the call is unpriced and the stage falls back to its call cap (and says so). A gateway that sends its own certificate authority is reached trusting it alone.
import { gatewayModelCost, pinnedOriginFetch, type GatewayModelCost } from "@agentx/model-runtime";
import { answerOfJson } from "./prompt-check-answers.js";
import type { InvocationModelRoute, RateQuoteV1, RunPrice } from "@agentx/contracts";
import type { PromptJudgeCandidate, PromptJudgeReply } from "./prompt-check-judge.js";

/** What one judge call may take and read. */
export const JUDGE_CALL_TIMEOUT_MS = 120_000;
export const JUDGE_REPLY_BYTES = 1024 * 1024;

export interface JudgeAccess { baseUrl: string; apiKey: string; caCertificate?: string | undefined; rateQuote?: RateQuoteV1 | undefined; runPrice?: RunPrice | undefined }

const urlOf = (baseUrl: string, path: string): string => { const base = baseUrl.replace(/\/+$/u, ""); return `${base.endsWith("/v1") ? base : `${base}/v1`}${path}`; };
const count = (value: unknown): number => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The tokens a reply reports (Anthropic's and OpenAI's usage shapes), or undefined when it reports none. */
export function judgeUsageOf(value: unknown): { input: number; output: number; cacheRead: number; cacheWrite: number } | undefined {
  const usage = isRecord(value) && isRecord(value["usage"]) ? value["usage"] : undefined;
  if (usage === undefined) return undefined;
  const input = count(usage["input_tokens"]) + count(usage["prompt_tokens"]);
  const output = count(usage["output_tokens"]) + count(usage["completion_tokens"]);
  if (input + output === 0) return undefined;
  return { input, output, cacheRead: count(usage["cache_read_input_tokens"]), cacheWrite: count(usage["cache_creation_input_tokens"]) };
}

/** The rates of the band the call's whole input falls in (USD per million tokens = micro-dollars per token). */
const bandOf = (cost: GatewayModelCost, inputTokens: number): Omit<GatewayModelCost, "tiers"> => {
  let rates: Omit<GatewayModelCost, "tiers"> = cost;
  for (const tier of [...(cost.tiers ?? [])].sort((a, b) => a.inputTokensAbove - b.inputTokensAbove)) if (inputTokens > tier.inputTokensAbove) rates = tier;
  return rates;
};
/** A call's cost in micro-dollars at stated rates, rounded up (at least one for any usage). */
export function judgeCallMicros(cost: GatewayModelCost, tokens: { input: number; output: number; cacheRead: number; cacheWrite: number }): number {
  const rates = bandOf(cost, tokens.input + tokens.cacheRead + tokens.cacheWrite);
  const micros = Math.ceil(tokens.input * rates.input + tokens.output * rates.output + tokens.cacheRead * rates.cacheRead + tokens.cacheWrite * rates.cacheWrite);
  return Math.max(1, micros);
}

/** One judge over a model route: `access` gives the proxy's address and this slot's key at each call (it renews itself). */
export function judgeCandidateFor(input: { model: string; route: InvocationModelRoute; access: () => Promise<JudgeAccess>; fetch?: typeof fetch; now?: () => number }): PromptJudgeCandidate {
  const fallback = input.fetch ?? fetch;
  const now = input.now ?? Date.now;
  const ratesOf = (access: JudgeAccess): GatewayModelCost | undefined => gatewayModelCost({ rateQuote: access.rateQuote, runPrice: access.runPrice, now: now() })?.cost;
  return {
    model: input.model,
    async estimateMicros(request) {
      const rates = ratesOf(await input.access());
      if (rates === undefined) return undefined;
      // Worst case: about one token per three characters of the request (rounded up generously), and every output token the call may take.
      const inputTokens = Math.ceil((request.system.length + request.user.length) / 3) + 64;
      return judgeCallMicros(rates, { input: inputTokens, output: request.maxOutputTokens, cacheRead: 0, cacheWrite: 0 });
    },
    async complete(request): Promise<PromptJudgeReply> {
      const access = await input.access();
      const transport = access.caCertificate === undefined ? fallback : pinnedOriginFetch(access.baseUrl, access.caCertificate, fallback);
      const alias = input.route.alias;
      const api = input.route.api;
      const apiKey = access.apiKey;
      const [path, headers, body, wire] = api === "anthropic-messages"
        ? ["/messages", { "x-api-key": apiKey, "anthropic-version": "2023-06-01" }, { model: alias, max_tokens: request.maxOutputTokens, temperature: 0, system: request.system, messages: [{ role: "user", content: request.user }] }, "anthropic_messages" as const]
        : api === "openai-responses"
          ? ["/responses", { authorization: `Bearer ${apiKey}` }, { model: alias, max_output_tokens: request.maxOutputTokens, instructions: request.system, input: request.user }, "openai_compatible" as const]
          : ["/chat/completions", { authorization: `Bearer ${apiKey}` }, { model: alias, max_tokens: request.maxOutputTokens, temperature: 0, messages: [{ role: "system", content: request.system }, { role: "user", content: request.user }] }, "openai_compatible" as const];
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(JUDGE_CALL_TIMEOUT_MS)]);
      const response = await transport(urlOf(access.baseUrl, path), { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), signal, redirect: "error" });
      if (!response.ok) throw new Error("the judge's model refused the call");
      const text = await response.text();
      if (text.length > JUDGE_REPLY_BYTES) throw new Error("the judge's reply is too large");
      const value = JSON.parse(text) as unknown;
      const answer = answerOfJson(wire, value);
      // The cost of a call that was made: priced at the stated rates from its reported tokens; unpriced (undefined) when either is missing.
      const rates = ratesOf(access); const usage = judgeUsageOf(value);
      const costMicros = rates === undefined || usage === undefined ? undefined : judgeCallMicros(rates, usage);
      if (answer === undefined) throw Object.assign(new Error("the judge's reply has no text"), { costMicros });
      return { text: answer, ...(costMicros === undefined ? {} : { costMicros }) };
    },
  };
}

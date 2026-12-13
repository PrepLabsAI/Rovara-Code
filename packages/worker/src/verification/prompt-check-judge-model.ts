// AI behaviour checks: the judges' model calls. A judge is one of the task's own model routes (the broker chose it and minted a key slot for it alone; the worker never picks a model), called with a text in and a text out, outside the
// sandbox. Three wire shapes are spoken, the ones a model route can have (`anthropic-messages`, `openai-completions`, `openai-responses`); the answer text is read with the same readers the bridge's answers use. Nothing here keeps a key.
import { answerOfJson } from "./prompt-check-answers.js";
import type { InvocationModelRoute } from "@agentx/contracts";
import type { PromptJudgeCandidate } from "./prompt-check-judge.js";

/** What one judge call may take and read. */
export const JUDGE_CALL_TIMEOUT_MS = 120_000;
export const JUDGE_REPLY_BYTES = 1024 * 1024;

export interface JudgeAccess { baseUrl: string; apiKey: string }

const urlOf = (baseUrl: string, path: string): string => { const base = baseUrl.replace(/\/+$/u, ""); return `${base.endsWith("/v1") ? base : `${base}/v1`}${path}`; };

/** One judge over a model route: `access` gives the proxy's address and this slot's key at each call (it renews itself). */
export function judgeCandidateFor(input: { model: string; route: InvocationModelRoute; access: () => Promise<JudgeAccess>; fetch?: typeof fetch }): PromptJudgeCandidate {
  const transport = input.fetch ?? fetch;
  return {
    model: input.model,
    async complete(request) {
      const { baseUrl, apiKey } = await input.access();
      const alias = input.route.alias;
      const api = input.route.api;
      const [path, headers, body, wire] = api === "anthropic-messages"
        ? ["/messages", { "x-api-key": apiKey, "anthropic-version": "2023-06-01" }, { model: alias, max_tokens: request.maxOutputTokens, temperature: 0, system: request.system, messages: [{ role: "user", content: request.user }] }, "anthropic_messages" as const]
        : api === "openai-responses"
          ? ["/responses", { authorization: `Bearer ${apiKey}` }, { model: alias, max_output_tokens: request.maxOutputTokens, instructions: request.system, input: request.user }, "openai_compatible" as const]
          : ["/chat/completions", { authorization: `Bearer ${apiKey}` }, { model: alias, max_tokens: request.maxOutputTokens, temperature: 0, messages: [{ role: "system", content: request.system }, { role: "user", content: request.user }] }, "openai_compatible" as const];
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(JUDGE_CALL_TIMEOUT_MS)]);
      const response = await transport(urlOf(baseUrl, path), { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), signal, redirect: "error" });
      if (!response.ok) throw new Error("the judge's model refused the call");
      const text = await response.text();
      if (text.length > JUDGE_REPLY_BYTES) throw new Error("the judge's reply is too large");
      const answer = answerOfJson(wire, JSON.parse(text) as unknown);
      if (answer === undefined) throw new Error("the judge's reply has no text");
      return answer;
    },
  };
}

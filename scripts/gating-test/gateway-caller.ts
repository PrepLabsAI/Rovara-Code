// The gating test's transport: one POST per case to the gateway's agent route (Anthropic Messages, /v1/messages) as Rovara's own payer. The bearer token is a task token minted for Rovara's own company
// and payer, read from a file (never argv, never the environment's value, never logged), and re-read for every call because a task token lives 15 minutes and a run is longer.
// A failed call throws an error with a fixed message: the gateway's answer text is never carried into one.
import { readFile } from "node:fs/promises";
import type { CallResult, ReviewCaller } from "../../packages/worker/src/verification/gating-test/index.js";

export const GATING_CALL_TIMEOUT_MS = 5 * 60 * 1000;
const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\])$/u;

export interface GatewayCallerOptions {
  /** The gateway's address (https://host, no path). Plain http only for a loopback address (a test double). */
  address: string;
  /** The current bearer token. */
  readToken: () => Promise<string>;
  fetch?: typeof fetch;
}

export function tokenFromFile(path: string): () => Promise<string> {
  return async () => {
    const token = (await readFile(path, "utf8")).trim();
    if (token === "" || /\s/u.test(token)) throw new Error("the token file does not hold one token");
    return token;
  };
}

export function gatewayCaller(options: GatewayCallerOptions): ReviewCaller {
  const url = new URL("/v1/messages", options.address);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.test(url.hostname))) throw new Error("the gateway address must be https");
  const send = options.fetch ?? fetch;
  return {
    async call(model, body): Promise<CallResult> {
      const token = await options.readToken();
      const answer = await send(url, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(GATING_CALL_TIMEOUT_MS),
        headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", authorization: `Bearer ${token}` },
        body: JSON.stringify({ model, ...body }),
      });
      if (answer.status !== 200) throw new Error("the gateway did not answer 200");
      const parsed = (await answer.json()) as { content?: unknown; usage?: { input_tokens?: unknown; output_tokens?: unknown } };
      const input = parsed.usage?.input_tokens;
      const output = parsed.usage?.output_tokens;
      if (!Array.isArray(parsed.content) || typeof input !== "number" || typeof output !== "number" || !Number.isSafeInteger(input) || !Number.isSafeInteger(output)) throw new Error("the gateway's answer has no readable content and usage");
      return { content: parsed.content, inputTokens: input, outputTokens: output };
    },
  };
}

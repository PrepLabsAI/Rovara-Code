// The gating test's transport: one POST per case to the gateway's agent route (Anthropic Messages, /v1/messages) as Rovara's own payer. The bearer token is a task token minted for Rovara's own company
// and payer, read from a file (never argv, never the environment's value, never logged), and re-read for every call because a task token lives 15 minutes and a run is longer. Every read is checked to be a
// token of one of Rovara's own companies (assertRovaraPayer) before it is sent: a company's token is refused, and the run cannot go live without that check.
// A failed call throws an error with a fixed message: the gateway's answer text is never carried into one.
import { readFile } from "node:fs/promises";
import { TASK_TOKEN_ALGORITHM, TASK_TOKEN_TYP, parseTaskTokenClaims } from "@agentx/contracts";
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

/**
 * Rovara's own companies: the operator's list, the SAME value as the gateway's GATEWAY_ROVARA_AI_EXEMPT (the companies whose Rovara-source calls Rovara pays for, DEC 240b), given to the runner as
 * GATING_TEST_ROVARA_COMPANIES. Company ids, comma-separated, at most 10. Empty or malformed: none, and no live run is possible.
 */
export function parseRovaraCompanies(value: string | undefined): ReadonlySet<string> {
  const ids = (value ?? "").split(",").map((id) => id.trim()).filter((id) => id !== "");
  if (ids.length === 0) throw new Error("GATING_TEST_ROVARA_COMPANIES names no company: the token's payer cannot be checked, so nothing live runs");
  if (ids.length > 10 || ids.some((id) => !/^org_[0-9a-z]{20}$/u.test(id)) || new Set(ids).size !== ids.length) throw new Error("GATING_TEST_ROVARA_COMPANIES must be company ids (org_...), comma-separated, at most 10");
  return new Set(ids);
}

const NOT_ROVARA = "the token is not one for Rovara's own payer: refused, nothing was called";
const decodePart = (part: string): unknown => { try { return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as unknown; } catch { return undefined; } };

/**
 * Throws (a fixed message, never the token or its claims) unless the token is a gateway task token whose company is one of Rovara's own. The gateway exposes no who-am-I route, so this reads the token's own claims:
 * its header (the task-token type and algorithm), its claims (the gateway's own schema), and its company (`cid`), which decides who pays (a company's saved AI source and its keys belong to that company).
 * The signature is not checked here: the gateway checks it on every call and refuses a forged token. What this stops is a genuine company's token in the file, so a customer key or a customer's bill is never used.
 */
export function assertRovaraPayer(token: string, rovaraCompanies: ReadonlySet<string>): void {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error(NOT_ROVARA);
  const header = decodePart(parts[0]!) as { typ?: unknown; alg?: unknown } | undefined;
  if (header?.typ !== TASK_TOKEN_TYP || header.alg !== TASK_TOKEN_ALGORITHM) throw new Error(NOT_ROVARA);
  const claims = parseTaskTokenClaims(decodePart(parts[1]!));
  if (claims === undefined || !rovaraCompanies.has(claims.cid)) throw new Error(NOT_ROVARA);
}

/** The token reader the live run uses: every read (the first before any call, then one per call, since the file is renewed) is checked for Rovara's own payer. */
export function rovaraTokenFromFile(path: string, rovaraCompanies: ReadonlySet<string>): () => Promise<string> {
  const read = tokenFromFile(path);
  return async () => { const token = await read(); assertRovaraPayer(token, rovaraCompanies); return token; };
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

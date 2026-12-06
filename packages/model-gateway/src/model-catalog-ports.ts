// The catalog's network edges: the providers' list calls (discovery, free) and the one probe request each provider takes (probe, a few cents at most). Fixed hosts, TLS, no redirect,
// a deadline and a byte limit; nothing here logs, and an error is a fixed word (never provider text, never a key). Tests give a fake `JsonFetch`; no test reaches a provider.
import { signRequest, type CredentialSource } from "./aws.js";
import { record } from "./model-gateway-token.js";

export interface JsonAnswer { status: number; json: unknown }
export interface JsonRequest { url: string; method: "GET" | "POST"; headers: Readonly<Record<string, string>>; body?: Buffer }
/** One HTTP exchange answered as JSON (`json` is undefined when the body is not JSON). Throws on a transport failure. */
export type JsonFetch = (request: JsonRequest) => Promise<JsonAnswer>;

export const CATALOG_HTTP_TIMEOUT_MS = 30_000;
export const CATALOG_HTTP_MAX_BYTES = 8 * 1024 * 1024;
const REGION = /^[a-z]{2}(?:-gov)?-[a-z]+-\d$/u;
const HOST = /^(?:api\.openai\.com|api\.anthropic\.com|bedrock(?:-runtime)?\.[a-z]{2}(?:-gov)?-[a-z]+-\d\.amazonaws\.com)$/u;

/** The one HTTP client the catalog uses: https to the four fixed hosts only. */
export function jsonFetcher(fetchFn: typeof fetch = fetch, limits: { timeoutMs?: number; maxBytes?: number } = {}): JsonFetch {
  const timeoutMs = limits.timeoutMs ?? CATALOG_HTTP_TIMEOUT_MS;
  const maxBytes = limits.maxBytes ?? CATALOG_HTTP_MAX_BYTES;
  return async (request) => {
    const url = new URL(request.url);
    if (url.protocol !== "https:" || url.port !== "" || url.username !== "" || url.password !== "" || url.hash !== "" || !HOST.test(url.hostname)) throw new Error("catalog call refused");
    const headers = Object.fromEntries(Object.entries(request.headers).filter(([name]) => name !== "host"));
    const response = await fetchFn(url, { method: request.method, headers, redirect: "error", signal: AbortSignal.timeout(timeoutMs), ...(request.body === undefined ? {} : { body: request.body }) });
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) throw new Error("catalog answer too large");
    let json: unknown;
    try { json = JSON.parse(bytes.toString("utf8")); } catch { json = undefined; }
    return { status: response.status, json };
  };
}

const enc = (value: string): string => encodeURIComponent(value).replace(/[!'()*]/gu, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
/** SigV4 over a GET: signRequest's canonical request uses the method it is given, and its type names only POST (every other caller), so a GET passes through this one cast. */
const signGet = (input: Omit<Parameters<typeof signRequest>[0], "method">): Record<string, string> => signRequest({ ...input, method: "GET" as "POST" });

export interface BedrockControl { models(): Promise<unknown>; profiles(): Promise<unknown> }
export interface BedrockPorts { region: string; credentials: CredentialSource; http: JsonFetch; now?: () => number }
const BEDROCK_PAGES_MAX = 10;

/** Bedrock's control plane: ListFoundationModels (text output only) and ListInferenceProfiles (system defined), read-only. */
export function bedrockControl(ports: BedrockPorts): BedrockControl {
  if (!REGION.test(ports.region)) throw new Error("invalid aws region");
  const host = `bedrock.${ports.region}.amazonaws.com`;
  const get = async (path: string, query: string): Promise<{ status: number; json: unknown }> => {
    const credentials = await ports.credentials();
    const headers = signGet({ host, region: ports.region, service: "bedrock", path, query, headers: { accept: "application/json" }, body: Buffer.alloc(0), credentials, now: new Date((ports.now ?? Date.now)()) });
    return ports.http({ url: `https://${host}${path}${query === "" ? "" : `?${query}`}`, method: "GET", headers });
  };
  return {
    async models() {
      const answer = await get("/foundation-models", "byOutputModality=TEXT");
      if (answer.status !== 200) throw new Error("catalog list refused");
      return answer.json;
    },
    async profiles() {
      const rows: unknown[] = [];
      let token: string | undefined;
      for (let page = 0; page < BEDROCK_PAGES_MAX; page++) {
        const answer = await get("/inference-profiles", `maxResults=1000${token === undefined ? "" : `&nextToken=${enc(token)}`}&type=SYSTEM_DEFINED`);
        const body = record(answer.json);
        if (answer.status !== 200 || body === undefined || !Array.isArray(body.inferenceProfileSummaries)) throw new Error("catalog list refused");
        const page: unknown[] = body.inferenceProfileSummaries;
        rows.push(...page);
        token = typeof body.nextToken === "string" && body.nextToken !== "" ? body.nextToken : undefined;
        if (token === undefined) return { inferenceProfileSummaries: rows };
      }
      throw new Error("catalog list too long");
    },
  };
}

/** A signed POST to bedrock-runtime for one probe: the path is built by the caller from a validated id (as the serving transport builds it), the body is the request's JSON. */
export function bedrockRuntimePost(ports: BedrockPorts): (path: string, body: Buffer) => Promise<JsonAnswer> {
  if (!REGION.test(ports.region)) throw new Error("invalid aws region");
  const host = `bedrock-runtime.${ports.region}.amazonaws.com`;
  return async (path, body) => {
    const credentials = await ports.credentials();
    const headers = signRequest({ method: "POST", host, path, region: ports.region, service: "bedrock", body, credentials, now: new Date((ports.now ?? Date.now)()), headers: { "content-type": "application/json", accept: "application/json" } });
    return ports.http({ url: `https://${host}${path}`, method: "POST", headers: { ...headers, "content-length": String(body.byteLength) }, body });
  };
}

/** The model lists of the two key providers, read with Rovara's own discovery key (never a company's). */
export interface KeyProviderPorts { http: JsonFetch; key: () => Promise<string> }
export function openAiModels(ports: KeyProviderPorts): () => Promise<unknown> {
  return async () => {
    const answer = await ports.http({ url: "https://api.openai.com/v1/models", method: "GET", headers: { authorization: `Bearer ${await ports.key()}`, accept: "application/json" } });
    if (answer.status !== 200) throw new Error("catalog list refused");
    return answer.json;
  };
}
const ANTHROPIC_PAGES_MAX = 10;
export function anthropicModels(ports: KeyProviderPorts): () => Promise<unknown> {
  return async () => {
    const data: unknown[] = [];
    let after: string | undefined;
    for (let page = 0; page < ANTHROPIC_PAGES_MAX; page++) {
      const query = `limit=1000${after === undefined ? "" : `&after_id=${enc(after)}`}`;
      const answer = await ports.http({ url: `https://api.anthropic.com/v1/models?${query}`, method: "GET", headers: { "x-api-key": await ports.key(), "anthropic-version": "2023-06-01", accept: "application/json" } });
      const body = record(answer.json);
      if (answer.status !== 200 || body === undefined || !Array.isArray(body.data)) throw new Error("catalog list refused");
      const page: unknown[] = body.data;
      data.push(...page);
      after = body.has_more === true && typeof body.last_id === "string" ? body.last_id : undefined;
      if (after === undefined) return { data };
    }
    throw new Error("catalog list too long");
  };
}

/** The two OpenAI paths a probe may be sent to (the agent route's own): nothing else is ever built into the URL. */
const OPENAI_PROBE_PATHS: readonly string[] = ["/v1/chat/completions", "/v1/responses"];
/** One probe request to OpenAI (Chat Completions, or Responses for a model the agent route sends there) or Anthropic (Messages) with Rovara's own key. */
export function openAiChat(ports: KeyProviderPorts): (body: Buffer, path?: string) => Promise<JsonAnswer> {
  return async (body, path = "/v1/chat/completions") => {
    if (!OPENAI_PROBE_PATHS.includes(path)) throw new Error("probe path refused");
    return ports.http({ url: `https://api.openai.com${path}`, method: "POST", headers: { authorization: `Bearer ${await ports.key()}`, "content-type": "application/json", accept: "application/json" }, body });
  };
}
export function anthropicMessages(ports: KeyProviderPorts): (body: Buffer) => Promise<JsonAnswer> {
  return async (body) => ports.http({ url: "https://api.anthropic.com/v1/messages", method: "POST", headers: { "x-api-key": await ports.key(), "anthropic-version": "2023-06-01", "content-type": "application/json", accept: "application/json" }, body });
}

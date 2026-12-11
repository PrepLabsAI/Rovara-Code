// The catalog's network edges: the providers' list calls (discovery, free) and the one probe request each provider takes (probe, a few cents at most). Fixed hosts, TLS, no redirect,
// a deadline and a byte limit; nothing here logs, and an error is a fixed word (never provider text, never a key). Tests give a fake `JsonFetch`; no test reaches a provider.
import { signRequest, type CredentialSource } from "./aws.js";
import { record } from "./model-gateway-token.js";

export interface JsonAnswer { status: number; json: unknown }
export interface JsonRequest { url: string; method: "GET" | "POST"; headers: Readonly<Record<string, string>>; body?: Buffer }
/** One HTTP exchange answered as JSON (`json` is undefined when the body is not JSON). Throws on a transport failure. */
export type JsonFetch = (request: JsonRequest) => Promise<JsonAnswer>;

/**
 * Why a catalog call failed, as a fixed word (never provider text, never a key) with a short fixed-shape detail (`http 403`, `ECONNREFUSED`): what the job's failure log line carries so an operator can tell
 * a refused list (access_denied: the role or its permissions boundary does not allow it) from a throttle, a dead provider, an unreadable answer, a stuck network or no credentials.
 */
export const CATALOG_FAIL_REASONS = ["access_denied", "throttled", "provider_error", "refused", "bad_answer", "too_long", "too_large", "timeout", "credentials", "network", "no_key", "no_list", "empty_list", "unknown"] as const;
export type CatalogFailReason = typeof CATALOG_FAIL_REASONS[number];
export class CatalogCallError extends Error {
  constructor(readonly reason: CatalogFailReason, readonly detail: string) { super(`catalog call failed: ${reason}`); this.name = "CatalogCallError"; }
}
/** The failure of a list call that answered with this status. */
export function listRefused(status: number): CatalogCallError {
  const reason: CatalogFailReason = status === 401 || status === 403 ? "access_denied" : status === 429 ? "throttled" : status >= 500 ? "provider_error" : "refused";
  return new CatalogCallError(reason, `http ${String(Math.trunc(status))}`.slice(0, 16));
}
/** Any thrown value as a reason word and a detail of fixed shape (an error name or a system code, nothing else of the message). */
export function catalogFailure(error: unknown): { reason: CatalogFailReason; detail: string } {
  if (error instanceof CatalogCallError) return { reason: error.reason, detail: error.detail };
  const name = error instanceof Error ? error.name : "";
  if (name === "TimeoutError" || name === "AbortError") return { reason: "timeout", detail: name };
  if (name === "AwsNotSentError") return { reason: "credentials", detail: "not sent" };
  const cause = error instanceof Error ? (error as { cause?: unknown }).cause : undefined;
  const code = typeof cause === "object" && cause !== null ? (cause as { code?: unknown }).code : undefined;
  if (typeof code === "string" && /^[A-Z][A-Z0-9_]{1,40}$/u.test(code)) return { reason: "network", detail: code };
  return { reason: "unknown", detail: /^[A-Za-z]{1,40}$/u.test(name) ? name : "error" };
}

export const CATALOG_HTTP_TIMEOUT_MS = 30_000;
export const CATALOG_HTTP_MAX_BYTES = 8 * 1024 * 1024;
const REGION = /^[a-z]{2}(?:-gov)?-[a-z]+-\d$/u;
const HOST = /^(?:api\.openai\.com|api\.anthropic\.com|openrouter\.ai|(?:bedrock|bedrock-runtime|servicequotas)\.[a-z]{2}(?:-gov)?-[a-z]+-\d\.amazonaws\.com)$/u;

/** The one HTTP client the catalog uses: https to the fixed hosts only (Bedrock's two, OpenAI, Anthropic, OpenRouter). */
export function jsonFetcher(fetchFn: typeof fetch = fetch, limits: { timeoutMs?: number; maxBytes?: number } = {}): JsonFetch {
  const timeoutMs = limits.timeoutMs ?? CATALOG_HTTP_TIMEOUT_MS;
  const maxBytes = limits.maxBytes ?? CATALOG_HTTP_MAX_BYTES;
  return async (request) => {
    const url = new URL(request.url);
    if (url.protocol !== "https:" || url.port !== "" || url.username !== "" || url.password !== "" || url.hash !== "" || !HOST.test(url.hostname)) throw new CatalogCallError("refused", "host");
    const headers = Object.fromEntries(Object.entries(request.headers).filter(([name]) => name !== "host"));
    const response = await fetchFn(url, { method: request.method, headers, redirect: "error", signal: AbortSignal.timeout(timeoutMs), ...(request.body === undefined ? {} : { body: request.body }) });
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) throw new CatalogCallError("too_large", "bytes");
    let json: unknown;
    try { json = JSON.parse(bytes.toString("utf8")); } catch { json = undefined; }
    return { status: response.status, json };
  };
}

const enc = (value: string): string => encodeURIComponent(value).replace(/[!'()*]/gu, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
/** SigV4 over a GET: signRequest's canonical request uses the method it is given, and its type names only POST (every other caller), so a GET passes through this one cast. */
const signGet = (input: Omit<Parameters<typeof signRequest>[0], "method">): Record<string, string> => signRequest({ ...input, method: "GET" as "POST" });

export interface BedrockControl { models(): Promise<unknown>; profiles(): Promise<unknown> }
/** The catalog's own control-plane reads: the two lists, and GetFoundationModelAvailability for one foundation model id (the answer as Bedrock gives it). */
export interface BedrockControlReads extends BedrockControl { availability(foundationModelId: string): Promise<unknown> }
export interface BedrockPorts { region: string; credentials: CredentialSource; http: JsonFetch; now?: () => number }
const BEDROCK_PAGES_MAX = 10;

/** Bedrock's control plane: ListFoundationModels (text output only) and ListInferenceProfiles (system defined), read-only. */
export function bedrockControl(ports: BedrockPorts): BedrockControlReads {
  if (!REGION.test(ports.region)) throw new CatalogCallError("refused", "region");
  const host = `bedrock.${ports.region}.amazonaws.com`;
  const get = async (path: string, query: string): Promise<{ status: number; json: unknown }> => {
    const credentials = await ports.credentials();
    const headers = signGet({ host, region: ports.region, service: "bedrock", path, query, headers: { accept: "application/json" }, body: Buffer.alloc(0), credentials, now: new Date((ports.now ?? Date.now)()) });
    return ports.http({ url: `https://${host}${path}${query === "" ? "" : `?${query}`}`, method: "GET", headers });
  };
  return {
    async models() {
      const answer = await get("/foundation-models", "byOutputModality=TEXT");
      if (answer.status !== 200) throw listRefused(answer.status);
      return answer.json;
    },
    async availability(foundationModelId) {
      const answer = await get(`/foundation-model-availability/${enc(foundationModelId)}`, "");
      if (answer.status !== 200) throw listRefused(answer.status);
      return answer.json;
    },
    async profiles() {
      const rows: unknown[] = [];
      let token: string | undefined;
      for (let page = 0; page < BEDROCK_PAGES_MAX; page++) {
        const answer = await get("/inference-profiles", `maxResults=1000${token === undefined ? "" : `&nextToken=${enc(token)}`}&type=SYSTEM_DEFINED`);
        const body = record(answer.json);
        if (answer.status !== 200) throw listRefused(answer.status);
        if (body === undefined || !Array.isArray(body.inferenceProfileSummaries)) throw new CatalogCallError("bad_answer", "shape");
        const page: unknown[] = body.inferenceProfileSummaries;
        rows.push(...page);
        token = typeof body.nextToken === "string" && body.nextToken !== "" ? body.nextToken : undefined;
        if (token === undefined) return { inferenceProfileSummaries: rows };
      }
      throw new CatalogCallError("too_long", "pages");
    },
  };
}

const QUOTA_PAGES_MAX = 20;
/** Service Quotas' ListServiceQuotas for Bedrock (read-only, paged): every quota row as the service gives it. */
export function bedrockQuotaList(ports: BedrockPorts): () => Promise<unknown[]> {
  if (!REGION.test(ports.region)) throw new CatalogCallError("refused", "region");
  const host = `servicequotas.${ports.region}.amazonaws.com`;
  const page = async (token: string | undefined): Promise<{ rows: unknown[]; next: string | undefined }> => {
    const listRequest: Record<string, string | number> = { ServiceCode: "bedrock", MaxResults: 100, ...(token === undefined ? {} : { NextToken: token }) };
    const body = Buffer.from(JSON.stringify(listRequest));
    const credentials = await ports.credentials();
    const headers = signRequest({ method: "POST", host, path: "/", region: ports.region, service: "servicequotas", body, credentials, now: new Date((ports.now ?? Date.now)()), headers: { "content-type": "application/x-amz-json-1.1", "x-amz-target": "ServiceQuotasV20190624.ListServiceQuotas", accept: "application/json" } });
    const answer = await ports.http({ url: `https://${host}/`, method: "POST", headers: { ...headers, "content-length": String(body.byteLength) }, body });
    if (answer.status !== 200) throw listRefused(answer.status);
    const parsed = record(answer.json);
    if (parsed === undefined || (parsed.Quotas !== undefined && !Array.isArray(parsed.Quotas))) throw new CatalogCallError("bad_answer", "shape");
    return { rows: (parsed.Quotas as unknown[] | undefined) ?? [], next: typeof parsed.NextToken === "string" && parsed.NextToken !== "" ? parsed.NextToken : undefined };
  };
  return async () => {
    const rows: unknown[] = [];
    let token: string | undefined;
    for (let pages = 0; pages < QUOTA_PAGES_MAX; pages++) {
      const got = await page(token);
      rows.push(...got.rows);
      token = got.next;
      if (token === undefined) return rows;
    }
    throw new CatalogCallError("too_long", "pages");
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
    if (answer.status !== 200) throw listRefused(answer.status);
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
      if (answer.status !== 200) throw listRefused(answer.status);
      if (body === undefined || !Array.isArray(body.data)) throw new CatalogCallError("bad_answer", "shape");
      const page: unknown[] = body.data;
      data.push(...page);
      after = body.has_more === true && typeof body.last_id === "string" ? body.last_id : undefined;
      if (after === undefined) return { data };
    }
    throw new CatalogCallError("too_long", "pages");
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

/**
 * One probe request to OpenRouter (Chat Completions, the agent route's own body for it) with Rovara's own OpenRouter key. Nothing in a request can change the host or the path. OpenRouter's PUBLIC
 * list needs no key and is not read here (it is the price job's item, openrouter-catalog.ts); only a probe needs the key.
 */
export function openRouterChat(ports: KeyProviderPorts): (body: Buffer) => Promise<JsonAnswer> {
  return async (body) => ports.http({ url: "https://openrouter.ai/api/v1/chat/completions", method: "POST", headers: { authorization: `Bearer ${await ports.key()}`, "content-type": "application/json", accept: "application/json" }, body });
}

// ---- Discovery with a COMPANY's own credential (C-DISCOVER, 2026-12-07) ----------------------------------------------------------------------------------------------------------
// The same fixed hosts and the same fetcher as above; only the key or the session is the company's. Nothing here logs, and an error is a fixed word.

/** OpenRouter's list of the models THIS key may use after the company's own guardrails and provider settings (`GET /api/v1/models/user`, key required). */
export function openRouterUserModels(ports: KeyProviderPorts): () => Promise<unknown> {
  return async () => {
    const answer = await ports.http({ url: "https://openrouter.ai/api/v1/models/user", method: "GET", headers: { authorization: `Bearer ${await ports.key()}`, accept: "application/json" } });
    if (answer.status !== 200) throw listRefused(answer.status);
    return answer.json;
  };
}
/** An OpenRouter model id as it may be put in the endpoints path: `author/slug`, no variant, nothing that could change the path. */
const OPENROUTER_PATH_ID = /^([a-z0-9][a-z0-9._-]{0,62})\/([a-z0-9][a-z0-9._-]{0,62})$/u;
/** OpenRouter's per-provider endpoints of one model (`GET /api/v1/models/{author}/{slug}/endpoints`): each provider's price, cached-input price and supported parameters. */
export function openRouterModelEndpoints(ports: KeyProviderPorts): (modelId: string) => Promise<unknown> {
  return async (modelId) => {
    const parts = OPENROUTER_PATH_ID.exec(modelId);
    if (parts === null) throw new CatalogCallError("refused", "model id");
    const answer = await ports.http({ url: `https://openrouter.ai/api/v1/models/${parts[1]!}/${parts[2]!}/endpoints`, method: "GET", headers: { authorization: `Bearer ${await ports.key()}`, accept: "application/json" } });
    if (answer.status !== 200) throw listRefused(answer.status);
    return answer.json;
  };
}
/** The model id as Bedrock's availability path takes it (the same pattern AWS documents), never anything else. */
const BEDROCK_AVAILABILITY_ID = /^[a-z0-9][a-z0-9-]{0,62}\.[a-z0-9][a-z0-9.:-]{0,100}$/u;
/**
 * GetFoundationModelAvailability for one model: whether the account's agreement, entitlement, authorization and Region allow it. Read-only. The id is the FOUNDATION model's (a `us.` or `global.` profile prefix is removed by the caller).
 * An answer that is not 200 is a thrown fixed word (`access_denied` when the role lacks the permission), so the caller can tell "no permission" from "not available".
 */
export function bedrockAvailability(ports: BedrockPorts): (modelId: string) => Promise<unknown> {
  if (!REGION.test(ports.region)) throw new CatalogCallError("refused", "region");
  const host = `bedrock.${ports.region}.amazonaws.com`;
  return async (modelId) => {
    if (!BEDROCK_AVAILABILITY_ID.test(modelId)) throw new CatalogCallError("refused", "model id");
    const path = `/foundation-model-availability/${enc(modelId)}`;
    const credentials = await ports.credentials();
    const headers = signGet({ host, region: ports.region, service: "bedrock", path, query: "", headers: { accept: "application/json" }, body: Buffer.alloc(0), credentials, now: new Date((ports.now ?? Date.now)()) });
    const answer = await ports.http({ url: `https://${host}${path}`, method: "GET", headers });
    if (answer.status !== 200) throw listRefused(answer.status);
    return answer.json;
  };
}

// The engine bridge (Code's worker -> the gateway's product route). Mirrored byte-for-byte by
// packages/model-gateway/contracts/model-gateway-product-ai.v1.json, which Code's worker reads in its tests (the gateway and the worker are both in this repository, and Cloud holds no copy; tests/unit/bridge-contracts-pins.test.ts pins the SHA-256 of all six).
//
// How a product call travels: the customer's test in the sandbox calls the worker's local port with a DUMMY Google key (it
// never holds the real one, nor the task token). The worker's trusted part removes the dummy key headers and any `key=`
// query, adds the TC-1 task token it already holds for the task (from GET /v1/internal/model-access, key purpose "task",
// Code #670) as `x-api-key`, and forwards to `<baseUrl>/v1/product/gemini/...`. The gateway refuses a request that still
// carries a Google credential or a URL key, so a sandbox can't reach it directly with a token in Google's places.
import { PRODUCT_KEY_REFUSED, PRODUCT_NOT_SET_UP, PRODUCT_OVER_BY_ONE_CALL, PRODUCT_PROVIDER_LIMITED, PRODUCT_PROVIDER_OVERLOADED, PRODUCT_PROVIDER_QUOTA, PRODUCT_PROVIDER_REFUSED, PRODUCT_VERTEX_NOT_CONNECTED } from "./product-route.js";
import { VERTEX_HOST_GLOBAL, VERTEX_VERSIONS } from "./product-vertex.js";
import { GCP_PROJECT, VERTEX_LOCATION } from "./product-vertex-credential.js";
import { GEMINI_HOST, GEMINI_MODEL, GEMINI_VERSIONS } from "./product-gemini.js";
import { PRODUCT_ROUTE_PREFIX } from "./server.js";
import { AUTH_ERROR } from "./token.js";
import { TASK_KEY_PURPOSE } from "./model-gateway-token.js";
import { PRODUCT_WIRES, type ProductWire } from "./product-wires.js";
import { PRODUCT_ENDPOINT_PATH } from "./product-endpoint.js";
import { ENDPOINT_ADDRESS_REFUSED } from "./endpoint-guard.js";
import { OPENAI_AGENT_UPSTREAM } from "./agent-openai.js";
import { EVENT_STREAM_CONTENT_TYPE, PRODUCT_BEDROCK_FEATURE, PRODUCT_BEDROCK_MODEL, PRODUCT_BEDROCK_MODEL_NOT_ENABLED, PRODUCT_BEDROCK_NOT_CONNECTED, PRODUCT_BEDROCK_OPERATION, PRODUCT_BEDROCK_QUOTA, PRODUCT_BEDROCK_REFUSED, PRODUCT_BEDROCK_THROTTLED } from "./product-bedrock.js";

export const PRODUCT_BRIDGE_VERSION = 1;
export const PRODUCT_BRIDGE = {
  version: PRODUCT_BRIDGE_VERSION,
  token: { contract: "model-gateway-token.v1.json", keyPurpose: TASK_KEY_PURPOSE, source: "GET /v1/internal/model-access", headers: ["x-api-key", "authorization: Bearer"] },
  routePrefix: PRODUCT_ROUTE_PREFIX,
  providers: [{
    name: "gemini", upstreamHost: GEMINI_HOST,
    paths: ["/v1/product/gemini/{version}/models/{model}:generateContent", "/v1/product/gemini/{version}/models/{model}:streamGenerateContent?alt=sse"],
    versions: [...GEMINI_VERSIONS], model: GEMINI_MODEL.source,
    workerRemovesHeaders: ["x-goog-api-key", "x-goog-user-project", "authorization"], workerRemovesQuery: ["key"],
  }],
  refusals: [
    { status: 401, type: AUTH_ERROR.error.type, message: AUTH_ERROR.error.message },
    { status: 403, type: "task_ended", message: "task ended" },
    { status: 404, type: "not_set_up", message: PRODUCT_NOT_SET_UP },
    { status: 422, type: "budget_exceeded", message: PRODUCT_OVER_BY_ONE_CALL },
    { status: 422, type: "budget_exceeded", messagePrefix: "Product AI budget has been exceeded! " },
    { status: 429, type: "busy", retryAfter: true },
    { status: 429, type: "budget_held", retryAfter: true },
    { status: 429, type: "provider_limited", message: PRODUCT_PROVIDER_LIMITED },
    { status: 400, type: "provider_refused", message: PRODUCT_PROVIDER_REFUSED },
    { status: 502, type: "product_key_refused", message: PRODUCT_KEY_REFUSED },
  ],
} as const;

/**
 * The Vertex half of the bridge (DEC 229b), its own file so the Gemini contract above (and Code's pinned copy) stays as it is:
 * packages/model-gateway/contracts/model-gateway-product-vertex.v1.json. The sandbox's Vertex SDK calls the worker's local port with a dummy
 * Google bearer token; the worker removes Google credential headers (the Authorization bearer, x-goog-user-project, x-goog-iam-*)
 * and any `key=` query, adds the task token as `x-api-key`, and forwards to `<baseUrl>/v1/product/vertex/...`. The project and
 * location in the path must be the ones connected in Settings: another one is refused (`not_allowed`). The gateway mints the
 * company's own Google token; the worker never holds one.
 */
export const PRODUCT_VERTEX_BRIDGE = {
  version: 1,
  bridge: "model-gateway-product-ai.v1.json",
  provider: {
    name: "vertex", upstreamHosts: ["{location}-aiplatform.googleapis.com", VERTEX_HOST_GLOBAL],
    paths: [
      "/v1/product/vertex/{version}/projects/{project}/locations/{location}/publishers/google/models/{model}:generateContent",
      "/v1/product/vertex/{version}/projects/{project}/locations/{location}/publishers/google/models/{model}:streamGenerateContent?alt=sse",
    ],
    versions: [...VERTEX_VERSIONS], project: GCP_PROJECT.source, location: VERTEX_LOCATION.source, model: GEMINI_MODEL.source,
    workerRemovesHeaders: ["authorization", "x-goog-api-key", "x-goog-user-project", "x-goog-iam-authorization-token", "x-goog-iam-authority-selector"], workerRemovesQuery: ["key"],
  },
  refusals: [
    { status: 400, type: "not_allowed", message: PRODUCT_VERTEX_NOT_CONNECTED },
    { status: 502, type: "product_key_refused", message: PRODUCT_KEY_REFUSED },
    { status: 503, type: "unavailable", message: "model access unavailable" },
  ],
} as const;

/**
 * The Bedrock half of the bridge (DEC 238 slice 2, bridge contract v2), its own file so the Gemini contract (and Code's pinned copy)
 * stays as it is: packages/model-gateway/contracts/model-gateway-product-bedrock.v2.json. The sandbox's AWS SDK has AWS_ENDPOINT_URL_BEDROCK_RUNTIME
 * set to the worker's local port and dummy AWS credentials; its request is SigV4-signed with them. The worker removes every
 * credential header (the dummy signature, session token, date and payload hash) and adds the task token as `x-api-key`, then forwards
 * to `<baseUrl>/v1/product/bedrock/model/{id}/{operation}`, streaming the answer back unbuffered (a ConverseStream answer is AWS's
 * binary event stream, application/vnd.amazon.eventstream). The gateway signs for the company's OWN role; the worker never holds one.
 * The model must be one the company picked; the Region is the connection's, never the request's.
 */
export const PRODUCT_BEDROCK_BRIDGE = {
  version: 2,
  bridge: "model-gateway-product-ai.v1.json",
  provider: {
    name: "bedrock",
    upstreamHost: "bedrock-runtime.{region}.amazonaws.com",
    paths: [
      "/v1/product/bedrock/model/{model}/converse",
      "/v1/product/bedrock/model/{model}/converse-stream",
      "/v1/product/bedrock/model/{model}/invoke",
      "/v1/product/bedrock/model/{model}/invoke-with-response-stream",
    ],
    model: "^[a-z0-9][a-z0-9.:-]{1,200}$",
    operations: {
      converse: "every picked model", "converse-stream": "every picked model",
      invoke: "Claude (Anthropic body) and Titan text embeddings", "invoke-with-response-stream": "Claude (Anthropic body)",
    },
    sandbox: { endpointEnvironment: "AWS_ENDPOINT_URL_BEDROCK_RUNTIME", credentials: "dummy" },
    streamContentType: EVENT_STREAM_CONTENT_TYPE,
    workerRemovesHeaders: ["authorization", "x-amz-security-token", "x-amz-date", "x-amz-content-sha256"],
    gatewayRefusesHeaders: ["authorization", "x-amz-security-token", "x-amz-bedrock-*", "x-amzn-bedrock-*"],
    workerRemovesQuery: [],
  },
  refusals: [
    { status: 400, type: "not_allowed", message: PRODUCT_BEDROCK_FEATURE },
    { status: 400, type: "not_allowed", message: PRODUCT_BEDROCK_MODEL },
    { status: 400, type: "not_allowed", message: PRODUCT_BEDROCK_OPERATION },
    { status: 404, type: "not_set_up", message: PRODUCT_BEDROCK_NOT_CONNECTED },
    { status: 403, type: "model_not_enabled", message: PRODUCT_BEDROCK_MODEL_NOT_ENABLED },
    { status: 502, type: "product_key_refused", message: PRODUCT_BEDROCK_REFUSED },
    { status: 429, type: "provider_limited", message: PRODUCT_BEDROCK_THROTTLED },
    { status: 429, type: "provider_quota", message: PRODUCT_BEDROCK_QUOTA },
    { status: 400, type: "provider_refused", message: PRODUCT_PROVIDER_REFUSED },
    { status: 503, type: "unavailable", message: "model access unavailable" },
  ],
} as const;

/** The refusals the plain-token wires answer, as the worker's refusal map reads them (status, type; the words are the route's fixed ones, or the guard's for `invalid_request` and `request_too_large`). */
const PLAIN_REFUSALS = [
  { status: 401, type: AUTH_ERROR.error.type, message: AUTH_ERROR.error.message },
  { status: 403, type: "task_ended", message: "task ended" },
  { status: 404, type: "not_set_up", message: PRODUCT_NOT_SET_UP },
  { status: 422, type: "budget_exceeded", message: PRODUCT_OVER_BY_ONE_CALL },
  { status: 422, type: "budget_exceeded", messagePrefix: "Product AI budget has been exceeded! " },
  { status: 429, type: "busy", retryAfter: true },
  { status: 429, type: "budget_held", retryAfter: true },
  { status: 429, type: "provider_limited", message: PRODUCT_PROVIDER_LIMITED, retryAfter: true },
  { status: 429, type: "provider_quota", message: PRODUCT_PROVIDER_QUOTA },
  { status: 429, type: "provider_overloaded", message: PRODUCT_PROVIDER_OVERLOADED, retryAfter: true },
  { status: 400, type: "provider_refused", message: PRODUCT_PROVIDER_REFUSED },
  { status: 400, type: "invalid_request", messageFixed: false },
  { status: 413, type: "request_too_large", message: "the request is too large" },
  { status: 502, type: "product_key_refused", message: PRODUCT_KEY_REFUSED },
] as const;
/** What the worker removes from a plain-token call before it leaves: every credential header the sandbox's SDK sent (the dummy key). Nothing else but the family's allow list is forwarded. */
const PLAIN_REMOVES_HEADERS = ["authorization", "x-api-key", "api-key", "cookie", "openai-organization", "openai-project", "x-goog-api-key"];

function plainProvider(wireIds: readonly string[], provider: "openai" | "openrouter" | "anthropic", host: string, sandbox: { baseUrl: string; keys: string[] }, allowedHeaders: readonly string[]) {
  const wires: readonly ProductWire[] = PRODUCT_WIRES.filter((w) => wireIds.includes(w.id));
  return plainShape(provider, host, wires.map((w) => `${w.path}${w.queries.includes("beta=true") ? "[?beta=true]" : ""}`), [...new Set(wires.flatMap((w) => w.queries))], "named in the request body; the gateway refuses a model with no price", sandbox, allowedHeaders);
}
function plainShape<N extends string>(name: N, host: string, paths: readonly string[], queries: readonly string[], model: string, sandbox: { baseUrl: string; keys: string[] }, allowedHeaders: readonly string[]) {
  return {
    name, upstreamHost: host, paths, queries, model,
    sandbox: { baseUrlEnvironment: sandbox.baseUrl, keyEnvironment: sandbox.keys, credentials: "dummy" },
    workerForwardsHeaders: allowedHeaders, workerRemovesHeaders: PLAIN_REMOVES_HEADERS, workerRemovesQuery: [] as string[],
  };
}

/**
 * PRODUCT-AI S3: the OpenAI half of the bridge (packages/model-gateway/contracts/model-gateway-product-openai.v1.json), its own file so the Gemini, Vertex and Bedrock contracts stay as they are. The sandbox's OpenAI SDK has OPENAI_BASE_URL set to the helper (the row, the
 * exec's token) and a dummy key; the worker removes every credential header, adds the task token as `x-api-key`, and forwards to `<baseUrl>/v1/product/openai/v1/{chat/completions,responses}` (and OpenRouter's `.../openrouter/api/v1/chat/completions`:
 * the same OpenAI wire on the project's own OpenRouter key). No scope header ever (an eval stage's scope is refused on these wires); one call at a time; one attempt; no redirect.
 */
export const PRODUCT_OPENAI_BRIDGE = {
  version: 1,
  bridge: "model-gateway-product-ai.v1.json",
  providers: [
    plainProvider(["openai_chat", "openai_responses"], "openai", OPENAI_AGENT_UPSTREAM.openai.host, { baseUrl: "OPENAI_BASE_URL", keys: ["OPENAI_API_KEY"] }, ["content-type", "accept", "user-agent", "openai-beta"]),
    plainProvider(["openrouter_chat"], "openrouter", OPENAI_AGENT_UPSTREAM.openrouter.host, { baseUrl: "OPENAI_BASE_URL", keys: ["OPENAI_API_KEY"] }, ["content-type", "accept", "user-agent", "openai-beta"]),
  ],
  refusals: PLAIN_REFUSALS,
} as const;

/** PRODUCT-AI S3: the Anthropic half (packages/model-gateway/contracts/model-gateway-product-anthropic.v1.json): ANTHROPIC_BASE_URL and a dummy key in the sandbox; `<baseUrl>/v1/product/anthropic/v1/messages[?beta=true]` at the gateway. The same rules as the OpenAI half. */
export const PRODUCT_ANTHROPIC_BRIDGE = {
  version: 1,
  bridge: "model-gateway-product-ai.v1.json",
  provider: plainProvider(["anthropic_messages"], "anthropic", "api.anthropic.com", { baseUrl: "ANTHROPIC_BASE_URL", keys: ["ANTHROPIC_API_KEY"] }, ["content-type", "accept", "user-agent", "anthropic-version", "anthropic-beta"]),
  refusals: PLAIN_REFUSALS,
} as const;

/**
 * AI-STORES V3-4: the half for a project's own OpenAI-compatible address (packages/model-gateway/contracts/model-gateway-product-endpoint.v1.json), its own file so the other contracts stay as they are. The sandbox's OpenAI SDK has OPENAI_BASE_URL set to the helper (the row
 * `endpoint`, the exec's token) and a dummy key; the worker removes every credential header, adds the task token as `x-api-key`, and forwards to `<baseUrl>/v1/product/endpoint/v1/chat/completions`: Chat Completions only, no query, no scope header, one call at a time,
 * one attempt, no redirect. The address and key are the project's own, sealed together in the gateway's store: the worker and the sandbox never hold or name them (the upstream below is a description, never an address), and the gateway's own refusals carry fixed words that
 * never repeat the address (`endpoint_refused`). Only a registered model is sent; its price is the catalog model's or the one the admin typed.
 */
export const PRODUCT_ENDPOINT_BRIDGE = {
  version: 1,
  bridge: "model-gateway-product-ai.v1.json",
  provider: plainShape("endpoint", "the project's own OpenAI-compatible address: https, port 443, a public host, connected by a company admin (never named to the worker or the sandbox)", [PRODUCT_ENDPOINT_PATH], [""],
    "named in the request body; the gateway sends only a model the admin registered and refuses one with no price", { baseUrl: "OPENAI_BASE_URL", keys: ["OPENAI_API_KEY"] }, ["content-type", "accept", "user-agent", "openai-beta"]),
  refusals: [...PLAIN_REFUSALS, { status: 403, type: "endpoint_refused", message: ENDPOINT_ADDRESS_REFUSED }],
} as const;

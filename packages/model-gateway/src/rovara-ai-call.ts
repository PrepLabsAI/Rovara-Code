// Rovara's AI as one call shape (DEC 240, DEC 243): the checked Anthropic request as Bedrock takes it, and what a failed Bedrock answer means.
// Shared by every route that can run on Rovara's own Bedrock account: agents, answers and learning. Only the operator's configured
// exempt list is free (DEC 254zzz312). This module holds no secret and reads nothing: the caller
// gives it the allow-list (`RovaraAi.models`) and the checked call.
import type { RovaraAi } from "./agent-ai.js";
import { createHash } from "node:crypto";
import type { ChargeSource } from "./charge-producer.js";
import { BEDROCK_MODEL_ACCESS_WORDS } from "./bedrock-byo-sessions.js";
import { BEDROCK_CONVERSE_ID, CONVERSE_DEFAULT_MAX_OUTPUT_TOKENS, REASONING_CARRYOVER_MODEL, REDACTED_REASONING_MODEL, toConverse } from "./bedrock-converse.js";
import { bedrockSafeTools, strictToolsFit } from "./bedrock-tool-schema.js";
import { BEDROCK_CLAUDE_ID, bedrockConversePath, bedrockInvokePath } from "./bedrock-transport.js";
import { BEDROCK_GLOBAL_CONVERSE_ID } from "@preplabsai/rovara-gateway-client/bedrock-model-ids";
import type { GuardFailure } from "./guard.js";
import { dropRefusedSampling, withoutRefusedSampling } from "./sampling-params.js";
import { dropRefusedThinking, withoutRefusedThinking } from "./thinking-params.js";
import type { RefusedLogReason, RouteCall, RouteRefusal } from "./server.js";

/** Pin the serving configuration; exemption is an operator billing decision, never source eligibility. */
export function rovaraChargeSource(ai: RovaraAi, cid: string): ChargeSource {
  return { source: { kind: "rovara_ai", id: ai.sourceId ?? "rovara-ai", name: "Rovara AI", provider: "bedrock", connectionRevision: createHash("sha256").update(JSON.stringify([...ai.models].sort())).digest("hex") }, billing: ai.exempt.has(cid) ? "exempt" : "customer" };
}

/** DEC 240: a model that is not on Rovara's AI allow-list. Before any hold. */
export const ROVARA_AI_MODEL: GuardFailure = Object.freeze({ ok: false as const, status: 400, code: "invalid_request", message: "This model is not offered on Rovara's AI." });
/** DEC 243c: a request a non-Claude model is not offered with on Rovara's AI (images, documents, thinking blocks, tool_choice none). */
export const ROVARA_AI_FEATURE: GuardFailure = Object.freeze({ ok: false as const, status: 400, code: "invalid_request", message: "This request uses something Rovara's AI does not offer for this model (only text and tools)." });
/** DEC 243: the model is on the allow-list but not enabled yet in Rovara's account (its one-time Marketplace enable). Free. */
export const ROVARA_AI_MODEL_NOT_ENABLED: RouteRefusal = Object.freeze({ ok: false as const, status: 503, code: "model_not_enabled", message: "This model is not enabled yet on Rovara's AI. Choose another model, or try again after Rovara enables it." });
/** Bedrock's words for "the account has no access to this model yet" (a Marketplace agreement or model access), read only to classify. */
const MODEL_ACCESS_WORDS = BEDROCK_MODEL_ACCESS_WORDS;
/** DEC 240: Bedrock refused Rovara's own role. Free: the customer is never charged for it. */
export const ROVARA_AI_UNAVAILABLE: RouteRefusal = Object.freeze({ ok: false as const, status: 503, code: "unavailable", message: "Rovara's AI is unavailable right now. Try again later." });
/**
 * Bedrock throttled the call (HTTP 429). A model whose tokens-per-minute quota in Rovara's account is 0 answers EVERY call this way, which is not an outage:
 * say what is wrong, and that another model is the way out. A real burst limit is the same answer, so the words say "used up or set to 0" and never claim which.
 * Free (an error answer has no output). Anthropic's own `rate_limit_error` type, so a client reads it as a limit, not as a provider outage.
 */
export const ROVARA_AI_QUOTA: RouteRefusal = Object.freeze({ ok: false as const, status: 429, code: "rate_limit_error", message: "Rovara's AI has no room for this model right now: its AWS quota is used up or set to 0. Choose another model, or try again later." });
export const PROVIDER_ERROR: RouteRefusal = Object.freeze({ ok: false as const, status: 502, code: "provider_error", message: "provider unavailable" });
/**
 * A request the provider refused as invalid (Bedrock's 400 ValidationException): the same 502 `provider_error`, with one fixed sentence so Code can tell it from an outage and say so in plain words
 * (the same sentence is `PROVIDER_REFUSED_MESSAGE` in @agentx/contracts: this package imports none, a test keeps the two equal). Never the provider's own text.
 */
export const PROVIDER_REFUSED: RouteRefusal = Object.freeze({ ok: false as const, status: 502, code: "provider_error", message: "The AI provider refused this request." });
/** Bedrock's InvokeModel body version for Anthropic models. */
export const BEDROCK_ANTHROPIC_VERSION = "bedrock-2023-05-31";

/**
 * The checked Anthropic body as Bedrock's InvokeModel takes it for a Claude id: no model or stream field (the path says both),
 * Bedrock's version, the allowed beta flags as a body field, and no metadata (Bedrock's Anthropic body has none). A model that refuses sampling controls (`id`: sampling-params.ts) is sent none, and a `thinking` setting it refuses is rewritten (thinking-params.ts): the body may
 * have been built for another model (an answers call on a company's own Bedrock answered by a substitute), and Bedrock answers `temperature is deprecated for this model` or a thinking-type error with a 400. The tools are made safe for Bedrock's limit on
 * union-typed parameters (bedrock-tool-schema.ts): this is the one place both Rovara's own Bedrock and a company's own pass (the company's own Anthropic key has anthropicKeyCall).
 */
export function invokeCall(checked: RouteCall, id: string): RouteCall {
  const rest = Object.fromEntries(Object.entries(withoutRefusedThinking(withoutRefusedSampling(JSON.parse(checked.bytes.toString("utf8")) as Record<string, unknown>, id), id)).filter(([name]) => !["model", "stream", "metadata"].includes(name)));
  const beta = checked.headers["anthropic-beta"];
  const body = { anthropic_version: BEDROCK_ANTHROPIC_VERSION, ...rest, ...(rest.tools === undefined ? {} : { tools: bedrockSafeTools(rest.tools).tools }), ...(beta === undefined ? {} : { anthropic_beta: beta.split(",").map((flag) => flag.trim()) }) };
  return { ...checked, model: id, bytes: Buffer.from(JSON.stringify(body)), headers: { "content-type": "application/json" }, path: bedrockInvokePath(id, checked.streaming) };
}

/**
 * The checked call as the company's OWN Anthropic key sends it (api.anthropic.com Messages): the same tool rewrite as invokeCall and the same sampling rule (a model that refuses `temperature`, `top_p` and `top_k` is sent none), and nothing else. The API holds the strict tools of one request to the same
 * limits as Bedrock does (20 strict tools, 24 optional parameters, 16 union-typed parameters; Anthropic docs, "Structured outputs", "Schema complexity limits": they "apply to all requests with `strict: true`"),
 * and a refused request here comes back to Pi as this route's 502 `provider_error`, which Pi's own retry without strict (it reads a 400 `invalid_request_error`) never sees. So the limits are kept before the call,
 * not after it fails. A request whose strict tools are within the limits and the grammar budget (bedrock-tool-schema.ts `strictToolsFit`; or with no tools) goes through byte for byte: not reshaped, and a prompt cache is not disturbed.
 * What the estimate cannot know (the API's compiled-grammar size is not published, and answers 400 "Schema is too complex for compilation") the gateway recovers from after the call: server.ts sends it once more without `strict` (`retryRefused`).
 */
export function anthropicKeyCall(call: RouteCall): RouteCall {
  // A model that refuses sampling controls is sent none (sampling-params.ts) and one that refuses the `thinking` setting is sent the one it takes (thinking-params.ts); every other model's body is the checked bytes as they were.
  const checked = dropRefusedThinking(dropRefusedSampling(call, call.model), call.model);
  let body: Record<string, unknown>;
  try { body = JSON.parse(checked.bytes.toString("utf8")) as Record<string, unknown>; } catch { return checked; }
  // Only a request past the limits is reshaped: the Messages API takes nullable types and Pi's strict form as they are, so anything within them goes out as it came.
  if (!Array.isArray(body.tools) || strictToolsFit(body.tools)) return checked;
  const tools = bedrockSafeTools(body.tools).tools;
  return JSON.stringify(tools) === JSON.stringify(body.tools) ? checked : { ...checked, bytes: Buffer.from(JSON.stringify({ ...body, tools })) };
}

/**
 * The checked call as Converse takes it, for a non-Claude Bedrock id (DEC 243c): held to at most the model's own output limit (`limit`, else the default), text and tools only. `refused` is the failure a
 * request Converse cannot carry gets (each route words its own). A `global.` profile is sent only when `allowGlobal` (a company's own Bedrock that allows global routing; Rovara's own account never).
 */
export function converseCall(checked: RouteCall, id: string, limit: number | undefined, refused: GuardFailure, allowGlobal = false): RouteCall | GuardFailure {
  const maxTokens = Math.min(checked.maxTokens, typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0 ? limit : CONVERSE_DEFAULT_MAX_OUTPUT_TOKENS);
  const converse = toConverse(JSON.parse(checked.bytes.toString("utf8")) as Record<string, unknown>, maxTokens, REASONING_CARRYOVER_MODEL.test(id), REDACTED_REASONING_MODEL.test(id));
  if (converse === undefined) return refused;
  // Converse emits no cachePoint: the dropped Anthropic markers cannot incur a cache-write charge.
  return { ...checked, usesPromptCache: false, model: id, maxTokens, bytes: Buffer.from(JSON.stringify(converse)), headers: { "content-type": "application/json" }, path: bedrockConversePath(id, checked.streaming, allowGlobal && BEDROCK_GLOBAL_CONVERSE_ID.test(id)) };
}

/**
 * The checked call (model by its agent name) as Rovara's AI sends it: only an allow-listed model; Claude through InvokeModel, any other through Converse (DEC 243c).
 * A model in `disabled` (GATEWAY_AGENT_MODELS_DISABLED) is held back and never called, whatever the signed token names and whether or not the company saved a fallback order (admission checks the token's
 * models only then): refused here, before any hold or send, as the learning route refuses it. This holds back a model the account cannot call yet (Claude 5.5 models, GPT-6) at call time, not only in the list.
 */
export function rovaraGuard(checked: RouteCall, ai: Pick<RovaraAi, "models" | "maxOutputTokens">, disabled?: ReadonlySet<string>): RouteCall | GuardFailure {
  const id = ai.models.get(checked.model);
  if (id === undefined || disabled?.has(checked.model) === true) return ROVARA_AI_MODEL;
  if (!BEDROCK_CLAUDE_ID.test(id)) return converseCall(checked, id, ai.maxOutputTokens?.(id), ROVARA_AI_FEATURE);
  return invokeCall(checked, id);
}
/** A request a non-Claude model on the company's own Bedrock is not offered with (images, documents, thinking blocks, tool_choice none): the same limit as Rovara's AI. */
export const BYO_BEDROCK_FEATURE: GuardFailure = Object.freeze({ ok: false as const, status: 400, code: "invalid_request", message: "This request uses something your Bedrock models are not offered with here (only text and tools)." });


/**
 * A Bedrock error answer on Rovara's own account carries no output and no token counts: nothing the company used, so it is never charged
 * (DEC 240b charges from Bedrock's token counts). This includes 5xx and model timeouts, and an exception that arrives as the stream's first
 * frame (bedrock-transport.ts answers that as its error status). A call that fails AFTER it was sent (a stream that breaks, a connection that drops) is settled at what was used, not the hold (failed-call.ts).
 * Its refusal of Rovara's own role is Rovara's to fix.
 */
/** Bedrock's ValidationException words for a request with too many union-typed tool parameters, read only to classify. */
const TOOL_UNION_WORDS = /too many parameters with union types/iu;
/** Bedrock's ValidationException words for strict tools whose compiled grammar is too large ("The compiled grammar is too large, which would cause performance issues..."), read only to classify. */
const TOOL_GRAMMAR_WORDS = /compiled grammar is too large|too complex for compilation/iu;
/**
 * The fixed log reason of a Bedrock 400 (its ValidationException: the request itself is refused, before any generation): `upstream_validation`, or
 * `upstream_validation_tool_unions` when it is the tool-schema union limit, `upstream_validation_grammar` when it is the strict tools' compiled grammar being too large (bedrock-tool-schema.ts: the gateway has already sent the call once more without strict by then). Only the class is read from the answer; its text and the
 * request are never logged. Other statuses have none here.
 */
export function bedrockValidationReason(status: number, body?: Uint8Array): "upstream_validation" | "upstream_validation_tool_unions" | "upstream_validation_grammar" | undefined {
  if (status !== 400) return undefined;
  const text = body === undefined ? "" : Buffer.from(body).toString("utf8");
  return TOOL_UNION_WORDS.test(text) ? "upstream_validation_tool_unions" : TOOL_GRAMMAR_WORDS.test(text) ? "upstream_validation_grammar" : "upstream_validation";
}

export function rovaraProviderFailure(status: number, body?: Uint8Array): { charged: boolean; refusal: RouteRefusal; reason: RefusedLogReason } {
  if (status === 403 && body !== undefined && MODEL_ACCESS_WORDS.test(Buffer.from(body).toString("utf8"))) return { charged: false, refusal: ROVARA_AI_MODEL_NOT_ENABLED, reason: "bedrock_403" };
  if (status === 401) return { charged: false, refusal: ROVARA_AI_UNAVAILABLE, reason: "bedrock_401" };
  if (status === 403) return { charged: false, refusal: ROVARA_AI_UNAVAILABLE, reason: "bedrock_403" };
  if (status === 429) return { charged: false, refusal: ROVARA_AI_QUOTA, reason: "bedrock_429" };
  const validation = bedrockValidationReason(status, body);
  return validation === undefined ? { charged: false, refusal: PROVIDER_ERROR, reason: "bedrock_other" } : { charged: false, refusal: PROVIDER_REFUSED, reason: validation };
}

/** Whether a model id a company picked on its OWN Bedrock can be sent: Claude (InvokeModel), any other maker's (Converse), and a `global.` profile of another maker only on a connection that allows global routing. */
export const byoServable = (id: string, allowGlobal: boolean): boolean => BEDROCK_CLAUDE_ID.test(id) || BEDROCK_CONVERSE_ID.test(id) || (allowGlobal && BEDROCK_GLOBAL_CONVERSE_ID.test(id));
/** The call to a model a company picked on its OWN Bedrock: Claude through InvokeModel, any other maker's through Converse (a `global.` profile only on a connection that allows global routing). */
export const byoCall = (checked: RouteCall, id: string, allowGlobal: boolean): RouteCall | RouteRefusal => (BEDROCK_CLAUDE_ID.test(id) ? invokeCall(checked, id) : converseCall(checked, id, undefined, BYO_BEDROCK_FEATURE, allowGlobal));
/** The Anthropic rows a company's Bedrock model is also priced against: only a Claude id has one, so any other maker's model is priced on its Bedrock row alone. */
export const claudePricedAs = (models: Readonly<Record<string, string>>, model: string): Array<{ provider: string; model: string }> => Object.entries(models).filter(([, id]) => id === model && BEDROCK_CLAUDE_ID.test(id)).map(([name]) => ({ provider: "anthropic", model: name }));

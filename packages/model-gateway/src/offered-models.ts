// "Agents pick models" (DEC 243c, DEC 236j): which models one company's agents may use. Rovara Code reads this list for the company's
// page (it offers exactly these models and refuses any other), so it must be what the agent route accepts for that company on its very
// next call. The shape is Code's OfferedAgentModels (contracts/shared/offered-agent-models.v1.json):
//
//   GET /v1/service/companies/<companyId>/offered-models   ->   { "version": 1, "models": [ { "model": "<name>" }, ... ] }
//
// Authentication: a service token the Code install's broker signs with its TASK key, so this route trusts exactly what the agent route
// trusts (the pinned issuer, the pinned task key ids, the JWKS the install publishes) and nothing else: no new key, no new secret. It is
// a different token from a task token on purpose: header typ `rovara-service+jwt`, audience `rovara-model-gateway-offered-models`, exactly
// the claims iss/aud/jti/iat/nbf/exp/cid, at most SERVICE_TOKEN_SECONDS of life, so a task token never opens this route and this token
// never opens the agent route. (The vertex-check HMAC is Cloud's own KMS key: only Cloud's settings role may sign with it, and Code's
// broker has no such right, so it is not an option for Code.)
//
// DEC 254zzz84(4): with the company's saved fallback order, the list is the models of every usable source of that order, in order, each once (the agent
// route admits the first source that serves the call's model); without one, exactly the first choice's list as before.
//
// Company isolation: the company is the token's `cid`, the path must name the same company (anything else is refused as an unsigned call,
// so a caller that builds company A's address with company B's token learns nothing), and every read below is for that one company. The
// source row's own companyId is checked again by CompanyAgentAiSource.
//
// Every failure is a fixed answer: nothing from the request, a token or the store is echoed or logged.
import { openRouterAdmittedPolicy, openRouterCapOrder, openRouterRates, type OpenRouterPolicy, type OpenRouterRows } from "./openrouter-policy.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { ROVARA_AI_US_MODELS } from "@preplabsai/rovara-gateway-client/rovara-ai-models";
import { agentSourceSwitchedOn, resolveAgentSource, type AgentAiSource, type AgentAiSourceReader, type ByoBedrock } from "./agent-ai.js";
import { BEDROCK_CLAUDE_ID } from "./bedrock-transport.js";
import { BEDROCK_CONVERSE_ID, BEDROCK_GLOBAL_CONVERSE_ID } from "@preplabsai/rovara-gateway-client/bedrock-model-ids";
import type { LearningKeySource } from "./learning-route.js";
import { COMPANY, record, whole, type AgentSourceName } from "./model-gateway-token.js";
import { pinsNone, serviceClaimCount, sourceOrderOf } from "./source-pin.js";
import { serviceCallLimiter } from "./service-call.js";
import type { SignedTokenKind } from "./token.js";
import { modelShutDown } from "@preplabsai/rovara-gateway-client/retired-models";
import { dearerPrice, validPrice, type PriceSource, type ResolvedPrice } from "./price.js";
import { resolvePrice } from "./price-sanity.js";
import type { CatalogLive } from "./model-catalog-view.js";
import type { CatalogModel, CatalogSource } from "./gateway-model-catalog.js";
import type { RatedJob } from "./model-rating-view.js";
import { gatewayDisplayName } from "./model-display-name.js";

/** What the offered answer reads of the live catalog: the own-key sources' names, a model's passed check (the "tested" mark) and its retirement (the wire's `retiring` and `retired`). */
export type OfferedCatalog = Pick<CatalogLive, "keyModelNames"> & Partial<Pick<CatalogLive, "checkPassed" | "retirement" | "retiredRecently" | "loaded">>;
export const SERVICE_TOKEN_TYPE = "rovara-service+jwt";
export const SERVICE_TOKEN_AUDIENCE = "rovara-model-gateway-offered-models";
export const SERVICE_TOKEN_SECONDS = 60;
export const SERVICE_TOKEN_CLAIMS = ["iss", "aud", "jti", "iat", "nbf", "exp", "cid"] as const;
export const OFFERED_MODELS_PATH = /^\/v1\/service\/companies\/(org_[0-9a-z]{20})\/offered-models$/u;
/** Code's AGENT_MODEL_NAME (packages/contracts/src/agent-model-choice.ts). The gateway still sends at most 64 until it publishes the live OpenRouter list; Cloud and Code take 512 (OFFERED_AGENT_MODELS_MAX). */
export const OFFERED_MODEL_NAME = /^(?:[A-Za-z0-9][A-Za-z0-9._:-]{0,127}|[a-z0-9][a-z0-9._-]{0,62}\/[a-z0-9][a-z0-9._-]{0,62}(?::[a-z0-9][a-z0-9._-]{0,31})?)$/u;
/** The most names one non-OpenRouter source offers (Rovara AI, own keys, own Bedrock, own endpoint). */
export const OFFERED_MODELS_MAX = 64;
/** The most names one company's whole list holds, and the most OpenRouter's live list may add (Code and Cloud take 512: OFFERED_AGENT_MODELS_MAX). */
export const OFFERED_LIST_MAX = 512;
/** The most bytes the answer's JSON may take: Code's reader refuses more (OFFERED_AGENT_MODELS_BODY_MAX_BYTES, computed there from the schema's worst case; a test holds the two equal). Rows go from the END until it fits. */
export const OFFERED_BODY_MAX_BYTES = 512 * 3_072 + 64 * 512 + 4_096;
/**
 * The header a reader sends to ask for the model facts (Code's OFFERED_FACTS_HEADER; a test holds the two equal). Without it the answer carries no facts and stays under the older readers' limit:
 * the offered entry is strict, so a broker older than the facts refuses a list that carries them, and the gateway deploys before the broker (beta) and apart from prod Code.
 */
export const OFFERED_FACTS_HEADER = "x-rovara-offered-facts";
export const OFFERED_FACTS_HEADER_VALUE = "1";
/**
 * The header a reader sends to ask which source offers which model (Code's OFFERED_GROUPS_HEADER; a test holds the two equal). Without it the answer carries no `sources`: the offered list is strict, so a broker older than the
 * groups refuses an answer that has them, and the gateway deploys ahead of Code.
 */
export const OFFERED_GROUPS_HEADER = "x-rovara-offered-groups";
export const OFFERED_GROUPS_HEADER_VALUE = "1";
/** The word each source's group is labelled by (Code's OFFERED_SOURCE_LABEL_KEYS; a test holds the two equal): the apps turn it into "Your Bedrock", "Rovara's AI" and so on. */
export const OFFERED_SOURCE_LABEL_KEYS: Readonly<Record<AgentSourceName, string>> = Object.freeze({ rovara: "rovara_ai", anthropic_key: "own_anthropic_key", bedrock_byo: "own_bedrock", openai_key: "own_openai_key", openrouter_key: "own_openrouter_key", custom_endpoint: "own_endpoint" });
/** One source's models of the answer, in the company's saved order: the source that would run and pay for each model (the first in the order that offers it). */
export interface OfferedSourceGroup { source: AgentSourceName; labelKey: string; models: string[] }
/** The body limit of a reader that does not ask for the facts (Code's OFFERED_AGENT_MODELS_BODY_MAX_BYTES_WITHOUT_FACTS, the limit every reader before them takes). */
export const OFFERED_BODY_MAX_BYTES_WITHOUT_FACTS = 512 * 2_048 + 64 * 512 + 4_096;
/** At most this many checks at once and started per minute, per serving task, before any key fetch (the path is on the public load balancer). */
export const OFFERED_MODELS_OPEN = 8;
export const OFFERED_MODELS_PER_MINUTE = 600;

/** `srcs`: SOURCE-PIN, the sources the company's "Use AI from" choice allows, on the two service calls that pick a source (this one and the rate quote). Absent: no pin (the legacy answer). */
export interface ServiceClaims { iss: string; aud: typeof SERVICE_TOKEN_AUDIENCE; jti: string; iat: number; nbf: number; exp: number; cid: string; srcs?: AgentSourceName[] }
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
/** The service token's claims, exactly, for one audience (each service route has its own: a token for one never opens another). */
export function parseServiceClaimsFor<A extends string>(value: unknown, audience: A, options: { sources?: boolean } = {}): (Omit<ServiceClaims, "aud"> & { aud: A }) | undefined {
  const c = record(value);
  // Exactly the seven claims; only a call that picks a source may carry an eighth, `srcs` (a list of distinct known sources), and then it must be one.
  if (c === undefined || Object.keys(c).length !== serviceClaimCount(c, SERVICE_TOKEN_CLAIMS.length, options.sources === true) || !SERVICE_TOKEN_CLAIMS.every((name) => Object.hasOwn(c, name))) return undefined;
  if (typeof c.iss !== "string" || c.iss.length === 0 || c.iss.length > 2048 || c.aud !== audience) return undefined;
  if (typeof c.jti !== "string" || !UUID.test(c.jti) || !whole(c.iat) || !whole(c.nbf) || !whole(c.exp)) return undefined;
  if (typeof c.cid !== "string" || !COMPANY.test(c.cid)) return undefined;
  return c as unknown as Omit<ServiceClaims, "aud"> & { aud: A };
}
export function parseServiceClaims(value: unknown): ServiceClaims | undefined {
  return parseServiceClaimsFor(value, SERVICE_TOKEN_AUDIENCE, { sources: true });
}
export const SERVICE_TOKEN_KIND: SignedTokenKind<ServiceClaims> = { typ: SERVICE_TOKEN_TYPE, parse: parseServiceClaims, maxSeconds: SERVICE_TOKEN_SECONDS };

/**
 * Anthropic's own models, named as Anthropic's API names them (the engine names Code's catalog uses): what a company that connected its
 * own Anthropic key (or saved no choice: company-key mode) may use. One name per model. DERIVED from the model policy, never typed here: the Claude names of ROVARA_AI_US_MODELS
 * (which the policy holds in one file), the first name of each Bedrock id (the dated twin of a name is the same model). The policy's hold is Rovara's own account's: it does not apply to a company's own key.
 */
export const ANTHROPIC_KEY_AGENT_MODELS: readonly string[] = Object.freeze(claudeNamesOf(ROVARA_AI_US_MODELS));
/** The first name of each distinct Bedrock id in `<name>=<id>` pairs, in order. */
function claudeNamesOf(pairs: string): string[] {
  const seen = new Set<string>();
  return pairs.split(",").flatMap((pair) => { const [name, id] = pair.split("="); if (name === undefined || id === undefined || seen.has(id)) return []; seen.add(id); return [name]; });
}
/**
 * GATEWAY_AGENT_MODELS_DISABLED: model names an operator holds back from Rovara's AI, comma-separated; empty or absent means none. There is no typed default list any more: a model the account cannot
 * call fails its probe (a refused one is tried again each week, model-catalog-probe.ts) and is not offered until it passes, so the catalog decides. Throws on anything else.
 */
export function parseDisabledAgentModels(value: string | undefined): ReadonlySet<string> {
  if (value === undefined || value.trim() === "") return new Set();
  const names = value.split(",").map((name) => name.trim());
  if (names.length > OFFERED_MODELS_MAX || names.some((name) => !OFFERED_MODEL_NAME.test(name)) || new Set(names).size !== names.length) throw new Error("invalid disabled agent models");
  return new Set(names);
}

export type OfferedModelsOutcome = { ok: true; models: string[]; /** bedrock_byo only: the company's whole name-to-Bedrock-id map (as the agent route meters it), for the price shown. */ byoModels?: ReadonlyMap<string, string> } | { ok: false; status: number; code: string; message: string };
const refusal = (status: number, code: string, message: string): OfferedModelsOutcome => ({ ok: false, status, code, message });
export const OFFERED_BYO_OFF = refusal(403, "no_ai_key", "Choose AI for your agents: your own Bedrock is not available on this install.");
export const OFFERED_BYO_NOT_CONNECTED = refusal(403, "no_ai_key", "Connect your Bedrock: this company chose its own Bedrock for its agents, and no AWS role is connected.");
export const OFFERED_ROVARA_OFF = refusal(403, "no_ai_key", "Choose AI for your agents: Rovara's AI is not available on this install.");
export const OFFERED_EMPTY = refusal(503, "unavailable", "No models are available for your agents right now.");
/** DEC 254t: the company chose a source this install has not switched on, or does not offer (the agent route's AGENT_SOURCE_SWITCHED_OFF / AGENT_CHAT_NOT_OFFERED). */
export const OFFERED_SWITCHED_OFF = refusal(403, "no_ai_key", "Choose AI for your agents: the AI source your company chose is not switched on for this install.");
export const OFFERED_CHAT_OFF = refusal(403, "no_ai_key", "Choose AI for your agents: the AI source your company chose is not available on this install.");
/**
 * DEC 254t (A2): the OpenAI models a company on its own OpenAI key may use (OpenAI's API names). Owner to confirm the list before the kind
 * is switched on; each must have passed the real-key check's tool call. Chat Completions (`/v1/chat/completions`) or, for the models
 * agent-openai-responses.ts names, the Responses API (`/v1/responses`): `gpt-5-codex` is served on the Responses API only and answered 404 on Chat Completions,
 * so it is not here (a test holds that). The first name is the source's default (what a saved step model that is no longer offered falls back to).
 * 2026-12-06: gpt-5 and gpt-5-mini shut down on 2026-12-11 (https://developers.openai.com/api/docs/deprecations); OpenAI names gpt-6.2-sol and gpt-6.1-terra
 * as their replacements. 2026-12-07: gpt-6.2-astra and gpt-6-luna added (both live on the Responses route; gpt-6-luna is also the named replacement for gpt-5-nano).
 * Prices: https://developers.openai.com/api/docs/pricing (gpt-6.2-sol $2 in / $10 out, gpt-6.1-terra $1 / $5, gpt-6.2-astra $8 / $40, gpt-6-luna $0.10 / $0.50 per million tokens).
 */
export const OPENAI_KEY_AGENT_MODELS: readonly string[] = Object.freeze(["gpt-6.2-sol", "gpt-6.1-terra", "gpt-6.2-astra", "gpt-6-luna"]);
/**
 * OpenAI still serves gpt-5 and gpt-5-mini until its own shutdown day. Until a gateway has read a catalog (every environment runs the catalog job now, but a gateway that has read none yet answers as it always did) the own-OpenAI-key list keeps
 * them (after the current models, never the default) until that day. After 2026-12-11 this is OPENAI_KEY_AGENT_MODELS and the rows can go. The day is OpenAI's
 * (https://developers.openai.com/api/docs/deprecations, checked 2026-12-06); where the catalog runs, the same day reaches people as data (an operator's `retire` row).
 */
const OPENAI_KEY_SERVED_UNTIL: ReadonlyArray<{ model: string; on: string }> = Object.freeze([{ model: "gpt-5", on: "2026-12-11" }, { model: "gpt-5-mini", on: "2026-12-11" }]);
/**
 * The own-OpenAI-key seeds at `nowMs`. Where a live catalog has been read, retirement is the catalog's data and the seeds are the current models alone. Where none has (not read yet), the current models, then the ones OpenAI still serves until its shutdown day, as before.
 */
export function openAiKeySeeds(nowMs: number = Date.now(), catalog?: { loaded?(): boolean }): readonly string[] {
  if (catalog?.loaded?.() === true) return OPENAI_KEY_AGENT_MODELS;
  const live = OPENAI_KEY_SERVED_UNTIL.filter((row) => !modelShutDown(row, nowMs)).map((row) => row.model);
  return live.length === 0 ? OPENAI_KEY_AGENT_MODELS : [...OPENAI_KEY_AGENT_MODELS, ...live];
}
/**
 * What the agent route accepts for a company with this source, now. rovara: every name the gateway's allow-list calls (one name per
 * Bedrock id; a dated alias of the same profile is not a second model), minus the disabled ones. anthropic_key, or nothing saved:
 * Anthropic's models. bedrock_byo: see offeredByoModels. Never empty (a refusal), never more than `live.max` (OFFERED_MODELS_MAX unless the install sets
 * GATEWAY_ROVARA_AI_MODELS_MAX), never a name the contract's pattern rejects. With the live catalog (`live.catalog`), the own-key sources also list the models the catalog offers (model-catalog-view.ts).
 */
export function offeredModelsFor(source: AgentAiSource | undefined, rovara: { models: ReadonlyMap<string, string> } | undefined, disabled: ReadonlySet<string>, live: { catalog?: OfferedCatalog; max?: number } = {}): OfferedModelsOutcome {
  let names: string[];
  // bedrock_byo is answered from the company's own connection (offeredByoModels), never here.
  if (source === "bedrock_byo") return OFFERED_BYO_OFF;
  // OpenRouter's models come from its live list (offeredOpenRouterModels), never from here.
  if (source === "openrouter_key") return OFFERED_CHAT_OFF;
  if (source === "custom_endpoint") return OFFERED_CHAT_OFF;
  if (source === "rovara") {
    if (rovara === undefined) return OFFERED_ROVARA_OFF;
    names = rovaraNames(rovara.models, disabled);
  } else names = keyNames(source === "openai_key" ? "openai" : "anthropic", live.catalog);
  names = names.filter((name) => OFFERED_MODEL_NAME.test(name)).slice(0, live.max ?? OFFERED_MODELS_MAX);
  return names.length === 0 ? OFFERED_EMPTY : { ok: true, models: names };
}

export const OFFERED_ENDPOINT_NOT_CONNECTED = refusal(403, "no_ai_key", "Connect your endpoint: this company chose its own endpoint for its agents, and none is connected.");
/** DEC 254t (A3): the company's own endpoint offers exactly the names it registered (those Code's name shape accepts). */
export async function offeredEndpointModels(read: OfferedModelsHandlerOptions["endpointModels"], iss: string, cid: string): Promise<OfferedModelsOutcome> {
  if (read === undefined) return OFFERED_CHAT_OFF;
  const names = await read(iss, cid);
  if (names === undefined) return OFFERED_ENDPOINT_NOT_CONNECTED;
  const offered = names.filter((name) => OFFERED_MODEL_NAME.test(name)).slice(0, OFFERED_MODELS_MAX);
  return offered.length === 0 ? OFFERED_EMPTY : { ok: true, models: offered };
}

/**
 * DEC 238, slice 1: the models the agent route accepts for a company on its own Bedrock are exactly the names of that company's own
 * connection (`models`: agent model name to the Bedrock Claude id or profile it picked), and only Claude ids are sent (server.ts guard).
 * The connection is read for the verified token's install and company only. The disabled list does not apply (it is Rovara's account).
 */
export async function offeredByoModels(byo: Pick<ByoBedrock, "connection"> | undefined, iss: string, cid: string): Promise<OfferedModelsOutcome> {
  if (byo === undefined) return OFFERED_BYO_OFF;
  const found = await byo.connection(iss, cid);
  if (found === undefined) return OFFERED_BYO_NOT_CONNECTED;
  // Claude, and any other maker's model the company picked (parseBedrockConnect has already refused an id the agent route could not call).
  const names = Object.entries(found.connection.models).filter(([name, id]) => (BEDROCK_CLAUDE_ID.test(id) || BEDROCK_CONVERSE_ID.test(id) || BEDROCK_GLOBAL_CONVERSE_ID.test(id)) && OFFERED_MODEL_NAME.test(name)).map(([name]) => name).slice(0, OFFERED_MODELS_MAX);
  // The whole map, not only the offered names: metering prices the dearer of the Bedrock row and the Anthropic row of EVERY name that stands for the same id (server.ts alsoPricedAs), so the price shown must read the same names.
  return names.length === 0 ? OFFERED_EMPTY : { ok: true, models: names, byoModels: new Map(Object.entries(found.connection.models)) };
}

/**
 * DEC 254zzz41 (L4-GW6): the provider a model is attributed to when Code looks for a SECOND reviewer from another provider. Rovara's AI serves many
 * vendors through one account, so a model's provider is its vendor (a Claude name is anthropic; a Bedrock id's leading vendor, after any geography
 * prefix); every other source is ONE connection, so all its models are that one provider (the company pays through that one source only).
 */
export const BEDROCK_VENDOR_ALIASES: Readonly<Record<string, string>> = Object.freeze({ moonshotai: "moonshot" });
export function reviewerProviderOf(source: AgentAiSource | undefined, model: string): string | undefined {
  let provider: string | undefined;
  if (source === "openai_key") provider = "openai";
  else if (source === "bedrock_byo") provider = "bedrock";
  else if (source === "custom_endpoint") provider = "endpoint";
  else if (source === undefined || source === "anthropic_key") provider = "anthropic";
  else if (source === "rovara") {
    if (model.startsWith("claude-")) provider = "anthropic";
    else {
      const vendor = model.replace(/^(?:us|eu|apac|jp|au|ca)\./u, "").split(".", 1)[0] ?? "";
      provider = BEDROCK_VENDOR_ALIASES[vendor] ?? vendor;
    }
  }
  return provider !== undefined && /^[a-z][a-z0-9-]{0,63}$/u.test(provider) ? provider : undefined;
}
/** Code's OfferedAgentModels.reviewerAccess: a company-bound attestation of what the company's REAL connections serve now, and its company limit. */
export interface ReviewerAccess { companyId: string; companyLimitUsd: number; models: Array<{ model: string; provider: string }> }
export interface ReviewerAccessOptions {
  /** Whether the company's own account of this provider is connected now (the same store the agent route admits on). Absent: no reviewer access. */
  keys: Pick<LearningKeySource, "connected">;
  /** The company limit in micro-dollars the reviews share with the task's main AI (its room now), or undefined when none can be read. */
  companyLimitMicros(iss: string, cid: string): Promise<number | undefined>;
}
/**
 * Only from the SAME resolved source the agent route admits this company's next call on, and only while that source is really connected: an own-key
 * source needs its key connected now, Rovara's AI needs the install to serve it, own Bedrock and own endpoint were just read as connected. Anything
 * else (a failed read, no limit, a limit of zero) is no reviewer access, never a guess.
 */
export async function reviewerAccessFor(options: ReviewerAccessOptions, source: AgentAiSource | undefined, iss: string, cid: string, models: readonly string[]): Promise<ReviewerAccess | undefined> {
  try {
    if (source === "openai_key" ? (await options.keys.connected(iss, cid, "openai")) !== true : (source === undefined || source === "anthropic_key") && (await options.keys.connected(iss, cid, "anthropic")) !== true) return undefined;
    const micros = await options.companyLimitMicros(iss, cid);
    if (micros === undefined || !Number.isSafeInteger(micros) || micros <= 0) return undefined;
    const listed: Array<{ model: string; provider: string }> = [];
    for (const model of models) { const provider = reviewerProviderOf(source, model); if (provider !== undefined) listed.push({ model, provider }); }
    return listed.length === 0 ? undefined : { companyId: cid, companyLimitUsd: Math.min(1_000_000, micros / 1_000_000), models: listed };
  } catch { return undefined; }
}

export interface OfferedModelsHandlerOptions {
  /** OpenRouter's live model list: what an OpenRouter-key company is offered, with each model's price and facts (openrouter-policy.ts). Absent: none is offered. */
  openRouter?: OpenRouterRows;
  /** The most bytes the answer may take (default OFFERED_BODY_MAX_BYTES, Code's reader limit); a test may give a smaller one. */
  bodyMaxBytes?: number;
  /** A fixed-word log line (the answer was cut to fit its size limit). */
  log?: (event: { event: "offered_models_trimmed"; dropped: number }) => void;
  /** createSignedTokenVerifier(..., SERVICE_TOKEN_KIND) over this gateway's one install. */
  verify: (token: unknown) => Promise<ServiceClaims | undefined>;
  sources: AgentAiSourceReader;
  /** The agent route's Rovara's AI allow-list, when configured, and (DEC 254zzz3(1)) its exempt companies: an exempt company with no saved choice is offered what the agent route's default serves it. */
  rovara?: { models: ReadonlyMap<string, string>; exempt?: ReadonlySet<string> };
  /** The company key source the agent route reads (needed for the default above; without it no company is defaulted). */
  keys?: Pick<LearningKeySource, "connected" | "bedrockConnected"> & { identityFor?(iss: string, cid: string, provider: "openrouter"): Promise<{ sourceId: string; versionId: string } | undefined> };
  disabled: ReadonlySet<string>;
  /** The live catalog (model-catalog-view.ts): the own-key sources' offered models beyond their seeds. Absent: the seeds only, as before. */
  catalog?: OfferedCatalog;
  /** The most names one source offers (default OFFERED_MODELS_MAX); the install's GATEWAY_ROVARA_AI_MODELS_MAX. */
  maxNames?: number;
  /** The company's own Bedrock (DEC 238), when this gateway has it built (as the agent route's `agentAi.byo`). Absent: bedrock_byo is refused. */
  byo?: Pick<ByoBedrock, "connection">;
  /** DEC 254t: the switched-on kinds (as the agent route's `agentAi.switchedOn`). Absent: none. */
  switchedOn?: ReadonlySet<string>;
  /** DEC 254t (A2): which own-key Chat Completions sources this gateway has built (as the agent route's `agentAi.openai` / `.openrouter`). */
  chat?: { openai?: boolean; openrouter?: boolean };
  /** DEC 254t (A3): the names a company registered for its own endpoint (its sealed account; undefined when none). Absent: custom_endpoint is refused. */
  endpointModels?: (iss: string, cid: string) => Promise<readonly string[] | undefined>;
  /**
   * DEC 254zzz96 (2): set (GATEWAY_OFFERED_PRICES=on), each model carries its list price where the price snapshot knows it, for the company's step models
   * card only: `price: { inputUsdPerMillion, outputUsdPerMillion }`. Display only: a price that can't be read is left out, never a refusal. Absent: the
   * answer is exactly as before (Code accepts the field only from the release that added it, so it stays off until that release is installed).
   */
  priceOf?: (model: string, source: AgentAiSource | undefined, byoModels?: ReadonlyMap<string, string>) => Promise<OfferedModelPrice | undefined>;
  /** With `priceOf` set, prices ride on every answer unless this is set: then only a reader that asked for the facts (OFFERED_FACTS_HEADER) gets them (GATEWAY_OFFERED_PRICES off: older readers see no price field). */
  pricesOnlyToFactsReaders?: boolean;
  /**
   * Each offered model's `displayName` (the name people read; the id stays the key): the catalog's stored name (the provider's own, else the prettified id), OpenRouter's own `name`, else the prettified id.
   * Absent: the answer carries no `displayName` and is exactly as before (a reader older than this change refuses a member it does not know, so a gateway sends it only where its catalog is on: process.ts).
   */
  displayNameOf?: (model: string, source: AgentAiSource | undefined) => string | undefined;
  /**
   * Each offered model's facts beyond its name and price: its maker, its place in the strength order, its rating per job with the source and date of each, its lifecycle and the real result of its check (`OfferedFacts`).
   * All optional on the wire, and sent only to a reader that asks (OFFERED_FACTS_HEADER): a reader older than this change refuses a member it does not know. A model the facts say nothing about is left as it was.
   */
  factsOf?: (model: string, source: AgentAiSource | undefined) => OfferedFacts | undefined;
  /** DEC 254zzz41: set, the answer also carries `reviewerAccess` (above). Absent: the answer is exactly as before and no review can run. */
  reviewer?: ReviewerAccessOptions;
  now?: () => number;
}

/** Never asked: without a key source no company is defaulted (resolveAgentSource reads keys only for an exempt company). */
const NO_KEYS: Pick<LearningKeySource, "connected"> = { connected: async () => false };
const ANSWERS = {
  busy: { status: 429, body: { error: { type: "busy", message: "too many service calls; try again later" } } },
  notFound: { status: 404, body: { error: { type: "not_found", message: "not found" } } },
  notAllowed: { status: 405, body: { error: { type: "not_found", message: "not found" } } },
  refused: { status: 401, body: { error: { type: "unauthorized", message: "the service call is not signed" } } },
  unavailable: { status: 503, body: { error: { type: "unavailable", message: "model access unavailable" } } },
  noSourceAllowed: { status: 403, body: { error: { type: "source_not_allowed", message: "This company's AI settings don't allow any AI source." } } },
} as const;

/** One offered row as the answer carries it: a name, and for an OpenRouter model its connected identity, its price (or the plain fact that there is none), its free/tested marks and its own limits. Throws when the connection or the row is not readable. */
type OfferedEntry = { model: string } & Record<string, unknown>;
async function openRouterEntry(options: OfferedModelsHandlerOptions, iss: string, cid: string, entry: { model: string }): Promise<OfferedEntry> {
    const identity = await options.keys?.identityFor?.(iss, cid, "openrouter");
    if (identity === undefined || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/u.test(identity.sourceId) || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/u.test(identity.versionId)) throw new Error("connection unavailable");
    const policy = openRouterAdmittedPolicy(options.openRouter, entry.model), row = options.openRouter?.entry(entry.model);
    if (policy === undefined || row === undefined) throw new Error("price unavailable");
    const rates = openRouterRates(policy);
    // A price, or the plain fact that there is none; a free model says so; "Tested" is the old proof list; limits are the model's own (the clamped longest answer is what a call may ask for).
    const price = policy.class === "unknown" ? { priceKnown: false as const } : { price: { inputUsdPerMillion: rates.inputMicrosPerMTok / 1_000_000, outputUsdPerMillion: rates.outputMicrosPerMTok / 1_000_000 } };
    return { model: entry.model, identity: { provider: "openrouter", sourceId: identity.sourceId, connectionRevision: identity.versionId, modelId: entry.model }, ...price, ...(policy.class === "free" ? { free: true as const } : {}), ...(options.catalog?.checkPassed?.("openrouter", entry.model) === true ? { tested: true as const } : {}),
      limits: { contextWindow: Math.min(row.contextLength, 10_000_000), maxOutputTokens: policy.max_completion_tokens } };
}
/** The answer's body under the reader's size limit (OFFERED_BODY_MAX_BYTES): rows go from the END until the whole answer fits, with a log line, never a refusal. */
function fitToLimit(options: OfferedModelsHandlerOptions, models: readonly OfferedEntry[], reviewerAccess: ReviewerAccess | undefined, readerLimit: number, retired: readonly RetiredRow[] = [], groups?: readonly OfferedSourceGroup[]): { version: 1; models: readonly OfferedEntry[]; sources?: readonly OfferedSourceGroup[]; reviewerAccess?: ReviewerAccess; retired?: readonly RetiredRow[] } {
  // The groups name only models the answer still carries: a row cut to fit the limit leaves its group too (and a group left empty is dropped).
  const grouped = (list: readonly OfferedEntry[]): readonly OfferedSourceGroup[] => { const kept = new Set(list.map((entry) => entry.model)); return (groups ?? []).map((group) => ({ ...group, models: group.models.filter((name) => kept.has(name)) })).filter((group) => group.models.length > 0); };
  const encode = (list: readonly OfferedEntry[]) => ({ version: 1 as const, models: list, ...(groups === undefined || grouped(list).length === 0 ? {} : { sources: grouped(list) }), ...(reviewerAccess === undefined ? {} : { reviewerAccess }), ...(retired.length === 0 ? {} : { retired }) });
  const limit = Math.min(options.bodyMaxBytes ?? readerLimit, readerLimit);
  let kept = models;
  while (kept.length > 1 && Buffer.byteLength(JSON.stringify(encode(kept))) > limit) kept = kept.slice(0, Math.max(1, kept.length - Math.max(1, Math.ceil(kept.length / 20))));
  if (kept.length < models.length) { try { options.log?.({ event: "offered_models_trimmed", dropped: models.length - kept.length }); } catch { /* A log never changes the answer. */ } }
  return encode(kept);
}
/** Rovara AI's names in list order: one per Bedrock id (the first name wins), none the deploy or an operator holds back. */
function rovaraNames(models: ReadonlyMap<string, string>, disabled: ReadonlySet<string>): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const [name, id] of models) {
    if (seen.has(id)) continue;
    seen.add(id);
    if (!disabled.has(name)) names.push(name);
  }
  return names;
}
/** An own-key source's names: its seeds, and with the live catalog the models it offers beyond them (minus the operator's hides). */
function keyNames(source: "openai" | "anthropic", catalog: (Pick<CatalogLive, "keyModelNames"> & { loaded?(): boolean }) | undefined): string[] {
  const seeds = source === "openai" ? openAiKeySeeds(Date.now(), catalog) : ANTHROPIC_KEY_AGENT_MODELS;
  return catalog === undefined ? [...seeds] : catalog.keyModelNames(source, seeds);
}
/** The live-catalog options of the handler, as `offeredModelsFor` takes them. */
function liveOptions(options: OfferedModelsHandlerOptions): { catalog?: OfferedCatalog; max?: number } {
  return { ...(options.catalog === undefined ? {} : { catalog: options.catalog }), ...(options.maxNames === undefined ? {} : { max: options.maxNames }) };
}
/** The groups, only for a reader that asked for them (OFFERED_GROUPS_HEADER): every older broker is answered without. */
const groupsFor = (headers: Readonly<Record<string, string | string[] | undefined>>, groups: readonly OfferedSourceGroup[]): readonly OfferedSourceGroup[] | undefined => (headers[OFFERED_GROUPS_HEADER] === OFFERED_GROUPS_HEADER_VALUE ? groups : undefined);
/** Adds a source's own names to the groups (no saved choice is the company's own Anthropic key, as offeredModelsFor reads it); a source named twice stays one group. */
function addToGroups(groups: OfferedSourceGroup[], source: AgentAiSource | undefined, names: readonly string[]): void {
  if (names.length === 0) return;
  const named: AgentSourceName = source ?? "anthropic_key";
  const same = groups.find((group) => group.source === named);
  if (same === undefined) groups.push({ source: named, labelKey: OFFERED_SOURCE_LABEL_KEYS[named], models: [...names] }); else same.models.push(...names);
}
/** The answer to one request: status and JSON body. Exported for tests; the server writes it. */
export async function answerOfferedModels(options: OfferedModelsHandlerOptions, request: { method: string; url: string; headers: Readonly<Record<string, string | string[] | undefined>> }): Promise<{ status: number; body: unknown }> {
  const target = OFFERED_MODELS_PATH.exec(request.url);
  if (target === null) return ANSWERS.notFound;
  if (request.method !== "GET") return ANSWERS.notAllowed;
  const auth = request.headers.authorization;
  if (typeof auth !== "string" || !auth.startsWith("Bearer ") || request.headers["x-api-key"] !== undefined) return ANSWERS.refused;
  const claims = await options.verify(auth.slice(7));
  // The token's company is THE company; a path naming another company is an unsigned call (nothing about either company is said).
  if (claims === undefined || claims.cid !== target[1]) return ANSWERS.refused;
  // The same resolution as the agent route's admission (agent-ai.ts resolveAgentSource), so the list is what its very next call accepts.
  let resolved: Awaited<ReturnType<typeof resolveAgentSource>>;
  try {
    resolved = await resolveAgentSource({ sources: options.sources, ...(options.rovara?.exempt === undefined || options.keys === undefined ? {} : { exempt: options.rovara.exempt }), keys: options.keys ?? NO_KEYS }, claims.iss, claims.cid);
  } catch { return ANSWERS.unavailable; }
  // DEC 254zzz84(4): with a saved fallback, every usable source of the company's order in turn (the agent route admits the first that serves the call's model),
  // its models in order, each once. Without one, the first choice alone, exactly as before. A read that fails anywhere is the fixed 503 (never a partial list).
  // SOURCE-PIN: with the company's allowed sources on the token, the list is of those sources only (a source its "Use AI from" choice left out is never listed, whatever its saved order or the default says).
  if (pinsNone(claims.srcs)) return ANSWERS.noSourceAllowed;
  const order = sourceOrderOf(resolved, claims.srcs, undefined);
  const served: Array<{ source: AgentAiSource | undefined; models: string[]; byoModels: ReadonlyMap<string, string> | undefined }> = [];
  let first: OfferedModelsOutcome | undefined;
  try {
    for (const source of order) {
      // With a fallback, an own-key source counts only while its key is connected now (the agent route passes it over otherwise): never offer what the next call refuses.
      if (order.length > 1 && !(await ownKeyConnected(options, source, claims.iss, claims.cid))) { first ??= OFFERED_KEY_NOT_CONNECTED; continue; }
      const outcome = await offeredForSource(options, source, claims.iss, claims.cid);
      first ??= outcome;
      if (outcome.ok) served.push({ source, models: outcome.models, byoModels: outcome.byoModels });
    }
  } catch { return ANSWERS.unavailable; }
  if (order.length === 1 || served.length === 0) {
    const outcome = first!;
    if (!outcome.ok) return { status: outcome.status, body: { error: { type: outcome.code, message: outcome.message } } };
  }
  const models: string[] = [];
  const seen = new Set<string>();
  const access: ReviewerAccess[] = [];
  // The groups: each usable source's names it is the FIRST to offer, in the saved order. A model a later source also offers is left out of that later group (not repeated), so a name is under the one source that would run and pay for it.
  const groups: OfferedSourceGroup[] = [];
  for (const { source, models: names } of served) {
    const added = names.filter((name) => { if (seen.has(name) || seen.size >= OFFERED_LIST_MAX) return false; seen.add(name); return true; });
    models.push(...added);
    addToGroups(groups, source, added);
    if (options.reviewer !== undefined && added.length > 0) { const one = await reviewerAccessFor(options.reviewer, source, claims.iss, claims.cid, added); if (one !== undefined) access.push(one); }
  }
  const reviewerAccess = access.length === 0 ? undefined : { companyId: claims.cid, companyLimitUsd: access[0]!.companyLimitUsd, models: access.flatMap((one) => one.models) };
  // The source each model is served from: the first in the order that lists it (the one the agent route admits a call on), so its price is that source's.
  const servedBy = new Map<string, AgentAiSource | undefined>();
  for (const { source, models: names } of served) for (const name of names) if (!servedBy.has(name)) servedBy.set(name, source);
  const byoModels = served.find((one) => one.source === "bedrock_byo")?.byoModels;
  // A price rides on every answer where the switch is on (DEC 254zzz96), and always on the answer to a reader that asked for the facts (the price shown beside each offered model).
  const entries = !pricesWanted(options, request.headers) ? models.map((model) => ({ model })) : await Promise.all(models.map(async (model) => {
    let price: OfferedModelPrice | undefined;
    try { price = await options.priceOf!(model, servedBy.get(model), byoModels); } catch { price = undefined; }
    return price === undefined || !offeredPrice(price) ? { model } : { model, price: { inputUsdPerMillion: price.inputUsdPerMillion, outputUsdPerMillion: price.outputUsdPerMillion } };
  }));
  const identities = await Promise.all(entries.map(async (entry) => servedBy.get(entry.model) === "openrouter_key" ? await openRouterEntry(options, claims.iss, claims.cid, entry) : entry)).catch(() => undefined);
  if (identities === undefined) return ANSWERS.unavailable;
  const named1 = options.displayNameOf === undefined ? identities : identities.map((entry) => named(options.displayNameOf!, entry, servedBy.get(entry.model)));
  const dated = named1.map((entry) => retiringOf(options, entry, servedBy.get(entry.model)));
  const answered = factsForReader(options, request.headers, dated, servedBy);
  return { status: 200, body: fitToLimit(options, answered.models, reviewerAccess, answered.readerLimit, answered.asked ? retiredOf(options, [...servedBy.values()]) : [], groupsFor(request.headers, groups)) };
}

/** Whether this answer carries the models' prices: a price source is set, and either prices go to every reader or this reader asked for the facts. */
function pricesWanted(options: OfferedModelsHandlerOptions, headers: Readonly<Record<string, string | string[] | undefined>>): boolean {
  return options.priceOf !== undefined && (options.pricesOnlyToFactsReaders !== true || headers[OFFERED_FACTS_HEADER] === OFFERED_FACTS_HEADER_VALUE);
}

/**
 * What a reader is answered. One that asked (OFFERED_FACTS_HEADER) gets every row as made, with the facts and the larger limit. Any other reader is a broker older than this change (prod Code included), whose entry and
 * list are `.strict()`: it gets each row in the shape the oldest one parses (`model`, `price`, `identity`; no `displayName`, OpenRouter marks, `retiring`, facts) and the limit it always took, so no member it does not know reaches it.
 */
function factsForReader(options: OfferedModelsHandlerOptions, headers: Readonly<Record<string, string | string[] | undefined>>, rows: readonly OfferedEntry[], servedBy: ReadonlyMap<string, AgentAiSource | undefined>): { models: readonly OfferedEntry[]; readerLimit: number; asked: boolean } {
  if (headers[OFFERED_FACTS_HEADER] !== OFFERED_FACTS_HEADER_VALUE) return { models: rows.map(olderEntry), readerLimit: OFFERED_BODY_MAX_BYTES_WITHOUT_FACTS, asked: false };
  const factsOf = options.factsOf;
  return { models: factsOf === undefined ? rows : rows.map((entry) => withOfferedFacts(factsOf, entry, servedBy.get(entry.model))), readerLimit: OFFERED_BODY_MAX_BYTES, asked: true };
}
/** A row as every older broker parses it: its name, its price and its connected identity only. */
const olderEntry = (entry: OfferedEntry): OfferedEntry => ({ model: entry.model, ...(entry["price"] === undefined ? {} : { price: entry["price"] }), ...(entry["identity"] === undefined ? {} : { identity: entry["identity"] }) });

/** What the offered list says about one model beyond its name and price (Code's OfferedAgentModel optional fields: maker, strengthOrder, ratings, lifecycle, status). */
export interface OfferedFacts {
  maker?: string;
  /** 1 is the strongest checker; models the facts cannot tell apart share a position. */
  strengthOrder?: number;
  ratings?: Readonly<Record<string, RatedJob>>;
  lifecycle?: { state: "active" } | { state: "retiring"; legacyAt?: string; endOfLifeAt?: string };
  status?: { state: "ok" } | { state: "waiting_for_check" } | { state: "failed_check"; reason: string };
}
/** One row with its facts (never a failure: facts that cannot be made leave the row as it was). */
function withOfferedFacts(factsOf: NonNullable<OfferedModelsHandlerOptions["factsOf"]>, entry: OfferedEntry, source: AgentAiSource | undefined): OfferedEntry {
  try { const facts = factsOf(entry.model, source); return facts === undefined ? entry : { ...entry, ...facts }; } catch { return entry; }
}

/** The catalog source an agent source's models are listed under (undefined: a source with no live catalog: own Bedrock, own endpoint). */
export function catalogSourceOf(source: AgentAiSource | undefined): CatalogSource | undefined {
  return source === "rovara" ? "rovara" : source === "openai_key" ? "openai" : source === undefined || source === "anthropic_key" ? "anthropic" : source === "openrouter_key" ? "openrouter" : undefined;
}
/** A shut-down model as the wire says it: the day its maker ended it and the replacement the maker or an operator named. */
export interface RetiredRow { model: string; on: string; replacement?: string }
/** How far back a shut-down model stays on the wire: long enough for a company set to it to be told what happened and what to switch to. */
export const RETIRED_ON_WIRE_DAYS = 90;
export const RETIRED_ON_WIRE_MAX = 32;
/** One row with its retirement day (and replacement) when the live catalog holds a dated one. Nothing is added where there is none, so an answer with no retirement is exactly as before. */
function retiringOf(options: OfferedModelsHandlerOptions, entry: OfferedEntry, source: AgentAiSource | undefined): OfferedEntry {
  const from = catalogSourceOf(source);
  // Only where the live catalog is on (a reader older than this change refuses a member it does not know, as with `displayName`).
  if (from === undefined || options.catalog?.retirement === undefined) return entry;
  // An OpenRouter model's own list gives its last day even when the model is not one Rovara tries (it is not in the catalog then), so the list is read too.
  const listed = from === "openrouter" ? options.openRouter?.entry(entry.model)?.expirationDate ?? undefined : undefined;
  const found = options.catalog.retirement(from, entry.model) ?? (listed === undefined ? undefined : { on: listed });
  return found === undefined ? entry : { ...entry, retiring: { on: found.on, ...(found.replacement === undefined ? {} : { replacement: found.replacement }) } };
}
/** The models of the sources this answer lists that their maker shut down lately, newest first. */
function retiredOf(options: OfferedModelsHandlerOptions, served: ReadonlyArray<AgentAiSource | undefined>): RetiredRow[] {
  const catalog = options.catalog;
  if (catalog?.retiredRecently === undefined) return [];
  const nowMs = (options.now ?? Date.now)();
  const rows = new Map<string, RetiredRow>();
  for (const from of new Set(served.map(catalogSourceOf))) {
    if (from === undefined) continue;
    for (const row of catalog.retiredRecently(from, nowMs, RETIRED_ON_WIRE_DAYS, RETIRED_ON_WIRE_MAX)) if (!rows.has(row.model)) rows.set(row.model, row);
  }
  return [...rows.values()].sort((a, b) => (a.on < b.on ? 1 : a.on > b.on ? -1 : 0)).slice(0, RETIRED_ON_WIRE_MAX);
}

/** One row with its display name, where the source can give one (never a failure: a name that cannot be made leaves the row as it was). */
function named(displayNameOf: NonNullable<OfferedModelsHandlerOptions["displayNameOf"]>, entry: OfferedEntry, source: AgentAiSource | undefined): OfferedEntry {
  try { const displayName = displayNameOf(entry.model, source); return displayName === undefined ? entry : { ...entry, displayName }; } catch { return entry; }
}
/**
 * The display name of an offered model by the source that serves it: the catalog's stored name for Rovara's AI and the own-key sources (`seeds` that no list has named are prettified), OpenRouter's own
 * `name` for an OpenRouter model, else the prettified id. `catalog` is the live view; a gateway that has read no catalog names nothing (undefined), so its answer stays as an older reader takes it.
 * The name is only the name: a model still waiting for its check says so in its `status` (offeredFacts), not here.
 */
export function offeredDisplayName(catalog: Pick<CatalogLive, "loaded" | "displayName">, openRouter: Pick<OpenRouterRows, "entry"> | undefined, model: string, source: AgentAiSource | undefined): string | undefined {
  if (!catalog.loaded()) return undefined;
  if (source === "openrouter_key") return gatewayDisplayName(model, openRouter?.entry(model)?.name);
  const from = catalogSourceOf(source);
  return gatewayDisplayName(model, from === undefined ? undefined : catalog.displayName(from, model));
}
const isoDay = (ms: number): string => new Date(ms).toISOString();

/** A catalog record's lifecycle as the wire says it: active, or retiring with the provider's dates. */
const lifecycleOf = (record: CatalogModel): NonNullable<OfferedFacts["lifecycle"]> => record.retiring === true
  ? { state: "retiring", ...(record.legacyAt === undefined ? {} : { legacyAt: isoDay(record.legacyAt) }), ...(record.endOfLifeAt === undefined ? {} : { endOfLifeAt: isoDay(record.endOfLifeAt) }) }
  : { state: "active" };

/**
 * The facts of an offered model: its maker and lifecycle dates (the catalog's record, as the provider's list gave them), its check's real result, and its ratings with the strength position (model-rating-view.ts).
 * A gateway that has read no catalog sends none (undefined), so its answer stays as an older reader takes it. A model that no record, no rating and no list knows is left as it was.
 */
export function offeredFacts(catalog: Pick<CatalogLive, "loaded" | "modelRecord" | "status" | "ratingsOf">, model: string, source: AgentAiSource | undefined): OfferedFacts | undefined {
  if (!catalog.loaded()) return undefined;
  const from = catalogSourceOf(source);
  const record = from === undefined ? undefined : catalog.modelRecord(from, model);
  const status = from === undefined ? undefined : catalog.status(from, model);
  const rated = catalog.ratingsOf(model);
  const facts: OfferedFacts = {
    ...(record?.maker === undefined ? {} : { maker: record.maker }),
    ...(rated === undefined ? {} : { strengthOrder: rated.position }),
    ...(rated === undefined || Object.keys(rated.jobs).length === 0 ? {} : { ratings: rated.jobs }),
    ...(record === undefined ? {} : { lifecycle: lifecycleOf(record) }),
    ...(status === undefined ? {} : { status }),
  };
  return Object.keys(facts).length === 0 ? undefined : facts;
}

/** A model's list price in US dollars per million tokens (Code's OfferedModelPriceSchema: each 0 to OFFERED_PRICE_USD_MAX). */
export interface OfferedModelPrice { inputUsdPerMillion: number; outputUsdPerMillion: number }
/** Code's OFFERED_PRICE_USD_MAX (packages/contracts/src/agent-model-choice.ts). */
export const OFFERED_PRICE_USD_MAX = 10_000;
const usd = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= OFFERED_PRICE_USD_MAX;
const offeredPrice = (value: OfferedModelPrice): boolean => usd(value.inputUsdPerMillion) && usd(value.outputUsdPerMillion);
/**
 * The list price shown for an offered name, as the agent route meters the source that serves it (server.ts): the company's own Anthropic key (or company-key
 * mode) on Anthropic's row; Rovara's AI on the Bedrock row of the id it calls; the company's own OpenAI key on OpenAI's row; the company's own Bedrock at the dearer of its
 * Bedrock row and the Anthropic row of every name that stands for the id (byoOfferedPrice). No price for OpenRouter or its own endpoint (their own catalog rows): never a price
 * that could understate. Only an exact snapshot row: undefined when the snapshot has none, or the row waits for an operator's review (never shown as a plain list price).
 */
export async function offeredModelPrice(prices: Pick<PriceSource, "priceFor">, model: string, source: AgentAiSource | undefined, rovaraModels?: ReadonlyMap<string, string>, byoModels?: ReadonlyMap<string, string>): Promise<OfferedModelPrice | undefined> {
  let row: [string, string] | undefined;
  if (source === undefined || source === "anthropic_key") row = ["anthropic", model];
  else if (source === "openai_key") row = ["openai", model];
  else if (source === "rovara") { const id = rovaraModels?.get(model); row = id === undefined ? undefined : ["bedrock", id]; }
  else if (source === "bedrock_byo") return byoOfferedPrice(prices, model, byoModels);
  if (row === undefined) return undefined;
  const price = await prices.priceFor(row[0], row[1]);
  if (price === undefined || !validPrice(price) || price.operatorReview === true) return undefined;
  return { inputUsdPerMillion: price.inputMicrosPerMTok / 1_000_000, outputUsdPerMillion: price.outputMicrosPerMTok / 1_000_000 };
}

/** A row both the display and the meter may stand on: a snapshot row that is exact (not an estimate) and not waiting for an operator's review. */
const exactRow = (price: ResolvedPrice): boolean => !price.estimated && price.operatorReview !== true;

/**
 * The price shown for a model on the company's own Bedrock: exactly the one metering uses (server.ts alsoPricedAs and dearerPrice, rate-quote.ts), the dearer rate of the Bedrock row of the id the
 * company mapped the name to and the Anthropic row of every name mapped to that id. Metering drops an estimated row and charges the other; a display must never understate, so here BOTH rows must
 * be exact (not an estimate, not under operator review, present): otherwise no price. Display only: metering and refusal are not changed by this.
 */
async function byoOfferedPrice(prices: Pick<PriceSource, "priceFor">, model: string, byoModels: ReadonlyMap<string, string> | undefined): Promise<OfferedModelPrice | undefined> {
  const id = byoModels?.get(model);
  if (id === undefined || !BEDROCK_CLAUDE_ID.test(id)) return undefined;
  const names = [...byoModels!].filter(([, mapped]) => mapped === id).map(([name]) => name);
  let price = await resolvePrice(prices, "bedrock", id);
  if (!exactRow(price)) return undefined;
  for (const name of names) {
    const anthropic = await resolvePrice(prices, "anthropic", name);
    if (!exactRow(anthropic)) return undefined;
    price = dearerPrice(price, anthropic);
  }
  if (!exactRow(price) || !Number.isSafeInteger(price.inputMicrosPerMTok) || !Number.isSafeInteger(price.outputMicrosPerMTok)) return undefined;
  return { inputUsdPerMillion: price.inputMicrosPerMTok / 1_000_000, outputUsdPerMillion: price.outputMicrosPerMTok / 1_000_000 };
}

const OFFERED_KEY_NOT_CONNECTED = refusal(403, "no_ai_key", "Connect an AI key: this company has no AI provider key connected, so its agents cannot call AI.");
const KEY_PROVIDER: Readonly<Partial<Record<AgentAiSource, "anthropic" | "openai" | "openrouter">>> = { anthropic_key: "anthropic", openai_key: "openai", openrouter_key: "openrouter" };
/** Whether a source's own key is connected now (true for a source without one). No key source on this gateway: not connected (never guessed). Throws on a failed read. */
async function ownKeyConnected(options: OfferedModelsHandlerOptions, source: AgentAiSource | undefined, iss: string, cid: string): Promise<boolean> {
  const provider = source === undefined ? undefined : KEY_PROVIDER[source];
  if (provider === undefined) return true;
  const keys = options.keys ?? options.reviewer?.keys;
  return keys !== undefined && (await keys.connected(iss, cid, provider)) === true;
}

/**
 * The OpenRouter models offered now: every model of the live list the gateway admits (a listed price; free and unknown-price ones only when OPENROUTER_UNPRICED_ADMITTED), never more than
 * OFFERED_LIST_MAX. Over it the best-known families come first, then the cheapest hold (openRouterCapOrder); at or under it the list's own order, unchanged.
 */
export function offeredOpenRouterModels(rows: OpenRouterRows | undefined): string[] {
  const policies = (rows?.entries() ?? []).map((row) => openRouterAdmittedPolicy(rows, row.id)).filter((policy): policy is OpenRouterPolicy => policy !== undefined);
  return openRouterCapOrder(policies, OFFERED_LIST_MAX).kept.map((policy) => policy.model);
}

/** What one source offers the company now (the agent route's order of checks: the switch first, then whether this gateway serves the source at all). Throws on a failed read. */
async function offeredForSource(options: OfferedModelsHandlerOptions, source: AgentAiSource | undefined, iss: string, cid: string): Promise<OfferedModelsOutcome> {
  if (source !== undefined && !agentSourceSwitchedOn(source, options.switchedOn ?? new Set())) return OFFERED_SWITCHED_OFF;
  if ((source === "openai_key" && options.chat?.openai !== true) || (source === "openrouter_key" && options.chat?.openrouter !== true)) return OFFERED_CHAT_OFF;
  if (source === "openrouter_key") {
    const models = offeredOpenRouterModels(options.openRouter);
    return models.length === 0 ? OFFERED_EMPTY : { ok: true, models };
  }
  if (source === "custom_endpoint") return offeredEndpointModels(options.endpointModels, iss, cid);
  return source === "bedrock_byo" ? offeredByoModels(options.byo, iss, cid) : offeredModelsFor(source, options.rovara, options.disabled, liveOptions(options));
}

/** The HTTP handler the serving process mounts for OFFERED_MODELS_PATH (process.ts), only in company-key mode. */
export function createOfferedModelsHandler(options: OfferedModelsHandlerOptions): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const limit = serviceCallLimiter(options.now ?? Date.now, OFFERED_MODELS_OPEN, OFFERED_MODELS_PER_MINUTE);
  return async (req, res) => {
    const release = limit.take();
    try {
      // A GET carries no body worth reading; it is dropped unread.
      req.resume();
      const url = req.url ?? "";
      const answer = release === undefined ? ANSWERS.busy : await answerOfferedModels(options, { method: req.method ?? "", url, headers: req.headers });
      if (res.headersSent || res.destroyed) return;
      res.writeHead(answer.status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(answer.body));
    } finally { release?.(); }
  };
}

// GATEWAY-PRICING-1 (slices 2-4): the ONE price ladder of a project's own OpenAI-compatible gateway call, and the read of the gateway's own price list that feeds it.
//
// What a model costs is worked out by Rovara, never typed first:
//   1. the admin's typed price, if one was typed (kept as typed, even near zero: an admin typed it);
//   2. else the larger, per component, of the GATEWAY's price list (LiteLLM /v1/model/info) and Rovara's catalog row for the same model (exact folded identity, any provider, the dearest
//      match; the catalog model the admin pointed at, if they did). A gateway price BELOW the catalog price is shown, not used, unless the admin confirmed a discount;
//   3. else whichever of the two is known;
//   4. else the model is UNKNOWN: it runs at the cautious rate (a safe high flat rate, marked estimated, one call at a time per project through the meter's overrun marker), never refused, never $0.
// A $0 or near-zero price (below $0.01 per million tokens in input OR output) from the gateway is never taken silently: unknown, until `confirm.free` says it is free here.
// What the call counts as is a separate question (reported-cost.ts: the larger of the gateway's reported cost and tokens x this rate). Everything the gateway tells us here is an untrusted number from the
// customer's own server: strictly parsed, bounded, and nothing of it (a name, an address) is kept beyond the model's name, its underlying model's name, two rates and one limit.
import type { EndpointModelConfirm, EndpointTypedPrice } from "@preplabsai/rovara-gateway-client/endpoint-connection";
import { OPENAI_AGENT_MODEL } from "@preplabsai/rovara-gateway-client/endpoint-connection";
import { record } from "./model-gateway-token.js";
import { FLAT_CEILING_MICROS_PER_MTOK } from "./price-constants.js";
import { rateMicros } from "./price-classify.js";
import { resolvePrice, typedResolvedPrice, UnknownPriceSource, validRate, type PriceSource, type ResolvedPrice } from "./price.js";
import { maxEffectivePrice } from "./price-tiers.js";

/** Below this (micros per million tokens, input OR output) a price is "free or near-free" and is never taken without the admin's explicit confirm. $0.01 per million. */
export const NEAR_FREE_MICROS_PER_MTOK = 10_000;
/** The catalog providers a gateway model may be matched on: Rovara's price rows (price-classify.ts priceProvider). */
export const CATALOG_MATCH_PROVIDERS = ["anthropic", "openai", "gemini", "bedrock", "vertex", "openrouter"] as const;

// ---- The gateway's own price list ----------------------------------------------------------------------------------------------------------------
/** One model the gateway serves: its prices (micros per million tokens; 0 means the gateway said free), the model it stands for, its output limit. Every field optional: a list with names only is still a list. */
export interface GatewayModelRow { input?: number; output?: number; underlying?: string; maxOutputTokens?: number }
export type GatewayModels = ReadonlyMap<string, GatewayModelRow>;
export const GATEWAY_MODELS_MAX = 2_000;
/** The key a served name is looked up by: trimmed, lower case (the exact folded identity; never a prefix or a closest match). */
export const servedKey = (name: string): string => name.trim().toLowerCase();

const perMTok = (value: unknown): number | undefined => {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  if (value === 0) return 0;
  const micros = rateMicros(value);
  return validRate(micros) ? micros : undefined;
};
const larger = (a: number | undefined, b: number | undefined): number | undefined => a === undefined ? b : b === undefined ? a : Math.max(a, b);
const UNDERLYING = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,255}$/u;
/**
 * The rows of a gateway's answer, tolerantly: LiteLLM `/v1/model/info` is `{ data: [ { model_name, litellm_params: { model }, model_info: { input_cost_per_token, output_cost_per_token, max_output_tokens, mode } } ] }`; OpenAI's
 * `/v1/models` is `{ data: [ { id } ] }` (names only). [NV: the LiteLLM field names are from its docs; none was seen live. A field that is not there or not a number is simply not a price.]
 * A name served by several deployments keeps the larger price. A row whose mode is not chat or completion is skipped. undefined: not a list at all.
 */
export function parseGatewayModels(value: unknown): GatewayModels | undefined {
  const top = record(value);
  const data = Array.isArray(value) ? value : top === undefined ? undefined : top.data;
  if (!Array.isArray(data)) return undefined;
  const rows = new Map<string, GatewayModelRow>();
  for (const each of data.slice(0, GATEWAY_MODELS_MAX)) {
    const entry = rowOfEntry(each);
    if (entry === undefined) continue;
    const old = rows.get(entry[0]);
    rows.set(entry[0], old === undefined ? entry[1] : mergedRows(old, entry[1]));
  }
  return rows;
}
/** A row with only the fields that are there. */
const present = (fields: { input: number | undefined; output: number | undefined; underlying: string | undefined; maxOutputTokens: number | undefined }): GatewayModelRow => Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
const wholeLimit = (value: unknown): number | undefined => typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : undefined;
/** One entry of the answer as (key, row), or undefined when it is not a chat model with a name this gateway may serve. */
function rowOfEntry(each: unknown): [string, GatewayModelRow] | undefined {
  const row = record(each);
  if (row === undefined) return undefined;
  const params = record(row.litellm_params); const info = record(row.model_info);
  const name = typeof row.model_name === "string" ? row.model_name : typeof row.id === "string" ? row.id : undefined;
  if (name === undefined || !OPENAI_AGENT_MODEL.test(name)) return undefined;
  const mode = info?.mode;
  if (typeof mode === "string" && !["chat", "completion", "responses"].includes(mode)) return undefined;
  const underlying = typeof params?.model === "string" && UNDERLYING.test(params.model) ? params.model : undefined;
  // Both places a LiteLLM price can sit (the registry's, and the admin's override on the deployment): the larger is kept.
  return [servedKey(name), present({ input: larger(perMTok(info?.input_cost_per_token), perMTok(params?.input_cost_per_token)), output: larger(perMTok(info?.output_cost_per_token), perMTok(params?.output_cost_per_token)), underlying, maxOutputTokens: wholeLimit(info?.max_output_tokens) })];
}

/** The same name served twice: the larger of each price and of the limit; the first underlying model name. */
function mergedRows(a: GatewayModelRow, b: GatewayModelRow): GatewayModelRow {
  return present({ input: larger(a.input, b.input), output: larger(a.output, b.output), underlying: a.underlying ?? b.underlying, maxOutputTokens: larger(a.maxOutputTokens, b.maxOutputTokens) });
}
/** The fixed paths a gateway's model list is read from, in order, relative to the saved address (the base path of `/chat/completions`): LiteLLM's two, then OpenAI's names-only list. Never taken from an answer. */
export function modelListPaths(chatPath: string): string[] {
  const base = chatPath.endsWith("/chat/completions") ? chatPath.slice(0, -"/chat/completions".length) : "";
  return [...new Set([`${base}/model/info`, "/v1/model/info", "/model/info", `${base}/models`, "/v1/models"])];
}
/** Reads the model list: the first fixed path whose answer parses to a list with a price in it, else the first that parses to any list (names only), else undefined. At most one read per path. */
export async function readGatewayModels(chatPath: string, getJson: (path: string) => Promise<unknown>): Promise<GatewayModels | undefined> {
  let namesOnly: GatewayModels | undefined;
  for (const path of modelListPaths(chatPath)) {
    let rows: GatewayModels | undefined;
    try { rows = parseGatewayModels(await getJson(path)); } catch { rows = undefined; }
    if (rows === undefined) continue;
    if ([...rows.values()].some((r) => r.input !== undefined || r.output !== undefined)) return rows;
    namesOnly ??= rows;
  }
  return namesOnly;
}

/** How long a read list is used, how long a failed read is remembered, how long a last good list stands in for a failed refresh, and how many projects are kept. */
export const GATEWAY_MODELS_TTL_MS = 24 * 60 * 60_000;
export const GATEWAY_MODELS_FAILED_MS = 10 * 60_000;
export const GATEWAY_MODELS_STALE_MS = 7 * 24 * 60 * 60_000;
export const GATEWAY_MODELS_CACHE_MAX = 500;
/**
 * The gateway's model list per project connection, read in the background when first needed and then daily (`peek`), or at once when asked (`get(..., true)`). One read in flight per key; a failed read is remembered for ten minutes so a gateway
 * that blocks the list is not asked on every call; a refresh that fails keeps the last good list for up to a week. Never throws: no list is `undefined`.
 */
export class GatewayModelCache {
  readonly #entries = new Map<string, { at: number; rows: GatewayModels | undefined; goodAt?: number; good?: GatewayModels }>();
  readonly #inflight = new Map<string, Promise<GatewayModels | undefined>>();
  constructor(private readonly now: () => number = Date.now) {}
  get(key: string, load: () => Promise<GatewayModels | undefined>, force = false): Promise<GatewayModels | undefined> {
    const at = this.now(); const entry = this.#entries.get(key);
    if (!force && entry !== undefined && at - entry.at < (entry.rows === undefined ? GATEWAY_MODELS_FAILED_MS : GATEWAY_MODELS_TTL_MS)) return Promise.resolve(entry.rows ?? staleOf(entry, at));
    const running = this.#inflight.get(key); if (running !== undefined) return running;
    const read = (async () => {
      let rows: GatewayModels | undefined;
      try { rows = await load(); } catch { rows = undefined; }
      const prior = this.#entries.get(key); const when = this.now();
      this.#entries.delete(key);
      this.#entries.set(key, { at: when, rows, ...(rows !== undefined ? { goodAt: when, good: rows } : prior?.good !== undefined ? { goodAt: prior.goodAt!, good: prior.good } : {}) });
      while (this.#entries.size > GATEWAY_MODELS_CACHE_MAX) this.#entries.delete(this.#entries.keys().next().value!);
      return rows ?? staleOf(this.#entries.get(key)!, when);
    })().finally(() => { this.#inflight.delete(key); });
    this.#inflight.set(key, read);
    return read;
  }
  /**
   * Stale-while-revalidate, never waiting: the stored list now (the last good one, up to a week old), and a read started in the background when there is none, when it is older than a day, or when the last read
   * failed more than ten minutes ago. A call never waits for a read; the first call with nothing stored sees no list (the cautious rate). `load` must bound itself in time and must not use the call's signal.
   */
  peek(key: string, load: () => Promise<GatewayModels | undefined>): GatewayModels | undefined {
    const at = this.now(); const entry = this.#entries.get(key);
    const fresh = entry !== undefined && at - entry.at < (entry.rows === undefined ? GATEWAY_MODELS_FAILED_MS : GATEWAY_MODELS_TTL_MS);
    if (!fresh && !this.#inflight.has(key)) void this.get(key, load, true).catch(() => undefined);
    return entry === undefined ? undefined : entry.rows ?? staleOf(entry, at);
  }
}
const staleOf = (entry: { good?: GatewayModels; goodAt?: number }, at: number): GatewayModels | undefined => entry.good !== undefined && entry.goodAt !== undefined && at - entry.goodAt < GATEWAY_MODELS_STALE_MS ? entry.good : undefined;

// ---- The ladder ---------------------------------------------------------------------------------------------------------------------------------
/** What the price of one gateway call is worked out from (carried on the checked call, RouteCall.priced). */
export interface EndpointPricing { name: string; typed?: EndpointTypedPrice; catalog?: { provider: string; modelId: string }; confirm?: EndpointModelConfirm; gateway?: GatewayModelRow }
export type EndpointPriceSource = "typed" | "gateway" | "catalog" | "gateway_and_catalog" | "confirmed_free" | "unknown";
const nearFree = (input: number | undefined, output: number | undefined): boolean => (input ?? 0) < NEAR_FREE_MICROS_PER_MTOK || (output ?? 0) < NEAR_FREE_MICROS_PER_MTOK;
/** Two known prices: the larger per component. A floor-known row (estimated, but with a known token price) is a price too: it is compared, never replaced by the other. Estimated if either is. */
function dearestKnown(a: ResolvedPrice, b: ResolvedPrice): ResolvedPrice {
  const version = a.priceVersion ?? b.priceVersion;
  return { ...maxEffectivePrice(a, b), estimated: a.estimated || b.estimated, knownTokenPrice: true, ...(version === undefined ? {} : { priceVersion: version }) };
}
const known = (p: ResolvedPrice): boolean => p.operatorReview !== true && (p.estimated === false || p.knownTokenPrice === true);
/** The name the gateway says a model stands for, without its `provider/` prefix (`bedrock/anthropic.claude-...` -> `anthropic.claude-...`). */
const underlyingName = (value: string | undefined): string | undefined => value === undefined ? undefined : value.slice(value.indexOf("/") + 1);

async function catalogPrice(prices: PriceSource, ceiling: number | undefined, input: EndpointPricing, signal: AbortSignal | undefined): Promise<ResolvedPrice | undefined> {
  const candidates: Array<[string, string]> = input.catalog !== undefined
    ? [[input.catalog.provider, input.catalog.modelId]]
    : CATALOG_MATCH_PROVIDERS.flatMap((provider) => [...new Set([underlyingName(input.gateway?.underlying), input.name].filter((n): n is string => n !== undefined && n !== ""))].map((name): [string, string] => [provider, name]));
  let best: ResolvedPrice | undefined;
  for (const [provider, model] of candidates) {
    let price: ResolvedPrice;
    try { price = await resolvePrice(prices, provider, model, ceiling, signal, "chat"); } catch { continue; }
    if (!known(price)) continue;
    best = best === undefined ? price : dearestKnown(best, price);
  }
  return best;
}
/** The cautious rate of a model nothing knows: one safe high flat rate both ways ($100 per million by default), marked estimated, never a known price. */
export const unknownPrice = (ceiling: number | undefined): ResolvedPrice => { const rate = validRate(ceiling) ? ceiling : FLAT_CEILING_MICROS_PER_MTOK; return { inputMicrosPerMTok: rate, outputMicrosPerMTok: rate, estimated: true }; };
/** An admin-confirmed free model: the smallest rate a price can be (a price must be above zero), a known price; the gateway's reported cost still counts when larger. */
const confirmedFree = (): ResolvedPrice => typedResolvedPrice({ inputMicrosPerMTok: 1, outputMicrosPerMTok: 1 });

/** The price of one call and where it came from. See the file head for the ladder. Never throws (a failure is the cautious rate). */
export async function resolveEndpointPrice(prices: PriceSource | undefined, ceiling: number | undefined, input: EndpointPricing, signal?: AbortSignal): Promise<{ price: ResolvedPrice; source: EndpointPriceSource }> {
  const source = prices ?? UnknownPriceSource;
  const free = input.confirm?.free !== undefined;
  // A typed price was typed by an admin: it is kept as is, even a near-zero one (the old 1-micro workaround), until the confirm screen exists (round 3). Only a price the GATEWAY lists is never taken at near zero.
  if (input.typed !== undefined) return { price: typedResolvedPrice(input.typed), source: "typed" };
  // The admin said, with their name and the time, that this model costs nothing here (self-hosted): the one way a model counts as free. The gateway's reported cost still counts when it is larger.
  if (free) return { price: confirmedFree(), source: "confirmed_free" };
  const g = input.gateway;
  const gatewayOffer = g?.input !== undefined && g.output !== undefined && g.input > 0 && g.output > 0 && !nearFree(g.input, g.output) ? typedResolvedPrice({ inputMicrosPerMTok: g.input, outputMicrosPerMTok: g.output }) : undefined;
  const catalog = await catalogPrice(source, ceiling, input, signal);
  if (catalog !== undefined && gatewayOffer !== undefined) return { price: input.confirm?.discount !== undefined ? gatewayOffer : dearestKnown(catalog, gatewayOffer), source: "gateway_and_catalog" };
  if (catalog !== undefined) return { price: catalog, source: "catalog" };
  if (gatewayOffer !== undefined) return { price: gatewayOffer, source: "gateway" };
  return { price: unknownPrice(ceiling), source: "unknown" };
}

// Signed company price read. No reservation or provider invocation; sealed endpoint metadata is projected privately.
import type { CatalogLive } from "./model-catalog-view.js";
import { openRouterAdmittedPolicy, type OpenRouterRows } from "./openrouter-policy.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createHash } from "node:crypto";
import { resolveAgentSource, agentSourceSwitchedOn, type AgentSourcePorts, type ByoBedrock } from "./agent-ai.js";
import type { BedrockConnection } from "./bedrock-byo.js";
import { byoUsable, cheapestClaude } from "./byo-substitute.js";
import type { SnapshotPriceSource } from "./price-index.js";
import { resolvePrice, dearerPrice } from "./price.js";
import { completePrice, type RateKey } from "./price-tiers.js";
import { STALE_ALARM_MS } from "./price-constants.js";
import { SERVICE_TOKEN_TYPE, SERVICE_TOKEN_SECONDS, SERVICE_TOKEN_CLAIMS, ANTHROPIC_KEY_AGENT_MODELS, openAiKeySeeds } from "./offered-models.js";
import { COMPANY, record, whole, type AgentSourceName } from "./model-gateway-token.js";
import { choosingAmong, serviceClaimCount, sourceOrderOf } from "./source-pin.js";
import type { SignedTokenKind } from "./token.js";
import type { LearningKeySource } from "./learning-route.js";
import { serviceCallLimiter } from "./service-call.js";

export const RATE_QUOTE_AUDIENCE = "rovara-model-gateway-rate-quote";
export const RATE_QUOTE_PATH = /^\/v1\/service\/companies\/(org_[0-9a-z]{20})\/rate-quote(?:\?.*)?$/u;
/** `srcs`: SOURCE-PIN, the sources the company's "Use AI from" choice allows (absent: no pin). */
interface Claims { iss: string; cid: string; aud: typeof RATE_QUOTE_AUDIENCE; jti: string; iat: number; nbf: number; exp: number; srcs?: AgentSourceName[] }
export const RATE_QUOTE_TOKEN_KIND: SignedTokenKind<Claims> = {
  typ: SERVICE_TOKEN_TYPE, maxSeconds: SERVICE_TOKEN_SECONDS,
  parse(value) {
    const c = record(value);
    if (c === undefined || Object.keys(c).length !== serviceClaimCount(c, SERVICE_TOKEN_CLAIMS.length) || !SERVICE_TOKEN_CLAIMS.every((k) => Object.hasOwn(c, k)) || c.aud !== RATE_QUOTE_AUDIENCE || typeof c.iss !== "string" || !c.iss || c.iss.length > 2048 || typeof c.cid !== "string" || !COMPANY.test(c.cid) || typeof c.jti !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu.test(c.jti) || !whole(c.iat) || !whole(c.nbf) || !whole(c.exp)) return undefined;
    return c as unknown as Claims;
  },
};
const keyServed = (options: Pick<RateQuoteOptions, "catalog">, source: "openai" | "anthropic", seeds: readonly string[], model: string): boolean => options.catalog?.keyModelServed(source, seeds, model) ?? seeds.includes(model);
export interface RateQuoteOptions extends AgentSourcePorts {
  /** OpenRouter's live model list (openrouter-policy.ts). Absent: no OpenRouter model is quoted. */
  openRouter?: OpenRouterRows;
  verify(token: unknown): Promise<Claims | undefined>;
  prices: SnapshotPriceSource;
  region: string;
  disabled?: ReadonlySet<string>;
  /** RATE-QUOTE-WHY (W9 1215c, UAT-22 1215d): where the one fixed-words line per quote that is not given goes (`rate_quote_unavailable`: the company, the model, a fixed reason code, the source tried). Absent: not logged. */
  log?: (event: { event: string } & Record<string, string | number | boolean>) => void;
  /** The live model catalog (model-catalog-view.ts): the own-key sources' offered models beyond their seeds. Absent: the seeds only. */
  catalog?: Pick<CatalogLive, "keyModelServed"> & Partial<Pick<CatalogLive, "loaded">>;
  now?: () => number;
  switchedOn: ReadonlySet<string>;
  /** The company's own Bedrock connection (a chosen `bedrock_byo` is quoted from it; never a default, DEC 254zzz525). */
  byo?: Pick<ByoBedrock, "connection">;
  /** Provider transports actually installed on the agent route. */
  offeredProviders: ReadonlySet<string>;
  rovara?: { sourceId?: string; models: ReadonlyMap<string, string>; exempt: ReadonlySet<string> };
  keys: AgentSourcePorts["keys"] & Pick<LearningKeySource, "endpointMetadata"> & { identityFor?(iss: string, cid: string, provider: "anthropic" | "openai" | "openrouter"): Promise<{ sourceId: string; versionId: string } | undefined> };
}
const unavailable = { status: 200, body: { state: "unavailable", reason: "missing_price" } } as const;
/**
 * RATE-QUOTE-WHY: a read that FAILED here (a store, secret or connection read that threw) is no statement about the price: it answers 503 (Code's money-read client asks once more, then reports "couldn't reach its pricing service"),
 * never the 200 "missing_price" that tells Code the gateway has no price for the model (the key mint's 503 "does not know this model's price", W9 1215c and UAT-22 1215d, whose real cause the old catch-all hid).
 */
const readFailed = { status: 503, body: { error: { type: "unavailable" } } } as const;
/** The fixed reason codes of a quote that is not given (never free text, never a secret). */
export type RateQuoteMissReason = "bad_request" | "key_identity" | "byo_other_company" | "no_source" | "openrouter_policy" | "no_quote_basis" | "stale_snapshot" | "price_in_review" | "price_version" | "media_model" | "rates_not_whole" | "read_failed";
const refused = { status: 401, body: { error: { type: "unauthorized", message: "the service call is not signed" } } } as const;
const names = { inputMicrosPerMTok: "input", outputMicrosPerMTok: "output", cacheReadMicrosPerMTok: "cacheRead", cacheWrite5mMicrosPerMTok: "cacheWrite5m", cacheWrite1hMicrosPerMTok: "cacheWrite1h" } as const;
type Rates = { input: number; output: number; cacheRead: number; cacheWrite5m: number; cacheWrite1h: number };
/**
 * A whole run's future context is unknown. Pool the effective base and every reachable tier, retaining per-component maxima (including either cache-write duration). A free or unknown-price OpenRouter model has no price to
 * sign (RunPriceSchema needs every price above zero): it is signed at the smallest price, and the marker BESIDE the run price (never inside the strict one) says the run is counted from the gateway's settled amounts. Only a
 * gateway that admits these classes (OPENROUTER_UNPRICED_ADMITTED) ever signs one.
 */
function pooledBounds(base: Rates, longContext: ReadonlyArray<{ rates: Rates }>, unpriced: boolean): Rates {
  const bounds = { ...base };
  let active = base;
  for (const band of longContext) {
    active = { ...active, ...band.rates };
    for (const key of Object.keys(bounds) as Array<keyof Rates>) bounds[key] = Math.max(bounds[key], active[key]);
  }
  return unpriced ? { input: 1, output: 1, cacheRead: 1, cacheWrite5m: 1, cacheWrite1h: 1 } : bounds;
}
/** A signed run price lives five minutes; for the other providers it also ends with the price snapshot's own age limit (the live OpenRouter list has none). */
const runPriceEnds = (provider: string, now: number, basisFetchedAt: number): number => provider === "openrouter" ? now + 300_000 : Math.min(now + 300_000, basisFetchedAt + STALE_ALARM_MS);
/** RATE-QUOTE-WHY: the one fixed-words line of a quote that is not given (never a secret, a key or free text). A log that fails changes nothing. */
function logMiss(options: Pick<RateQuoteOptions, "log">, line: { company: string; model: string; reason: RateQuoteMissReason; tried: string | undefined; runPrice: boolean }): void {
  const { tried, ...rest } = line;
  try { options.log?.({ event: "rate_quote_unavailable", ...rest, ...(tried === undefined ? {} : { source: tried }) }); } catch { /* a log never changes the answer */ }
}
/** Why the price snapshot's basis for the model cannot be quoted from, or undefined when it can (the live OpenRouter list has no age limit). */
function basisMiss(basis: { fetchedAt: number } | undefined, provider: string, now: number): RateQuoteMissReason | undefined {
  if (basis === undefined) return "no_quote_basis";
  return basis.fetchedAt > now || (provider !== "openrouter" && now - basis.fetchedAt >= STALE_ALARM_MS) ? "stale_snapshot" : undefined;
}
/** Why a resolved price cannot be signed, or undefined when it can: held for review or an unpriced estimate, or of another snapshot version than the basis. */
function priceMiss(price: { operatorReview?: boolean | undefined; estimated: boolean; knownTokenPrice?: boolean | undefined; priceVersion?: number | undefined }, version: number, unpriced: boolean): RateQuoteMissReason | undefined {
  if (price.operatorReview || (price.estimated && !price.knownTokenPrice && !unpriced)) return "price_in_review";
  return price.priceVersion === version ? undefined : "price_version";
}
/** The Bedrock id the company's own connection serves `model` with; for the answers purpose (`answers`) a model it lacks or cannot send is served by its cheapest Claude model, as the call itself does. */
async function byoModelId(connection: BedrockConnection, model: string, answers: boolean, prices: SnapshotPriceSource): Promise<string | undefined> {
  if (!answers) return connection.models[model];
  const name = byoUsable(connection, model) ? model : await cheapestClaude(connection, prices);
  return name === undefined ? undefined : connection.models[name];
}
/** The header the hosted answers and the Slack chat send with their quote read: a model the company's own Bedrock lacks is then quoted as the Claude model the answers call will use instead (byo-substitute.ts). Agents and learning never send it. */
export const RATE_QUOTE_PURPOSE_HEADER = "x-rovara-quote-purpose";
export async function answerRateQuote(options: RateQuoteOptions, request: { method: string; url: string; headers: Readonly<Record<string, string | string[] | undefined>> }): Promise<{ status: number; body: unknown }> {
  const target = RATE_QUOTE_PATH.exec(request.url);
  if (target === null) return { status: 404, body: { error: { type: "not_found" } } };
  if (request.method !== "GET") return { status: 405, body: { error: { type: "not_found" } } };
  const auth = request.headers.authorization;
  if (typeof auth !== "string" || !auth.startsWith("Bearer ") || request.headers["x-api-key"] !== undefined) return refused;
  let claims: Claims | undefined;
  try { claims = await options.verify(auth.slice(7)); } catch { return refused; }
  if (claims === undefined || claims.cid !== target[1]) return refused;
  const url = new URL(request.url, "https://gateway.invalid");
  const model = url.searchParams.get("model");
  if (model === null || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,255}$/u.test(model) || [...url.searchParams.keys()].some((k) => k !== "model" && k !== "runPrice") || url.searchParams.getAll("model").length !== 1 || url.searchParams.getAll("runPrice").length > 1 || (url.searchParams.has("runPrice") && url.searchParams.get("runPrice") !== "1")) return unavailable;
  const answers = request.headers[RATE_QUOTE_PURPOSE_HEADER] === "answers";
  let tried: string | undefined;
  const note = (reason: RateQuoteMissReason): void => logMiss(options, { company: claims.cid, model, reason, tried, runPrice: url.searchParams.get("runPrice") === "1" });
  const miss = (reason: RateQuoteMissReason): typeof unavailable => { note(reason); return unavailable; };
  try {
    const resolved = await resolveAgentSource({ sources: options.sources, keys: options.keys, ...(options.rovara === undefined ? {} : { exempt: options.rovara.exempt }) }, claims.iss, claims.cid);
    // SOURCE-PIN: only the sources the company's "Use AI from" choice allows are quoted (the same order the call itself is admitted on).
    const order = sourceOrderOf(resolved, claims.srcs, "anthropic_key" as const);
    let selected: { source: string; provider: string; modelId: string; region: string; id: string; revision: string; aliases?: string[] } | undefined;
    for (const source of order) {
      tried = source;
      if (!agentSourceSwitchedOn(source, options.switchedOn)) continue;
      if (source === "rovara") {
        const mapped = options.rovara?.models.get(model);
        if (mapped === undefined || !options.offeredProviders.has("bedrock") || options.disabled?.has(model) === true) continue;
        selected = { source, provider: "bedrock", modelId: mapped, region: options.region, id: options.rovara?.sourceId ?? "rovara-ai",
          revision: createHash("sha256").update(JSON.stringify([...options.rovara!.models].sort())).digest("hex") };
      } else if (source === "anthropic_key" || source === "openai_key" || source === "openrouter_key") {
        const provider = source === "anthropic_key" ? "anthropic" : source === "openai_key" ? "openai" : "openrouter";
        if (!options.offeredProviders.has(provider)) continue;
        if (provider === "openrouter" && openRouterAdmittedPolicy(options.openRouter, model) === undefined) continue;
        // With a fallback, admission tests whether this source serves this model before moving on.
        if (choosingAmong(order, claims.srcs) && (provider === "anthropic" ? !keyServed(options, "anthropic", ANTHROPIC_KEY_AGENT_MODELS, model) : provider === "openai" ? !keyServed(options, "openai", openAiKeySeeds(Date.now(), options.catalog), model) : !model.includes("/"))) continue;
        if (!await options.keys.connected(claims.iss, claims.cid, provider)) continue;
        const identity = await options.keys.identityFor?.(claims.iss, claims.cid, provider);
        if (identity === undefined || !identity.sourceId || !identity.versionId) return miss("key_identity");
        selected = { source, provider, modelId: model, region: "global", id: identity.sourceId, revision: identity.versionId };
      } else if (source === "bedrock_byo") {
        if (!options.offeredProviders.has("bedrock")) continue;
        const found = await options.byo?.connection(claims.iss, claims.cid);
        if (found === undefined) continue;
        if (found.row.cid !== claims.cid || found.row.iss !== claims.iss) return miss("byo_other_company");
        const mapped = await byoModelId(found.connection, model, answers, options.prices);
        if (mapped === undefined) continue;
        selected = { source, provider: "bedrock", modelId: mapped, region: found.connection.region, id: found.row.sourceId, revision: found.row.versionId,
          aliases: Object.entries(found.connection.models).filter(([, id]) => id === mapped).map(([name]) => name) };
      } else {
        const metadata = await options.keys.endpointMetadata?.(claims.iss, claims.cid);
        if (metadata === undefined) continue;
        const mapped = metadata.models.find((m) => m.name === model);
        if (mapped === undefined) continue;
        // An admitted but unpriced endpoint refuses below; pricing never changes its payer.
        selected = { source, provider: mapped.catalog.provider, modelId: mapped.catalog.modelId, region: "global", id: metadata.sourceId, revision: metadata.versionId };
      }
      if (selected !== undefined) break;
    }
    if (selected === undefined) return miss("no_source");
    const { source, provider, modelId, region, id, revision } = selected;
    const policy = provider === "openrouter" ? openRouterAdmittedPolicy(options.openRouter, modelId) : undefined;
    if (provider === "openrouter" && policy === undefined) return miss("openrouter_policy");
    const basis = options.prices.quoteBasis(provider, modelId);
    const now = (options.now ?? Date.now)();
    // The live OpenRouter list has no age limit (the last good list serves until a new one is fetched; an alarm says when the daily fetch has been failing): only the other providers' snapshot ages out.
    const basisMissed = basisMiss(basis, provider, now);
    if (basisMissed !== undefined || basis === undefined) return miss(basisMissed ?? "no_quote_basis");
    let price = await resolvePrice(options.prices, provider, modelId);
    if (source === "bedrock_byo") {
      for (const alias of selected.aliases ?? [model]) {
        const anthropic = await resolvePrice(options.prices, "anthropic", alias);
        const components = [...(price.derived ?? []), ...(anthropic.estimated ? [] : anthropic.derived ?? [])];
        price = { ...dearerPrice(price, anthropic), derived: components };
      }
    }
    const unpriced = policy !== undefined && policy.class !== "priced";
    const priceMissed = priceMiss(price, basis.version, unpriced);
    if (priceMissed !== undefined) return miss(priceMissed);
    if (options.prices.mediaFor(provider, modelId) !== undefined) return miss("media_model");
    const p = completePrice(price);
    const rates = (r: typeof p) => ({ input: r.inputMicrosPerMTok, output: r.outputMicrosPerMTok, cacheRead: r.cacheReadMicrosPerMTok!, cacheWrite5m: r.cacheWrite5mMicrosPerMTok!, cacheWrite1h: r.cacheWrite1hMicrosPerMTok! });
    const base = rates(p);
    const longContext = (p.longContext ?? []).map((band) => ({ aboveInputTokens: band.aboveTokens, rates: rates({ ...p, ...band }) }));
    if (![base, ...longContext.map((b) => b.rates)].every((r) => Object.values(r).every(whole))) return miss("rates_not_whole");
    const derived = [...new Set([...(p.derived ?? []), ...(p.uncertain ?? [])].map((b) => b.aboveTokens))].sort((a, b) => a - b).map((threshold) => ({ aboveInputTokens: threshold, components: [...new Set([...(p.derived ?? []), ...(p.uncertain ?? [])].filter((b) => b.aboveTokens === threshold).flatMap((b) => b.keys).filter((key): key is Exclude<RateKey, "cacheWriteMicrosPerMTok"> => key !== "cacheWriteMicrosPerMTok").map((key) => names[key]))] }));
    const bounds = pooledBounds(base, longContext, unpriced);
    const runPrice = { companyId: claims.cid, model, provider, sourceId: id, connectionRevision: revision, catalogModel: modelId, snapshotHash: basis.hash, snapshotVersion: basis.version,
      expiresAt: runPriceEnds(provider, now, basis.fetchedAt),
      inputUsdPerMillion: bounds.input / 1_000_000, outputUsdPerMillion: bounds.output / 1_000_000,
      cacheWriteUsdPerMillion: Math.max(bounds.cacheWrite5m, bounds.cacheWrite1h) / 1_000_000, cacheReadUsdPerMillion: bounds.cacheRead / 1_000_000 };
    // PRICE-BANDS: the base band rides BESIDE `runPrice` (never inside it: an old Code reads `runPrice` strictly and ignores a sibling). Only when a long-context band exists, so a flat model has nothing to separate.
    const runPriceBaseBand = longContext.length === 0 ? undefined : { upToInputTokens: Math.min(...longContext.map((b) => b.aboveInputTokens)), inputUsdPerMillion: base.input / 1_000_000, outputUsdPerMillion: base.output / 1_000_000,
      cacheWriteUsdPerMillion: Math.max(base.cacheWrite5m, base.cacheWrite1h) / 1_000_000, cacheReadUsdPerMillion: base.cacheRead / 1_000_000 };
    return { status: 200, body: { state: "available", ...(url.searchParams.get("runPrice") === "1" && (provider !== "openrouter" || policy !== undefined) && (source !== "rovara" || options.rovara?.sourceId !== undefined) ? { runPrice, ...(runPriceBaseBand === undefined ? {} : { runPriceBaseBand }), ...(policy !== undefined && unpriced ? { runPriceClass: policy.class } : {}) } : {}), value: { version: 1, currency: "USD", unit: "micros_per_million_tokens", ref: { authority: "gateway", version: String(basis.version), hash: basis.hash, fetchedAt: new Date(basis.fetchedAt).toISOString() }, source: { kind: source === "rovara" ? "rovara_ai" : "company_key", id, name: source === "rovara" ? "Rovara AI" : "Company AI", provider, connectionRevision: revision }, model: { provider, modelId: basis.model }, region, asOf: new Date(now).toISOString(), expiresAt: new Date(runPriceEnds(provider, now, basis.fetchedAt)).toISOString(), base, longContext, derived } } };
  } catch {
    // RATE-QUOTE-WHY: a read that threw (the company's source order, a key, its own Bedrock connection, a price lookup) is a failed read, never "no price".
    note("read_failed");
    return readFailed;
  }
}
export function createRateQuoteHandler(options: RateQuoteOptions): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const limiter = serviceCallLimiter(options.now ?? Date.now, 8, 600);
  return async (req, res) => {
    const release = limiter.take();
    try {
      req.resume();
      const answer = release === undefined ? { status: 429, body: { error: { type: "busy" } } } : await answerRateQuote(options, { method: req.method ?? "", url: req.url ?? "", headers: req.headers });
      if (res.destroyed || res.headersSent) return;
      res.writeHead(answer.status, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(answer.body));
    } finally { release?.(); }
  };
}

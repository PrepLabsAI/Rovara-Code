import { openRouterAdmitted, openRouterPolicyOf, openRouterRates, type OpenRouterRows } from "./openrouter-policy.js";
import { createHash } from "node:crypto";
import { completePrice, copyRates, knownLongRates, maxPrice, RATE_KEYS } from "./price-tiers.js";
import { STALE_ALARM_MS } from "./price-constants.js";
import { cautiousPrice, type ConservativeRow, type Price, type PriceKind, type PriceOrigin, type PriceSource, type ResolvedPrice } from "./price.js";
import { PRICE_OVERRIDES, validOverrides } from "./price-overrides.js";
import { validSnapshot, type PriceSnapshot, type PriceSnapshotStore } from "./price-snapshot.js";
import { identityKey } from "./price-identity.js";
import { dearestMediaRates, type MediaRates } from "./media-price.js";
import { priceBook, lookupPrice, resolved } from "./price-sanity.js";
import { familyHighest } from "./price-family.js";
/**
 * Bedrock ids whose geographic inference profiles are priced DIFFERENTLY while the price identity folds them to one name (Amazon Ergo 1.0: US cross-Region
 * $1.10 / $3.30 a million, Global $1.00 / $3.00; and OpenAI's GPT-6.1 Terra, GPT-6.2 Sol and GPT-6 Luna, whose US profile is 10% dearer than Global).
 * Money is never guessed for these: an id here is priced only while the current snapshot holds a row named exactly that id AND the pooled price equals that
 * row (so no other profile's row priced it). Otherwise it has no price at all: priceFor, quoteBasis and correctionFor give undefined and effectiveFor an
 * operator-review estimate, so Rovara's AI refuses the call (no signed run price / price_estimated) and the list shows no price. Never the other profile's
 * price, in either direction. A reviewed, unexpired override row for the exact id (price-overrides.ts) is a FLOOR on top of that: the price is the dearer of
 * the feed's row and the floor on every rate, so a feed row cheaper than the reviewed rate (a stale or Global-priced row) can never bill below it.
 */
export const PROFILE_PRICED_BEDROCK_IDS: ReadonlySet<string> = new Set([
  "us.amazon.ergo-1.0", "global.amazon.ergo-1.0",
  // OpenAI's GPT-6 models on Bedrock: the US profile costs 10% more than the Global one (AWS Marketplace offers, 2026-12-07: GPT 6.1 Terra $1.10 / $5.50 US and $1.00 / $5.00 Global; GPT 6.2 Sol $2.20 / $11.00 and $2.00 / $10.00; GPT 6 Luna $0.11 / $0.55 and $0.10 / $0.50).
  "us.openai.gpt-6.1-terra", "global.openai.gpt-6.1-terra", "us.openai.gpt-6.2-sol", "global.openai.gpt-6.2-sol", "us.openai.gpt-6-luna", "global.openai.gpt-6-luna",
]);
const PROFILE_UNPRICED: ResolvedPrice = Object.freeze({ inputMicrosPerMTok: Number.MAX_SAFE_INTEGER, outputMicrosPerMTok: Number.MAX_SAFE_INTEGER, estimated: true, operatorReview: true });
export interface SourceHealth { fetchedAt?: number; ageMs?: number; count: number; stale: boolean; lastFailure?: string }
export class SnapshotPriceSource implements PriceSource {
  #book = priceBook(undefined);
  #snapshot: PriceSnapshot | undefined;
  #failures: { litellm?: string; aws?: string } = {};
  #redundant = 0;
  #expiresAt = Infinity;
  /** Reviewed price floors for PROFILE_PRICED_BEDROCK_IDS (exact, lower-cased id): the dearer of the feed row and this holds. */
  #floors = new Map<string, Price>();
  #limits = new Map<string, number>();
  #media = new Map<string, MediaRates[]>();
  #snapshotHash: string | undefined;
  constructor(private readonly store: PriceSnapshotStore, private readonly options: { now?: () => number; overrides?: readonly unknown[]; /** OpenRouter's live model list: its prices and run-price basis (openrouter-policy.ts). Absent: no OpenRouter model is priced. */ openRouter?: OpenRouterRows } = {}) {}
  #now(): number { return (this.options.now ?? Date.now)(); }
  /** PROFILE_PRICED_BEDROCK_IDS: true when this id has no exact row of its own in the current snapshot, or its pooled price is not that row's. */
  #profileUnpriced(provider: string, model: string): boolean {
    const id = model.trim().toLowerCase();
    if (provider !== "bedrock" || !PROFILE_PRICED_BEDROCK_IDS.has(id)) return false;
    const pooled = this.#book.index.get(identityKey(provider, model));
    const rows = [this.#snapshot?.sources.litellm, this.#snapshot?.sources.aws].flatMap((s) => s?.entries ?? []).filter((e) => e.provider === "bedrock" && e.model.trim().toLowerCase() === id);
    if (pooled === undefined || rows.length === 0) return true;
    // Every rate of the row, and every long-context band the row states, is exactly the pooled price's: a dearer band from another profile's row means the row alone did not price it.
    return !rows.every((row) => RATE_KEYS.every((k) => row[k] === undefined || row[k] === pooled[k])
      && (row.longContext ?? []).every((tier) => { const pooledTier = knownLongRates(pooled, tier.aboveTokens); return RATE_KEYS.every((k) => tier[k] === undefined || tier[k] === pooledTier[k]); }));
  }
  /** `price` raised to the id's reviewed floor on every rate (PROFILE_PRICED_BEDROCK_IDS); unchanged when the id has none. Only called once the id has passed #profileUnpriced. */
  #floored<T extends Price>(provider: string, model: string, price: T): T {
    const floor = provider === "bedrock" ? this.#floors.get(model.trim().toLowerCase()) : undefined;
    return floor === undefined ? price : { ...price, ...maxPrice(price, floor) };
  }
  async reload(): Promise<void> {
    let snapshot: PriceSnapshot | undefined;
    try { snapshot = await this.store.load(); } catch { return; }
    if (snapshot !== undefined && !validSnapshot(snapshot)) return;
    if (snapshot !== undefined && this.#snapshot !== undefined && snapshot.version < this.#snapshot.version) return;
    this.#build(snapshot);
  }
  #build(snapshot: PriceSnapshot | undefined): void {
    const valid = validOverrides(this.options.overrides ?? PRICE_OVERRIDES, this.#now());
    // A profile-priced id's override is a floor on its feed row, never a price of its own and never part of the book (its provider maxima and redundant count stay as they were).
    const floors = new Map<string, Price>(); let floorExpiresAt = Infinity;
    const gaps = valid.filter((e) => {
      const id = e.model.trim().toLowerCase();
      if (e.provider !== "bedrock" || !PROFILE_PRICED_BEDROCK_IDS.has(id)) return true;
      const old = floors.get(id); const price = completePrice({ ...copyRates(e), ...(e.longContext === undefined ? {} : { longContext: e.longContext }) } as Price);
      floors.set(id, old === undefined ? price : maxPrice(old, price)); floorExpiresAt = Math.min(floorExpiresAt, e.expiresAt);
      return false;
    });
    this.#floors = floors;
    const overrides = gaps.map((e) => ({ ...e, origin: { source: "override" as const, fetchedAt: e.verifiedAt } }));
    this.#book = priceBook(snapshot, overrides); this.#snapshot = snapshot;
    this.#snapshotHash = snapshot === undefined ? undefined : createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
    // Several rows can name one identity (dated and undated IDs): the smallest ceiling holds for all of them.
    const limits = new Map<string, number>();
    for (const l of snapshot?.sources.litellm?.limits ?? []) { const key = identityKey(l.provider, l.model); limits.set(key, Math.min(limits.get(key) ?? Number.MAX_SAFE_INTEGER, l.maxOutputTokens)); }
    this.#limits = limits;
    const media = new Map<string, MediaRates[]>();
    for (const { provider, model, ...rates } of snapshot?.sources.litellm?.media ?? []) { const key = identityKey(provider, model); media.set(key, [...(media.get(key) ?? []), rates]); }
    this.#media = media;
    this.#redundant = this.#book.redundantOverrides; this.#expiresAt = Math.min(this.#book.expiresAt, floorExpiresAt);
  }
  /** Identity of exactly the in-memory snapshot used for admission, never a second store read. */
  quoteBasis(provider: string, model: string): { version: number; hash: string; fetchedAt: number; model: string } | undefined {
    if (this.#now() >= this.#expiresAt) this.#build(this.#snapshot);
    // The live list has no age limit (owner 2026-11-29): the basis is the list as last fetched, and its hash is THIS model's row, so a daily refresh moves a run's price only when the model's own row changed.
    if (provider === "openrouter") { const p = openRouterPolicyOf(this.options.openRouter, model); const at = this.options.openRouter?.fetchedAt(); return p === undefined || at === undefined ? undefined : { version: 1, hash: p.hash, fetchedAt: at, model: p.model }; }
    const identity = this.#book.index.get(identityKey(provider, model));
    if (this.#snapshot === undefined || identity === undefined || this.#profileUnpriced(provider, model)) return undefined;
    return { version: this.#snapshot.version, hash: this.#snapshotHash!, fetchedAt: identity.origin.fetchedAt, model: identity.model };
  }
  effectiveFor(provider: string, model: string, kind: PriceKind): ResolvedPrice {
    if (this.#now() >= this.#expiresAt) this.#build(this.#snapshot);
    if (provider === "openrouter") {
      const p = openRouterPolicyOf(this.options.openRouter, model);
      // A free or unknown-price model has no price to hold: the smallest rate (a price must be above zero to be a price), an estimate that no operator waits on. The server holds it at one micro and settles at what OpenRouter reports.
      if (p !== undefined && kind === "chat") return p.class === "priced" ? openRouterRates(p) : { inputMicrosPerMTok: 1, outputMicrosPerMTok: 1, cacheReadMicrosPerMTok: 1, cacheWrite5mMicrosPerMTok: 1, cacheWrite1hMicrosPerMTok: 1, estimated: true, priceVersion: 1 };
      // Preserve observed token floors for settlement; quoteBasis still requires a reviewed tariff for admission.
      const observed = lookupPrice(this.#book, provider, model, kind);
      if (kind === "chat" && observed.knownTokenPrice) return { ...observed, priceVersion: this.#snapshot?.version ?? 0 };
      return { inputMicrosPerMTok: 1, outputMicrosPerMTok: 1, estimated: true, operatorReview: true };
    }
    if (this.#profileUnpriced(provider, model)) return { ...PROFILE_UNPRICED, priceVersion: this.#snapshot?.version ?? 0 };
    return { ...this.#floored(provider, model, lookupPrice(this.#book, provider, model, kind)), priceVersion: this.#snapshot?.version ?? 0 };
  }
  /**
   * D7: the price a call whose own price is in doubt (an estimate, or held for review) is charged at: the dearest known row of the model's family, else the provider's cautious maximum (the unknown-model rule).
   * Always an estimate (a correction follows when the model's own row is known). OpenRouter models are never priced from here (they settle at the provider's reported cost).
   */
  conservativeFor(provider: string, model: string, kind: PriceKind): ConservativeRow | undefined {
    if (provider === "openrouter") return undefined;
    if (this.#now() >= this.#expiresAt) this.#build(this.#snapshot);
    const family = familyHighest(this.#book.index.values(), provider, model, kind);
    const version = this.#snapshot === undefined ? {} : { priceVersion: this.#snapshot.version };
    // A profile-priced id's row may be the other profile's price (up to 10% below its own): its family's dearest row is raised by the unknown-model caution, so the guess errs high.
    if (family !== undefined) return { price: { ...completePrice(this.#profileUnpriced(provider, model) ? cautiousPrice(family) : family), estimated: true, ...version }, basis: "family_highest" };
    const maximum = this.#book.maxima.get(JSON.stringify([provider, kind])) ?? this.#book.maxima.get(JSON.stringify([provider, "all"]));
    return maximum === undefined ? undefined : { price: { ...completePrice(cautiousPrice(maximum)), estimated: true, ...version }, basis: "provider_highest" };
  }
  priceFor(provider: string, model: string): (Price & { origin: PriceOrigin }) | undefined {
    if (provider === "openrouter") { const p = openRouterPolicyOf(this.options.openRouter, model); const at = this.options.openRouter?.fetchedAt(); return p === undefined || p.class !== "priced" || at === undefined ? undefined : { ...openRouterRates(p), origin: { source: "override", fetchedAt: at } }; }
    if (this.#now() >= this.#expiresAt) this.#build(this.#snapshot);
    const p = this.#book.index.get(identityKey(provider, model));
    if (p === undefined || p.estimated || this.#profileUnpriced(provider, model)) return undefined;
    const rates = this.#floored(provider, model, resolved(p));
    return { ...copyRates(rates) as Price, ...(rates.longContext === undefined ? {} : { longContext: rates.longContext }), ...(rates.operatorReview ? { operatorReview: true } : {}), origin: { ...p.origin } };
  }
  correctionFor(provider: string, model: string): (ResolvedPrice & { origin: PriceOrigin; priceVersion: number }) | undefined {
    // A router's missing-usage hold needs actual billing evidence, never an automatic token-tariff credit.
    if (provider === "openrouter") return undefined;
    if (this.#now() >= this.#expiresAt) this.#build(this.#snapshot);
    const p = this.#book.index.get(identityKey(provider, model));
    if (p === undefined || this.#profileUnpriced(provider, model)) return undefined;
    return { ...this.#floored(provider, model, resolved(p)), origin: { ...p.origin }, priceVersion: this.#snapshot?.version ?? 0 };
  }
  /**
   * The model's own most output tokens per call (ModelLimitsSource), from its source row, by the same identity a price is
   * found by: the model's own key first, then the smallest ceiling among the aliases of its price identity. Undefined: no row
   * names one.
   */
  maxOutputTokens(provider: string, model: string): number | undefined {
    if (typeof provider !== "string" || typeof model !== "string") return undefined;
    const own = this.#limits.get(identityKey(provider, model)); if (own !== undefined) return own;
    const identity = this.#book.index.get(identityKey(provider, model)); if (identity === undefined) return undefined;
    let found: number | undefined;
    for (const alias of [identity.model, ...identity.aliases]) { const limit = this.#limits.get(identityKey(provider, alias)); if (limit !== undefined) found = Math.min(found ?? limit, limit); }
    return found;
  }
  /**
   * The model's audio and video prices (MediaPriceSource), by the same identity a price is found by: the model's own rows and
   * every alias of its price identity, each field at its dearest (REVIEW-1 L2). Undefined: no row prices any media.
   */
  mediaFor(provider: string, model: string): MediaRates | undefined {
    if (typeof provider !== "string" || typeof model !== "string") return undefined;
    if (this.#now() >= this.#expiresAt) this.#build(this.#snapshot);
    const own = this.#media.get(identityKey(provider, model)) ?? [];
    const identity = this.#book.index.get(identityKey(provider, model));
    const keys = new Set([identityKey(provider, model), ...(identity === undefined ? [] : [identity.model, ...identity.aliases].map((alias) => identityKey(provider, alias)))]);
    keys.delete(identityKey(provider, model));
    return dearestMediaRates([...own, ...[...keys].flatMap((key) => this.#media.get(key) ?? [])]);
  }
  /** Whether the live OpenRouter list holds a model the gateway admits (run prices can be signed for it). */
  #openRouterReady(): boolean {
    const rows = this.options.openRouter;
    return rows?.entries().some((entry) => openRouterAdmitted(openRouterPolicyOf(rows, entry.id), rows.unpricedAdmitted)) === true;
  }
  runPriceSnapshotVersion(): number | undefined {
    // The signal the release checks read: ready only while the AWS/LiteLLM snapshot is fresh. The live OpenRouter list never ages, so it must NOT make a stale snapshot look ready; it only makes an install that has
    // no snapshot at all (OpenRouter alone) ready.
    if (this.#snapshot === undefined) return this.#openRouterReady() ? 1 : undefined;
    const now = this.#now();
    const sources = [this.#snapshot.sources.aws, this.#snapshot.sources.litellm];
    return sources.some(s => s !== undefined && s.count > 0 && s.fetchedAt <= now && now - s.fetchedAt < STALE_ALARM_MS) ? this.#snapshot.version : undefined;
  }
  keys(): Array<{ provider: string; model: string }> { return [...this.#book.index.values()].filter((e) => !e.estimated).map(({ provider, model }) => ({ provider, model })); }
  failure(source: "litellm" | "aws", failed: boolean): void { if (failed) this.#failures[source] = "refresh failed"; else delete this.#failures[source]; }
  health(): { litellm: SourceHealth; aws: SourceHealth; redundantOverrides: number } {
    const result = (name: "litellm" | "aws"): SourceHealth => {
      const s = this.#snapshot?.sources[name]; const ageMs = s === undefined ? undefined : Math.max(0, this.#now() - s.fetchedAt);
      return { count: s?.count ?? 0, stale: ageMs === undefined || ageMs > STALE_ALARM_MS, ...(s === undefined ? {} : { fetchedAt: s.fetchedAt, ageMs: ageMs! }), ...(this.#failures[name] === undefined ? {} : { lastFailure: this.#failures[name] }) };
    };
    return { litellm: result("litellm"), aws: result("aws"), redundantOverrides: this.#redundant };
  }
}

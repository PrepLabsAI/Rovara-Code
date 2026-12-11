import { record, whole } from "./model-gateway-token.js";
import { RATE_KEYS, CONTEXT_THRESHOLDS, copyRates, maxEffectivePrice, type RateKey } from "./price-tiers.js";
import { PRICE_MAX } from "./price-constants.js";
import { validRate } from "@preplabsai/rovara-gateway-client/price-limits";
import { cautionOverflows, cautionScale } from "@preplabsai/rovara-gateway-client/pricing";
import type { MediaRates } from "./media-price.js";
export interface TokenRates { inputMicrosPerMTok: number; outputMicrosPerMTok: number; cacheReadMicrosPerMTok?: number; cacheWrite5mMicrosPerMTok?: number; cacheWrite1hMicrosPerMTok?: number; cacheWriteMicrosPerMTok?: number }
export interface Price extends TokenRates {
  /** The model's audio/video rates, attached per call by a route (never stored in a snapshot price). */
  media?: MediaRates;
  longContext?: Array<Partial<TokenRates> & { aboveTokens: number }>;
  /** Set only by `completePrice`, for a model on `FLAT_CONTEXT_PRICED_MODELS` whose source stated every base rate and no long-context band: the base rates apply to the whole context window, so no band is derived. */
  flatContext?: true; operatorReview?: true; derived?: Array<{ aboveTokens: number; keys: RateKey[] }>; uncertain?: Array<{ aboveTokens: number; keys: RateKey[] }> }
export type PriceKind = "chat" | "embedding";
export interface PriceOrigin { source: "litellm" | "aws" | "override"; fetchedAt: number }
export interface ResolvedPrice extends Price { estimated: boolean; priceVersion?: number; knownTokenPrice?: true }
/** The price a call in doubt is charged at, and whose rows it came from (`family_highest`: the model's family; `provider_highest`: the provider's cautious maximum). */
export interface ConservativeRow { price: ResolvedPrice; basis: "family_highest" | "provider_highest" }
export interface PriceSource {
  quoteBasis?(provider: string, model: string): { version: number; hash: string; fetchedAt: number; model: string } | undefined;
  correctionFor?(provider: string, model: string): (ResolvedPrice & { origin: PriceOrigin; priceVersion: number }) | undefined;
  effectiveFor?(provider: string, model: string, kind: PriceKind): ResolvedPrice | Promise<ResolvedPrice>;
  priceFor(provider: string, model: string, signal?: AbortSignal): Price | undefined | Promise<Price | undefined>;
  floorFor?(provider: string, model: string): Price | undefined | Promise<Price | undefined>;
  fallbackFor?(provider: string, model: string): "per_request_price" | undefined | Promise<"per_request_price" | undefined>;
  cautiousFor?(provider: string, kind: PriceKind): Price | undefined | Promise<Price | undefined>;
  /** D7: what a call whose own price is in doubt is charged at: the dearest known row of the model's family, else the provider's cautious maximum; an estimate. Absent or undefined: the gateway's flat ceiling. */
  conservativeFor?(provider: string, model: string, kind: PriceKind): ConservativeRow | undefined | Promise<ConservativeRow | undefined>;
  /** The model's audio and video prices (product route, corrections of media calls). Absent: no media is priced. */
  mediaFor?(provider: string, model: string): MediaRates | undefined;
  /** Compatibility with R3a sources; snapshot sources use separate rates and kinds. */
  dearestKnown?(provider: string): number | undefined | Promise<number | undefined>;
}
export const UnknownPriceSource: PriceSource = { priceFor: () => undefined };
export { validRate };
export function validPrice(v: unknown, max = PRICE_MAX): v is Price {
  const p = record(v);
  return p !== undefined && validDerived(p.derived) && validDerived(p.uncertain) && p.estimated !== true && (p.flatContext === undefined || (p.flatContext === true && !(Array.isArray(p.longContext) && p.longContext.length > 0))) && (p.operatorReview === undefined || p.operatorReview === true) && validRate(p.inputMicrosPerMTok, max) && validRate(p.outputMicrosPerMTok, max) && RATE_KEYS.slice(2).every((k) => p[k] === undefined || (whole(p[k]) && p[k] <= max && (k !== "cacheWriteMicrosPerMTok" || p[k] > 0))) && (p.longContext === undefined || (Array.isArray(p.longContext) && p.longContext.length <= CONTEXT_THRESHOLDS.length && p.longContext.every((t: unknown, i: number, all: unknown[]) => {
    const tier = record(t); const previous = record(all[i - 1]);
    return tier !== undefined && CONTEXT_THRESHOLDS.some((n) => n === tier.aboveTokens) && (i === 0 || Number(previous?.aboveTokens) < Number(tier.aboveTokens)) && Object.keys(tier).every((k) => k === "aboveTokens" || RATE_KEYS.some((r) => r === k)) && RATE_KEYS.every((k) => tier[k] === undefined || (whole(tier[k]) && tier[k] <= max));
  })));
}
/** Completion provenance is bounded independently of customer input. Old prices may omit it. */
function validDerived(value: unknown): boolean {
  if (value === undefined) return true;
  return Array.isArray(value) && value.length <= CONTEXT_THRESHOLDS.length + 1 && value.every((band: unknown, i: number, all: unknown[]) => {
    const b = record(band);
    return b !== undefined && (b.aboveTokens === 0 || CONTEXT_THRESHOLDS.some((n) => n === b.aboveTokens)) && (i === 0 || Number(record(all[i - 1])?.aboveTokens) < Number(b.aboveTokens)) && Array.isArray(b.keys) && b.keys.length <= RATE_KEYS.length && new Set(b.keys).size === b.keys.length && b.keys.every((key: unknown) => RATE_KEYS.some((k) => k === key));
  });
}
export { resolvePrice, typedResolvedPrice } from "./price-sanity.js";

/**
 * Two rows for one call (Vertex: the AI Studio row and the Vertex row of the same model): the dearer rate per component, each
 * price completed first (a missing band or cache rate means the rate that applies instead), so the call is never priced below
 * either row. A row that is only an estimate (no row for that identity) adds nothing; if the first is the estimate and the
 * second is known, the known row is used.
 */
export function dearerPrice(a: ResolvedPrice, b: ResolvedPrice): ResolvedPrice {
  if (b.estimated) return a;
  const version = a.priceVersion ?? b.priceVersion;
  if (a.estimated) return { ...b, ...(version === undefined ? {} : { priceVersion: version }) };
  return { ...maxEffectivePrice(a, b), estimated: false, ...(version === undefined ? {} : { priceVersion: version }), ...(a.knownTokenPrice === true || b.knownTokenPrice === true ? { knownTokenPrice: true as const } : {}) };
}

/** Exact integer ×1.5 without BigInt, saturation before unsafe arithmetic. */
export function cautiousPrice(price: Price): Price {
  let overflow = !!price.operatorReview;
  const scaled = (rates: Partial<TokenRates>): Partial<TokenRates> => {
    const result = copyRates(rates);
    for (const key of RATE_KEYS) if (result[key] !== undefined) { overflow ||= cautionOverflows(result[key]); result[key] = cautionScale(result[key]); }
    return result;
  };
  const rates = scaled(price) as TokenRates;
  const longContext = price.longContext?.map((t) => ({ aboveTokens: t.aboveTokens, ...scaled(t) }));
  return { ...rates, ...(longContext === undefined ? {} : { longContext }), ...(overflow ? { operatorReview: true } : {}) };
}

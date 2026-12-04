// The ONE price vocabulary (pricing review 2026-12-02, PR 9; P11, P13). Before this file the gateway, the broker, the worker, the model runtime and the egress meter each kept their own copy of the
// same few facts: how a dollar rate becomes whole micro-dollars, what a call costs at a rate, and which rate an unknown model, or a cache rate a source does not state, is counted at. Two copies
// had already drifted (P4). They now read these. Every number here is a whole count of micro-dollars (millionths of a US dollar) per million tokens unless a name says dollars.
//
// What is NOT here: the gateway's live price list (fetched and stored by the gateway, with long-context bands, 5-minute and 1-hour cache writes and media rates) and the arithmetic over it (`usageCost`). That list
// is the gateway's; this module is the vocabulary every other place uses to read, convert and cap a rate.
import { normalizedModel } from "./price-identity.js";
import { validRate } from "./price-limits.js";

/**
 * The size of request text counted as one input token: low (most text and code runs 3.5 to 4 per token), so a count made at it is high, never low.
 * The worker's pre-call bound and the gateway's own-key hold both count a request's size at this one rate, rounded up.
 */
export const REQUEST_SIZE_PER_TOKEN = 3;
/** The input tokens a request of this size (characters, or UTF-8 bytes) is counted at: its size over `REQUEST_SIZE_PER_TOKEN`, rounded UP. */
export function inputTokensOfSize(size: number): number {
  return Math.ceil(size / REQUEST_SIZE_PER_TOKEN);
}
/** Micro-dollars in one US dollar. */
export const MICROS_PER_USD = 1_000_000;
const MILLION = 1_000_000;

// ---- providers

/** The providers a price is keyed by. Anything else is `other` (a company's own gateway address, an aggregator, a self-hosted model). */
export const PRICE_PROVIDERS = ["bedrock", "anthropic", "openai", "openrouter", "google-ai-studio", "vertex", "azure", "other"] as const;
export type PriceProvider = (typeof PRICE_PROVIDERS)[number];

/** The price provider a name used anywhere in the product stands for: the gateway's (`bedrock`, `gemini`, `vertex`), Pi's catalog (`amazon-bedrock`, `google`), LiteLLM's (`bedrock_converse`, `vertex_ai-*`) and the egress rows (`azure-openai`). */
export function priceProviderOf(name: string): PriceProvider {
  const text = name.trim().toLowerCase();
  if (text === "bedrock" || text === "amazon-bedrock" || text === "bedrock_converse" || text === "aws-bedrock") return "bedrock";
  if (text === "anthropic" || text === "openai" || text === "openrouter" || text === "vertex" || text === "azure") return text;
  if (text === "gemini" || text === "google" || text === "google-ai-studio" || text === "gemini-openai") return "google-ai-studio";
  if (text === "google-vertex" || text === "vertex-ai" || text.startsWith("vertex_ai-")) return "vertex";
  if (text === "azure-openai" || text === "azure-ai-inference" || text.startsWith("azure_ai") || text.startsWith("azure/")) return "azure";
  return "other";
}

// ---- rates and conversions

/** What a model costs, in whole micro-dollars per million tokens. A cache rate a source does not carry is absent, never zero. */
/** All four rates, every one given. */
export interface FullRatesMicrosPerMTok { input: number; output: number; cacheRead: number; cacheWrite: number }
export interface RatesMicrosPerMTok { input: number; output: number; cacheRead?: number | undefined; cacheWrite?: number | undefined }

/** The tokens of one call or one task, by class. `input` is the uncached input; the cache classes are counted apart. */
export interface TokenCounts { input: number; output: number; cacheRead: number; cacheWrite: number }

/** Dollars (as a catalog lists them, per million tokens) as whole micro-dollars, to the nearest. */
export function usdToMicros(usd: number): number {
  return Math.round(usd * MICROS_PER_USD);
}

/** Micro-dollars as dollars. */
export function microsToUsd(micros: number): number {
  return micros / MICROS_PER_USD;
}

/** The dearer of two rates, class by class. A cache rate a side lacks counts at that side's input rate, as the metering port reads it. */
export function dearerRates(left: RatesMicrosPerMTok, right: RatesMicrosPerMTok): FullRatesMicrosPerMTok {
  return {
    input: Math.max(left.input, right.input),
    output: Math.max(left.output, right.output),
    cacheRead: Math.max(left.cacheRead ?? left.input, right.cacheRead ?? right.input),
    cacheWrite: Math.max(left.cacheWrite ?? left.input, right.cacheWrite ?? right.input),
  };
}

/** What a usage costs at a rate, in whole micro-dollars, to the NEAREST (the broker's ledger). A cache rate that is absent counts at the input rate. */
export function costMicrosNearest(tokens: TokenCounts, rates: RatesMicrosPerMTok): number {
  const perMillion = tokens.input * rates.input + tokens.output * rates.output
    + tokens.cacheRead * (rates.cacheRead ?? rates.input) + tokens.cacheWrite * (rates.cacheWrite ?? rates.input);
  return Math.round(perMillion / MILLION);
}

/** A whole-number product (tokens times micro-dollars per million) as micro-dollars, rounded UP: the gateway's and the egress meter's rule, so a call is never counted below what it cost. */
export function ceilMicros(perMillionProduct: bigint): number {
  return Number((perMillionProduct + BigInt(MILLION - 1)) / BigInt(MILLION));
}

/** What a usage costs at a rate, in whole micro-dollars, rounded UP, in BigInt so a large count at a large rate loses nothing. Cache rates must be given (a quote states all four). */
export function costMicrosUp(tokens: TokenCounts, rates: FullRatesMicrosPerMTok): number {
  return ceilMicros(BigInt(tokens.input) * BigInt(rates.input) + BigInt(tokens.output) * BigInt(rates.output) + BigInt(tokens.cacheRead) * BigInt(rates.cacheRead) + BigInt(tokens.cacheWrite) * BigInt(rates.cacheWrite));
}

const isWholeNumber = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Micro-dollars for one token class at one rate, rounded up. Throws RangeError when an input is not a whole number or the cost cannot be held exactly. */
export function microsForTokens(tokens: number, microsPerMTok: number): number {
  if (!isWholeNumber(tokens) || !isWholeNumber(microsPerMTok)) throw new RangeError("a token count and a rate must be whole numbers");
  const micros = ceilMicros(BigInt(tokens) * BigInt(microsPerMTok));
  if (BigInt(micros) > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("the cost is too large to hold");
  return micros;
}

// ---- the unknown-model rule (P11)

/** The rate, both ways, of a model nothing prices when nothing known bounds it: $100 per million tokens. High on purpose: an unpriced model is charged its full hold and marked estimated, never $0. */
export const UNKNOWN_MODEL_FLAT_MICROS_PER_MTOK = 100_000_000;
/** DEC 172: a model nothing prices is counted at this multiple of the dearest rate the provider is known to charge (a newly listed model may cost half as much again). */
export const UNKNOWN_MODEL_CAUTION_FACTOR = 1.5;
/** Unknown cached reads cannot cost more than the model's own input rate. */
export const UNKNOWN_CACHE_READ_FACTOR = 1;
/** The highest current provider cache-write multiplier (a 1-hour write), applied to the model's own input rate when the source states no write rate. */
export const UNKNOWN_CACHE_WRITE_FACTOR = 2;
/** Conservative unknown long-context rate: this multiple of the model's own base rate. */
export const UNKNOWN_LONG_CONTEXT_FACTOR = 2;

/**
 * The rate, both ways, a model nothing prices is counted at: 1.5 times the dearest rate known for its provider when there is one (`dearestKnown`), else `ceiling` when it is a valid rate (an operator's own
 * flat bound), else the flat $100. One rule for the gateway's endpoint and snapshot paths; the broker's own cautious figure (`BROKER_UNKNOWN_MODEL_RATES`) is kept apart until the owner decides to join them.
 */
export function unknownModelRate(dearestKnown?: number, ceiling?: number): number {
  if (validRate(dearestKnown)) return Math.ceil(dearestKnown * UNKNOWN_MODEL_CAUTION_FACTOR);
  return validRate(ceiling) ? ceiling : UNKNOWN_MODEL_FLAT_MICROS_PER_MTOK;
}

/** A rate scaled by exactly 1.5 (a whole number plus its half, rounded up), saturating at the largest safe integer instead of losing precision. */
export const cautionScale = (rate: number): number => (rate > Number.MAX_SAFE_INTEGER - Math.ceil(rate / 2) ? Number.MAX_SAFE_INTEGER : rate + Math.ceil(rate / 2));
/** The scale above would saturate: the rate is too large to count exactly, so the price needs an operator's eyes. */
export const cautionOverflows = (rate: number): boolean => rate > Number.MAX_SAFE_INTEGER - Math.ceil(rate / 2);

/**
 * What the broker's ledger charges a model no table prices, per million tokens: a cautious fixed price (a top-tier frontier model's list price; not the catalog's maximum). Never $0 (DEC 172/216).
 * Kept at its own figure ($15 in, $75 out) so the move to one vocabulary changes no charge; whether it joins the gateway's rule is the owner's call (pricing review P11).
 */
export const BROKER_UNKNOWN_MODEL_RATES: FullRatesMicrosPerMTok = Object.freeze({ input: 15_000_000, output: 75_000_000, cacheRead: 1_500_000, cacheWrite: 18_750_000 });

// ---- the rate book: one table keyed by provider and model

/** Where a rate came from: a price list, the gateway's own answer, an administrator's typed figure, or the unknown-model rule. */
export type RateBasis = "listed" | "gateway-reported" | "admin-typed" | "cautious";
export interface BookedRates { rates: RatesMicrosPerMTok; basis: RateBasis }

export interface RateBook {
  /** Adds a rate. A model booked twice (two rows that name one identity, such as a model's regional profiles) keeps the dearer rate class by class, so a count is never below either row. */
  set(provider: string, model: string, rates: RatesMicrosPerMTok, basis?: RateBasis): void;
  /** The booked rate of a model, or undefined when none is booked. */
  find(provider: string, model: string): BookedRates | undefined;
  /** The booked rate, or the unknown-model rule's (`basis: "cautious"`, 1.5 times the dearest rate booked for that provider, else the flat ceiling): never undefined, never $0. */
  rateFor(provider: string, model: string): BookedRates;
  readonly size: number;
}

const keyOf = (provider: PriceProvider, model: string): string => JSON.stringify([provider, normalizedModel(provider === "google-ai-studio" ? "gemini" : provider, model)]);
const pick = (a: number | undefined, b: number | undefined): number | undefined => (a === undefined ? b : b === undefined ? a : Math.max(a, b));

export function createRateBook(): RateBook {
  const entries = new Map<string, BookedRates>();
  const dearestOfProvider = new Map<PriceProvider, number>();
  const book: RateBook = {
    set(provider, model, rates, basis = "listed") {
      const name = priceProviderOf(provider);
      const key = keyOf(name, model);
      const held = entries.get(key);
      const cacheRead = pick(held?.rates.cacheRead, rates.cacheRead);
      const cacheWrite = pick(held?.rates.cacheWrite, rates.cacheWrite);
      const merged: RatesMicrosPerMTok = {
        input: Math.max(held?.rates.input ?? 0, rates.input), output: Math.max(held?.rates.output ?? 0, rates.output),
        ...(cacheRead === undefined ? {} : { cacheRead }), ...(cacheWrite === undefined ? {} : { cacheWrite }),
      };
      entries.set(key, { rates: merged, basis: held?.basis ?? basis });
      dearestOfProvider.set(name, Math.max(dearestOfProvider.get(name) ?? 0, merged.input, merged.output));
    },
    find: (provider, model) => entries.get(keyOf(priceProviderOf(provider), model)),
    rateFor(provider, model) {
      const found = book.find(provider, model);
      if (found !== undefined) return found;
      const rate = unknownModelRate(dearestOfProvider.get(priceProviderOf(provider)));
      return { rates: { input: rate, output: rate }, basis: "cautious" };
    },
    get size() { return entries.size; },
  };
  return book;
}

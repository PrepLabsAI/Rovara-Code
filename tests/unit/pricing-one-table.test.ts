// Pricing review PR 9 (P11, P13): one price vocabulary (`@preplabsai/rovara-gateway-client/pricing`) replaced the copies the broker, worker, model runtime, model gateway and model-egress contract each kept. This pins that
// every former copy resolves to the SAME whole micro-dollar rates and amounts: the old arithmetic is written out below (as it stood on mainline before the move) and compared against the shared module and against each
// place that now reads it, over every model the installed catalogs price.
import { describe, expect, it } from "vitest";
import { UNPRICED_CEILING_RATES, microsFor } from "../../packages/contracts/src/model-egress/cost.js";
import { catalogModelIds, listPricesPerMillion, rateQuoteCallMicros } from "../../packages/model-runtime/src/catalog.js";
import { catalogPriceOf, costMicrosOf, usdPerMillion } from "../../packages/broker/src/core/cost/price-table.js";
import { UNKNOWN_MODEL_PRICE } from "../../packages/broker/src/core-host/hosted-modules.js";
import { SETUP_CACHE_WRITE_FALLBACK_MULTIPLIER, priceRatesOf } from "../../packages/worker/src/model-price.js";
import { CAUTION_FACTOR, FLAT_CEILING_MICROS_PER_MTOK, UNKNOWN_LONG_FACTOR, UNKNOWN_READ_FACTOR, UNKNOWN_WRITE_FACTOR } from "../../packages/model-gateway/src/price-constants.js";
import { cautiousPrice } from "../../packages/model-gateway/src/price.js";
import { unknownPrice } from "../../packages/model-gateway/src/endpoint-prices.js";
import * as pricing from "../../packages/gateway-client/src/pricing.js";
import type { RateQuoteV1 } from "@agentx/contracts";

const MICROS = 1_000_000;
const TOKENS = [
  { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 },
  { input: 12_345, output: 6_789, cacheRead: 100_000, cacheWrite: 54_321 },
  { input: 250_000, output: 64_000, cacheRead: 3, cacheWrite: 99_999 },
];

describe("one price vocabulary, same rates as every former copy", () => {
  const priced = ["anthropic", "openai", "openrouter", "amazon-bedrock"].flatMap((provider) => catalogModelIds(provider).map((modelId) => ({ provider, modelId })));

  it("prices at least a few hundred catalog models (the comparison is not vacuous)", () => {
    expect(priced.length).toBeGreaterThan(200);
  });

  it("the broker's catalog price is the old Math.round(dollars x 1e6) for every model, and its dollar view round-trips", () => {
    for (const model of priced) {
      const listed = listPricesPerMillion(model);
      const price = catalogPriceOf(listed);
      if (listed === undefined || price === undefined) continue;
      expect(price.inputMicrosPerMillionTokens, model.modelId).toBe(Math.round(listed.input * MICROS));
      expect(price.outputMicrosPerMillionTokens, model.modelId).toBe(Math.round(listed.output * MICROS));
      if (listed.cacheRead > 0) expect(price.cacheReadMicrosPerMillionTokens).toBe(Math.round(listed.cacheRead * MICROS));
      if (listed.cacheWrite > 0) expect(price.cacheWriteMicrosPerMillionTokens).toBe(Math.round(listed.cacheWrite * MICROS));
      const back = usdPerMillion({ price, currency: "USD", origin: "catalog" })!;
      expect(back.input).toBe(price.inputMicrosPerMillionTokens / MICROS);
      expect(back.cacheWrite).toBe((price.cacheWriteMicrosPerMillionTokens ?? price.inputMicrosPerMillionTokens) / MICROS);
      for (const tokens of TOKENS) {
        const old = Math.round((tokens.input * price.inputMicrosPerMillionTokens + tokens.output * price.outputMicrosPerMillionTokens
          + tokens.cacheRead * (price.cacheReadMicrosPerMillionTokens ?? price.inputMicrosPerMillionTokens) + tokens.cacheWrite * (price.cacheWriteMicrosPerMillionTokens ?? price.inputMicrosPerMillionTokens)) / MICROS);
        expect(costMicrosOf(price, tokens), model.modelId).toBe(old);
      }
    }
  });

  it("the worker's filled-in rates are the old ones: a stated cache rate as given (0 included), a missing read at input, a missing write at twice input", () => {
    for (const model of priced) {
      const listed = listPricesPerMillion(model);
      if (listed === undefined) continue;
      const rates = priceRatesOf({ inputPerMTok: listed.input, outputPerMTok: listed.output });
      expect(rates, model.modelId).toEqual({ input: listed.input, output: listed.output, cacheRead: listed.input, cacheWrite: listed.input * 2 });
      expect(priceRatesOf({ inputPerMTok: listed.input, outputPerMTok: listed.output, cacheReadPerMTok: 0, cacheWritePerMTok: listed.cacheWrite }).cacheRead).toBe(0);
    }
    expect(SETUP_CACHE_WRITE_FALLBACK_MULTIPLIER).toBe(2);
  });

  it("the model runtime's quote amounts equal the old BigInt ceil-division, with at least one micro for any usage", () => {
    const quote = { base: { input: 3_000_000, output: 15_000_000, cacheRead: 300_000, cacheWrite5m: 3_750_000, cacheWrite1h: 6_000_000 }, longContext: [] } as unknown as RateQuoteV1;
    for (const tokens of TOKENS) {
      const rates = quote.base;
      const perMillion = BigInt(tokens.input) * BigInt(rates.input) + BigInt(tokens.output) * BigInt(rates.output) + BigInt(tokens.cacheRead) * BigInt(rates.cacheRead) + BigInt(tokens.cacheWrite) * BigInt(Math.max(rates.cacheWrite5m, rates.cacheWrite1h));
      const old = Number((perMillion + BigInt(MICROS - 1)) / BigInt(MICROS));
      const whole = tokens.input + tokens.cacheRead + tokens.cacheWrite;
      expect(rateQuoteCallMicros(quote, tokens)).toBe(old === 0 && whole + tokens.output > 0 ? 1 : old);
    }
  });

  it("the model-egress meter's amounts are the old rounded-up BigInt product, and its unpriced ceiling is the shared flat rate", () => {
    for (const [tokens, rate] of [[0, 0], [1, 1], [999_999, 3_000_000], [2_000_000, 100_000_000], [123_456_789, 15_000_000]] as const) {
      expect(microsFor(tokens, rate)).toBe(Number((BigInt(tokens) * BigInt(rate) + 999_999n) / 1_000_000n));
    }
    expect(() => microsFor(1.5, 1)).toThrow(RangeError);
    expect(() => microsFor(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)).toThrow(RangeError);
    // The egress contract is a copied contract (Cloud reads it too), so it keeps its own two definitions; this pins them to the shared ones.
    expect(UNPRICED_CEILING_RATES).toEqual({ inputMicrosPerMTok: pricing.UNKNOWN_MODEL_FLAT_MICROS_PER_MTOK, outputMicrosPerMTok: pricing.UNKNOWN_MODEL_FLAT_MICROS_PER_MTOK });
    for (const [tokens, rate] of [[0, 0], [1, 1], [999_999, 3_000_000], [123_456_789, 15_000_000]] as const) expect(microsFor(tokens, rate)).toBe(pricing.microsForTokens(tokens, rate));
  });

  it("one unknown-model rule: the gateway's names are the shared ones with their old values; the broker's cautious price keeps its old figures", () => {
    expect([CAUTION_FACTOR, FLAT_CEILING_MICROS_PER_MTOK, UNKNOWN_READ_FACTOR, UNKNOWN_WRITE_FACTOR, UNKNOWN_LONG_FACTOR]).toEqual([1.5, 100_000_000, 1, 2, 2]);
    expect(pricing.unknownModelRate()).toBe(100_000_000);
    expect(pricing.unknownModelRate(10_000_000)).toBe(15_000_000);
    expect(pricing.unknownModelRate(undefined, 7_000_000)).toBe(7_000_000);
    expect(pricing.unknownModelRate(undefined, 0)).toBe(100_000_000);
    expect(unknownPrice(undefined)).toEqual({ inputMicrosPerMTok: 100_000_000, outputMicrosPerMTok: 100_000_000, estimated: true });
    expect(unknownPrice(5_000_000)).toMatchObject({ inputMicrosPerMTok: 5_000_000, outputMicrosPerMTok: 5_000_000 });
    expect(UNKNOWN_MODEL_PRICE).toEqual({ inputMicrosPerMillionTokens: 15_000_000, outputMicrosPerMillionTokens: 75_000_000, cacheReadMicrosPerMillionTokens: 1_500_000, cacheWriteMicrosPerMillionTokens: 18_750_000 });
  });

  it("the gateway's cautious x1.5 is the old exact integer scale, saturating and flagging for review at the top", () => {
    const old = (n: number): number => (n > Number.MAX_SAFE_INTEGER - Math.ceil(n / 2) ? Number.MAX_SAFE_INTEGER : n + Math.ceil(n / 2));
    for (const rate of [1, 3, 1_000_001, 3_000_000, 999_999_999, Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER]) {
      expect(pricing.cautionScale(rate)).toBe(old(rate));
      expect(cautiousPrice({ inputMicrosPerMTok: rate, outputMicrosPerMTok: 3 }).inputMicrosPerMTok).toBe(old(rate));
    }
    expect(cautiousPrice({ inputMicrosPerMTok: Number.MAX_SAFE_INTEGER, outputMicrosPerMTok: 3 }).operatorReview).toBe(true);
    expect(cautiousPrice({ inputMicrosPerMTok: 3_000_000, outputMicrosPerMTok: 3 }).operatorReview).toBeUndefined();
  });

  it("the rate book is keyed by provider and model: every provider name in use maps to one provider, one entry per identity (dearer wins), unknown models take the unknown-model rule", () => {
    for (const [name, want] of [["amazon-bedrock", "bedrock"], ["bedrock_converse", "bedrock"], ["gemini", "google-ai-studio"], ["google", "google-ai-studio"], ["vertex_ai-language-models", "vertex"], ["azure-openai", "azure"], ["anthropic", "anthropic"], ["openai", "openai"], ["openrouter", "openrouter"], ["my-own-gateway", "other"]] as const) {
      expect(pricing.priceProviderOf(name), name).toBe(want);
    }
    const book = pricing.createRateBook();
    book.set("amazon-bedrock", "us.anthropic.claude-sonnet-4-5-20250929-v1:0", { input: 3_300_000, output: 16_500_000 });
    book.set("bedrock", "anthropic.claude-sonnet-4-5-20250929-v1:0", { input: 3_000_000, output: 15_000_000, cacheWrite: 3_750_000 });
    expect(book.size).toBe(1);
    expect(book.find("bedrock", "claude-sonnet-4-5")?.rates).toEqual({ input: 3_300_000, output: 16_500_000, cacheWrite: 3_750_000 });
    expect(book.find("anthropic", "claude-sonnet-4-5")).toBeUndefined();
    expect(book.rateFor("anthropic", "never-heard-of-it")).toEqual({ rates: { input: 100_000_000, output: 100_000_000 }, basis: "cautious" });
    expect(book.rateFor("bedrock", "never-heard-of-it").rates.input).toBe(Math.ceil(16_500_000 * 1.5));
  });
});

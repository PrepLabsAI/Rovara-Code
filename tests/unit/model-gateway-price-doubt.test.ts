import { beforeAll, expect, it } from "vitest";
import { denyNetwork } from "./model-gateway-no-network.js";
import { SnapshotPriceSource } from "../../packages/model-gateway/src/price-index.js";
import { resolvePrice } from "../../packages/model-gateway/src/price.js";
import { familyOf, familyHighest } from "../../packages/model-gateway/src/price-family.js";
import { conservativePrice, isPriceDoubt, PRICE_DOUBT_REASONS, refusalIn, STILL_REFUSED_REASONS } from "../../packages/model-gateway/src/price-doubt.js";
import { lowerPrice } from "../../packages/model-gateway/src/price-tiers.js";
import type { ResolvedPrice } from "../../packages/model-gateway/src/price.js";

beforeAll(denyNetwork);
const now = Date.UTC(2026, 11, 10);
const row = (model: string, input: number, output: number, extra: Record<string, unknown> = {}) => ({ provider: "anthropic", model, kind: "chat", inputMicrosPerMTok: input, outputMicrosPerMTok: output, cacheReadMicrosPerMTok: input / 10, cacheWrite5mMicrosPerMTok: input * 1.25, cacheWrite1hMicrosPerMTok: input * 2, ...extra });
async function source(entries: unknown[]) {
  const prices = new SnapshotPriceSource({ load: async () => ({ version: 3, sources: { litellm: { fetchedAt: now - 100, count: entries.length, entries } } }), save: async () => false } as never, { now: () => now, overrides: [] });
  await prices.reload();
  return prices;
}

it("familyOf folds the versions, sizes and dates of one line of models together, and names no family from digits alone", () => {
  expect(familyOf("anthropic", "claude-sonnet-5-5")).toBe(familyOf("anthropic", "claude-sonnet-4"));
  expect(familyOf("anthropic", "claude-sonnet-5-5")).not.toBe(familyOf("anthropic", "claude-opus-5"));
  expect(familyOf("anthropic", "claude-sonnet-5-5")).toBeDefined();
  expect(familyOf("openai", "5")).toBeUndefined();
});

it("familyHighest pools the dearest KNOWN row of the family and ignores other families, other providers and other kinds", async () => {
  const prices = await source([row("claude-sonnet-4", 3_000_000, 15_000_000), row("claude-sonnet-4-5", 4_000_000, 12_000_000), row("claude-opus-4", 15_000_000, 75_000_000), { ...row("claude-sonnet-3", 99_000_000, 99_000_000), kind: "embedding" }]);
  const high = await resolvePrice(prices, "anthropic", "claude-sonnet-4");
  expect(high.inputMicrosPerMTok).toBe(3_000_000);
  const found = prices.conservativeFor("anthropic", "claude-sonnet-9", "chat");
  expect(found).toMatchObject({ basis: "family_highest", price: { inputMicrosPerMTok: 4_000_000, outputMicrosPerMTok: 15_000_000, estimated: true, priceVersion: 3 } });
  expect(familyHighest([], "anthropic", "claude-sonnet-9", "chat")).toBeUndefined();
});

it("conservativeFor falls back to the provider's cautious maximum (x1.5) for a model with no family, and never prices an openrouter model", async () => {
  const prices = await source([row("claude-sonnet-4", 3_000_000, 15_000_000), row("claude-opus-4", 15_000_000, 75_000_000)]);
  const found = prices.conservativeFor("anthropic", "mystery-1", "chat");
  expect(found?.basis).toBe("provider_highest");
  expect(found!.price.inputMicrosPerMTok).toBe(15_000_000 * 1.5);
  expect(found!.price.outputMicrosPerMTok).toBe(75_000_000 * 1.5);
  expect(found!.price.estimated).toBe(true);
  expect(prices.conservativeFor("openrouter", "anything", "chat")).toBeUndefined();
  expect(prices.conservativeFor("nobody", "anything", "chat")).toBeUndefined();
});

const review: ResolvedPrice = { inputMicrosPerMTok: Number.MAX_SAFE_INTEGER, outputMicrosPerMTok: Number.MAX_SAFE_INTEGER, estimated: true, operatorReview: true };
const exact: ResolvedPrice = { inputMicrosPerMTok: 3_000_000, outputMicrosPerMTok: 15_000_000, estimated: false, knownTokenPrice: true };

it("conservativePrice leaves a known price, an openrouter model and a project's own endpoint rates alone", async () => {
  const prices = await source([row("claude-sonnet-4", 3_000_000, 15_000_000)]);
  expect(await conservativePrice(prices, "anthropic", "claude-sonnet-4", "chat", exact, undefined, { endpoint: false })).toEqual({ price: exact });
  expect(await conservativePrice(prices, "openrouter", "x", "chat", review, undefined, { endpoint: false })).toEqual({ price: review });
  expect(await conservativePrice(prices, "anthropic", "claude-sonnet-4", "chat", review, undefined, { endpoint: true })).toEqual({ price: review });
});

it("conservativePrice replaces a review-held price with the family's dearest known rate, else the flat ceiling, never the saturated amount", async () => {
  const prices = await source([row("claude-sonnet-4", 3_000_000, 15_000_000)]);
  const family = await conservativePrice(prices, "anthropic", "claude-sonnet-4-5", "chat", review, undefined, { endpoint: false });
  expect(family.charge).toBe("family_highest");
  expect(family.price).toMatchObject({ inputMicrosPerMTok: 3_000_000, outputMicrosPerMTok: 15_000_000, estimated: true });
  const flat = await conservativePrice(undefined, "anthropic", "claude-sonnet-4-5", "chat", review, undefined, { endpoint: false });
  expect(flat.charge).toBe("flat_ceiling");
  expect(flat.price.inputMicrosPerMTok).toBe(100_000_000);
  expect(flat.price.outputMicrosPerMTok).toBe(100_000_000);
  expect(flat.price.estimated).toBe(true);
  expect(flat.price.operatorReview).toBeUndefined();
});

it("conservativePrice treats a source that throws as one with nothing to say", async () => {
  const broken = { priceFor: () => undefined, conservativeFor: () => { throw new Error("unreadable"); } } as never;
  expect((await conservativePrice(broken, "anthropic", "x", "chat", review, undefined, { endpoint: false })).charge).toBe("flat_ceiling");
  // An estimate without review keeps its own (already cautious) price when the source has nothing.
  const estimate: ResolvedPrice = { inputMicrosPerMTok: 5_000_000, outputMicrosPerMTok: 7_000_000, estimated: true };
  expect(await conservativePrice(broken, "anthropic", "x", "chat", estimate, undefined, { endpoint: false })).toEqual({ price: estimate });
});

it("price doubt is an ALLOW-LIST: only the listed doubt reasons are logged, every other reason (and any new word) still refuses", () => {
  for (const reason of PRICE_DOUBT_REASONS) { expect(isPriceDoubt(reason)).toBe(true); expect(STILL_REFUSED_REASONS.has(reason)).toBe(false); }
  for (const reason of STILL_REFUSED_REASONS) expect(isPriceDoubt(reason)).toBe(false);
  for (const reason of ["token_expired", "snapshot_mismatch", "snapshot_version_mismatch", "price_basis_missing", "rate_above_ceiling", "cache_write_price_unknown", "price_estimated", "price_operator_review", "price_usage_estimated", "price_version_changed", "tariff_snapshot_changed", "rovara_signed_price_missing"]) expect(isPriceDoubt(reason), reason).toBe(true);
  for (const reason of ["company_mismatch", "model_mismatch", "provider_mismatch", "source_mismatch", "connection_changed", "receipts_unavailable", "settlement_unavailable", "input_unbounded", "media_unsupported", "image_unbounded", "signed_price_missing"]) expect(isPriceDoubt(reason), reason).toBe(false);
  // A reason nobody classified refuses.
  expect(isPriceDoubt("some_new_reason")).toBe(false);
  expect(refusalIn(["price_estimated", undefined, "source_mismatch", "input_unbounded"])).toBe("source_mismatch");
  expect(refusalIn(["price_estimated", "token_expired"])).toBeUndefined();
  expect(refusalIn(["price_estimated", "some_new_reason"])).toBe("some_new_reason");
});

it("no price doubt ever charges LESS than the price before D7: an unknown model keeps the provider's cautious maximum when its family is cheaper", async () => {
  // A cheap family (haiku-like) beside a dear model of the same provider: an unknown member of the cheap family used to be charged the provider maximum x1.5.
  const prices = await source([row("claude-haiku-4", 1_000_000, 5_000_000), row("claude-opus-4", 15_000_000, 75_000_000)]);
  const before = await resolvePrice(prices, "anthropic", "claude-haiku-9");
  expect(before).toMatchObject({ estimated: true, inputMicrosPerMTok: 22_500_000, outputMicrosPerMTok: 112_500_000 });
  const after = await conservativePrice(prices, "anthropic", "claude-haiku-9", "chat", before, undefined, { endpoint: false });
  expect(after.charge).toBe("family_highest");
  expect(after.price).toMatchObject({ estimated: true, inputMicrosPerMTok: 22_500_000, outputMicrosPerMTok: 112_500_000 });
  expect(lowerPrice(after.price, before)).toBe(false);
  // The family's rate is dearer than the provider's maximum x1.5 only when the family is the provider's dearest: then the family's rate is charged.
  const dear = await source([row("claude-opus-4", 15_000_000, 75_000_000), row("claude-haiku-4", 1_000_000, 5_000_000), row("claude-haiku-5", 40_000_000, 200_000_000)]);
  const beforeDear = await resolvePrice(dear, "anthropic", "claude-haiku-9");
  const afterDear = await conservativePrice(dear, "anthropic", "claude-haiku-9", "chat", beforeDear, undefined, { endpoint: false });
  expect(lowerPrice(afterDear.price, beforeDear)).toBe(false);
  expect(afterDear.price.inputMicrosPerMTok).toBeGreaterThanOrEqual(40_000_000);
});

it("for every price-doubt path the charged price is never lower than the price before, per rate and context band", async () => {
  const prices = await source([row("claude-haiku-4", 1_000_000, 5_000_000), row("claude-opus-4", 15_000_000, 75_000_000, { longContext: [{ aboveTokens: 200_000, inputMicrosPerMTok: 30_000_000, outputMicrosPerMTok: 112_500_000 }] })]);
  const known: ResolvedPrice = { inputMicrosPerMTok: 3_000_000, outputMicrosPerMTok: 15_000_000, estimated: false, knownTokenPrice: true };
  const derived: ResolvedPrice = { ...known, derived: [{ aboveTokens: 0, keys: ["cacheWrite1hMicrosPerMTok"] }] };
  const uncertain: ResolvedPrice = { ...known, uncertain: [{ aboveTokens: 0, keys: ["outputMicrosPerMTok"] }] };
  const sanityHeld: ResolvedPrice = { ...known, estimated: true };
  const unknownModel = await resolvePrice(prices, "anthropic", "claude-haiku-9");
  const unknownFamily = await resolvePrice(prices, "anthropic", "mystery-1");
  const noProvider = await resolvePrice(prices, "nobody", "x");
  const paths: Array<[string, string, ResolvedPrice]> = [
    ["known price (token_expired, snapshot_mismatch, snapshot_version_mismatch, price_version_changed, rate_above_ceiling)", "claude-haiku-4", known],
    ["derived band or cache-write rate (cache_write_price_unknown, price_basis_missing)", "claude-haiku-4", derived],
    ["uncertain rate (price_usage_estimated)", "claude-haiku-4", uncertain],
    ["sanity-held estimate with a known token price (price_estimated)", "claude-haiku-4", sanityHeld],
    ["unknown model in a cheap family (price_estimated)", "claude-haiku-9", unknownModel],
    ["unknown model with no family (price_estimated)", "mystery-1", unknownFamily],
    ["unknown provider (price_estimated)", "x", noProvider],
  ];
  for (const [label, model, before] of paths) {
    const provider = label.startsWith("unknown provider") ? "nobody" : "anthropic";
    const after = await conservativePrice(prices, provider, model, "chat", before, undefined, { endpoint: false });
    expect(lowerPrice(after.price, before), label).toBe(false);
  }
});

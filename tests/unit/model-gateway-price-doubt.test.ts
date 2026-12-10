import { beforeAll, expect, it } from "vitest";
import { denyNetwork } from "./model-gateway-no-network.js";
import { SnapshotPriceSource } from "../../packages/model-gateway/src/price-index.js";
import { resolvePrice } from "../../packages/model-gateway/src/price.js";
import { familyOf, familyHighest } from "../../packages/model-gateway/src/price-family.js";
import { conservativePrice, isPriceDoubt, refusalIn, STILL_REFUSED_REASONS } from "../../packages/model-gateway/src/price-doubt.js";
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

it("only the account and request-size checks still refuse; every price check is doubt", () => {
  for (const reason of STILL_REFUSED_REASONS) expect(isPriceDoubt(reason)).toBe(false);
  for (const reason of ["token_expired", "snapshot_mismatch", "snapshot_version_mismatch", "price_basis_missing", "rate_above_ceiling", "cache_write_price_unknown", "price_estimated", "price_operator_review", "rovara_signed_price_missing"]) expect(isPriceDoubt(reason)).toBe(true);
  expect(refusalIn(["price_estimated", undefined, "source_mismatch", "input_unbounded"])).toBe("source_mismatch");
  expect(refusalIn(["price_estimated", "token_expired"])).toBeUndefined();
});

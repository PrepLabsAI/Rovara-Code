// PRICE CHANGE (not a refactor), BEDROCK-GAP-1202: AWS bills Bedrock zai.glm-5 input at $1.20 per million; the gateway's feed (LiteLLM's row, AWS's list has none) said $1.00, so every customer call was
// under-charged by 1/6 of its input cost. The gateway now charges the larger of the feed's rate and the billed floor (src/price-billed-floors.ts). Pinned here: the corrected rate reaches every reader of the price
// (charge, hold estimate, quote basis), output and cache rates are untouched, a feed that already says more is never lowered, and a model with no feed row is not invented.
import { describe, expect, it } from "vitest";
import { SnapshotPriceSource } from "../../packages/model-gateway/src/price-index.js";
import { BILLED_RATE_FLOORS } from "../../packages/model-gateway/src/price-billed-floors.js";
import { estimateCall } from "../../packages/model-gateway/src/estimate.js";
import { usageCost } from "../../packages/model-gateway/src/estimate.js";
import type { PriceEntry } from "../../packages/model-gateway/src/price-snapshot.js";

const NOW = Date.UTC(2026, 11, 2);
const FEED = { provider: "bedrock", model: "zai.glm-5", kind: "chat", inputMicrosPerMTok: 1_000_000, outputMicrosPerMTok: 3_200_000, cacheReadMicrosPerMTok: 200_000, cacheWrite5mMicrosPerMTok: 1_250_000, cacheWrite1hMicrosPerMTok: 1_250_000 };
const LONG = { aboveTokens: 200_000, inputMicrosPerMTok: 2_000_000, outputMicrosPerMTok: 6_400_000, cacheReadMicrosPerMTok: 400_000, cacheWrite5mMicrosPerMTok: 2_500_000, cacheWrite1hMicrosPerMTok: 2_500_000 };

async function source(entries: Array<Record<string, unknown>>): Promise<SnapshotPriceSource> {
  const prices = new SnapshotPriceSource({ load: async () => ({ version: 3, sources: { litellm: { fetchedAt: NOW - 100, count: entries.length, entries: entries as unknown as PriceEntry[] } } }), save: async () => false }, { now: () => NOW });
  await prices.reload();
  return prices;
}
const usage = { input: 150_000, output: 100_000, cacheRead: 0, cacheWrite: 0 };

describe("zai.glm-5 input is counted at the AWS billed $1.20 per million", () => {
  it("the floor is the one the bill showed, with its source named", () => {
    const floor = BILLED_RATE_FLOORS.find((row) => row.provider === "bedrock" && row.model === "zai.glm-5");
    expect(floor).toMatchObject({ kind: "chat", inputMicrosPerMTok: 1_200_000, outputMicrosPerMTok: 3_200_000 });
    expect(floor?.source).toMatch(/AWS Bedrock billed rate/u);
  });

  it("a feed that says $1.00 is raised to $1.20 input for the price, the charge and the hold; output and cache rates stay", async () => {
    const prices = await source([{ ...FEED, longContext: [LONG] }]);
    const price = prices.priceFor("bedrock", "zai.glm-5")!;
    expect(price).toMatchObject({ inputMicrosPerMTok: 1_200_000, outputMicrosPerMTok: 3_200_000, cacheReadMicrosPerMTok: 200_000, cacheWrite5mMicrosPerMTok: 1_250_000 });
    // 150K input at $1.20 + 100K output at $3.20 = $0.50 (was $0.47): AWS billed exactly this.
    expect(usageCost(usage as never, price)).toBe(500_000);
    expect(estimateCall(150_000, 100_000, price, 0, true)).toBeGreaterThanOrEqual(500_000);
    const effective = prices.effectiveFor("bedrock", "zai.glm-5", "chat");
    expect(effective).toMatchObject({ inputMicrosPerMTok: 1_200_000, outputMicrosPerMTok: 3_200_000, estimated: false });
    expect(prices.correctionFor("bedrock", "zai.glm-5")).toMatchObject({ inputMicrosPerMTok: 1_200_000 });
    expect(prices.quoteBasis("bedrock", "zai.glm-5")).toBeDefined();
    // A long-context band keeps its own (higher) rates.
    expect(price.longContext?.[0]).toMatchObject({ inputMicrosPerMTok: 2_000_000, outputMicrosPerMTok: 6_400_000 });
  });

  it("a long-context rate is never left below the raised base rate", async () => {
    const prices = await source([{ ...FEED, longContext: [{ ...LONG, inputMicrosPerMTok: 1_100_000 }] }]);
    expect(prices.priceFor("bedrock", "zai.glm-5")?.longContext?.[0]?.inputMicrosPerMTok).toBe(1_200_000);
  });

  it("a feed that already says more is never lowered, and a model with no feed row is not invented", async () => {
    const dearer = await source([{ ...FEED, inputMicrosPerMTok: 1_500_000, outputMicrosPerMTok: 4_000_000 }]);
    expect(dearer.priceFor("bedrock", "zai.glm-5")).toMatchObject({ inputMicrosPerMTok: 1_500_000, outputMicrosPerMTok: 4_000_000 });
    const other = await source([{ ...FEED, model: "zai.glm-4.7" }]);
    expect(other.priceFor("bedrock", "zai.glm-5")).toBeUndefined();
    expect(other.priceFor("bedrock", "zai.glm-4.7")?.inputMicrosPerMTok).toBe(1_000_000);
  });
});

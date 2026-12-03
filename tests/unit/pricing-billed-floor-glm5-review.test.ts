// Review of pricing PR 9 (PRICING-CODE-B-1202-OPUS): the GLM-5 billed floor holds on the paths the first test did not walk. A daily refresh that brings a LOWER feed row is still charged at the floor (the floor
// is applied on every build of the book, not stored in the snapshot); a Region-group Bedrock id (`us.zai.glm-5`) is the same identity and gets the floor; the price the rate quote signs a run price from
// (`resolvePrice`) carries the floor, so the worker's ceiling and the gateway's charge agree; the stored snapshot itself is never rewritten (its version and hash stay the feed's).
import { describe, expect, it } from "vitest";
import { SnapshotPriceSource } from "../../packages/model-gateway/src/price-index.js";
import { resolvePrice } from "../../packages/model-gateway/src/price-sanity.js";
import type { PriceEntry, PriceSnapshot } from "../../packages/model-gateway/src/price-snapshot.js";

const NOW = Date.UTC(2026, 11, 2);
const FEED = { provider: "bedrock", model: "zai.glm-5", kind: "chat", inputMicrosPerMTok: 1_000_000, outputMicrosPerMTok: 3_200_000, cacheReadMicrosPerMTok: 200_000, cacheWrite5mMicrosPerMTok: 1_250_000, cacheWrite1hMicrosPerMTok: 1_250_000 };
const snapshot = (version: number, entries: Array<Record<string, unknown>>): PriceSnapshot => ({ version, sources: { litellm: { fetchedAt: NOW - 100, count: entries.length, entries: entries as unknown as PriceEntry[] } } }) as unknown as PriceSnapshot;

describe("GLM-5 billed floor: refresh, aliases and the run price", () => {
  it("a refresh that lowers the feed's input below the floor is still charged at $1.20; a raise above it is charged as fed", async () => {
    let current = snapshot(3, [FEED]);
    const prices = new SnapshotPriceSource({ load: async () => current, save: async () => false }, { now: () => NOW });
    await prices.reload();
    expect(prices.priceFor("bedrock", "zai.glm-5")?.inputMicrosPerMTok).toBe(1_200_000);
    current = snapshot(4, [{ ...FEED, inputMicrosPerMTok: 800_000, outputMicrosPerMTok: 3_000_000 }]);
    await prices.reload();
    expect(prices.priceFor("bedrock", "zai.glm-5")).toMatchObject({ inputMicrosPerMTok: 1_200_000, outputMicrosPerMTok: 3_200_000 });
    expect(prices.effectiveFor("bedrock", "zai.glm-5", "chat")).toMatchObject({ inputMicrosPerMTok: 1_200_000, priceVersion: 4 });
    current = snapshot(5, [{ ...FEED, inputMicrosPerMTok: 1_300_000 }]);
    await prices.reload();
    expect(prices.priceFor("bedrock", "zai.glm-5")?.inputMicrosPerMTok).toBe(1_300_000);
    // The snapshot the store holds is the feed's, untouched by the floor.
    expect((current.sources.litellm!.entries[0] as unknown as { inputMicrosPerMTok: number }).inputMicrosPerMTok).toBe(1_300_000);
  });

  it("a Region-group id and the price a run price is signed from both carry the floor", async () => {
    const current = snapshot(3, [FEED]);
    const prices = new SnapshotPriceSource({ load: async () => current, save: async () => false }, { now: () => NOW });
    await prices.reload();
    expect(prices.priceFor("bedrock", "us.zai.glm-5")?.inputMicrosPerMTok).toBe(1_200_000);
    const signed = await resolvePrice(prices, "bedrock", "zai.glm-5");
    expect(signed).toMatchObject({ inputMicrosPerMTok: 1_200_000, outputMicrosPerMTok: 3_200_000, estimated: false });
    expect(prices.quoteBasis("bedrock", "zai.glm-5")?.version).toBe(3);
  });

  it("no other Bedrock model is touched by the floor", async () => {
    const current = snapshot(3, [FEED, { ...FEED, model: "zai.glm-4.7", inputMicrosPerMTok: 600_000, outputMicrosPerMTok: 2_200_000 }]);
    const prices = new SnapshotPriceSource({ load: async () => current, save: async () => false }, { now: () => NOW });
    await prices.reload();
    expect(prices.priceFor("bedrock", "zai.glm-4.7")).toMatchObject({ inputMicrosPerMTok: 600_000, outputMicrosPerMTok: 2_200_000 });
  });
});

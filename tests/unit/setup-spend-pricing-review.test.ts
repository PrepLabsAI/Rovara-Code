// Setup spend pricing: Opus money review (2cea25029), what is left of it. The run it replayed (about 40 calls settled at about $0.96, the 429 retries) went with the old setup run; the routed laptop price keeping the catalog's cache rates stays.
import { describe, expect, it } from "vitest";
import { listPricesPerMillion } from "../../packages/model-runtime/src/catalog.js";
import { routeUsageIdentity } from "../../packages/model-runtime/src/index.js";
import { setupModelPrice } from "../../packages/worker/src/model-price.js";

describe("Opus review: the routed laptop price keeps the catalog's cache rates", () => {
  it("a routed model whose catalog lists cache rates is priced at them (not at the read = input, write = 2 x input fallback)", () => {
    const route = { alias: "claude-sonnet-4-6", api: "anthropic-messages", catalog: "claude-sonnet-4-6" } as const;
    const listed = listPricesPerMillion(routeUsageIdentity(route));
    expect(listed).toBeDefined();
    expect(listed!.cacheRead).toBeGreaterThan(0);
    expect(listed!.cacheWrite).toBeGreaterThan(0);
    const price = setupModelPrice({ provider: "rovara-route", modelId: route.alias }, route);
    expect(price).toEqual({ inputPerMTok: listed!.input, outputPerMTok: listed!.output, cacheReadPerMTok: listed!.cacheRead, cacheWritePerMTok: listed!.cacheWrite });
  });
});

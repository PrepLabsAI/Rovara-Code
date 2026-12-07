// The price a pattern is shown at is the start estimate of a task run under that setup, to the cent (C-SETUP, owner decision D12): both come from the same estimate function over the same stage identities.
import { describe, expect, it } from "vitest";
import { SETUP_PATTERNS, STAGE_IDS, patternStageModels, type ModelIdentifier, type OrgId, type SetupSlots } from "@agentx/contracts";
import { PATTERN_PRICE_FILES, patternEstimateStages, patternPrices, startEstimates } from "../../packages/broker/src/core/cost/start-estimates.js";
import { requestFilesNamed } from "../../packages/broker/src/core/cost/plan-pricing.js";
import { identityOfQuote } from "../../packages/broker/src/core-host/start-estimates.js";
import type { StageIdentity } from "../../packages/broker/src/core/cost/estimate-service.js";
import { MINI, SOL, TERRA, key } from "../support/model-setup-world.js";

const orgId = "org_corehost00000000000a" as OrgId;
const asOf = "2026-12-07T12:00:00.000Z";
const av = <T>(value: T) => ({ state: "available" as const, value });
const un = { state: "unavailable" as const, reason: "not_measured" as const };
const store: Parameters<typeof startEstimates>[0]["store"] = { query: async () => ({ items: [] }) };
/** Two invented rates: the dear model costs ten times the cheap one (per million tokens, in micro-dollars). */
const RATES: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }> = {
  [key(SOL)]: { input: 5_000_000, output: 25_000_000, cacheRead: 500_000, cacheWrite: 6_250_000 },
  [key(TERRA)]: { input: 500_000, output: 2_500_000, cacheRead: 50_000, cacheWrite: 625_000 },
};
const identityOf = (model: ModelIdentifier): StageIdentity | undefined => {
  const rates = RATES[key(model)];
  return rates === undefined ? undefined : { model: av(model), source: un, price: un, rates };
};
const slots: SetupSlots = { strong: SOL, fast: TERRA };
const namingFiles = (count: number): string => `Change ${Array.from({ length: count }, (_, i) => `src/part${String(i)}.ts`).join(", ")}`;
const context = (pattern: (typeof SETUP_PATTERNS)[number]) => ({
  policyRevision: "1", stages: patternEstimateStages(patternStageModels(pattern, slots), identityOf), limits: [], initialHoldCeilingMicros: 5_000_000,
});

describe("a pattern's price is the start estimate of a task under that setup", () => {
  it("the request used for a standard change names the files the price counts", () => {
    expect(requestFilesNamed(namingFiles(PATTERN_PRICE_FILES.small))).toBe(PATTERN_PRICE_FILES.small);
    expect(requestFilesNamed(namingFiles(PATTERN_PRICE_FILES.standard))).toBe(PATTERN_PRICE_FILES.standard);
  });

  it("for every pattern, the shown small and standard prices equal the Quick start estimate of a request naming that many files (typical and up-to, to the micro-dollar)", async () => {
    const prices = await patternPrices({ store }, { orgId, slots, identityOf });
    expect(prices.map((price) => price.pattern)).toEqual([...SETUP_PATTERNS]);
    for (const price of prices) {
      for (const size of ["small", "standard"] as const) {
        const quote = await startEstimates({ store }, { orgId, project: "web", request: { quoteVersion: 2, inputText: namingFiles(PATTERN_PRICE_FILES[size]) }, asOf, context: context(price.pattern) });
        const quick = quote.options[0];
        expect(quick.path).toBe("QUICK");
        expect(quick.range, `${price.pattern} ${size}`).toEqual(av({ lowMicros: price[size].typicalMicros, highMicros: price[size].upToMicros }));
      }
      expect(price.priced).toBe(true);
      expect(price.basis).toBe("default");
    }
  });

  // The Start estimate of a project whose "test the tests" setting is Auto (the default) or Always puts that check's extra builder turn into the "up to" (`mutationCheck`, core-host/start-estimates.ts). The pattern price is meant to
  // be that same figure, so a project on the default shows a pattern price that is LOWER than the Start estimate it is supposed to equal. `patternPrices` takes no `mutationCheck`; remove `.fails` when it does and the page reads the setting.
  it.fails("BUG: with 'test the tests' on (the default) a pattern's up-to price equals the Quick start estimate's up-to, not less", async () => {
    const prices = await patternPrices({ store }, { orgId, slots, identityOf });
    for (const price of prices) {
      const quote = await startEstimates({ store }, { orgId, project: "web", request: { quoteVersion: 2, inputText: namingFiles(PATTERN_PRICE_FILES.standard) }, asOf, context: { ...context(price.pattern), mutationCheck: true } });
      expect(quote.options[0].range, price.pattern).toEqual(av({ lowMicros: price.standard.typicalMicros, highMicros: price.standard.upToMicros }));
    }
  });

  it("the patterns order by what they spend: Lowest cost is the cheapest, Highest assurance the dearest, Balanced between", async () => {
    const by: Record<string, number> = Object.fromEntries((await patternPrices({ store }, { orgId, slots, identityOf })).map((price) => [price.pattern, price.standard.typicalMicros]));
    expect(by["lowest_cost"]!).toBeLessThan(by["balanced"]!);
    expect(by["balanced"]!).toBeLessThan(by["highest_assurance"]!);
  });

  it("one model in both slots makes the three patterns cost the same", async () => {
    const one = await patternPrices({ store }, { orgId, slots: { strong: SOL, fast: SOL }, identityOf });
    expect(new Set(one.map((price) => price.standard.typicalMicros)).size).toBe(1);
  });

  it("a model with no known rate is counted at the cautious rate and the price says it is not fully priced; it never throws", async () => {
    const prices = await patternPrices({ store }, { orgId, slots: { strong: SOL, fast: MINI }, identityOf });
    const lowest = prices.find((price) => price.pattern === "lowest_cost")!;
    expect(lowest.priced).toBe(false);
    expect(lowest.standard.typicalMicros).toBeGreaterThan(0);
  });

  it("the stages carry every model stage, each on the model its slot gives it, and the optional stages carry none", () => {
    const stages = patternEstimateStages(patternStageModels("balanced", slots), identityOf);
    for (const stage of STAGE_IDS) expect(stages[stage]?.model).toEqual(av(patternStageModels("balanced", slots)[stage]));
    expect(stages["designReview"]?.model).toEqual(un);
  });

  it("identityOfQuote turns a quoted model into the stage identity the hosted start estimate prices: its model, source, price reference and rates", () => {
    const quote = { model: SOL, source: { kind: "own_key" }, ref: "ref-1", rates: RATES[key(SOL)], expiresAt: asOf } as never;
    expect(identityOfQuote(quote)).toEqual({ model: av(SOL), source: av({ kind: "own_key" }), price: av("ref-1"), rates: RATES[key(SOL)] });
  });
});

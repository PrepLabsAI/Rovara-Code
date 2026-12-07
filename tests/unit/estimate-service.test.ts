import { describe, expect, it } from "vitest";
import { estimateTask } from "../../packages/broker/src/core/cost/estimate-service.js";
import { runEstimateOf } from "../../packages/broker/src/core/cost/estimate.js";
import { startEstimates } from "../../packages/broker/src/core/cost/start-estimates.js";
import { CAUTIOUS_RATES, SMALLEST_PLAN, defaultProfiles, planSizeFrom, profileCostMicros, startSizeOf } from "../../packages/broker/src/core/cost/token-profile.js";
import { finish, nextJob, plannedStructured, taskOf, world, BASE } from "../support/design-review-flow-world.js";
import { planDocument } from "../support/plan-documents.js";
import { SONNET_RATES, pricedStage, sonnetStages } from "../support/estimate-stages.js";

// A cheap model (about a tenth of Sonnet) and a dear one (five times Sonnet), by provider and model.
const CHEAP = { input: 300_000, output: 1_500_000, cacheRead: 30_000, cacheWrite: 375_000 };
const DEAR = { input: 15_000_000, output: 75_000_000, cacheRead: 1_500_000, cacheWrite: 18_750_000 };
const range = (e: { typicalMicros: number; upToMicros: number }) => [e.typicalMicros, e.upToMicros];

describe("the estimate service", () => {
  it("estimates differ by provider and model: the same task costs what its tokens cost at each model's own rates", () => {
    const cheap = estimateTask({ path: "FULL", stages: sonnetStages("small-model", CHEAP, "openrouter") });
    const sonnet = estimateTask({ path: "FULL", stages: sonnetStages() });
    const dear = estimateTask({ path: "FULL", stages: sonnetStages("frontier-model", DEAR, "openai") });
    expect(cheap.typicalMicros).toBeLessThan(sonnet.typicalMicros);
    expect(sonnet.typicalMicros).toBeLessThan(dear.typicalMicros);
    expect(cheap.upToMicros * 5).toBeLessThan(dear.upToMicros);
    // The identity follows: every stage names the model it was priced at.
    expect(cheap.stages.find((s) => s.stage === "build")?.model).toEqual({ state: "available", value: { provider: "openrouter", modelId: "small-model" } });
    expect(dear.modelPriced).toBe(true);
  });

  it("the static budgets are per unit of plan size, not one flat figure: a ten-file plan costs more than a one-file plan, stage by stage", () => {
    const small = estimateTask({ path: "FULL", scope: "rest", stages: sonnetStages(), size: planSizeFrom({ files: 1, workItems: 1, checks: 1 }) });
    const big = estimateTask({ path: "FULL", scope: "rest", stages: sonnetStages(), size: planSizeFrom({ files: 10, workItems: 6, checks: 4 }) });
    expect(big.typicalMicros).toBeGreaterThan(small.typicalMicros * 3);
    expect(big.upToMicros).toBeGreaterThan(small.upToMicros * 3);
    for (const stage of ["build", "test", "review"] as const) expect(big.stages.find((s) => s.stage === stage)!.upToMicros).toBeGreaterThan(small.stages.find((s) => s.stage === stage)!.upToMicros);
    // The planning stages are sized by the files the request names, nothing else.
    const named = (files: number) => estimateTask({ path: "FULL", scope: "planning", stages: sonnetStages(), size: startSizeOf(files) });
    expect(named(8).upToMicros).toBeGreaterThan(named(1).upToMicros * 2);
    // A one-file, one-item, one-check Full task on Sonnet lands in the band real small tasks cost ($0.27 to $0.82 whole), not at the old $4 default.
    const whole = estimateTask({ path: "FULL", stages: sonnetStages(), size: SMALLEST_PLAN });
    expect(whole.typicalMicros).toBeGreaterThan(270_000);
    expect(whole.typicalMicros).toBeLessThan(820_000);
  });

  it("a model switch changes the estimate at once, and different models per stage simply sum", () => {
    const stages = sonnetStages();
    const before = estimateTask({ path: "QUICK", stages });
    const planOnDear = { ...stages, understand: pricedStage("big", DEAR), plan: pricedStage("big", DEAR), plan_check: pricedStage("big", DEAR) };
    const after = estimateTask({ path: "QUICK", stages: planOnDear });
    const plan = (e: typeof before) => e.stages.find((s) => s.stage === "plan")!;
    expect(plan(after).typicalMicros).toBeGreaterThan(plan(before).typicalMicros * 4);
    for (const stage of ["build", "test", "review"] as const) expect(after.stages.find((s) => s.stage === stage)).toEqual(before.stages.find((s) => s.stage === stage));
    expect(after.typicalMicros).toBe(after.stages.filter((s) => s.included).reduce((n, s) => n + s.typicalMicros, 0));
    // Three models in one group name no single one.
    expect(estimateTask({ path: "QUICK", stages: { ...stages, plan: pricedStage("other", SONNET_RATES) } }).stages.find((s) => s.stage === "plan")?.model).toEqual({ state: "unavailable", reason: "not_measured" });
  });

  it("a stage with no rate is counted at the cautious rate and says so; it is never unavailable and never cheap", () => {
    const unpriced = estimateTask({ path: "QUICK", stages: {} });
    expect(unpriced.modelPriced).toBe(false);
    for (const stage of unpriced.stages.filter((s) => !s.optional)) expect(stage.price).toEqual({ state: "unavailable", reason: "missing_price" });
    expect(unpriced.typicalMicros).toBeGreaterThan(estimateTask({ path: "QUICK", stages: sonnetStages() }).typicalMicros * 4);
    // One unpriced stage among priced ones is the only stage that says so.
    const partly = estimateTask({ path: "QUICK", stages: { ...sonnetStages(), build: { model: { state: "available", value: { provider: "x", modelId: "unlisted" } }, source: { state: "unavailable", reason: "not_measured" }, price: { state: "unavailable", reason: "missing_price" } } } });
    expect(partly.stages.filter((s) => !s.optional && !s.priced).map((s) => s.stage)).toEqual(["build", "test"]);
    expect(partly.modelPriced).toBe(false);
  });

  it("every figure is whole cents rounded up, and up to is never below typical", () => {
    for (const path of ["QUICK", "FULL", "TASK", "AGENT"] as const) {
      const e = estimateTask({ path, stages: sonnetStages("m", { input: 1_234_567, output: 7_654_321, cacheRead: 99_999, cacheWrite: 333_333 }) });
      for (const s of e.stages) {
        expect(s.typicalMicros % 10_000).toBe(0);
        expect(s.upToMicros % 10_000).toBe(0);
        expect(s.upToMicros).toBeGreaterThanOrEqual(s.typicalMicros);
      }
    }
  });

  it("a very long request is priced at the dearer long-context rate", () => {
    const profile = { calls: 1, input: 0, output: 1000, cacheRead: 300_000, cacheWrite: 0 };
    const flat = profileCostMicros(profile, SONNET_RATES);
    const banded = profileCostMicros(profile, { ...SONNET_RATES, longContext: [{ aboveInputTokens: 200_000, rates: { ...SONNET_RATES, cacheRead: 600_000 } }] });
    expect(banded).toBeGreaterThan(flat);
    expect(profileCostMicros({ ...profile, cacheRead: 100_000 }, { ...SONNET_RATES, longContext: [{ aboveInputTokens: 200_000, rates: { ...SONNET_RATES, cacheRead: 600_000 } }] })).toBe(profileCostMicros({ ...profile, cacheRead: 100_000 }, SONNET_RATES));
  });

  it("ticking optional work adds a number for each; the stage list never blanks the estimate", () => {
    const plain = estimateTask({ path: "FULL", stages: sonnetStages() });
    const ticked = estimateTask({ path: "FULL", stages: sonnetStages(), options: { designReview: true, secondReview: true, eval: true } });
    expect(ticked.typicalMicros).toBeGreaterThan(plain.typicalMicros);
    expect(ticked.stages.filter((s) => s.optional && s.included).map((s) => s.stage)).toEqual(["designReview", "secondReview", "eval"]);
    // They are counted at the cautious rate until their model is named, and say so.
    expect(ticked.modelPriced).toBe(false);
    expect(ticked.stages.find((s) => s.stage === "eval")?.typicalMicros).toBe(Math.ceil(profileCostMicros({ calls: 6, input: 24_000, output: 7_200, cacheRead: 240_000, cacheWrite: 24_000 }, CAUTIOUS_RATES) / 10_000) * 10_000);
  });

  it("the default profile of every path has typical at or below up to, stage by stage", () => {
    for (const path of ["QUICK", "FULL", "TASK", "AGENT"] as const) {
      for (const profile of Object.values(defaultProfiles(path))) expect(profile.typical.calls).toBeLessThanOrEqual(profile.upTo.calls);
    }
  });

  it("the plan carries the same figures the start box quotes: the typical and up-to dollars of the same call", async () => {
    const quote = await startEstimates({ store: { query: async () => ({ items: [] }) } }, { orgId: "org_corehost00000000000a", project: "web", request: { quoteVersion: 2 }, asOf: "2026-12-02T12:00:00.000Z", context: { policyRevision: "1", stages: sonnetStages(), limits: [] } });
    for (const q of quote.options) {
      // A Full task's Start prices its planning alone; a Quick task's is the whole run.
      const plan = runEstimateOf(estimateTask({ path: q.path, scope: q.path === "FULL" ? "planning" : "all", size: startSizeOf(1), stages: sonnetStages() }));
      expect(q.range).toEqual({ state: "available", value: { lowMicros: Math.round(plan.lowUsd * 1e6), highMicros: Math.round(plan.highUsd * 1e6) } });
    }
    expect(range(estimateTask({ path: "QUICK", stages: sonnetStages(), size: startSizeOf(1) }))).toEqual([610_000, 1_660_000]);
  });
});

describe("two screens agree: the start box and the task's plan", () => {
  it("the plan's estimate written by the flow equals the figure the start box quoted when the task began", async () => {
    const w = await world({ mode: "never", quote: true });
    const prepare = await nextJob(w);
    await finish(w, prepare.operation, { kind: "prepared", base: [{ repositoryId: "demo", baseCommitSha: BASE }] });
    const understand = await nextJob(w);
    await finish(w, understand.operation, { kind: "understood", assessment: { kind: "ready", path: "QUICK", restatement: "Add refunds.", assumptions: [], design: { needed: true, reasons: ["money"], note: "Money" } } });
    const planning = await nextJob(w);
    await finish(w, planning.operation, plannedStructured(w, planning.operation, planDocument({ claims: [{ id: "1", text: "x" }] }), 1));
    const stored = await taskOf(w) as unknown as { runEstimate: { lowUsd: number; highUsd: number; basis: string }; startComparison: { selectedPath: string; options: Array<{ path: string; range: { value: { lowMicros: number; highMicros: number } } }> } };
    const quoted = stored.startComparison.options.find((option) => option.path === stored.startComparison.selectedPath)!;
    expect(stored.runEstimate.basis).toBe("default");
    expect(Math.round(stored.runEstimate.lowUsd * 1e6)).toBe(quoted.range.value.lowMicros);
    expect(Math.round(stored.runEstimate.highUsd * 1e6)).toBe(quoted.range.value.highMicros);
  });
});

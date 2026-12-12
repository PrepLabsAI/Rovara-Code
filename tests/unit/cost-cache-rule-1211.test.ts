// The estimate's one cache rule (G1206-277, rows 119 and 172): a model with no prompt cache is priced with its cached share folded into plain input at full price; a model with one keeps the discount. Only Claude has a cache
// (Anthropic key or Bedrock InvokeModel), and OpenAI and OpenRouter, which cache on their own and report cached tokens; Bedrock Converse models get none from us.
import { describe, expect, it } from "vitest";
import { estimateTask } from "../../packages/broker/src/core/cost/estimate-service.js";
import { modelHasPromptCache } from "@agentx/contracts";
import { CALL_MIX, defaultProfiles, pricedFor, profileCostMicros } from "../../packages/broker/src/core/cost/token-profile.js";
import { planningScale } from "../../packages/broker/src/core/cost/plan-pricing.js";
import { SONNET_RATES, sonnetStages } from "../support/estimate-stages.js";

const CLAUDE = { provider: "anthropic", modelId: "claude-sonnet-4-6" };
const BEDROCK_CLAUDE = { provider: "amazon-bedrock", modelId: "us.anthropic.claude-sonnet-4-6" };
const NOVA = { provider: "amazon-bedrock", modelId: "us.amazon.nova-pro-v1:0" };
const GPT = { provider: "openai", modelId: "gpt-5.2" };
const ROUTED_CLAUDE = { provider: "openrouter", modelId: "anthropic/claude-sonnet-4-6" };
const ROUTED_OTHER = { provider: "openrouter", modelId: "moonshotai/kimi-k2" };
const BEDROCK_KIMI = { provider: "amazon-bedrock", modelId: "moonshot.kimi-k2-thinking" };
const call = { calls: 1, input: CALL_MIX.input, output: 1_200, cacheRead: CALL_MIX.cacheRead, cacheWrite: CALL_MIX.cacheWrite };

describe("which models have a prompt cache", () => {
  it("Claude on the Anthropic key or Bedrock InvokeModel does, and so does every OpenAI and OpenRouter model", () => {
    expect([CLAUDE, BEDROCK_CLAUDE, GPT, ROUTED_CLAUDE, ROUTED_OTHER].map(modelHasPromptCache)).toEqual([true, true, true, true, true]);
  });
  it("a non-Claude model on Bedrock gets no cache from us", () => {
    expect([NOVA, BEDROCK_KIMI].map(modelHasPromptCache)).toEqual([false, false]);
  });
});

describe("a non-cache model is priced as plain input", () => {
  it("folds the cached share into input at the full input price, with no cache read or write left", () => {
    expect(pricedFor(call, NOVA)).toEqual({ calls: 1, input: 48_000, output: 1_200, cacheRead: 0, cacheWrite: 0 });
    expect(profileCostMicros(pricedFor(call, NOVA), SONNET_RATES)).toBe(Math.ceil((48_000 * SONNET_RATES.input + 1_200 * SONNET_RATES.output) / 1e6));
  });
  it("costs more than the same call at a cached model's rates, so the estimate no longer hides the cache that is not there", () => {
    expect(profileCostMicros(pricedFor(call, NOVA), SONNET_RATES)).toBeGreaterThan(profileCostMicros(pricedFor(call, CLAUDE), SONNET_RATES));
  });
  it("prices a stage whose model has no cache at plain input, and a Claude stage with the discount", () => {
    const plain = estimateTask({ path: "QUICK", stages: sonnetStages(NOVA.modelId, SONNET_RATES, NOVA.provider) });
    const cached = estimateTask({ path: "QUICK", stages: sonnetStages(CLAUDE.modelId, SONNET_RATES, CLAUDE.provider) });
    expect(plain.typicalMicros).toBeGreaterThan(cached.typicalMicros);
    const expected = Object.values(defaultProfiles("QUICK")).reduce((sum, stage) => sum + profileCostMicros(pricedFor(stage.typical, NOVA), SONNET_RATES), 0);
    // The estimate rounds each stage up to a cent: the sum of the exact figures is never above it.
    expect(plain.typicalMicros).toBeGreaterThanOrEqual(expected);
  });
  it("a fallback model uses its own rule: a stage on a non-cache model folds while the others keep the discount", () => {
    const mixed = estimateTask({ path: "QUICK", stages: { ...sonnetStages(), build: sonnetStages(NOVA.modelId, SONNET_RATES, NOVA.provider)["build"]! } });
    const all = estimateTask({ path: "QUICK", stages: sonnetStages() });
    const build = (e: typeof mixed) => e.stages.find((s) => s.stage === "build")!.typicalMicros;
    expect(build(mixed)).toBeGreaterThan(build(all));
    expect(mixed.stages.find((s) => s.stage === "plan")!.typicalMicros).toBe(all.stages.find((s) => s.stage === "plan")!.typicalMicros);
  });
});

describe("a Claude, OpenAI or OpenRouter model still gets the cache discount", () => {
  it("keeps the profile as it is, for a Claude model (either route), an OpenAI or OpenRouter model, and for a stage whose model is not named", () => {
    expect(pricedFor(call, CLAUDE)).toBe(call);
    expect(pricedFor(call, BEDROCK_CLAUDE)).toBe(call);
    expect(pricedFor(call, GPT)).toBe(call);
    expect(pricedFor(call, ROUTED_OTHER)).toBe(call);
    expect(pricedFor(call, undefined)).toBe(call);
    expect(profileCostMicros(call, SONNET_RATES)).toBe(Math.ceil((4_000 * SONNET_RATES.input + 1_200 * SONNET_RATES.output + 40_000 * SONNET_RATES.cacheRead + 4_000 * SONNET_RATES.cacheWrite) / 1e6));
  });
});

describe("the planning scale compares a non-cache planner with a budget priced the same way", () => {
  it("a planner that used exactly its (folded) budget does not scale the rest of the task up", () => {
    const budget = defaultProfiles("FULL");
    const used = { plan: pricedFor(budget.plan.typical, NOVA) };
    expect(planningScale("FULL", 1, used, NOVA)).toBeCloseTo(1, 1);
    // Without the model the same plain-input use reads as several times the cached budget.
    expect(planningScale("FULL", 1, used)).toBeGreaterThan(1.5);
  });
});

describe("an OpenAI model keeps its cache discount in the estimate", () => {
  it("prices an OpenAI stage like a Claude stage on the same rates, and under the same call on a model with no cache", () => {
    const openai = estimateTask({ path: "QUICK", stages: sonnetStages(GPT.modelId, SONNET_RATES, GPT.provider) });
    const claude = estimateTask({ path: "QUICK", stages: sonnetStages(CLAUDE.modelId, SONNET_RATES, CLAUDE.provider) });
    const nova = estimateTask({ path: "QUICK", stages: sonnetStages(NOVA.modelId, SONNET_RATES, NOVA.provider) });
    expect(openai.typicalMicros).toBe(claude.typicalMicros);
    expect(openai.typicalMicros).toBeLessThan(nova.typicalMicros);
  });
});

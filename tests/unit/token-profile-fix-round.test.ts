// G1206-277: the start estimate said "up to $1.10" for a one-line change that cost $1.29. Two causes in the default budgets: every call was counted at one flat 1,200 output tokens (a plan, a diff and a review write
// several times that, and a reasoning model also writes the thinking it is billed for), and "up to" held no review-fix round (a review finds something, the builder fixes it, the checks and the review run again).
import { describe, expect, it } from "vitest";
import { estimateTask } from "../../packages/broker/src/core/cost/estimate-service.js";
import { CALL_OUTPUT_TOKENS, CALL_STAGES, defaultProfiles, profileCostMicros, type CallStage, type ProfilePath } from "../../packages/broker/src/core/cost/token-profile.js";
import { SONNET_RATES, sonnetStages } from "../support/estimate-stages.js";

const costOf = (stage: CallStage, calls: number): number => {
  // One call of the stage at its own output size, priced at Sonnet's rates, the way the profile prices it.
  const call = { calls: 1, input: 4_000, output: CALL_OUTPUT_TOKENS[stage], cacheRead: 40_000, cacheWrite: 4_000 };
  return Math.ceil(profileCostMicros(call, SONNET_RATES) * calls);
};

describe("the default token budgets", () => {
  it("count each stage's own output, not one flat figure: the plan and the build write more than a pull request description or a plain check", () => {
    // The TASK path has whole-number calls, so a stage's output is exactly its calls times its own figure.
    const profiles = defaultProfiles("TASK");
    for (const stage of CALL_STAGES) {
      if (profiles[stage].upTo.calls === 0) continue;
      expect(profiles[stage].upTo.output).toBe(profiles[stage].upTo.calls * CALL_OUTPUT_TOKENS[stage]);
      expect(profiles[stage].typical.output).toBe(profiles[stage].typical.calls * CALL_OUTPUT_TOKENS[stage]);
    }
    expect(CALL_OUTPUT_TOKENS.plan).toBeGreaterThan(CALL_OUTPUT_TOKENS.build);
    expect(CALL_OUTPUT_TOKENS.build).toBeGreaterThan(CALL_OUTPUT_TOKENS.pull_request);
    expect(CALL_OUTPUT_TOKENS.pull_request).toBeGreaterThan(CALL_OUTPUT_TOKENS.checks);
    // The old flat figure was 1,200 for every call: the plan and the build are now above it, and the cheapest calls below it.
    expect(CALL_OUTPUT_TOKENS.build).toBeGreaterThan(1_200);
    expect(CALL_OUTPUT_TOKENS.plan).toBeGreaterThan(1_200);
    expect(CALL_OUTPUT_TOKENS.checks).toBeLessThan(1_200);
  });

  it.each(["QUICK", "FULL", "TASK"] as const)("%s: the typical task is not raised by a fix round, and the up-to range holds one (a build call and a review call more, and half a checks call)", (path: ProfilePath) => {
    const profiles = defaultProfiles(path);
    // A task that ran the typical calls plus one review-fix round: one more builder call, one more review call and half a checks call.
    const typicalCalls = (stage: CallStage) => profiles[stage].typical.calls;
    const withFixRound = CALL_STAGES.reduce((sum, stage) => sum + costOf(stage, typicalCalls(stage)), 0) + costOf("build", 1) + costOf("code_review", 1) + costOf("checks", 0.5);
    const upTo = estimateTask({ path, stages: sonnetStages() }).upToMicros;
    expect(upTo).toBeGreaterThanOrEqual(withFixRound);
    // ... while the typical figure is the median task, which has no fix round.
    const typical = estimateTask({ path, stages: sonnetStages() }).typicalMicros;
    expect(typical).toBeLessThan(withFixRound);
  });

  it("a one-line change that needed a review-fix round, on a model that thinks, is inside the Quick range", () => {
    // The 12-06 task: one file, one work item, one check; a build that thought for a long time (2x the build output) plus one fix round with a review each time.
    const profiles = defaultProfiles("QUICK");
    const heavy = (stage: CallStage, calls: number, factor: number) => Math.ceil(profileCostMicros({ calls: 1, input: 4_000, output: CALL_OUTPUT_TOKENS[stage] * factor, cacheRead: 40_000, cacheWrite: 4_000 }, SONNET_RATES) * calls);
    const actual = CALL_STAGES.reduce((sum, stage) => sum + heavy(stage, profiles[stage].typical.calls, stage === "build" ? 2 : 1), 0) + heavy("build", 1, 2) + heavy("code_review", 1, 1);
    const estimate = estimateTask({ path: "QUICK", stages: sonnetStages() });
    expect(actual).toBeLessThanOrEqual(estimate.upToMicros);
  });
});

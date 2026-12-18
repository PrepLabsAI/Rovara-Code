// Batch TR (E2E-C r16c7): the reviews of Rovara's own tests get the time to finish.
//
// WHAT WENT WRONG   The `test-reviews` core job ran in the shared 20 s pass. A review call is a non-streaming model call (no byte back until the whole answer is written) of 9 to 15 s, longer for a large prompt, and it was given the
//                   pass's time left less 3 s: about 13 to 15 s at the gateway. X11's 26.4 KB prompt was started and cut three passes running and never reviewed; each cut also held an estimate for nothing. No throttling.
// WHAT THESE HOLD   The estimate of a call from its prompt's size sits at the slow end of what beta measured; no review prompt is smaller than the floor the pass sizes its looks by; the pass's own 50 s leaves its first look the time
//                   for the largest estimate; and a longer pass gets a store allowance in proportion, while every other pass keeps the 20 s pass's caps.
import { describe, expect, it } from "vitest";
import { CORE_PASS_LIMITS, CORE_PASS_MAX_BYTES, CORE_PASS_MAX_ITEMS, CORE_PASS_MAX_MS, CORE_PASS_MAX_OPERATIONS, boundedCorePass, corePassLimitsFor } from "../../packages/broker/src/aws/core-job-pass.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { TEST_REVIEW_CALL_BASE_MS, TEST_REVIEW_CALL_ESTIMATE_MAX_MS, TEST_REVIEW_CALL_MIN_MS, TEST_REVIEW_CALL_MS_PER_KB, TEST_REVIEW_COMMIT_MARGIN_MS, TEST_REVIEW_START_MIN_MS, reviewCallEstimateMs, reviewCallFits } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { TEST_REVIEW_COMPANY_SHARE_MIN_MS, TEST_REVIEW_PASS_MAX_MS, TEST_REVIEW_PROMPT_LEAST_BYTES, TEST_REVIEW_READS_MS, TEST_REVIEW_TASK_MIN_MS } from "../../packages/broker/src/core/build-step/test-review-pass.js";
import { reviewCallPromptBytes, testReviewPrompt } from "../../packages/broker/src/core/build-step/test-review.js";
import { kindReviewPromptBytes } from "../../packages/broker/src/core/build-step/kind-review.js";

/** What beta measured through the gateway (E2E-C r16c7, Haiku 5.5, non-streaming): prompt bytes and the time the call took, or (cut) the time it was given and did not finish in. */
const MEASURED = { nc3: { bytes: 17_223, ms: 14_400 }, tw01: { bytes: 18_556, ms: 9_400 }, x11: { bytes: 26_433, cutAtMs: 13_000 } };

describe("the estimate of a review call from its prompt", () => {
  it("covers every call beta measured, and X11's estimate is more than the time the 20 s pass gave it", () => {
    expect(reviewCallEstimateMs(MEASURED.nc3.bytes)).toBeGreaterThanOrEqual(MEASURED.nc3.ms);
    expect(reviewCallEstimateMs(MEASURED.tw01.bytes)).toBeGreaterThanOrEqual(MEASURED.tw01.ms);
    // X11 needs about 18 s (more than the 13 s it was given three times); its estimate is at the slow end of the 18 to 25 s a 26 KB prompt takes.
    expect(reviewCallEstimateMs(MEASURED.x11.bytes)).toBeGreaterThan(18_000);
    expect(reviewCallEstimateMs(MEASURED.x11.bytes)).toBeGreaterThan(MEASURED.x11.cutAtMs);
    // On the old pass (20 s, a call given the time left less the margin), X11's call could never fit, even started at the pass's very start.
    expect(reviewCallFits(CORE_PASS_MAX_MS, 0, reviewCallEstimateMs(MEASURED.x11.bytes))).toBe(false);
    expect(reviewCallFits(TEST_REVIEW_PASS_MAX_MS - TEST_REVIEW_READS_MS, 0, reviewCallEstimateMs(MEASURED.x11.bytes))).toBe(true);
  });

  it("grows with the prompt, from its base, and is bounded on both sides", () => {
    expect(reviewCallEstimateMs(0)).toBe(TEST_REVIEW_CALL_BASE_MS);
    expect(reviewCallEstimateMs(1024)).toBe(TEST_REVIEW_CALL_BASE_MS + TEST_REVIEW_CALL_MS_PER_KB);
    expect(reviewCallEstimateMs(10 * 1024)).toBe(TEST_REVIEW_CALL_BASE_MS + 10 * TEST_REVIEW_CALL_MS_PER_KB);
    expect(reviewCallEstimateMs(20_000)).toBeGreaterThan(reviewCallEstimateMs(19_000));
    expect(reviewCallEstimateMs(-5)).toBe(TEST_REVIEW_CALL_BASE_MS);
    expect(reviewCallEstimateMs(10_000_000)).toBe(TEST_REVIEW_CALL_ESTIMATE_MAX_MS);
    expect(TEST_REVIEW_CALL_BASE_MS).toBeGreaterThanOrEqual(TEST_REVIEW_CALL_MIN_MS);
  });

  it("a call fits only when the time left less the commit margin covers it; a pass with no end known always fits", () => {
    expect(reviewCallFits(100_000, 100_000 - TEST_REVIEW_COMMIT_MARGIN_MS - 20_000, 20_000)).toBe(true);
    expect(reviewCallFits(100_000, 100_000 - TEST_REVIEW_COMMIT_MARGIN_MS - 20_000 + 1, 20_000)).toBe(false);
    expect(reviewCallFits(undefined, 0, 1_000_000)).toBe(true);
  });

  it("is read from the very prompt the call sends: the longest of its calls, and none when no call is made", () => {
    const base = { model: { model: "m" } as never, testDiff: "+x", results: { original: { verdict: "proves_change", reason: "assertion_failed_on_old" } } as never };
    const one = reviewCallPromptBytes({ ...base, requirements: [{ id: "1", text: "x" }] })!;
    // The reviewer's fixed instructions alone: no prompt is smaller than the floor the pass sizes its looks by.
    expect(one).toBeGreaterThanOrEqual(TEST_REVIEW_PROMPT_LEAST_BYTES);
    expect(Buffer.byteLength(testReviewPrompt({ ...base, requirements: [{ id: "1", text: "x" }] }))).toBe(one);
    // Requirements split over several calls (side by side): the longest call's prompt, not their sum.
    const long = Array.from({ length: 30 }, (_, n) => ({ id: String(n), text: "y".repeat(500) }));
    const split = reviewCallPromptBytes({ ...base, requirements: long })!;
    expect(split).toBeLessThan(Buffer.byteLength(testReviewPrompt({ ...base, requirements: long })));
    expect(split).toBeGreaterThan(one);
    // No call: nothing to read, a refused model, no requirement.
    expect(reviewCallPromptBytes({ ...base, testDiff: "  ", requirements: [{ id: "1", text: "x" }] })).toBeUndefined();
    expect(reviewCallPromptBytes({ ...base, model: { model: "m", refused: "x" } as never, requirements: [{ id: "1", text: "x" }] })).toBeUndefined();
    expect(reviewCallPromptBytes({ ...base, requirements: [{ id: "1", text: " " }] })).toBeUndefined();
    expect(kindReviewPromptBytes({ requirements: [], addedText: "x" })).toBeUndefined();
    expect(kindReviewPromptBytes({ requirements: [{ id: "1", text: "a helper in a.js", plannedKind: "detail" }], addedText: "x" })).toBeGreaterThan(1_000);
  });
});

describe("the review pass's own time", () => {
  it("a look is taken only with the time for its reads, the margin and the smallest review's estimate; a company's share has room for the largest", () => {
    expect(TEST_REVIEW_TASK_MIN_MS).toBe(TEST_REVIEW_READS_MS + TEST_REVIEW_COMMIT_MARGIN_MS + reviewCallEstimateMs(TEST_REVIEW_PROMPT_LEAST_BYTES));
    expect(TEST_REVIEW_TASK_MIN_MS).toBeGreaterThan(TEST_REVIEW_START_MIN_MS);
    expect(TEST_REVIEW_COMPANY_SHARE_MIN_MS).toBe(TEST_REVIEW_READS_MS + TEST_REVIEW_COMMIT_MARGIN_MS + TEST_REVIEW_CALL_ESTIMATE_MAX_MS);
    // Starvation guard: a look at the start of a pass (the first claim) has the time for the largest estimate, with room for reads slower than the usual.
    expect(TEST_REVIEW_PASS_MAX_MS - TEST_REVIEW_COMMIT_MARGIN_MS - TEST_REVIEW_CALL_ESTIMATE_MAX_MS).toBeGreaterThanOrEqual(3 * TEST_REVIEW_READS_MS);
    expect(TEST_REVIEW_COMPANY_SHARE_MIN_MS).toBeLessThanOrEqual(TEST_REVIEW_PASS_MAX_MS);
  });

  it("a longer pass gets a store allowance in proportion; every other pass keeps the 20 s pass's caps", () => {
    expect(CORE_PASS_LIMITS).toEqual({ ms: CORE_PASS_MAX_MS, operations: CORE_PASS_MAX_OPERATIONS, items: CORE_PASS_MAX_ITEMS, bytes: CORE_PASS_MAX_BYTES });
    expect([CORE_PASS_MAX_MS, CORE_PASS_MAX_OPERATIONS, CORE_PASS_MAX_ITEMS, CORE_PASS_MAX_BYTES]).toEqual([20_000, 512, 1000, 4 * 1024 * 1024]);
    expect(corePassLimitsFor(TEST_REVIEW_PASS_MAX_MS)).toEqual({ ms: 50_000, operations: 1280, items: 2500, bytes: 10 * 1024 * 1024 });
    expect(corePassLimitsFor(CORE_PASS_MAX_MS)).toEqual(CORE_PASS_LIMITS);
    expect(corePassLimitsFor(5_000)).toEqual(CORE_PASS_LIMITS);
  });

  it("a bounded pass runs to its own time: 50 s for a pass given the test reviews' caps, 20 s for one given the default", async () => {
    const store = new MemoryDocumentStore();
    const clock = 0;
    const deadlines: number[] = [];
    const work = async (_store: unknown, deadlineMs: number) => { deadlines.push(deadlineMs); return {}; };
    await boundedCorePass(store, () => clock, work).pass({ budgetMs: 50_000 });
    await boundedCorePass(store, () => clock, work, corePassLimitsFor(TEST_REVIEW_PASS_MAX_MS)).pass({ budgetMs: 50_000 });
    await boundedCorePass(store, () => clock, work, corePassLimitsFor(TEST_REVIEW_PASS_MAX_MS)).pass({ budgetMs: 30_000 });
    expect(deadlines).toEqual([20_000, 50_000, 30_000]);
    // The allowance cuts a longer pass at its own operations cap, not the 20 s pass's.
    const counted = async (limits?: ReturnType<typeof corePassLimitsFor>) => {
      let operations = 0;
      const report = await boundedCorePass(store, () => clock, async (bounded) => { for (;;) { await bounded.get({ pk: "p", sk: "s" }); operations += 1; } }, limits).pass({ budgetMs: 50_000 });
      return { report, operations };
    };
    expect(await counted()).toEqual({ report: { complete: false, reason: "budget" }, operations: CORE_PASS_MAX_OPERATIONS });
    expect(await counted(corePassLimitsFor(TEST_REVIEW_PASS_MAX_MS))).toEqual({ report: { complete: false, reason: "budget" }, operations: 1280 });
  });
});

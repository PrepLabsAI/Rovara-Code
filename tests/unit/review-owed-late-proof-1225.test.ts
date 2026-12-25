// OP-REPOS 1225 (review): "a requirement that already reads Proven keeps it" when checks are recorded late is never a false Proven. The page check proved 1.1 with no test on it; the rerun, long after the reviews' earlier clock ended,
// then brings a test for 1.1 that nobody reviewed, or a page check that no longer passes. A Proven that rests on an unreviewed test, or that the new results contradict, is not kept.
import { describe, expect, it } from "vitest";
import { lateChecksAfterEnd, reviewClockOf, TEST_REVIEW_HOLD_MS } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { CODE, kindsOf, P, world, type Reply } from "../support/review-owed-world-1225.js";

const MINUTE = 60_000;
const answers = (good: boolean): Reply => (ids, _n, kind) => (kind ? kindsOf(ids, "detail") : JSON.stringify({ answers: ids.map((id) => ({ id, ...P("behaviour", good) })) }));
type Context = { testProof?: unknown };

/** 1 and 1.1 proved by the page alone, `Ready` read before and after the earlier clock ended; the test's own measurement arrives with `rerun`. */
async function provedByPage(reply: Reply) {
  const w = await world(reply, { shape: { checks: 1, tree: "flat", tag: "detail", page: true, detailTested: false } });
  w.plan.checks!.proves = { "proposed-1": ["1.1"] };
  w.plan.pageChecks![0]!.proves = ["1", "1.1"];
  const source = (w.deps as unknown as { designReview: { proofContext: () => Promise<Context> } }).designReview;
  const whole = source.proofContext;
  let measured = false;
  source.proofContext = async () => { const context = await whole(); return measured ? context : { ...context, testProof: undefined }; };
  await w.pass();
  expect(await w.surfaces()).toMatchObject({ ready: true, row11: "proven" });
  w.advance(TEST_REVIEW_HOLD_MS + 10 * MINUTE);
  expect(await w.surfaces()).toMatchObject({ ready: true, row11: "proven" });
  const workflow = w.task.workflow as unknown as { verification: { recordedAt: string } };
  const rerun = (options: { withTest: boolean }): void => { measured = options.withTest; workflow.verification = { ...workflow.verification, recordedAt: new Date(w.now()).toISOString() }; };
  return { ...w, rerun };
}

describe("checks recorded late never leave a false Proven", () => {
  it("the rerun brings a test nobody reviewed: not Proven until it is reviewed, then Proven", async () => {
    const w = await provedByPage(answers(true));
    w.rerun({ withTest: true });
    const waiting = await w.surfaces();
    expect(waiting).toMatchObject({ row11: "passed", reasons: { "1.1": "review_not_asked" } });
    expect(waiting.ready).not.toBe(true);
    await w.pass();
    expect(await w.surfaces()).toMatchObject({ ready: true, row11: "proven" });
  });

  it("the review says the rerun's test does not check the requirement: not Proven, whatever the page showed", async () => {
    const w = await provedByPage(answers(false));
    w.rerun({ withTest: true });
    await w.pass();
    const after = await w.surfaces();
    expect(after).toMatchObject({ row11: "passed", reasons: { "1.1": "review_failed" } });
    expect(after.ready).not.toBe(true);
  });

  it("the page check no longer passes at the rerun: not Proven", async () => {
    const w = await provedByPage(answers(true));
    w.setPage("fail");
    w.rerun({ withTest: false });
    const after = await w.surfaces();
    expect(after.row11).not.toBe("proven");
    expect(after.ready).not.toBe(true);
  });

  it("the same results again: still Proven and Ready, before and after the pass", async () => {
    const w = await provedByPage(answers(true));
    w.rerun({ withTest: false });
    expect(await w.surfaces()).toMatchObject({ ready: true, row11: "proven" });
    await w.pass();
    expect(await w.surfaces()).toMatchObject({ ready: true, row11: "proven" });
  });
});

describe("the clock the reviews of a code are counted from", () => {
  const verifiedAt = Date.parse("2026-12-20T10:00:00.000Z");
  const checksAt = (afterMs: number, digest: string = CODE.digest) => ({ verification: { candidateDigest: digest, recordedAt: new Date(verifiedAt + afterMs).toISOString() } }) as never;
  it("the later of the verify and the checks of THIS code; checks of another code, or none, count for nothing", () => {
    expect(reviewClockOf(checksAt(30 * MINUTE), CODE.digest, verifiedAt)).toBe(verifiedAt + 30 * MINUTE);
    expect(reviewClockOf(checksAt(-30 * MINUTE), CODE.digest, verifiedAt)).toBe(verifiedAt);
    expect(reviewClockOf(checksAt(30 * MINUTE, "d".repeat(64)), CODE.digest, verifiedAt)).toBe(verifiedAt);
    expect(reviewClockOf({}, CODE.digest, verifiedAt)).toBe(verifiedAt);
  });
  it("late only once the hold itself had ended: until then no Ready could have been shown, so every review is still asked and held for", () => {
    expect(lateChecksAfterEnd(checksAt(30 * MINUTE), CODE.digest, verifiedAt)).toBe(false);
    expect(lateChecksAfterEnd(checksAt(TEST_REVIEW_HOLD_MS - 1), CODE.digest, verifiedAt)).toBe(false);
    expect(lateChecksAfterEnd(checksAt(TEST_REVIEW_HOLD_MS), CODE.digest, verifiedAt)).toBe(true);
    expect(lateChecksAfterEnd(checksAt(TEST_REVIEW_HOLD_MS, "d".repeat(64)), CODE.digest, verifiedAt)).toBe(false);
  });
});

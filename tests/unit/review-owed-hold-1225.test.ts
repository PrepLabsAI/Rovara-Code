// OP-HOLD 1225 (option H): a requirement whose review is still going to be asked is not proven, and neither is a requirement above it. The set is ONE fact, computed by the asker's own function (`reviewsStillOwed`), never guessed from the
// reason that won a row; every surface reads it from the table (the task page's counts, the Merge ask, the channels' line, the pull request's text, the "Rovara" Check's verdict, what the store would keep as final).
// Named cases: holes 1 and 2 (a first review included), hole 3 (a cut, an outage, a cut), who is NOT held (finished, settled, old, closed), and how long each hold lasts and what ends it.
// Each case runs the whole path (`tests/support/review-owed-world-1225.ts`): the merge job, the reviews pass and every surface, with a scripted reviewer: no paid call.
import { describe, expect, it } from "vitest";
import { ANSWER_CUT, ANSWER_CUT_AGAIN } from "../../packages/broker/src/core/build-step/test-review.js";
import { TierReviewAnswerCut, TierReviewCapError } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { outcomeAfterCut, readKeptRow, reviewIsSettled, reviewsStillOwed, TEST_REVIEW_ATTEMPTS_MAX, TEST_REVIEW_GAVE_UP, TEST_REVIEW_GIVE_UP_MS, TEST_REVIEW_HOLD_MS, testReviewsState } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { PROOF_RULES_VERSION, type TestReviewOutcome } from "@agentx/contracts";
import { answersFine, CODE, kindReviewKeyFor, keyOf, kindsOf, P, world, type Reply, type Shape, type Surfaces, type World, type WorldOptions } from "../support/review-owed-world-1225.js";

const TWO: Shape = { checks: 2, tree: "flat", tag: "detail", page: false };
const UNTESTED: Shape = { checks: 1, tree: "flat", tag: "detail", page: false, detailTested: false };
const ran = (kind: "behaviour" | "detail", pass = true): TestReviewOutcome => ({ ran: true, verdict: { checks: { pass, reason: "r" }, failsForRightReason: { pass: true, reason: "r" }, real: { pass: true, reason: "r" }, kind } });
const failure = (name: string): TestReviewOutcome => ({ ran: false, failure: name });

/** The rule, at every moment a requirement is held, on EVERY surface: Merge refused, the card says checking, nothing stored as final, and nothing says "proven" for the parent. */
function expectHeld(s: Surfaces, label: string): void {
  expect(s.held, label).toBeGreaterThan(0);
  expect(s.ready, label).toBe(false);
  expect(s.ask.state, label).toBe("checking");
  expect(s.ask.primary, label).toBe(false);
  expect(s.refusal?.kind, label).toBe("pending");
  expect(s.parent, label).not.toBe("proven");
  expect(s.final, label).toBe(false);
  expect(s.line, label).toMatch(/^Still checking/u);
  expect(s.body, label).toContain("being reviewed");
  expect(s.body, label).not.toMatch(/\| 1: [^|]*\|[^|]*\| ✅ Proven/u);
  expect(s.verdict?.heading ?? "", label).not.toMatch(/\b(\d+) of \1 (behaviours|requirements) proven/u);
  expect(s.proof?.testReviewOwed?.length ?? 0, label).toBeGreaterThan(0);
}

/** One pass a minute until nothing is held (at most `max`); the minutes it took. */
async function untilEnded(w: World, max = 20): Promise<{ minutes: number | undefined; seen: Surfaces[] }> {
  const seen: Surfaces[] = [];
  for (let minute = 1; minute <= max; minute += 1) {
    const s = await w.surfaces(); seen.push(s);
    if (s.held === 0) return { minutes: minute - 1, seen };
    await w.minute();
  }
  return { minutes: undefined, seen };
}

/** A world after its first pass answered every requirement (1, 1.1, the detail on each check, its kind), then the detail's answers put as `c1` (check 1) and `c2` (check 2; none: never asked) with the reviewer being `reply` from then on. */
async function twoChecks(c1: TestReviewOutcome, c2: TestReviewOutcome | "none", attempts2 = 1, reply: Reply = answersFine, options: WorldOptions = {}) {
  let phase: Reply = answersFine;
  const w = await world((ids, n, kind) => phase(ids, n, kind), { shape: TWO, ...options });
  await w.pass();
  phase = reply;
  await w.keep(keyOf("1.2", "proposed-1"), "1.2", c1);
  if (c2 === "none") await w.forget(keyOf("1.2", "proposed-2")); else await w.keep(keyOf("1.2", "proposed-2"), "1.2", c2, attempts2);
  return w;
}
/** A reviewer whose every test review answers the detail as failing behaviour (the second answer that takes the parent's Proven away). */
const failsAsBehaviour: Reply = (ids, _n, kind) => (kind ? kindsOf(ids, "detail") : JSON.stringify({ answers: ids.map((id) => ({ id, ...(id === "1.2" ? P("behaviour", false) : P("behaviour")) })) }));

describe("hole 1: two test checks on one detail, one answer final and the other still owed", () => {
  // Kills: the live false Ready (probed on beta 1610f2ea1): check 1 answered the detail (failed as a detail, or left it out of its reply), check 2 was cut, refused, an outage or never asked: the rule's reason was check 1's, nothing said
  // "being reviewed", and the card read Ready with one tap (and the pull request, the Check and the stored proof said so) until check 2 read the detail as behaviour and failed it.
  it.each([
    ["check 1 failed it as a detail", ran("detail", false)],
    ["check 1 left it out of its reply", failure("not_answered")],
  ] as const)("%s", async (_label, c1) => {
    for (const [c2label, c2, attempts] of [["never asked", "none", 1], ["cut", failure(ANSWER_CUT), 1], ["an outage", failure("cap"), 1], ["refused", failure("refused"), 1], ["no meter", failure("no_meter"), 1], ["unavailable, twice", failure("unavailable"), 2]] as const) {
      const w = await twoChecks(c1, c2, attempts, failsAsBehaviour);
      expectHeld(await w.surfaces(), `${c2label}: before any pass`);
      const { minutes, seen } = await untilEnded(w);
      seen.filter((s) => s.held > 0).forEach((s, index) => expectHeld(s, `${c2label}: held, minute ${String(index)}`));
      expect(minutes, c2label).toBeDefined();
      // The answer owed said "behaviour, failing": the parent was never Proven, and now says Not proven: the rule that always held.
      const end = await w.surfaces();
      expect(end.ready, c2label).toBe(false);
      expect(end.parent, c2label).not.toBe("proven");
      expect(end.ask.state, c2label).not.toBe("checking");
      expect(await testReviewsState(w.deps, w.workspace, CODE.digest), c2label).toBe("settled");
    }
  });

  // Kills: a hold that never lets the parent be Proven again: the answer owed reads the detail as a detail, and the parent is Proven (the owner's parent rule, unchanged) from then on.
  it("the owed answer reads the detail as a detail: held until it, then the parent is Proven and Ready", async () => {
    const w = await twoChecks(ran("detail", false), failure(ANSWER_CUT), 1, (ids, _n, kind) => (kind ? kindsOf(ids, "detail") : JSON.stringify({ answers: ids.map((id) => ({ id, ...(id === "1.2" ? P("detail", false) : P("behaviour")) })) })));
    expectHeld(await w.surfaces(), "before");
    const { minutes } = await untilEnded(w);
    expect(minutes).toBe(1);
    const end = await w.surfaces();
    expect(end.parent).toBe("proven");
    expect(end.reasons["1.2"]).toBe("review_failed");
    expect(end.ready).toBe(true);
  });

  // Kills: the first review of a task showing the false Ready (no seeded state: the first pass itself). Check 2 is only about the detail; its call has an outage (twice: the call and its retry); the next pass answers it as failing behaviour.
  it("the first review of a task: check 2's outage in the first pass holds the card, and the next pass fails the detail as behaviour", async () => {
    const w = await world((ids, n, kind) => {
      if (kind) return kindsOf(ids, "detail");
      if (n === 2) throw new TierReviewCapError();
      return JSON.stringify({ answers: ids.map((id) => ({ id, ...(n === 1 ? (id === "1.2" ? P("detail", false) : P("behaviour")) : P("behaviour", false)) })) });
    }, { shape: TWO });
    await w.minute();
    const afterFirst = await w.surfaces();
    expectHeld(afterFirst, "after the first pass");
    expect(afterFirst.results["1.1"], "a requirement nothing owes stays Proven").toBe("proven");
    const { minutes } = await untilEnded(w);
    expect(minutes).toBe(1);
    const end = await w.surfaces();
    expect(end.parent).toBe("passed");
    expect(end.ready).toBe(false);
    expect(end.final).toBe(true);
  });

  // Kills: a hold on a failed row's own words: the detail check 1 FAILED keeps its own reading (review failed) while only its parent is held.
  it("never hides a failure: the row whose review failed keeps its words, its parent is held", async () => {
    const w = await twoChecks(ran("detail", false), failure("cap"), 1, failsAsBehaviour);
    const s = await w.surfaces();
    expect(s.reasons["1.2"]).toBe("review_failed");
    expect(s.reasons["1"]).toBe("review_not_asked");
    expect(s.table.rows.find((row) => row.claimId === "1")?.reviewOwedBelow).toBe(true);
    expect(s.table.rows.find((row) => row.claimId === "1.2")?.reviewOwedBelow).toBeUndefined();
  });

  // Kills: the asker's own list of held rows (`testReviewHeldOf`: the sweep's end writes a final answer under every key of a held row) counting a row held only because of a part: a final answer written for a parent.
  it("a parent held for a part is no review of its own: the sweep's end writes nothing under the parent's keys", async () => {
    const w = await twoChecks(ran("detail", false), failure("cap"), 1, failsAsBehaviour);
    const before = (await readKeptRow(w.deps, w.workspace, CODE.digest, PROOF_RULES_VERSION))!;
    w.advance(TEST_REVIEW_GIVE_UP_MS + 60_000);
    await w.mergeJob();
    await w.pass();
    const row = (await readKeptRow(w.deps, w.workspace, CODE.digest, PROOF_RULES_VERSION))!;
    expect(row.rules.reviews[keyOf("1")]).toEqual(before.rules.reviews[keyOf("1")]);
    expect(row.rules.reviews[keyOf("1.1")]).toEqual(before.rules.reviews[keyOf("1.1")]);
  });
});

describe("hole 2: a kind answer owed on a detail no test carries", () => {
  // Kills: the live false Ready: the detail has no test, its kind review was an outage (or never asked): the row had no review reason at all, nothing held the parent, and the answer "behaviour" one pass later took the parent's Proven away.
  const kindOutageThenBehaviour: Reply = (ids, n, kind) => { if (kind && n <= 2) throw new TierReviewCapError(); return kind ? kindsOf(ids, "behaviour") : JSON.stringify({ answers: ids.map((id) => ({ id, ...P("behaviour") })) }); };
  it("the kind review's first ask is an outage (the first review of the task): held, then the answer reads the detail as behaviour", async () => {
    const w = await world(kindOutageThenBehaviour, { shape: UNTESTED });
    await w.minute();
    expectHeld(await w.surfaces(), "after the first pass");
    const { minutes, seen } = await untilEnded(w);
    // Two outages in a row (the first pass's and the next pass's), then the answer: held through all of them.
    expect(minutes).toBe(2);
    seen.slice(0, 2).forEach((s, index) => expectHeld(s, `minute ${String(index)}`));
    const end = await w.surfaces();
    expect(end.parent).not.toBe("proven");
    expect(end.results["1.1"]).toBe("proven");
    expect(end.ready).toBe(false);
    expect(await testReviewsState(w.deps, w.workspace, CODE.digest)).toBe("settled");
  });

  it.each([["an outage", "cap"], ["refused", "refused"], ["no meter", "no_meter"], ["unavailable", "unavailable"]] as const)("a kept kind answer that is %s, asked again: held, never Ready", async (_label, name) => {
    const w = await world((ids, _n, kind) => (kind ? kindsOf(ids, "behaviour") : JSON.stringify({ answers: ids.map((id) => ({ id, ...P("behaviour") })) })), { shape: UNTESTED });
    // The test reviews settle (nothing else is owed); the kind answer is put back as an outage the asker will retry.
    await w.pass();
    await w.keep(kindReviewKeyFor("1.2"), "1.2", failure(name), 1);
    expectHeld(await w.surfaces(), name);
    const { minutes } = await untilEnded(w);
    expect(minutes).toBe(1);
    const end = await w.surfaces();
    expect(end.parent).not.toBe("proven");
    expect(end.ready).toBe(false);
  });

  // Kills: the answer that says "detail": the parent stays Proven, as the owner's rule says, and the hold ends with the answer.
  it("the kind answer owed says detail: the parent is Proven and Ready once it is in", async () => {
    const w = await world((ids, n, kind) => { if (kind && n === 1) throw new TierReviewCapError(); return kind ? kindsOf(ids, "detail") : JSON.stringify({ answers: ids.map((id) => ({ id, ...P("behaviour") })) }); }, { shape: UNTESTED });
    await w.minute();
    expectHeld(await w.surfaces(), "held");
    await untilEnded(w);
    const end = await w.surfaces();
    expect(end.parent).toBe("proven");
    expect(end.ready).toBe(true);
  });

  // Kills: the placement row (read from the change's file list only where the kind review reads it as one too) shown Proven until the kind answer.
  it("a placement row whose kind answer is owed holds its parent the same way", async () => {
    const w = await world((ids, n, kind) => { if (kind && n <= 2) throw new TierReviewCapError(); return kind ? kindsOf(ids, "behaviour") : JSON.stringify({ answers: ids.map((id) => ({ id, ...P("behaviour") })) }); }, { shape: { ...UNTESTED, tag: "placement" } });
    await w.minute();
    expectHeld(await w.surfaces(), "placement held");
    await untilEnded(w);
    expect((await w.surfaces()).ready).toBe(false);
  });
});

describe("a page check, and nested parents", () => {
  // Kills: a page result that stops the test answer being needed leaving a hold that nobody can end, and one that arrives in the window withdrawing a shown Ready.
  it("a test check plus a page check whose verdict is already final: nothing is asked for it and nothing is held on its account", async () => {
    const w = await world(answersFine, { shape: { checks: 1, tree: "flat", tag: "detail", page: true }, page: "pass" });
    await w.minute();
    const s = await w.surfaces();
    expect(s.held).toBe(0);
    expect(s.proof?.testReviewOwed ?? []).toEqual([]);
    expect(s.ready).toBe(true);
  });

  it("a nested parent is held while a part under it owes a review, and every ancestor with it", async () => {
    const w = await world((ids, n, kind) => { if (kind) return kindsOf(ids, "detail"); if (n <= 2) throw new TierReviewCapError(); return JSON.stringify({ answers: ids.map((id) => ({ id, ...P("behaviour") })) }); }, { shape: { checks: 1, tree: "nested", tag: "detail", page: false } });
    await w.minute();
    const s = await w.surfaces();
    expectHeld(s, "nested");
    expect(s.results["1.1"]).not.toBe("proven");
    expect(s.results["1.1.1"]).not.toBe("proven");
    await untilEnded(w);
    const end = await w.surfaces();
    expect(end.parent).toBe("proven");
    expect(end.results["1.1"]).toBe("proven");
  });
});

describe("hole 3: a cut answer, then an outage or a not-set-up failure, then a cut: never a third paid answer", () => {
  // The ledger itself.
  it.each(["no_meter", "no_model", "no_reviewer", "cap", "unavailable", "refused", "cut_short", "review_error"])("a cut answer is kept after %s, so a later cut is the second and final", (name) => {
    const cut = failure(ANSWER_CUT);
    const kept = outcomeAfterCut(cut, failure(name));
    expect(kept, "the one extra ask is not used up, and not forgotten").toEqual(cut);
    expect(outcomeAfterCut(kept, cut)).toEqual({ ran: false, failure: ANSWER_CUT_AGAIN });
    expect(reviewIsSettled({ ran: false, failure: ANSWER_CUT_AGAIN }, 1)).toBe(true);
  });
  it("an answer after a cut: a pass keeps it, a final failure replaces it, a first cut is as it came", () => {
    expect(outcomeAfterCut(failure(ANSWER_CUT), ran("behaviour"))).toEqual(ran("behaviour"));
    expect(outcomeAfterCut(failure(ANSWER_CUT), failure("malformed"))).toEqual(failure(ANSWER_CUT_AGAIN));
    expect(outcomeAfterCut(undefined, failure("no_meter"))).toEqual(failure("no_meter"));
    expect(outcomeAfterCut(failure("no_meter"), failure(ANSWER_CUT))).toEqual(failure(ANSWER_CUT));
  });

  // Kills: the paid-call count of the real run (probed on beta 1610f2ea1: three paid answers): a cut, a pass with no meter (or no model), a cut.
  it.each([
    ["no meter", (w: World) => { (w.deps as { tierReviewMeter?: unknown }).tierReviewMeter = undefined; }, (w: World) => { (w.deps as { tierReviewMeter?: unknown }).tierReviewMeter = async () => true; }],
    ["no reviewer", (w: World) => { (w.deps as { tierReviewCall?: unknown }).tierReviewCall = undefined; }, (w: World) => { (w.deps as { tierReviewCall?: unknown }).tierReviewCall = w.callOf; }],
  ])("cut, %s, cut: two paid answers at most, then final", async (_label, down, up) => {
    const w = await world((ids, _n, kind) => { if (kind) return kindsOf(ids, "detail"); throw new TierReviewAnswerCut("x"); }, { shape: UNTESTED });
    await w.minute();                                 // paid 1: cut
    const afterFirst = w.calls.review;
    down(w); await w.minute(); up(w);                 // not set up: nothing paid
    expect(w.calls.review).toBe(afterFirst);
    for (let pass = 0; pass < 6; pass += 1) await w.minute();   // cut again, and nothing after
    const row = (await readKeptRow(w.deps, w.workspace, CODE.digest, PROOF_RULES_VERSION))!;
    expect(Object.values(row.rules.reviews).filter((o) => o?.ran === false && o.failure === ANSWER_CUT_AGAIN).length).toBeGreaterThan(0);
    expect(w.calls.review, "paid test review calls (one call, retried once, per ask)").toBeLessThanOrEqual(afterFirst * 2);
    expect(await testReviewsState(w.deps, w.workspace, CODE.digest)).toBe("settled");
  });
});

describe("who is not held, and what stays as it was", () => {
  // Kills: a hold on a finished task: merged and closed tasks ask nothing, so they owe nothing; a hold there would read "being reviewed" for good. What such a task reads is what it read before (hole 5 is not touched): the same
  // reasons, row by row, as the same kept answers read with no hold at all.
  it.each([
    ["a merged task (stage MERGED, pull request merged)", { stage: "MERGED", prState: "MERGED" }],
    ["a task whose pull request merged", { prState: "MERGED" }],
    ["a task whose pull request closed", { prState: "CLOSED" }],
    ["a closed task", { closed: true }],
  ] as const)("%s holds nothing, whatever answer is kept", async (_label, options) => {
    const w = await world(failsAsBehaviour, { shape: TWO, ...options });
    // Every key kept as an earlier pass would have left it: the detail's check 2 an outage, the rest answered.
    for (const id of ["1", "1.1"]) await w.keep(keyOf(id), id, ran("behaviour"));
    await w.keep(kindReviewKeyFor("1.2"), "1.2", ran("detail"));
    await w.keep(keyOf("1.2", "proposed-1"), "1.2", ran("detail", false));
    await w.keep(keyOf("1.2", "proposed-2"), "1.2", failure("cap"), 1);
    const s = await w.surfaces();
    expect(s.proof?.testReviewOwed ?? []).toEqual([]);
    expect(s.held).toBe(0);
    expect(s.table.rows.some((row) => row.reviewOwedBelow === true)).toBe(false);
  });

  // Kills: a settled row changing on any surface: every settled answer reads exactly as it was kept.
  it.each([
    ["a pass", ran("behaviour"), 1],
    ["a final malformed kept after more than one ask", failure("malformed"), 2],
    ["a second cut", failure(ANSWER_CUT_AGAIN), 1],
    ["a call sent and not answered", failure("sent_unanswered"), 1],
    ["an outage whose attempts are used", failure("cap"), TEST_REVIEW_ATTEMPTS_MAX],
    ["a cut one whose asks are used", failure(ANSWER_CUT), TEST_REVIEW_ATTEMPTS_MAX + 1],
    ["an ended review", failure(TEST_REVIEW_GAVE_UP), 1],
    ["a requirement the reply left out", failure("not_answered"), 1],
  ] as const)("%s reads as it was kept: nothing is held", async (_label, outcome, attempts) => {
    const w = await world(answersFine, { shape: TWO });
    await w.pass();
    await w.keep(keyOf("1.2", "proposed-1"), "1.2", outcome, attempts);
    await w.keep(keyOf("1.2", "proposed-2"), "1.2", outcome, attempts);
    const s = await w.surfaces();
    expect(s.proof?.testReviewOwed ?? []).toEqual([]);
    expect(s.held).toBe(0);
    expect(await testReviewsState(w.deps, w.workspace, CODE.digest)).toBe("settled");
  });

  // Kills: an old open task with an unsettled outage already stored (kept before this change): before, the detail read "couldn't check", the parent Proven and the card Ready; now it is held until the asker's retry, and ends.
  it("an old open task with an unsettled outage already stored: held until the retry, then what the retry says", async () => {
    const w = await world(answersFine, { shape: TWO, verifiedAt: "2026-12-20T20:00:00.000Z" });
    await w.pass();
    await w.keep(keyOf("1.2", "proposed-2"), "1.2", failure("cap"), 1);
    expect((await w.surfaces()).proof?.testReviewOwed).toEqual(["1.2"]);
    expectHeld(await w.surfaces(), "stored outage");
    const { minutes } = await untilEnded(w);
    expect(minutes).toBe(1);
    expect((await w.surfaces()).ready).toBe(true);
  });

  // Kills: old code read by the new hold: no kept row and a proof with no rules stamp is read with no review at all, so nothing is held for it.
  it("old code (no kept row, no rules stamp) is read as it always was", async () => {
    const w = await world(answersFine, { shape: TWO });
    const inputs = (await w.surfaces()).proof!;
    const unstamped = { ...inputs, testReviewOwed: undefined, testRules: undefined, testProof: { ...(inputs.testProof as object), proofRules: undefined } } as never;
    const owed = await reviewsStillOwed(w.deps, w.task as never, w.task.workflow, { proof: unstamped, row: undefined, stamped: false });
    expect(owed).toEqual([]);
  });

  // Kills: a card that reads Ready before the files are verified, with a review certain to be asked after. (This pinned the opposite, "nothing held": the false Ready window of review finding 1.) What is known without the list is held
  // (every requirement a check links to that has no settled answer), until the asker says exactly, and no longer than `TEST_REVIEW_HOLD_MS` from when the checks of this code were recorded.
  it("no verified file list kept yet: what is known without it is held, and the hold ends", async () => {
    const w = await world(answersFine, { shape: TWO, noVerifiedRow: true });
    expect([...((await w.surfaces()).proof?.testReviewOwed ?? [])].sort()).toEqual(["1", "1.1", "1.2"]);
    w.advance(TEST_REVIEW_HOLD_MS - 1);
    expect((await w.surfaces()).held).toBeGreaterThan(0);
    w.advance(1);
    expect((await w.surfaces()).proof?.testReviewOwed ?? []).toEqual([]);
  });

  // Kills: a BLOCKED task held for a review nobody asks. The review pass is not gated by the task's state (`reviewOwedTestsOfTask`: an open task with open pull requests and a verified code), so a BLOCKED task is asked all the same: held, and it ends.
  it("a BLOCKED task is asked by the pass all the same: held while an ask can still happen, and the hold ends", async () => {
    const w = await twoChecks(ran("detail", false), failure("cap"), 1, failsAsBehaviour, { state: "BLOCKED", stage: "REVIEW" });
    expect(w.task.workflow.state).toBe("BLOCKED");
    expectHeld(await w.surfaces(), "blocked");
    const callsBefore = w.calls.review;
    const { minutes } = await untilEnded(w);
    expect(minutes).toBeDefined();
    expect(w.calls.review, "the pass asked the owed review of a BLOCKED task").toBeGreaterThan(callsBefore);
  });
});

describe("the set is computed on every read, and none survives from an earlier one", () => {
  // Kills: the earlier prototype's trap: a context that carried an owed set from an earlier read keeping it when this read finds nothing owed (an early return that leaves the field alone), so a settled code stayed held for good.
  it("a context given a stale owed set has it replaced, by the set now owed or by none", async () => {
    const { proofWithKeptTestRules } = await import("../../packages/broker/src/core/build-step/test-review-run.js");
    const w = await twoChecks(ran("detail", false), failure("cap"), 1, failsAsBehaviour);
    const given = { ...(await w.surfaces()).proof!, testReviewOwed: ["1", "1.1", "9.9"] };
    const owed = await proofWithKeptTestRules(w.deps, w.task as never, w.task.workflow, given);
    expect(owed?.testReviewOwed).toEqual(["1.2"]);
    await untilEnded(w);
    const settled = await proofWithKeptTestRules(w.deps, w.task as never, w.task.workflow, given);
    expect(settled?.testReviewOwed ?? []).toEqual([]);
    const noDigest = await proofWithKeptTestRules(w.deps, w.task as never, { candidate: undefined }, given);
    expect(noDigest?.testReviewOwed ?? []).toEqual([]);
  });
});

describe("how long each hold lasts, and what ends it", () => {
  const cutAlways: Reply = (ids, _n, kind) => { if (kind) return kindsOf(ids, "detail"); throw new TierReviewAnswerCut("x"); };
  const downAlways: Reply = (ids, _n, kind) => { if (kind) return kindsOf(ids, "detail"); throw new Error("boom"); };
  const capAlways: Reply = (ids, _n, kind) => { if (kind) return kindsOf(ids, "detail"); throw new TierReviewCapError(); };
  const lasts = async (c2: TestReviewOutcome | "none", attempts: number, reply: Reply, options: WorldOptions = {}) => {
    const w = await twoChecks(ran("detail", false), c2, attempts, reply, options);
    const r = await untilEnded(w);
    return { ...r, w, row: (await readKeptRow(w.deps, w.workspace, CODE.digest, PROOF_RULES_VERSION))! };
  };

  // Kills: a hold that waits for the 2 hour end where a pass can settle it, and one the limits can never end. One pass a minute from a seeded owed answer; the minute it ended; the bound is the asks.
  it.each([
    ["the owed answer reads", failure("cap"), 1, failsAsBehaviour, 1],
    ["never asked, then answered", "none", 1, failsAsBehaviour, 1],
    ["a cut answer, cut again", failure(ANSWER_CUT), 1, cutAlways, 1],
    ["an outage, then outages for ever (each pass is one ask)", failure("cap"), 1, capAlways, TEST_REVIEW_ATTEMPTS_MAX - 1],
    ["an unavailable reviewer for ever", failure("unavailable"), 1, downAlways, TEST_REVIEW_ATTEMPTS_MAX - 1],
    ["a cut answer, then outages for ever", failure(ANSWER_CUT), 1, capAlways, TEST_REVIEW_ATTEMPTS_MAX],
  ] as const)("%s: ends within %i pass(es) by the asks", async (_label, c2, attempts, reply, longest) => {
    const r = await lasts(c2, attempts, reply);
    expect(r.minutes).toBeDefined();
    expect(r.minutes!).toBeLessThanOrEqual(longest);
    expect(await testReviewsState(r.w.deps, r.w.workspace, CODE.digest)).toBe("settled");
  });

  it("no meter on the install: the hold ends by the asks, in the not-set-up words", async () => {
    const w = await twoChecks(ran("detail", false), failure("no_meter"), 1, failsAsBehaviour, { noMeter: true });
    const { minutes } = await untilEnded(w);
    expect(minutes!).toBeLessThanOrEqual(TEST_REVIEW_ATTEMPTS_MAX - 1);
    expect(await testReviewsState(w.deps, w.workspace, CODE.digest)).toBe("settled");
  });

  it("a meter that refuses every ask: no call, the hold ends by the asks", async () => {
    let allow = true;
    const w = await twoChecks(ran("detail", false), failure("cap"), 1, failsAsBehaviour, { meter: async () => allow });
    allow = false;
    const callsBefore = w.calls.review;
    const { minutes } = await untilEnded(w);
    expect(w.calls.review).toBe(callsBefore);
    expect(minutes!).toBeLessThanOrEqual(TEST_REVIEW_ATTEMPTS_MAX);
  });

  // Kills: the LONGEST hold: every pass too short to start a review (nothing is asked, nothing counts as an ask): it lasts until the sweep's own end, 2 hours from the verify, and no longer; the reader lets go at that moment by itself,
  // and the pass's end then keeps a final "couldn't check" with no call.
  it("every pass too short: held until the 2 hour end plus the longest ask, then not held (the longest hold)", async () => {
    const w = await twoChecks(ran("detail", false), failure("cap"), 1, failsAsBehaviour);
    const callsBefore = w.calls.review;
    const tooShort = () => reviewOwedTestsOfTaskShort(w);
    let held = 0;
    let lastHeldAtMs = 0;
    const start = w.now();
    for (let at = 0; at <= TEST_REVIEW_HOLD_MS + 10 * 60_000; at += 10 * 60_000) {
      const s = await w.surfaces();
      if (s.held > 0) { held += 1; lastHeldAtMs = w.now() - start; expectHeld(s, `minute ${String(at / 60_000)}`); }
      await w.mergeJob();
      await tooShort();
      w.advance(10 * 60_000);
    }
    expect(held).toBeGreaterThan(5);
    expect(w.calls.review, "no pass was long enough to ask").toBe(callsBefore);
    expect(lastHeldAtMs, "held through the asker's own end (an ask started before it can still land)").toBeGreaterThanOrEqual(TEST_REVIEW_GIVE_UP_MS);
    expect(lastHeldAtMs).toBeLessThan(TEST_REVIEW_HOLD_MS);
    const end = await w.surfaces();
    expect(end.held).toBe(0);
    expect(end.proof?.testReviewOwed ?? []).toEqual([]);
  });

  // Kills: the reader holding past the sweep's own end when the sweep did not run: the time bound is in the reader.
  it("two hours and the longest ask after the verify the reader lets go on its own, with no pass having run", async () => {
    const w = await twoChecks(ran("detail", false), failure("cap"), 1, failsAsBehaviour);
    expectHeld(await w.surfaces(), "before");
    w.advance(TEST_REVIEW_GIVE_UP_MS);
    expect((await w.surfaces()).proof?.testReviewOwed, "at the asker's own end an ask can still be out").toEqual(["1.2"]);
    w.advance(TEST_REVIEW_HOLD_MS - TEST_REVIEW_GIVE_UP_MS - 1);
    expect((await w.surfaces()).proof?.testReviewOwed).toEqual(["1.2"]);
    w.advance(1);
    expect((await w.surfaces()).proof?.testReviewOwed ?? []).toEqual([]);
  });

  // Kills: the sweep's end not reaching an owed ask: past 2 hours the pass keeps every owed answer as a final "couldn't check" with no call.
  it("the pass gives up two hours after the verify: no call, a final couldn't check", async () => {
    const w = await twoChecks(ran("detail", false), failure(ANSWER_CUT), 1, failsAsBehaviour);
    const calls = w.calls.review;
    w.advance(TEST_REVIEW_GIVE_UP_MS);
    await w.mergeJob();
    await w.pass();
    expect(w.calls.review).toBe(calls);
    const row = (await readKeptRow(w.deps, w.workspace, CODE.digest, PROOF_RULES_VERSION))!;
    expect(row.rules.reviews[keyOf("1.2", "proposed-2")]).toEqual(failure(TEST_REVIEW_GAVE_UP));
    expect((await w.surfaces()).held).toBe(0);
  });
});

/** A pass whose time is too short to start a review (`TEST_REVIEW_START_MIN_MS` is 10 s): it asks nothing and counts no ask. */
async function reviewOwedTestsOfTaskShort(w: World): Promise<unknown> {
  const { reviewOwedTestsOfTask } = await import("../../packages/broker/src/core/build-step/changed-files.js");
  return await reviewOwedTestsOfTask(w.deps, w.task as never, { endsAt: w.now() + 4_000 });
}

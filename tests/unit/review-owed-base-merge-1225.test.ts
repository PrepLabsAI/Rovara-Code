// OP-TICK 1225, question 3 (found out, not fixed): new code (a base merge, a follow-up push) is verified at T1, and its checks are rerun for it only more than 2 hours later (T2). What does the card read at each moment, and can Ready be shown
// and then withdrawn? The answers below are what the code does today; each test names the finding it pins.
//   - The reviews' clock (the reader's hold, the asker's own limit) counts from the code's VERIFY (T1, the verified row), never from the rerun checks (T2). The reviews of the tests the rerun checks report are therefore never asked: at T2 the card reads
//     "Checking" (the hold reads the rows as owed), and the first pass ends them with no call, so it reads "Couldn't check" for good. Ready is never shown on the way, so nothing is withdrawn.
//   - A requirement proven by a page check alone, whose only owed review is the kind review of an implementation detail, reads Ready once the hold's bound has passed (the pass or not): the kind review is not asked again and a detail does not decide
//     the merge. It is the same reading before and after the rerun checks, so it is never withdrawn either.
import { describe, expect, it } from "vitest";
import { TEST_REVIEW_HOLD_MS } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { answersFine, kindsOf, P, world, type Reply, type Shape } from "../support/review-owed-world-1225.js";
import { keepTask } from "../support/review-owed-stored-1225.js";

const MINUTE = 60_000;
const LATE = TEST_REVIEW_HOLD_MS + 5 * MINUTE;
const asBehaviour: Reply = (ids, _n, kind) => (kind ? kindsOf(ids, "behaviour") : JSON.stringify({ answers: ids.map((id) => ({ id, ...P("behaviour") })) }));
type Verification = { candidateDigest: string; recordedAt: string };

describe("new code verified, its checks rerun more than 2 hours later (base merge, then late checks)", () => {
  it("tests reviewed: Checking, then Couldn't check at T2 and for good; the reviews of the rerun checks are never asked; Ready is never shown", async () => {
    const w = await world(answersFine, { shape: { checks: 2, tree: "flat", tag: "detail", page: false } });
    await keepTask(w);
    const workflow = w.task.workflow as unknown as { verification: Verification };
    const full = { ...workflow.verification };
    const readings: Array<{ at: string; ready: boolean | undefined; ask: string; held: number }> = [];
    const look = async (at: string) => { const s = await w.surfaces(); readings.push({ at, ready: s.ready, ask: s.ask.state, held: s.held }); return s; };
    // T1: the code is verified; the checks on record are the older code's.
    workflow.verification = { ...full, candidateDigest: "d".repeat(64) };
    await look("T1");
    w.advance(LATE);
    await look("T1 + 2 h 10 min");
    // T2: the checks are rerun for this code.
    workflow.verification = { ...full, recordedAt: new Date(Date.parse(full.recordedAt) + LATE).toISOString() };
    const atT2 = await look("T2");
    expect(atT2.proof, "the card reads the reviews as owed at T2").toBeDefined();
    expect(await w.pass()).toBe("ended");
    const after = await look("after the first pass");
    expect(await w.pass()).toBe("settled");
    await look("after the second pass");
    expect(w.calls.review, "no review is asked for the rerun checks (the clock is the verify's, not the checks')").toBe(0);
    expect(readings.map((r) => [r.at, r.ready, r.ask, r.held])).toEqual([
      ["T1", false, "checking", 1],
      ["T1 + 2 h 10 min", false, "could_not_check", 0],
      ["T2", false, "checking", 3],
      ["after the first pass", false, "could_not_check", 0],
      ["after the second pass", false, "could_not_check", 0],
    ]);
    expect(Object.values(after.reasons)).toEqual(["review_not_checked", "review_not_checked", "review_not_checked"]);
  });

  it("a page-proved requirement whose only owed review is a detail's kind review: Ready from the bound on, never withdrawn by the rerun checks or the pass", async () => {
    const UNTESTED: Shape = { checks: 1, tree: "flat", tag: "detail", page: true, detailTested: false };
    const w = await world(asBehaviour, { shape: UNTESTED });
    w.plan.checks!.proves = {};
    w.plan.pageChecks![0]!.proves = ["1", "1.1"];
    await keepTask(w);
    const workflow = w.task.workflow as unknown as { verification: Verification };
    const full = { ...workflow.verification };
    const readyAt: Array<[string, boolean | undefined]> = [];
    const look = async (at: string) => { readyAt.push([at, (await w.surfaces()).ready]); };
    workflow.verification = { ...full, candidateDigest: "d".repeat(64) };
    await look("T1");
    w.advance(LATE);
    await look("T1 + 2 h 10 min");
    workflow.verification = { ...full, recordedAt: new Date(Date.parse(full.recordedAt) + LATE).toISOString() };
    await look("T2");
    await w.pass();
    await look("after the pass");
    expect(readyAt).toEqual([["T1", false], ["T1 + 2 h 10 min", true], ["T2", true], ["after the pass", true]]);
    // Ready appears once (at the bound) and is never taken back.
    expect(readyAt.slice(readyAt.findIndex(([, ready]) => ready === true)).every(([, ready]) => ready === true)).toBe(true);
  });
});

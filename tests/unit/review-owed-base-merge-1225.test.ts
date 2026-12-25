// OP-TICK 1225, question 3 (found out, not fixed): new code (a base merge, a follow-up push) is verified at T1, and its checks are rerun for it only more than 2 hours later (T2). What does the card read at each moment, and can Ready be shown
// and then withdrawn? The answers below are what the code does today; each test names the finding it pins.
//   - The reviews' clock (the reader's hold, the asker's own limit) counts from the code's VERIFY (T1, the verified row), never from the rerun checks (T2). The reviews of the tests the rerun checks report are therefore never asked: at T2 the card reads
//     "Checking" (the hold reads the rows as owed), and the first pass ends them with no call, so it reads "Couldn't check" for good. Ready is never shown on the way, so nothing is withdrawn.
//   - A requirement proven by a page check alone, whose only owed review is the kind review of an implementation detail, reads Ready once the hold's bound has passed (the pass or not): the kind review is not asked again and a detail does not decide
//     the merge. It is the same reading before and after the rerun checks, so it is never withdrawn either.
import { describe, expect, it } from "vitest";
import { change, when } from "@agentx/contracts";
import { TEST_REVIEW_SWEEPS_MAX, verifiedFilesKey } from "../../packages/broker/src/core/build-step/changed-files.js";
import { TEST_REVIEW_GIVE_UP_MS, TEST_REVIEW_HOLD_MS } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { answersFine, CODE, kindsOf, P, world, type Reply, type Shape, type World } from "../support/review-owed-world-1225.js";
import { keepTask } from "../support/review-owed-stored-1225.js";

const MINUTE = 60_000;
const LATE = TEST_REVIEW_HOLD_MS + 5 * MINUTE;
const asBehaviour: Reply = (ids, _n, kind) => (kind ? kindsOf(ids, "behaviour") : JSON.stringify({ answers: ids.map((id) => ({ id, ...P("behaviour") })) }));
type Verification = { candidateDigest: string; recordedAt: string };
const TWO: Shape = { checks: 2, tree: "flat", tag: "detail", page: false };
/** The world of the page-proved requirement whose only owed review is a detail's kind review. */
async function pageProvedWorld(): Promise<World> {
  const UNTESTED: Shape = { checks: 1, tree: "flat", tag: "detail", page: true, detailTested: false };
  const w = await world(asBehaviour, { shape: UNTESTED });
  w.plan.checks!.proves = {};
  w.plan.pageChecks![0]!.proves = ["1", "1.1"];
  await keepTask(w);
  return w;
}
/** At T1 the code is verified and the checks on record are the older code's. */
async function untilT1(w: World) {
  const workflow = w.task.workflow as unknown as { verification: Verification };
  const full = { ...workflow.verification };
  workflow.verification = { ...full, candidateDigest: "d".repeat(64) };
  return { workflow, full };
}

describe("new code verified, its checks rerun more than 2 hours later (base merge, then late checks)", () => {
  it("tests reviewed: Couldn't check at the old bound, Checking at T2, the reviews of the rerun checks asked, Ready only after the answers", async () => {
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
    // The checks recorded for this code at T2 start the clock: the reviews of the tests they report are asked (OP-REPOS 1225), and the card reads Ready only once they are answered.
    expect(await w.pass()).toBe("reviewed");
    const after = await look("after the first pass");
    expect(await w.pass()).toBe("settled");
    await look("after the second pass");
    expect(w.calls.review, "the reviews of the rerun checks are asked").toBe(2);
    expect(readings.map((r) => [r.at, r.ready, r.ask, r.held])).toEqual([
      ["T1", false, "checking", 1],
      ["T1 + 2 h 10 min", false, "could_not_check", 0],
      ["T2", false, "checking", 3],
      ["after the first pass", true, "proven", 0],
      ["after the second pass", true, "proven", 0],
    ]);
    // Ready is shown once, after the answers, and never taken back.
    expect(readings.slice(readings.findIndex((r) => r.ready === true)).every((r) => r.ready === true)).toBe(true);
    expect(Object.values(after.reasons)).toEqual(["test_failed_before_passes_now", "test_failed_before_passes_now", "test_failed_before_passes_now"]);
  });

  // The pass has ended the code's reviews at the limit (`testReviewGaveUp`) before the late checks: that end is final for the reader and the asker alike, so the card reads what it read and the late checks reopen nothing.
  it("a page-proved requirement whose only owed review is a detail's kind review: the pass ended it at the limit, so Ready is never taken back by the late checks", async () => {
    const w = await pageProvedWorld();
    const { workflow, full } = await untilT1(w);
    const readyAt: Array<[string, boolean | undefined]> = [];
    const look = async (at: string) => { readyAt.push([at, (await w.surfaces()).ready]); };
    await look("T1");
    w.advance(TEST_REVIEW_GIVE_UP_MS);
    expect(await w.pass()).toBe("ended");
    await look("the pass ended the reviews");
    w.advance(10 * MINUTE);
    workflow.verification = { ...full, recordedAt: new Date(w.now()).toISOString() };
    await look("T2");
    await w.pass();
    await look("after the pass");
    expect(readyAt).toEqual([["T1", false], ["the pass ended the reviews", true], ["T2", true], ["after the pass", true]]);
    expect(w.calls).toEqual({ review: 0, kind: 0 });
  });

  // FOUND (not fixed): the pass did not run for the whole of the limit and the hold's extra minutes (it was not asked, or was down), and nothing ended the reviews. The reader's own bound then reads the owed kind review as ended, and Ready
  // shows from it; checks recorded for this code after that start the clock again, the kind review is asked, and the answer (the detail decides its parent and no test carries it) takes the Ready back. It needs a pass that does not run
  // for 2 h 5 min on a task that waits for the merge, then checks recorded for the same code after that; no step offered while a task waits for the merge records checks for the code it holds (`recordWorkflowVerification` is VERIFY's).
  it("FOUND: with the pass never run, a Ready read from the reader's bound is taken back when late checks start the clock", async () => {
    const w = await pageProvedWorld();
    const { workflow, full } = await untilT1(w);
    const readyAt: Array<[string, boolean | undefined]> = [];
    const look = async (at: string) => { readyAt.push([at, (await w.surfaces()).ready]); };
    await look("T1");
    w.advance(LATE);
    await look("T1 + 2 h 10 min");
    workflow.verification = { ...full, recordedAt: new Date(w.now()).toISOString() };
    await look("T2");
    await w.pass();
    await look("after the pass");
    expect(readyAt).toEqual([["T1", false], ["T1 + 2 h 10 min", true], ["T2", false], ["after the pass", false]]);
  });
});

describe("late checks and an end the pass made before them", () => {
  // Kills: a code the sweep gave up on, with checks recorded after the end: the asker never asks again once it gave up (so nothing is held for), the rerun checks' rows read "being reviewed" for good, or Ready is shown.
  // The next pass ends them as it ends any row the end never saw (`afterTestsEnded`), with no call: Checking until then, Couldn't check after, never Ready.
  it("the pass ended the reviews before the late checks: the next pass ends the rerun checks' rows with no call; Couldn't check for good, never Ready", async () => {
    const w = await world(answersFine, { shape: TWO });
    await keepTask(w);
    const workflow = w.task.workflow as unknown as { verification: Verification };
    const full = { ...workflow.verification };
    workflow.verification = { ...full, candidateDigest: "d".repeat(64) };
    w.advance(TEST_REVIEW_GIVE_UP_MS);
    expect(await w.pass()).toBe("ended");
    workflow.verification = { ...full, recordedAt: new Date(w.now()).toISOString() };
    const before = await w.surfaces();
    expect([before.ready, before.ask.state]).toEqual([false, "checking"]);
    const readings: unknown[] = [];
    for (let step = 0; step < 6; step += 1) {
      await w.pass();
      const s = await w.surfaces();
      readings.push([s.ready, s.held, s.ask.state]);
      w.advance(step < 2 ? MINUTE : 60 * MINUTE);
    }
    expect(readings).toEqual(Array(6).fill([false, 0, "could_not_check"]));
    expect(w.calls).toEqual({ review: 0, kind: 0 });
  });

  // Kills: attempts used up before the late checks leaving the reader holding for a review that will not be asked: the first pass ends it with no call; the card reads Checking until then and Couldn't check after, never Ready.
  it("the looks were used up before the late checks: Checking until the first pass, then Couldn't check, no call", async () => {
    const w = await world(answersFine, { shape: TWO });
    await keepTask(w);
    const workflow = w.task.workflow as unknown as { verification: Verification };
    const full = { ...workflow.verification };
    workflow.verification = { ...full, candidateDigest: "d".repeat(64) };
    await w.store.update({ key: verifiedFilesKey(w.workspace, CODE.digest), ops: [change.set(["testReviewSweeps"], TEST_REVIEW_SWEEPS_MAX)], condition: when.present() });
    w.advance(LATE);
    workflow.verification = { ...full, recordedAt: new Date(w.now()).toISOString() };
    const before = await w.surfaces();
    expect([before.ready, before.held, before.ask.state]).toEqual([false, 3, "checking"]);
    expect(await w.pass()).toBe("ended");
    const after = await w.surfaces();
    expect([after.ready, after.held, after.ask.state]).toEqual([false, 0, "could_not_check"]);
    expect(w.calls).toEqual({ review: 0, kind: 0 });
  });

  // Kills: a hold that moves with every rerun for ever. Checks rerun again and again before the limit each time: the card reads Checking (never Ready) while they come, the reviews are asked, and once they stop the hold ends at the latest by the limit plus the extra minutes after the last.
  it("repeated reruns: never Ready on the way, and the hold ends after the last one", async () => {
    const w = await world((ids, _n, kind) => (kind ? kindsOf(ids, "detail") : JSON.stringify({ answers: ids.map((id) => ({ id, ...P("behaviour", false) })) })), { shape: TWO });
    await keepTask(w);
    const workflow = w.task.workflow as unknown as { verification: Verification };
    const full = { ...workflow.verification };
    for (let rerun = 0; rerun < 5; rerun += 1) {
      w.advance(90 * MINUTE);
      workflow.verification = { ...full, recordedAt: new Date(w.now()).toISOString() };
      const s = await w.surfaces();
      expect(s.ready, `rerun ${String(rerun)}`).toBe(false);
    }
    w.advance(TEST_REVIEW_HOLD_MS + MINUTE);
    for (let minute = 0; minute < 4; minute += 1) { await w.pass(); w.advance(MINUTE); }
    const end = await w.surfaces();
    expect(end.held).toBe(0);
    expect(end.ask.state).not.toBe("checking");
    expect(end.ready).toBe(false);
  });
});

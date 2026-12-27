// OP-HOLD 1225, hole 5: a task that has ENDED (merged, its pull requests merged or closed, closed) and whose test review was never asked, or was still owed when it ended, reads "Couldn't check: Rovara's test could not be reviewed"
// (the existing fixed words) on every surface, never "being reviewed": no pending review (the merge gate's flag, the card's Checking), never Proven, and it causes nothing: no model call, no write, no pull request call (so no message to
// Slack or Linear, which are told by what the task writes). An open task is unaffected, and a settled row keeps its own words.
import { describe, expect, it } from "vitest";
import { reviewPendingCount, TEST_REQUIREMENT_WORDS } from "@agentx/contracts";
import { taskHasEnded, withEndedReviews } from "../../packages/broker/src/core/proof/review-owed.js";
import { answersFine, keyOf, kindReviewKeyFor, P, world, type Reply, type Shape, type Surfaces, type World, type WorldOptions } from "../support/review-owed-world-1225.js";
import { TierReviewCapError } from "../../packages/broker/src/core/build-step/tier-review-calls.js";

const TWO: Shape = { checks: 2, tree: "flat", tag: "detail", page: false };
const COULDNT = TEST_REQUIREMENT_WORDS.review_not_checked;
const BEING_REVIEWED = TEST_REQUIREMENT_WORDS.review_not_asked;
const ENDED: ReadonlyArray<readonly [string, WorldOptions]> = [
  ["a merged task (stage MERGED, pull request merged)", { stage: "MERGED", prState: "MERGED" }],
  ["a task whose pull request merged", { prState: "MERGED" }],
  ["a task whose pull request closed", { prState: "CLOSED" }],
  ["a closed task", { closed: true }],
];
const ran = (kind: "behaviour" | "detail", pass = true) => ({ ran: true as const, verdict: { checks: { pass, reason: "r" }, failsForRightReason: { pass: true, reason: "r" }, real: { pass: true, reason: "r" }, kind } });

/** Every surface says it: no word of "being reviewed" anywhere, nothing pending, nothing Proven, the ask not checking. */
function expectNothingPending(s: Surfaces, label: string): void {
  const everything = [s.line, s.body, s.verdict?.heading ?? "", JSON.stringify(s.summary), JSON.stringify(s.ask)].join("\n");
  expect(everything, label).not.toContain(BEING_REVIEWED);
  expect(everything, label).not.toMatch(/Still checking|⚠ Checking/u);
  expect(s.held, label).toBe(0);
  expect(reviewPendingCount(s.summary), label).toBe(0);
  expect(s.summary.requirements.some((requirement) => requirement.reviewPending === true || requirement.state === "checking"), label).toBe(false);
  expect(s.ask.state, label).not.toBe("checking");
  expect(s.refusal?.kind, label).not.toBe("pending");
  expect(s.final, label).toBe(true);
}
/** ... and, where no review was ever asked, nothing reads Proven either. */
function expectCouldntCheck(s: Surfaces, label: string): void {
  expectNothingPending(s, label);
  expect(s.ready, label).toBe(false);
  expect(Object.values(s.results).includes("proven"), label).toBe(false);
}

describe("a finished task whose test review was never asked", () => {
  // Kills: the live wording: a merged or closed task reading "Rovara's test is being reviewed" and Checking for good (the ask stayed at "checking", the channel line said "Still checking", the pull request said "⚠ Checking").
  it.each(ENDED)("%s reads Couldn't check on every surface", async (_label, options) => {
    const w = await world(answersFine, { shape: TWO, ...options });
    const s = await w.surfaces();
    expectCouldntCheck(s, "never asked");
    expect(Object.values(s.reasons)).toEqual(["review_not_checked", "review_not_checked", "review_not_checked"]);
    expect(s.summary.requirements.map((requirement) => `${requirement.state}:${requirement.reason ?? ""}`)).toEqual(Array(3).fill("could_not_check:Rovara's test could not be reviewed"));
    expect(s.ask.state).toBe("could_not_check");
    expect(s.body).toContain("couldn't check");
  });

  // Kills: a requirement whose checks were only partly asked (one answered, the other never) reading "being reviewed" on a finished task.
  it.each(ENDED)("%s with one of two checks answered and the other never asked", async (_label, options) => {
    const w = await world(answersFine, { shape: TWO, ...options });
    await w.keep(keyOf("1.2", "proposed-1"), "1.2", ran("detail", false));
    expectCouldntCheck(await w.surfaces(), "partly asked");
  });

  // Kills: an open task changing: it still reads "being reviewed", pending, Checking, as before and as the hold reads it.
  it("an open task is unaffected", async () => {
    const w = await world(answersFine, { shape: TWO });
    const s = await w.surfaces();
    expect(s.reasons["1.1"]).toBe("review_not_asked");
    expect(s.ask.state).toBe("checking");
    expect(reviewPendingCount(s.summary)).toBe(3);
    expect(s.body).toContain("being reviewed");
  });

  // Kills: settled rows on a finished task changing their words: the same kept answers read the same on an open task and on a finished one, row by row (a pass stays Proven, a failed review keeps the reviewer's reason).
  it.each(ENDED)("%s: settled rows keep their words", async (_label, options) => {
    const seed = async (w: World) => {
      for (const id of ["1", "1.1", "1.2"]) await w.keep(keyOf(id), id, ran("behaviour"));
      await w.keep(keyOf("1.2", "proposed-1"), "1.2", ran("detail", false)); await w.keep(keyOf("1.2", "proposed-2"), "1.2", ran("detail", false));
      await w.keep(kindReviewKeyFor("1.2"), "1.2", ran("detail"));
    };
    const open = await world(answersFine, { shape: TWO }); await seed(open);
    const w = await world(answersFine, { shape: TWO, ...options }); await seed(w);
    const [kept, s] = [await open.surfaces(), await w.surfaces()];
    expect(s.reasons).toEqual(kept.reasons);
    expect(s.results).toEqual(kept.results);
    expect(s.reasons["1.2"]).toBe("review_failed");
    expect(s.summary.requirements.some((requirement) => requirement.reviewPending === true)).toBe(false);
  });

  it.each([["an outage whose attempts are used", { ran: false as const, failure: "cap" }, 3, "review_not_checked"], ["a final malformed answer", { ran: false as const, failure: "malformed" }, 1, "review_not_checked"], ["a review that failed", ran("behaviour", false), 1, "review_failed"]] as const)("%s keeps its reason on a finished task", async (_label, outcome, attempts, reason) => {
    const w = await world(answersFine, { shape: { checks: 1, tree: "flat", tag: "behaviour", page: false }, prState: "MERGED" });
    for (const id of ["1", "1.1", "1.2"]) await w.keep(keyOf(id, "proposed-1"), id, outcome, attempts);
    const open = await world(answersFine, { shape: { checks: 1, tree: "flat", tag: "behaviour", page: false } });
    for (const id of ["1", "1.1", "1.2"]) await open.keep(keyOf(id, "proposed-1"), id, outcome, attempts);
    expect((await w.surfaces()).reasons).toEqual((await open.surfaces()).reasons);
    expect(Object.values((await w.surfaces()).reasons).every((value) => value === reason || value === undefined)).toBe(true);
  });
});

describe("a task that ends while a review is owed", () => {
  const outage: Reply = (ids, n, kind) => { if (kind) return JSON.stringify({ answers: ids.map((id) => ({ id, kind: "detail" })) }); if (n === 2 || n === 3) throw new TierReviewCapError(); return JSON.stringify({ answers: ids.map((id) => ({ id, ...(id === "1.2" ? P("detail", false) : P("behaviour")) })) }); };
  // Kills: a hold that outlives the task: the window of the hold (a review owed) ends with the task: it reads "Couldn't check", not "being reviewed", and the asker is never woken.
  it.each([["merged", "merged"], ["closed", "closed"], ["its pull request closed", "pull-request-closed"]] as const)("it ends %s: held before, Couldn't check after, and nothing is asked or written", async (_label, how) => {
    const w: World = await world(outage, { shape: TWO });
    await w.minute();                                    // the first pass: check 2 was an outage
    const before = await w.surfaces();
    expect(before.held).toBeGreaterThan(0);
    expect(before.body).toContain("being reviewed");
    w.ended(how);
    const after = await w.surfaces();
    expectNothingPending(after, how);
    expect(after.reasons["1.2"]).toBe("review_failed");
    expect(after.summary.requirements.find((requirement) => requirement.id === "1")?.reviewPending).toBeUndefined();
    expect(Object.values(after.reasons).every((reason) => reason !== "review_not_asked")).toBe(true);
    // Nothing is asked, written or sent for it, whatever runs afterwards (the merge job, the reviews pass, hours of waiting).
    const callsBefore = { ...w.calls }; const hostBefore = w.host.calls;
    const writes = await w.writesDuring(async () => { for (let i = 0; i < 3; i += 1) await w.minute(); w.advance(3 * 3_600_000); await w.mergeJob(); await w.pass(); await w.surfaces(); });
    expect(w.calls).toEqual(callsBefore);
    expect(w.host.calls, "no pull request is read or rewritten").toBe(hostBefore);
    expect(writes, "nothing is written, so no message is sent").toBe(0);
    expectNothingPending(await w.surfaces(), `${how}, later`);
  });
});

describe("a task that ends before its first review was asked", () => {
  // Kills: the card kept at "being reviewed" for good when the task merged or closed before the pass asked anything.
  it.each([["merged", "merged"], ["closed", "closed"], ["its pull request closed", "pull-request-closed"]] as const)("it ends %s with nothing asked: Couldn't check", async (_label, how) => {
    const w = await world(answersFine, { shape: TWO });
    const open = await w.surfaces();
    expect(open.held).toBe(3);
    w.ended(how);
    expectCouldntCheck(await w.surfaces(), how);
    expect(w.calls).toEqual({ review: 0, kind: 0 });
  });
});

describe("a finished task causes nothing", () => {
  // Kills: the words change waking something: reading a finished task's proof makes no call, no write, no pull request update, and the merge job puts nothing on the reviews pass's list.
  it.each(ENDED)("%s: no model call, no write, no pull request call", async (_label, options) => {
    const w = await world(answersFine, { shape: TWO, ...options });
    let due = 0;
    const writes = await w.writesDuring(async () => { for (let i = 0; i < 3; i += 1) { due += await w.mergeJob(); await w.pass(); await w.surfaces(); } });
    expect(due).toBe(0);
    expect(w.calls).toEqual({ review: 0, kind: 0 });
    expect(writes).toBe(0);
  });
});

describe("the one place the words come from", () => {
  it("taskHasEnded: stage, record, or any pull request merged or closed (OP-REPOS 1225); an open task, a task with no pull request yet and one that only gave its place back (`releasedAt`: a failed preparation) are not", () => {
    expect(taskHasEnded({}, { stage: "MERGED" })).toBe(true);
    expect(taskHasEnded({}, { stage: "CLOSED" })).toBe(true);
    expect(taskHasEnded({ closedAt: "2026-12-20T00:00:00.000Z" }, {})).toBe(true);
    const placeGivenBack = { closedAt: undefined, releasedAt: "2026-12-20T00:00:00.000Z" };
    expect(taskHasEnded(placeGivenBack, { stage: "WAIT_FOR_MERGE", pullRequests: [{ state: "OPEN" }] as never })).toBe(false);
    expect(taskHasEnded(placeGivenBack, { stage: "MERGED" })).toBe(true);
    expect(taskHasEnded({}, { pullRequests: [{ state: "MERGED" }, { state: "CLOSED" }] as never })).toBe(true);
    expect(taskHasEnded({}, { pullRequests: [{ state: "MERGED" }, { state: "OPEN" }] as never })).toBe(true);
    expect(taskHasEnded({}, { pullRequests: [] })).toBe(false);
    expect(taskHasEnded({}, { stage: "WAIT_FOR_MERGE" })).toBe(false);
  });
  it("withEndedReviews rewrites only the test rule's 'being reviewed', and returns the same table when nothing reads it", async () => {
    const w = await world(answersFine, { shape: TWO });
    const { table } = await w.surfaces();
    const rewritten = withEndedReviews(table, true);
    expect(rewritten.rows.every((row) => row.ruleVerdict?.reason === "review_not_checked" && row.ruleVerdict.words === COULDNT && row.result === "passed")).toBe(true);
    expect(withEndedReviews(table, false)).toBe(table);
    expect(withEndedReviews(rewritten, true)).toBe(rewritten);
  });
});

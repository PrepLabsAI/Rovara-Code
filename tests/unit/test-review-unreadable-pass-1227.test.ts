// OP-RULES 1227 (H2): the review pass after a complete reply that did not read. ONE extra ask in total, whatever mix of cut and unreadable replies comes, across passes and across a server that wrote the old final `malformed`; a no that
// shows is never asked again; an ended task asks nothing and reads as it did. Every surface (page rows, the pull request text, the Check, Merge) reads the same. No paid call.
import { describe, expect, it } from "vitest";
import { TEST_REQUIREMENT_WORDS } from "@agentx/contracts";
import { TierReviewAnswerCut } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { ANSWER_CUT, ANSWER_CUT_AGAIN } from "../../packages/broker/src/core/build-step/test-review.js";
import { readKeptRow } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { answersFine, keyOf, kindReviewKeyFor, kindsOf, P, world, type Shape, type World } from "../support/review-owed-world-1225.js";

const UNTESTED: Shape = { checks: 1, tree: "flat", tag: "detail", page: false, detailTested: false };
const BEHAVIOUR: Shape = { checks: 1, tree: "flat", tag: "behaviour", page: false };
const J = JSON.stringify;
const COULDNT = TEST_REQUIREMENT_WORDS.review_not_checked;
const entries = (ids: string[], over: Record<string, unknown> = {}): object[] => ids.map((id) => ({ id, ...P("behaviour"), ...over }));
/** A complete reply that does not read (an extra key that holds only `true`) and shows no "no". */
const UNREADABLE_CLEAN = (ids: string[]): string => J({ answers: entries(ids), complete: true });
/** The same, with one requirement's question answered no. */
const UNREADABLE_NO = (ids: string[]): string => J({ answers: [...entries(ids.slice(0, 1), { real: { pass: false, reason: "mocks it" } }), ...entries(ids.slice(1))], complete: true });
const cutText = (): never => { throw new TierReviewAnswerCut("{\"answers\":["); };

/** Passes of the system, one minute apart: the merge job and the reviews pass. */
async function minutes(w: World, count = 8): Promise<void> { for (let at = 0; at < count; at += 1) await w.minute(); }
/** What is kept for each test-review key of the code, as the row reads it now. */
async function keptOf(w: World): Promise<Record<string, string>> {
  const row = await readKeptRow(w.deps, w.workspace, (w.task as { workflow: { candidate: { digest: string } } }).workflow.candidate.digest);
  return Object.fromEntries(Object.entries(row?.rules.reviews ?? {}).filter(([key]) => key.startsWith("check:proposed-1#")).map(([key, outcome]) => [key.split("#claim:")[1]!, outcome?.ran ? "ran" : outcome!.failure]));
}
const reviewCalls = (w: World): number => w.calls.review;
const fine = (ids: string[]): string => answersFine(ids, 0, false);

describe("one extra ask after a reply that did not read", () => {
  // Kills: the reply kept final at once (the old `malformed`): the reviewer would never be asked again and the rows stay "couldn't check".
  it("a reply that did not read and shows no 'no' is asked once more, and the answer that comes is kept", async () => {
    const w = await world((ids, n, kind) => (kind ? fine(ids) : n === 1 ? UNREADABLE_CLEAN(ids) : fine(ids)), { shape: BEHAVIOUR });
    await minutes(w);
    expect(reviewCalls(w)).toBe(2);
    expect(Object.values(await keptOf(w))).toEqual(["ran", "ran", "ran"]);
    const s = await w.surfaces();
    expect(Object.values(s.reasons)).not.toContain("review_not_checked");
  });

  // Kills: a third paid ask (the extra ask bought again by a later pass), or a second unreadable reply read as anything but final.
  it("a second unreadable reply is final: two calls, never a third, whatever number of later passes", async () => {
    const w = await world((ids, _n, kind) => (kind ? fine(ids) : UNREADABLE_CLEAN(ids)), { shape: BEHAVIOUR });
    await minutes(w, 12);
    expect(reviewCalls(w)).toBe(2);
    expect(Object.values(await keptOf(w))).toEqual([ANSWER_CUT_AGAIN, ANSWER_CUT_AGAIN, ANSWER_CUT_AGAIN]);
    const s = await w.surfaces();
    expect(Object.values(s.reasons)).toEqual(Array(3).fill("review_not_checked"));
    expect(s.summary.requirements.every((requirement) => requirement.state === "could_not_check" && requirement.reason === "Rovara's test could not be reviewed")).toBe(true);
    for (const text of [s.line, s.body, s.verdict?.heading ?? ""]) expect(text).not.toContain(TEST_REQUIREMENT_WORDS.review_not_asked);
    expect(s.body).toContain("couldn't check");
    expect(s.ready).toBe(false);
  });

  // Kills: a visible "no" asked again (a second draw at a no), or the no read as a pass.
  it("a reply that did not read and shows a no is final at once: one call, and the no's requirement is never Proven", async () => {
    const w = await world((ids, _n, kind) => (kind ? fine(ids) : UNREADABLE_NO(ids)), { shape: BEHAVIOUR });
    await minutes(w, 10);
    expect(reviewCalls(w)).toBe(1);
    expect(Object.values(await keptOf(w))).toEqual([ANSWER_CUT_AGAIN, ANSWER_CUT_AGAIN, ANSWER_CUT_AGAIN]);
    expect(Object.values((await w.surfaces()).results)).not.toContain("proven");
  });

  // Kills: a cut answer and an unreadable one each getting their own extra ask (two extra asks, whatever the order).
  it.each([
    ["a cut answer, then an unreadable one", (ids: string[], n: number) => (n === 1 ? cutText() : UNREADABLE_CLEAN(ids))],
    ["an unreadable reply, then a cut answer", (ids: string[], n: number) => (n === 1 ? UNREADABLE_CLEAN(ids) : cutText())],
    ["a cut answer twice", () => cutText()],
    ["an unreadable reply twice", (ids: string[]) => UNREADABLE_CLEAN(ids)],
  ])("%s: two calls in all and final", async (_label, script) => {
    const w = await world(((ids, n, kind) => (kind ? fine(ids) : script(ids, n))), { shape: BEHAVIOUR });
    await minutes(w, 12);
    expect(reviewCalls(w)).toBe(2);
    expect(Object.values(await keptOf(w))).toEqual([ANSWER_CUT_AGAIN, ANSWER_CUT_AGAIN, ANSWER_CUT_AGAIN]);
  });

  // Kills: an outage between the two asks using up the extra ask (or buying a third).
  it("an outage between the unreadable reply and the re-ask does not use up the re-ask", async () => {
    const w = await world(((ids, n, kind) => { if (kind) return fine(ids); if (n === 1) return UNREADABLE_CLEAN(ids); if (n === 2) throw new Error("outage"); return fine(ids); }), { shape: BEHAVIOUR });
    await minutes(w, 12);
    expect(Object.values(await keptOf(w))).toEqual(["ran", "ran", "ran"]);
  });
});

describe("an answer kept as malformed before this rule", () => {
  const seed = async (w: World, attempts: number): Promise<void> => { for (const id of ["1", "1.1", "1.2"]) await w.keep(keyOf(id), id, { ran: false, failure: "malformed" }, attempts); };

  // Kills: the old final `malformed` never asked again on an open task, or asked more than once.
  it("kept after one ask, on an open task: asked once more, and read as `answer_cut` until then", async () => {
    const w = await world((ids) => fine(ids), { shape: BEHAVIOUR });
    await seed(w, 1);
    expect(Object.values(await keptOf(w))).toEqual([ANSWER_CUT, ANSWER_CUT, ANSWER_CUT]);
    await minutes(w);
    expect(reviewCalls(w)).toBe(1);
    expect(Object.values(await keptOf(w))).toEqual(["ran", "ran", "ran"]);
  });

  // Kills: a second paid ask after the one the old server (or this one) already made: a malformed kept after more than one ask is final.
  it("kept after more than one ask (a server that did not know the rule asked once more): final, never asked", async () => {
    const w = await world((ids) => fine(ids), { shape: BEHAVIOUR });
    await seed(w, 2);
    await minutes(w);
    expect(reviewCalls(w)).toBe(0);
    expect(Object.values(await keptOf(w))).toEqual(["malformed", "malformed", "malformed"]);
    expect(Object.values((await w.surfaces()).reasons)).toEqual(Array(3).fill("review_not_checked"));
  });

  // Kills: the re-ask of an old malformed answer being unreadable again and then asked a third time.
  it("its re-ask unreadable again is final: one call", async () => {
    const w = await world((ids, _n, kind) => (kind ? fine(ids) : UNREADABLE_CLEAN(ids)), { shape: BEHAVIOUR });
    await seed(w, 1);
    await minutes(w, 12);
    expect(reviewCalls(w)).toBe(1);
    expect(Object.values(await keptOf(w))).toEqual([ANSWER_CUT_AGAIN, ANSWER_CUT_AGAIN, ANSWER_CUT_AGAIN]);
  });

  // Kills: an ended task asking (a call, a write, a code host read), or reading differently from before.
  it.each([["merged", "merged"], ["its pull request closed", "pull-request-closed"], ["closed", "closed"]] as const)("a task that has ended (%s) asks nothing and reads Couldn't check on every surface", async (_label, how) => {
    const w = await world((ids) => fine(ids), { shape: BEHAVIOUR });
    await seed(w, 1);
    const before = (await w.surfaces()).results;
    w.ended(how);
    const writes = await w.writesDuring(async () => { await minutes(w, 4); });
    expect(reviewCalls(w)).toBe(0);
    expect(w.host.calls).toBe(0);
    expect(writes).toBe(0);
    const s = await w.surfaces();
    expect(Object.values(s.reasons)).toEqual(Array(3).fill("review_not_checked"));
    expect(s.summary.requirements.map((requirement) => requirement.reason)).toEqual(Array(3).fill("Rovara's test could not be reviewed"));
    expect(s.line + s.body).not.toContain(TEST_REQUIREMENT_WORDS.review_not_asked);
    expect(s.body).toContain("couldn't check");
    expect(Object.values(s.results).includes("proven")).toBe(false);
    void before; void COULDNT;
  });
});

describe("the text/kind review and the line that is kept", () => {
  // Kills: the kind review keeping the old final reading of a reply that does not read (H2 reaches both reviews), or asking it more than once.
  it("a kind review reply that does not read and shows nothing is asked once more; one that is unreadable twice is final", async () => {
    const asksTwice = await world((ids, n, kind) => (kind ? (n === 1 ? J(ids.map((id) => ({ id, kind: "detail" }))) : kindsOf(ids, "detail")) : answersFine(ids, n, false)), { shape: UNTESTED });
    const events: Array<Record<string, unknown>> = [];
    (asksTwice.deps as unknown as { log: (event: Record<string, unknown>) => void }).log = (event) => { events.push(event); };
    await minutes(asksTwice);
    expect(asksTwice.calls.kind).toBe(2);
    expect(events.filter((event) => event["event"] === "kind_review.unreadable")).toHaveLength(1);
    const final = await world((ids, n, kind) => (kind ? J(ids.map((id) => ({ id, kind: "detail" }))) : answersFine(ids, n, false)), { shape: UNTESTED });
    await minutes(final, 12);
    expect(final.calls.kind).toBe(2);
    const row = await readKeptRow(final.deps, final.workspace, (final.task as { workflow: { candidate: { digest: string } } }).workflow.candidate.digest);
    const kept = Object.entries(row?.rules.reviews ?? {}).filter(([key]) => key.includes("#kind"));
    expect(kept.length).toBeGreaterThan(0);
    for (const [, outcome] of kept) expect(outcome).toEqual({ ran: false, failure: ANSWER_CUT_AGAIN });
    void kindReviewKeyFor;
  });

  // Kills: the kind review asking again a reply (that does not read) whose entry disputes the kind the planner tagged: a second draw could only loosen the row.
  it("a kind review reply that does not read and disputes the planner's kind is final at once", async () => {
    const w = await world((ids, n, kind) => (kind ? J(ids.map((id) => ({ id, kind: "behaviour" }))) : answersFine(ids, n, false)), { shape: UNTESTED });
    await minutes(w, 10);
    expect(w.calls.kind).toBe(1);
  });

  // Kills: the line holding a word of the reply, or no line at all (the length, the kind of misread and the counts are all it may hold).
  it("each unreadable reply writes one line of numbers and words, never a word of the reply", async () => {
    const events: Array<Record<string, unknown>> = [];
    const w = await world((ids, n, kind) => (kind ? fine(ids) : n === 1 ? J({ answers: entries(ids, { checks: { pass: true, reason: "SECRETREASON" } }), complete: true }) : fine(ids)), { shape: BEHAVIOUR });
    (w.deps as unknown as { log: (event: Record<string, unknown>) => void }).log = (event) => { events.push(event); };
    await minutes(w);
    const lines = events.filter((event) => event["event"] === "test_review.unreadable");
    expect(lines).toHaveLength(1);
    for (const key of ["askAgain", "length", "misread", "stopReason", "stopped", "taskId"]) expect(lines[0], key).toHaveProperty(key);
    expect(typeof lines[0]!["length"]).toBe("number");
    expect(lines[0]).toMatchObject({ askAgain: 3, stopped: 0, misread: "wrong_shape", stopReason: "complete" });
    expect(JSON.stringify(events)).not.toContain("SECRETREASON");
  });
});

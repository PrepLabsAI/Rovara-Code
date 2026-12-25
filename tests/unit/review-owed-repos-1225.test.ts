// OP-REPOS 1225: a task with SEVERAL pull requests, some merged or closed and some open. "Ended" was read two ways: the hold said a review is askable only while NO pull request is merged or closed (`reviewsCanBeAskedLater`), and the
// reading of a never-asked review said the task has ended only when EVERY pull request is merged or closed (`taskHasEnded`). A task with one of each fell between them: nothing owed (no hold), not ended (no "Couldn't check"), and the
// review pass never asks it (`publishedAndOpen` wants every pull request open): the rows read "Rovara's test is being reviewed" for good, and Merge of the open pull request was refused as Checking for good. Both now read ONE
// meaning, `pullRequestEnded`: a task with any pull request merged or closed is one the pass will never ask for, so a review it never had reads "Couldn't check", which a person can accept (an open pull request is never blocked for good).
import { describe, expect, it } from "vitest";
import { mergeProofRefusal, mergeProofStandingOf, reviewPendingCount, tickBasisOf, TEST_REQUIREMENT_WORDS } from "@agentx/contracts";
import { TEST_REVIEW_GAVE_UP, TEST_REVIEW_GIVE_UP_MS, TEST_REVIEW_HOLD_MS } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { taskHasEnded } from "../../packages/broker/src/core/proof/review-owed.js";
import { answersFine, CODE, keyOf, P, world, type Shape, type Surfaces, type World } from "../support/review-owed-world-1225.js";
import { verifiedFilesKey } from "../../packages/broker/src/core/build-step/changed-files.js";
import { keepTask, standing, storedProof } from "../support/review-owed-stored-1225.js";
import { twoRepos, type PullRequestState } from "../support/review-owed-repos-1225.js";

const TWO: Shape = { checks: 2, tree: "flat", tag: "detail", page: false };
const BEING_REVIEWED = TEST_REQUIREMENT_WORDS.review_not_asked;
const MIXES: ReadonlyArray<readonly [string, readonly [PullRequestState, PullRequestState]]> = [
  ["the merged one first, the other open", ["MERGED", "OPEN"]], ["the merged one last", ["OPEN", "MERGED"]],
  ["the closed one first, the other open", ["CLOSED", "OPEN"]], ["the closed one last", ["OPEN", "CLOSED"]],
];
const ran = (kind: "behaviour" | "detail", pass = true) => ({ ran: true as const, verdict: { checks: { pass, reason: "r" }, failsForRightReason: { pass: true, reason: "r" }, real: { pass: true, reason: "r" }, kind } });
const MINUTE = 60_000;

/** A world of two pull requests, one in each repository, in these states. */
async function severalWorld(states: readonly [PullRequestState, PullRequestState], initialText = "") {
  const w = await world(answersFine, { shape: TWO });
  const repos = await twoRepos(w, states, initialText);
  await keepTask(w);
  return { w, ...repos };
}
/** Every surface says it: no word of "being reviewed", nothing pending, the ask not checking. */
function expectNothingPending(s: Surfaces, label: string): void {
  const everything = [s.line, s.body, s.verdict?.heading ?? "", JSON.stringify(s.summary), JSON.stringify(s.ask)].join("\n");
  expect(everything, label).not.toContain(BEING_REVIEWED);
  expect(everything, label).not.toMatch(/Still checking|⚠ Checking/u);
  expect(s.held, label).toBe(0);
  expect(reviewPendingCount(s.summary), label).toBe(0);
  expect(s.ask.state, label).not.toBe("checking");
  expect(s.refusal?.kind, label).not.toBe("pending");
  expect(s.final, label).toBe(true);
}
/** The reading of what every surface shows, compared whole. */
const readingOf = (s: Surfaces) => ({ ready: s.ready, ask: s.ask, held: s.held, refusal: s.refusal, standing: s.standing, results: s.results, reasons: s.reasons, line: s.line, final: s.final });

describe("one pull request ended and one open, the test review never asked", () => {
  // Kills: the cause. The mixed task reading "being reviewed" for good (held, pending, Checking, Merge refused as pending) on every surface at once.
  it.each(MIXES)("%s: Couldn't check on every surface, never Proven, never Ready", async (_label, states) => {
    const { w } = await severalWorld(states);
    const s = await w.surfaces();
    expectNothingPending(s, "never asked");
    expect(s.ready).toBe(false);
    expect(Object.values(s.results).includes("proven")).toBe(false);
    expect(Object.values(s.reasons)).toEqual(["review_not_checked", "review_not_checked", "review_not_checked"]);
    expect(s.ask.state).toBe("could_not_check");
    expect(s.body).toContain("couldn't check");
  });

  // Kills: any surface that reads a mixed task differently from the task whose pull requests both ended (the oracle: the same code, never asked, both ended).
  it.each(MIXES)("%s reads exactly as the task whose pull requests have both ended", async (_label, states) => {
    const { w } = await severalWorld(states);
    const ended = await severalWorld(states.map((state) => (state === "OPEN" ? "MERGED" : state)) as unknown as readonly [PullRequestState, PullRequestState]);
    expect(readingOf(await w.surfaces())).toEqual(readingOf(await ended.w.surfaces()));
  });

  // Kills: the hold ending only by a pass that never asks: before, at and well past the bound, with the pass and the merge job running, the reading is the same, and the pass spends nothing and writes nothing.
  it.each(MIXES)("%s: the same reading before and after the bound, through every pass, with nothing asked or written", async (_label, states) => {
    const { w, writes } = await severalWorld(states);
    const first = readingOf(await w.surfaces());
    for (let minute = 0; minute < 3; minute += 1) { await w.minute(); }
    expect(readingOf(await w.surfaces())).toEqual(first);
    w.advance(TEST_REVIEW_HOLD_MS + MINUTE);
    for (let minute = 0; minute < 3; minute += 1) { await w.minute(); w.advance(MINUTE); }
    expect(readingOf(await w.surfaces())).toEqual(first);
    expect(w.calls).toEqual({ review: 0, kind: 0 });
    // Only the open pull request's text is written, once (the end's reading of it: the second test below); nothing else.
    expect(writes).toEqual([states[0] === "OPEN" ? "fx-web" : "fx-api"]);
  });

  // Kills: a requirement whose checks were only partly asked (one answered, the other never) reading "being reviewed" on a mixed task; the settled answer keeps its own words.
  it.each(MIXES)("%s with one of two checks answered and the other never asked", async (_label, states) => {
    const { w } = await severalWorld(states);
    await w.keep(keyOf("1.2", "proposed-1"), "1.2", ran("detail", false));
    const s = await w.surfaces();
    expectNothingPending(s, "partly asked");
    expect(s.ready).toBe(false);
    expect(Object.values(s.results).includes("proven")).toBe(false);
  });
});

describe("one pull request ended and one open, the test review answered or owed", () => {
  // Kills: a settled answer withdrawn because another pull request merged: the proof the reviews gave stays as it was when both were open, the open pull request reads what it read.
  it.each(MIXES)("%s: a review answered before the merge keeps its Proven and its Ready", async (_label, states) => {
    const { w, setState } = await severalWorld(["OPEN", "OPEN"]);
    await w.pass();
    const before = readingOf(await w.surfaces());
    expect(Object.values(before.results)).toEqual(["proven", "proven", "proven"]);
    expect(before.ready).toBe(true);
    setState("fx-web", states[0]); setState("fx-api", states[1]);
    expect(readingOf(await w.surfaces())).toEqual(before);
  });

  // Kills: a review owed (in the pass's hands, nothing answered yet) that stays "being reviewed" for good once one pull request merges: from then on the pass never asks it, so it reads Couldn't check, never Ready.
  it.each(MIXES)("%s: a review owed when the first ended reads Couldn't check from then on", async (_label, states) => {
    const { w, setState } = await severalWorld(["OPEN", "OPEN"]);
    const owed = await w.surfaces();
    expect(owed.held).toBe(3);
    setState("fx-web", states[0]); setState("fx-api", states[1]);
    const s = await w.surfaces();
    expectNothingPending(s, "owed, then ended");
    expect(s.ready).toBe(false);
    expect(Object.values(s.reasons)).toEqual(["review_not_checked", "review_not_checked", "review_not_checked"]);
  });

  // Kills: both pull requests open changing: the review is still owed and reads "being reviewed", as the hold says.
  it("both open is unaffected: still being reviewed, held", async () => {
    const { w } = await severalWorld(["OPEN", "OPEN"]);
    const s = await w.surfaces();
    expect(s.held).toBe(3);
    expect(Object.values(s.reasons)).toEqual(["review_not_asked", "review_not_asked", "review_not_asked"]);
    expect(s.ask.state).toBe("checking");
    expect(s.ready).toBe(false);
    void P;
  });
});

describe("the open pull request of a task whose other pull request ended is never blocked for good", () => {
  // Kills: Merge of the open pull request refused as "pending" for good (no tick or reason can stand for it), and a partial merge that then fails leaving the task there: the first merges, the second fails, and the person is asked
  // what they can answer (a tick on the parts the proof could not check), and the tick they give for exactly those parts goes through.
  it.each(MIXES)("%s: the standing the merge press reads asks a tick and takes it", async (_label, states) => {
    const { w, setState } = await severalWorld(["OPEN", "OPEN"]);
    const whileBothOpen = mergeProofStandingOf((await standing(w))!.summary);
    expect(mergeProofRefusal(whileBothOpen, {})?.kind).toBe("pending");
    // The press merges the first pull request; the second fails (the host said no): what is left is one merged and one open.
    setState("fx-web", states[0]); setState("fx-api", states[1]);
    await keepTask(w);
    const left = mergeProofStandingOf((await standing(w))!.summary);
    expect(left.reviewPending ?? 0).toBe(0);
    expect(mergeProofRefusal(left, {})?.kind).toBe("needs_input");
    const unchecked = left.couldNotCheck + (left.uncheckedChecks?.length ?? 0) + (left.notProvenCount ?? 0);
    expect(unchecked).toBeGreaterThan(0);
    expect(mergeProofRefusal(left, { acceptUnchecked: unchecked, acceptBasis: tickBasisOf(left) })).toBeUndefined();
    // And the proof the store would keep for the code is the same final reading, never a pending one.
    const stored = await storedProof(w);
    expect(JSON.stringify(stored ?? "")).not.toContain(BEING_REVIEWED);
  });
});

describe("the rewrite an end the table makes asks for, with several pull requests", () => {
  // Kills: the mark noting only some of the pull requests (the others keep the text written while the rows were held, "being reviewed", for good), a text written again on every later pass, and a text a person edited meanwhile written over.
  for (const edited of [false, true]) {
    it(`${edited ? "a text a person edited meanwhile is left alone, the others are rewritten once" : "every pull request's text is rewritten once, and no more on later passes"}`, async () => {
      const { w, writes, bodies } = await severalWorld(["OPEN", "OPEN"]);
      w.advance(TEST_REVIEW_GIVE_UP_MS + MINUTE);
      const store = w.store as unknown as { update: (input: { key: { sk: string }; ops: Array<{ path?: unknown; value?: unknown }> }) => Promise<unknown> };
      const real = store.update.bind(store);
      let blind = true;
      store.update = async (input) => {
        // The asker's own end is the write that is lost, so the table's end is the one that settles the rows.
        const answers = input.ops.filter((op) => Array.isArray(op.path) && op.path[0] === "reviews");
        if (!blind || !input.key.sk.startsWith("TEST_REVIEWS#") || answers.length === 0 || !answers.every((op) => (op.value as { failure?: string }).failure === TEST_REVIEW_GAVE_UP)) return real(input);
        blind = false;
        return real({ ...input, ops: input.ops.filter((op) => !(Array.isArray(op.path) && ["reviews", "attempts", "askedTexts"].includes(op.path[0] as string))) });
      };
      await w.mergeJob();
      expect(await w.pass()).toBe("ended");
      // The asker's own rewrite, made while the rows were still held: every pull request's text, once, and it says so.
      expect([...writes].sort()).toEqual(["fx-api", "fx-web"]);
      for (const name of ["fx-api", "fx-web"]) expect(bodies.get(name)).toMatch(/being reviewed/iu);
      if (edited) bodies.set("fx-api", "A person wrote this.");
      for (let tick = 0; tick < 8; tick += 1) { await w.mergeJob(); w.advance(MINUTE); await w.pass(); }
      // The table's end marked EVERY pull request: each text is written once more, never again; a text a person edited is theirs.
      expect([...writes].sort()).toEqual(edited ? ["fx-api", "fx-web", "fx-web"] : ["fx-api", "fx-api", "fx-web", "fx-web"]);
      expect(bodies.get("fx-web")).not.toMatch(/being reviewed/iu);
      if (edited) expect(bodies.get("fx-api")).toBe("A person wrote this."); else expect(bodies.get("fx-api")).not.toMatch(/being reviewed/iu);
      expect(w.calls).toEqual({ review: 0, kind: 0 });
    });
  }
});

describe("the open pull request's text of a task whose other pull request ended", () => {
  const WAS = "Rovara wrote this while the test was being reviewed (Rovara's test is being reviewed).";
  // Kills: the open pull request's text left saying "being reviewed" for good after the other one merged (the merge job never verifies such a task again), the text of the merged or closed one written, a text a person
  // edited written over, the rewrite repeated on every tick, and anything asked or verified for the task.
  for (const [label, states] of [["the first merged", ["MERGED", "OPEN"]], ["the last merged", ["OPEN", "MERGED"]], ["the first closed", ["CLOSED", "OPEN"]], ["the last closed", ["OPEN", "CLOSED"]]] as const) {
    for (const edited of [false, true]) {
      it(`${label}${edited ? ", a person edited the open text" : ""}: the open text is rewritten once; the ended one and a person's edit are left alone`, async () => {
        const { w, writes, bodies } = await severalWorld(["OPEN", "OPEN"], WAS);
        const open = states[0] === "OPEN" ? "fx-web" : "fx-api";
        const ended = open === "fx-web" ? "fx-api" : "fx-web";
        // The other pull request ends (merged or closed) while the texts say a review is owed.
        const workflow = w.task.workflow as unknown as { pullRequests: Array<{ repositoryId: string; state: string }> };
        workflow.pullRequests.forEach((entry, index) => { entry.state = states[index]!; });
        await keepTask(w);
        if (edited) bodies.set(open, "A person wrote this.");
        const rows = async () => (await w.store.get(verifiedFilesKey(w.workspace, CODE.digest)))!;
        let due = 0;
        for (let tick = 0; tick < 10; tick += 1) { due += await w.mergeJob(); w.advance(MINUTE); }
        expect(writes, "one write, for the open pull request only (none where a person edited it)").toEqual(edited ? [] : [open]);
        expect(bodies.get(ended)).toBe(WAS);
        if (edited) expect(bodies.get(open)).toBe("A person wrote this."); else {
          expect(bodies.get(open)).not.toMatch(/being reviewed/iu);
          expect(bodies.get(open)).toContain("couldn't check");
        }
        expect((await rows())["descriptionEndMarked"]).toBe(true);
        expect((await rows())["descriptionPending"] ?? []).toEqual([]);
        // Nothing was asked and nothing was put on the review pass's list: only the text is retried.
        expect(due).toBe(0);
        expect(w.calls).toEqual({ review: 0, kind: 0 });
      });
    }
  }

  // Kills: a rewrite for a task whose reviews were all answered (nothing is left unasked, so its text is already the settled one), and a task with no verified row (nothing to mark).
  it("a task whose reviews were all answered is marked and written nothing", async () => {
    const { w, writes } = await severalWorld(["OPEN", "OPEN"], WAS);
    await w.pass();
    const before = writes.length;
    const workflow = w.task.workflow as unknown as { pullRequests: Array<{ state: string }> };
    workflow.pullRequests[0]!.state = "MERGED";
    await keepTask(w);
    for (let tick = 0; tick < 4; tick += 1) { await w.mergeJob(); w.advance(MINUTE); }
    expect(writes.length).toBe(before);
  });
});

describe("what counts as an ended task", () => {
  // Kills: the second reading of "ended" that left a mixed task in neither state.
  it("taskHasEnded: any pull request merged or closed, the stage, the record; none, or all open, is not", () => {
    expect(taskHasEnded({}, { pullRequests: [{ state: "MERGED" }, { state: "OPEN" }] as never })).toBe(true);
    expect(taskHasEnded({}, { pullRequests: [{ state: "OPEN" }, { state: "CLOSED" }] as never })).toBe(true);
    expect(taskHasEnded({}, { pullRequests: [{ state: "MERGED" }, { state: "CLOSED" }] as never })).toBe(true);
    expect(taskHasEnded({}, { pullRequests: [{ state: "OPEN" }, { state: "UNKNOWN" }] as never })).toBe(false);
    expect(taskHasEnded({}, { pullRequests: [] })).toBe(false);
    expect(taskHasEnded({}, { stage: "WAIT_FOR_MERGE" })).toBe(false);
  });
});
export type { World };

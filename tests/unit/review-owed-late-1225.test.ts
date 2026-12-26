// OP-HOLD 1225, round three (the second independent review): the code verified later than the hold's bound, a read that fails while the pull request's text is written, and the mutants the first fixes left.
//   A. When the bound ends and the code was never verified, a requirement whose review was never answered reads "Couldn't check" (the existing fixed words) on every surface: never Proven, never Ready, no proven row above it; a person
//      merges with the usual "couldn't check" tick; a later verify starts the review as usual and the reading may improve, never from Ready back.
//   B. A read that fails while a description is written: nothing is written (no text that says a review is owed for good), the description stays pending and is tried again, at most `DESCRIPTION_TRIES_MAX` times.
//   C. The surviving mutants: the bound counted from older code, a missing row taken for a failed one (the card's count, the page's read, the Check), a failed look that is no failure, the just-verified look not handed on.
import { describe, expect, it } from "vitest";
import { mergeAskOf, mergeProofRefusal } from "@agentx/contracts";
import { DESCRIPTION_TRIES_MAX, verifiedFilesKey } from "../../packages/broker/src/core/build-step/changed-files.js";
import { readProofOfTask, requirementProofOf } from "../../packages/broker/src/core/build-step/requirement-proof.js";
import { createPullRequestVerdictSource } from "../../packages/broker/src/core/build-step/pull-request-verdict.js";
import { TEST_REVIEW_HOLD_MS } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { answersFine, CODE, HEAD, kindsOf, P, world, type Reply, type Shape, type World, type WorldOptions } from "../support/review-owed-world-1225.js";
import { keepTask, standing, storedProof, verify, withFailingRead } from "../support/review-owed-stored-1225.js";
import { ORG } from "../support/service-host.js";

const MINUTE = 60_000;
const UNTESTED: Shape = { checks: 1, tree: "flat", tag: "detail", page: false, detailTested: false };
const TWO: Shape = { checks: 2, tree: "flat", tag: "detail", page: false };
const asBehaviour: Reply = (ids, _n, kind) => (kind ? kindsOf(ids, "behaviour") : JSON.stringify({ answers: ids.map((id) => ({ id, ...P("behaviour") })) }));
const COULDNT = "Couldn't check: Rovara's test could not be reviewed";

/** Behaviours proved by a page check alone, and one implementation detail no test reaches: its kind review is the only review owed. */
async function pageProved(reply: Reply, options: WorldOptions = {}): Promise<World> {
  const w = await world(reply, { shape: { ...UNTESTED, page: true }, ...options });
  w.plan.checks!.proves = {};
  w.plan.pageChecks![0]!.proves = ["1", "1.1"];
  return w;
}
const askNow = async (w: World) => { const read = await readProofOfTask(w.deps, w.task as never, w.task.workflow); return read.kind === "read" ? mergeAskOf(read.summary) : undefined; };
async function verified(w: World): Promise<void> {
  expect(await verify(w)).toBe("verified");
  w.task.workflow = (await readTask(w.deps, w.task.taskId))!.workflow!;
}
/** What every surface says now, in the words a person reads. */
async function everySurface(w: World) {
  const s = await w.surfaces();
  const count = await requirementProofOf(w.deps, w.task as never, w.task.workflow);
  const check = await createPullRequestVerdictSource(w.deps)({ task: { orgId: ORG, taskId: w.task.taskId }, repositoryId: "fx-web", number: 1, headSha: HEAD } as never);
  return { s, count, check };
}

describe("A: the code was never verified within the bound of its checks", () => {
  // Kills: the reader letting go at the bound with the review never asked (the card reads Proven and Ready, and a late verify takes it back); a Couldn't-check reading that is still "being reviewed" (a pending hold nobody ends);
  // a proven row above the unanswered one staying Proven; no way to merge.
  it("kind review never asked: Couldn't check on every surface, never Proven or Ready, nothing pending, and a person merges with the tick", async () => {
    const w = await pageProved(asBehaviour, { noVerifiedRow: true });
    await keepTask(w);
    w.advance(TEST_REVIEW_HOLD_MS - MINUTE);
    const before = await everySurface(w);
    expect(before.s.ask.state, "inside the bound: still being reviewed").toBe("checking");
    w.advance(MINUTE);
    const { s, count, check } = await everySurface(w);
    expect(s.ready).toBe(false);
    expect(s.ask.primary).toBe(false);
    expect(s.held, "nothing is pending: no review is being asked").toBe(0);
    expect(s.refusal?.kind).toBe("needs_input");
    expect(s.results["1"], "the proven row above the unanswered one").not.toBe("proven");
    expect(s.results["1.2"]).not.toBe("proven");
    expect(s.reasons["1.2"]).toBe("review_not_checked");
    expect(s.reasons["1"]).toBe("review_not_checked");
    expect(s.body).toContain(COULDNT);
    expect(s.body).not.toContain("being reviewed");
    expect(s.line).not.toMatch(/^(Proven|Still checking)/u);
    expect(count?.proven ?? 0, "the card's count does not count the parent").toBeLessThan(count?.total ?? 1);
    expect(check?.heading ?? "").not.toMatch(/\b(\d+) of \1 (behaviours|requirements) proven/u);
    // The usual tick: the person accepts the number of requirements that could not be checked, and the merge goes on.
    const unchecked = (s.standing as { couldNotCheck?: number }).couldNotCheck ?? 0;
    expect(unchecked).toBeGreaterThan(0);
    expect(mergeProofRefusal(s.standing, {})?.kind).toBe("needs_input");
    expect(mergeProofRefusal(s.standing, { acceptUnchecked: unchecked })).toBeUndefined();
    // The store keeps what the merge route reads (never Ready).
    await standing(w);
    const stored = await storedProof(w);
    expect(stored === undefined || !mergeAskOf(stored).primary).toBe(true);
  });

  it("the tests of a check never reviewed (two checks, no verify): Couldn't check, never Proven", async () => {
    const w = await world(answersFine, { shape: TWO, noVerifiedRow: true });
    await keepTask(w);
    w.advance(TEST_REVIEW_HOLD_MS - MINUTE);
    expect((await w.surfaces()).ask.state).toBe("checking");
    w.advance(MINUTE);
    const s = await w.surfaces();
    expect(s.ready).toBe(false);
    expect(s.held).toBe(0);
    expect(Object.values(s.results).includes("proven")).toBe(false);
    expect(s.body).toContain(COULDNT);
    expect(s.refusal?.kind).toBe("needs_input");
  });

  // Kills: a bound counted from anything but the checks of THIS code: no verify, no pull request, a pull request that never took the push all read the same.
  it("no pull request yet (a stage that waited for a person), a pull request on other code, or none: the same reading once the bound is past", async () => {
    for (const how of ["no pull request", "pull request on other code"] as const) {
      const w = await pageProved(asBehaviour, { noVerifiedRow: true });
      const entries = w.task.workflow.pullRequests as Array<{ candidateDigest: string }>;
      if (how === "no pull request") (w.task.workflow as { pullRequests: unknown[] }).pullRequests = []; else for (const entry of entries) entry.candidateDigest = "f".repeat(64);
      await keepTask(w);
      w.advance(TEST_REVIEW_HOLD_MS - MINUTE);
      expect((await w.surfaces()).ask.state, how).toBe("checking");
      w.advance(MINUTE);
      const s = await w.surfaces();
      expect(s.ask.primary, how).toBe(false);
      expect(s.body, how).toContain(COULDNT);
      expect(s.held, how).toBe(0);
    }
  });

  // Kills: the late verify going back to Ready (the reviewer's defect), a Couldn't check that never improves, and a reading that withdraws Ready: the card is never Ready until the answer is read, and Ready is not shown and taken back.
  it.each([["the detail is read as a detail", answersFine, true], ["the detail is read as a behaviour no test proves", asBehaviour, false]] as const)(
    "the verify comes late and the review is asked (%s): Checking, then the answer's reading; never Ready before it",
    async (_label, reply, improves) => {
      const w = await pageProved(reply, { noVerifiedRow: true });
      await keepTask(w);
      w.advance(TEST_REVIEW_HOLD_MS + 30 * MINUTE);
      const seen: Array<boolean | undefined> = [(await askNow(w))?.primary];
      expect((await w.surfaces()).body).toContain(COULDNT);
      await verified(w);
      const checking = await w.surfaces();
      seen.push(checking.ask.primary);
      expect(checking.ask.state, "the review is owed again: being reviewed").toBe("checking");
      await w.pass();
      const after = await w.surfaces();
      seen.push(after.ask.primary);
      expect(after.held).toBe(0);
      expect(after.body).not.toContain("being reviewed");
      if (improves) expect(after.ready, "the reading improved").toBe(true);
      else expect(after.ready).toBe(false);
      expect(seen.indexOf(true) === -1 || seen.slice(seen.indexOf(true)).every((value) => value === true), `Ready is never taken back: ${JSON.stringify(seen)}`).toBe(true);
    },
  );

  // Kills: the reading counted from a verify that is the older code's, or from the first check ever: a round of new code has its own checks and its own bound.
  it("a clock of the older code's checks does not end the new code's hold (the bound is of THIS code's checks)", async () => {
    const w = await pageProved(asBehaviour, { noVerifiedRow: true });
    const workflow = w.task.workflow as unknown as { candidate: unknown; verification: { candidateDigest: string; recordedAt: string } };
    // The checks on record are the older code's, from a day ago; this code has none of its own.
    workflow.verification = { ...workflow.verification, candidateDigest: "e".repeat(64), recordedAt: new Date(Date.parse(workflow.verification.recordedAt) - 24 * 60 * MINUTE).toISOString() };
    const s = await w.surfaces();
    expect(s.proof?.testReviewOwed, "no checks of this code: no clock to count from, so nothing is held on a guess").toBeUndefined();
    expect(s.proof?.testReviewNeverAsked, "and the older code's clock reads nothing of this code").toBeUndefined();
    expect(s.body).not.toContain(COULDNT);
    expect(CODE.digest).not.toBe("e".repeat(64));
  });
});

describe("B: a read that fails while a description is written", () => {
  /** The pull request's text, as the host keeps it, and every write to it. */
  function hostBody(w: World): { text: () => string; writes: string[] } {
    const state = { body: "", writes: [] as string[] };
    const host = (w.deps as unknown as { codeHosts: { require(kind: string, name: string): Record<string, unknown> } }).codeHosts.require("code-host", "fake");
    host["getChangeRequest"] = async () => ({ state: "open", headRevision: HEAD, body: state.body, sourceBranch: "rovara/x", targetBranch: "main", ref: { url: "https://github.com/acme/fx-web/pull/1" } });
    host["updateChangeRequest"] = async (_ref: unknown, input: { body: string }) => { state.body = input.body; state.writes.push(input.body); };
    return { text: () => state.body, writes: state.writes };
  }
  const putRecord = (w: World) => w.store.put({ item: { pk: w.workspace.pk, sk: "PULL_REQUEST#fx-web#0000000001", entityType: "PULL_REQUEST", body: "", repositoryId: "fx-web", number: 1 } });
  const owes = /being reviewed|still checking/iu;

  // Kills: a failed read counted as a successful write: the text said a review is owed for good (nothing is owed) and the description was taken as written. The text has never been written here: the first write fails its read,
  // nothing is written, the row says the description is owed, and the merge job's retry writes it, with the words of the settled proof.
  it("the text never written: a failed read at the first write writes nothing and keeps it pending; the retry writes the settled text", async () => {
    const w = await pageProved(answersFine, { noVerifiedRow: true });
    await keepTask(w);
    await putRecord(w);
    const host = hostBody(w);
    const store = w.store as unknown as { get(request: { sk?: string; key?: { sk?: string } }): Promise<unknown> };
    const get = store.get.bind(w.store);
    let failing = true;
    store.get = async (request) => { if (failing && JSON.stringify(request).includes("TEST_REVIEWS#")) throw new Error("injected read failure"); return get(request); };
    expect(await verify(w)).toBe("verified");
    expect(host.writes, "no text is written from a proof that could not be read").toEqual([]);
    const row = (await w.store.get(verifiedFilesKey(w.workspace, CODE.digest)))!;
    expect(row["descriptionPending"]).toEqual([1]);
    failing = false;
    store.get = get;
    for (let minute = 0; minute < 8; minute += 1) await w.minute();
    expect(host.text()).not.toBe("");
    expect(host.text()).not.toMatch(owes);
    expect(((await w.store.get(verifiedFilesKey(w.workspace, CODE.digest)))!)["descriptionPending"]).toEqual([]);
  });

  // Kills: a read that keeps failing using up the tries meant for a code host that keeps refusing (OP-EVIDENCE-HOLD 1226: a text not written because a read failed is no try; the limit of `DESCRIPTION_TRIES_MAX` stays for a host that fails, pinned in evidence-hold-round2-1226). It is asked of no host, written never, and written by the first pass that reads.
  it("a read that keeps failing: no host is asked, no try is used, the text stays owed and is written once the read works", async () => {
    const w = await pageProved(answersFine, { noVerifiedRow: true });
    await keepTask(w);
    await putRecord(w);
    const host = hostBody(w);
    const store = w.store as unknown as { get(request: unknown): Promise<unknown> };
    const get = store.get.bind(w.store);
    store.get = async (request) => { if (JSON.stringify(request).includes("TEST_REVIEWS#")) throw new Error("injected read failure"); return get(request); };
    await verify(w);
    for (let minute = 0; minute < 3 * DESCRIPTION_TRIES_MAX; minute += 1) { w.advance(MINUTE); await verify(w); }
    expect(host.writes).toEqual([]);
    const row = (await w.store.get(verifiedFilesKey(w.workspace, CODE.digest)))!;
    expect(row["descriptionTries"]).toBe(0);
    expect(row["descriptionPending"]).toEqual([1]);
    store.get = get;
    for (let minute = 0; minute < 8; minute += 1) await w.minute();
    expect(host.writes.length, "written by the first pass that reads").toBeGreaterThan(0);
    expect(((await w.store.get(verifiedFilesKey(w.workspace, CODE.digest)))!)["descriptionPending"]).toEqual([]);
  });
});

describe("C: the mutants the first fixes left", () => {
  // Kills: a missing row taken for a failed one in the card's count (no count before the files are verified).
  it("before the verify the card's count exists (a missing row is not a failed read), and a failed read gives none", async () => {
    const w = await pageProved(answersFine, { noVerifiedRow: true });
    expect((await requirementProofOf(w.deps, w.task as never, w.task.workflow))?.total).toBeGreaterThan(0);
    const failing = await withFailingRead(w, 0, () => requirementProofOf(w.deps, w.task as never, w.task.workflow));
    expect(failing.reads).toBeGreaterThan(0);
    const store = w.store as unknown as { get(request: unknown): Promise<unknown> };
    const get = store.get.bind(w.store);
    store.get = async (request) => { if (JSON.stringify(request).includes("VERIFIED_FILES#")) throw new Error("injected"); return get(request); };
    expect(await requirementProofOf(w.deps, w.task as never, w.task.workflow)).toBeUndefined();
  });

  // Kills: `readProofOfTask` not marking a failed look (the all-or-nothing read), and marking a missing row as one.
  it("the page's read: a missing row reads, a failed look is unread", async () => {
    const w = await pageProved(answersFine, { noVerifiedRow: true });
    expect((await readProofOfTask(w.deps, w.task as never, w.task.workflow)).kind).toBe("read");
    const store = w.store as unknown as { get(request: unknown): Promise<unknown> };
    const get = store.get.bind(w.store);
    store.get = async (request) => { if (JSON.stringify(request).includes("VERIFIED_FILES#")) throw new Error("injected"); return get(request); };
    const unread = await readProofOfTask(w.deps, w.task as never, w.task.workflow);
    expect(unread.kind).toBe("unread");
    expect((unread as { reason?: string }).reason).toContain("verified_files");
  });

  // Kills: a Check verdict given on a failed look (the list is unknown), and none given on a missing row (before the verify the Check says "being reviewed").
  it("the Check: a missing row gives a verdict, a failed look gives none", async () => {
    const w = await pageProved(answersFine, { noVerifiedRow: true });
    await keepTask(w);
    const source = createPullRequestVerdictSource(w.deps);
    const input = { task: { orgId: ORG, taskId: w.task.taskId }, repositoryId: "fx-web", number: 1, headSha: HEAD } as never;
    expect(await source(input)).toBeDefined();
    const store = w.store as unknown as { get(request: unknown): Promise<unknown> };
    const get = store.get.bind(w.store);
    store.get = async (request) => { if (JSON.stringify(request).includes("VERIFIED_FILES#")) throw new Error("injected"); return get(request); };
    expect(await source(input)).toBeUndefined();
  });

  // Kills: the just-verified look not handed on: the verify reads the row it just wrote again, for the description and again after the review. One read of the row (the one that finds it not there yet) is all it makes.
  it("verify reads the verified row once: the look of what it wrote is handed on", async () => {
    const w = await pageProved(answersFine, { noVerifiedRow: true });
    await keepTask(w);
    const store = w.store as unknown as { get(request: unknown): Promise<unknown> };
    const get = store.get.bind(w.store);
    let reads = 0;
    store.get = async (request) => { if (JSON.stringify(request).includes("VERIFIED_FILES#")) reads += 1; return get(request); };
    expect(await verify(w)).toBe("verified");
    store.get = get;
    expect(reads).toBe(1);
  });
});

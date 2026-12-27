// OP-HOLD, second independent review (1225), of 4f280a77c: what the bound of a hold before the verify and a failed read at the rewrite still let through. Each defect is the rule it should hold, marked `it.fails` (the fix turns it into `it`).
import { describe, expect, it } from "vitest";
import { mergeAskOf } from "@agentx/contracts";
import { readProofOfTask } from "../../packages/broker/src/core/build-step/requirement-proof.js";
import { TEST_REVIEW_HOLD_MS } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { answersFine, HEAD, kindsOf, P, world, type Reply, type World, type WorldOptions } from "../support/review-owed-world-1225.js";
import { keepTask, verify } from "../support/review-owed-stored-1225.js";

const MINUTE = 60_000;
const asBehaviour: Reply = (ids, _n, kind) => (kind ? kindsOf(ids, "behaviour") : JSON.stringify({ answers: ids.map((id) => ({ id, ...P("behaviour") })) }));
/** Behaviours proved by a page check alone, and one implementation detail no test reaches: its kind review is the only review owed. */
async function pageProved(reply: Reply, options: WorldOptions = {}): Promise<World> {
  const w = await world(reply, { shape: { checks: 1, tree: "flat", tag: "detail", page: true, detailTested: false }, ...options });
  w.plan.checks!.proves = {};
  w.plan.pageChecks![0]!.proves = ["1", "1.1"];
  return w;
}
const askNow = async (w: World) => { const read = await readProofOfTask(w.deps, w.task as never, w.task.workflow); return read.kind === "read" ? mergeAskOf(read.summary) : undefined; };
/** Verifies the stored task and takes the workflow it wrote. */
async function verified(w: World): Promise<void> {
  expect(await verify(w)).toBe("verified");
  w.task.workflow = (await readTask(w.deps, w.task.taskId))!.workflow!;
}

describe("DEFECT 5 (rule 1): code verified later than the bound counted from its checks", () => {
  // The bound before the verify is counted from the checks (`verification.recordedAt`), the asker's two hours from the verify: past the first the card reads Ready, the verify starts the second, and the review that was always coming answers.
  // Real ways there: a review stage that waits for a person overnight and is then published; a code host that does not answer for two hours.
  it.each([["just inside the bound", TEST_REVIEW_HOLD_MS - MINUTE]])("%s: never Ready before the answer that takes it away", async (_label, late) => {
    const w = await pageProved(asBehaviour, { noVerifiedRow: true });
    await keepTask(w);
    w.advance(late);
    expect((await askNow(w))?.primary).toBe(false);
    await verified(w);
    await w.pass();
    expect((await askNow(w))?.primary).toBe(false);
  });
  it("past the bound: never Ready before the answer that takes it away", async () => {
    const w = await pageProved(asBehaviour, { noVerifiedRow: true });
    await keepTask(w);
    w.advance(TEST_REVIEW_HOLD_MS);
    const before = (await askNow(w))?.primary;
    await verified(w);
    await w.pass();
    expect((await askNow(w))?.primary, "the review is asked after all, and its answer is read").toBe(false);
    expect(before).toBe(false);
  });
  it("past the bound, the answer good: Ready is not taken back for the verify", async () => {
    const w = await pageProved(answersFine, { noVerifiedRow: true });
    await keepTask(w);
    w.advance(TEST_REVIEW_HOLD_MS);
    const before = (await askNow(w))?.primary;
    await verified(w);
    const after = (await askNow(w))?.primary;
    expect(before === true && after === false).toBe(false);
  });
});

describe("DEFECT 6: a read that fails once while the description is rewritten", () => {
  /** The pull request's text after a review pass and seven good minutes; `failAt`: the n-th read of the workspace's records after the last answer was kept fails, once. */
  async function textAfter(failAt: number): Promise<string> {
    const w = await pageProved(answersFine);
    let body = "";
    const host = (w.deps as unknown as { codeHosts: { require(kind: string, name: string): Record<string, unknown> } }).codeHosts.require("code-host", "fake");
    host["getChangeRequest"] = async () => ({ state: "open", headRevision: HEAD, body, sourceBranch: "rovara/x", targetBranch: "main", ref: { url: "https://github.com/acme/fx-web/pull/1" } });
    host["updateChangeRequest"] = async (_ref: unknown, change: { body: string }) => { body = change.body; };
    await w.store.put({ item: { pk: w.workspace.pk, sk: "PULL_REQUEST#fx-web#0000000001", entityType: "PULL_REQUEST", body: "", repositoryId: "fx-web", number: 1 } });
    const store = w.store as unknown as { get(key: { sk: string }): Promise<unknown>; update(request: { key: { sk: string } }): Promise<unknown> };
    const [get, update] = [store.get.bind(w.store), store.update.bind(w.store)];
    let pending = false; let reads = 0;
    // The rewrite notes the descriptions it owes first (`descriptionPending`), then reads the proof again: the reads counted are those after that note.
    store.update = async (request) => { const result = await update(request); if (w.calls.kind > 0 && request.key.sk.startsWith("VERIFIED_FILES#")) pending = true; return result; };
    store.get = async (key) => { if (pending) { reads += 1; if (reads === failAt) throw new Error("injected read failure"); } return get(key); };
    await w.pass();
    store.get = get; store.update = update;
    for (let minute = 0; minute < 7; minute += 1) await w.minute();
    expect(body).not.toBe("");
    expect((await askNow(w))?.primary, "the card recovered").toBe(true);
    return body;
  }
  const owes = /being reviewed|still checking/iu;
  it("with every read answered the text says the settled result", async () => { expect(await textAfter(0)).not.toMatch(owes); });
  it("one failed read: the text does not go on saying a review is owed when none is", async () => { expect(await textAfter(1)).not.toMatch(owes); });
});

describe("guards no other test reaches", () => {
  /** The same world with every read whose sort key starts with `prefix` failing. */
  const failing = async (w: World, prefix: string, run: () => Promise<void>) => {
    const store = w.store as unknown as { get(key: { sk: string }): Promise<unknown> };
    const get = store.get.bind(w.store);
    store.get = async (key) => { if (key.sk.startsWith(prefix)) throw new Error("injected read failure"); return get(key); };
    try { await run(); } finally { store.get = get; }
  };
  // Kills: a failure the kept row's reader swallows ("no row") being ignored: the settled answers were not read, so no requirement is known to be free of an owed review.
  it("the kept answers cannot be read: every requirement is held, and the next good read lets go", async () => {
    const w = await pageProved(answersFine);
    await w.pass();
    expect((await w.surfaces()).proof?.testReviewOwed).toBeUndefined();
    await failing(w, "TEST_REVIEWS#", async () => { expect([...((await w.surfaces()).proof?.testReviewOwed ?? [])].sort()).toEqual(["1", "1.1", "1.2"]); });
    expect((await w.surfaces()).proof?.testReviewOwed).toBeUndefined();
  });
  // Kills: a failed read bringing "being reviewed" back on a task that has ended (OP-EVIDENCE-HOLD 1226: and a failed read leaving a row of it Proven: it is held, in the words of an ended task, for that read only).
  it("a merged task whose kept answers cannot be read reads \"couldn't check\" for that read only, never \"being reviewed\"", async () => {
    const w = await pageProved(answersFine);
    await w.pass();
    w.ended("merged");
    await failing(w, "TEST_REVIEWS#", async () => { const s = await w.surfaces(); expect(s.proof?.readsFailed).toBe(true); expect(s.proof?.taskEnded).toBe(true); expect([...(s.proof?.testReviewOwed ?? [])].sort()).toEqual(["1", "1.1", "1.2"]); expect(s.held, "no row is 'being reviewed'").toBe(0); });
    const after = await w.surfaces();
    expect(after.proof?.testReviewOwed).toBeUndefined();
    expect(after.proof?.readsFailed).toBeUndefined();
  });
  // Kills: a code with no recorded checks and no verified row held with no end.
  it("no checks recorded and never verified: not held for good", async () => {
    const w = await pageProved(answersFine, { noVerifiedRow: true });
    delete (w.task.workflow as { verification?: unknown }).verification;
    w.advance(2 * TEST_REVIEW_HOLD_MS);
    expect((await w.surfaces()).held).toBe(0);
  });
});

// OP-HOLD, independent review (1225) of the hold at 310177522. Each defect is written as the rule it should hold and marked `it.fails` (it passes only while the defect is there; the fix turns `it.fails` into `it`); the rest are cases the
// builder's own tests do not reach: the earlier review's three defects against the new hold, and a wider property (parents proved by a page check, a detail that is a root requirement, reads made while a call is in flight, passes run
// after the two hour end, and the reader's owed set held against the ids the asker really asks).
import { describe, expect, it } from "vitest";
import { mergeAskOf } from "@agentx/contracts";
import { TierReviewAnswerCut, TierReviewCapError } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { TEST_REVIEW_GIVE_UP_MS, outcomeAfterCut, reviewIsSettled } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { verifyPublishedChanges } from "../../packages/broker/src/core/build-step/changed-files.js";
import { readProofOfTask } from "../../packages/broker/src/core/build-step/requirement-proof.js";
import { createStandingFactsSource } from "../../packages/broker/src/services/rovara-check.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { answersFine, keyOf, kindReviewKeyFor, kindsOf, P, world, type Reply, type Shape, type World, type WorldOptions } from "../support/review-owed-world-1225.js";
import { ORG } from "../support/service-host.js";

const TWO: Shape = { checks: 2, tree: "flat", tag: "detail", page: false };
const UNTESTED: Shape = { checks: 1, tree: "flat", tag: "detail", page: false, detailTested: false };
const ran = (kind: "behaviour" | "detail", pass = true) => ({ ran: true as const, verdict: { checks: { pass, reason: "r" }, failsForRightReason: { pass: true, reason: "r" }, real: { pass: true, reason: "r" }, kind } });
const down = (failure: string) => ({ ran: false as const, failure });
/** Every answer reads the detail as behaviour (its test failing): the answer that takes the parent's Proven away. */
const asBehaviour: Reply = (ids, _n, kind) => (kind ? kindsOf(ids, "behaviour") : JSON.stringify({ answers: ids.map((id) => ({ id, ...(id === "1.2" ? P("behaviour", false) : P("behaviour")) })) }));

/** A plan whose behaviours are proved by a page check alone (no test reaches them), with one implementation detail nobody tests: its kind review is the only review the code owes. */
async function pageProved(reply: Reply, options: WorldOptions = {}): Promise<World> {
  const w = await world(reply, { shape: { ...UNTESTED, page: true }, ...options });
  w.plan.checks!.proves = {};
  w.plan.pageChecks![0]!.proves = ["1", "1.1"];
  return w;
}
const askNow = async (w: World) => { const read = await readProofOfTask(w.deps, w.task as never, w.task.workflow); return read.kind === "read" ? mergeAskOf(read.summary) : undefined; };
/** The task's record in the store, so the merge job's own reader and verify can run on it. */
const keepTask = (w: World) => w.store.put({ item: { ...taskKey(w.task.taskId), entityType: "TASK", ...JSON.parse(JSON.stringify(w.task)) as object, orgId: ORG } });
const standing = async (w: World) => { const facts = await createStandingFactsSource(w.deps)({ taskId: w.task.taskId, orgId: ORG } as never); return facts.proof.kind === "summary" ? mergeAskOf(facts.proof.summary) : undefined; };
const verify = async (w: World) => verifyPublishedChanges(w.deps, (await readTask(w.deps, w.task.taskId))!, undefined, { reviewsOwed: async () => undefined });

describe("DEFECT 1 (rule 1): before the changed files are verified the owed set is empty, though the kind review is still to be asked", () => {
  // The answer that lands really does take the parent's Proven away, so Ready before it was false.
  it("the kind answer owed takes the parent's Proven away", async () => {
    const w = await pageProved(asBehaviour);
    expect((await askNow(w))?.state).toBe("checking");
    await w.minute();
    expect((await askNow(w))?.primary).toBe(false);
    expect((await w.surfaces()).parent).not.toBe("proven");
  });
  it.fails.each([
    ["the pull request is open and its files are not verified yet", (_w: World) => undefined],
    ["no pull request is open yet", (w: World) => { (w.task.workflow as { pullRequests?: unknown[] }).pullRequests = []; }],
    ["the pull request still holds the code before this one", (w: World) => { for (const entry of w.task.workflow.pullRequests as Array<{ candidateDigest: string }>) entry.candidateDigest = "f".repeat(64); }],
  ])("%s: not Ready and the parent not Proven while the kind review is to come", async (_label, before) => {
    const w = await pageProved(asBehaviour, { noVerifiedRow: true });
    before(w);
    expect((await askNow(w))?.primary).toBe(false);
    expect((await w.surfaces()).parent).not.toBe("proven");
  });
});

describe("DEFECT 2 (rule 1): an ask in flight when the two hours end", () => {
  // The reader lets go at two hours from the verify; an ask started just before it lands after it.
  it.fails("the reader does not show Ready while a call started before the end is still out", async () => {
    let phase: Reply = answersFine;
    const w = await world((ids, n, kind) => phase(ids, n, kind), { shape: TWO });
    await w.pass();
    phase = asBehaviour;
    await w.keep(keyOf("1.2", "proposed-1"), "1.2", ran("detail", false));
    await w.keep(keyOf("1.2", "proposed-2"), "1.2", down("cap"), 1);
    w.advance(TEST_REVIEW_GIVE_UP_MS - 20_000);
    const deps = w.deps as { tierReviewCall: (input: { prompt: string }) => Promise<string> };
    let during: boolean | undefined;
    deps.tierReviewCall = async (input) => { w.advance(30_000); during = (await askNow(w))?.primary; return w.callOf(input); };
    await w.pass();
    expect((await askNow(w))?.primary, "the answer withdraws it").toBe(false);
    expect(during).toBe(false);
  });
});

describe("DEFECT 3 (rule 1): a final proof stored before the owed state exists outlives the answer", () => {
  // `verifyPublishedChanges` writes the workflow (the stored proof's key) and then the verified row: a pass that reads between the two stores a final Ready under the key that stays.
  it.fails("a proof read between verify's two writes is not still Ready after the review took it away", async () => {
    const w = await pageProved(asBehaviour, { noVerifiedRow: true });
    await keepTask(w);
    const store = w.store as unknown as { put(request: { item: { sk: string } }): Promise<unknown> };
    const put = store.put.bind(w.store);
    store.put = async (request) => { if (request.item.sk.startsWith("VERIFIED_FILES#")) { store.put = put; await standing(w); } return put(request); };
    expect(await verify(w)).toBe("verified");
    w.advance(60_000);
    await w.pass();
    expect((await askNow(w))?.primary, "read afresh, it is not Ready").toBe(false);
    expect((await standing(w))?.primary).toBe(false);
  });
  it("a proof stored before verify is under another key: the verify itself lets it go", async () => {
    const w = await pageProved(asBehaviour, { noVerifiedRow: true });
    await keepTask(w);
    await standing(w);
    expect(await verify(w)).toBe("verified");
    expect((await standing(w))?.state).toBe("checking");
  });
});

describe("DEFECT 4 (rule 6): a verified row read as missing is read again", () => {
  // `reviewsStillOwed` takes the caller's row as `known`, but a row read and not there is `undefined`, the same as "not read": the row (and the workspace record it is found through) is read a second time.
  const readsOf = async (noVerifiedRow: boolean) => {
    const w = await world(answersFine, { shape: UNTESTED, noVerifiedRow });
    const store = w.store as unknown as { get(request: unknown): Promise<unknown> };
    const get = store.get.bind(w.store);
    let reads = 0;
    store.get = async (request) => { reads += 1; return get(request); };
    await askNow(w);
    return reads;
  };
  it.fails("a proof read before the verify costs no more store reads than one after it", async () => {
    expect(await readsOf(true)).toBe(await readsOf(false));
  });
});

describe("the earlier review's defects, against this hold", () => {
  const seeded = async (one: ReturnType<typeof ran> | ReturnType<typeof down>) => {
    const w = await world(answersFine, { shape: TWO });
    await w.pass();
    await w.keep(keyOf("1.2", "proposed-1"), "1.2", one);
    await w.keep(keyOf("1.2", "proposed-2"), "1.2", down("answer_cut"), 1);
    return w;
  };
  it.each([["failed", ran("detail", false)], ["left out of the reply", down("not_answered")]])("a detail whose other check's answer is final (%s) holds its parent and Merge while one answer is owed", async (_label, final) => {
    const w = await seeded(final);
    expect((await w.surfaces()).parent).not.toBe("proven");
    expect((await askNow(w))?.primary).toBe(false);
  });
  it("a detail with no test whose kind answer is owed another ask holds its parent and Merge", async () => {
    const w = await world(answersFine, { shape: UNTESTED });
    await w.pass();
    await w.keep(kindReviewKeyFor("1.2"), "1.2", down("cap"), 1);
    expect((await w.surfaces()).parent).not.toBe("proven");
    expect((await askNow(w))?.primary).toBe(false);
  });
  // Kills: a hold on the direct parent only.
  it("a review owed two levels down holds the parent and the grandparent", async () => {
    const w = await pageProved(answersFine);
    const root = w.plan.claims[0]!;
    const middle = root.children![0]!;
    middle.children = [...(middle.children ?? []), root.children!.pop()!];
    const s = await w.surfaces();
    expect(s.proof?.testReviewOwed).toEqual(["1.2"]);
    expect([s.results["1"], s.results["1.1"]]).not.toContain("proven");
  });
  // Kills: a reader that lets go for a pull request whose state is not read yet, which the asker still asks about.
  it("a pull request in state UNKNOWN is still asked, so it still holds", async () => {
    const w = await pageProved(answersFine);
    (w.task.workflow.pullRequests as Array<{ state: string }>)[0]!.state = "UNKNOWN";
    expect((await askNow(w))?.state).toBe("checking");
    await w.pass();
    expect(w.calls.kind).toBeGreaterThan(0);
  });
  it("a cut answer, a pass with no meter, a cut answer: final, never a third paid ask", () => {
    const kept = ["answer_cut", "no_meter", "answer_cut"].reduce<ReturnType<typeof outcomeAfterCut> | undefined>((earlier, failure) => outcomeAfterCut(earlier, down(failure)), undefined)!;
    expect(reviewIsSettled(kept, 3)).toBe(true);
  });
});

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const pick = <T,>(r: () => number, items: readonly T[]): T => items[Math.floor(r() * items.length) % items.length]!;

/** One generated case, run for ten passes, past the two hour end and two passes more; the first rule it breaks. */
async function broken(seed: number): Promise<string | undefined> {
  const r = rng(seed * 104_729 + 7); r(); r();
  const shape: Shape = { checks: pick(r, [1, 2] as const), tree: pick(r, ["flat", "nested"] as const), tag: pick(r, ["detail", "placement", "file-text", "behaviour"] as const), page: r() < 0.6, detailTested: r() < 0.6 };
  const [root, byPage, inside] = [r() < 0.4, shape.page && r() < 0.5, r() < 0.5];
  let asked: string[] = [];
  const reply: Reply = (ids, _n, kind) => {
    asked.push(...ids);
    const move = r();
    if (kind) { if (move < 0.35) throw new TierReviewCapError(); return kindsOf(ids, pick(r, ["detail", "behaviour", "placement", "file-text"])); }
    if (move < 0.12) throw new TierReviewCapError();
    if (move < 0.25) throw new TierReviewAnswerCut("x");
    if (move < 0.3) throw new Error("boom");
    if (move < 0.36) return "I could not decide.";
    return JSON.stringify({ answers: ids.filter(() => r() > 0.07).map((id) => ({ id, ...P(pick(r, ["behaviour", "behaviour", "detail", "file-text"]), r() > 0.25) })) });
  };
  const w = await world(reply, { shape, page: shape.page ? pick(r, ["pass", "none", "pass"] as const) : "none", meter: async () => r() > 0.1 });
  if (root) w.plan.claims.push(w.plan.claims[0]!.children!.pop()!);
  if (byPage) { w.plan.checks!.proves = shape.checks === 2 ? { "proposed-2": ["1.2"] } : {}; w.plan.pageChecks![0]!.proves = ["1", "1.1", ...(shape.tree === "nested" ? ["1.1.1"] : [])]; }
  const shown = new Set<string>(); let ready = false; let problem: string | undefined;
  const look = async (at: string) => {
    const s = await w.surfaces();
    const owed = s.proof?.testReviewOwed ?? [];
    const lost = [...shown].filter((id) => s.results[id] !== "proven");
    if (lost.length > 0) problem ??= `${at}: ${lost.join()} was Proven and is not`;
    if (ready && s.ready !== true) problem ??= `${at}: the card was Ready and is not`;
    if (s.ready === true && owed.length > 0) problem ??= `${at}: Ready with ${owed.join()} owed`;
    if (s.held > 0 && owed.length === 0) problem ??= `${at}: held with nothing owed`;
    for (const [id, result] of Object.entries(s.results)) if (result === "proven") shown.add(id);
    ready = s.ready === true;
    return owed;
  };
  const deps = w.deps as { tierReviewCall: (input: { prompt: string }) => Promise<string> };
  if (inside) deps.tierReviewCall = async (input) => { await look("while a call is out"); return w.callOf(input); };
  let owed = await look("before any pass");
  for (let pass = 1; pass <= 10 && problem === undefined; pass += 1) {
    asked = [];
    await w.minute();
    const unseen = asked.filter((id) => !owed.includes(id));
    if (unseen.length > 0) problem ??= `pass ${String(pass)}: asked ${unseen.join()}, which the reader did not say was owed`;
    owed = await look(`after pass ${String(pass)}`);
  }
  if (owed.length > 0) problem ??= `${owed.join()} still owed after ten passes with the time to ask`;
  w.advance(TEST_REVIEW_GIVE_UP_MS);
  await look("at two hours");
  for (let pass = 0; pass < 2; pass += 1) { await w.minute(); await look("after the two hour end"); }
  return problem === undefined ? undefined : `seed ${String(seed)} ${JSON.stringify({ shape, root, byPage, inside })}: ${problem}`;
}

describe("a wider property, for verified code", () => {
  it("no review withdraws what was shown, a hold always has an owed review behind it, and the asker asks nothing the reader did not say was owed", async () => {
    const failures: string[] = [];
    for (let seed = 1; seed <= 120; seed += 1) { const problem = await broken(seed); if (problem !== undefined) failures.push(problem); }
    expect(failures.slice(0, 5)).toEqual([]);
  }, 600_000);
});

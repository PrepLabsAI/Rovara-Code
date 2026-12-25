// OP-HOLD 1225, round two (the independent review's findings): a review certain to be asked later is owed now (before the files are verified, before the pull request exists, while it holds the code before this one), every hold has a
// bound from a time that already exists, the stored proof written between verify's two writes, the reader's end after the asker's, one look at the verified row, and reads that fail closed.
import { describe, expect, it } from "vitest";
import { change, mergeAskOf, type TestReviewOutcome } from "@agentx/contracts";
import { TierReviewCapError } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { reviewsStillOwed, TEST_REVIEW_GIVE_UP_MS, TEST_REVIEW_HOLD_MS, TEST_REVIEW_CLAIM_STALE_MS } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { publishedDiffKey } from "../../packages/broker/src/core/build-step/changed-files.js";
import { readProofOfTask } from "../../packages/broker/src/core/build-step/requirement-proof.js";
import { testReviewHeldOf } from "../../packages/broker/src/core/build-step/owed-reviews.js";
import { createCandidateManifest } from "../../packages/contracts/src/task-workflow-node.js";
import { answersFine, CODE, FILES, HEAD, keyOf, kindsOf, NOW, P, world, type Reply, type Shape, type World, type WorldOptions } from "../support/review-owed-world-1225.js";
import { keepTask, standing, storedProof, verify, withFailingRead } from "../support/review-owed-stored-1225.js";

const UNTESTED: Shape = { checks: 1, tree: "flat", tag: "detail", page: false, detailTested: false };
const asBehaviour: Reply = (ids, _n, kind) => (kind ? kindsOf(ids, "behaviour") : JSON.stringify({ answers: ids.map((id) => ({ id, ...(id === "1.2" ? P("behaviour", false) : P("behaviour")) })) }));
const capAlways: Reply = (ids, _n, kind) => { if (kind) throw new TierReviewCapError(); return JSON.stringify({ answers: ids.map((id) => ({ id, ...P("behaviour") })) }); };

/** 1 and 1.1 proved by a page check alone; 1.2 a detail no test carries: the kind review is the only review this code owes. */
async function pageProved(reply: Reply, options: WorldOptions = {}): Promise<World> {
  const w = await world(reply, { shape: { ...UNTESTED, page: true }, ...options });
  w.plan.checks!.proves = {};
  w.plan.pageChecks![0]!.proves = ["1", "1.1"];
  return w;
}
const read = async (w: World) => { const result = await readProofOfTask(w.deps, w.task as never, w.task.workflow); return result.kind === "read" ? result.summary : undefined; };
const askNow = async (w: World) => { const summary = await read(w); return summary === undefined ? undefined : mergeAskOf(summary); };
const owedOf = async (w: World): Promise<string[]> => [...((await w.surfaces()).proof?.testReviewOwed ?? [])];

describe("fix 1: a review certain to be asked later is owed now, and the hold has a bound from a time that already exists", () => {
  const BEFORE: ReadonlyArray<readonly [string, (w: World) => void]> = [
    ["the files are not verified yet", () => undefined],
    ["no pull request exists yet", (w) => { (w.task.workflow as { pullRequests?: unknown[] }).pullRequests = []; }],
    ["the pull request still holds the code before this one", (w) => { for (const entry of w.task.workflow.pullRequests as Array<{ candidateDigest: string }>) entry.candidateDigest = "f".repeat(64); }],
  ];

  // Kills: the live false Ready in all three windows (the kind answer "behaviour" withdrew it later), and a hold with no end: it lasts exactly to the bound, counted from when the checks of this code were recorded
  // (`workflow.verification.recordedAt`, the earliest time the code has: the verified row does not exist, a pull request may never open or take the push), and not a moment longer.
  it.each(BEFORE)("%s: not Ready, held to the bound and not past it", async (_label, before) => {
    const w = await pageProved(asBehaviour, { noVerifiedRow: true });
    before(w);
    expect((await askNow(w))?.primary).toBe(false);
    expect((await askNow(w))?.state).toBe("checking");
    expect(await owedOf(w)).toEqual(["1.2"]);
    expect((await w.surfaces()).parent).not.toBe("proven");
    w.advance(TEST_REVIEW_HOLD_MS - 1);
    expect(await owedOf(w), "one moment before the bound").toEqual(["1.2"]);
    expect((await askNow(w))?.primary).toBe(false);
    w.advance(1);
    expect(await owedOf(w), "at the bound").toEqual([]);
  });

  // Kills: the reader holding only after a successful verify: tests too (no list yet): what is known without it is held, a superset that the asker's own reading narrows once the list is there.
  it("tests: before the list is verified every requirement a check links with no settled answer is held; verified, the asker's own reading is said", async () => {
    const w = await world(answersFine, { shape: { checks: 2, tree: "flat", tag: "detail", page: false }, noVerifiedRow: true });
    expect([...(await owedOf(w))].sort()).toEqual(["1", "1.1", "1.2"]);
    await keepTask(w);
    expect(await verify(w)).toBe("verified");
    expect([...(await owedOf(w))].sort()).toEqual(["1", "1.1", "1.2"]);
    await w.minute();
    expect(await owedOf(w)).toEqual([]);
  });

  // Kills: a verify that never succeeds holding for ever: unavailable (the host does not answer) on every merge job, for as long as the bound; then released, and a host that answers again verifies and the asker asks.
  it("the verify never succeeds (the host does not answer): held while it retries, to the bound; a host that answers again ends it", async () => {
    const w = await pageProved(asBehaviour, { noVerifiedRow: true });
    await keepTask(w);
    w.host.broken = true;
    for (let i = 0; i < 4; i += 1) { expect(await verify(w)).toBe("unavailable"); expect((await askNow(w))?.primary).toBe(false); w.advance(10 * 60_000); }
    expect(await owedOf(w)).toEqual(["1.2"]);
    w.host.broken = false;
    expect(await verify(w)).toBe("verified");
    expect((await askNow(w))?.primary).toBe(false);
    await w.minute();
    expect((await askNow(w))?.primary, "the kind answer reads the detail as behaviour").toBe(false);
    expect(await owedOf(w)).toEqual([]);
    expect((await w.surfaces()).parent).not.toBe("proven");
  });

  it("the verify never succeeds and the host stays down: the hold ends at the bound all the same", async () => {
    const w = await pageProved(asBehaviour, { noVerifiedRow: true });
    await keepTask(w);
    w.host.broken = true;
    for (let t = 0; t < TEST_REVIEW_HOLD_MS; t += 30 * 60_000) { await verify(w); w.advance(30 * 60_000); }
    await verify(w);
    expect(await owedOf(w)).toEqual([]);
  });

  // Kills: a verified row with no time of its own held with no end: it ends as the asker does, by its looks (`testReviewGaveUp`), and until then it is held. No time bound exists for it: that is the finding, reported.
  it("a verified row with no verifiedAt: bounded by the sweep's looks, as the asker is", async () => {
    const w = await world(capAlways, { shape: UNTESTED, verifiedAt: null });
    let held = 0;
    for (let i = 0; i < 12; i += 1) { await w.minute(); if ((await owedOf(w)).length > 0) held += 1; }
    expect(held).toBeGreaterThan(0);
    expect(await owedOf(w)).toEqual([]);
  });
  it("a verified row with no verifiedAt and a sweep that ended its reviews: the reader says nothing is owed", async () => {
    const w = await world(answersFine, { shape: UNTESTED, verifiedAt: null });
    expect((await owedOf(w)).length).toBeGreaterThan(0);
    const key = { pk: w.workspace.pk, sk: `VERIFIED_FILES#${CODE.digest}` };
    await w.store.update({ key, ops: [change.set(["testReviewGaveUp"], true)] });
    expect(await owedOf(w)).toEqual([]);
  });
});

describe("fix 2: the proof stored between verify's two writes", () => {
  // Kills: a final Ready stored under the key the workflow write made, kept 15 minutes (`STORED_PROOF_MAX_AGE_MS`) while the review took it away. Between the two writes the reader finds no verified row: with fix 1 that holds, so it is not final, and nothing is stored.
  it("a proof read between the two writes is held, so it is not stored; read afresh and from the store it is never Ready", async () => {
    const w = await pageProved(asBehaviour, { noVerifiedRow: true });
    await keepTask(w);
    const seen: Array<{ primary: boolean | undefined; stored: boolean }> = [];
    const store = w.store as unknown as { put(request: { item: { sk: string } }): Promise<unknown> };
    const put = store.put.bind(w.store);
    store.put = async (request) => {
      if (request.item.sk.startsWith("VERIFIED_FILES#")) { store.put = put; const at = await standing(w); seen.push({ primary: at?.ask.primary, stored: (await storedProof(w)) !== undefined }); }
      return put(request);
    };
    expect(await verify(w)).toBe("verified");
    expect(seen).toEqual([{ primary: false, stored: false }]);
    expect((await standing(w))?.ask.state).toBe("checking");
    expect(await storedProof(w)).toBeUndefined();
    w.advance(60_000);
    await w.pass();
    expect((await standing(w))?.ask.primary).toBe(false);
    expect((await askNow(w))?.primary).toBe(false);
    // The review took the Proven away: whatever is stored now (it may be final) says so.
    const stored = await storedProof(w);
    expect(stored === undefined || mergeAskOf(stored).primary === false).toBe(true);
  });

  // Kills: the second write failing (the store refuses the verified row): the workflow write stands, no verified row exists, and the reader holds (kinds are owed), so no final proof is stored; the next verify writes the row and the hold goes on to the answer.
  it("the second write fails: held, nothing stored, and the next verify recovers", async () => {
    const w = await pageProved(asBehaviour, { noVerifiedRow: true });
    await keepTask(w);
    const store = w.store as unknown as { put(request: { item: { sk: string } }): Promise<unknown> };
    const put = store.put.bind(w.store);
    let failing = true;
    store.put = async (request) => { if (failing && request.item.sk.startsWith("VERIFIED_FILES#")) throw new Error("store refused"); return put(request); };
    await expect(verify(w)).rejects.toThrow("store refused");
    for (let i = 0; i < 3; i += 1) {
      const at = await standing(w);
      expect(at?.ask.primary).toBe(false);
      expect(at?.ask.state).toBe("checking");
      expect(await storedProof(w)).toBeUndefined();
      w.advance(60_000);
    }
    failing = false;
    expect(await verify(w)).toBe("verified");
    await w.pass();
    expect((await standing(w))?.ask.primary).toBe(false);
    expect((await w.surfaces()).parent).not.toBe("proven");
  });
});

describe("fix 3: the reader does not let go while an ask started before the asker's end can still be out", () => {
  const ran = (kind: "behaviour" | "detail", pass = true): TestReviewOutcome => ({ ran: true, verdict: { checks: { pass, reason: "r" }, failsForRightReason: { pass: true, reason: "r" }, real: { pass: true, reason: "r" }, kind } });
  const failsAsBehaviour: Reply = (ids, _n, kind) => (kind ? kindsOf(ids, "detail") : JSON.stringify({ answers: ids.map((id) => ({ id, ...(id === "1.2" ? P("behaviour", false) : P("behaviour")) })) }));

  // Kills: the reader ending at the asker's own end (the reviewer's DEFECT 2): a call started a minute before the end is still out three minutes later, and the answer it brings (the second check fails the detail) takes the parent's
  // Proven away. The reader holds through it: the hold is the asker's end plus the longest one ask (`TEST_REVIEW_CLAIM_STALE_MS`, the age after which a claim is taken as left by an asker that stopped), from the existing constants.
  it("an ask started a minute before the two hour end is still out past it: held in the call, and the answer takes nothing back that was shown", async () => {
    let phase: Reply = answersFine;
    const during: Array<{ ready: boolean | undefined; primary: boolean; parent: string | undefined; owed: string[] }> = [];
    let armed = false;
    const w: World = await world((ids, n, kind) => phase(ids, n, kind), {
      shape: { checks: 2, tree: "flat", tag: "detail", page: false }, verifiedAt: new Date(Date.parse(NOW) - (TEST_REVIEW_GIVE_UP_MS - 60_000)).toISOString(),
      duringCall: async () => { if (!armed) return; armed = false; w.advance(3 * 60_000); const s = await w.surfaces(); during.push({ ready: s.ready, primary: s.ask.primary, parent: s.parent, owed: [...(s.proof?.testReviewOwed ?? [])] }); },
    });
    await w.pass();
    phase = failsAsBehaviour;
    await w.keep(keyOf("1.2", "proposed-1"), "1.2", ran("detail", false));
    await w.forget(keyOf("1.2", "proposed-2"));
    armed = true;
    await w.pass();
    expect(during, "the pass asked, and the surfaces were read in the call, past the asker's end").toHaveLength(1);
    expect(during[0]!.ready, "held in the call").toBe(false);
    expect(during[0]!.primary).toBe(false);
    expect(during[0]!.parent).not.toBe("proven");
    expect(during[0]!.owed).toContain("1.2");
    const after = await w.surfaces();
    expect(after.parent).not.toBe("proven");
  });

  // Kills: the hold's length not being the asker's end plus the longest ask, from existing constants only.
  it("the hold is the asker's end plus the claim's own limit, from the existing constants", () => {
    expect(TEST_REVIEW_HOLD_MS).toBe(TEST_REVIEW_GIVE_UP_MS + TEST_REVIEW_CLAIM_STALE_MS);
    expect(TEST_REVIEW_CLAIM_STALE_MS).toBeGreaterThan(2 * 120_000);
  });
});

describe("fail closed: a read that fails is never 'nothing is owed'", () => {
  const proven = (summary: { requirements: ReadonlyArray<{ status: string }> } | undefined) => summary?.requirements.some((requirement) => requirement.status === "proven") === true;

  // A world whose every surface reads Ready and Proven: the settled one. Each read of each surface is failed in turn.
  const READY: ReadonlyArray<readonly [string, () => Promise<World>]> = [
    ["flat, two checks", () => world(answersFine, { shape: { checks: 2, tree: "flat", tag: "detail", page: false } })],
    ["a detail no test carries (kind review)", () => world(answersFine, { shape: UNTESTED })],
    ["proved by a page check alone, a detail no test carries", () => pageProved(answersFine)],
    ["a page check and two test checks, nested", () => world(answersFine, { shape: { checks: 2, tree: "nested", tag: "detail", page: true } })],
  ];
  it.each(READY)("%s: with any one read failing, no surface reads Proven, Ready or final, and the next good read recovers", async (_label, make) => {
    const w = await make();
    await w.pass();
    const good = await w.surfaces();
    expect(good.ready).toBe(true);
    // The page (the all-or-nothing read), the card's count, and the description / Check / merge ask / channel line / stored final proof (`surfaces`).
    const exercised = new Set<string>();
    let provedReads = 0;
    for (const surface of ["page", "count", "surfaces"] as const) {
      const run = async () => {
        if (surface === "page") return await read(w);
        if (surface === "count") return (await import("../../packages/broker/src/core/build-step/requirement-proof.js")).requirementProofOf(w.deps, w.task as never, w.task.workflow);
        return await w.surfaces();
      };
      const reads = (await withFailingRead(w, 0, run)).reads;
      expect(reads, `${surface} reads something`).toBeGreaterThan(0);
      for (let n = 1; n <= reads; n += 1) {
        const { result, failedAt, stack } = await withFailingRead(w, n, run);
        const label = `${surface}, read ${String(n)} failing (${failedAt ?? "?"})`;
        exercised.add(`${surface} ${(failedAt ?? "?").replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gu, "#").replace(/[0-9a-f]{64}/gu, "H")}`);
        // The proof's reads are those the proof's own reader makes (the kept reviews, the verified row, the workspace record it finds them through, the test proof, the pictures); a read a line of the description makes (who accepted a
        // finding, a person's override, the setup line, the model picks) leaves that line out when it fails and says nothing about the proof.
        if (!/proofWithKeptTestRules|lookAtVerifiedRow|verifiedRowOf|readKeptRow/u.test(stack)) continue;
        provedReads += 1;
        if (surface === "page") { const summary = result as Awaited<ReturnType<typeof read>>; if (summary !== undefined) { expect(mergeAskOf(summary).primary, label).toBe(false); expect(proven(summary) && mergeAskOf(summary).state === "proven", label).toBe(false); } }
        else if (surface === "count") { const counts = result as { proven?: number; total?: number } | undefined; if (counts !== undefined) expect((counts.proven ?? 0) < (counts.total ?? 1), label).toBe(true); }
        else { const s = result as Awaited<ReturnType<World["surfaces"]>>; expect(s.ready, label).toBe(false); expect(s.ask.primary, label).toBe(false); expect(s.final, label).toBe(false); expect(s.parent, label).not.toBe("proven"); expect(s.line, label).not.toMatch(/^Proven/u); }
      }
      // And the next good read is what it was.
    }
    expect(provedReads, "the proof's own reads were each failed").toBeGreaterThanOrEqual(6);
    expect([...exercised].some((read) => /^page .*META/u.test(read)) && [...exercised].some((read) => /TEST_REVIEWS#/u.test(read))).toBe(true);
    const again = await w.surfaces();
    expect(again.ready).toBe(true);
    expect(again.final).toBe(true);
    expect((await askNow(w))?.primary).toBe(true);
  });

  // Kills: the count (finding 7) saying Proven when the verified row could not be read: no count is sent.
  it("the card's count: a failed verified-row read is no count (a page-proved requirement never reads Proven beside a list nobody read)", async () => {
    const w = await pageProved(answersFine, { noVerifiedRow: false });
    const { requirementProofOf } = await import("../../packages/broker/src/core/build-step/requirement-proof.js");
    const store = w.store as unknown as { get(request: { sk?: string; key?: { sk?: string } }): Promise<unknown> };
    const get = store.get.bind(w.store);
    store.get = async (request) => { if (JSON.stringify(request).includes("VERIFIED_FILES#")) throw new Error("injected"); return get(request); };
    expect(await requirementProofOf(w.deps, w.task as never, w.task.workflow)).toBeUndefined();
    store.get = get;
    expect((await requirementProofOf(w.deps, w.task as never, w.task.workflow))?.total).toBeGreaterThan(0);
  });

  // Kills: a failed look at the verified row, in the window where a review is owed, read as "nothing owed" (the old `.catch(() => [])`): every requirement is held, then the next good read says exactly what is owed.
  it("a review is owed and the verified row cannot be read: every requirement is held, and the next read is exact", async () => {
    const w = await world(capAlways, { shape: UNTESTED });
    await w.minute();
    expect(await owedOf(w)).toEqual(["1.2"]);
    const store = w.store as unknown as { get(request: unknown): Promise<unknown> };
    const get = store.get.bind(w.store);
    store.get = async (request) => { if (JSON.stringify(request).includes("VERIFIED_FILES#")) throw new Error("injected"); return get(request); };
    const during = await w.surfaces();
    expect([...(during.proof?.testReviewOwed ?? [])].sort()).toEqual(["1", "1.1", "1.2"]);
    expect(during.ready).toBe(false);
    expect(during.final).toBe(false);
    store.get = get;
    expect(await owedOf(w)).toEqual(["1.2"]);
  });
});


describe("the five surviving mutants of the first review, each killed", () => {
  // Kills: a row held only because a requirement below it owes a review being counted as held on its own (`testReviewHeldOf` without the `reviewOwedBelow` filter). Through the sweep's end the mutant is EQUIVALENT in what it
  // writes (a parent with an unsettled key on a measured check reads `review_not_asked` itself, one on an unmeasured check is not Proven so is never held from below), so the table's own list is pinned: the debt is the
  // requirement below, and the parent held from below is not on it.
  it("mutant 1: the requirements the sweep ends are the ones owed, never a parent held only from below", async () => {
    const w = await pageProved(capAlways);
    await w.pass();
    const s = await w.surfaces();
    expect(s.table.rows.find((row) => row.claimId === "1")?.reviewOwedBelow, "the parent is proven above the owed kind review: held from below").toBe(true);
    expect(testReviewHeldOf(w.task.workflow, s.proof, FILES)).toEqual(["1.2"]);
  });

  // Kills: a closed pull request counted as one a review is still askable on: a task whose only pull request is closed owes nothing (the pass does not ask on it), so no hold, with no verified row, no list, nothing to wait for.
  it("mutant 2: a closed pull request holds nothing, with the files verified or not", async () => {
    for (const noVerifiedRow of [true, false]) {
      const w = await pageProved(asBehaviour, { noVerifiedRow, prState: "CLOSED" });
      expect(await owedOf(w), `verified row: ${String(!noVerifiedRow)}`).toEqual([]);
      expect((await w.surfaces()).held).toBe(0);
    }
  });
  it("mutant 2b: one pull request closed and one open is not askable later either (the asker asks on none of them)", async () => {
    const w = await pageProved(asBehaviour, { noVerifiedRow: true });
    const entries = w.task.workflow.pullRequests as Array<Record<string, unknown>>;
    entries.push({ ...entries[0]!, repositoryId: "fx-api", number: 2, state: "CLOSED" });
    expect(await owedOf(w)).toEqual([]);
  });

  // Kills: a pull request on other code counted as one the exact reading can be taken on. The check does not prove the change (`does_not_prove`: the rule reads that and never reaches a review), so on this code the asker owes nothing;
  // but the pull request holds other code, which the run's verdict is not about: what is known without the exact reading holds, until the pull request has this code (then the exact reading, here nothing, is the answer) or the bound ends it.
  it("mutant 3: a pull request on other code holds the superset; on this code the exact reading says nothing is owed", async () => {
    const w = await world(answersFine, { shape: { checks: 2, tree: "flat", tag: "behaviour", page: false } });
    const proof = (w.deps as unknown as { designReview: unknown }).designReview as { proofContext: () => Promise<{ testProof: { items: Array<{ verdict: string }> } }> };
    const original = proof.proofContext;
    proof.proofContext = async () => { const given = await original(); return { ...given, testProof: { ...given.testProof, items: given.testProof.items.map((item) => ({ ...item, verdict: "does_not_prove" })) } }; };
    const entries = w.task.workflow.pullRequests as Array<{ candidateDigest: string }>;
    const own = entries[0]!.candidateDigest;
    expect(await owedOf(w), "the pull request holds this code and no check proves the change: nothing is owed").toEqual([]);
    for (const entry of entries) entry.candidateDigest = "f".repeat(64);
    expect([...(await owedOf(w))].sort(), "the pull request holds other code").toEqual(["1", "1.1", "1.2"]);
    expect((await askNow(w))?.primary).toBe(false);
    for (const entry of entries) entry.candidateDigest = own;
    expect(await owedOf(w)).toEqual([]);
  });

  // Kills: the asker reading the table the hold made (`testReviewOwed` not cleared): a requirement held only for its kind review would read "being reviewed" on the test rule as well, and the asker would ask a test review the rule
  // never owes (here the check does not prove the change, so no test review is owed): an extra paid call. The asker asks the kind review and nothing else.
  it("mutant 4: the asker asks only what the rules owe, never a test review the hold alone makes look owed", async () => {
    const asked: string[] = [];
    const w = await world((ids, n, kind) => { asked.push(`${kind ? "kind" : "test"}:${ids.join(",")}`); return answersFine(ids, n, kind); }, { shape: { checks: 1, tree: "flat", tag: "detail", page: false } });
    const proof = (w.deps as unknown as { designReview: unknown }).designReview as { proofContext: () => Promise<{ testProof: { items: Array<{ verdict: string }> } }> };
    const original = proof.proofContext;
    proof.proofContext = async () => { const given = await original(); return { ...given, testProof: { ...given.testProof, items: given.testProof.items.map((item) => ({ ...item, verdict: "does_not_prove" })) } }; };
    expect(await owedOf(w)).toEqual(["1.2"]);
    await w.pass();
    expect(asked).toEqual(["kind:1.2"]);
    expect(await owedOf(w)).toEqual([]);
  });

  // Kills: `|| controlled` in the cheap half (a requirement to keep, shown by a control run on a check the proof did not measure, is a review of its own): without it the superset leaves out that review and the card reads Ready before the files are verified.
  it("mutant 5: a control run's check the proof did not measure is still a review the superset holds", async () => {
    const w = await world(answersFine, { shape: { checks: 1, tree: "flat", tag: "behaviour", page: false }, noVerifiedRow: true });
    const proof = (w.deps as unknown as { designReview: unknown }).designReview as { proofContext: () => Promise<{ testProof: { items: unknown[]; controlRuns?: unknown[] } }> };
    const original = proof.proofContext;
    proof.proofContext = async () => { const given = await original(); return { ...given, testProof: { ...given.testProof, items: [], controlRuns: [{ checkId: "proposed-1", command: "check", after: "passed", exitCode: 0, tests: "read", keptPassed: ["t1"], keptPassedCount: 1, controlPassedCount: 1, headPassedCount: 1, controlFailed: [], controlFailedCount: 0, regressedCount: 0 }] } }; };
    expect((await owedOf(w)).length, "the control run's check holds its requirements before the list is read").toBeGreaterThan(0);
    proof.proofContext = async () => { const given = await original(); return { ...given, testProof: { ...given.testProof, items: [] } }; };
    expect(await owedOf(w), "no measure and no control run: nothing to ask").toEqual([]);
  });
});

describe("also checked: plan words edited while a review is owed, a round that makes new code, a pull request that lags after it", () => {
  const NEW_CODE = createCandidateManifest([{ repositoryId: "fx-web", commitSha: HEAD, treeSha: "8".repeat(40), baseCommitSha: "6".repeat(40) }]);
  /** The strengthening or autofix round: the same task, new code, its checks recorded again; the pull request is still on the code before. */
  async function newRound(w: World): Promise<void> {
    // What the publication of the new code kept of the pull request's files (the host's own list, as for the first code).
    const before = (await w.store.get(publishedDiffKey(w.workspace, CODE.digest, "fx-web")))!;
    await w.store.put({ item: { ...before, ...publishedDiffKey(w.workspace, NEW_CODE.digest, "fx-web"), candidateDigest: NEW_CODE.digest } });
    const workflow = w.task.workflow as unknown as { candidate: unknown; verification: { candidateDigest: string; recordedAt: string } };
    workflow.candidate = NEW_CODE;
    workflow.verification = { ...workflow.verification, candidateDigest: NEW_CODE.digest, recordedAt: new Date(w.now()).toISOString() };
    const proof = (w.deps as unknown as { designReview: unknown }).designReview as { proofContext: () => Promise<{ testProof: object }> };
    const original = proof.proofContext;
    proof.proofContext = async () => { const given = await original(); return { ...given, testProof: { ...given.testProof, candidateDigest: NEW_CODE.digest } }; };
  }
  const surfacesOf = async (w: World) => { const s = await w.surfaces(); return { ready: s.ready, primary: s.ask.primary, owed: [...(s.proof?.testReviewOwed ?? [])].sort(), final: s.final }; };

  // Kills: a plan edited while a review is owed leaving a stale answer to count: the answer kept is for the OLD words (`askedTexts`), so it settles nothing for the new ones.
  it("plan words edited while a review is owed: the answer to the old words settles nothing, and the held set follows the new words", async () => {
    const w = await world(capAlways, { shape: UNTESTED });
    await w.minute();
    expect(await owedOf(w)).toEqual(["1.2"]);
    const claim = w.plan.claims[0]!.children![1]!;
    claim.text = "statusHandler is defined in src/status.ts and exported next to the router.";
    expect(await owedOf(w), "still owed, now for the new words").toEqual(["1.2"]);
    expect((await w.surfaces()).ready).toBe(false);
  });
  it("plan words edited after an answer settled: owed again until the new words are answered, then Ready again", async () => {
    const w = await world(answersFine, { shape: { checks: 2, tree: "flat", tag: "detail", page: false } });
    await w.pass();
    expect((await surfacesOf(w)).ready).toBe(true);
    w.plan.claims[0]!.children![0]!.text = "GET /status names the service and its build number";
    const held = await surfacesOf(w);
    expect(held.owed, "the reworded requirement is owed, and so is the one above it").toEqual(expect.arrayContaining(["1.1"]));
    expect(held.ready).toBe(false);
    expect(held.final).toBe(false);
    await w.pass();
    const after = await surfacesOf(w);
    expect(after.owed).toEqual([]);
    expect(after.ready).toBe(true);
  });

  // Kills: a new round of code Ready on the answers kept for the code before (a kept row is of one code), and a hold that lets go because the pull request has not caught up: it holds until the pull request has the code and the
  // review is asked, or the bound from the checks recorded for it ends it.
  it("a round that makes new code: not Ready on the old code's answers; held while the pull request lags; ends when it catches up and the review is asked", async () => {
    const w = await world(answersFine, { shape: UNTESTED });
    await w.pass();
    expect((await surfacesOf(w)).ready).toBe(true);
    await newRound(w);
    const lagging = await surfacesOf(w);
    expect(lagging.owed, "the reviews of the new code are owed (the check's test review, known without the list, and the kind review)").toEqual(["1.1", "1.2"]);
    expect(lagging.ready).toBe(false);
    expect(lagging.final).toBe(false);
    w.advance(30 * 60_000);
    expect((await surfacesOf(w)).owed, "still held while the pull request lags").toEqual(["1.1", "1.2"]);
    // The pull request takes the new code; the merge job verifies it; the pass asks.
    for (const entry of w.task.workflow.pullRequests as Array<{ candidateDigest: string }>) entry.candidateDigest = NEW_CODE.digest;
    await keepTask(w);
    await w.mergeJob();
    expect((await surfacesOf(w)).ready, "verified, not yet reviewed").toBe(false);
    await w.pass();
    const done = await surfacesOf(w);
    expect(done.owed).toEqual([]);
    expect(done.ready).toBe(true);
  });
  it("a round that makes new code whose pull request never catches up: the hold ends at the bound from the checks recorded for it, and not before", async () => {
    const w = await world(answersFine, { shape: UNTESTED });
    await w.pass();
    await newRound(w);
    w.advance(TEST_REVIEW_HOLD_MS - 1);
    expect((await surfacesOf(w)).owed).toEqual(["1.1", "1.2"]);
    w.advance(1);
    expect((await surfacesOf(w)).owed).toEqual([]);
  });
});

describe("the owed set itself, called with a store nobody watches", () => {
  // Kills: a failed look at the verified row read as "nothing is owed" in the owed set itself (the caller's own watch is a second line of defence, never the only one): every requirement is owed.
  it("a failed look at the verified row owes every requirement", async () => {
    const w = await world(capAlways, { shape: UNTESTED });
    const proof = (await w.surfaces()).proof!;
    const failing = { ...(w.deps as object), store: new Proxy(w.store, { get: (target, name) => (name === "get" ? async (request: unknown) => { if (JSON.stringify(request).includes("VERIFIED_FILES#")) throw new Error("injected"); return target.get(request as never); } : (target as never)[name as never]) }) };
    const owed = await reviewsStillOwed(failing as never, w.task as never, w.task.workflow, { proof, row: undefined, stamped: true });
    expect([...owed].sort()).toEqual(["1", "1.1", "1.2"]);
    const good = await reviewsStillOwed(w.deps, w.task as never, w.task.workflow, { proof, row: undefined, stamped: true });
    expect([...good].sort()).toEqual(["1.1", "1.2"]);
  });
});

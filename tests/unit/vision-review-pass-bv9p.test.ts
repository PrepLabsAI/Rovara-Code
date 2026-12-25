// BV9P: the picture check ported onto the reviews pass (Lane R / TR). Real in-memory store for the kept row, the claim and the allowance; the model is a stub call.
//
// WHAT THESE HOLD   The check can only FLAG, HOLD or LOWER a row, never raise one; a failure of the check reads "couldn't check" and leaves the row as measured; a row it could lower is held as "being checked" while the check
//                   is owed (the merge gate's structural `reviewPending`), and the hold always ends (a read, a final failure, the attempts used, or the pass's end of the owed reviews); each row is asked by one asker
//                   only, metered once per call, and a paid read is never asked again; the pass's time and Batch TR's estimate gate decide whether a call is started at all.
import { describe, expect, it } from "vitest";
import { MERGE_PROOF_WORDS, NOT_PROVEN_WHY_WORDS, VISION_CALL_PICTURE_BYTES_MAX, VISION_HELD_REASON, mergePendingWordsOf, mergeProofRefusal, mergeProofStandingOf, picturePendingCount, reviewPendingCount } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { TierReviewAnswerCut, TierReviewNoRetry, TierReviewTimeout, type TierReviewCall } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { TEST_REVIEW_COMMIT_MARGIN_MS, TEST_REVIEW_START_MIN_MS, ensureRow, testReviewsState } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { reviewsStateOf } from "../../packages/broker/src/core/build-step/changed-files.js";
import { VISION_ANSWER_CUT_ATTEMPTS_MAX, VISION_REVIEW_ATTEMPTS_MAX, VISION_REVIEW_TIMEOUT_MS, proofWithVisionAt, visionImagesOf, runVisionReviews, visionCallEstimateMs, visionReviewsKey, visionReviewsState } from "../../packages/broker/src/core/build-step/vision-review.js";
import { withVisionRead, withVisionReads } from "../../packages/broker/src/core/proof/vision-lower.js";
import { buildProofSummary } from "../../packages/broker/src/core/proof/proof-summary.js";
import type { ProofRow } from "../../packages/broker/src/core/proof/proof-table.js";
import type { ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";

const COMPANY = "org_corehost00000000000a";
const WS = "ws-1";
const DIGEST = "d1";
const TASK = { taskId: "t1", companyId: COMPANY, workspaceId: WS, project: "demo" } as never;
const WORKFLOW = { candidate: { digest: DIGEST } } as never;
// PCV: the row is asked only while a read could change it: its page check reads Proven (failed on the old code, passes on the new; the assertion names the badge).
const PLAN = { claims: [{ id: "c1", text: "The badge is green" }], pageChecks: [{ id: "pc1", route: "/orders", proves: ["c1"], expect: [{ kind: "visible", by: { text: "badge" } }] }] };
const PICTURE = { page: "/orders", before: "evidence:aa", after: "evidence:bb", consoleErrors: { before: 0, after: 0 }, failedRequests: { before: 0, after: 0 }, bytes: { before: 1, after: 1 } };
const PROOF = { plan: PLAN, pictures: [PICTURE], pageAssertions: [{ id: "pc1.1", before: "fail", after: "pass" }] } as unknown as ProofContext;

function jpeg(width: number, height: number): Uint8Array {
  return Uint8Array.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 0x3f, 0, 0xff, 0xd9]);
}
const answer = (pictures: unknown[]): string => JSON.stringify({ pictures });
const right = (id: string) => ({ id, verdict: "looks_right", reason: "matches_requirement", region: null });
const wrong = (id: string) => ({ id, verdict: "looks_wrong", reason: "wrong_colour", region: null });
/** p1 is the OLD picture, p2 the NEW one. */
const AGREES = answer([wrong("p1"), right("p2")]);
const DISAGREES = answer([wrong("p1"), wrong("p2")]);

async function world(input: { call?: TierReviewCall; meter?: () => Promise<true | false | "unavailable">; clock?: { ms: number } } = {}) {
  const store = new MemoryDocumentStore();
  await store.put({ item: { ...workspaceKey(COMPANY, WS), companyId: COMPANY, entityType: "WORKSPACE" } });
  const clock = input.clock ?? { ms: Date.parse("2026-12-19T12:00:00.000Z") };
  const calls: Array<Parameters<TierReviewCall>[0]> = [];
  let meters = 0;
  const deps = {
    store, companyId: COMPANY, now: () => new Date(clock.ms),
    tierReviewCall: async (call: Parameters<TierReviewCall>[0]) => { calls.push(call); return await (input.call ?? (async () => AGREES))(call); },
    tierReviewMeter: async () => { meters += 1; return await (input.meter ?? (async () => true as const))(); },
    browserEvidence: { pictureBytesOf: async () => jpeg(1280, 720) },
  } as never;
  const workspace = workspaceKey(COMPANY, WS);
  return { store, deps, clock, calls, meters: () => meters, workspace, proofNow: () => proofWithVisionAt(store, workspace, DIGEST, PROOF) };
}
/** A row as measured, with no rule verdict. */
const plainRow = (result: ProofRow["result"]): ProofRow => ({ claimId: "c1", requirement: "The badge is green", evidence: [], result });
const provenRow = (claimId = "c1"): ProofRow => ({ claimId, requirement: "The badge is green", evidence: [], result: "proven", ruleVerdict: { result: "proven", reason: "page_proven" as never, kind: "page", provenBy: ["page"], words: "Proven", simulatedSignIn: false } });
const tableOf = (rows: ProofRow[]) => ({ rows, notTested: [] }) as never;
const applied = (proof: ProofContext | undefined, row: ProofRow): ProofRow => withVisionReads(tableOf([row]), proof?.visionReads, PLAN, proof?.visionOwed).rows[0]!;

describe("the picture check can only flag, hold or lower a row", () => {
  it("lowers a proven row the picture check disagrees with; an agreeing read leaves it proven (never raised, never more than measured)", async () => {
    const bad = await world({ call: async () => DISAGREES });
    expect(await runVisionReviews(bad.deps, TASK, { workflow: WORKFLOW, proof: PROOF })).toBe("reviewed");
    expect(applied(await bad.proofNow(), provenRow())).toMatchObject({ result: "passed", notProvenWhy: "picture_check_disagrees", ruleVerdict: { result: "checked_not_proven", words: `Not proven: ${NOT_PROVEN_WHY_WORDS.picture_check_disagrees}` } });
    const good = await world({ call: async () => AGREES });
    await runVisionReviews(good.deps, TASK, { workflow: WORKFLOW, proof: PROOF });
    const proof = await good.proofNow();
    expect(applied(proof, provenRow())).toMatchObject({ result: "proven", vision: { signal: "agrees" } });
    // An agreeing read never makes a row stronger than its measurement.
    for (const result of ["passed", "partly_tested", "failed", "not_tested"] as const) expect(applied(proof, plainRow(result)).result).toBe(result);
  });

  it("holds a proven row as 'being checked' while its check is owed (the merge gate's structural reviewPending), and lets go once the read is kept", async () => {
    const w = await world({ call: async () => AGREES });
    const before = await w.proofNow();
    expect(before?.visionOwed).toEqual(["c1"]);
    const held = applied(before, provenRow());
    // Review F3/F4: the hold has its own reason and words; the record marks it pending (Merge refused) AND picture-pending (the refusal says screenshots, not tests).
    expect(held).toMatchObject({ result: "passed", ruleVerdict: { result: "could_not_check", reason: VISION_HELD_REASON, kind: "page", provenBy: [], words: "Not proven yet: the picture check hasn't finished" } });
    const summary = buildProofSummary({ table: tableOf([held]), checkResults: [] });
    expect(reviewPendingCount(summary), "Merge is refused while the check is owed").toBe(1);
    expect(picturePendingCount(summary)).toBe(1);
    const standing = mergeProofStandingOf(summary);
    expect(standing).toMatchObject({ reviewPending: 1, picturePending: 1 });
    expect(mergeProofRefusal(standing, {})).toEqual({ kind: "pending", words: "Rovara is still checking the screenshots; try again in a few minutes." });
    // BV9W: beside a test review still being asked, the words name both (the screenshots are not all it waits on); the tests alone keep their exact words.
    expect(mergePendingWordsOf({ reviewPending: 2, picturePending: 1 })).toBe("Rovara is still checking the tests and screenshots; try again in a few minutes.");
    expect(mergePendingWordsOf({ reviewPending: 2 })).toBe(MERGE_PROOF_WORDS.reviewPending);
    // A row that is not proven has nothing the check could lower: it is never held.
    expect(applied(before, plainRow("passed"))).toEqual(plainRow("passed"));
    await runVisionReviews(w.deps, TASK, { workflow: WORKFLOW, proof: PROOF });
    const after = await w.proofNow();
    expect(after?.visionOwed).toBeUndefined();
    expect(applied(after, provenRow()).result).toBe("proven");
    expect(reviewPendingCount(buildProofSummary({ table: tableOf([applied(after, provenRow())]), checkResults: [] }))).toBe(0);
  });

  it("a fuzz of holds and reads over every result: no row ever ends stronger than it started", () => {
    const rank = (result: string): number => ["proven", "passed", "partly_tested", "failed", "not_tested"].indexOf(result);
    const reads = [undefined, { ran: false as const, failure: "malformed" as const }, { ran: true as const, reads: [{ side: "new" as const, viewport: "desktop" as const, verdict: "looks_right" as const, reason: "matches_requirement" as const }] }];
    for (const result of ["proven", "passed", "partly_tested", "failed", "not_tested"] as const) for (const read of reads) for (const owed of [true, false]) {
      const out = withVisionRead({ ...provenRow(), result }, read === undefined ? {} : { c1: read }, PLAN, new Set(owed ? ["c1"] : []));
      expect(rank(out.result)).toBeGreaterThanOrEqual(rank(result));
    }
  });
});

describe("couldn't check on a vision failure", () => {
  it("a paid failure (the call failed after it may have reached the model) is final: the row reads couldn't check and stays as measured, never lowered, and is not asked again", async () => {
    const w = await world({ call: async () => { throw new TierReviewNoRetry(); } });
    expect(await runVisionReviews(w.deps, TASK, { workflow: WORKFLOW, proof: PROOF })).toBe("reviewed");
    const proof = await w.proofNow();
    expect(proof?.visionOwed).toBeUndefined();
    const row = applied(proof, provenRow());
    expect(row.result).toBe("proven");
    expect(row.vision?.words).toBe("Picture check: couldn't check (it failed). A picture check is never proof.");
    expect(await runVisionReviews(w.deps, TASK, { workflow: WORKFLOW, proof: PROOF })).toBe("already");
    expect(w.calls).toHaveLength(1);
  });

  it("an unpaid failure (an outage) is asked again on later passes, at most the attempts, then reads couldn't check; the row is held meanwhile and never lowered", async () => {
    const w = await world({ call: async () => { throw new Error("down"); } });
    for (let attempt = 1; attempt <= VISION_REVIEW_ATTEMPTS_MAX; attempt += 1) {
      expect(await runVisionReviews(w.deps, TASK, { workflow: WORKFLOW, proof: PROOF })).toBe("reviewed");
      const proof = await w.proofNow();
      expect(applied(proof, provenRow()).result, `attempt ${String(attempt)}`).toBe(attempt < VISION_REVIEW_ATTEMPTS_MAX ? "passed" : "proven");
    }
    expect(await runVisionReviews(w.deps, TASK, { workflow: WORKFLOW, proof: PROOF })).toBe("already");
    expect(applied(await w.proofNow(), provenRow()).vision?.words).toBe("Picture check: couldn't check (the model was not available). A picture check is never proof.");
    expect(await visionReviewsState(w.deps, w.workspace, DIGEST)).toBe("settled");
  });

  // OP-CUT 1225 F4: a cut answer is asked once more only when what it shows is a good start: the first picture's entry whole and no "wrong" in it, the second not begun. (The 12-24 calibration's cut, an answer that already said "wrong"
  // and stopped at the length limit, is final: see `review-reask-f4-1225.test.ts`.)
  const CUT = '{"pictures":[{"id":"p1","verdict":"looks_right","reason":"matches_requirement","region":null},';
  const keptRead = async (w: Awaited<ReturnType<typeof world>>) => ((await w.store.get(visionReviewsKey(w.workspace, DIGEST)))?.["reads"] as Record<string, unknown>)["c1"];

  it("a cut answer is couldn't check, never a verdict either way: the row is held, asked once more (metered again), then settles as measured", async () => {
    const w = await world({ call: async () => { throw new TierReviewAnswerCut(CUT); } });
    for (let attempt = 1; attempt <= VISION_ANSWER_CUT_ATTEMPTS_MAX; attempt += 1) {
      expect(await runVisionReviews(w.deps, TASK, { workflow: WORKFLOW, proof: PROOF })).toBe("reviewed");
      expect(await keptRead(w)).toEqual({ ran: false, failure: "answer_cut" });
      expect(await visionReviewsState(w.deps, w.workspace, DIGEST), `attempt ${String(attempt)}`).toBe(attempt < VISION_ANSWER_CUT_ATTEMPTS_MAX ? "unsettled" : "settled");
    }
    expect(await runVisionReviews(w.deps, TASK, { workflow: WORKFLOW, proof: PROOF })).toBe("already");
    expect({ calls: w.calls.length, meters: w.meters() }).toEqual({ calls: 2, meters: 2 });
    const row = applied(await w.proofNow(), provenRow());
    expect(row).toMatchObject({ result: "proven", vision: { signal: "not_run", words: "Picture check: couldn't check (the model's answer was cut off at its length limit). A picture check is never proof." } });
  });

  it("a cut answer, then a whole one: held until the second ask, which lowers the wrong page", async () => {
    let asks = 0;
    const w = await world({ call: async () => { asks += 1; if (asks === 1) throw new TierReviewAnswerCut(CUT); return DISAGREES; } });
    await runVisionReviews(w.deps, TASK, { workflow: WORKFLOW, proof: PROOF });
    expect(applied(await w.proofNow(), provenRow()).ruleVerdict).toMatchObject({ result: "could_not_check", reason: VISION_HELD_REASON });
    await runVisionReviews(w.deps, TASK, { workflow: WORKFLOW, proof: PROOF });
    expect(applied(await w.proofNow(), provenRow())).toMatchObject({ result: "passed", notProvenWhy: "picture_check_disagrees" });
    expect(await runVisionReviews(w.deps, TASK, { workflow: WORKFLOW, proof: PROOF })).toBe("already");
    expect(w.calls).toHaveLength(2);
  });

  it("what was written before the limit counts only when it is whole for the strict reader; nothing visible is asked again; a text that shows a no only for the OLD picture is no signal and is asked again too (a visible no for a new picture is `vision-review-no-1225`)", async () => {
    const whole = await world({ call: async () => { throw new TierReviewAnswerCut(DISAGREES); } });
    await runVisionReviews(whole.deps, TASK, { workflow: WORKFLOW, proof: PROOF });
    expect(await keptRead(whole)).toMatchObject({ ran: true });
    for (const [text, failure] of [["", "answer_cut"], [`${AGREES}\n\nWait, correcting p2: {"pictures":[`, "answer_cut"], [AGREES.slice(0, -1), "answer_cut"]] as const) {
      const w = await world({ call: async () => { throw new TierReviewAnswerCut(text); } });
      await runVisionReviews(w.deps, TASK, { workflow: WORKFLOW, proof: PROOF });
      expect(await keptRead(w)).toEqual({ ran: false, failure });
    }
  });

  it("no reviewer, no meter or no picture: couldn't check with the reason, and nothing is sent", async () => {
    const w = await world();
    const noCall = { ...(w.deps as object), tierReviewCall: undefined } as never;
    await runVisionReviews(noCall, TASK, { workflow: WORKFLOW, proof: PROOF });
    expect(((await w.store.get(visionReviewsKey(w.workspace, DIGEST)))?.["reads"] as Record<string, unknown>)["c1"]).toEqual({ ran: false, failure: "no_reviewer" });
    const v = await world();
    const unreadable = { ...(v.deps as object), browserEvidence: { pictureBytesOf: async () => undefined } } as never;
    await runVisionReviews(unreadable, TASK, { workflow: WORKFLOW, proof: PROOF });
    expect(((await v.store.get(visionReviewsKey(v.workspace, DIGEST)))?.["reads"] as Record<string, unknown>)["c1"]).toEqual({ ran: false, failure: "picture_unreadable" });
    expect([...w.calls, ...v.calls]).toHaveLength(0);
  });

  it("the pass's end of the owed reviews (W9/D2) keeps every read still owed as gave_up, with no call, and the hold ends", async () => {
    const w = await world();
    expect(await runVisionReviews(w.deps, TASK, { workflow: WORKFLOW, proof: PROOF, giveUp: true })).toBe("reviewed");
    expect(w.calls).toHaveLength(0);
    const proof = await w.proofNow();
    expect(applied(proof, provenRow())).toMatchObject({ result: "proven", vision: { signal: "not_run" } });
    expect(applied(proof, provenRow()).vision?.words).toBe("Picture check: couldn't check (Rovara stopped waiting for it). A picture check is never proof.");
  });
});

describe("asked once, billed once", () => {
  it("two askers at once (the publication and the reviews pass): one call, one meter answer, one kept read", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const w = await world({ call: async () => { await gate; return AGREES; } });
    const first = runVisionReviews(w.deps, TASK, { workflow: WORKFLOW, proof: PROOF });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await runVisionReviews(w.deps, TASK, { workflow: WORKFLOW, proof: PROOF }), "the second asker waits for the claim's holder").toBe("waiting");
    release();
    expect(await first).toBe("reviewed");
    expect(w.calls).toHaveLength(1);
    expect(w.meters()).toBe(1);
    expect(await runVisionReviews(w.deps, TASK, { workflow: WORKFLOW, proof: PROOF })).toBe("already");
    expect(w.calls).toHaveLength(1);
  });

  it("the call goes as a picture check, with its pictures, through the install's tier review call (the hosted per-call run and held estimate)", async () => {
    const w = await world();
    await runVisionReviews(w.deps, TASK, { workflow: WORKFLOW, proof: PROOF });
    expect(w.calls[0]).toMatchObject({ purpose: "vision_review" });
    expect(w.calls[0]!.images).toHaveLength(2);
  });

  it("a meter refusal sends nothing (the task's spending limit), and is asked again later as an unpaid failure", async () => {
    const w = await world({ meter: async () => false });
    await runVisionReviews(w.deps, TASK, { workflow: WORKFLOW, proof: PROOF });
    expect(w.calls).toHaveLength(0);
    expect(((await w.store.get(visionReviewsKey(w.workspace, DIGEST)))?.["reads"] as Record<string, unknown>)["c1"]).toEqual({ ran: false, failure: "cap" });
    expect(await visionReviewsState(w.deps, w.workspace, DIGEST)).toBe("unsettled");
  });
});

describe("the reviews pass's time (Lane R, Batch TR)", () => {
  it("a pass with less than the start minimum left starts nothing: the read is noted as owed and the task gets the first claim next pass", async () => {
    const w = await world();
    let needs = 0;
    expect(await runVisionReviews(w.deps, TASK, { workflow: WORKFLOW, proof: PROOF, endsAt: w.clock.ms + TEST_REVIEW_START_MIN_MS - 1, onNeedsTime: () => { needs += 1; } })).toBe("waiting");
    expect({ calls: w.calls.length, meters: w.meters(), needs }).toEqual({ calls: 0, meters: 0, needs: 1 });
    expect(await visionReviewsState(w.deps, w.workspace, DIGEST)).toBe("unsettled");
  });

  it("a call whose estimate (its prompt and its pictures) does not fit the time left is not started: nothing is metered, held or paid", async () => {
    const w = await world();
    let needs = 0;
    // Enough time to start a review, not enough for this call's estimate.
    const estimate = visionCallEstimateMs(3_000, 2 * 1_500);
    expect(estimate + TEST_REVIEW_COMMIT_MARGIN_MS).toBeGreaterThan(TEST_REVIEW_START_MIN_MS);
    expect(await runVisionReviews(w.deps, TASK, { workflow: WORKFLOW, proof: PROOF, endsAt: w.clock.ms + TEST_REVIEW_START_MIN_MS, onNeedsTime: () => { needs += 1; } })).toBe("waiting");
    expect({ calls: w.calls.length, meters: w.meters(), needs }).toEqual({ calls: 0, meters: 0, needs: 1 });
  });

  it("with the time, the call is started and cut at the pass's end less the commit margin; a call that end cuts is asked again (cut_short), not final", async () => {
    const w = await world({ call: async (input) => { await new Promise((resolve, reject) => { input.signal.addEventListener("abort", () => reject(new TierReviewTimeout())); setTimeout(resolve, 5); }); return AGREES; } });
    expect(await runVisionReviews(w.deps, TASK, { workflow: WORKFLOW, proof: PROOF, endsAt: w.clock.ms + 45_000 })).toBe("reviewed");
    expect(w.calls).toHaveLength(1);
    const cut = await world({ call: async () => { throw new TierReviewTimeout(); } });
    await runVisionReviews(cut.deps, TASK, { workflow: WORKFLOW, proof: PROOF, endsAt: cut.clock.ms + 45_000 });
    expect(((await cut.store.get(visionReviewsKey(cut.workspace, DIGEST)))?.["reads"] as Record<string, unknown>)["c1"]).toEqual({ ran: false, failure: "cut_short" });
    expect(await visionReviewsState(cut.deps, cut.workspace, DIGEST)).toBe("unsettled");
    // With no pass end, the same timeout is the call's own (it may have been paid): final.
    const own = await world({ call: async () => { throw new TierReviewTimeout(); } });
    await runVisionReviews(own.deps, TASK, { workflow: WORKFLOW, proof: PROOF });
    expect(((await own.store.get(visionReviewsKey(own.workspace, DIGEST)))?.["reads"] as Record<string, unknown>)["c1"]).toEqual({ ran: false, failure: "timeout" });
    expect(VISION_REVIEW_TIMEOUT_MS).toBeGreaterThan(45_000 - TEST_REVIEW_COMMIT_MARGIN_MS);
  });
});

describe("the state the merge job and the reviews pass read", () => {
  it("none before any asker; unsettled once noted and not read; settled once read", async () => {
    const w = await world();
    expect(await visionReviewsState(w.deps, w.workspace, DIGEST)).toBe("none");
    await runVisionReviews(w.deps, TASK, { workflow: WORKFLOW, proof: PROOF, endsAt: w.clock.ms });
    expect(await visionReviewsState(w.deps, w.workspace, DIGEST)).toBe("unsettled");
    await runVisionReviews(w.deps, TASK, { workflow: WORKFLOW, proof: PROOF });
    expect(await visionReviewsState(w.deps, w.workspace, DIGEST)).toBe("settled");
  });

  it("a plan with no picture owes nothing (no row, no hold)", async () => {
    const w = await world();
    expect(await runVisionReviews(w.deps, TASK, { workflow: WORKFLOW, proof: { plan: PLAN } as never })).toBe("not_applicable");
    expect(await visionReviewsState(w.deps, w.workspace, DIGEST)).toBe("none");
    expect((await proofWithVisionAt(w.store, w.workspace, DIGEST, { plan: PLAN } as never))?.visionOwed).toBeUndefined();
  });
});

describe("the reviews pass and the merge job see the picture check as owed", () => {
  it("settled test reviews with a picture check still owed read unsettled (the task stays on the pass's due list); settled once the read is kept", async () => {
    const w = await world();
    await ensureRow(w.deps, w.workspace, DIGEST, []);
    expect(await testReviewsState(w.deps, w.workspace, DIGEST)).toBe("settled");
    // Review F2: nothing noted yet, but the proof owes the row a picture check (it is held): the task is NOT settled. The callers give `reviewsStateOf` the proof's owed rows (`picturesOwedOf`).
    const picturesOwed = async (): Promise<boolean> => ((await w.proofNow())?.visionOwed ?? []).length > 0;
    expect((await w.proofNow())?.visionOwed).toEqual(["c1"]);
    expect(await reviewsStateOf(w.deps, w.workspace, DIGEST, picturesOwed), "nothing noted, a row held: unsettled").toBe("unsettled");
    await runVisionReviews(w.deps, TASK, { workflow: WORKFLOW, proof: PROOF, endsAt: w.clock.ms });
    expect(await reviewsStateOf(w.deps, w.workspace, DIGEST, picturesOwed)).toBe("unsettled");
    await runVisionReviews(w.deps, TASK, { workflow: WORKFLOW, proof: PROOF });
    expect(await reviewsStateOf(w.deps, w.workspace, DIGEST, picturesOwed)).toBe("settled");
    expect((await w.proofNow())?.visionOwed).toBeUndefined();
  });
});

describe("a call stays inside the gateway's body bound", () => {
  it("sends only the pictures that fit the call's bytes bound (the rest are left out), and none past it is ever sent", () => {
    const big = (side: "old" | "new") => { const bytes = new Uint8Array(1_400_000); bytes.set(jpeg(1280, 720)); return { side, viewport: "desktop" as const, bytes }; };
    const prepared = visionImagesOf([big("old"), big("new"), big("new")]);
    expect(typeof prepared).toBe("object");
    const images = (prepared as { images: Array<{ data: string }> }).images;
    expect(images).toHaveLength(Math.floor(VISION_CALL_PICTURE_BYTES_MAX / 1_400_000));
    expect(images.reduce((sum, image) => sum + Buffer.from(image.data, "base64").byteLength, 0)).toBeLessThanOrEqual(VISION_CALL_PICTURE_BYTES_MAX);
  });
});

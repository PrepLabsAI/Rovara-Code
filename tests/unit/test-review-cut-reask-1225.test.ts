// OP-FIVE (1225): a test review answer that stopped at its length limit is its own failure, asked once more in groups of at most 5 (every first ask stays 10 a call, as mainline), and a second cut is final; an outage does not
// use up the re-ask. The kind review and every other review keep their own shape; the per-head count is never passed.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PROOF_RULES_VERSION, type PlanClaim, type PlanDocument } from "@agentx/contracts";
import { TierReviewAnswerCut, TierReviewCapError, type CheckingModel, type TierReviewCall } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { REVIEWER_CALLS_PER_HEAD_MAX, reserveReviewerCall, reviewerCallsPk } from "../../packages/broker/src/core/build-step/tier-review-budget.js";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { proofParts, type ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import { TEST_REVIEW_ATTEMPTS_MAX, claimTextsOf, readKeptTestRules, reviewIsSettled, runTestReviews, testReviewsState } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { ANSWER_CUT, ANSWER_CUT_AGAIN, REQUIREMENTS_PER_CALL_MAX, REQUIREMENTS_PER_CALL_SMALL, reviewCallPromptBytes, reviewRovaraTest, type TestReviewInput } from "../../packages/broker/src/core/build-step/test-review.js";
import { reviewKinds } from "../../packages/broker/src/core/build-step/kind-review.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { ORG } from "../support/service-host.js";
import { promptRequirements } from "../support/test-review-replies.js";

const taskId = "4f0a3c2e-7b1d-4e5f-9a8b-1c2d3e4f5a6b";
const now = "2026-12-14T05:00:00.000Z";
const CODE = createCandidateManifest([{ repositoryId: "app", commitSha: "a".repeat(40), treeSha: "b".repeat(40), baseCommitSha: "c".repeat(40) }]);
const SUITE = { id: "proposed-1", label: "The test suite passes", command: { cwd: "app", executable: "npm", args: ["run", "test"], timeoutSeconds: 600 } };
const TEST_PATCH = ["@@ -0,0 +1,6 @@", "+import { recordNote } from \"../src/index.js\";", "+test(\"records the note\", async () => {", "+  await recordNote(clients, id, \"text\", queueUrl);", "+  assert.equal(await getNote(clients, id), \"text\");", "+});"].join("\n");
const patched = [{ path: "test/notes.test.js", status: "added", patch: TEST_PATCH }, { path: "src/notes.js", status: "modified", patch: "@@ -1 +1,3 @@\n+async function recordNote() {}" }];
const files = { files: [{ repository: "app", path: "src/notes.js", added: 12, removed: 0 }, { repository: "app", path: "test/notes.test.js", added: 6, removed: 0 }], complete: true };
const stampedProof = {
  schemaVersion: 1, candidateDigest: CODE.digest, status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, durationMs: 10, proofRules: PROOF_RULES_VERSION,
  items: [{ checkId: "readiness:0", label: SUITE.label, granularity: "check", verdict: "proves_change", reason: "new_code_missing_on_old" }],
} as never;

const flatIds = (claims: readonly PlanClaim[]): string[] => claims.flatMap((claim) => [claim.id, ...flatIds(claim.children ?? [])]);
function planOf(claims: PlanClaim[]): PlanDocument {
  return { schemaVersion: 1, title: "Change", why: [{ text: "Do it.", author: "Owner" }], notChanging: [], risks: [], decisions: [], claims, checks: { proposed: [SUITE], proves: { "proposed-1": flatIds(claims) }, expectOnBase: { "proposed-1": "fail" } } };
}
const many = (count: number): PlanClaim[] => Array.from({ length: count }, (_unused, index) => ({ id: String(index + 1), text: `The note case ${String(index + 1)} is stored` }));
function workflowOf(): WorkflowSnapshot {
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }),
    stage: "PULL_REQUEST", state: "READY", candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [SUITE] },
    verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: "ws-1", recordedAt: now, results: [{ checkId: "proposed-1", status: "PASS" }] },
    reviews: [review("CRITIC"), review("SECURITY")], flow: { rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: now } },
  });
}
const proofOf = (plan: PlanDocument): ProofContext => ({ plan, planOnly: true, testProof: stampedProof, checkBaseRuns: { "proposed-1": "failed" } });

const yes = (reason: string) => ({ pass: true, reason });
const PASSED = { checks: yes("asserts it"), failsForRightReason: yes("the function is new and the test asserts its result"), real: yes("real calls"), members: [], conditions: [] };
type Reviewer = (prompt: string, call: number) => string;
const answerAll: Reviewer = (prompt) => JSON.stringify({ answers: promptRequirements(prompt).map((requirement) => ({ id: requirement.id, ...PASSED })) });
const CUT = (): string => { throw new TierReviewAnswerCut('{"answers":[{"id":"1","checks":{"pass":true,"reason":"asserts'); };
const OUTAGE = (): string => { throw new TierReviewCapError(); };

function world(reviewer: Reviewer) {
  const store = new MemoryDocumentStore();
  const prompts: string[] = [];
  const asked: Array<{ purpose: string; cutIsFailure?: true | undefined }> = [];
  const deps = {
    store, companyId: ORG, now: () => new Date(now), log: () => undefined, installModel: async () => ({ provider: "test", modelId: "reviewer" }), codeHosts: {}, projects: { revision: async () => undefined },
    tierReviewCall: async (input: { prompt: string; purpose: string; cutIsFailure?: true }) => { prompts.push(input.prompt); asked.push({ purpose: input.purpose, cutIsFailure: input.cutIsFailure }); return reviewer(input.prompt, prompts.length - 1); },
    tierReviewMeter: async () => true,
  } as never;
  const task = { taskId, workspaceId: "ws-1", project: "app", startingRevision: 1 } as never;
  const workspace = async () => (await workspaceKeys(deps, "ws-1")).workspaceKey;
  const review = async (plan: PlanDocument) => runTestReviews(deps, task, { workflow: workflowOf(), proof: proofOf(plan), read: files, files: patched });
  const rows = async (plan: PlanDocument) => proofParts(workflowOf(), { ...proofOf(plan), testRules: await readKeptTestRules(deps, await workspace(), CODE.digest, PROOF_RULES_VERSION, claimTextsOf(plan)) }, files)!.table.rows;
  const headCount = async (): Promise<number> => Number((await store.get({ pk: reviewerCallsPk(ORG, taskId), sk: `HEAD#test-review-${CODE.digest}` }))?.["count"] ?? 0);
  const failures = async (): Promise<Record<string, string>> => Object.fromEntries(Object.entries((await readKeptTestRules(deps, await workspace(), CODE.digest))?.reviews ?? {}).map(([key, review]) => [key.split("#claim:")[1]!, review?.ran === false ? review.failure : "ran"]));
  /** The sizes of the calls made so far: how many requirements each prompt shows. */
  const shown = (): number[] => prompts.map((prompt) => promptRequirements(prompt).length);
  return { deps, store, prompts, asked, review, rows, workspace, headCount, failures, shown };
}
const MODEL: CheckingModel = { model: undefined, sameModelAsChecked: false };
const reqs = (count: number) => Array.from({ length: count }, (_unused, index) => ({ id: String(index + 1), text: `The note case ${String(index + 1)} is stored` }));
const direct = (requirements: ReturnType<typeof reqs>, extra: Record<string, unknown> & { call: TierReviewCall }): TestReviewInput => ({ model: MODEL, requirements, testDiff: "+test('x', () => {})\n", results: { items: [] } as never, meter: async () => true, ...extra });

describe("how many requirements one test review call shows", () => {
  // Kills: a first ask that is not 10 a call (a smaller one spends the per-head count twice as fast when the provider fails), and a re-ask that is not in groups of 5.
  it("every first ask is 10 a call, as mainline; a requirement asked after a cut answer is asked 5 a call, mixed lists by kind", async () => {
    const sizes: number[] = [];
    const call = async (input: { prompt: string }) => { sizes.push(promptRequirements(input.prompt).length); return JSON.stringify({ answers: [] }); };
    await reviewRovaraTest(direct(reqs(12), { call }));
    expect(sizes.sort((a, b) => a - b)).toEqual([2, 10]);
    sizes.length = 0;
    await reviewRovaraTest(direct(reqs(10), { call, afterCut: new Set(reqs(10).map((entry) => entry.id)) }));
    expect(sizes).toEqual([5, 5]);
    sizes.length = 0;
    await reviewRovaraTest(direct(reqs(12), { call, afterCut: new Set(["1", "2", "3"]) }));
    expect(sizes.sort((a, b) => a - b)).toEqual([3, 9]);
    expect(REQUIREMENTS_PER_CALL_SMALL).toBe(5);
    expect(REQUIREMENTS_PER_CALL_MAX).toBe(10);
  });

  // Kills: the time estimate reading a different chunking than the call makes.
  it("the estimate's prompt size reads the same chunks the calls are made with", () => {
    const input = { model: MODEL, testDiff: "+test('x', () => {})\n", results: { items: [] } as never, requirements: reqs(10) };
    expect(reviewCallPromptBytes({ ...input, afterCut: new Set(["1"]) })!).toBeLessThanOrEqual(reviewCallPromptBytes(input)!);
    expect(reviewCallPromptBytes({ ...input, afterCut: new Set(input.requirements.map((entry) => entry.id)) })!).toBeLessThan(reviewCallPromptBytes(input)!);
  });
});

describe("the whole run: first asks are 10 a call, so an outage costs what it costs on mainline", () => {
  // Kills: any smaller first ask.
  it("12 requirements make 2 calls (10 and 2) and 41 make 5", async () => {
    const small = world(answerAll);
    await small.review(planOf(many(12)));
    expect(small.shown().sort((a, b) => a - b)).toEqual([2, 10]);
    const wide = world(answerAll);
    await wide.review(planOf(many(41)));
    expect(wide.shown().sort((a, b) => a - b)).toEqual([1, 10, 10, 10, 10]);
  });

  // Kills: a first ask that spends the 16 calls faster when the provider fails before sending: each refused call is tried again after a second and both tries are counted. Mainline proves all of these after the failed passes:
  // 16 and 30 requirements after two failed passes, 36 and 40 after one; the count it used is the one asserted.
  for (const [count, failedPasses] of [[16, 2], [30, 2], [36, 1], [40, 1]] as const) {
    it(`${String(count)} requirements: ${String(failedPasses)} failed pass(es) then a healthy one prove all of them, using exactly mainline's calls`, async () => {
      const w = world((prompt, call) => (call < Math.ceil(count / 10) * failedPasses * 2 ? (() => { throw new Error("429"); })() : answerAll(prompt, call)));
      const plan = planOf(many(count));
      for (let pass = 0; pass < failedPasses + 1; pass += 1) await w.review(plan);
      const calls = Math.ceil(count / 10);
      expect(await w.headCount()).toBe(calls * 2 * failedPasses + calls);
      expect(await w.headCount()).toBeLessThanOrEqual(REVIEWER_CALLS_PER_HEAD_MAX);
      expect(new Set(Object.values(await w.failures()))).toEqual(new Set(["ran"]));
      expect(Object.keys(await w.failures())).toHaveLength(count);
    }, 30_000);
  }
});

describe("a test review answer that stopped at its length limit", () => {
  // Kills: the flag missing (the hosted call would return half an answer as text), or set on the kind review (it must be unchanged).
  it("the test review's call says a cut answer is a failure, and the kind review's call does not", async () => {
    const w = world(answerAll);
    await w.review(planOf(many(2)));
    expect(w.asked).toEqual([{ purpose: "code_review", cutIsFailure: true }]);
    const seen: Array<Record<string, unknown>> = [];
    await reviewKinds({ call: async (input) => { seen.push(input); return "{}"; }, model: MODEL, requirements: [{ id: "1", text: "A heading", plannedKind: "detail" }], addedText: "+x", meter: async () => true });
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toHaveProperty("cutIsFailure");
  });

  // Kills: a cut answer read as sent_unanswered (final) or as malformed; and a cut chunk that spoils the answered chunks of the same review.
  it("is its own failure for the requirements of the call that was cut, and the other calls keep their answers", async () => {
    const result = await reviewRovaraTest(direct(reqs(12), { call: async (input: { prompt: string }) => (promptRequirements(input.prompt).some((entry) => entry.id === "1") ? CUT() : answerAll(input.prompt, 0)) }));
    expect(Object.entries(result).filter(([, outcome]) => outcome.ran === false).map(([id]) => id).sort()).toEqual(["1", "10", "2", "3", "4", "5", "6", "7", "8", "9"]);
    for (const id of ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10"]) expect(result[id]).toEqual({ ran: false, failure: ANSWER_CUT });
    expect(result["11"]!.ran).toBe(true);
  });

  // Kills: a re-ask in the first ask's size (10): a cut 10 is asked again as two fives, the rest of a mixed list at the version's size.
  it("a cut call of 10 is asked once more as two calls of 5", async () => {
    const w = world((prompt, call) => (call === 0 ? CUT() : answerAll(prompt, call)));
    const plan = planOf(many(12));
    await w.review(plan);
    expect(w.shown().sort((a, b) => a - b)).toEqual([2, 10]);
    const before = w.prompts.length;
    await w.review(plan);
    expect(w.shown().slice(before)).toEqual([5, 5]);
    expect(await testReviewsState(w.deps, await w.workspace(), CODE.digest)).toBe("settled");
    expect(new Set(Object.values(await w.failures()))).toEqual(new Set(["ran"]));
  });

  // Kills: a second cut asked a third time, or kept as an answer; it is final and in the page's own fixed words.
  it("a second cut of the same requirement is final: nothing is asked again, and the page says it could not be checked", async () => {
    const plan = planOf(many(2));
    const w = world(() => CUT());
    for (let pass = 0; pass < 4; pass += 1) await w.review(plan);
    expect(w.prompts).toHaveLength(2);
    expect(await testReviewsState(w.deps, await w.workspace(), CODE.digest)).toBe("settled");
    expect(Object.values(await w.failures())).toEqual([ANSWER_CUT_AGAIN, ANSWER_CUT_AGAIN]);
    const rows = await w.rows(plan);
    expect(rows.map((row) => [row.ruleVerdict?.result, row.ruleVerdict?.reason])).toEqual([["could_not_check", "review_not_checked"], ["could_not_check", "review_not_checked"]]);
  });

  // Kills: an earlier outage that uses up the one re-ask (attempts counted for the cut): two outages, then a cut, is still asked again.
  it("an outage before the cut does not use up the re-ask", async () => {
    const plan = planOf(many(2));
    const w = world((prompt, call) => (call < 2 ? OUTAGE() : call === 2 ? CUT() : answerAll(prompt, call)));
    await w.review(plan); await w.review(plan); await w.review(plan);
    expect(Object.values(await w.failures())).toEqual([ANSWER_CUT, ANSWER_CUT]);
    expect(await testReviewsState(w.deps, await w.workspace(), CODE.digest)).not.toBe("settled");
    await w.review(plan);
    expect(w.prompts).toHaveLength(4);
    expect(Object.values(await w.failures())).toEqual(["ran", "ran"]);
  });

  // Kills: an outage between two cuts that makes the second cut a first one again.
  it("a cut, an outage and a cut again is final", async () => {
    const plan = planOf(many(2));
    const w = world((_prompt, call) => (call === 1 ? OUTAGE() : CUT()));
    for (let pass = 0; pass < 5; pass += 1) await w.review(plan);
    expect(w.prompts).toHaveLength(3);
    expect(Object.values(await w.failures())).toEqual([ANSWER_CUT_AGAIN, ANSWER_CUT_AGAIN]);
  });

  // Kills: reviewIsSettled that settles a first cut, or leaves a cut unsettled for good.
  it("a cut is settled only after the one re-ask: not by the attempts of earlier outages, and never open-ended", () => {
    expect(reviewIsSettled({ ran: false, failure: ANSWER_CUT }, 1)).toBe(false);
    expect(reviewIsSettled({ ran: false, failure: ANSWER_CUT }, TEST_REVIEW_ATTEMPTS_MAX)).toBe(false);
    expect(reviewIsSettled({ ran: false, failure: ANSWER_CUT }, TEST_REVIEW_ATTEMPTS_MAX + 1)).toBe(true);
    expect(reviewIsSettled({ ran: false, failure: ANSWER_CUT_AGAIN }, 1)).toBe(true);
    expect(reviewIsSettled({ ran: false, failure: "cut_short" }, 2)).toBe(false);
    expect(reviewIsSettled({ ran: false, failure: "cut_short" }, TEST_REVIEW_ATTEMPTS_MAX)).toBe(true);
  });

  // Kills: a re-ask that goes past the per-head count: with one call left the cut is asked once, the re-ask is stopped by the count (no call made), the page says "couldn't check", and the count never passes the cap.
  it("never passes the per-head count: with no room left for the re-ask the result is couldn't check and no extra call is made", async () => {
    const plan = planOf(many(2));
    const w = world(() => CUT());
    const head = `test-review-${CODE.digest}`;
    for (let used = 0; used < REVIEWER_CALLS_PER_HEAD_MAX - 1; used += 1) expect(await reserveReviewerCall(w.deps, { taskId, head })).toBe("ok");
    for (let pass = 0; pass < 5; pass += 1) { await w.review(plan); expect(await w.headCount()).toBeLessThanOrEqual(REVIEWER_CALLS_PER_HEAD_MAX); }
    expect(w.prompts, "only the first ask was made").toHaveLength(1);
    expect(await w.headCount()).toBe(REVIEWER_CALLS_PER_HEAD_MAX);
    const rows = await w.rows(plan);
    expect(rows.map((row) => row.ruleVerdict?.result)).toEqual(["could_not_check", "could_not_check"]);
  });

  // Kills: the worst case with cut answers AND a failing provider: the first ask is cut, then every call is refused before it is sent (each tried twice, both counted). The count is never passed, every requirement ends "couldn't check"
  // (never Proven), and the review ends by itself.
  it("every answer cut, then the provider failing: the per-head count is never passed and nothing is Proven", async () => {
    const plan = planOf(many(40));
    const w = world((_prompt, call) => (call < 4 ? CUT() : (() => { throw new Error("429"); })()));
    for (let pass = 0; pass < 6; pass += 1) { await w.review(plan); expect(await w.headCount()).toBeLessThanOrEqual(REVIEWER_CALLS_PER_HEAD_MAX); }
    expect(new Set(Object.values(await w.failures()))).toEqual(new Set([ANSWER_CUT]));
    expect(await testReviewsState(w.deps, await w.workspace(), CODE.digest)).toBe("settled");
    expect((await w.rows(plan)).every((row) => row.ruleVerdict?.result === "could_not_check")).toBe(true);
    const settledAt = w.prompts.length;
    await w.review(plan);
    expect(w.prompts.length, "settled: nothing more is asked").toBe(settledAt);
  }, 60_000);
});

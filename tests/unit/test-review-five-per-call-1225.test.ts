// OP-FIVE (1225): the test review shows at most 5 requirements a call when the version's whole first ask stays within half the per-head call count, and 10, exactly as before, otherwise; a test review answer that stopped at its
// length limit is asked once more (in groups of at most 5), and a second cut is final. The kind review and every other review keep their own shape; the per-head count is never passed.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PROOF_RULES_VERSION, type PlanClaim, type PlanDocument } from "@agentx/contracts";
import { TierReviewAnswerCut, TierReviewCapError, type CheckingModel, type TierReviewCall } from "../../packages/broker/src/core/build-step/tier-review-calls.js";
import { REVIEWER_CALLS_PER_HEAD_MAX, reserveReviewerCall, reviewerCallsPk } from "../../packages/broker/src/core/build-step/tier-review-budget.js";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { proofParts, type ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import { TEST_REVIEW_ATTEMPTS_MAX, callSizeOf, claimTextsOf, readKeptTestRules, reviewIsSettled, runTestReviews, testReviewsState } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { ANSWER_CUT, ANSWER_CUT_AGAIN, REQUIREMENTS_PER_CALL_MAX, REQUIREMENTS_PER_CALL_SMALL, requirementChunksOf, reviewCallPromptBytes, reviewRovaraTest, type TestReviewInput } from "../../packages/broker/src/core/build-step/test-review.js";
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
  // Kills: a changed default (a caller that says nothing must be asked as mainline asks), and a size that is not the one the caller picked.
  it("a review that is given no size is asked 10 a call, as before; given 5 it is asked 5", async () => {
    const sizes: number[] = [];
    const call = async (input: { prompt: string }) => { sizes.push(promptRequirements(input.prompt).length); return JSON.stringify({ answers: [] }); };
    await reviewRovaraTest(direct(reqs(12), { call }));
    expect(sizes.sort((a, b) => a - b)).toEqual([2, 10]);
    sizes.length = 0;
    await reviewRovaraTest(direct(reqs(12), { call, perCall: REQUIREMENTS_PER_CALL_SMALL }));
    expect(sizes.sort((a, b) => a - b)).toEqual([2, 5, 5]);
    expect(REQUIREMENTS_PER_CALL_SMALL).toBe(5);
    expect(REQUIREMENTS_PER_CALL_MAX).toBe(10);
  });

  // Kills: a size picked from the unsettled part, a cut count above the half, and a size that ignores the kind review's calls that share the head.
  it("is 5 only while the version's whole first ask is within half the per-head count, kind review calls included; else 10", () => {
    const half = REVIEWER_CALLS_PER_HEAD_MAX / 2;
    const group = (count: number) => reqs(count);
    expect(callSizeOf([group(12)], [])).toBe(5);
    expect(callSizeOf([group(5 * half)], [])).toBe(5);
    expect(callSizeOf([group(5 * half + 1)], [])).toBe(10);
    expect(callSizeOf([group(5 * half)], reqs(1)), "one kind call over the half").toBe(10);
    expect(callSizeOf([group(5 * (half - 1))], reqs(1))).toBe(5);
    expect(callSizeOf([group(5), group(5), group(5)], [])).toBe(5);
    expect(callSizeOf([], [])).toBe(5);
  });

  // Kills: any plan size that loses something it has today: the small size is chosen only when its first ask stays within the half, and every other plan makes exactly the calls mainline makes.
  it("makes either at most half the per-head count's calls at 5, or exactly mainline's calls; the same as mainline for 2 checks x 41 and 8 x 11", () => {
    const callsAt = (groups: ReturnType<typeof reqs>[], size: number): number => groups.reduce((total, group) => total + requirementChunksOf(group, 4_000, size).length, 0);
    const plans: ReturnType<typeof reqs>[][] = [[reqs(41), reqs(41)], Array.from({ length: 8 }, () => reqs(11)), [reqs(50), reqs(50)], [reqs(12)], [reqs(40), reqs(40)], Array.from({ length: 8 }, () => reqs(10)), Array.from({ length: 4 }, () => reqs(20))];
    for (const groups of plans) {
      const size = callSizeOf(groups, []);
      const label = JSON.stringify(groups.map((group) => group.length));
      if (size === 5) expect(callsAt(groups, 5), label).toBeLessThanOrEqual(REVIEWER_CALLS_PER_HEAD_MAX / 2);
      else expect(callsAt(groups, size), label).toBe(callsAt(groups, 10));
    }
    for (const groups of [[reqs(41), reqs(41)], Array.from({ length: 8 }, () => reqs(11))]) expect(callsAt(groups, callSizeOf(groups, []))).toBe(callsAt(groups, 10));
    expect(callSizeOf([reqs(12)], [])).toBe(5);
  });

  // Kills: the time estimate reading a different chunking than the call makes (a review started that the pass's time cannot cover, or put off for nothing).
  it("the estimate's prompt size reads the same chunks the calls are made with", () => {
    const input = { model: MODEL, testDiff: "+test('x', () => {})\n", results: { items: [] } as never, requirements: reqs(12) };
    const at10 = reviewCallPromptBytes(input)!;
    const at5 = reviewCallPromptBytes({ ...input, perCall: 5 })!;
    expect(at5).toBeLessThan(at10);
    expect(reviewCallPromptBytes({ ...input, perCall: 10 })).toBe(at10);
  });
});

describe("the whole run: the size is chosen once for the version", () => {
  // Kills: 12 requirements still asked as 10 + 2.
  it("12 requirements make 3 calls of 5, 5 and 2, all kept as answers", async () => {
    const w = world(answerAll);
    const plan = planOf(many(12));
    await w.review(plan);
    expect(w.shown().sort((a, b) => a - b)).toEqual([2, 5, 5]);
    expect(await testReviewsState(w.deps, await w.workspace(), CODE.digest)).toBe("settled");
    expect(await w.headCount()).toBe(3);
  });

  // Kills: a plan the half does not cover being changed from mainline: 41 requirements (9 calls at 5) stay 10 a call.
  it("a version whose first ask would pass the half stays at 10 a call: 41 requirements make 5 calls", async () => {
    const w = world(answerAll);
    await w.review(planOf(many(41)));
    expect(w.shown().sort((a, b) => a - b)).toEqual([1, 10, 10, 10, 10]);
  });

  // Kills: a size derived from what is left (unsettled): after two outages of 10, the leftovers would be 20 and flip to 5 a call (4 calls); the version's size stays 10 (2 calls).
  it("a later pass that only asks leftovers keeps the version's size", async () => {
    const w = world((prompt, call) => (call < 2 ? OUTAGE() : answerAll(prompt, call)));
    const plan = planOf(many(41));
    await w.review(plan);
    expect(w.shown()).toHaveLength(5);
    const before = w.prompts.length;
    await w.review(plan);
    expect(w.shown().slice(before)).toEqual([10, 10]);
  });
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
    const result = await reviewRovaraTest(direct(reqs(12), { perCall: 5, call: async (input: { prompt: string }) => (promptRequirements(input.prompt).some((entry) => entry.id === "1") ? CUT() : answerAll(input.prompt, 0)) }));
    expect(Object.entries(result).filter(([, outcome]) => outcome.ran === false).map(([id]) => id).sort()).toEqual(["1", "2", "3", "4", "5"]);
    for (const id of ["1", "2", "3", "4", "5"]) expect(result[id]).toEqual({ ran: false, failure: ANSWER_CUT });
    expect(result["6"]!.ran).toBe(true);
  });

  // Kills: a re-ask in the first ask's size (10): a cut 10 is asked again as two fives, the rest of a mixed list at the version's size.
  it("a cut call of 10 is asked once more as two calls of 5", async () => {
    const w = world((prompt, call) => (call === 0 ? CUT() : answerAll(prompt, call)));
    const plan = planOf(many(41));
    await w.review(plan);
    expect(w.shown().sort((a, b) => a - b)).toEqual([1, 10, 10, 10, 10]);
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
});

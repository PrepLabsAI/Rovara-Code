// Beta 1212 (fx-db-app, GET /version with a NEW test file tests/test_version.py). Two proof faults on the same task:
//  1. One rule for every row: the plan linked the test run to requirements 1 and 2, and the table gave the same run to their parts (1.1, 1.1.1, 2.1, 2.1.1). The rule for a test Rovara wrote saw only the named ids, so the
//     parents read "Couldn't check: nobody has reviewed Rovara's test yet" while the parts, carried by the same unreviewed test, read "Proven: test".
//  2. The review was asked only at publish. That publication read no test proof yet, so it owed none and kept nothing; once the proof was read, every row said "nobody has reviewed" and nothing asked again. The merge
//     sweep now asks for a verified code with no settled review. An install that cannot review says why ("isn't set up"), never "nobody has reviewed".
// The review is of Rovara's TEST: asked once per test check, and its verdict answers for every row that test covers (owner 1212).
// Each case names the mutant it kills.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { change, PROOF_RULES_VERSION, TEST_REVIEW_RULES_VERSION, testReviewKeyForRequirement, type PlanDocument } from "@agentx/contracts";
import { askedTextsFor, reviewedFor, replyForEach } from "../support/test-review-replies.js";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import type { TestReviewOutcome } from "../../packages/contracts/src/test-review-verdict.js";
import { testRequirementProofOf, testReviewKey } from "../../packages/contracts/src/test-requirement-proof.js";
import { proofParts, type ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import { ruleCheckProves } from "../../packages/broker/src/core/proof/proof-table.js";
import { readKeptTestRules, runTestReviews, TEST_REVIEW_CALL_ESTIMATE_MAX_MS, TEST_REVIEW_CLAIM_STALE_MS, TEST_REVIEW_COMMIT_MARGIN_MS, TEST_REVIEW_GAVE_UP, testReviewClaimKey, testReviewsKey, testReviewsState, testSourcesOf } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { testReviewPrompt } from "../../packages/broker/src/core/build-step/test-review.js";
import { publishedDiffKey, TEST_REVIEW_PRIORITY_WAITS_MAX, TEST_REVIEW_QUIET_MS, TEST_REVIEW_SWEEPS_MAX, verifiedFilesKey, verifyPublishedChanges } from "../../packages/broker/src/core/build-step/changed-files.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { ORG } from "../support/service-host.js";
import { PassBudgetExhausted } from "../../packages/broker/src/core/sessions/sweep.js";
import { REVIEWER_CALLS_PER_HEAD_MAX, reviewerCallsPk } from "../../packages/broker/src/core/build-step/tier-review-budget.js";

const taskId = "e2830309-e73e-4a5a-a09b-7a372e195e37";
const now = "2026-12-12T08:00:00.000Z";
const CODE = createCandidateManifest([{ repositoryId: "fx-db-app", commitSha: "f".repeat(40), treeSha: "9".repeat(40), baseCommitSha: "6".repeat(40) }]);
const SUITE = { id: "proposed-1", label: "The new version test passes", command: { cwd: "fx-db-app", executable: "pytest", args: ["tests/test_version.py"], timeoutSeconds: 120 } };
const LINT = { id: "proposed-2", label: "The app still imports", command: { cwd: "fx-db-app", executable: "python", args: ["-c", "import app.main"], timeoutSeconds: 60 } };
const PLAN: PlanDocument = {
  schemaVersion: 1, title: "Version endpoint", why: [{ text: "Clients ask which version runs.", author: "Owner" }], notChanging: [], risks: [], decisions: [],
  claims: [
    { id: "1", text: 'A client calling GET /version receives 200 with JSON {"version": "1"}', children: [{ id: "1.1", text: "The response status is 200", children: [{ id: "1.1.1", text: 'The body is {"version": "1"}' }] }] },
    { id: "2", text: "A new test file checks the version endpoint", children: [{ id: "2.1", text: "The test calls GET /version", children: [{ id: "2.1.1", text: "The test asserts the version value" }] }] },
  ],
  checks: { proposed: [SUITE, LINT], proves: { "proposed-1": ["1", "2"] }, expectOnBase: { "proposed-1": "fail" } },
};
/** OP-FIVE (1225): the six requirements of this plan are asked in a call of 5 and a call of 1 (it was one call of 6): the calls one review makes. */
const CALLS_A_REVIEW = 2;
const ALL = ["1", "1.1", "1.1.1", "2", "2.1", "2.1.1"];
const TEST_PATCH = ["@@ -0,0 +1,7 @@", "+from fastapi.testclient import TestClient", "+from app.main import app", "+def test_version():", "+    response = TestClient(app).get(\"/version\")", "+    assert response.status_code == 200", "+    assert response.json() == {\"version\": \"1\"}"].join("\n");
const patched = [{ path: "tests/test_version.py", status: "added", patch: TEST_PATCH }, { path: "app/main.py", status: "modified", patch: "@@ -1 +1,3 @@\n+@app.get(\"/version\")\n+def version(): return {\"version\": \"1\"}" }];
const files = { files: [{ repository: "fx-db-app", path: "app/main.py", added: 4, removed: 0 }, { repository: "fx-db-app", path: "tests/test_version.py", added: 12, removed: 0 }], complete: true };
/** The worker's measurement, stamped with the rules: the new test failed on an assertion on the original code. */
const stampedProof = {
  schemaVersion: 1, candidateDigest: CODE.digest, status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, durationMs: 10, proofRules: PROOF_RULES_VERSION,
  items: [
    { checkId: "readiness:0", label: SUITE.label, granularity: "check", verdict: "proves_change", reason: "assertion_failed_on_old" },
    { checkId: "readiness:1", label: LINT.label, granularity: "check", verdict: "not_applicable", reason: "not_a_test_check" },
  ],
} as never;
function workflowOf(over: Partial<WorkflowSnapshot> = {}): WorkflowSnapshot {
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }),
    stage: "PULL_REQUEST", state: "READY", candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [SUITE, LINT] },
    verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: "ws-1", recordedAt: now, results: [{ checkId: "proposed-1", status: "PASS" }, { checkId: "proposed-2", status: "PASS" }] },
    reviews: [review("CRITIC"), review("SECURITY")], flow: { rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: now } },
    ...over,
  });
}
const proof: ProofContext = { plan: PLAN, planOnly: true, testProof: stampedProof, checkBaseRuns: { "proposed-1": "failed" } };
const live = (reviews: Record<string, TestReviewOutcome>): ProofContext => ({ ...proof, testRules: { reviews, testSources: testSourcesOf(patched) } });
const answer = (pass: boolean) => ({ pass, reason: pass ? "ok" : "no good" });
const REVIEWED: TestReviewOutcome = { ran: true, verdict: { checks: answer(true), failsForRightReason: answer(true), real: answer(true) } };
const rowsOf = (context: ProofContext) => proofParts(workflowOf(), context, files)!.table.rows;

describe("issue 1: one rule for every row a new test carries", () => {
  // Kills: the rule reading only the ids the plan named, so a part the table gives the same unreviewed test reads Proven beside a parent that reads "nobody has reviewed".
  it("an unreviewed new test proves no row: the parents and every part read Couldn't check", () => {
    const rows = rowsOf(proof);
    expect(rows.map((row) => row.claimId)).toEqual(ALL);
    for (const row of rows) {
      expect(row.result, row.claimId).not.toBe("proven");
      expect(row.ruleVerdict, row.claimId).toMatchObject({ kind: "test", result: "could_not_check", reason: "review_not_asked" });
    }
  });

  // Kills: the parts never becoming Proven once the test passed its review (the fix over-blocking).
  it("once the test's review passed every row it covers (each answered by its id), every row is Proven", () => {
    const rows = rowsOf(live(reviewedFor("proposed-1", ALL, REVIEWED)));
    expect(rows.map((row) => [row.claimId, row.result])).toEqual(ALL.map((id) => [id, "proven"]));
  });

  // Kills: an older row's review (kept under a bare requirement id, or the check's one shared verdict) proving anything: REVIEW PER REQUIREMENT (1214) reads only an answer given for the requirement's own id.
  it("a review kept under a bare requirement id or the check's shared key (older rows) answers for nobody", () => {
    for (const reviews of [{ "1": REVIEWED, "1.1": REVIEWED }, { [testReviewKey("proposed-1")]: REVIEWED }]) {
      const rows = rowsOf(live(reviews));
      for (const row of rows) expect(row.ruleVerdict, row.claimId).toMatchObject({ reason: "review_not_asked" });
      expect(rows.some((row) => row.result === "proven")).toBe(false);
    }
  });

  // Kills: an answer for one part proving a part it was not given (1214).
  it("an answer kept for one part answers for that part only; a parent is no better than its parts", () => {
    const rows = rowsOf(live(reviewedFor("proposed-1", ["1", "1.1"], REVIEWED)));
    expect(rows.find((row) => row.claimId === "1.1.1")).toMatchObject({ result: "passed", ruleVerdict: { reason: "review_not_asked" } });
    expect(rows.find((row) => row.claimId === "1")!.result).toBe("passed");
  });

  // Kills: inheritance reaching a check that is not a run of the test suite, or a requirement about a file's text.
  it("only a run of the test suite is inherited by the parts", () => {
    const suiteChecks = new Map([["proposed-1", "fx-db-app"]]);
    expect(ruleCheckProves(PLAN, { checks: suiteChecks })).toEqual({ "proposed-1": ["1", "2", "1.1", "1.1.1", "2.1", "2.1.1"] });
    expect(ruleCheckProves(PLAN, { checks: new Map() })).toEqual({ "proposed-1": ["1", "2"] });
    const docs: PlanDocument = { ...PLAN, claims: [{ id: "1", text: "The endpoint is documented", children: [{ id: "1.1", text: "The docstring in app/main.py says it returns the version" }] }], checks: { ...PLAN.checks!, proves: { "proposed-1": ["1"] } } };
    expect(ruleCheckProves(docs, { checks: suiteChecks })["proposed-1"]).toEqual(["1"]);
  });
});

describe("issue 2: an install that cannot review says why", () => {
  // Kills: "not set up" reading as "nobody has reviewed" or as an outage.
  it("no reviewer, no meter or no model reads 'isn't set up for this project'; an outage still reads 'could not be reviewed'", () => {
    for (const failure of ["no_reviewer", "no_meter", "no_model"]) {
      const row = rowsOf(live(reviewedFor("proposed-1", ALL, { ran: false, failure }))).find((entry) => entry.claimId === "1.1.1")!;
      expect(row.ruleVerdict, failure).toMatchObject({ result: "could_not_check", reason: "review_not_set_up", words: "Couldn't check: Rovara's test review isn't set up for this project" });
    }
    const outage = testRequirementProofOf({ claims: [{ claimId: "c", text: "x", visual: false }], checkProves: { k: ["c"] }, checkResults: [{ checkId: "k", status: "PASS" }], proofItems: [{ checkId: "k", verdict: "proves_change", reason: "assertion_failed_on_old" }], weakening: [], changedTests: [{ path: "t.py", source: "" }], changedSources: [], reviews: { "check:k#claim:c": { ran: false, failure: "unavailable" } } });
    expect(outage[0]).toMatchObject({ reason: "review_not_checked" });
  });
});

// ---- the review is asked: at publish, and by the merge sweep when publish owed none

function world(over: { meter?: false; reviewer?: false } = {}) {
  const store = new MemoryDocumentStore();
  const prompts: string[] = [];
  const metered: Array<{ taskId: string; purpose: string }> = [];
  let context: ProofContext | undefined = proof;
  let clock = Date.parse(now);
  const reply = replyForEach({ checks: { pass: true, reason: "asserts the status and body" }, failsForRightReason: { pass: true, reason: "the route was missing on the old code" }, real: { pass: true, reason: "calls the real app" }, members: [], conditions: [] });
  const deps: Record<string, unknown> = {
    store, companyId: ORG, now: () => new Date(clock), log: () => undefined,
    installModel: async () => ({ provider: "test", modelId: "reviewer" }),
    codeHosts: {}, projects: { revision: async () => undefined },
    designReview: { proofContext: async () => context },
    ...(over.reviewer === false ? {} : { tierReviewCall: async ({ prompt }: { prompt: string }) => { prompts.push(prompt); return reply(prompt); } }),
    ...(over.meter === false ? {} : { tierReviewMeter: async (request: { taskId: string; purpose: string }) => { metered.push({ taskId: request.taskId, purpose: request.purpose }); return true; } }),
  };
  const task = { taskId, workspaceId: "ws-1", project: "fx-db-app", startingRevision: 1 };
  return {
    deps: deps as never, task: task as never, store, prompts, metered,
    setProof: (next: ProofContext | undefined) => { context = next; }, advance: (ms: number) => { clock += ms; },
  };
}

/** What a publication keeps for this code: the verified files (as the host listed them) and the host's diff with its patches. */
async function published(w: ReturnType<typeof world>, verifiedAt = now) {
  const workspace = (await workspaceKeys(w.deps, "ws-1")).workspaceKey;
  await w.store.put({ item: { ...verifiedFilesKey(workspace, CODE.digest), entityType: "VERIFIED_FILES", candidateDigest: CODE.digest, complete: true, verifiedAt, files: files.files } });
  await w.store.put({ item: { ...publishedDiffKey(workspace, CODE.digest, "fx-db-app"), entityType: "PUBLISHED_DIFF", candidateDigest: CODE.digest, repositoryId: "fx-db-app", number: 3, headSha: "f".repeat(40), complete: true, files: patched.map((file) => ({ ...file, additions: 1, deletions: 0 })), facts: { documents: [], instructionImports: [], links: [], submodules: [], unchecked: [] } } });
  return workspace;
}
const openWorkflow = () => workflowOf({ pullRequests: [{ repositoryId: "fx-db-app", number: 3, url: "https://github.com/acme/fx-db-app/pull/3", headSha: "f".repeat(40), candidateDigest: CODE.digest, required: true, state: "OPEN" }] } as never);
const taskOf = (w: ReturnType<typeof world>) => ({ ...(w.task as object), workflow: openWorkflow() }) as never;

describe("runTestReviews asks ONE review per test, answered per row: each answer stands for its own row", () => {
  // Kills: one review per requirement row (six paid calls for one test), or the parts left out of the verdict, or a review charged outside the task's meter.
  it("one metered review for the one test check; all six rows read Proven from their own answers", async () => {
    const w = world();
    expect(await runTestReviews(w.deps, w.task, { workflow: workflowOf(), proof, read: files, files: patched })).toBe("reviewed");
    expect(w.prompts).toHaveLength(CALLS_A_REVIEW);
    expect(w.metered).toEqual(Array.from({ length: CALLS_A_REVIEW }, () => ({ taskId, purpose: "code_review" })));
    // The reviewer is shown every requirement the test covers, parts included, and the test's measurement on the original code.
    for (const text of ["The response status is 200", "The body is", "The test asserts the version value"]) expect(w.prompts.join("\n")).toContain(text);
    expect(w.prompts.join("\n")).toContain("assertion_failed_on_old");
    const kept = await readKeptTestRules(w.deps, (await workspaceKeys(w.deps, "ws-1")).workspaceKey, CODE.digest);
    expect(Object.keys(kept!.reviews).sort()).toEqual(ALL.map((id) => testReviewKeyForRequirement("proposed-1", id)).sort());
    expect(rowsOf({ ...proof, testRules: kept }).map((row) => [row.claimId, row.result])).toEqual(ALL.map((id) => [id, "proven"]));
    // Settled: asked again, nothing is sent.
    expect(await runTestReviews(w.deps, w.task, { workflow: workflowOf(), proof, read: files, files: patched })).toBe("already");
    expect(w.prompts).toHaveLength(CALLS_A_REVIEW);
  });

  // Kills: the cap counting rows: a test that covers 20 requirements must cost a call per 5 requirements (REVIEW PER REQUIREMENT 1214: split, never cut; OP-FIVE 1225: 5 a call while the first ask is within half the head's count), not 20 (and never run into the 16-call cap).
  it("a test that covers 20 rows runs four calls of 5 (every requirement shown whole) and proves all 20", async () => {
    const claims = Array.from({ length: 20 }, (_, index) => ({ id: String(index + 1), text: `GET /version answers case ${String(index + 1)}` }));
    const wide: PlanDocument = { ...PLAN, claims, checks: { ...PLAN.checks!, proves: { "proposed-1": claims.map((claim) => claim.id) } } };
    const context: ProofContext = { ...proof, plan: wide };
    const w = world();
    expect(await runTestReviews(w.deps, w.task, { workflow: workflowOf(), proof: context, read: files, files: patched })).toBe("reviewed");
    expect(w.prompts).toHaveLength(4);
    expect(w.metered).toHaveLength(4);
    const kept = await readKeptTestRules(w.deps, (await workspaceKeys(w.deps, "ws-1")).workspaceKey, CODE.digest);
    const rows = proofParts(workflowOf(), { ...context, testRules: kept }, files)!.table.rows;
    expect(rows).toHaveLength(20);
    expect(rows.every((row) => row.result === "proven")).toBe(true);
  });

  // Kills: a failed review of the test proving some of the rows it covers.
  it("a test that fails its review for every row proves none of them", () => {
    const failed: TestReviewOutcome = { ran: true, verdict: { checks: answer(true), failsForRightReason: answer(false), real: answer(true) } };
    const rows = rowsOf(live(reviewedFor("proposed-1", ALL, failed)));
    expect(rows.map((row) => row.ruleVerdict!.reason)).toEqual(ALL.map(() => "review_failed"));
    expect(rows.some((row) => row.result === "proven")).toBe(false);
  });

  // Kills: an install with no meter making the review unmetered, or the rows not saying why.
  it("no meter: no call, kept as 'no_meter', and every row reads 'isn't set up'", async () => {
    const w = world({ meter: false });
    await runTestReviews(w.deps, w.task, { workflow: workflowOf(), proof, read: files, files: patched });
    expect(w.prompts).toHaveLength(0);
    const kept = await readKeptTestRules(w.deps, (await workspaceKeys(w.deps, "ws-1")).workspaceKey, CODE.digest);
    for (const id of ALL) expect(kept!.reviews[testReviewKeyForRequirement("proposed-1", id)], id).toEqual({ ran: false, failure: "no_meter" });
    expect(rowsOf({ ...proof, testRules: kept }).map((row) => row.ruleVerdict!.reason)).toEqual(ALL.map(() => "review_not_set_up"));
  });
});

describe("the merge sweep asks a review publish never asked (beta 1212)", () => {
  // Kills: the review asked only at publish: a code verified while no test proof was readable stays "nobody has reviewed" for ever.
  it("a verified code with no kept review gets its reviews on the next sweep, charged to the task, once", async () => {
    const w = world();
    const workspace = await published(w);
    w.advance(TEST_REVIEW_QUIET_MS + 1);
    expect(await verifyPublishedChanges(w.deps, taskOf(w))).toBe("already");
    expect(w.prompts).toHaveLength(CALLS_A_REVIEW);
    expect(w.metered.every((entry) => entry.taskId === taskId && entry.purpose === "code_review")).toBe(true);
    expect(await testReviewsState(w.deps, workspace, CODE.digest)).toBe("settled");
    expect((await w.store.get(testReviewsKey(workspace, CODE.digest)))?.["candidateDigest"]).toBe(CODE.digest);
    const kept = await readKeptTestRules(w.deps, workspace, CODE.digest);
    expect(rowsOf({ ...proof, testRules: kept }).map((row) => row.result)).toEqual(ALL.map(() => "proven"));
    // Settled: the next sweep asks nothing again (no second charge).
    await verifyPublishedChanges(w.deps, taskOf(w));
    expect(w.prompts).toHaveLength(CALLS_A_REVIEW);
  });

  // Kills: a sweep racing the publication's own ask (two charges for one review).
  it("right after the publication verified the code, the sweep leaves the review to it", async () => {
    const w = world();
    await published(w);
    await verifyPublishedChanges(w.deps, taskOf(w));
    expect(w.prompts).toHaveLength(0);
  });

  // Kills: a change with no test of Rovara's own being read on every sweep for ever.
  it("with no test proof to review, the sweep looks a bounded number of times and then stops", async () => {
    const w = world();
    w.setProof({ ...proof, testProof: undefined });
    const workspace = await published(w);
    w.advance(TEST_REVIEW_QUIET_MS + 1);
    for (let index = 0; index < TEST_REVIEW_SWEEPS_MAX + 2; index += 1) await verifyPublishedChanges(w.deps, taskOf(w));
    expect((await w.store.get(verifiedFilesKey(workspace, CODE.digest)))?.["testReviewSweeps"]).toBe(TEST_REVIEW_SWEEPS_MAX);
    // The proof turns up later than the bounded looks: nothing is asked by the sweep any more, and nothing was ever charged. Issue 5 (beta BV-17): the rows it now holds on a test review are not left "being reviewed" for good: the
    // reviews were already ended, so they are ended too, each a final "couldn't check" kept with no call.
    w.setProof(proof);
    await verifyPublishedChanges(w.deps, taskOf(w));
    expect(w.prompts).toHaveLength(0);
    expect(await testReviewsState(w.deps, workspace, CODE.digest)).toBe("settled");
    expect(Object.values((await readKeptTestRules(w.deps, workspace, CODE.digest))?.reviews ?? {})).toEqual(expect.arrayContaining([{ ran: false, failure: TEST_REVIEW_GAVE_UP }]));
    expect(new Set(Object.values((await readKeptTestRules(w.deps, workspace, CODE.digest))?.reviews ?? {}).map((outcome) => JSON.stringify(outcome)))).toEqual(new Set([JSON.stringify({ ran: false, failure: TEST_REVIEW_GAVE_UP })]));
  });

  // Kills: the sweep bound applied only with no kept row: a kept row with an open entry the rule no longer owes (an older row's requirement-id key) is read on every sweep for ever.
  it("a kept row that stays unsettled with nothing owed is looked at a bounded number of times", async () => {
    const w = world();
    const workspace = await published(w);
    await w.store.put({ item: { ...testReviewsKey(workspace, CODE.digest), entityType: "TEST_REVIEWS", proofRules: PROOF_RULES_VERSION, reviewRules: TEST_REVIEW_RULES_VERSION, askedTexts: askedTextsFor("proposed-1", PLAN), candidateDigest: CODE.digest, reviewedAt: now,
      reviews: { "1": { ran: false, failure: "outage" }, ...reviewedFor("proposed-1", ALL, REVIEWED) }, attempts: { "1": 1, ...Object.fromEntries(ALL.map((id) => [testReviewKeyForRequirement("proposed-1", id), 1])) }, testSources: [] as never } });
    w.advance(TEST_REVIEW_QUIET_MS + 1);
    expect(await testReviewsState(w.deps, workspace, CODE.digest)).toBe("unsettled");
    for (let index = 0; index < TEST_REVIEW_SWEEPS_MAX + 3; index += 1) await verifyPublishedChanges(w.deps, taskOf(w));
    expect(w.prompts).toHaveLength(0);
    expect((await w.store.get(verifiedFilesKey(workspace, CODE.digest)))?.["testReviewSweeps"]).toBe(TEST_REVIEW_SWEEPS_MAX);
  });

  // Kills: an install with no reviewer leaving the rows at "nobody has reviewed" after the sweep.
  it("an install with no reviewer: the sweep keeps 'no_reviewer' and the rows say the review isn't set up", async () => {
    const w = world({ reviewer: false });
    const workspace = await published(w);
    w.advance(TEST_REVIEW_QUIET_MS + 1);
    await verifyPublishedChanges(w.deps, taskOf(w));
    const kept = await readKeptTestRules(w.deps, workspace, CODE.digest);
    expect(rowsOf({ ...proof, testRules: kept }).map((row) => row.ruleVerdict!.words)).toEqual(ALL.map(() => "Couldn't check: Rovara's test review isn't set up for this project"));
  });
});

// ---- 12-12b: one asker per review, a redacted prompt, and a review only for a check the row's rule reads

describe("one asker per test review: a claim written before the call", () => {
  // Kills: no claim (or a claim not checked): the publication and a sweep, or two sweeps, both ask and both pay for the same test.
  it("two passes on the same code at once ask the one review once, and both answers end up kept", async () => {
    const w = world();
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const reply = replyForEach({ checks: answer(true), failsForRightReason: answer(true), real: answer(true), members: [], conditions: [] });
    (w.deps as unknown as Record<string, unknown>)["tierReviewCall"] = async ({ prompt }: { prompt: string }) => { w.prompts.push(prompt); await gate; return reply(prompt); };
    const first = runTestReviews(w.deps, w.task, { workflow: workflowOf(), proof, read: files, files: patched });
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The other asker holds it: this one waits (a later pass looks again), it does not ask.
    expect(await runTestReviews(w.deps, w.task, { workflow: workflowOf(), proof, read: files, files: patched })).toBe("waiting");
    open();
    expect(await first).toBe("reviewed");
    expect(w.prompts).toHaveLength(CALLS_A_REVIEW);
    expect(w.metered).toHaveLength(CALLS_A_REVIEW);
    const workspace = (await workspaceKeys(w.deps, "ws-1")).workspaceKey;
    expect(await testReviewsState(w.deps, workspace, CODE.digest)).toBe("settled");
    // The claim is given back once the answer is kept.
    expect(await w.store.get(testReviewClaimKey(workspace, CODE.digest, "proposed-1"))).toBeUndefined();
  });

  // Kills: a claim that never goes stale (an asker that stopped mid-call blocks the review for good), or one that is retaken while still fresh.
  it("a fresh claim held elsewhere is left alone; one gone stale is taken again", async () => {
    const w = world();
    const workspace = (await workspaceKeys(w.deps, "ws-1")).workspaceKey;
    const claim = testReviewClaimKey(workspace, CODE.digest, "proposed-1");
    await w.store.put({ item: { ...claim, entityType: "TEST_REVIEW_CLAIM", taskId, token: "other", claimedAt: Date.parse(now) } });
    expect(await runTestReviews(w.deps, w.task, { workflow: workflowOf(), proof, read: files, files: patched })).toBe("waiting");
    expect(w.prompts).toHaveLength(0);
    w.advance(TEST_REVIEW_CLAIM_STALE_MS + 1);
    expect(await runTestReviews(w.deps, w.task, { workflow: workflowOf(), proof, read: files, files: patched })).toBe("reviewed");
    expect(w.prompts).toHaveLength(CALLS_A_REVIEW);
  });

  // Kills: an asker that took the claim after another kept the review (read before the claim) asking and paying again.
  it("a review kept between the read and the claim is not asked again", async () => {
    const w = world();
    const workspace = (await workspaceKeys(w.deps, "ws-1")).workspaceKey;
    const get = w.store.get.bind(w.store);
    let reads = 0;
    (w.store as { get: unknown }).get = async (key: Parameters<typeof get>[0]) => {
      if (key.sk === testReviewsKey(workspace, CODE.digest).sk && reads++ === 0) {
        const answer = await get(key);
        await w.store.put({ item: { ...testReviewsKey(workspace, CODE.digest), entityType: "TEST_REVIEWS", proofRules: PROOF_RULES_VERSION, reviewRules: TEST_REVIEW_RULES_VERSION, askedTexts: askedTextsFor("proposed-1", PLAN), candidateDigest: CODE.digest, reviewedAt: now, reviews: reviewedFor("proposed-1", ALL, REVIEWED) as never, attempts: Object.fromEntries(ALL.map((id) => [testReviewKeyForRequirement("proposed-1", id), 1])), testSources: [] } });
        return answer;
      }
      return get(key);
    };
    await runTestReviews(w.deps, w.task, { workflow: workflowOf(), proof, read: files, files: patched });
    expect(w.prompts).toHaveLength(0);
  });
});

describe("the requirements shown to the reviewer are redacted", () => {
  // Kills: the requirement list only escaped: a key a person pasted into the task reaches the reviewer's prompt.
  it("a key in a requirement's words never reaches the prompt", () => {
    const key = ["AK", "IA", "Z7Q3".repeat(4)].join("");
    const prompt = testReviewPrompt({ requirements: [{ id: "1", text: `The deploy uses ${key} to sign in` }], testDiff: TEST_PATCH, results: { candidate: "passed", original: { verdict: "proves_change", reason: "assertion_failed_on_old" } } });
    expect(prompt).not.toContain(key);
    expect(prompt).toContain("The deploy uses");
  });
});

describe("a test review only for a check the row's rule reads", () => {
  // Kills: linkedChecksOf inheriting every check named for a parent: a non-suite check of the parent was asked on its parts' account (their words in its prompt), a review the parts' rule never reads.
  it("a parent's own non-suite test check is reviewed for the parent only, never on its parts' account", async () => {
    const plan: PlanDocument = { ...PLAN, checks: { ...PLAN.checks!, proves: { "proposed-1": ["1", "2"], "proposed-2": ["1"] }, expectOnBase: { "proposed-1": "fail", "proposed-2": "fail" } } };
    const measured = { ...(stampedProof as object), items: [
      { checkId: "readiness:0", label: SUITE.label, granularity: "check", verdict: "proves_change", reason: "assertion_failed_on_old" },
      { checkId: "readiness:1", label: LINT.label, granularity: "check", verdict: "proves_change", reason: "assertion_failed_on_old" },
    ] } as never;
    const context: ProofContext = { ...proof, plan, testProof: measured, checkBaseRuns: { "proposed-1": "failed", "proposed-2": "failed" } };
    const w = world();
    await runTestReviews(w.deps, w.task, { workflow: workflowOf(), proof: context, read: files, files: patched });
    const lint = w.prompts.filter((prompt) => prompt.includes("A client calling GET") && !prompt.includes("A new test file"));
    expect(lint).toHaveLength(1);
    expect(lint[0]).not.toContain("The response status is 200");
    expect(lint[0]).not.toContain("The body is");
  });
});

// ---- beta 1214: a pass that runs out never loses a paid review, and never leaves a card "still checking the tests" for good

/** A store as a deployed pass bounds it (`aws/core-job-pass.ts`): once the pass is spent, every operation on it is refused. */
const boundedOver = (store: MemoryDocumentStore, spent: { value: boolean }): MemoryDocumentStore => new Proxy(store, {
  get(target, property) {
    const value = Reflect.get(target, property, target) as unknown;
    if (typeof value !== "function") return value;
    return async (...args: unknown[]) => { if (spent.value) throw new PassBudgetExhausted(); return await Reflect.apply(value, target, args) as unknown; };
  },
});
const headCountAfter = async (w: ReturnType<typeof world>) => (await w.store.get({ pk: reviewerCallsPk(ORG, taskId), sk: `HEAD#test-review-${CODE.digest}` }))?.["count"] as number;
/** The world's deps on a bounded store whose pass is spent by the reviewer's call (W4: 12 requirements, about 15 seconds of a 20-second pass). */
function spentByTheCall(w: ReturnType<typeof world>) {
  const spent = { value: false };
  const base = w.deps as unknown as { tierReviewCall: (input: { prompt: string }) => Promise<string> };
  const deps = { ...(w.deps as object), store: boundedOver(w.store, spent), tierReviewCall: async (input: { prompt: string }) => { const reply = await base.tierReviewCall(input); spent.value = true; return reply; } } as never;
  return { deps, spent };
}
const claimsOf = async (w: ReturnType<typeof world>, workspace: { pk: string }) => (await w.store.query({ pk: workspace.pk, sk: { op: "beginsWith", prefix: `TEST_REVIEW_CLAIM#${CODE.digest}#` } })).items;
const QUIET_AT = Date.parse(now) + TEST_REVIEW_QUIET_MS + 1;

describe("a pass that runs out keeps what it paid for (beta 1214, W4)", () => {
  // Kills: the review's claim, count and answers written through the pass's bounded store: the answer came back after the pass was spent, `test_review.not_kept PassBudgetExhausted`, the claim stayed, the sweep's count
  // was refused too, and the next pass paid again (seven paid calls for one task, the card at "Checking" for good).
  it("the answer of a review that outlasted the pass is kept on the store the pass is built on, its claim is given back, and no later pass pays again", async () => {
    const w = world();
    const workspace = await published(w);
    w.advance(TEST_REVIEW_QUIET_MS + 1);
    const { deps, spent } = spentByTheCall(w);
    expect(await verifyPublishedChanges(deps, taskOf(w), undefined, { paidStore: w.store })).toBe("already");
    expect(w.prompts).toHaveLength(CALLS_A_REVIEW);
    expect(await testReviewsState(w.deps, workspace, CODE.digest)).toBe("settled");
    expect(rowsOf({ ...proof, testRules: await readKeptTestRules(w.deps, workspace, CODE.digest) }).map((row) => row.result)).toEqual(ALL.map(() => "proven"));
    expect(await claimsOf(w, workspace)).toEqual([]);
    spent.value = false;
    await verifyPublishedChanges(deps, taskOf(w), undefined, { paidStore: w.store });
    expect(w.prompts).toHaveLength(CALLS_A_REVIEW);
  });

  // N7 (beta 1214, W4): eight sweep passes each spent by the reviewer's call counted a call and kept nothing, so the head's cap of 16 was used up (`call_limit` at 01:56:43Z) and the review could never land.
  // Kills: the call counted on one store and the answer kept on another (or the answer kept only after the pass's allowance is checked): every aborted pass then spends a call of the cap.
  it("eight sweep passes, each spent by the reviewer's call: one call is counted and its answer kept, the head's cap is never reached, and the rows are Proven", async () => {
    const w = world();
    const workspace = await published(w);
    const { deps, spent } = spentByTheCall(w);
    const headCount = async () => (await w.store.get({ pk: reviewerCallsPk(ORG, taskId), sk: `HEAD#test-review-${CODE.digest}` }))?.["count"];
    for (let pass = 0; pass < 8; pass += 1) {
      // The passes come a sweep apart, each past the claim's life (a claim left by an aborted pass would be taken over).
      w.advance(TEST_REVIEW_CLAIM_STALE_MS + 1);
      spent.value = false;
      await verifyPublishedChanges(deps, taskOf(w), undefined, { paidStore: w.store });
    }
    expect(w.prompts).toHaveLength(CALLS_A_REVIEW);
    expect(await headCount()).toBe(CALLS_A_REVIEW);
    expect(await testReviewsState(w.deps, workspace, CODE.digest)).toBe("settled");
    const kept = await readKeptTestRules(w.deps, workspace, CODE.digest);
    expect(Object.values(kept!.reviews).some((outcome) => outcome?.ran !== true)).toBe(false);
    expect(rowsOf({ ...proof, testRules: kept }).map((row) => row.result)).toEqual(ALL.map(() => "proven"));
  });

  // The same eight passes as they ran on beta (no store of the pass's own): each aborted pass counts a call and keeps nothing, so the count climbs one a pass toward the cap.
  it("without the store the pass is built on, each of the eight aborted passes counts a call and keeps nothing (the W4 sequence)", async () => {
    const w = world();
    const workspace = await published(w);
    const { deps, spent } = spentByTheCall(w);
    for (let pass = 0; pass < 8; pass += 1) {
      w.advance(TEST_REVIEW_CLAIM_STALE_MS + 1);
      spent.value = false;
      await verifyPublishedChanges(deps, taskOf(w));
    }
    expect(w.prompts).toHaveLength(8 * CALLS_A_REVIEW);
    expect((await w.store.get({ pk: reviewerCallsPk(ORG, taskId), sk: `HEAD#test-review-${CODE.digest}` }))?.["count"]).toBe(8 * CALLS_A_REVIEW);
    // W4's 12 requirements took two calls a pass (ten requirements a call), so its eight aborted passes reached the head's cap exactly. OP-FIVE (1225): these six take two calls a pass too (5 and 1, one call of 6 before), so the same
    // eight aborted passes now use the whole count (it was 8 of 16) and a ninth pass is stopped by it; the count is never passed.
    expect(await headCountAfter(w)).toBeLessThanOrEqual(REVIEWER_CALLS_PER_HEAD_MAX);
    expect(await readKeptTestRules(w.deps, workspace, CODE.digest).then((rules) => Object.keys(rules?.reviews ?? {}))).toEqual([]);
  });

  // The fault as it was: the same pass with no store of its own to write to throws the paid answer away and leaves the claim, and the review is owed again.
  it("without the store the pass is built on, the paid answer is lost: the row stays owed (never read as settled) and says so", async () => {
    const w = world();
    const workspace = await published(w);
    w.advance(TEST_REVIEW_QUIET_MS + 1);
    const { deps, spent } = spentByTheCall(w);
    let waited = 0;
    await verifyPublishedChanges(deps, taskOf(w), undefined, { onReviewWaiting: () => { waited += 1; } });
    spent.value = false;
    expect(w.prompts).toHaveLength(CALLS_A_REVIEW);
    expect(waited).toBe(1);
    // The owed keys were noted before the ask: the row reads "unsettled", so the sweep asks again (and the try was not counted).
    expect(Object.keys((await w.store.get(testReviewsKey(workspace, CODE.digest)))?.["owed"] as object).sort()).toEqual(ALL.map((id) => testReviewKeyForRequirement("proposed-1", id)).sort());
    expect(await testReviewsState(w.deps, workspace, CODE.digest)).toBe("unsettled");
    expect((await w.store.get(verifiedFilesKey(workspace, CODE.digest)))?.["testReviewSweeps"]).toBeUndefined();
  });

  // Kills: a review started with a few seconds of the pass left (it outlasts the pass and the host that runs it), or a short pass counted as one of the sweep's bounded tries (five short passes and the review is given up for good).
  it("a pass with too little time left starts no review and counts no try; a pass with the time asks it", async () => {
    const w = world();
    const workspace = await published(w);
    w.advance(TEST_REVIEW_QUIET_MS + 1);
    let waited = 0;
    for (let index = 0; index < TEST_REVIEW_SWEEPS_MAX + 2; index += 1) {
      expect(await verifyPublishedChanges(w.deps, taskOf(w), undefined, { endsAt: QUIET_AT + 9_999, onReviewWaiting: () => { waited += 1; } })).toBe("already");
    }
    expect(w.prompts).toHaveLength(0);
    expect(waited).toBe(TEST_REVIEW_SWEEPS_MAX + 2);
    expect((await w.store.get(verifiedFilesKey(workspace, CODE.digest)))?.["testReviewSweeps"]).toBeUndefined();
    // Batch TR: the time to ask it is the call's estimate from its prompt (at most TEST_REVIEW_CALL_ESTIMATE_MAX_MS) plus the commit margin, no longer TEST_REVIEW_START_MIN_MS alone.
    await verifyPublishedChanges(w.deps, taskOf(w), undefined, { endsAt: QUIET_AT + TEST_REVIEW_COMMIT_MARGIN_MS + TEST_REVIEW_CALL_ESTIMATE_MAX_MS });
    expect(w.prompts).toHaveLength(CALLS_A_REVIEW);
    expect(await testReviewsState(w.deps, workspace, CODE.digest)).toBe("settled");
  });
});

describe("an ask that never finished is asked again (beta 1214, X1 and the old X1: 'still checking the tests' for 8 hours)", () => {
  /** X1's row: every answer but one kept and settled; the missing one was being asked when its pass ran out, and its claim is still on the store. */
  async function x1(w: ReturnType<typeof world>, workspace: { pk: string; sk: string }) {
    const answered = ALL.filter((id) => id !== "2.1.1");
    await w.store.put({ item: { ...testReviewsKey(workspace, CODE.digest), entityType: "TEST_REVIEWS", proofRules: PROOF_RULES_VERSION, reviewRules: TEST_REVIEW_RULES_VERSION, askedTexts: askedTextsFor("proposed-1", PLAN), candidateDigest: CODE.digest, reviewedAt: now,
      reviews: reviewedFor("proposed-1", answered, REVIEWED) as never, attempts: Object.fromEntries(answered.map((id) => [testReviewKeyForRequirement("proposed-1", id), 1])), testSources: testSourcesOf(patched) as never } });
  }

  // Kills: the sweep's gate reading only the kept answers: every kept one settled read "settled", so the requirement with no answer was never asked again.
  it("a claim left on the store makes a row whose kept answers are all settled read 'unsettled'; with no claim it reads 'settled'", async () => {
    const w = world();
    const workspace = await published(w);
    await x1(w, workspace);
    expect(await testReviewsState(w.deps, workspace, CODE.digest)).toBe("settled");
    await w.store.put({ item: { ...testReviewClaimKey(workspace, CODE.digest, "proposed-1"), entityType: "TEST_REVIEW_CLAIM", taskId, token: "left-behind", claimedAt: Date.parse(now) } });
    expect(await testReviewsState(w.deps, workspace, CODE.digest)).toBe("unsettled");
  });

  // Kills: a held claim counted as one of the sweep's tries (five sweeps inside the claim's life and the review is given up), or the stale claim never taken over.
  it("the sweep waits while the claim is live (no try counted), then takes the stale claim, asks only the missing requirement, and the row settles", async () => {
    const w = world();
    const workspace = await published(w);
    await x1(w, workspace);
    await w.store.put({ item: { ...testReviewClaimKey(workspace, CODE.digest, "proposed-1"), entityType: "TEST_REVIEW_CLAIM", taskId, token: "left-behind", claimedAt: Date.parse(now) } });
    w.advance(TEST_REVIEW_QUIET_MS + 1);
    for (let index = 0; index < TEST_REVIEW_SWEEPS_MAX + 1; index += 1) await verifyPublishedChanges(w.deps, taskOf(w));
    expect(w.prompts).toHaveLength(0);
    expect((await w.store.get(verifiedFilesKey(workspace, CODE.digest)))?.["testReviewSweeps"]).toBeUndefined();
    w.advance(TEST_REVIEW_CLAIM_STALE_MS + 1);
    await verifyPublishedChanges(w.deps, taskOf(w));
    expect(w.prompts).toHaveLength(1);
    expect(w.prompts[0]).toContain("The test asserts the version value");
    expect(w.prompts[0]).not.toContain("The response status is 200");
    expect(await claimsOf(w, workspace)).toEqual([]);
    expect(await testReviewsState(w.deps, workspace, CODE.digest)).toBe("settled");
    expect(rowsOf({ ...proof, testRules: await readKeptTestRules(w.deps, workspace, CODE.digest) }).map((row) => row.result)).toEqual(ALL.map(() => "proven"));
  });

  // Kills: the owed keys not noted before the ask: a pass that stops after keeping some answers leaves a row that reads "settled" with one never answered.
  it("an owed key noted on the row with no answer reads 'unsettled', whatever the kept answers say", async () => {
    const w = world();
    const workspace = await published(w);
    await x1(w, workspace);
    await w.store.update({ key: testReviewsKey(workspace, CODE.digest), ops: [change.set("owed", { [testReviewKeyForRequirement("proposed-1", "2.1.1")]: true })] });
    expect(await testReviewsState(w.deps, workspace, CODE.digest)).toBe("unsettled");
  });
});

describe("a review that waits on every pass, and owed keys of an older plan (beta 1214 follow-ups)", () => {
  // Kills: a row whose review waits on every pass told to the caller for ever (it is read first in every pass and starves the other rows), or the waits counted as tries (the review is given up).
  it("a review that waits has its row read first for at most TEST_REVIEW_PRIORITY_WAITS_MAX passes; it stays owed, no try is counted, and a pass with the time asks it", async () => {
    const w = world();
    const workspace = await published(w);
    w.advance(TEST_REVIEW_QUIET_MS + 1);
    let waited = 0;
    for (let index = 0; index < TEST_REVIEW_PRIORITY_WAITS_MAX + 3; index += 1) {
      expect(await verifyPublishedChanges(w.deps, taskOf(w), undefined, { endsAt: QUIET_AT + 9_999, onReviewWaiting: () => { waited += 1; } })).toBe("already");
    }
    expect(waited).toBe(TEST_REVIEW_PRIORITY_WAITS_MAX);
    const verified = await w.store.get(verifiedFilesKey(workspace, CODE.digest));
    expect(verified?.["testReviewWaits"]).toBe(TEST_REVIEW_PRIORITY_WAITS_MAX);
    expect(verified?.["testReviewSweeps"]).toBeUndefined();
    expect(w.prompts).toHaveLength(0);
    expect(await testReviewsState(w.deps, workspace, CODE.digest)).toBe("unsettled");
    await verifyPublishedChanges(w.deps, taskOf(w), undefined, { endsAt: QUIET_AT + TEST_REVIEW_COMMIT_MARGIN_MS + TEST_REVIEW_CALL_ESTIMATE_MAX_MS });
    expect(w.prompts).toHaveLength(CALLS_A_REVIEW);
    expect(await testReviewsState(w.deps, workspace, CODE.digest)).toBe("settled");
  });

  // Kills: `clearStaleRow` keeping the owed keys of the older rules (a requirement that left the plan keeps the row "unsettled" for good), or clearing them after this pass noted its own (a pass that stops part-way reads "settled").
  it("a stale row's owed keys are cleared with it: a requirement owed under the older rules that left the plan does not keep the row unsettled", async () => {
    const w = world();
    const workspace = await published(w);
    const gone = testReviewKeyForRequirement("proposed-1", "9.9.9");
    await w.store.put({ item: { ...testReviewsKey(workspace, CODE.digest), entityType: "TEST_REVIEWS", proofRules: PROOF_RULES_VERSION, reviewRules: TEST_REVIEW_RULES_VERSION - 1, candidateDigest: CODE.digest, reviewedAt: now,
      reviews: {}, attempts: {}, askedTexts: {}, owed: { [gone]: true }, testSources: testSourcesOf(patched) as never } });
    expect(await testReviewsState(w.deps, workspace, CODE.digest)).toBe("unsettled");
    w.advance(TEST_REVIEW_QUIET_MS + 1);
    await verifyPublishedChanges(w.deps, taskOf(w));
    expect(w.prompts).toHaveLength(CALLS_A_REVIEW);
    const owed = Object.keys((await w.store.get(testReviewsKey(workspace, CODE.digest)))?.["owed"] as object);
    expect(owed).not.toContain(gone);
    expect(owed.sort()).toEqual(ALL.map((id) => testReviewKeyForRequirement("proposed-1", id)).sort());
    expect(await testReviewsState(w.deps, workspace, CODE.digest)).toBe("settled");
  });

  // Kills: an owed key of a requirement that left the plan (same rules) kept for good: the row reads "unsettled" and every sweep reads the proof again until its tries run out.
  it("an owed key the rule no longer owes is let go when nothing is owed: the row reads settled again", async () => {
    const w = world();
    const workspace = await published(w);
    const answered = ALL;
    await w.store.put({ item: { ...testReviewsKey(workspace, CODE.digest), entityType: "TEST_REVIEWS", proofRules: PROOF_RULES_VERSION, reviewRules: TEST_REVIEW_RULES_VERSION, askedTexts: askedTextsFor("proposed-1", PLAN), candidateDigest: CODE.digest, reviewedAt: now,
      reviews: reviewedFor("proposed-1", answered, REVIEWED) as never, attempts: Object.fromEntries(answered.map((id) => [testReviewKeyForRequirement("proposed-1", id), 1])), owed: { [testReviewKeyForRequirement("proposed-1", "9.9.9")]: true }, testSources: testSourcesOf(patched) as never } });
    expect(await testReviewsState(w.deps, workspace, CODE.digest)).toBe("unsettled");
    w.advance(TEST_REVIEW_QUIET_MS + 1);
    await verifyPublishedChanges(w.deps, taskOf(w));
    expect(w.prompts).toHaveLength(0);
    expect(await testReviewsState(w.deps, workspace, CODE.digest)).toBe("settled");
  });
});

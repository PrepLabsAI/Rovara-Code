// Rung 1, wired in (owner 2026-12-10): the rules for a test Rovara wrote in its own change are what the proof table, the Proof section, the proof record and the requirement counts really read. Trust-critical: these cases
// fail if the rules are only defined and never called. Each names the mutant it kills.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { asKeptNow, replyForEach } from "../support/test-review-replies.js";
import { PROOF_RULES_VERSION, testReviewKeyForRequirement, type PlanDocument } from "@agentx/contracts";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { requirementProofOf } from "../../packages/contracts/src/requirement-proof-rule.js";
import { isRefusalRequirement, isVisualRequirement, testRequirementProofOf, type ChangedTestSource, type TestRequirementClaim, type TestRequirementInput, type TestRequirementItem } from "../../packages/contracts/src/test-requirement-proof.js";
import type { TestReviewOutcome } from "../../packages/contracts/src/test-review-verdict.js";
import type { ScenarioProofInput } from "../../packages/contracts/src/scenario-proof.js";
import { ProofSummarySchema } from "../../packages/contracts/src/proof-record.js";
import { proofParts, proofSection, type ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import { proofSummaryOfParts, requirementSummaryOf } from "../../packages/broker/src/core/build-step/requirement-proof.js";
import { heldByPartWords, testProofLinesOf } from "../../packages/broker/src/core/proof/proof-table.js";
import { proofWithKeptTestRules, readKeptTestRules, reviewIsSettled, runTestReviews, testReviewsKey, testSourcesOf } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { reviewRovaraTest } from "../../packages/broker/src/core/build-step/test-review.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { verifiedFilesKey } from "../../packages/broker/src/core/build-step/changed-files.js";
import { ORG } from "../support/service-host.js";

// ---- the pure rules: weakest wins, one weak link blocks, (b) the refusal

const CLAIM: TestRequirementClaim = { claimId: "c1", text: 'Admins see an "Export CSV" button on the orders page', visual: true };
const SCREEN_TEST: ChangedTestSource = {
  path: "src/orders/OrdersPage.test.tsx",
  source: ['import { OrdersPage } from "./OrdersPage";', 'it("admin sees it", () => {', '  expect(screen.getByRole("button", { name: /export csv/i })).toBeInTheDocument();', "});"].join("\n"),
};
const item = (verdict: TestRequirementItem["verdict"], reason: TestRequirementItem["reason"], checkId = "k1"): TestRequirementItem => ({ checkId, verdict, reason });
const PROVES = item("proves_change", "assertion_failed_on_old");
const answer = (pass: boolean, reason = pass ? "ok" : "no good") => ({ pass, reason });
const REVIEWED: TestReviewOutcome = { ran: true, verdict: { checks: answer(true), failsForRightReason: answer(true), real: answer(true) } };
function input(over: Partial<TestRequirementInput> = {}): TestRequirementInput {
  return { claims: [CLAIM], checkProves: { k1: ["c1"] }, checkResults: [{ checkId: "k1", status: "PASS" }], proofItems: [PROVES], weakening: [], changedTests: [SCREEN_TEST], changedSources: ["src/orders/OrdersPage.tsx"], reviews: { "check:k1#claim:c1": REVIEWED, "check:k2#claim:c1": REVIEWED }, ...over };
}

describe("the weakest evidence wins (mixed kinds)", () => {
  const scenario = (assertions: ScenarioProofInput["scenarios"][number]["assertions"], baseline: ScenarioProofInput["baseline"]): ScenarioProofInput => ({
    scenarios: [{ scenarioId: "s1", assertions }], scenarioProves: { s1: ["c1"] }, claims: [{ claimId: "c1", text: CLAIM.text }], baseline,
    candidate: { status: "PASSED", rows: [{ scenarioId: "s1", status: "PASSED" }] },
  });
  const negativeOnly = scenario([{ kind: "visible", testId: "export-csv", equals: false }], { status: "PASSED", rows: [{ scenarioId: "s1", status: "PASSED" }] });
  const positive = scenario([{ kind: "visible", testId: "export-csv", equals: true }, { kind: "text", testId: "export-csv", equals: "Export CSV" }], { status: "FAILED", rows: [{ scenarioId: "s1", status: "FAILED", failedAssertion: { kind: "visible", expected: "visible" } }] });

  // Kills: "proven" outranking "checked, not proven" (the old rank): a proving test beside a scenario that only shows something is absent was shown as Proven.
  it("a proving test plus a negative-only scenario is NOT Proven", () => {
    expect(requirementProofOf({ tests: input() })[0]).toMatchObject({ result: "proven" });
    const mixed = requirementProofOf({ tests: input(), scenarios: negativeOnly })[0]!;
    expect(mixed).toMatchObject({ result: "checked_not_proven", kind: "scenario", reason: "negative_only", provenBy: [] });
  });

  // Kills: "proven" outranking "could not check".
  it("a proving test plus a scenario that could not be checked is not Proven, and says so", () => {
    const mixed = requirementProofOf({ tests: input(), scenarios: { ...positive, baseline: undefined } })[0]!;
    expect(mixed).toMatchObject({ result: "could_not_check", kind: "scenario", provenBy: [] });
  });

  // Kills: the reverse mutant (a weak reading that wins when both kinds are weak but differently) and a lost proof when every kind proves.
  it("only when every kind proves is the claim Proven, and it lists the kinds", () => {
    expect(requirementProofOf({ tests: input(), scenarios: positive })[0]).toMatchObject({ result: "proven", provenBy: ["test", "scenario"] });
    expect(requirementProofOf({ tests: input({ proofItems: [item("does_not_prove", "passed_on_old")] }), scenarios: positive })[0]).toMatchObject({ result: "checked_not_proven", kind: "test" });
  });
});

describe("one weak link blocks", () => {
  // Kills: `items.some(proves)` returning first: another linked check that passes without the change was hidden by the one that proves.
  it("a linked check that also passes without the change keeps the claim from Proven, whichever comes first", () => {
    const base = { checkProves: { k1: ["c1"], k2: ["c1"] }, checkResults: [{ checkId: "k1", status: "PASS" as const }, { checkId: "k2", status: "PASS" as const }] };
    for (const proofItems of [[PROVES, item("does_not_prove", "passed_on_old", "k2")], [item("does_not_prove", "passed_on_old", "k2"), PROVES]]) {
      expect(testRequirementProofOf(input({ ...base, proofItems }))[0]).toMatchObject({ result: "checked_not_proven", reason: "test_passes_without_change" });
    }
  });

  // Kills: a weak item inside ONE check (per-test items) being outvoted by a strong one.
  it("one test of a check that passed on the original code blocks the claim as well", () => {
    expect(testRequirementProofOf(input({ proofItems: [PROVES, item("does_not_prove", "passed_on_old")] }))[0]).toMatchObject({ result: "checked_not_proven", reason: "test_passes_without_change" });
  });

  // Kills: a linked check that could not be told, or needed the new code to load, being outvoted by a proving one.
  it("a linked check that could not load on the original code, or gave no answer, blocks too", () => {
    const base = { checkProves: { k1: ["c1"], k2: ["c1"] }, checkResults: [{ checkId: "k1", status: "PASS" as const }, { checkId: "k2", status: "PASS" as const }] };
    expect(testRequirementProofOf(input({ ...base, proofItems: [PROVES, item("could_not_run_on_old", "load_failure_on_old", "k2")] }))[0]).toMatchObject({ result: "checked_not_proven", reason: "test_needed_new_code" });
    expect(testRequirementProofOf(input({ ...base, proofItems: [PROVES, item("not_checked", "timed_out", "k2")] }))[0]).toMatchObject({ result: "could_not_check", reason: "test_old_run_unclear" });
  });

  // Kills (W5, 2026-12-27): any answer on one linked check being left out because another check passed its own review; and a check with none of the change's tests being waited for.
  it("the weakest review of the linked checks wins, also on a check that ran none of the change's tests", () => {
    const says = (checks: boolean, right = true, real = true): TestReviewOutcome => ({ ran: true, verdict: { checks: answer(checks, "no"), failsForRightReason: answer(right, "no"), real: answer(real, "no") } });
    const base = { checkProves: { k1: ["c1"], k2: ["c1"] }, checkResults: [{ checkId: "k1", status: "PASS" as const }, { checkId: "k2", status: "PASS" as const }], proofItems: [PROVES, item("proves_change", "assertion_failed_on_old", "k2")] };
    const NEW = [input().changedTests[0]!.path];
    const read = (review: TestReviewOutcome | undefined, over: Partial<TestRequirementInput> = { checkTestFiles: { k1: NEW, k2: [] }, checksWithNoTests: ["k2"] }) => testRequirementProofOf(input({ ...base, ...over, reviews: { "check:k1#claim:c1": says(true), ...(review === undefined ? {} : { "check:k2#claim:c1": review }) } }))[0]!.reason;
    for (const review of [says(false), says(false, false), says(false, true, false), says(true, false)]) expect(read(review)).toBe("review_failed");
    for (const failure of ["empty", "outage"]) expect(read({ ran: false, failure })).toBe("review_not_checked");
    expect(read(says(true))).toBe("test_failed_before_passes_now");
    // Nothing kept: with no test of its own there is nothing to wait for; with one, the review is still to be asked.
    // Changed 2026-12-28 (was `review_not_checked`): a check never asked because it has nothing to review does not cancel another undoubted check's own reviewed test; the project's suite beside the check that names the new test read worse than live.
    expect(read(undefined)).toBe("test_failed_before_passes_now");
    const NOTHING = { checkTestFiles: { k1: NEW, k2: [] }, checksWithNoTests: ["k2"] };
    // Neither a doubted check's tests, nor a doubted check with nothing to review, let a review go; and with no other check's tests to review nothing is.
    for (const over of [{ ...NOTHING, doubtedChecks: ["k1"] }, { ...NOTHING, doubtedChecks: ["k2"] }, { ...NOTHING, doubtedChecks: ["k1", "k2"] }, { checksWithNoTests: ["k1", "k2"] }]) expect(read(undefined, over), JSON.stringify(over)).toBe("review_not_checked");
    // The other check's own review still decides, and is waited for.
    const alone = (reviews: TestRequirementInput["reviews"], over: Partial<TestRequirementInput> = {}) => testRequirementProofOf(input({ ...base, ...NOTHING, reviews, ...over }))[0]!.reason;
    expect(alone({})).toBe("review_not_asked");
    expect(alone({ "check:k1#claim:c1": says(false) })).toBe("review_failed");
    expect(alone({ "check:k1#claim:c1": { ran: false, failure: "outage" } })).toBe("review_not_checked");
    // The one with nothing to review must still have passed, on this code and as measured.
    expect(alone({ "check:k1#claim:c1": says(true) }, { checkResults: [{ checkId: "k1", status: "PASS" }, { checkId: "k2", status: "FAILED" }] })).toBe("test_failed_now");
    expect(alone({ "check:k1#claim:c1": says(true) }, { checkResults: [{ checkId: "k1", status: "PASS" }] })).toBe("test_not_run");
    expect(alone({ "check:k1#claim:c1": says(true) }, { proofItems: [PROVES, item("does_not_prove", "passed_on_old", "k2")] })).toBe("test_passes_without_change");
    expect(read(undefined, { checkTestFiles: { k1: NEW, k2: NEW }, checksWithNoTests: [] })).toBe("review_not_asked");
    expect(read(undefined, {})).toBe("review_not_asked");
  });

  it("every linked check proving is Proven", () => {
    const base = { checkProves: { k1: ["c1"], k2: ["c1"] }, checkResults: [{ checkId: "k1", status: "PASS" as const }, { checkId: "k2", status: "PASS" as const }], proofItems: [PROVES, item("proves_change", "assertion_failed_on_old", "k2")] };
    expect(testRequirementProofOf(input(base))[0]).toMatchObject({ result: "proven" });
  });
});

describe("(b): a member is refused when calling the action", () => {
  const REFUSAL: TestRequirementClaim = { claimId: "c2", text: "A member who calls the export directly is refused", visual: false, refusal: true };
  const REFUSAL_TEST: ChangedTestSource = {
    path: "src/orders/export.test.ts",
    source: ['import { exportOrders } from "./export";', 'it("a member is refused", async () => {', '  const response = await exportOrders({ role: "member" });', "  expect(response.status).toBe(403);", "});"].join("\n"),
  };
  const refusalInput = (over: Partial<TestRequirementInput> = {}) => input({ claims: [REFUSAL], checkProves: { k1: ["c2"] }, changedTests: [REFUSAL_TEST], changedSources: ["src/orders/export.ts"], reviews: { "check:k1#claim:c2": REVIEWED }, ...over });

  // Kills: (b) never proven, or proven by something that does not call as a member and expect a refusal.
  it("is proven only by a test that calls the action as a member and expects a refusal, failed before, passes now, reviewed", () => {
    expect(testRequirementProofOf(refusalInput())[0]).toMatchObject({ claimId: "c2", result: "proven" });
  });

  // Kills: (b) proven by the screen's test (the rendered page with no button says nothing of the server).
  it("a test that only renders the screen does not prove it", () => {
    expect(testRequirementProofOf(refusalInput({ changedTests: [SCREEN_TEST], changedSources: ["src/orders/OrdersPage.tsx"] }))[0]).toMatchObject({ result: "checked_not_proven", reason: "test_not_a_refusal" });
  });

  // Kills (W5, 2026-12-27): the refusal or visual rule passing on a test only ANOTHER check ran.
  it("the test read is one the requirement's own checks ran, where that is known", () => {
    const other = refusalInput({ changedTests: [REFUSAL_TEST, SCREEN_TEST], checkTestFiles: { k1: [SCREEN_TEST.path], k2: [REFUSAL_TEST.path] } });
    expect(testRequirementProofOf(other)[0]).toMatchObject({ reason: "test_not_a_refusal" });
    expect(testRequirementProofOf({ ...other, checkTestFiles: { k1: [REFUSAL_TEST.path] } })[0]).toMatchObject({ result: "proven" });
    expect(testRequirementProofOf({ ...other, checkTestFiles: {} })[0]).toMatchObject({ result: "proven" });
  });

  // Kills: a check left out for having nothing to review (its files are not known) still lending the rule every changed test, a doubted check's too.
  it("a check with nothing to review lends the refusal rule no other check's test", () => {
    const two = refusalInput({ checkProves: { k1: ["c2"], k2: ["c2"] }, checkResults: [{ checkId: "k1", status: "PASS" }, { checkId: "k2", status: "PASS" }], proofItems: [PROVES, item("proves_change", "assertion_failed_on_old", "k2")], changedTests: [REFUSAL_TEST, SCREEN_TEST], checksWithNoTests: ["k2"] });
    expect(testRequirementProofOf({ ...two, checkTestFiles: { k1: [SCREEN_TEST.path] } })[0]).toMatchObject({ reason: "test_not_a_refusal" });
    expect(testRequirementProofOf({ ...two, checkTestFiles: { k1: [REFUSAL_TEST.path] } })[0]).toMatchObject({ result: "proven" });
  });

  // Kills: the refusal test counted as a proof although it passes on the original code (a refusal that is already there proves nothing of the change).
  it("a refusal test that already passed on the original code is not proven", () => {
    expect(testRequirementProofOf(refusalInput({ proofItems: [item("does_not_prove", "passed_on_old")] }))[0]).toMatchObject({ result: "checked_not_proven", reason: "test_passes_without_change" });
    expect(testRequirementProofOf(refusalInput({ proofItems: [item("could_not_run_on_old", "load_failure_on_old")] }))[0]).toMatchObject({ result: "checked_not_proven", reason: "test_needed_new_code" });
  });

  // Kills: a refusal test with no member in it (an admin call that is refused, or a bare throw), and a test that is not about the change.
  it("the call must be as a member and the test must import what the change touched", () => {
    const asAdmin = { path: "x.test.ts", source: ['import { exportOrders } from "./export";', 'it("x", async () => { await expect(exportOrders({ role: "admin" })).rejects.toThrow(); });'].join("\n") };
    expect(testRequirementProofOf(refusalInput({ changedTests: [asAdmin] }))[0]).toMatchObject({ reason: "test_not_a_refusal" });
    expect(testRequirementProofOf(refusalInput({ changedSources: ["src/other/thing.ts"] }))[0]).toMatchObject({ reason: "test_not_a_refusal" });
  });

  // Kills: (a) and (b) merged: the screen's half is a visual requirement proven on its own, and (b) is read from the plan card's sentence or its words.
  it("(a) 'not visible' is the screen's, (b) is read from the plan card's sentence or the requirement's words", () => {
    expect(isRefusalRequirement("A member does not see the Export CSV button")).toBe(false);
    expect(isVisualRequirement("A member does not see the Export CSV button")).toBe(true);
    expect(isRefusalRequirement("A member who calls the export directly is refused")).toBe(true);
    expect(isVisualRequirement("A member who calls the export directly is refused")).toBe(false);
    expect(isRefusalRequirement("Members cannot export orders", "calls export as a member and expects a refusal")).toBe(true);
    expect(isRefusalRequirement("The orders page lists the newest orders first")).toBe(false);
  });
});

describe("a review that could not run is not checked, never proven", () => {
  // Kills: a model error, a refusal or an outage read as a pass.
  it("a reviewer that throws, is refused or answers nothing gives ran:false, and the rule reads it as could-not-check", async () => {
    const throwing = await reviewRovaraTest({ call: async () => { throw new Error("outage"); }, model: { model: undefined, sameModelAsChecked: false }, meter: async () => true, requirements: [{ id: "c1", text: "r" }], testDiff: "+x", results: { candidate: "passed", original: { verdict: "proves_change", reason: "assertion_failed_on_old" } } }).then((answers) => answers["c1"]!);
    expect(throwing).toMatchObject({ ran: false });
    const refused = await reviewRovaraTest({ call: async () => "{}", model: { model: undefined, sameModelAsChecked: false, refused: "none fits" }, meter: async () => true, requirements: [{ id: "c1", text: "r" }], testDiff: "+x", results: { candidate: "passed", original: { verdict: "proves_change", reason: "assertion_failed_on_old" } } });
    expect(refused).toEqual({ c1: { ran: false, failure: "refused" } });
    expect(testRequirementProofOf(input({ reviews: { "check:k1#claim:c1": throwing } }))[0]).toMatchObject({ result: "could_not_check", reason: "review_not_checked", review: throwing });
  });

  // Kills (W5): the other changed tests not counted, so a prompt over the limit is sent.
  it("tests too large to read with the other changed tests beside them are not sent", async () => {
    let called = 0;
    const outcome = await reviewRovaraTest({ call: async () => { called += 1; return "{}"; }, model: { model: undefined, sameModelAsChecked: false }, meter: async () => true, requirements: [{ id: "c1", text: "r" }], testDiff: "+x", otherTestDiff: "y".repeat(200_000), results: { candidate: "passed", original: { verdict: "proves_change", reason: "assertion_failed_on_old" } } });
    expect(called).toBe(0);
    expect(outcome).toEqual({ c1: { ran: false, failure: "too_large" } });
  });

  // Kills: the meter being optional at the call site: a review made with no meter answer.
  it("no call is made when the meter does not allow it", async () => {
    let called = 0;
    const outcome = await reviewRovaraTest({ call: async () => { called += 1; return "{}"; }, model: { model: undefined, sameModelAsChecked: false }, meter: async () => "no_room", requirements: [{ id: "c1", text: "r" }], testDiff: "+x", results: { candidate: "passed", original: { verdict: "proves_change", reason: "assertion_failed_on_old" } } });
    expect(called).toBe(0);
    expect(outcome["c1"]).toMatchObject({ ran: false });
  });
});

// ---- the proof table, section, record and counts: the wiring is live

const taskId = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e7";
const now = "2026-12-10T12:00:00.000Z";
const CODE = createCandidateManifest([{ repositoryId: "sample", commitSha: "1".repeat(40), treeSha: "1".repeat(40), baseCommitSha: "e".repeat(40) }]);
const cwd = "repo/sample";
const run = (id: string, label: string, file: string) => ({ id, label, command: { cwd, executable: "npx", args: ["vitest", "run", file], timeoutSeconds: 60 } });
const CHECKS = [run("ui", "Orders page test", "src/orders/OrdersPage.test.tsx"), run("api", "Export refusal test", "src/orders/export.test.ts")];
const PLAN: PlanDocument = {
  schemaVersion: 1, title: "Export", why: [{ text: "Admins export orders.", author: "Priya" }], notChanging: [], risks: [], decisions: [],
  claims: [{ id: "1", text: 'Admins see an "Export CSV" button on the orders page' }, { id: "2", text: "A member who calls the export directly is refused" }],
  proofInWords: { "1": "shows the orders page to an admin and finds the button", "2": "calls export as a member and expects a refusal" },
  checks: { proposed: CHECKS, proves: { ui: ["1"], api: ["2"] }, expectOnBase: { ui: "fail", api: "fail" } },
};
const files = {
  files: [
    { repository: "sample", path: "src/orders/OrdersPage.tsx", added: 20, removed: 1 }, { repository: "sample", path: "src/orders/export.ts", added: 15, removed: 0 },
    { repository: "sample", path: "src/orders/OrdersPage.test.tsx", added: 12, removed: 0 }, { repository: "sample", path: "src/orders/export.test.ts", added: 9, removed: 0 },
  ],
  complete: true,
};
const SCREEN_PATCH = ['@@ -0,0 +1,5 @@', '+import { OrdersPage } from "./OrdersPage";', '+it("admin sees it", () => {', '+  expect(screen.getByRole("button", { name: /export csv/i })).toBeInTheDocument();', "+});"].join("\n");
const REFUSAL_PATCH = ['@@ -0,0 +1,5 @@', '+import { exportOrders } from "./export";', '+it("a member is refused", async () => {', '+  const response = await exportOrders({ role: "member" });', "+  expect(response.status).toBe(403);", "+});"].join("\n");
const patched = [
  { path: "src/orders/OrdersPage.test.tsx", status: "added", patch: SCREEN_PATCH }, { path: "src/orders/export.test.ts", status: "added", patch: REFUSAL_PATCH },
  { path: "src/orders/OrdersPage.tsx", status: "modified", patch: "@@ -1 +1 @@\n+x" }, { path: "src/orders/export.ts", status: "added", patch: "@@ -0,0 +1 @@\n+y" },
];
const testProof = {
  schemaVersion: 1, candidateDigest: CODE.digest, status: "checked", note: "completed", changedTests: { added: 2, changed: 0, deleted: 0 }, durationMs: 10,
  items: [0, 1].map((index) => ({ checkId: `readiness:${String(index)}`, label: CHECKS[index]!.label, granularity: "check", verdict: "proves_change", reason: "assertion_failed_on_old" })),
} as never;
function workflowOf(): WorkflowSnapshot {
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }),
    stage: "PULL_REQUEST", state: "READY", candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: CHECKS },
    verification: { candidateDigest: CODE.digest, producer: "agentx-broker", environmentId: "ci", recordedAt: now, results: CHECKS.map((check) => ({ checkId: check.id, status: "PASS" })) },
    reviews: [review("CRITIC"), review("SECURITY")], flow: { rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: now } },
  });
}
const stampedProof = { ...(testProof as object), proofRules: PROOF_RULES_VERSION } as never;
const baseProof: ProofContext = { plan: PLAN, planOnly: true, testProof, checkBaseRuns: { ui: "failed", api: "failed" } };
const sources = testSourcesOf(patched);
/** The review's answers by requirement id, kept under each requirement's own key on both test checks (REVIEW PER REQUIREMENT 1214). */
const keyedAnswers = (answers: Record<string, TestReviewOutcome>): Record<string, TestReviewOutcome> => Object.fromEntries(Object.entries(answers).flatMap(([claimId, outcome]) => ["ui", "api"].map((checkId) => [testReviewKeyForRequirement(checkId, claimId), outcome])));
const keptNow = (answers: Record<string, TestReviewOutcome>) => asKeptNow(keyedAnswers(answers));
const live = (reviews: Record<string, TestReviewOutcome>): ProofContext => ({ ...baseProof, testRules: { reviews: keptNow(reviews), testSources: sources } });
const rowOf = (proof: ProofContext, id: string) => proofParts(workflowOf(), proof, files)!.table.rows.find((row) => row.claimId === id)!;
const FAILED_REVIEW: TestReviewOutcome = { ran: true, verdict: { checks: answer(true), failsForRightReason: answer(false, "it fails on a missing import"), real: answer(true) } };

describe("the proof table reads the rules (the wiring is live)", () => {
  // Kills: FAIL OPEN: a stamped proof with no kept review (read before the review ran, or a throw before it was kept) read Proven from the check pass and TESTPROOF alone.
  it("a stamped proof with no rules kept is NOT Proven (review pending); an unstamped legacy proof is unchanged", () => {
    // Legacy: verified before the rules (no stamp), nothing kept: the reading it always had.
    expect(rowOf(baseProof, "1")).toMatchObject({ result: "proven" });
    expect(rowOf(baseProof, "1").ruleVerdict).toBeUndefined();
    // Stamped, nothing kept: every requirement a Rovara-written test carries is "could not check", the screen one (whose test text is not known yet) and the refusal one alike.
    const stamped: ProofContext = { ...baseProof, testProof: stampedProof };
    for (const id of ["1", "2"]) {
      const row = rowOf(stamped, id);
      expect(row.result).toBe("passed");
      expect(row.ruleVerdict).toMatchObject({ result: "could_not_check", reason: "review_not_asked", kind: "test" });
      expect(row.ruleVerdict!.words).toBe("Rovara's test is being reviewed");
    }
    const parts = proofParts(workflowOf(), stamped, files)!;
    expect(proofSummaryOfParts(workflowOf(), parts, stamped, files).requirements.map((entry) => entry.status)).toEqual(["not_proven", "not_proven"]);
    // The merge gate reads the structural flag (the rule's `review_not_asked`), never the displayed words: the record carries it on each pending requirement.
    expect(proofSummaryOfParts(workflowOf(), parts, stamped, files).requirements.map((entry) => entry.reviewPending)).toEqual([true, true]);
    expect(proofSummaryOfParts(workflowOf(), proofParts(workflowOf(), baseProof, files), baseProof, files).requirements.map((entry) => entry.reviewPending)).toEqual([undefined, undefined]);
    expect(proofSection(workflowOf(), stamped, undefined, files)!(0).join("\n")).not.toContain("Proven: test");
    // Batch PS review: a row still being checked carries the same ⚠ mark the verdict's couldn't-check count gives it.
    expect(proofSection(workflowOf(), stamped, undefined, files)!(0).join("\n")).toContain("⚠ Checking");
  });

  // Kills: the rules being live only through a kept row: with rules live and no review for a requirement, it must read pending too.
  it("rules live with no review for a requirement: not Proven, and a review that was asked keeps its own reading", () => {
    const row = rowOf({ ...live({ "2": REVIEWED }), testProof: stampedProof }, "1");
    expect(row.ruleVerdict).toMatchObject({ result: "could_not_check", reason: "review_not_asked" });
    expect(rowOf({ ...live({ "2": REVIEWED }), testProof: stampedProof }, "2").result).toBe("proven");
  });

  // Kills: Proven without the independent review passing; and a Proven that forgets how it was proven.
  it("a requirement is Proven only after the review passed, and a role requirement says the sign-in was simulated", () => {
    const row = rowOf(live({ "1": REVIEWED, "2": REVIEWED }), "1");
    expect(row.result).toBe("proven");
    // "Admins see a button" is no permission split and no refusal: the word alone no longer says the sign-in was simulated (ONE-PLAN 1210 UX item 9); the refusal requirement does.
    expect(row.ruleVerdict).toMatchObject({ result: "proven", provenBy: ["test"], simulatedSignIn: false });
    expect(rowOf(live({ "1": REVIEWED, "2": REVIEWED }), "2").ruleVerdict).toMatchObject({ result: "proven", simulatedSignIn: true });
    const section = proofSection(workflowOf(), live({ "1": REVIEWED, "2": REVIEWED }), undefined, files)!(0).join("\n");
    expect(section).toContain("Proven: test (sign-in simulated)");
  });

  // Kills: the change sentence counting every repository of the project ("1 file changed in 3 repositories" for a one-repository change, beta 12-13).
  it("the change counts only the repositories the task touched", () => {
    const sha = (letter: string): string => letter.repeat(40);
    const manifest = createCandidateManifest([
      { repositoryId: "web", commitSha: sha("1"), treeSha: sha("1"), baseCommitSha: sha("e") },
      { repositoryId: "api", commitSha: sha("2"), treeSha: sha("2"), baseCommitSha: sha("2") },
      { repositoryId: "docs", commitSha: sha("3"), treeSha: sha("3"), baseCommitSha: sha("3") },
    ]);
    const workflow = { ...workflowOf(), candidate: manifest };
    const proof = live({ "1": REVIEWED, "2": REVIEWED });
    const record = proofSummaryOfParts(workflow, proofParts(workflow, proof, files), proof, files);
    expect(record.candidate?.repos).toEqual(["web"]);
  });
  // Kills: a failed review still counting; the reviewer's words not reaching the row; the review not reaching the proof record.
  it("a test that did not pass review reads Not proven with the fixed sentence of the failed question, in the section, the record and the counts", () => {
    const proof = live({ "1": FAILED_REVIEW, "2": REVIEWED });
    const workflow = workflowOf();
    const parts = proofParts(workflow, proof, files)!;
    expect(parts.table.rows.find((row) => row.claimId === "1")!.result).toBe("passed");
    expect(proofSection(workflow, proof, undefined, files)!(0).join("\n")).toContain("Not proven: Rovara's test didn't pass review (it does not fail on the old code for the right reason)");
    expect(proofSection(workflow, proof, undefined, files)!(0).join("\n")).not.toContain("missing import");
    const record = proofSummaryOfParts(workflow, parts, proof, files);
    expect(record.requirements.find((entry) => entry.id === "1")).toMatchObject({ status: "not_proven", testReview: FAILED_REVIEW });
    expect(record.requirements.find((entry) => entry.id === "2")).toMatchObject({ status: "proven", provenBy: "test-simulated-sign-in", testReview: REVIEWED });
    expect(ProofSummarySchema.parse(record).requirements.find((entry) => entry.id === "1")!.testReview).toEqual(FAILED_REVIEW);
    const summary = requirementSummaryOf(parts)!;
    expect(summary.proven).toBe(1);
    expect(summary.results.find((entry) => entry.id === "1")).toMatchObject({ result: "passed", reason: expect.stringContaining("didn't pass review") as string });
  });

  // Kills: a reviewer error counting as a pass; the failure not on the record.
  it("a reviewer that could not run is 'could not check', kept on the record, never proven", () => {
    const unavailable: TestReviewOutcome = { ran: false, failure: "unavailable" };
    const proof = live({ "1": unavailable, "2": unavailable });
    const parts = proofParts(workflowOf(), proof, files)!;
    expect(parts.table.rows.map((row) => row.result)).toEqual(["passed", "passed"]);
    expect(parts.table.rows[0]!.ruleVerdict!.words).toBe("Couldn't check: Rovara's test could not be reviewed");
    expect(proofSummaryOfParts(workflowOf(), parts, proof, files).requirements.map((entry) => [entry.status, entry.testReview])).toEqual([["not_proven", unavailable], ["not_proven", unavailable]]);
  });

  // Kills: TESTPROOF being informational: a test that passed on the original code was still Proven by the suite's pass.
  it("TESTPROOF binds: a test that also passes on the original code is not Proven, however many checks pass", () => {
    const passesOnOld = { ...(testProof as object), items: (testProof as { items: unknown[] }).items.map((entry) => ({ ...(entry as object), verdict: "does_not_prove", reason: "passed_on_old" })) } as never;
    const row = rowOf({ ...live({ "1": REVIEWED, "2": REVIEWED }), testProof: passesOnOld }, "1");
    expect(row.result).toBe("passed");
    expect(row.ruleVerdict).toMatchObject({ reason: "test_passes_without_change" });
  });

  // Kills: beta 1212 (a plain new function and its test were never Proven): the test's failure to find code the change added read as "could not load", so nothing the new test carried could ever be Proven.
  it("a new test that failed only because the code it tests is new is Proven after the review; any other load failure still is not", () => {
    const withReason = (reason: string, verdict: string) => ({ ...(testProof as object), items: (testProof as { items: unknown[] }).items.map((entry) => ({ ...(entry as object), verdict, reason })) }) as never;
    const row = rowOf({ ...live({ "1": REVIEWED, "2": REVIEWED }), testProof: withReason("new_code_missing_on_old", "proves_change") }, "1");
    expect(row.result).toBe("proven");
    expect(row.ruleVerdict).toMatchObject({ result: "proven", reason: "test_failed_before_passes_now" });
    const other = rowOf({ ...live({ "1": REVIEWED, "2": REVIEWED }), testProof: withReason("load_failure_on_old", "could_not_run_on_old") }, "1");
    expect(other.result).toBe("passed");
    expect(other.ruleVerdict).toMatchObject({ reason: "test_needed_new_code" });
  });

  // Kills: beta 1212 W5 (a refactor): a characterization test that passes before and after read "the test also passes without the change" on every row. The plan marks a requirement to keep with `expectOnBase: "pass"`.
  describe("a requirement the plan marks to keep (expectOnBase pass)", () => {
    const passesOnOld = { ...(testProof as object), items: (testProof as { items: unknown[] }).items.map((entry) => ({ ...(entry as object), verdict: "does_not_prove", reason: "passed_on_old" })) } as never;
    const keepPlan: PlanDocument = { ...PLAN, checks: { ...PLAN.checks!, expectOnBase: { ui: "pass", api: "fail" } } };
    const kept = (reviews: Record<string, TestReviewOutcome>): ProofContext => ({ ...live(reviews), plan: keepPlan, testProof: passesOnOld });

    it("is Proven by a reviewed test that passes before and after, and the row says behaviour unchanged", () => {
      const proof = kept({ "1": REVIEWED, "2": REVIEWED });
      const row = rowOf(proof, "1");
      expect(row.result).toBe("proven");
      expect(row.ruleVerdict).toMatchObject({ result: "proven", reason: "test_unchanged_passes_both", provenBy: ["test"] });
      expect(proofSection(workflowOf(), proof, undefined, files)!(0).join("\n")).toContain("Proven: test (behaviour unchanged, passes before and after)");
      const record = proofSummaryOfParts(workflowOf(), proofParts(workflowOf(), proof, files), proof, files);
      expect(record.requirements.find((entry) => entry.id === "1")).toMatchObject({ status: "proven", provenBy: "test" });
    });

    it("still needs the review of the test, and a requirement the plan expects to FAIL today is not helped by passing there", () => {
      expect(rowOf(kept({ "2": REVIEWED }), "1").ruleVerdict).toMatchObject({ result: "could_not_check", reason: "review_not_asked" });
      expect(rowOf(kept({ "1": REVIEWED, "2": REVIEWED }), "2")).toMatchObject({ result: "passed", ruleVerdict: { reason: "test_passes_without_change" } });
    });

    // Kills (review 2087): the older table taking "passed before and after" as proof for a requirement to keep with NO reviewed test behind it (a proof verified before the rules, or a suite run with no Rovara test):
    // any check that passed both times, whatever it exercised, read Proven with nobody having looked at it.
    it("is never Proven by a pass before and after without the rule's reviewed test", () => {
      const legacy: ProofContext = { ...baseProof, plan: keepPlan, testProof: passesOnOld };
      expect(rowOf(legacy, "1").ruleVerdict).toBeUndefined();
      expect(rowOf(legacy, "1").result).toBe("passed");
      expect(rowOf(legacy, "1").evidence.every((entry) => entry.state !== "proven")).toBe(true);
      const failedReview: TestReviewOutcome = { ran: true, verdict: { checks: answer(false, "does not exercise it"), failsForRightReason: answer(true), real: answer(true) } };
      expect(rowOf(kept({ "1": failedReview, "2": REVIEWED }), "1")).toMatchObject({ result: "passed", ruleVerdict: { reason: "review_failed" } });
    });
  });

  // Kills: beta 1212 trial 3 (W5): the approved plan predicted "fail" for a refactor's characterization test, which was measured passing before and after; nothing proved. A requirement that says behaviour stays the same is read as the
  // keep case when the measurement contradicts the prediction (still behind the review, and said); an ordinary "fail" prediction that passed on the old code never is.
  describe("a requirement that says behaviour stays the same, whose test the plan predicted to fail", () => {
    const keepText = 'The "Export CSV" button on the orders page is unchanged';
    const wrongPlan: PlanDocument = { ...PLAN, claims: [{ id: "1", text: keepText }, PLAN.claims[1]!], checks: { ...PLAN.checks!, expectOnBase: { ui: "fail", api: "fail" } } };
    const passesOnOld = { ...(testProof as object), items: (testProof as { items: unknown[] }).items.map((entry) => ({ ...(entry as object), verdict: "does_not_prove", reason: "passed_on_old" })) } as never;
    const proofWith = (reviews: Record<string, TestReviewOutcome>, plan: PlanDocument, measured: never): ProofContext => ({ ...live(reviews), plan, testProof: measured });

    it("is Proven after the review, and the row says the plan expected it to fail", () => {
      const proof = proofWith({ "1": REVIEWED, "2": REVIEWED }, wrongPlan, passesOnOld);
      expect(rowOf(proof, "1")).toMatchObject({ result: "proven", ruleVerdict: { result: "proven", reason: "test_unchanged_prediction_wrong", provenBy: ["test"] } });
      expect(proofSection(workflowOf(), proof, undefined, files)!(0).join("\n")).toContain("the plan expected it to fail before");
    });

    it("still needs the review of the test", () => {
      expect(rowOf(proofWith({ "2": REVIEWED }, wrongPlan, passesOnOld), "1").ruleVerdict).toMatchObject({ result: "could_not_check", reason: "review_not_asked" });
      expect(rowOf(proofWith({ "1": FAILED_REVIEW, "2": REVIEWED }, wrongPlan, passesOnOld), "1").result).not.toBe("proven");
    });

    // Kills: the override leaking to a requirement that asks for something new, or reading a test that FAILED on the old code differently.
    it("never helps a requirement that does not say behaviour stays, nor a test that failed on the unchanged code", () => {
      const asksForNew: PlanDocument = { ...wrongPlan, claims: [{ id: "1", text: 'Admins see an "Export CSV" button on the orders page' }, PLAN.claims[1]!] };
      expect(rowOf(proofWith({ "1": REVIEWED, "2": REVIEWED }, asksForNew, passesOnOld), "1")).toMatchObject({ result: "passed", ruleVerdict: { reason: "test_passes_without_change" } });
      expect(rowOf(proofWith({ "1": REVIEWED, "2": REVIEWED }, wrongPlan, testProof), "1").ruleVerdict).toMatchObject({ result: "proven", reason: "test_failed_before_passes_now" });
    });
  });

  // Kills: (b) proven by the screen's test in the table, and (a)/(b) merged.
  it("(b) is proven only by the refusal test, (a) by the screen's: each is read on its own", () => {
    const proof = live({ "1": REVIEWED, "2": REVIEWED });
    expect(rowOf(proof, "2")).toMatchObject({ result: "proven" });
    // The refusal check linked to (b) is a screen test: not a refusal.
    const wrong = { ...proof, testRules: { reviews: keptNow({ "1": REVIEWED, "2": REVIEWED }), testSources: sources.map((source) => (source.path.endsWith("export.test.ts") ? { ...source, source: SCREEN_PATCH.replaceAll("+", "") } : source)) } };
    expect(rowOf(wrong, "2").ruleVerdict).toMatchObject({ result: "checked_not_proven", reason: "test_not_a_refusal" });
    expect(rowOf(wrong, "1").result).toBe("proven");
  });

  // Kills: a parent requirement staying Proven beside a criterion the rule kept from Proven.
  it("a requirement is no better than its weakest criterion under the rules", () => {
    const plan: PlanDocument = { ...PLAN, claims: [{ id: "1", text: "Orders can be exported", children: [PLAN.claims[0]!, { ...PLAN.claims[1]!, id: "1.2" }] }], proofInWords: undefined, checks: { proposed: CHECKS, proves: { ui: ["1.1"], api: ["1.2"] } } };
    const nested = { ...PLAN, ...plan, claims: [{ id: "1", text: "Orders can be exported", children: [{ ...PLAN.claims[0]!, id: "1.1" }, { ...PLAN.claims[1]!, id: "1.2" }] }] };
    const parts = proofParts(workflowOf(), { ...live({ "1.1": REVIEWED, "1.2": FAILED_REVIEW }), plan: nested }, files)!;
    expect(parts.table.rows.map((row) => [row.claimId, row.result])).toEqual([["1", "passed"], ["1.1", "proven"], ["1.2", "passed"]]);
  });

  // Kills: a parent held back by a part saying the generic "it passed, but nothing shows it would fail without the change" (beta 1212 trial 2, W1 1.1, W2 1, W10 1) instead of the part's own reason.
  it("a requirement held back by a part says the part's reason, in the part's words, on the table and on the record", () => {
    const nested: PlanDocument = { ...PLAN, claims: [{ id: "1", text: "Orders can be exported", children: [{ ...PLAN.claims[0]!, id: "1.1" }, { ...PLAN.claims[1]!, id: "1.2" }] }], checks: { proposed: CHECKS, proves: { ui: ["1.1"], api: ["1.2"] } } };
    const context = { ...live({ "1.1": REVIEWED, "1.2": FAILED_REVIEW }), plan: nested };
    const parts = proofParts(workflowOf(), context, files)!;
    const part = parts.table.rows.find((row) => row.claimId === "1.2")!;
    expect(part.ruleVerdict).toMatchObject({ result: "checked_not_proven", reason: "review_failed" });
    // Issue 8c (12-14): the part's reading, in the part's words with the part named.
    expect(parts.table.rows.find((row) => row.claimId === "1")!.ruleVerdict).toEqual({ ...part.ruleVerdict, words: heldByPartWords("1.2", part.ruleVerdict!.words) });
    const reasons = new Map(proofSummaryOfParts(workflowOf(), parts, context, files).requirements.map((entry) => [entry.id, entry.reason]));
    expect(reasons.get("1")).toBeDefined();
    expect(reasons.get("1")).toBe(`in part 1.2, ${reasons.get("1.2")!}`);
    expect(reasons.get("1")).not.toContain("nothing shows it would fail");
    // A proven part keeps its own reading, and a parent whose parts are all proven stays Proven.
    expect(parts.table.rows.find((row) => row.claimId === "1.1")!.ruleVerdict).toMatchObject({ result: "proven" });
    const allProven = proofParts(workflowOf(), { ...live({ "1.1": REVIEWED, "1.2": REVIEWED }), plan: nested }, files)!;
    expect(allProven.table.rows.find((row) => row.claimId === "1")).toMatchObject({ result: "proven" });
  });

  // Kills: the part's weaker reading hidden by a stronger sibling: a failure outranks "could not check", which outranks nothing.
  it("with several parts held back, the parent shows the weakest part's reason", () => {
    const three: PlanDocument = { ...PLAN, claims: [{ id: "1", text: "Orders can be exported", children: [{ ...PLAN.claims[0]!, id: "1.1" }, { ...PLAN.claims[1]!, id: "1.2" }] }], checks: { proposed: CHECKS, proves: { ui: ["1.1"], api: ["1.2"] } } };
    const notAsked: Record<string, TestReviewOutcome> = { "1.1": { ran: false, failure: "no_reviewer" }, "1.2": FAILED_REVIEW };
    const parts = proofParts(workflowOf(), { ...live(notAsked), plan: three }, files)!;
    expect(parts.table.rows.find((row) => row.claimId === "1")!.ruleVerdict).toMatchObject({ result: "checked_not_proven", reason: "review_failed" });
  });
});

// ---- the review is asked, metered and kept, once

function world(over: { call?: (prompt: string) => Promise<string>; meter?: () => Promise<boolean | "no_room"> } = {}) {
  const store = new MemoryDocumentStore();
  const prompts: string[] = [];
  const metered: string[] = [];
  const reply = replyForEach({ checks: { pass: true, reason: "asserts the button" }, failsForRightReason: { pass: true, reason: "assertion failed on the old page" }, real: { pass: true, reason: "renders the real page" }, members: [], conditions: [] });
  const deps = {
    store, companyId: ORG, now: () => new Date(now), log: () => undefined,
    installModel: async () => ({ provider: "test", modelId: "reviewer" }),
    tierReviewCall: async ({ prompt }: { prompt: string }) => { prompts.push(prompt); return over.call === undefined ? reply(prompt) : over.call(prompt); },
    tierReviewMeter: async (request: { purpose: string }) => { metered.push(request.purpose); return over.meter === undefined ? true : over.meter(); },
  };
  const task = { taskId, workspaceId: "ws-1" };
  return { deps: deps as never, task: task as never, store, prompts, metered };
}

/**
 * OP-HOLD 1225 (review finding 1): the code is published, its files verified and the reviews pass done with it (`testReviewGaveUp`: no further ask is made), as it is when the answers kept are read for good. Before that a review certain to be asked later is owed now (what is known without the list of files is
 * held, `reviewsStillOwed`), so a state with no pull request and no verified row reads "being reviewed"; these cases are about what the rules say of the answers kept, which is read once the code is published and verified.
 */
async function published(deps: { store: MemoryDocumentStore }, workflow: WorkflowSnapshot): Promise<WorkflowSnapshot> {
  const location = await workspaceKeys(deps as never, "ws-1");
  await deps.store.put({ item: { ...verifiedFilesKey(location.workspaceKey, CODE.digest), entityType: "VERIFIED_FILES", candidateDigest: CODE.digest, complete: true, verifiedAt: now, files: files.files, testReviewsByPass: true, testReviewGaveUp: true } });
  return WorkflowSnapshotSchema.parse({ ...workflow, pullRequests: [{ repositoryId: "sample", number: 1, url: "https://github.com/acme/sample/pull/1", headSha: "e".repeat(40), candidateDigest: CODE.digest, required: true, state: "OPEN" }] });
}

describe("runTestReviews asks once, through the install's call and meter, and keeps the answer", () => {
  // Kills: no call made; the review not metered as a code review; one call per requirement; asking again for the same code; the answer not reaching the proof.
  it("one review per owed requirement, metered, kept, never asked again, and the next read of the proof carries it", async () => {
    const { deps, task, prompts, metered, store } = world();
    const workflow = workflowOf();
    expect(await runTestReviews(deps, task, { workflow, proof: baseProof, read: files, files: patched })).toBe("reviewed");
    expect(prompts).toHaveLength(2);
    expect(metered).toEqual(["code_review", "code_review"]);
    expect(prompts[0]).toContain("Export CSV");
    const location = await workspaceKeys(deps, "ws-1");
    expect((await store.get(testReviewsKey(location.workspaceKey, CODE.digest)))?.["candidateDigest"]).toBe(CODE.digest);
    expect(await runTestReviews(deps, task, { workflow, proof: baseProof, read: files, files: patched })).toBe("already");
    expect(prompts).toHaveLength(2);
    const proof = await proofWithKeptTestRules(deps, task, workflow, baseProof);
    expect(proofParts(workflow, proof, files)!.table.rows.map((row) => row.result)).toEqual(["proven", "proven"]);
    expect(proofParts(workflow, proof, files)!.table.rows[0]!.ruleVerdict!.review).toMatchObject({ ran: true });
  });

  // Kills: a refused meter being read as a pass; a call made past the meter; the failure not kept.
  it("a meter that refuses means no call and 'could not be reviewed'", async () => {
    const { deps, task, prompts } = world({ meter: async () => "no_room" });
    const workflow = workflowOf();
    expect(await runTestReviews(deps, task, { workflow, proof: baseProof, read: files, files: patched })).toBe("reviewed");
    expect(prompts).toHaveLength(0);
    const open = await published(deps, workflow);
    const proof = await proofWithKeptTestRules(deps, task, open, baseProof);
    expect(proofParts(open, proof, files)!.table.rows.map((row) => [row.result, row.ruleVerdict!.reason])).toEqual([["passed", "review_not_checked"], ["passed", "review_not_checked"]]);
  });

  // Kills: an install with no reviewer wired blocking, or passing.
  it("an install with no reviewer records 'no reviewer' and the requirement is not Proven", async () => {
    const { deps, task, store } = world();
    delete (deps as { tierReviewCall?: unknown }).tierReviewCall;
    const workflow = workflowOf();
    await runTestReviews(deps, task, { workflow, proof: baseProof, read: files, files: patched });
    const kept = await readKeptTestRules(deps, (await workspaceKeys(deps, "ws-1")).workspaceKey, CODE.digest);
    expect(kept?.reviews["check:ui#claim:1"]).toEqual({ ran: false, failure: "no_reviewer" });
    void store;
  });

  // Kills: a reviewer answer that is not exactly the three answers, or an injected instruction, counting as a pass.
  it("a reply that does not read is kept as not checked", async () => {
    const { deps, task } = world({ call: async () => "I think it is fine" });
    const workflow = workflowOf();
    await runTestReviews(deps, task, { workflow, proof: baseProof, read: files, files: patched });
    const proof = await proofWithKeptTestRules(deps, task, workflow, baseProof);
    expect(proofParts(workflow, proof, files)!.table.rows.map((row) => row.result)).toEqual(["passed", "passed"]);
  });

  // Kills: paying for a review of a test that already failed an earlier rule.
  it("a test that failed an earlier rule is never paid a review", async () => {
    const { deps, task, prompts } = world();
    const passesOnOld = { ...(testProof as object), items: (testProof as { items: unknown[] }).items.map((entry) => ({ ...(entry as object), verdict: "does_not_prove", reason: "passed_on_old" })) } as never;
    await runTestReviews(deps, task, { workflow: workflowOf(), proof: { ...baseProof, testProof: passesOnOld }, read: files, files: patched });
    expect(prompts).toHaveLength(0);
  });

  // Review 2087: a reviewer that answers question 2 by the new readings (a stub of the rules the prompt gives: the measured reason, the keep flag, and an assertion about the result).
  const ruleReviewer = (prompt: string): string => {
    const data = JSON.parse(prompt.split("\n").at(-2)!) as { testDiff: string; results: { original: { reason: string } }; requirements: Array<{ id: string; keepsBehaviour?: boolean }> };
    const asserts = /expect\([^\n]*\)\.(?:toBe|toEqual|toBeInTheDocument)\(/u.test(data.testDiff);
    const reason = data.results.original.reason;
    // Per requirement (1214): the keep flag is each requirement's own.
    return JSON.stringify({ answers: data.requirements.map((requirement) => {
      const right = reason === "assertion_failed_on_old" || (asserts && (reason === "new_code_missing_on_old" || (reason === "passed_on_old" && requirement.keepsBehaviour === true)));
      return { id: requirement.id, checks: { pass: true, reason: "about the requirement" }, failsForRightReason: { pass: right, reason: right ? "right reason" : "would pass with any implementation" }, real: { pass: true, reason: "real" }, members: [], conditions: [] };
    }) });
  };
  const withItems = (verdict: string, reason: string) => ({ ...(testProof as object), items: (testProof as { items: unknown[] }).items.map((entry) => ({ ...(entry as object), verdict, reason })) }) as never;

  // Kills: a W1-shaped test (a new function, its test fails on the old code only because the function is not there) never reaching Proven through the real review path.
  it("a new function's test that asserts its result is Proven through the review; an imports-only test is rejected", async () => {
    const proof: ProofContext = { ...baseProof, testProof: withItems("proves_change", "new_code_missing_on_old") };
    const good = world({ call: async (prompt) => ruleReviewer(prompt) });
    await runTestReviews(good.deps, good.task, { workflow: workflowOf(), proof, read: files, files: patched });
    expect(good.prompts[0]).toContain("new_code_missing_on_old");
    const reviewed = proofParts(workflowOf(), await proofWithKeptTestRules(good.deps, good.task, workflowOf(), proof), files)!.table.rows;
    expect(reviewed.map((row) => row.result)).toEqual(["proven", "proven"]);

    const importsOnly = patched.map((file) => (file.path === "src/orders/OrdersPage.test.tsx" ? { ...file, patch: ['@@ -0,0 +1,4 @@', '+import { OrdersPage } from "./OrdersPage";', '+it("admin sees the Export CSV button", () => {', "+  render(<OrdersPage />);", "+});"].join("\n") } : file.path === "src/orders/export.test.ts" ? { ...file, patch: ['@@ -0,0 +1,4 @@', '+import { exportOrders } from "./export";', '+it("a member is refused", async () => {', '+  await exportOrders({ role: "member" });', "+});"].join("\n") } : file));
    const bad = world({ call: async (prompt) => ruleReviewer(prompt) });
    await runTestReviews(bad.deps, bad.task, { workflow: workflowOf(), proof, read: files, files: importsOnly });
    const rejected = proofParts(workflowOf(), await proofWithKeptTestRules(bad.deps, bad.task, workflowOf(), proof), files)!.table.rows;
    expect(rejected.every((row) => row.result !== "proven")).toBe(true);
    expect(bad.prompts.length).toBeGreaterThan(0);
    expect(rejected.some((row) => row.ruleVerdict?.reason === "review_failed")).toBe(true);
  });

  // Kills: the keep flag never reaching the reviewer (so a keep test is always failed), or reaching it for a requirement that is not to keep.
  it("a requirement to keep: the reviewer is told so, and a test that passes before and after is Proven", async () => {
    const keepPlan: PlanDocument = { ...PLAN, checks: { ...PLAN.checks!, expectOnBase: { ui: "pass", api: "fail" } } };
    const proof: ProofContext = { ...baseProof, plan: keepPlan, testProof: withItems("does_not_prove", "passed_on_old") };
    const { deps, task, prompts } = world({ call: async (prompt) => ruleReviewer(prompt) });
    await runTestReviews(deps, task, { workflow: workflowOf(), proof, read: files, files: patched });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('"keepsBehaviour":true');
    const open = await published(deps, workflowOf());
    const rows = proofParts(open, await proofWithKeptTestRules(deps, task, open, proof), files)!.table.rows;
    expect(rows.map((row) => [row.result, row.ruleVerdict?.reason])).toEqual([["proven", "test_unchanged_passes_both"], ["passed", "test_passes_without_change"]]);
    // Not to keep: no flag, and the same reviewer fails the pass before and after.
    const plain = world({ call: async (prompt) => ruleReviewer(prompt) });
    await runTestReviews(plain.deps, plain.task, { workflow: workflowOf(), proof: { ...baseProof, testProof: withItems("proves_change", "assertion_failed_on_old") }, read: files, files: patched });
    expect(plain.prompts.length).toBeGreaterThan(0);
    expect(plain.prompts.every((prompt) => !prompt.includes('"keepsBehaviour"'))).toBe(true);
  });

  // E2E 1215 (W1, W4): kills the review path keeping its own keep reading after the rule dropped it (`keepReader` without the failed-on-old measurement): the plan predicted "pass" (a name filter that matched no test on the old
  // code), the test proof measured the check failing there, so the reviewer must not be told the requirement is one to keep.
  it("a 'pass' prediction measured failing on the old code: the reviewer is not told keep, and a test that asserts the result is Proven as a change", async () => {
    const passPlan: PlanDocument = { ...PLAN, checks: { ...PLAN.checks!, expectOnBase: { ui: "pass", api: "pass" } } };
    for (const reason of ["new_code_missing_on_old", "assertion_failed_on_old"]) {
      const proof: ProofContext = { ...baseProof, plan: passPlan, testProof: withItems("proves_change", reason) };
      const { deps, task, prompts } = world({ call: async (prompt) => ruleReviewer(prompt) });
      await runTestReviews(deps, task, { workflow: workflowOf(), proof, read: files, files: patched });
      expect(prompts.length, reason).toBeGreaterThan(0);
      expect(prompts.every((prompt) => !prompt.includes('"keepsBehaviour"')), reason).toBe(true);
      const rows = proofParts(workflowOf(), await proofWithKeptTestRules(deps, task, workflowOf(), proof), files)!.table.rows;
      expect(rows.map((row) => [row.result, row.ruleVerdict?.reason]), reason).toEqual([["proven", "test_failed_before_passes_now"], ["proven", "test_failed_before_passes_now"]]);
    }
  });

  // Kills: a requirement read to keep only because the plan's "fail" prediction was measured wrong reaching the reviewer as an ordinary keep (the reviewer is never told the test was planned as a test of something new).
  it("a keep reading from a wrong fail prediction: the reviewer is told the plan expected a failure", async () => {
    const wrongPlan: PlanDocument = { ...PLAN, claims: [{ id: "1", text: 'The "Export CSV" button on the orders page is unchanged' }, PLAN.claims[1]!], checks: { ...PLAN.checks!, expectOnBase: { ui: "fail", api: "fail" } } };
    const proof: ProofContext = { ...baseProof, plan: wrongPlan, testProof: withItems("does_not_prove", "passed_on_old") };
    const { deps, task, prompts } = world({ call: async (prompt) => ruleReviewer(prompt) });
    await runTestReviews(deps, task, { workflow: workflowOf(), proof, read: files, files: patched });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('"keepsBehaviour":true,"plannedToFailOnOld":true');
    // A keep the plan itself marked ("pass") is not flagged.
    const keepPlan: PlanDocument = { ...PLAN, checks: { ...PLAN.checks!, expectOnBase: { ui: "pass", api: "fail" } } };
    const marked = world({ call: async (prompt) => ruleReviewer(prompt) });
    await runTestReviews(marked.deps, marked.task, { workflow: workflowOf(), proof: { ...baseProof, plan: keepPlan, testProof: withItems("does_not_prove", "passed_on_old") }, read: files, files: patched });
    expect(marked.prompts.length).toBeGreaterThan(0);
    expect(marked.prompts.every((prompt) => !prompt.includes('"plannedToFailOnOld":true'))).toBe(true);
  });

  // Kills: a missing meter counting as "room": the review made unmetered (the lighter flow's reviewers do that; a test review never does).
  it("an install with no meter makes no call: 'the review isn't set up', never Proven", async () => {
    const { deps, task, prompts } = world();
    delete (deps as { tierReviewMeter?: unknown }).tierReviewMeter;
    const workflow = workflowOf();
    expect(await runTestReviews(deps, task, { workflow, proof: baseProof, read: files, files: patched })).toBe("reviewed");
    expect(prompts).toHaveLength(0);
    const kept = await readKeptTestRules(deps, (await workspaceKeys(deps, "ws-1")).workspaceKey, CODE.digest);
    expect(kept?.reviews["check:ui#claim:1"]).toMatchObject({ ran: false });
    expect(kept?.reviews["check:api#claim:2"]).toMatchObject({ ran: false });
    const open = await published(deps, workflow);
    const proof = await proofWithKeptTestRules(deps, task, open, { ...baseProof, testProof: stampedProof });
    expect(proofParts(open, proof, files)!.table.rows.map((row) => [row.result, row.ruleVerdict!.reason])).toEqual([["passed", "review_not_set_up"], ["passed", "review_not_set_up"]]);
  });

  // Kills: a throw before the row was kept leaving the old reading (Proven): the stamp makes the read fail closed.
  it("a store that fails before the row is kept leaves a stamped proof 'review pending', and the next run asks again", async () => {
    const { deps, task, store, prompts } = world();
    const workflow = workflowOf();
    const put = store.put.bind(store);
    // Only the row of reviews fails (the claim on each review is a row of its own, 12-12b): the review is asked, and its answer cannot be kept.
    (store as { put: unknown }).put = async (request: Parameters<typeof put>[0]) => { if (String(request.item["sk"]).startsWith("TEST_REVIEWS#")) throw new Error("store down"); return put(request); };
    expect(await runTestReviews(deps, task, { workflow, proof: baseProof, read: files, files: patched })).toBe("unavailable");
    // The owed keys are noted on the row before any review is asked (beta 1214): a row that cannot be written stops the run before it pays for an answer it could not keep.
    expect(prompts).toHaveLength(0);
    (store as { put: unknown }).put = put;
    expect(await readKeptTestRules(deps, (await workspaceKeys(deps, "ws-1")).workspaceKey, CODE.digest)).toBeUndefined();
    const proof = await proofWithKeptTestRules(deps, task, workflow, { ...baseProof, testProof: stampedProof });
    expect(proofParts(workflow, proof, files)!.table.rows.map((row) => [row.result, row.ruleVerdict!.reason])).toEqual([["passed", "review_not_asked"], ["passed", "review_not_asked"]]);
    expect(await runTestReviews(deps, task, { workflow, proof: baseProof, read: files, files: patched })).toBe("reviewed");
    expect(prompts).toHaveLength(2);
  });

  // Kills: a reviewer that throws (not just one that answers badly) leaving no row or a pass.
  it("a reviewer call that throws is kept as 'could not be reviewed'", async () => {
    const { deps, task } = world({ call: async () => { throw new Error("boom"); } });
    const workflow = workflowOf();
    await runTestReviews(deps, task, { workflow, proof: baseProof, read: files, files: patched });
    const kept = await readKeptTestRules(deps, (await workspaceKeys(deps, "ws-1")).workspaceKey, CODE.digest);
    expect(kept?.reviews["check:ui#claim:1"]).toMatchObject({ ran: false });
  });
});

// ---- 3.3 (12-11): a review that was not paid for is asked again, a bounded number of times; a paid answer is kept for good

describe("runTestReviews asks again after a failure that was not paid for, at most three times", () => {
  const outageThenRecovery = () => {
    let up = false;
    return { setUp: () => { up = true; }, call: async (prompt: string): Promise<string> => { if (!up) throw new Error("outage"); return RECOVERED_REPLY(prompt); } };
  };
  const RECOVERED_REPLY = replyForEach({ checks: { pass: true, reason: "a" }, failsForRightReason: { pass: true, reason: "b" }, real: { pass: true, reason: "c" }, members: [], conditions: [] });
  const keptOf = async (deps: never) => readKeptTestRules(deps, (await workspaceKeys(deps, "ws-1")).workspaceKey, CODE.digest);

  // Kills: an outage kept for good ("could not check" until the code changes); the next verification not asking again.
  it("an outage is asked again on the next verification and the requirement can then be Proven", async () => {
    const reviewer = outageThenRecovery();
    const { deps, task } = world({ call: reviewer.call });
    const workflow = workflowOf();
    expect(await runTestReviews(deps, task, { workflow, proof: baseProof, read: files, files: patched })).toBe("reviewed");
    expect((await keptOf(deps))?.reviews["check:ui#claim:1"]).toEqual({ ran: false, failure: "unavailable" });
    reviewer.setUp();
    expect(await runTestReviews(deps, task, { workflow, proof: baseProof, read: files, files: patched })).toBe("reviewed");
    expect((await keptOf(deps))?.reviews["check:ui#claim:1"]).toMatchObject({ ran: true });
    const proof = await proofWithKeptTestRules(deps, task, workflow, baseProof);
    expect(proofParts(workflow, proof, files)!.table.rows.map((row) => row.result)).toEqual(["proven", "proven"]);
    expect(await runTestReviews(deps, task, { workflow, proof: baseProof, read: files, files: patched })).toBe("already");
  });

  // Kills: a missing model or a call limit or a missing reviewer kept for good.
  it("a missing reviewer, a missing model and a call limit are each asked again", async () => {
    for (const failure of ["no_reviewer", "no_model", "call_limit", "task_call_limit", "cap", "refused", "unsupported"]) {
      expect(reviewIsSettled({ ran: false, failure }, 1)).toBe(false);
    }
    const { deps, task, prompts } = world();
    const call = (deps as { tierReviewCall?: unknown }).tierReviewCall;
    delete (deps as { tierReviewCall?: unknown }).tierReviewCall;
    const workflow = workflowOf();
    await runTestReviews(deps, task, { workflow, proof: baseProof, read: files, files: patched });
    expect((await keptOf(deps))?.reviews["check:ui#claim:1"]).toEqual({ ran: false, failure: "no_reviewer" });
    (deps as { tierReviewCall?: unknown }).tierReviewCall = call;
    expect(await runTestReviews(deps, task, { workflow, proof: baseProof, read: files, files: patched })).toBe("reviewed");
    expect(prompts).toHaveLength(2);
    expect((await keptOf(deps))?.reviews["check:ui#claim:1"]).toMatchObject({ ran: true });
  });

  // Kills: a limit that is asked again for ever (each ask costs a meter call); the bound counted per run rather than per requirement.
  it("after three asks the requirement stays 'could not check' and the meter is not asked a fourth time", async () => {
    const { deps, task, metered } = world({ meter: async () => "no_room" });
    const workflow = workflowOf();
    const seen: number[] = [];
    for (let run = 1; run <= 3; run += 1) {
      expect(await runTestReviews(deps, task, { workflow, proof: baseProof, read: files, files: patched })).toBe("reviewed");
      seen.push(metered.length);
    }
    expect(seen[0]).toBeGreaterThan(0);
    expect(seen[1]).toBeGreaterThan(seen[0]!);
    expect(seen[2]).toBeGreaterThan(seen[1]!);
    expect(await runTestReviews(deps, task, { workflow, proof: baseProof, read: files, files: patched })).toBe("already");
    expect(metered).toHaveLength(seen[2]!);
    expect((await keptOf(deps))?.reviews["check:ui#claim:1"]).toEqual({ ran: false, failure: "cap" });
    const proof = await proofWithKeptTestRules(deps, task, workflow, baseProof);
    expect(proofParts(workflow, proof, files)!.table.rows.map((row) => [row.result, row.ruleVerdict!.reason])).toEqual([["passed", "review_not_checked"], ["passed", "review_not_checked"]]);
  });

  // Kills: a paid answer (one that ran, or that did not read) asked again.
  it("an answer that ran, and an answer that did not read, are kept for good", async () => {
    const malformed = world({ call: async () => "I think it is fine" });
    const workflow = workflowOf();
    await runTestReviews(malformed.deps, malformed.task, { workflow, proof: baseProof, read: files, files: patched });
    expect((await keptOf(malformed.deps))?.reviews["check:ui#claim:1"]).toEqual({ ran: false, failure: "answer_cut_again" });
    const before = malformed.prompts.length;
    expect(await runTestReviews(malformed.deps, malformed.task, { workflow, proof: baseProof, read: files, files: patched })).toBe("already");
    expect(malformed.prompts).toHaveLength(before);
    expect(reviewIsSettled({ ran: false, failure: "too_large" }, 1)).toBe(true);
    expect(reviewIsSettled({ ran: false, failure: "empty" }, 1)).toBe(true);
    expect(reviewIsSettled({ ran: false, failure: "sent_unanswered" }, 1)).toBe(true);
    expect(reviewIsSettled({ ran: false, failure: "unavailable" }, 3)).toBe(true);
    expect(reviewIsSettled({ ran: false, failure: "unavailable" }, 2)).toBe(false);
    expect(reviewIsSettled(REVIEWED, 1)).toBe(true);
  });

  // Kills: re-asking the requirement that already ran when its sibling is retried (a second paid call).
  it("only the requirement whose review failed is asked again", async () => {
    let down = true;
    const { deps, task, prompts } = world({ call: async (prompt) => { if (down && prompt.includes('"text":"A member')) throw new Error("outage"); return RECOVERED_REPLY(prompt); } });
    const workflow = workflowOf();
    await runTestReviews(deps, task, { workflow, proof: baseProof, read: files, files: patched });
    const first = await keptOf(deps);
    expect(first?.reviews["check:ui#claim:1"]).toMatchObject({ ran: true });
    expect(first?.reviews["check:api#claim:2"]).toMatchObject({ ran: false });
    down = false;
    const asked = prompts.length;
    await runTestReviews(deps, task, { workflow, proof: baseProof, read: files, files: patched });
    expect(prompts).toHaveLength(asked + 1);
    expect(prompts[asked]).toContain('"text":"A member');
    expect((await keptOf(deps))?.reviews["check:api#claim:2"]).toMatchObject({ ran: true });
  });
});

describe("X11: the proof record carries the test proof's lines, the same words the pull request says", () => {
  const record = (proof: ProofContext) => proofSummaryOfParts(workflowOf(), proofParts(workflowOf(), proof, files), proof, files);

  it("fills `testProof` with the lines of a test proof bound to this candidate, so the task page can say what the pull request says", () => {
    const lines = testProofLinesOf(testProof, CODE.digest);
    expect(lines.length).toBeGreaterThan(0);
    expect(record(baseProof).testProof).toEqual(lines.slice(0, 5).map((line) => line.slice(0, 300)));
  });

  it("leaves it out when there is no test proof, or the proof is for another candidate (never a line about other code)", () => {
    expect(record({ ...baseProof, testProof: undefined }).testProof).toBeUndefined();
    expect(record({ ...baseProof, testProof: { ...(testProof as object), candidateDigest: "f".repeat(64) } as never }).testProof).toBeUndefined();
  });
});

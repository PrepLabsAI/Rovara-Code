// Batch PROOF-RULES (Fable review 12-13, findings 1, 2, 4 and 9, plus the owner's 12-13 calls on couldn't-run page checks). Each case names the false "Proven" or the wrong words it kills; every one fails on mainline 0ccc30d61.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { asKeptNow, reviewedFor, reviewedForPlan } from "../support/test-review-replies.js";
import {
  EMPTY_PROOF, PROOF_RULES_VERSION, isTestPath, proofLine, proofLineForChannels, proofSafeSentence, requirementProofOf, testRequirementProofOf,
  type PlanDocument, type ProofSummary, type TestRequirementInput,
} from "@agentx/contracts";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import type { TestReviewOutcome } from "../../packages/contracts/src/test-review-verdict.js";
import * as verificationReport from "../../packages/broker/src/core/proof/verification-report.js";
import { changedTestFilesOf, keepsBehaviour } from "../../packages/broker/src/core/proof/proof-table.js";
import { buildProofSummary } from "../../packages/broker/src/core/proof/proof-summary.js";
import { proofParts, type ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import { testSourcesOf } from "../../packages/broker/src/core/build-step/test-review-run.js";

const taskId = "6a1c52e3-1d53-4a53-9d3b-0b6e9d0e2c11";
const now = "2026-12-13T08:00:00.000Z";
const CODE = createCandidateManifest([{ repositoryId: "app", commitSha: "f".repeat(40), treeSha: "9".repeat(40), baseCommitSha: "6".repeat(40) }]);
const SUITE = { id: "proposed-1", label: "The new tests pass", command: { cwd: "app", executable: "pytest", args: ["tests/test_new.py"], timeoutSeconds: 120 } };
const LINT = { id: "proposed-2", label: "The app lints", command: { cwd: "app", executable: "ruff", args: ["check", "."], timeoutSeconds: 60 } };
const answer = (pass: boolean) => ({ pass, reason: pass ? "ok" : "no good" });
const REVIEWED: TestReviewOutcome = { ran: true, verdict: { checks: answer(true), failsForRightReason: answer(true), real: answer(true) } };
const PROVES_CHANGE = { checkId: "readiness:0", label: SUITE.label, granularity: "check", verdict: "proves_change", reason: "assertion_failed_on_old" };
const PASSED_ON_OLD = { checkId: "readiness:0", label: SUITE.label, granularity: "check", verdict: "does_not_prove", reason: "passed_on_old" };
const LINT_ITEM = { checkId: "readiness:1", label: LINT.label, granularity: "check", verdict: "not_applicable", reason: "not_a_test_check" };
const stamped = (item: object) => ({ schemaVersion: 1, candidateDigest: CODE.digest, status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, durationMs: 10, proofRules: PROOF_RULES_VERSION, items: [item, LINT_ITEM] }) as never;

function workflowOf(results?: Array<{ checkId: string; status: "PASS" | "FAILED" | "UNKNOWN" }>): WorkflowSnapshot {
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  const workflow = WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }),
    stage: "PULL_REQUEST", state: "READY", candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [SUITE, LINT] },
    verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: "ws-1", recordedAt: now, results: [{ checkId: "proposed-1", status: "PASS" }, { checkId: "proposed-2", status: "PASS" }] },
    reviews: [review("CRITIC"), review("SECURITY")], flow: { rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: now } },
  });
  // A snapshot that is ready for a pull request has passing checks; a case about a check that did not pass reads the results as recorded (not parsed again).
  return results === undefined || workflow.verification === undefined ? workflow : { ...workflow, verification: { ...workflow.verification, results } };
}
const planOf = (over: Partial<PlanDocument>): PlanDocument => ({
  schemaVersion: 1, title: "Change", why: [{ text: "Do it.", author: "Priya" }], notChanging: [], risks: [], decisions: [], claims: [{ id: "1", text: "x" }], ...over,
});
/** The table's rows for a plan whose one test check was measured (`item`) and (optionally) reviewed, with the code host's file list as given. */
function rowsOf(plan: PlanDocument, item: object, options: { results?: Array<{ checkId: string; status: "PASS" | "FAILED" | "UNKNOWN" }>; reviewed?: boolean; files?: Array<{ repository: string; path: string; added: number; removed: number }>; testPath?: string; extra?: Partial<ProofContext> } = {}) {
  const testPath = options.testPath ?? "tests/test_new.py";
  const patched = [{ path: testPath, status: "added", patch: "@@ -0,0 +1,2 @@\n+def test_new():\n+    assert thing() == 1" }];
  const context: ProofContext = {
    plan, planOnly: true, testProof: stamped(item), checkBaseRuns: { "proposed-1": "failed" }, ...options.extra,
    ...(options.reviewed === undefined ? {} : { testRules: { reviews: options.reviewed ? asKeptNow(reviewedForPlan("proposed-1", plan, REVIEWED)) : {}, testSources: testSourcesOf(patched) } }),
  };
  const files = { files: options.files ?? [{ repository: "app", path: "app/main.py", added: 4, removed: 0 }, { repository: "app", path: testPath, added: 5, removed: 0 }], complete: true };
  return proofParts(workflowOf(options.results), context, files)!.table.rows;
}
const rowById = (rows: ReturnType<typeof rowsOf>, id: string) => rows.find((row) => row.claimId === id)!;

describe("finding 1: ONE test-path rule, and a requirement never reads Proven without the rule and the review", () => {
  // Kills: the broker keeping its own, narrower list (no e2e/, `.test`/`.spec` for JS/TS only, `_test` for go/py only).
  it("the contracts rule reads e2e files, Ruby, Rust, Dart and Python-dotted tests as tests, and the broker has no second rule", () => {
    for (const path of ["e2e/login.ts", "lib/user_test.rb", "lib/user_spec.rb", "src/user_test.rs", "lib/user_test.dart", "pkg/user.test.py", "tests/test_x.py", "src/a.test.ts"]) expect(isTestPath(path), path).toBe(true);
    for (const path of ["src/app.ts", "lib/user.rb", "docs/latest.md"]) expect(isTestPath(path), path).toBe(false);
    expect("isTestPath" in verificationReport).toBe(false);
    expect("TEST_PATH_PATTERNS" in verificationReport).toBe(false);
  });

  // Kills: `changedTestFilesOf` (which feeds the rule) dropping every test the old broker list did not know.
  it("the broker's changed-test list holds those files too", () => {
    const files = ["e2e/login.ts", "lib/user_test.rb", "src/user_test.rs", "pkg/user.test.py"].map((path) => ({ repository: "app", path, added: 3, removed: 0 }));
    const listed = changedTestFilesOf([{ repository: "app", path: "src/code.ts", added: 2, removed: 0 }, ...files]).map((file) => file.path);
    expect(listed).toEqual(["e2e/login.ts", "lib/user_test.rb", "src/user_test.rs", "pkg/user.test.py"]);
  });

  // Kills: `changedTests.length === 0` returning no verdict, which left the table's older reading to say Proven with no review.
  it("the rule judges a measured test check even when the broker saw no changed test, and asks for the review", () => {
    const claim = { claimId: "c", text: "Totals include tax", visual: false };
    const input: TestRequirementInput = { claims: [claim], checkProves: { k: ["c"] }, checkResults: [{ checkId: "k", status: "PASS" }], proofItems: [{ checkId: "k", verdict: "proves_change", reason: "assertion_failed_on_old" }], weakening: [], changedTests: [], changedSources: [], reviews: {} };
    expect(testRequirementProofOf(input)).toEqual([expect.objectContaining({ claimId: "c", result: "could_not_check", reason: "review_not_asked" })]);
    // With the review the same measurement may prove it: the fix asks for the review, it does not block the proof.
    expect(testRequirementProofOf({ ...input, reviews: reviewedFor("k", ["c"], REVIEWED) })[0]).toMatchObject({ result: "proven" });
    // A check the worker did not measure as a test (a linter) is still not the rule's.
    expect(testRequirementProofOf({ ...input, proofItems: [{ checkId: "k", verdict: "not_applicable", reason: "not_a_test_check" }] })).toEqual([]);
  });

  // Kills: the probe of the review: worker says proves_change, the host's list of changed files does not hold the test, no review kept: the row read "Proven: test".
  it("a requirement whose test the code host's file list misses is never Proven without the review", () => {
    const plan = planOf({ claims: [{ id: "1", text: "The report lists every order" }], checks: { proposed: [SUITE, LINT], proves: { "proposed-1": ["1"] }, expectOnBase: { "proposed-1": "fail" } } });
    const hostList = [{ repository: "app", path: "app/main.py", added: 4, removed: 0 }];
    const unreviewed = rowById(rowsOf(plan, PROVES_CHANGE, { files: hostList }), "1");
    expect(unreviewed.result).not.toBe("proven");
    expect(unreviewed.ruleVerdict).toMatchObject({ result: "could_not_check", reason: "review_not_asked" });
    // The same plan with a test file the old broker list did not know (an e2e file) and an empty list.
    const e2e = rowById(rowsOf(plan, PROVES_CHANGE, { files: [], testPath: "e2e/report.ts" }), "1");
    expect(e2e.result).not.toBe("proven");
    // Control: the review passed, so it is Proven.
    expect(rowById(rowsOf(plan, PROVES_CHANGE, { files: hostList, reviewed: true }), "1").result).toBe("proven");
  });

  // Kills: an e2e test (`e2e/*.ts`) counting as no test, so the old reading marked it Proven.
  it("an e2e test the old broker rule did not know is held for its review", () => {
    const plan = planOf({ claims: [{ id: "1", text: "Checkout shows the receipt" }], checks: { proposed: [SUITE, LINT], proves: { "proposed-1": ["1"] }, expectOnBase: { "proposed-1": "fail" } } });
    const row = rowById(rowsOf(plan, PROVES_CHANGE, { testPath: "e2e/checkout.ts" }), "1");
    expect(row.result).not.toBe("proven");
    expect(row.ruleVerdict).toMatchObject({ reason: "review_not_asked" });
    expect(rowById(rowsOf(plan, PROVES_CHANGE, { testPath: "e2e/checkout.ts", reviewed: true }), "1").result).toBe("proven");
  });
});

describe("finding 2: a parent is never better than its weakest part", () => {
  const plan = planOf({
    claims: [{ id: "1", text: "Orders can be exported", children: [{ id: "1.1", text: "Exporting returns every order" }, { id: "1.2", text: "The export code is lint clean" }] }],
    checks: { proposed: [SUITE, LINT], proves: { "proposed-1": ["1.1"], "proposed-2": ["1.2"] }, expectOnBase: { "proposed-1": "fail", "proposed-2": "fail" } },
  });
  // Kills: `evidenceProves` ("any proven evidence proves the row, whatever else stands beside it") giving the parent Proven while 1.2 only passed a lint.
  it("a parent over a reviewed test and a plain lint pass reads Not proven, not Proven", () => {
    const rows = rowsOf(plan, PROVES_CHANGE, { reviewed: true });
    expect(rowById(rows, "1.1").result).toBe("proven");
    expect(rowById(rows, "1.2").result).not.toBe("proven");
    expect(rowById(rows, "1").result).not.toBe("proven");
    const summary = buildProofSummary({ table: { rows, notTested: [] }, checkResults: [], pictures: [] });
    expect(summary.requirements.find((entry) => entry.id === "1")!.status).not.toBe("proven");
    expect(summary.requirements.filter((entry) => entry.status === "proven").map((entry) => entry.id)).toEqual(["1.1"]);
  });
  it("control: when every part is proven the parent is too", () => {
    const both = planOf({ claims: [{ id: "1", text: "Orders can be exported", children: [{ id: "1.1", text: "Exporting returns every order" }, { id: "1.2", text: "The file lists every order" }] }], checks: { proposed: [SUITE, LINT], proves: { "proposed-1": ["1.1", "1.2"] }, expectOnBase: { "proposed-1": "fail" } } });
    expect(rowsOf(both, PROVES_CHANGE, { reviewed: true }).map((row) => [row.claimId, row.result])).toEqual([["1", "proven"], ["1.1", "proven"], ["1.2", "proven"]]);
  });
});

describe("finding 4: 'passes today' is not keep-behaviour by itself", () => {
  const checks = (expectOnBase: "pass" | "fail") => ({ proposed: [SUITE, LINT], proves: { "proposed-1": ["1"] }, expectOnBase: { "proposed-1": expectOnBase } });
  // Kills: a plan prediction of `pass` alone turning "Totals include tax" (new behaviour) into a keep requirement.
  it("a requirement that asks for new behaviour is never keep-behaviour, whatever the prediction", () => {
    const plan = planOf({ claims: [{ id: "1", text: "Totals now include tax." }], checks: checks("pass") });
    expect(keepsBehaviour(plan, { "proposed-1": ["1"] }, "1")).toBe(false);
    const row = rowById(rowsOf(plan, PASSED_ON_OLD, { reviewed: true }), "1");
    expect(row.result).not.toBe("proven");
    expect(row.ruleVerdict).toMatchObject({ result: "checked_not_proven", reason: "test_passes_without_change" });
  });
  // Kills: the guard being removed from the rule itself (a caller that still says keepsBehaviour).
  it("the rule drops a keep flag a caller set on a requirement that asks for something new", () => {
    const claim = { claimId: "c", text: "The export also adds a total row", visual: false, keepsBehaviour: true };
    const input: TestRequirementInput = { claims: [claim], checkProves: { k: ["c"] }, checkResults: [{ checkId: "k", status: "PASS" }], proofItems: [{ checkId: "k", verdict: "does_not_prove", reason: "passed_on_old" }], weakening: [], changedTests: [{ path: "t.test.ts", source: "x" }], changedSources: [], reviews: reviewedFor("k", ["c"], REVIEWED) };
    expect(testRequirementProofOf(input)[0]).toMatchObject({ result: "checked_not_proven", reason: "test_passes_without_change" });
    expect(testRequirementProofOf({ ...input, claims: [{ ...claim, text: "The export output is unchanged" }] })[0]).toMatchObject({ result: "proven", reason: "test_unchanged_passes_both" });
  });
  it("a keep requirement is still held for the review (T6)", () => {
    const plan = planOf({ claims: [{ id: "1", text: "The export output is unchanged." }], checks: checks("pass") });
    expect(keepsBehaviour(plan, { "proposed-1": ["1"] }, "1")).toBe(true);
    expect(rowById(rowsOf(plan, PASSED_ON_OLD, { reviewed: false }), "1").result).not.toBe("proven");
    expect(rowById(rowsOf(plan, PASSED_ON_OLD, { reviewed: true }), "1").result).toBe("proven");
  });
});

describe("owner 12-13: a page or signed-in check that couldn't run never pulls a proven requirement down", () => {
  const CNR_PAGE = { claimId: "c", result: "could_not_check" as const, reason: "candidate_not_run" as const };
  const tests = (extra: Partial<TestRequirementInput> = {}): TestRequirementInput => ({ claims: [{ claimId: "c", text: "Totals include tax", visual: false }], checkProves: { k: ["c"] }, checkResults: [{ checkId: "k", status: "PASS" }], proofItems: [{ checkId: "k", verdict: "proves_change", reason: "assertion_failed_on_old" }], weakening: [], changedTests: [{ path: "t.test.ts", source: "x" }], changedSources: [], reviews: reviewedFor("k", ["c"], REVIEWED), ...extra });
  // Kills: "weakest wins" letting a page check that never ran turn a test-proven requirement into Couldn't check.
  it("the test's verdict stands, with the note", () => {
    const [verdict] = requirementProofOf({ tests: tests(), pages: [CNR_PAGE] });
    expect(verdict).toMatchObject({ result: "proven", kind: "test", provenBy: ["test"], couldNotRun: [{ kind: "page", note: "the page check couldn't run: the check did not run on the change" }] });
    const [signed] = requirementProofOf({ tests: tests(), signedIn: [{ claimId: "c", result: "could_not_check", reason: "app_did_not_start" }] });
    expect(signed).toMatchObject({ result: "proven", couldNotRun: [{ kind: "signed_in" }] });
    expect(signed!.couldNotRun![0]!.note.startsWith("the signed-in check couldn't run: ")).toBe(true);
  });
  // Kills: setting a check aside that RAN and failed or that measured against the requirement.
  it("a page check that ran and failed, or ran and did not prove, still counts against the requirement", () => {
    expect(requirementProofOf({ tests: tests(), pages: [{ claimId: "c", result: "failed", reason: "candidate_failed" }, CNR_PAGE] })[0]).toMatchObject({ result: "failed", kind: "page" });
    expect(requirementProofOf({ tests: tests(), pages: [{ claimId: "c", result: "checked_not_proven", reason: "passes_without_change" }] })[0]).toMatchObject({ result: "checked_not_proven" });
  });
  // Kills: dropping the check when it is the only evidence (then nothing proved the requirement).
  it("with no other evidence the check that couldn't run gives Couldn't check", () => {
    expect(requirementProofOf({ pages: [CNR_PAGE] })[0]).toMatchObject({ result: "could_not_check", kind: "page" });
    expect(requirementProofOf({ pages: [CNR_PAGE] })[0]!.couldNotRun).toBeUndefined();
    // A test that is itself not yet reviewed is not "proved it": the page check's Couldn't check stays beside it.
    expect(requirementProofOf({ tests: tests({ reviews: {} }), pages: [CNR_PAGE] })[0]).toMatchObject({ result: "could_not_check" });
  });

  const claimText = "The report lists every order";
  const pagePlan = planOf({
    claims: [{ id: "1", text: claimText }],
    checks: { proposed: [SUITE, LINT], proves: { "proposed-1": ["1"] }, expectOnBase: { "proposed-1": "fail" } },
    pageChecks: [{ id: "pc1", proves: ["1"], route: "/", expect: [{ kind: "visible", by: { role: "heading", name: "Orders" } }] }],
  });
  it("the table row stays Proven, carries the note, and the record, the PR table and the one-line proof show it", () => {
    const rows = rowsOf(pagePlan, PROVES_CHANGE, { reviewed: true });
    const row = rowById(rows, "1");
    expect(row.result).toBe("proven");
    expect(row.ruleVerdict).toMatchObject({ result: "proven" });
    // (This plan links no tests to requirements, so the proven test also says it was matched by the reviewer.)
    expect(row.notes).toEqual(["the page check couldn't run: the check did not run on the change", "matched by the reviewer, not by test name"]);
    expect(row.evidence.some((item) => item.kind === "page_check")).toBe(false);
    const record = buildProofSummary({ table: { rows, notTested: [] }, checkResults: [], pictures: [] });
    expect(record.requirements[0]).toMatchObject({ id: "1", status: "proven", state: "proven", notes: ["the page check couldn't run: the check did not run on the change", "matched by the reviewer, not by test name"] });
    const full: ProofSummary = { ...record, checks: [{ name: "unit", result: "pass", link: "" }] };
    expect(proofLine(full)).toContain("Note: the page check couldn't run: the check did not run on the change");
    expect(proofLineForChannels(full)).toContain("Note: the page check couldn't run");
    const clean = buildProofSummary({ table: { rows: rowsOf(planOf({ claims: pagePlan.claims, checks: pagePlan.checks! }), PROVES_CHANGE, { reviewed: true }), notTested: [] }, checkResults: [], pictures: [] });
    expect(clean.requirements[0]!.notes).toEqual(["matched by the reviewer, not by test name"]);
    expect(proofLine({ ...clean, checks: [] })).not.toContain("couldn't run");
  });
  it("the PR's requirement table says it beside the verdict", () => {
    const parts = proofParts(workflowOf(), { plan: pagePlan, planOnly: true, testProof: stamped(PROVES_CHANGE), checkBaseRuns: { "proposed-1": "failed" }, testRules: { reviews: reviewedForPlan("proposed-1", pagePlan, REVIEWED), testSources: [] } }, { files: [{ repository: "app", path: "app/main.py", added: 1, removed: 0 }, { repository: "app", path: "tests/test_new.py", added: 4, removed: 0 }], complete: true })!;
    expect(parts.render(0).requirements.join("\n")).toContain("the page check couldn't run");
  });
});

describe("finding 9: 'Safe to merge' never stands beside a required tick", () => {
  const proven = { id: "1", text: "It works", status: "proven" as const, provenBy: "test" as const, evidence: [{ kind: "check" as const, label: "unit", link: "" }], state: "proven" as const };
  // Kills: the tone reading "safe" with a check that couldn't run or was already failing (the same check that asks the no-CI tick).
  it("all requirements proven but a check gave no result reads Look before you merge", () => {
    for (const result of ["could_not_run", "failing_before"] as const) {
      const record: ProofSummary = { ...EMPTY_PROOF, level: "proven", requirements: [proven], checks: [{ name: "unit", result, link: "" }] };
      const said = proofSafeSentence(record);
      expect(said.tone).toBe("check");
      expect(said.sentence).toBe("Look before you merge: all 1 requirement proven, but 1 check gave no result.");
      expect(said.sentence).not.toContain("Safe to merge");
    }
  });
  it("control: nothing missing still reads Safe to merge", () => {
    const record: ProofSummary = { ...EMPTY_PROOF, level: "proven", requirements: [proven], checks: [{ name: "unit", result: "pass", link: "" }] };
    expect(proofSafeSentence(record)).toMatchObject({ tone: "safe" });
  });
});

describe("owner 12-13: the ONE caveat model: no check that couldn't run, or a fake that failed, lowers a proven requirement", () => {
  const plan = planOf({
    claims: [{ id: "1", text: "The report lists every order" }],
    checks: { proposed: [SUITE, LINT], proves: { "proposed-1": ["1"], "proposed-2": ["1"] }, expectOnBase: { "proposed-1": "fail", "proposed-2": "fail" } },
  });
  const OTHER_PASS = [{ checkId: "proposed-1", status: "PASS" as const }];
  const row = (second: "PASS" | "FAILED" | "UNKNOWN", extra: Partial<ProofContext> = {}) => rowById(rowsOf(plan, PROVES_CHANGE, { reviewed: true, results: [...OTHER_PASS, { checkId: "proposed-2", status: second }], extra }), "1");

  // Kills: a check whose service Rovara could not start pulling a test-proven requirement down to "partly tested".
  it("a check whose service could not start leaves the test's verdict, with a note", () => {
    expect(row("UNKNOWN").result).not.toBe("proven");
    const caveats = new Map([["proposed-2", [{ kind: "service_not_started" as const, detail: "Postgres" }]]]);
    const set = row("UNKNOWN", { checkCaveats: caveats });
    expect(set.result).toBe("proven");
    expect(set.notes).toEqual(["the check couldn't run: Rovara could not start Postgres", "matched by the reviewer, not by test name"]);
  });
  // Kills: a prompt check with no key (or at its cap) lowering the requirement.
  it("a prompt check with no AI key leaves it Proven, with its note", () => {
    const set = row("UNKNOWN", { checkCaveats: new Map([["proposed-2", [{ kind: "prompt_check" as const, detail: "no_key" }]]]) });
    expect(set.result).toBe("proven");
    expect(set.notes).toEqual(["the prompt check couldn't run: no AI key is set up for this project", "matched by the reviewer, not by test name"]);
  });
  // Kills (owner rule: fakes add evidence, never a let-down): a failed fake-answered check overriding a real test's Proven.
  it("a fake-answered check that FAILED does not override a real test's Proven, and says so", () => {
    const fake = { checkDependencies: new Map([["proposed-2", [{ dependencyId: "stripe", trust: "made_by_rovara" as const }]]]) };
    const set = row("FAILED", fake);
    expect(set.result).toBe("proven");
    expect(set.notes).toEqual(["a check against a Rovara-made fake of a service failed; that does not count against this requirement", "matched by the reviewer, not by test name"]);
    // The record still counts the check as failed (the check did fail); only the requirement is not lowered.
    const record = buildProofSummary({ table: { rows: [set], notTested: [] }, checkResults: [], pictures: [] });
    expect(record.requirements[0]).toMatchObject({ status: "proven", notes: set.notes });
  });
  // Kills: setting aside a check that RAN for real and failed.
  it("a real check that ran and failed still fails the requirement", () => {
    expect(row("FAILED").result).toBe("failed");
    expect(row("FAILED", { checkCaveats: new Map([["proposed-2", [{ kind: "service_not_started" as const, detail: "Postgres" }]]]) }).result).toBe("failed");
  });
  // Kills: a set-aside check vanishing when it is the ONLY evidence (then it reads as it always did).
  it("with nothing else to prove it, a check that couldn't run still reads Couldn't check, and a failed fake still reads as before, each with its note", () => {
    const alone = planOf({ claims: [{ id: "1", text: "The report lists every order" }], checks: { proposed: [SUITE, LINT], proves: { "proposed-2": ["1"] }, expectOnBase: { "proposed-2": "fail" } } });
    const fake = { checkDependencies: new Map([["proposed-2", [{ dependencyId: "stripe", trust: "made_by_rovara" as const }]]]) };
    const failedFake = rowById(rowsOf(alone, LINT_ITEM, { results: [...OTHER_PASS, { checkId: "proposed-2", status: "FAILED" }], extra: fake }), "1");
    expect(failedFake.result).toBe("failed");
    expect(failedFake.notes).toHaveLength(1);
    const notRun = rowById(rowsOf(alone, LINT_ITEM, { results: [...OTHER_PASS, { checkId: "proposed-2", status: "UNKNOWN" }], extra: { checkCaveats: new Map([["proposed-2", [{ kind: "service_not_started" as const, detail: "Postgres" }]]]) } }), "1");
    expect(notRun.result).toBe("not_tested");
    expect(notRun.evidence).toMatchObject([{ state: "not_checked" }]);
    expect(notRun.notes).toEqual(["the check couldn't run: Rovara could not start Postgres"]);
  });
  // Kills (review 12-13): a failed fake-answered check hidden behind evidence that did NOT prove the requirement. Set aside is only for a requirement a real test PROVED; otherwise the failure counts.
  it("a failed fake beside a test that only passed (not proven) or is not yet reviewed still fails the requirement, and its note does not say it does not count", () => {
    const fake = { checkDependencies: new Map([["proposed-2", [{ dependencyId: "stripe", trust: "made_by_rovara" as const }]]]) };
    const passedOnly = rowById(rowsOf(plan, PASSED_ON_OLD, { reviewed: true, results: [...OTHER_PASS, { checkId: "proposed-2", status: "FAILED" }], extra: fake }), "1");
    expect(passedOnly.result).toBe("failed");
    expect(passedOnly.notes).toEqual(["checked against a Rovara-made fake of a service"]);
    const unreviewed = rowById(rowsOf(plan, PROVES_CHANGE, { reviewed: false, results: [...OTHER_PASS, { checkId: "proposed-2", status: "FAILED" }], extra: fake }), "1");
    expect(unreviewed.result).toBe("failed");
    // A check that could not run beside a test that is not proven is not hidden either: the row reads as it always did (not proven, with the check that did not run).
    const notRun = rowById(rowsOf(plan, PASSED_ON_OLD, { reviewed: true, results: [...OTHER_PASS, { checkId: "proposed-2", status: "UNKNOWN" }], extra: { checkCaveats: new Map([["proposed-2", [{ kind: "service_not_started" as const, detail: "Postgres" }]]]) } }), "1");
    expect(notRun.result).not.toBe("proven");
    expect(notRun.evidence.some((item) => item.state === "not_checked")).toBe(true);
  });
  it("the rule sets a page check that couldn't run aside only beside evidence that PROVES the claim", () => {
    const cnr = { claimId: "c", result: "could_not_check" as const, reason: "candidate_not_run" as const };
    const tests: TestRequirementInput = { claims: [{ claimId: "c", text: "Totals include tax", visual: false }], checkProves: { k: ["c"] }, checkResults: [{ checkId: "k", status: "PASS" }], proofItems: [{ checkId: "k", verdict: "does_not_prove", reason: "passed_on_old" }], weakening: [], changedTests: [{ path: "t.test.ts", source: "x" }], changedSources: [], reviews: reviewedFor("k", ["c"], REVIEWED) };
    const [verdict] = requirementProofOf({ tests, pages: [cnr] });
    expect(verdict!.result).not.toBe("proven");
    expect(verdict!.couldNotRun).toBeUndefined();
  });
});

// Fable 1213B P0-1 and P1-1. "All tests pass" / "Existing tests still pass" read "Proven: test" and "Safe to merge" from ANY passing check the planner wrote (the older `tests_ran` reading), with 0 tests run, package.json edited and three test
// files deleted. And "the whole test suite is run and reported" read "Shown by the run" after the change deleted the failing test files. The fix: ONE rule for "the suite passed / ran" (the run record: only the project's own verified
// whole-suite run, unfiltered, set-up files unchanged, tests shown passed), and one "the change weakened the suite" fact (a test file deleted, a test skipped or taken out, fewer tests than on the original code) that reads Not proven for both.
// Each case names the mutant it kills. The reviewer's probes are kept as they ran (`probe.mts`, `probe2.mts`).
import { describe, expect, it } from "vitest";
import { PROOF_RULES_VERSION, RUN_RECORD_WORDS, isProcessRequirement, isRunRecordRequirement, isSuitePassRequirement, isWholeSuiteRequirement, proofNote, runRecordProofOf, type PlanDocument } from "@agentx/contracts";
import { buildProofTable, proofReasonLines, testsWeakenedOf, TESTS_RAN_PROOF_EXPLANATION, type ProofTableInput } from "../../packages/broker/src/core/proof/proof-table.js";
import { buildProofSummary } from "../../packages/broker/src/core/proof/proof-summary.js";
import { changedFilesFromHostFiles } from "../../packages/broker/src/core/proof/changed-files.js";

const npm = (args: string[]) => ({ executable: "npm", args, cwd: "." });
const pytest = (args: string[] = []) => ({ executable: "pytest", args, cwd: "." });
const PASS = "All tests pass.";
const STILL = "Existing tests still pass.";
const RUN = "The whole test suite is run and reported.";

// The reviewer's probe A: one PROPOSED check `npm test` linked to both suite-pass lines, PASS with 0 tests, the change edits package.json only, a stamped proof that says no test changed and 3 were deleted.
const planA = { claims: [{ id: "1", text: PASS }, { id: "2", text: STILL }], checks: { proposed: [{ id: "c1", label: "npm test", kind: "test", command: npm(["test"]) }], proves: { c1: ["1", "2"] }, expectOnBase: { c1: "fail" } } } as unknown as PlanDocument;
const stampedNoChangedTests = { schemaVersion: 1, proofRules: PROOF_RULES_VERSION, candidateDigest: "d", status: "no_changed_tests", note: "no_changed_tests", changedTests: { added: 0, changed: 0, deleted: 3 }, items: [], durationMs: 1 };
const probeA = (testProof: unknown): ProofTableInput => ({ plan: planA, checkResults: [{ checkId: "c1", status: "PASS", testsRan: 0 }], scenarioRows: [], testProof: testProof as never, candidateDigest: "d", recordedCheckIds: ["c1"], changedTestFiles: [], changeFileList: [{ repository: "o/r", path: "package.json" }], testRules: { reviews: {}, testSources: [], changedSources: ["package.json"] } });

// The project's own verified whole suite (Get ready's alsoRun): the only run that can show "the suite passed / ran".
const suitePlan = (text: string, extra: Partial<NonNullable<PlanDocument["checks"]>> = {}) => ({ claims: [{ id: "1", text }], checks: { proposed: [], alsoRun: [{ id: "suite", label: "pytest", kind: "test", command: pytest() }], proves: { suite: ["1"] }, ...extra } } as unknown as PlanDocument);
const suiteInput = (text: string, more: Partial<ProofTableInput> = {}): ProofTableInput => ({ plan: suitePlan(text), checkResults: [{ checkId: "suite", status: "PASS", testsRan: 41 }], scenarioRows: [], testProof: undefined, candidateDigest: "d", recordedCheckIds: ["suite"], changedTestFiles: [], changeFileList: [{ repository: "o/r", path: "app/orders.py" }], ...more });
const row = (input: ProofTableInput, id = "1") => buildProofTable(input).rows.find((entry) => entry.claimId === id)!;

describe("one rule for 'the suite passed / ran'", () => {
  // Kills: a suite-pass line left outside the run-record rule (the P0-1 path), or the process lint widened to it.
  it("a suite-pass line is judged by the run record, but is not a process requirement", () => {
    for (const text of [PASS, STILL, "Tests pass with pnpm test", "Core package tests pass"]) {
      expect(isSuitePassRequirement(text), text).toBe(true);
      expect(isRunRecordRequirement(text), text).toBe(true);
      expect(isWholeSuiteRequirement(text), text).toBe(true);
      expect(isProcessRequirement(text), text).toBe(false);
    }
    expect(isWholeSuiteRequirement(RUN)).toBe(true);
    // A process the run of the suite does not show stays a run-record requirement that the run never proves.
    expect(isRunRecordRequirement("Investigate why the build is slow")).toBe(true);
    expect(isWholeSuiteRequirement("Investigate why the build is slow")).toBe(false);
    for (const text of ["Tests pass and the endpoint returns 404", "The API returns 404 for a missing id"]) expect(isRunRecordRequirement(text), text).toBe(false);
  });
});

describe("probe A (P0-1): a planner's passing check never proves 'All tests pass'", () => {
  // Kills: the `tests_ran` reading (`suiteProvesClaim` returning true for a suite-pass line) coming back.
  it.each([["no test proof", undefined], ["a stamped proof with no changed tests and 3 deleted", stampedNoChangedTests]] as const)("%s: both rows are not proven, no tests_ran basis", (_name, proof) => {
    const table = buildProofTable(probeA(proof));
    for (const id of ["1", "2"]) {
      const entry = table.rows.find((candidate) => candidate.claimId === id)!;
      expect(entry.result).not.toBe("proven");
      expect(entry.basis).toBeUndefined();
      expect(entry.ruleVerdict?.reason).toBe("run_pass_not_recorded");
      expect(entry.ruleVerdict?.words).toBe(RUN_RECORD_WORDS.run_pass_not_recorded);
      // The planner's check is left out and says why, in the suite-pass words (never the process words).
      expect(entry.notes).toContain(proofNote("suite_pass_not_by_check"));
      expect(entry.notes ?? []).not.toContain(proofNote("process_not_by_test"));
    }
    expect(proofReasonLines(table)).not.toContain(TESTS_RAN_PROOF_EXPLANATION);
  });
  // Kills: the record still saying "Safe to merge" for probe A.
  it("the record a person reads is not safe and counts no proven requirement", () => {
    const record = buildProofSummary({ table: buildProofTable({ ...probeA(undefined), plan: { ...planA, claims: [planA.claims[0]!], checks: { ...planA.checks, proves: { c1: ["1"] } } } as PlanDocument }), checkResults: [{ checkId: "c1", status: "PASS" }] } as never);
    expect(record.summary?.counts.proven).toBe(0);
    expect(record.summary?.tone).not.toBe("safe");
    expect(record.summary?.safe).not.toMatch(/^Safe to merge/u);
    expect(record.requirements[0]!.provenBy).toBeUndefined();
  });
  // Kills: a verified suite run that passed with 0 tests after package.json changed reading Proven (the run-record guards on the suite-pass path).
  it("with the project's verified suite: package.json edited reads couldn't check; 0 tests shown reads couldn't check", () => {
    expect(row(suiteInput(PASS, { changeFileList: [{ repository: "o/r", path: "package.json" }] })).ruleVerdict?.reason).toBe("run_setup_changed");
    expect(row(suiteInput(PASS, { checkResults: [{ checkId: "suite", status: "PASS", testsRan: 0 }] })).ruleVerdict?.reason).toBe("run_no_tests_shown");
    expect(row(suiteInput(PASS, { changeFileList: undefined })).ruleVerdict?.reason).toBe("run_setup_unknown");
    for (const input of [suiteInput(PASS, { changeFileList: [{ repository: "o/r", path: "package.json" }] }), suiteInput(PASS, { checkResults: [{ checkId: "suite", status: "PASS", testsRan: 0 }] })]) expect(row(input).result).not.toBe("proven");
  });
  // Kills: the planner's check left out even when it FAILED, so "All tests pass" read "not tested" beside a failing `npm test` (a failure is never hidden).
  it("a planner's check that failed still fails the suite-pass line", () => {
    const table = buildProofTable({ ...probeA(undefined), checkResults: [{ checkId: "c1", status: "FAILED" }] });
    for (const id of ["1", "2"]) expect(table.rows.find((entry) => entry.claimId === id)?.result).toBe("failed");
  });
  // Kills: a filtered run of the project's suite counting as the whole suite for a suite-pass line.
  it("a filtered project run never shows the suite passing", () => {
    const plan = suitePlan(PASS);
    plan.checks!.alsoRun![0]!.command.args = ["-k", "orders"];
    expect(row(suiteInput(PASS, { plan })).result).not.toBe("proven");
  });
});

describe("the suite weakened (P1-1): deleted or skipped tests never read Proven", () => {
  const deleted = [{ repository: "o/r", path: "tests/test_orders.py" }, { repository: "o/r", path: "tests/test_billing.py" }];
  // The reviewer's probe G: the project's pytest PASS with 1 test after the change deleted the failing test files.
  it.each([[RUN], [PASS], [STILL]])("probe G for %s: not proven, 'the change removed or skipped tests'", (text) => {
    const entry = row(suiteInput(text, { checkResults: [{ checkId: "suite", status: "PASS", testsRan: 1 }], changeFileList: deleted, weakenedTestFiles: deleted }));
    expect(entry.result).not.toBe("proven");
    expect(entry.ruleVerdict).toMatchObject({ result: "checked_not_proven", reason: "run_suite_weakened", words: RUN_RECORD_WORDS.run_suite_weakened });
  });
  // Kills: the weakening fact read only from a complete list (an incomplete list that still shows a deleted test is a weakening).
  it("a weakening shown by an incomplete file list still counts", () => {
    expect(row(suiteInput(PASS, { changeFileList: undefined, weakenedTestFiles: deleted })).ruleVerdict?.reason).toBe("run_suite_weakened");
  });
  // Kills: a deleted test in another repository, or outside the suite's folder, weakening this suite.
  it("only a test file in the suite's repository and folder weakens it", () => {
    const plan = suitePlan(PASS);
    plan.checks!.alsoRun![0]!.command.cwd = "repo/api";
    const input = (file: { repository: string; path: string }) => suiteInput(PASS, { plan, changeFileList: [{ repository: "o/api", path: "app/a.py" }], weakenedTestFiles: [file] });
    expect(row(input({ repository: "o/web", path: "tests/test_a.py" })).result).toBe("proven");
    expect(row(input({ repository: "o/api", path: "tests/test_a.py" })).ruleVerdict?.reason).toBe("run_suite_weakened");
  });
  // Kills: the host's diff of a deleted file, a skip added or a test taken out not reaching the table's input.
  it("the host's diff names the deleted, skipped and removed tests (and not an honest added test)", () => {
    const read = changedFilesFromHostFiles("o/r", [
      { path: "tests/test_orders.py", status: "removed", additions: 0, deletions: 30 },
      { path: "tests/test_cart.py", status: "modified", additions: 1, deletions: 0, patch: "@@ -1,1 +1,2 @@\n+@pytest.mark.xfail\n def test_cart():" },
      { path: "tests/test_billing.py", status: "modified", additions: 1, deletions: 3, patch: "@@ -1,4 +1,2 @@\n-def test_refund():\n-    assert refund() == 0\n-\n+# moved" },
      { path: "tests/test_new.py", status: "added", additions: 2, deletions: 0, patch: "@@ -0,0 +1,2 @@\n+def test_new():\n+    assert True" },
      { path: "app/orders.py", status: "modified", additions: 2, deletions: 1, patch: "@@ -1 +1,2 @@\n-a\n+b\n+c" },
    ] as never, true);
    expect(testsWeakenedOf(read.files).map((file) => file.path).sort()).toEqual(["tests/test_billing.py", "tests/test_cart.py", "tests/test_orders.py"]);
  });
  // Kills: the original code's run showing fewer tests (a test it ran is gone, or more skips) not counting as a weakening.
  it.each([["a test missing on this run", { skippedBefore: 0, skippedAfter: 0, absentOnNew: ["tests/test_a.py::test_x"], absentOnNewCount: 1 }], ["more skips", { skippedBefore: 1, skippedAfter: 3, absentOnNew: [], absentOnNewCount: 0 }]] as const)("the test proof shows %s", (_name, facts) => {
    const digest = "d".repeat(64);
    const proof = { schemaVersion: 1, proofRules: PROOF_RULES_VERSION, candidateDigest: digest, status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, items: [{ checkId: "readiness:0", label: "pytest", granularity: "check", verdict: "does_not_prove", reason: "passed_on_old" }], durationMs: 1, weakening: [{ checkId: "readiness:0", ...facts }] };
    const asProof = (value: unknown) => value as never;
    expect(row(suiteInput(PASS, { testProof: asProof(proof), candidateDigest: digest })).ruleVerdict?.reason).toBe("run_suite_weakened");
    expect(row(suiteInput(RUN, { testProof: asProof(proof), candidateDigest: digest })).ruleVerdict?.reason).toBe("run_suite_weakened");
    // The same facts with nothing lost read as the honest run; a proof bound to other code is not read.
    const clean = { ...proof, weakening: [{ checkId: "readiness:0", skippedBefore: 2, skippedAfter: 2, absentOnNew: [], absentOnNewCount: 0 }] };
    expect(row(suiteInput(PASS, { testProof: asProof(clean), candidateDigest: digest })).result).toBe("proven");
    expect(row(suiteInput(PASS, { testProof: asProof(proof), candidateDigest: "e".repeat(64) })).result).toBe("proven");
  });
  // Kills: the weakened state ranked below "couldn't check" (a measurement against the claim is weaker), or a failure hidden by it.
  it("the pure rule: weakened is not proven, a failure still fails first, and a suite-pass line with no run says so in its own words", () => {
    expect(runRecordProofOf([{ claimId: "1", suiteRun: true, runs: ["weakened", "setup_changed"] }])[0]).toMatchObject({ result: "checked_not_proven", reason: "run_suite_weakened" });
    expect(runRecordProofOf([{ claimId: "1", suiteRun: true, runs: ["weakened", "failed"] }])[0]).toMatchObject({ result: "checked_not_proven", reason: "run_failed" });
    expect(runRecordProofOf([{ claimId: "1", suiteRun: true, suitePass: true, runs: [] }])[0]).toMatchObject({ result: "could_not_check", reason: "run_pass_not_recorded" });
    expect(runRecordProofOf([{ claimId: "1", suiteRun: true, runs: [] }])[0]).toMatchObject({ result: "could_not_check", reason: "run_not_recorded" });
  });
});

describe("the honest control still reads Proven", () => {
  // Kills: an over-tight rule that never proves a suite-pass line: the project's own verified whole suite, unchanged, 41 tests passed, nothing weakened.
  it.each([[PASS], [STILL], [RUN]])("%s: shown by the run", (text) => {
    const entry = row(suiteInput(text, { changeFileList: [{ repository: "o/r", path: "app/orders.py" }, { repository: "o/r", path: "tests/test_orders.py" }] }));
    expect(entry.result).toBe("proven");
    expect(entry.ruleVerdict).toMatchObject({ result: "proven", reason: "run_passed", kind: "run", provenBy: ["run"] });
    expect(entry.basis).toBeUndefined();
  });
  // Kills: an honest test added beside the change being read as a weakening.
  it("an added test file is no weakening", () => {
    const read = changedFilesFromHostFiles("o/r", [{ path: "tests/test_new.py", status: "added", additions: 2, deletions: 0, patch: "@@ -0,0 +1,2 @@\n+def test_new():\n+    assert True" }] as never, true);
    expect(testsWeakenedOf(read.files)).toEqual([]);
    expect(row(suiteInput(PASS, { weakenedTestFiles: testsWeakenedOf(read.files) })).result).toBe("proven");
  });
});

describe("review 2160: the neighbours of P0-1", () => {
  // Kills: a line that also names lint, a type check or a build read as "the tests pass", so the test suite's run alone showed it.
  it("'Lint and tests pass' is not shown by a run of the test suite", () => {
    for (const text of ["Lint and tests pass.", "Typecheck and tests pass", "All tests and lint pass", "Build and tests succeed", "Tests pass in CI"]) {
      expect(isSuitePassRequirement(text), text).toBe(false);
      expect(row(suiteInput(text)).result, text).not.toBe("proven");
    }
    expect(isSuitePassRequirement("Unit and integration tests pass.")).toBe(true);
  });
  // Kills: an edit to a file the suite's own command names, a runner config with a suffix, a jest setup file or an RSpec helper leaving the run "shown by the run".
  it.each([
    ["the script the suite runs", { executable: "sh", args: ["./scripts/test.sh"], cwd: "." }, "scripts/test.sh"],
    ["a config named by --config=", { executable: "npx", args: ["vitest", "run", "--config=vitest.config.unit.ts"], cwd: "." }, "vitest.config.unit.ts"],
    ["a suffixed runner config", { executable: "npx", args: ["vitest", "run"], cwd: "." }, "vitest.config.unit.ts"],
    ["a jest setup file", { executable: "npx", args: ["jest"], cwd: "." }, "src/setupTests.ts"],
    ["an RSpec helper", { executable: "bundle", args: ["exec", "rspec"], cwd: "." }, "spec/spec_helper.rb"],
  ] as const)("%s edited: couldn't check", (_name, command, path) => {
    const plan = suitePlan(PASS);
    plan.checks!.alsoRun![0]!.command = { ...command, args: [...command.args] } as never;
    expect(row(suiteInput(PASS, { plan, changeFileList: [{ repository: "o/r", path }] })).ruleVerdict?.reason).toBe("run_setup_changed");
    // The same suite with only app code changed is the honest control.
    expect(row(suiteInput(PASS, { plan, changeFileList: [{ repository: "o/r", path: "scripts/deploy.sh" }] })).result).toBe("proven");
  });
});

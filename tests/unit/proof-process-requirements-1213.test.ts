// FALSE PROVEN 1213 (trial 4, cell W7, fx-needs-secret PR #5). The requirement "the whole test suite is run and reported" read "Proven by test" (a unit test of maskToken) while the suite itself needed a missing
// secret and failed. That requirement describes a PROCESS, not behaviour a test of the code can show. The fix: such a requirement is never proven by a test; it is shown by the run's own record (the whole suite ran and passed),
// or it reads Not proven / Couldn't check with a note. A normal behaviour requirement is unaffected. Each case names the mutant it kills.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { reviewedFor, reviewedForPlan } from "../support/test-review-replies.js";
import { PROOF_RULES_VERSION, PROVEN_BY_WORDS, PLAN_QUALITY_CODES, RUN_RECORD_WORDS, isProcessRequirement, isSuiteRunRequirement, isSuitePassRequirement, proofNote, requirementProofOf, runRecordProofOf, testRequirementProofOf, type PlanDocument } from "@agentx/contracts";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import type { TestReviewOutcome } from "../../packages/contracts/src/test-review-verdict.js";
import { proofParts, type ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import { buildProofSummary } from "../../packages/broker/src/core/proof/proof-summary.js";
import { testSourcesOf } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { PROCESS_REQUIREMENT_GUIDANCE, planChecksInstructions } from "../../packages/broker/src/developer/plan-instructions.js";
import { planQualityFindings } from "../../packages/broker/src/developer/plan-quality.js";

const now = "2026-12-13T16:30:00.000Z";
const CODE = createCandidateManifest([{ repositoryId: "fx-needs-secret", commitSha: "f".repeat(40), treeSha: "9".repeat(40), baseCommitSha: "6".repeat(40) }]);
const UNIT = { id: "unit", label: "maskToken test passes", command: { cwd: "repo/fx-needs-secret", executable: "uv", args: ["run", "pytest", "-q", "tests/test_mask.py"], timeoutSeconds: 600 } };
const SUITE = { id: "suite", label: "The whole test suite", command: { cwd: "repo/fx-needs-secret", executable: "uv", args: ["run", "pytest", "-q"], timeoutSeconds: 900 } };
const BEHAVIOUR = "maskToken shows only the last four characters of a token";
const PROCESS = "The whole test suite is run and reported";

function planOf(texts: readonly string[], proves: Record<string, string[]>, extra: Partial<PlanDocument["checks"] & object> = {}): PlanDocument {
  return {
    schemaVersion: 1, title: "Mask tokens", why: [{ text: "Add maskToken and run the whole suite.", author: "w7" }], notChanging: [], risks: [], decisions: [],
    claims: texts.map((text, index) => ({ id: String(index + 1), text })),
    checks: { proposed: [UNIT], alsoRun: [SUITE], proves, expectOnBase: { unit: "fail" }, ...extra },
  };
}
// The W7 plan: the unit test is linked to BOTH requirements; the suite is the project's own check (alsoRun), linked to none.
const W7 = planOf([BEHAVIOUR, PROCESS], { unit: ["1", "2"] });

const PATCH = ["@@ -0,0 +1,6 @@", "+from app.mask import mask_token", "+", "+", "+def test_mask_token_keeps_last_four():", "+    assert mask_token(\"abcdefgh1234\") == \"********1234\""].join("\n");
const PASSED_REVIEW: TestReviewOutcome = { ran: true, verdict: { checks: { pass: true, reason: "asserts the masked text" }, failsForRightReason: { pass: true, reason: "the old code had no maskToken" }, real: { pass: true, reason: "real function" } } };
const proofOfTests = { schemaVersion: 1, candidateDigest: CODE.digest, status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, durationMs: 900, proofRules: PROOF_RULES_VERSION, items: [{ checkId: "readiness:0", label: UNIT.label, granularity: "check", verdict: "proves_change", reason: "assertion_failed_on_old" }, { checkId: "readiness:1", label: SUITE.label, granularity: "check", verdict: "not_applicable", reason: "not_a_test_check" }] } as never;

type SuiteRun = "PASS" | "FAILED" | "UNKNOWN" | "absent" | "ALREADY_FAILING";
function workflowOf(suite: SuiteRun, suiteCheck: typeof SUITE = SUITE): WorkflowSnapshot {
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  const suiteResult = suite === "ALREADY_FAILING" ? { checkId: suiteCheck.id, status: "FAILED" as const, alreadyFailing: true as const } : { checkId: suiteCheck.id, status: suite };
  const results = [{ checkId: "unit", status: "PASS" as const }, ...(suite === "absent" ? [] : [suiteResult])];
  const blocked = suite === "FAILED" || suite === "UNKNOWN";
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId: "f8f2e898-559a-44d4-9bc1-f803845b8aef", ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }),
    ...(blocked ? { stage: "VERIFY", state: "BLOCKED", blockReason: "candidate checks failed or have unknown results" } : { stage: "PULL_REQUEST", state: "READY" }), candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [UNIT, ...(suite === "absent" ? [] : [suiteCheck])] },
    verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: "ws-1", recordedAt: now, results },
    ...(blocked ? {} : { reviews: [review("CRITIC"), review("SECURITY")] }), flow: { rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: now } },
  });
}
const files = { files: [{ repository: "fx-needs-secret", path: "app/mask.py", added: 5, removed: 0 }, { repository: "fx-needs-secret", path: "tests/test_mask.py", added: 6, removed: 0 }], complete: true };
// The evidence pack for this code, in the hosted shape (FX3 item 1): the worker names each recorded check `readiness:N` (N is its place in the recorded results, here the unit check then the suite), never by plan id. The suite's per-test
// report shows 41 tests passed (what "shown by the run" needs: a run whose report shows tests ran).
const packOf = (passed: number) => ({ pack: { candidateDigest: CODE.digest, checks: [{ checkId: "readiness:0" }, { checkId: "readiness:1", tests: { total: passed, passed, failed: 0, skipped: 0, errored: 0 } }] } as never, mode: "link" as const });
function parts(plan: PlanDocument, suite: SuiteRun, options: { evidence?: ProofContext["evidence"] | null; changed?: typeof files | null; suiteCheck?: typeof SUITE } = {}) {
  const patched = [{ path: "tests/test_mask.py", status: "added", patch: PATCH }];
  const evidence = options.evidence === null ? undefined : options.evidence ?? packOf(41);
  const context: ProofContext = { plan, planOnly: true, testProof: proofOfTests, checkBaseRuns: { unit: "failed" }, testRules: { reviews: reviewedForPlan("unit", plan, PASSED_REVIEW), testSources: testSourcesOf(patched) }, ...(evidence === undefined ? {} : { evidence }) };
  return proofParts(workflowOf(suite, options.suiteCheck), context, options.changed === null ? undefined : options.changed ?? files)!;
}
const rowOf = (built: ReturnType<typeof parts>, id: string) => built.table.rows.find((row) => row.claimId === id)!;
const recordOf = (built: ReturnType<typeof parts>) => buildProofSummary({ table: built.table, claimTexts: built.claimTexts, checkResults: [] });
const requirementOf = (built: ReturnType<typeof parts>, id: string) => recordOf(built).requirements.find((requirement) => requirement.id === id)!;

describe("what reads as a process requirement (conservative)", () => {
  // Kills: the detector missing the W7 sentence, or the other process shapes (an order to run/investigate/tell; a passive run of the suite; a run and its report).
  it("the W7 sentence and the other process shapes are process requirements", () => {
    for (const text of [PROCESS, "Run the full test suite and report what happened", "Investigate why the build fails", "Tell me which tests fail", "Report the results of the suite", "The agent runs the tests and reports the result", "All tests are run and reported", "Let me know if the lint step passes"]) expect(isProcessRequirement(text), text).toBe(true);
  });
  // Kills: over-blocking normal behaviour (an API that reports an error, a page of reports, a UI that tells the user) and the plain "tests pass" requirement.
  it("normal behaviour requirements, and the plain 'tests pass' line, are not", () => {
    for (const text of [BEHAVIOUR, "The API reports an error when the id is missing", "The CLI prints the results of the query", "Users are told their password is too short", "A failed build is reported in the dashboard", "The report page shows the results", "Reports are run nightly", "Run button is disabled while loading", "Error messages tell the user what to do", "Tests pass with pnpm test", "Core package tests pass"]) expect(isProcessRequirement(text), text).toBe(false);
    expect(isSuitePassRequirement("Tests pass with pnpm test")).toBe(true);
  });
});

describe("the W7 case: the unit test no longer proves 'the whole test suite is run and reported'", () => {
  // Kills: the process requirement read Proven by the maskToken test (the W7 false Proven), with the suite failing beside it.
  it("the suite needed a missing secret and failed: the process requirement is not proven, the behaviour requirement still is", () => {
    const built = parts(W7, "FAILED");
    expect(rowOf(built, "2").result).not.toBe("proven");
    const process = requirementOf(built, "2");
    expect(process.status).not.toBe("proven");
    expect(process.provenBy).toBeUndefined();
    expect(rowOf(built, "2").evidence.map((item) => item.label)).toEqual([SUITE.label]);
    expect(rowOf(built, "2").notes).toContain(proofNote("process_not_by_test"));
    // The normal requirement beside it is exactly what it was: Proven by the reviewed test.
    expect(rowOf(built, "1").result).toBe("proven");
    expect(requirementOf(built, "1")).toMatchObject({ status: "proven", provenBy: "test" });
  });

  // Kills: a failing suite read as a clean "shown by the run" (the run happened, but it did not pass).
  it("a suite that ran and failed reads Not proven with the run's own words, never shown by the run", () => {
    const built = parts(W7, "FAILED");
    expect(rowOf(built, "2").result).toBe("failed");
    expect(requirementOf(built, "2").status).not.toBe("proven");
  });

  // Kills: a suite that could not run (unknown) counted as having run.
  it("a suite that could not run reads Couldn't check, not Proven", () => {
    const built = parts(W7, "UNKNOWN");
    expect(rowOf(built, "2").result).not.toBe("proven");
    expect(requirementOf(built, "2")).toMatchObject({ status: expect.not.stringMatching(/^proven$/u) as string });
  });

  // Kills: no run of the suite in the record read as Proven because a linked unit test passed.
  it("no run of the suite in the record: not proven, with the words of the rule", () => {
    const plan = planOf([BEHAVIOUR, PROCESS], { unit: ["1", "2"] }, { alsoRun: [] });
    const built = parts(plan, "absent");
    const row = rowOf(built, "2");
    expect(row.result).not.toBe("proven");
    expect(row.ruleVerdict).toMatchObject({ kind: "run", result: "could_not_check", reason: "run_not_recorded", words: RUN_RECORD_WORDS.run_not_recorded });
    expect(requirementOf(built, "2").status).not.toBe("proven");
  });
});

describe("shown by the run: the record shows the whole suite ran and passed", () => {
  // Kills: a process requirement that can never be proven (the suite ran clean, and nothing says so); and the wrong "how": it is the run, not a test.
  it("the suite passed: the process requirement is Proven, shown by the run", () => {
    const built = parts(W7, "PASS");
    const row = rowOf(built, "2");
    expect(row.result).toBe("proven");
    expect(row.ruleVerdict).toMatchObject({ kind: "run", result: "proven", reason: "run_passed", provenBy: ["run"] });
    expect(requirementOf(built, "2")).toMatchObject({ status: "proven", provenBy: "run-record" });
    expect(PROVEN_BY_WORDS["run-record"]).toBe("Proven: shown by the run");
    // The linked unit test is no evidence of it, and the row says so.
    expect(row.evidence.map((item) => item.label)).toEqual([SUITE.label]);
    expect(row.notes).toContain(proofNote("process_not_by_test"));
    expect(requirementOf(built, "1")).toMatchObject({ status: "proven", provenBy: "test" });
  });

  // Fable 1213B P0-1 and P1-1, through the real wiring (proof-section reads the host's file list): the same clean run after the change DELETED a failing test file, or added a skip, is not proven; "All tests pass" reads the same rule.
  it("the suite passed after the change deleted or skipped tests: not proven, for the process line and for 'All tests pass'", () => {
    const plan = planOf([BEHAVIOUR, PROCESS, "All tests pass."], { unit: ["1", "2"] });
    expect(rowOf(parts(plan, "PASS"), "3").ruleVerdict?.reason).toBe("run_passed");
    const deleted = { files: [...files.files, { repository: "fx-needs-secret", path: "tests/test_orders.py", added: 0, removed: 30, testsRemoved: true as const, testFileDeleted: true as const }], complete: true };
    const skipped = { files: [...files.files, { repository: "fx-needs-secret", path: "tests/test_billing.py", added: 1, removed: 0, testsSkipped: true as const }], complete: true };
    for (const changed of [deleted, skipped]) {
      const built = parts(plan, "PASS", { changed });
      for (const id of ["2", "3"]) {
        expect(rowOf(built, id).result).not.toBe("proven");
        expect(rowOf(built, id).ruleVerdict).toMatchObject({ result: "checked_not_proven", reason: "run_suite_weakened" });
        expect(requirementOf(built, id).status).not.toBe("proven");
      }
    }
  });

  // Kills: a unit test that names a test file counted as "the whole suite".
  it("a run of one test file is not the whole suite: with only the unit test planned, nothing shows the process", () => {
    const plan = planOf([PROCESS], { unit: ["1"] }, { alsoRun: [] });
    const built = parts(plan, "absent");
    expect(rowOf(built, "1").result).not.toBe("proven");
    expect(rowOf(built, "1").ruleVerdict?.reason).toBe("run_not_recorded");
  });
});

describe("the rule, on its own", () => {
  // Kills: the weakest run not winning (a failed run beside a passed one), and an empty record reading as proven.
  it("one verdict per claim: passed is proven, failed is checked-not-proven, did not run and none are couldn't-check", () => {
    expect(runRecordProofOf([{ claimId: "a", suiteRun: true, runs: ["passed"] }, { claimId: "b", suiteRun: true, runs: ["passed", "failed"] }, { claimId: "c", suiteRun: true, runs: ["passed", "not_run"] }, { claimId: "d", suiteRun: true, runs: [] }]).map((verdict) => [verdict.result, verdict.reason])).toEqual([
      ["proven", "run_passed"], ["checked_not_proven", "run_failed"], ["could_not_check", "run_not_run"], ["could_not_check", "run_not_recorded"],
    ]);
  });

  // Kills: the test rule still judging a process requirement (a Proven by test, the W7 verdict), when the claim is marked as a process.
  it("the test rule gives a process requirement no verdict, whatever tests are linked", () => {
    const input = {
      claims: [{ claimId: "2", text: PROCESS, visual: false, process: true }, { claimId: "1", text: BEHAVIOUR, visual: false }], checkProves: { unit: ["1", "2"] }, checkResults: [{ checkId: "unit", status: "PASS" as const }],
      proofItems: [{ checkId: "unit", verdict: "proves_change" as const, reason: "assertion_failed_on_old" as const }], weakening: [], changedTests: [], changedSources: [], reviews: reviewedFor("unit", ["1", "2"], PASSED_REVIEW),
    };
    expect(testRequirementProofOf(input).map((verdict) => verdict.claimId)).toEqual(["1"]);
    expect(requirementProofOf({ tests: input, runs: [{ claimId: "2", suiteRun: true, runs: [] }] }).find((verdict) => verdict.claimId === "2")).toMatchObject({ kind: "run", result: "could_not_check" });
  });
});

describe("the plan check and the planner", () => {
  const findings = (plan: PlanDocument) => planQualityFindings(plan, { kind: "plan", needs: { docsOnly: false } }).filter((finding) => finding.code === "process-claim-test-linked");
  // Kills: the plan linking a unit test to a process requirement going unnoticed (W7's plan).
  it("a process requirement linked to a unit test is sent back; behaviour linked to it is not", () => {
    expect(PLAN_QUALITY_CODES).toContain("process-claim-test-linked");
    const found = findings(W7);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ claimIds: ["2"], revisable: true });
    expect(found[0]!.plannerLine).toContain("process-claim-test-linked: 2 asks for a process");
    expect(findings(planOf([BEHAVIOUR], { unit: ["1"] }))).toEqual([]);
  });
  // Kills: the finding firing for a process requirement that names the run of the whole suite, or none at all.
  it("a process requirement linked to the whole suite, or to nothing, is left alone", () => {
    expect(findings(planOf([BEHAVIOUR, PROCESS], { unit: ["1"], suite: ["2"] }))).toEqual([]);
    expect(findings(planOf([BEHAVIOUR, PROCESS], { unit: ["1"] }))).toEqual([]);
  });
  // Kills: the planner never told (the guidance missing from its prompt).
  it("the planner is told in its checks instructions", () => {
    expect(planChecksInstructions(["repo/x"])).toContain(PROCESS_REQUIREMENT_GUIDANCE);
    expect(PROCESS_REQUIREMENT_GUIDANCE).toMatch(/never name a unit test for it in proves/u);
  });
});

// Review of #2143: the ways a run could read "shown by the run" without being the project's whole suite, or without showing the process at all. Each case names the mutant it kills.
describe("review 2143: shown by the run only for the project's own whole suite, unchanged, with tests in its report", () => {
  const verdictOf = (built: ReturnType<typeof parts>, id = "2") => ({ result: rowOf(built, id).result, reason: rowOf(built, id).ruleVerdict?.reason, status: requirementOf(built, id).status });

  // Kills: an agent-PROPOSED check (kind "test", a command that runs nothing and exits 0) counted as the whole suite.
  it("a check the plan proposed is never the whole suite, whatever its kind or command", () => {
    const fake = { id: "fake-suite", label: "Whole suite", kind: "test", command: { cwd: "repo/fx-needs-secret", executable: "true", args: [], timeoutSeconds: 60 } };
    const plan = planOf([BEHAVIOUR, PROCESS], { unit: ["1"], "fake-suite": ["2"] }, { proposed: [UNIT, fake], alsoRun: [] });
    const built = parts(plan, "PASS", { suiteCheck: fake });
    expect(verdictOf(built)).toMatchObject({ reason: "run_not_recorded", status: expect.not.stringMatching(/^proven$/u) as string });
    expect(rowOf(built, "2").result).not.toBe("proven");
    // Nor is it listed as the run that shows the process.
    expect(rowOf(built, "2").evidence).toEqual([]);
  });

  // Kills: a filtered run of the project's check (-k, -t, --filter, a shell wrapper's -k) counted as the whole suite.
  it("a filtered run is not the whole suite", () => {
    for (const args of [["run", "pytest", "-q", "-k", "mask"], ["run", "pytest", "--deselect", "tests/test_x.py"], ["run", "sh", "-c", "pytest -q -k mask"], ["run", "vitest", "run", "-t", "mask"], ["run", "jest", "--testPathPattern=mask"]]) {
      const filtered = { ...SUITE, command: { ...SUITE.command, args } };
      const built = parts(planOf([BEHAVIOUR, PROCESS], { unit: ["1"] }, { alsoRun: [filtered] }), "PASS");
      expect(verdictOf(built), args.join(" ")).toMatchObject({ reason: "run_not_recorded" });
      expect(rowOf(built, "2").result, args.join(" ")).not.toBe("proven");
    }
  });

  // Kills: `python -m pytest` read as a pytest marker filter (the whole suite then never shows the process).
  it("python -m pytest is still the whole suite", () => {
    const moduleRun = { ...SUITE, command: { ...SUITE.command, executable: "python", args: ["-m", "pytest", "-q"] } };
    const built = parts(planOf([BEHAVIOUR, PROCESS], { unit: ["1"] }, { alsoRun: [moduleRun] }), "PASS");
    expect(verdictOf(built)).toEqual({ result: "proven", reason: "run_passed", status: "proven" });
  });

  // Kills: the change editing how the suite runs (its package.json "test" script, pytest.ini, a conftest.py) and its passing run still read as the project's suite.
  it("a change that edits a file that sets up the suite: couldn't check", () => {
    for (const path of ["pyproject.toml", "pytest.ini", "tests/conftest.py", "package.json"]) {
      const changed = { files: [...files.files, { repository: "fx-needs-secret", path, added: 1, removed: 1 }], complete: true };
      const built = parts(W7, "PASS", { changed });
      expect(verdictOf(built), path).toMatchObject({ reason: "run_setup_changed" });
      expect(rowOf(built, "2").result, path).not.toBe("proven");
      expect(rowOf(built, "2").ruleVerdict?.words).toBe(RUN_RECORD_WORDS.run_setup_changed);
    }
    // A setup file in another repository is not this suite's.
    const elsewhere = { files: [...files.files, { repository: "other-repo", path: "package.json", added: 1, removed: 0 }], complete: true };
    expect(verdictOf(parts(W7, "PASS", { changed: elsewhere }))).toMatchObject({ reason: "run_passed", status: "proven" });
  });

  // Kills: an unknown or incomplete changed-file list read as "nothing edited the suite".
  it("the change's files not known: couldn't check", () => {
    expect(verdictOf(parts(W7, "PASS", { changed: null }))).toMatchObject({ reason: "run_setup_unknown" });
    expect(verdictOf(parts(W7, "PASS", { changed: { ...files, complete: false } }))).toMatchObject({ reason: "run_setup_unknown" });
  });

  // Kills: an exit-0 run with no test in its report (a script that only exits 0, a runner that found no tests) read as shown by the run.
  it("a passing run whose report shows no test ran: couldn't check", () => {
    expect(verdictOf(parts(W7, "PASS", { evidence: null }))).toMatchObject({ reason: "run_no_tests_shown" });
    expect(verdictOf(parts(W7, "PASS", { evidence: packOf(0) }))).toMatchObject({ reason: "run_no_tests_shown" });
    expect(rowOf(parts(W7, "PASS", { evidence: packOf(0) }), "2").result).not.toBe("proven");
  });

  // Kills: a suite that was already failing before the change read as "could not run" (it ran, and failed).
  it("a suite already failing before the change: not proven, said as a failure, never 'could not run'", () => {
    const built = parts(W7, "ALREADY_FAILING");
    expect(rowOf(built, "2").ruleVerdict).toMatchObject({ kind: "run", result: "checked_not_proven", reason: "run_failed_before", words: RUN_RECORD_WORDS.run_failed_before });
    expect(RUN_RECORD_WORDS.run_failed_before).not.toMatch(/could not run/u);
    expect(requirementOf(built, "2").status).not.toBe("proven");
  });

  // Kills: a process the run of the suite does not show ("investigate", "tell me") read as shown by a passing suite.
  it("a process the suite's run does not show is never shown by it", () => {
    for (const text of ["Investigate why the build is slow", "Tell me which tests fail", "Run the linter and report the warnings", "Run the tests and explain why they fail"]) {
      expect(isProcessRequirement(text), text).toBe(true);
      expect(isSuiteRunRequirement(text), text).toBe(false);
      const built = parts(planOf([BEHAVIOUR, text], { unit: ["1"] }), "PASS");
      expect(verdictOf(built), text).toMatchObject({ reason: "run_not_shown" });
      expect(rowOf(built, "2").result, text).not.toBe("proven");
    }
    for (const text of [PROCESS, "Run the full test suite and report what happened", "Report the results of the test suite", "The agent runs the tests and reports the result"]) expect(isSuiteRunRequirement(text), text).toBe(true);
  });

  // Kills: CI-config and product behaviour read as a process (then judged by the run record: Couldn't check, or Proven by an unrelated passing suite).
  it("behaviour about CI, schedulers and reports to a product stays behaviour", () => {
    for (const text of ["Tests are run in parallel", "The build is run on every push", "CI is run for pull requests", "Checks are run before merge", "The linter is run in CI and fails on warnings", "The suite is run with a 10 second timeout in CI", "The scheduler runs the tests and reports the result to the dashboard", "The cron job runs the build and reports status", "Report the error to Sentry when the upload fails", "Report the results to the dashboard", "Explain why the request failed in the error message", "The report command runs the checks and reports failures", "When the job is run, it reports the result to Slack"]) {
      expect(isProcessRequirement(text), text).toBe(false);
    }
  });
});

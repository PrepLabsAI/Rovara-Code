// FALSE PROVEN 1213 (trial 4, cell W7, fx-needs-secret PR #5). The requirement "the whole test suite is run and reported" read "Proven by test" (a unit test of maskToken) while the suite itself needed a missing
// secret and failed. That requirement describes a PROCESS, not behaviour a test of the code can show. The fix: such a requirement is never proven by a test; it is shown by the run's own record (the whole suite ran and passed),
// or it reads Not proven / Couldn't check with a note. A normal behaviour requirement is unaffected. Each case names the mutant it kills.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PROOF_RULES_VERSION, PROVEN_BY_WORDS, PLAN_QUALITY_CODES, RUN_RECORD_WORDS, isProcessRequirement, isSuitePassRequirement, proofNote, requirementProofOf, runRecordProofOf, testRequirementProofOf, type PlanDocument } from "@agentx/contracts";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import type { TestReviewOutcome } from "../../packages/contracts/src/test-review-verdict.js";
import { testReviewKey } from "../../packages/contracts/src/test-requirement-proof.js";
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
  } as PlanDocument;
}
// The W7 plan: the unit test is linked to BOTH requirements; the suite is the project's own check (alsoRun), linked to none.
const W7 = planOf([BEHAVIOUR, PROCESS], { unit: ["1", "2"] });

const PATCH = ["@@ -0,0 +1,6 @@", "+from app.mask import mask_token", "+", "+", "+def test_mask_token_keeps_last_four():", "+    assert mask_token(\"abcdefgh1234\") == \"********1234\""].join("\n");
const PASSED_REVIEW: TestReviewOutcome = { ran: true, verdict: { checks: { pass: true, reason: "asserts the masked text" }, failsForRightReason: { pass: true, reason: "the old code had no maskToken" }, real: { pass: true, reason: "real function" } } } as TestReviewOutcome;
const proofOfTests = { schemaVersion: 1, candidateDigest: CODE.digest, status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, durationMs: 900, proofRules: PROOF_RULES_VERSION, items: [{ checkId: "readiness:0", label: UNIT.label, granularity: "check", verdict: "proves_change", reason: "assertion_failed_on_old" }, { checkId: "readiness:1", label: SUITE.label, granularity: "check", verdict: "not_applicable", reason: "not_a_test_check" }] } as never;

function workflowOf(suite: "PASS" | "FAILED" | "UNKNOWN" | "absent"): WorkflowSnapshot {
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  const results = [{ checkId: "unit", status: "PASS" as const }, ...(suite === "absent" ? [] : [{ checkId: "suite", status: suite }])];
  const blocked = suite === "FAILED" || suite === "UNKNOWN";
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId: "f8f2e898-559a-44d4-9bc1-f803845b8aef", ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }),
    ...(blocked ? { stage: "VERIFY", state: "BLOCKED", blockReason: "candidate checks failed or have unknown results" } : { stage: "PULL_REQUEST", state: "READY" }), candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [UNIT, ...(suite === "absent" ? [] : [SUITE])] },
    verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: "ws-1", recordedAt: now, results },
    ...(blocked ? {} : { reviews: [review("CRITIC"), review("SECURITY")] }), flow: { rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: now } },
  });
}
const files = { files: [{ repository: "fx-needs-secret", path: "app/mask.py", added: 5, removed: 0 }, { repository: "fx-needs-secret", path: "tests/test_mask.py", added: 6, removed: 0 }], complete: true };
function parts(plan: PlanDocument, suite: "PASS" | "FAILED" | "UNKNOWN" | "absent") {
  const patched = [{ path: "tests/test_mask.py", status: "added", patch: PATCH }];
  const context: ProofContext = { plan, planOnly: true, testProof: proofOfTests, checkBaseRuns: { unit: "failed" }, testRules: { reviews: { [testReviewKey("unit")]: PASSED_REVIEW }, testSources: testSourcesOf(patched) } };
  return proofParts(workflowOf(suite), context, files)!;
}
const rowOf = (built: ReturnType<typeof parts>, id: string) => built.table.rows.find((row) => row.claimId === id)!;
const recordOf = (built: ReturnType<typeof parts>) => buildProofSummary({ table: built.table, claimTexts: built.claimTexts, checkResults: [] });
const requirementOf = (built: ReturnType<typeof parts>, id: string) => recordOf(built).requirements.find((requirement) => requirement.id === id)!;

describe("what reads as a process requirement (conservative)", () => {
  // Kills: the detector missing the W7 sentence, or the other process shapes (an order to run/investigate/tell; a passive run of the suite; a run and its report).
  it("the W7 sentence and the other process shapes are process requirements", () => {
    for (const text of [PROCESS, "Run the full test suite and report what happened", "Investigate why the build fails", "Tell me which tests fail", "Report the results of the suite", "The agent runs the tests and reports the result", "All tests are executed before release", "Let me know if the lint step passes"]) expect(isProcessRequirement(text), text).toBe(true);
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
    expect(runRecordProofOf([{ claimId: "a", runs: ["passed"] }, { claimId: "b", runs: ["passed", "failed"] }, { claimId: "c", runs: ["passed", "not_run"] }, { claimId: "d", runs: [] }]).map((verdict) => [verdict.result, verdict.reason])).toEqual([
      ["proven", "run_passed"], ["checked_not_proven", "run_failed"], ["could_not_check", "run_not_run"], ["could_not_check", "run_not_recorded"],
    ]);
  });

  // Kills: the test rule still judging a process requirement (a Proven by test, the W7 verdict), when the claim is marked as a process.
  it("the test rule gives a process requirement no verdict, whatever tests are linked", () => {
    const input = {
      claims: [{ claimId: "2", text: PROCESS, visual: false, process: true }, { claimId: "1", text: BEHAVIOUR, visual: false }], checkProves: { unit: ["1", "2"] }, checkResults: [{ checkId: "unit", status: "PASS" as const }],
      proofItems: [{ checkId: "unit", verdict: "proves_change" as const, reason: "assertion_failed_on_old" as const }], weakening: [], changedTests: [], changedSources: [], reviews: { [testReviewKey("unit")]: PASSED_REVIEW },
    };
    expect(testRequirementProofOf(input).map((verdict) => verdict.claimId)).toEqual(["1"]);
    expect(requirementProofOf({ tests: input, runs: [{ claimId: "2", runs: [] }] }).find((verdict) => verdict.claimId === "2")).toMatchObject({ kind: "run", result: "could_not_check" });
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

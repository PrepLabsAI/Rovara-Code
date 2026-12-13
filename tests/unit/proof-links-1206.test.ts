// Beta 2026-12-06 (a pnpm monorepo, two tasks whose `pnpm test` PASSED after the task changed or added tests): every requirement read "Checked, not proven: this kind of check can't prove it" (A), or "not tested ... its checks only
// read files" (B), and the title and quoted request lost `<name>`. The rule: a passing run of the project's test suite proves the requirements it is planned for when the change brought tests for them (a changed test file in the folder
// the suite ran in, in the package of the code the change touched), the suite passed, AND the test proof MEASURED that those tests did not pass on the original code (could not load or run there). Fable 1213B P0-1: "the tests pass" is no longer proven by the planner's own suite check passing; only the project's own
// verified whole-suite run (the run record) can show it, so here, with no such run, it reads Couldn't check.
// A suite with no test of the change behind it, with no test proof, or with one that shows the tests passing on the original code too (or could not compare), proves nothing new: "checked, not proven".
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { PlanDocument } from "../../packages/contracts/src/index.js";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { requirementSummaryOf } from "../../packages/broker/src/core/build-step/requirement-proof.js";
import { PROOF_LEVEL_LAST, proofParts } from "../../packages/broker/src/core/proof/proof-section.js";
import { TESTS_RAN_PROOF_EXPLANATION, buildProofTable, changedTestFilesOf, isSuitePassRequirement, packageRootOf } from "../../packages/broker/src/core/proof/proof-table.js";
import { inertLine, inertPlanLine } from "../../packages/broker/src/core/proof/inert-text.js";
import { proofWords } from "../../packages/broker/src/core-host/app/proof-report.js";
import { pullRequestTitle, workflowPullRequestBody } from "../../packages/broker/src/core/proof/workflow-pull-request-body.js";
import { planQualityFindings } from "../../packages/broker/src/developer/plan-quality.js";

const taskId = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
const now = "2026-12-06T12:00:00.000Z";
const CODE = createCandidateManifest([{ repositoryId: "mono", commitSha: "1".repeat(40), treeSha: "1".repeat(40), baseCommitSha: "e".repeat(40) }]);
const cwd = "repo/e2e-monorepo/packages/core";
const root = "repo/e2e-monorepo";
const suite = (id = "suite", label = "Core package tests pass", at = cwd) => ({ id, label, command: { cwd: at, executable: "pnpm", args: ["test"], timeoutSeconds: 300 } });
const reads = (id: string, label: string, text: string, path: string) => ({ id, label, command: { cwd: root, executable: "sh", args: ["-c", 'test ! -L "$2" && grep -qF -e "$1" -- "$2"', "sh", text, path], timeoutSeconds: 30 } });
const onlyExpected = { id: "only", label: "Only expected files changed", command: { cwd: root, executable: "git", args: ["diff", "--quiet", "$ROVARA_BASE_SHA", "HEAD", "--", ".", ":(exclude)packages/core/src/index.js"], timeoutSeconds: 30 } };

function planOf(overrides: Partial<PlanDocument>): PlanDocument {
  return { schemaVersion: 1, title: "Core", why: [{ text: "Change core.", author: "Priya" }], claims: [], notChanging: [], risks: [], decisions: [], ...overrides };
}
function workflowWith(proposed: Array<{ id: string; label: string; command: unknown }>, statuses: Record<string, "PASS" | "FAILED"> = {}): WorkflowSnapshot {
  const failing = Object.values(statuses).includes("FAILED");
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }),
    ...(failing ? { stage: "VERIFY", state: "BLOCKED", blockReason: "candidate checks failed or have unknown results" } : { stage: "PULL_REQUEST", state: "READY" }), candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed },
    verification: { candidateDigest: CODE.digest, producer: "agentx-broker", environmentId: "ci", recordedAt: now, results: proposed.map((item) => ({ checkId: item.id, status: statuses[item.id] ?? "PASS" })) },
    ...(failing ? {} : { reviews: [review("CRITIC"), review("SECURITY")] }), flow: { rulesVersion: 1, tier: { level: "small", kinds: ["code_config"], source: "diff", reasons: [], at: now } },
  });
}
const files = (...entries: Array<{ path: string; added?: number; removed?: number }>) => ({ files: entries.map((entry) => ({ repository: "mono", added: 1, removed: 0, ...entry })), complete: true });
const task = { title: "Core" } as never;
const bodyOf = (workflow: WorkflowSnapshot, plan: PlanDocument, changedFiles: unknown, verdict: Verdict | "none" = "could_not_run_on_old") => workflowPullRequestBody(task, workflow, "# Plan\n", undefined, { changedFiles, proof: { plan, planOnly: true, ...(verdict === "none" ? {} : { testProof: proofOf(plan, verdict) }) } } as never);
const proofLine = (body: string) => body.split("\n").find((line) => line.startsWith("**Proven**")) ?? "";

/** A (pull request 4): clampNumber added, with its tests in the existing test file; one suite check proves every requirement; one check that only reads files covers a Not changing item. */
const A_PLAN = planOf({
  claims: [
    { id: "1", text: "clampNumber function limits value to [min, max] range" },
    { id: "2", text: "clampNumber is exported from core/src/index.js" },
    { id: "3", text: "Unit tests cover clampNumber behavior", children: [{ id: "3.1", text: "Test case: value below min returns min" }, { id: "3.2", text: "Test case: value above max returns max" }, { id: "3.3", text: "Test case: value in range returns unchanged" }] },
    { id: "4", text: "Tests pass with pnpm test in core package" },
  ],
  notChanging: ["greet", "Every other file"], filesChanged: ["packages/core/src/index.js", "packages/core/test/core.test.js"],
  checks: { proposed: [suite(), onlyExpected], proves: { suite: ["1", "2", "3", "3.1", "3.2", "3.3", "4"], only: ["nc2"] } },
});
const A_FILES = files({ path: "packages/core/src/index.js", added: 6, removed: 1 }, { path: "packages/core/test/core.test.js", added: 12, removed: 0 });

/** B (pull request 3): greet() changed, its test updated as planned; the suite is linked to each requirement, and a check that only reads a file to each criterion under it. */
const B_PLAN = planOf({
  claims: [
    { id: "1", text: "greet(name) returns 'Hi, {name}!' instead of 'Hello, {name}!'", children: [{ id: "1.1", text: "Function greeting text changed from 'Hello' to 'Hi'" }] },
    { id: "2", text: "Core package tests pass with pnpm", children: [{ id: "2.1", text: "Test expectation updated to 'Hi, {name}!'" }] },
  ],
  notChanging: [], expectedTestChanges: [{ test: "packages/core/test/core.test.js", change: "update", reason: "Test expects 'Hello, Rovara!' but greet() will return 'Hi, Rovara!' after the change" }],
  checks: {
    proposed: [suite(), reads("greet", "greet() returns Hi greeting", "return 'Hi, ${name}!';", "packages/core/src/index.js"), reads("expects", "Test expects Hi greeting", "Hi, Rovara!", "packages/core/test/core.test.js")],
    proves: { suite: ["1", "2"], greet: ["1.1"], expects: ["2.1"] },
  },
});
const B_FILES = files({ path: "packages/core/src/index.js", added: 1, removed: 1 }, { path: "packages/core/test/core.test.js", added: 1, removed: 1 });

type Verdict = "proves_change" | "could_not_run_on_old" | "does_not_prove" | "not_checked" | "not_applicable";
/** The worker's test proof for the plan's checks (`readiness:<index>`): the suite run gets `verdict`, any other check is not a test runner. */
const proofOf = (plan: PlanDocument, verdict: Verdict) => ({
  schemaVersion: 1 as const, candidateDigest: CODE.digest, status: "checked" as const, note: "completed" as const, changedTests: { added: 3, changed: 0, deleted: 0 }, durationMs: 1,
  items: plan.checks!.proposed.map((check, index) => (check.id === "suite"
    ? { checkId: `readiness:${index}`, label: check.label, granularity: "check" as const, verdict, reason: verdict === "does_not_prove" ? "passed_on_old" as const : verdict === "could_not_run_on_old" ? "load_failure_on_old" as const : verdict === "proves_change" ? "assertion_failed_on_old" as const : "infrastructure" as const }
    : { checkId: `readiness:${index}`, label: check.label, granularity: "check" as const, verdict: "not_applicable" as const, reason: "not_a_test_check" as const })),
});
const resultsOf = (plan: PlanDocument, changed: ReturnType<typeof files> | undefined, statuses: Record<string, "PASS" | "FAILED"> = {}, verdict: Verdict | "none" = "could_not_run_on_old") => {
  const workflow = workflowWith(plan.checks!.proposed, statuses);
  const parts = proofParts(workflow, { plan, planOnly: true, ...(verdict === "none" ? {} : { testProof: proofOf(plan, verdict) }) }, changed)!;
  return { workflow, parts, rows: Object.fromEntries(parts.table.rows.map((row) => [row.claimId, row.result])) };
};

describe("A: a passing suite run with tests added to the planned test file proves the requirements it is planned for", () => {
  // Review 2160: the `tests_ran` reading never proves a line about the existing tests, the suite, CI or regressions in other words, nor a line that keeps behaviour: new tests that could not load on the original code say nothing of
  // those, here even with an old test file deleted. Kills: `aboutTheWholeSuite` dropped from `suiteProvesClaim`.
  it("a regression line in other words is not proven by the new tests running", () => {
    const deleted = files({ path: "packages/core/src/index.js", added: 6, removed: 1 }, { path: "packages/core/test/core.test.js", added: 12, removed: 0 }, { path: "packages/core/test/old.test.js", added: 0, removed: 30 });
    for (const text of ["All existing tests continue to pass.", "No regressions.", "All tests are passing.", "No existing tests are broken.", "CI is green.", "Existing behaviour is unchanged.", "All tests pass after the change."]) {
      const { parts } = resultsOf({ ...A_PLAN, claims: [...A_PLAN.claims.slice(0, 3), { id: "4", text }] }, deleted);
      const entry = parts.table.rows.find((candidate) => candidate.claimId === "4")!;
      expect(entry.result, text).not.toBe("proven");
      expect(entry.basis, text).toBeUndefined();
      // The behaviour rows beside it keep their honest reading.
      expect(parts.table.rows.find((candidate) => candidate.claimId === "1")?.result).toBe("proven");
    }
  });
  it("every behaviour requirement is proven, the headline says 6 of 7 ('the tests pass' needs the project's own run), and nothing reads 'can't prove it'", () => {
    const { workflow, parts, rows } = resultsOf(A_PLAN, A_FILES);
    expect(rows).toEqual({ "1": "proven", "2": "proven", "3": "proven", "3.1": "proven", "3.2": "proven", "3.3": "proven", "4": "not_tested" });
    expect(parts.table.rows.filter((row) => row.claimId !== "4").every((row) => row.basis === "tests_ran")).toBe(true);
    expect(parts.table.rows.find((row) => row.claimId === "4")?.ruleVerdict?.reason).toBe("run_pass_not_recorded");
    expect(requirementSummaryOf(parts)).toMatchObject({ total: 7, proven: 6 });
    // The wire shape is unchanged: only a row proven by reading a file carries a basis.
    expect(requirementSummaryOf(parts)?.results.every((entry) => !("basis" in entry))).toBe(true);
    const body = bodyOf(workflow, A_PLAN, A_FILES);
    expect(body).toContain("## Rovara's checks passed · 6 of 7 requirements proven · Low risk");
    expect(body).toContain("<summary>Requirements and proof: 6 of 7 proven, 1 not proven (not tested)</summary>");
    expect(proofLine(body)).toContain("6 of 7 requirements proven.");
    expect(body).not.toContain("can't prove it");
    expect(body).not.toContain("Checked, not proven");
    expect(body).toContain("| 1: clampNumber function limits value to [min, max] range | Core package tests pass (passed) | ✅ Proven: test |");
    expect(body).toContain(TESTS_RAN_PROOF_EXPLANATION);
  });

  it("the folded rows of a short description do not say they also fail on the original code", () => {
    const { workflow } = resultsOf(A_PLAN, A_FILES);
    const lines = proofParts(workflow, { plan: A_PLAN, planOnly: true }, A_FILES)!.render(PROOF_LEVEL_LAST).requirements.join("\n");
    expect(lines).toContain("proven or passed");
    expect(lines).not.toContain("also fail");
  });

  it("the same suite with NO test the change added or updated proves nothing new (already passing, untouched tests)", () => {
    const srcOnly = files({ path: "packages/core/src/index.js", added: 6, removed: 1 });
    const { rows, workflow, parts } = resultsOf(A_PLAN, srcOnly);
    // The behaviour is checked, not proven; "the tests pass" is not proven by the planner's own suite check (Fable 1213B P0-1).
    expect(rows).toEqual({ "1": "passed", "2": "passed", "3": "passed", "3.1": "passed", "3.2": "passed", "3.3": "passed", "4": "not_tested" });
    expect(bodyOf(workflow, A_PLAN, srcOnly)).toContain("Not proven: it passed, but nothing shows it would fail without the change");
    expect(requirementSummaryOf(parts)).toMatchObject({ total: 7, proven: 0 });
  });

  it("a test file in another package, a test file with lines only taken out, a skipped test and an unknown file list prove nothing", () => {
    for (const changed of [files({ path: "packages/other/test/other.test.js" }), files({ path: "packages/core/test/core.test.js", added: 0, removed: 4 }), undefined]) {
      expect(resultsOf(A_PLAN, changed).rows["1"]).toBe("passed");
    }
    expect(changedTestFilesOf([{ repository: "mono", path: "packages/core/test/core.test.js", added: 3, testsSkipped: true }, { repository: "mono", path: "packages/core/test/core.test.js", added: 3, testsRemoved: true }])).toEqual([]);
    expect(changedTestFilesOf([{ repository: "mono", path: "packages/core/test/core.test.js", added: 3 }, { repository: "mono", path: "packages/core/src/index.js", added: 3 }])).toEqual([{ repository: "mono", path: "packages/core/test/core.test.js", sole: true }]);
    // A test in a package whose code the change did not touch, and tests alone with no code change, are no test of this change.
    expect(changedTestFilesOf([{ repository: "mono", path: "packages/other/test/other.test.js", added: 3 }, { repository: "mono", path: "packages/core/src/index.js", added: 3 }])).toEqual([]);
    expect(changedTestFilesOf([{ repository: "mono", path: "packages/core/test/core.test.js", added: 3 }])).toEqual([]);
  });

  it("when the plan lists test files, a changed test file it does not list does not count; when it lists none, any test the change brought does", () => {
    const unplanned = files({ path: "packages/core/src/index.js", added: 5 }, { path: "packages/core/test/extra.test.js", added: 5 });
    expect(resultsOf(A_PLAN, unplanned).rows["1"]).toBe("passed");
    expect(resultsOf({ ...A_PLAN, filesChanged: ["packages/core/src/index.js"] }, unplanned).rows["1"]).toBe("proven");
  });

  it("a failing suite proves nothing and shows failed; the test proof showing the new tests pass on the original code too keeps the behaviour unproven", () => {
    expect(resultsOf(A_PLAN, A_FILES, { suite: "FAILED" }).rows).toMatchObject({ "1": "failed", "4": "failed" });
    const proof = { schemaVersion: 1 as const, candidateDigest: CODE.digest, status: "checked" as const, note: "completed" as const, changedTests: { added: 3, changed: 0, deleted: 0 }, durationMs: 1, items: [{ checkId: "readiness:0", label: "Core package tests pass", granularity: "check" as const, verdict: "does_not_prove" as const, reason: "passed_on_old" as const }, { checkId: "readiness:1", label: "Only expected files changed", granularity: "check" as const, verdict: "not_applicable" as const, reason: "not_a_test_check" as const }] };
    const table = buildProofTable({ plan: A_PLAN, checkResults: [{ checkId: "suite", status: "PASS" }, { checkId: "only", status: "PASS" }], scenarioRows: [], testProof: proof, candidateDigest: CODE.digest, recordedCheckIds: ["suite", "only"], changedTestFiles: [{ repository: "mono", path: "packages/core/test/core.test.js", sole: true }] });
    expect(table.rows.find((row) => row.claimId === "1")?.result).toBe("passed");
    // "The tests pass" is never proven by the planner's own suite check (Fable 1213B P0-1): only the project's own run can show it.
    expect(table.rows.find((row) => row.claimId === "4")?.result).not.toBe("proven");
  });

  it("a check that is not a run of the test suite (a type check) never proves behaviour, whatever test the change added", () => {
    const typecheck = { id: "suite", label: "Types", command: { cwd, executable: "pnpm", args: ["exec", "tsc", "--noEmit"], timeoutSeconds: 300 } };
    const plan = { ...A_PLAN, checks: { proposed: [typecheck], proves: { suite: ["1", "4"] } } };
    expect(resultsOf(plan, A_FILES).rows).toMatchObject({ "1": "passed", "4": "not_tested" });
  });
});

describe("what the test proof must MEASURE before a suite run proves behaviour", () => {
  it("no test proof, a proof that could not compare, or one that shows the tests passing on the original code: checked, not proven (never assumed)", () => {
    for (const verdict of ["none", "does_not_prove", "not_checked", "not_applicable"] as const) {
      const { rows, parts } = resultsOf(A_PLAN, A_FILES, {}, verdict);
      expect(rows).toEqual({ "1": "passed", "2": "passed", "3": "passed", "3.1": "passed", "3.2": "passed", "3.3": "passed", "4": "not_tested" });
      expect(requirementSummaryOf(parts)).toMatchObject({ total: 7, proven: 0 });
    }
  });
  it("a failure on the original code the worker could not tell (a crash, an environment fault) is no measurement: checked, not proven", () => {
    const unrecognized = { ...proofOf(A_PLAN, "could_not_run_on_old"), items: proofOf(A_PLAN, "could_not_run_on_old").items.map((item) => (item.verdict === "could_not_run_on_old" ? { ...item, reason: "unrecognized_failure_on_old" as const } : item)) };
    const workflow = workflowWith(A_PLAN.checks!.proposed);
    const parts = proofParts(workflow, { plan: A_PLAN, planOnly: true, testProof: unrecognized }, A_FILES)!;
    expect(Object.fromEntries(parts.table.rows.map((row) => [row.claimId, row.result]))).toEqual({ "1": "passed", "2": "passed", "3": "passed", "3.1": "passed", "3.2": "passed", "3.3": "passed", "4": "not_tested" });
    expect(requirementSummaryOf(parts)).toMatchObject({ total: 7, proven: 0 });
  });
  it("a new test that did not run at all on the original code (its own report) measured that it needed the new code", () => {
    const missing = { ...proofOf(A_PLAN, "could_not_run_on_old"), items: proofOf(A_PLAN, "could_not_run_on_old").items.map((item) => (item.verdict === "could_not_run_on_old" ? { ...item, granularity: "test" as const, test: "packages/core/test/core.test.js > clampNumber", reason: "test_missing_on_old" as const } : item)) };
    const workflow = workflowWith(A_PLAN.checks!.proposed);
    expect(proofParts(workflow, { plan: A_PLAN, planOnly: true, testProof: missing }, A_FILES)!.table.rows.find((row) => row.claimId === "1")?.result).toBe("proven");
  });
  it("a test that fails with an assertion on the original code is proven by the proof itself, as before", () => {
    const { rows, parts } = resultsOf(A_PLAN, A_FILES, {}, "proves_change");
    expect(rows["1"]).toBe("proven");
    expect(parts.table.rows.find((row) => row.claimId === "1")?.basis).toBeUndefined();
  });
  it("a proof for another candidate, or one that names other checks, is no measurement", () => {
    const workflow = workflowWith(A_PLAN.checks!.proposed);
    const other = { ...proofOf(A_PLAN, "could_not_run_on_old"), candidateDigest: "0".repeat(64) };
    expect(proofParts(workflow, { plan: A_PLAN, planOnly: true, testProof: other }, A_FILES)!.table.rows.find((row) => row.claimId === "1")?.result).toBe("passed");
    const fewer = { ...proofOf(A_PLAN, "could_not_run_on_old"), items: proofOf(A_PLAN, "could_not_run_on_old").items.slice(0, 1) };
    expect(proofParts(workflow, { plan: A_PLAN, planOnly: true, testProof: fewer }, A_FILES)!.table.rows.find((row) => row.claimId === "1")?.result).toBe("passed");
  });
  it("a test in the package of the code that changed counts; a test of another package, or a monorepo test outside the changed package, does not", () => {
    const otherPackage = files({ path: "packages/core/src/index.js", added: 6 }, { path: "packages/other/test/other.test.js", added: 5 });
    expect(resultsOf({ ...A_PLAN, filesChanged: [] }, otherPackage).rows["1"]).toBe("passed");
  });
  it("a requirement about the text of a file is never proven by a suite run planned for its parent; the criteria about behaviour are", () => {
    const plan = planOf({
      claims: [{ id: "1", text: "clampNumber limits a value", children: [{ id: "1.1", text: "value below min returns min" }, { id: "1.2", text: "A comment in packages/core/src/index.js explains the range" }] }],
      checks: { proposed: [suite()], proves: { suite: ["1"] } },
    });
    const { rows } = resultsOf(plan, A_FILES);
    expect(rows["1.1"]).toBe("proven");
    expect(rows["1.2"]).toBe("not_tested");
  });
  it("two repositories changed: only the tests of the repository the suite ran in count", () => {
    const changed = { files: [
      { repository: "acme/e2e-monorepo", path: "packages/core/src/index.js", added: 5, removed: 0 }, { repository: "acme/e2e-monorepo", path: "packages/core/test/core.test.js", added: 5, removed: 0 },
    ], complete: true };
    expect(resultsOf(A_PLAN, changed).rows["1"]).toBe("proven");
    const two = { files: [...changed.files.filter((file) => !file.path.includes("test")), { repository: "acme/elsewhere", path: "packages/core/test/core.test.js", added: 5, removed: 0 }, { repository: "acme/elsewhere", path: "packages/core/src/index.js", added: 1, removed: 0 }], complete: true };
    expect(resultsOf(A_PLAN, two).rows["1"]).toBe("passed");
  });
});

describe("B: the suite linked to a requirement runs the criteria under it, so none reads 'not tested' beside a passing run", () => {
  it("1 and the criteria are proven; 2 (the tests pass) needs the project's own run; the plan self-check does not call the criteria static-only", () => {
    const { workflow, parts, rows } = resultsOf(B_PLAN, B_FILES);
    expect(rows).toEqual({ "1": "proven", "1.1": "proven", "2": "not_tested", "2.1": "proven" });
    expect(parts.table.notTested).toEqual([expect.objectContaining({ id: "2", reason: "only the project's own run of its whole test suite can show it, and none is in the run record" })]);
    expect(requirementSummaryOf(parts)).toMatchObject({ total: 4, proven: 3 });
    const body = bodyOf(workflow, B_PLAN, B_FILES);
    expect(body).toContain("3 of 4 requirements proven");
    expect(body).not.toContain("its checks only read files");
    expect(planQualityFindings(B_PLAN, { kind: "plan" }).filter((finding) => finding.code === "claim-static-only")).toEqual([]);
  });

  it("the realistic proof of B (the updated expectation fails on an assertion on the original code) proves every row too", () => {
    const { rows, parts } = resultsOf(B_PLAN, B_FILES, {}, "proves_change");
    expect(rows).toEqual({ "1": "proven", "1.1": "proven", "2": "not_tested", "2.1": "proven" });
    expect(requirementSummaryOf(parts)).toMatchObject({ total: 4, proven: 3 });
  });

  it("an updated test that passes on the original code too proves no behaviour", () => {
    // "2" (the tests pass) is the run record's: with no project run of the whole suite it is not tested (Fable 1213B P0-1).
    expect(resultsOf(B_PLAN, B_FILES, {}, "does_not_prove").rows).toEqual({ "1": "passed", "1.1": "passed", "2": "not_tested", "2.1": "passed" });
  });

  it("with no test the change updated, the behaviour is checked, not proven, and 'the tests pass' needs the project's own run", () => {
    const { rows } = resultsOf(B_PLAN, files({ path: "packages/core/src/index.js", added: 1, removed: 1 }));
    expect(rows).toEqual({ "1": "passed", "1.1": "passed", "2": "not_tested", "2.1": "passed" });
  });

  it("a criterion covered ONLY by a check that reads files, with no suite run planned for its requirement, is still static-only", () => {
    const plan = { ...B_PLAN, checks: { ...B_PLAN.checks!, proves: { suite: ["2"], greet: ["1.1"], expects: ["2.1"] } } };
    expect(planQualityFindings(plan, { kind: "plan" }).filter((finding) => finding.code === "claim-static-only").flatMap((finding) => finding.claimIds ?? [])).toEqual(["1.1"]);
  });
});

describe("the package of a changed file, from its path", () => {
  it("monorepo packages, nested packages, other workspace folders and single-package repositories", () => {
    expect(packageRootOf("packages/core/src/index.ts")).toBe("packages/core");
    expect(packageRootOf("packages/core/test/core.test.ts")).toBe("packages/core");
    expect(packageRootOf("packages/core/index.js")).toBe("packages/core");
    expect(packageRootOf("packages/web/ui/src/button.tsx")).toBe("packages/web/ui");
    expect(packageRootOf("packages/test/src/a.ts")).toBe("packages/test");
    expect(packageRootOf("tools/cli/test/cli.test.ts")).toBe("tools/cli");
    expect(packageRootOf("module-a/src/test/java/ATest.java")).toBe("module-a");
    for (const path of ["src/index.ts", "test/index.test.ts", "tests/a.test.ts", "index.js", "internal/clamp/clamp_test.go", "packages/index.ts"]) expect(packageRootOf(path)).toBe("");
  });
  it("a test counts only for code changed in its own package; a repository-level test counts for code anywhere in it", () => {
    const entry = (path: string) => ({ repository: "mono", path, added: 3 });
    // Nested packages: a sibling package's test is no test of this change.
    expect(changedTestFilesOf([entry("packages/web/ui/src/button.tsx"), entry("packages/web/forms/test/form.test.tsx")])).toEqual([]);
    expect(changedTestFilesOf([entry("packages/web/ui/src/button.tsx"), entry("packages/web/ui/test/button.test.tsx")])).toHaveLength(1);
    // A workspace folder that is not `packages` (pnpm-workspace `tools/*`): the package's own code counts, another package's does not.
    expect(changedTestFilesOf([entry("tools/cli/index.ts"), entry("tools/cli/test/cli.test.ts")])).toHaveLength(1);
    expect(changedTestFilesOf([entry("tools/other/index.ts"), entry("tools/cli/test/cli.test.ts")])).toEqual([]);
    // A single-package repository, and a monorepo's top-level tests.
    expect(changedTestFilesOf([entry("src/clamp.ts"), entry("test/clamp.test.ts")])).toHaveLength(1);
    expect(changedTestFilesOf([entry("packages/core/src/clamp.ts"), entry("tests/clamp.test.ts")])).toHaveLength(1);
  });
});

describe("what a requirement that says the tests pass looks like", () => {
  it("is read from its words, not from any requirement that mentions a test", () => {
    for (const text of ["Tests pass with pnpm test in core package", "Core package tests pass with pnpm", "The test suite passes", "Run the core package's tests with pnpm", "All existing tests pass.", "The tests still pass"]) expect(isSuitePassRequirement(text)).toBe(true);
    for (const text of ["Unit tests cover clampNumber behavior", "Test expectation updated to 'Hi, {name}!'", "clampNumber returns min below the range", "Tests pass and the endpoint returns 404 for an unknown id", "Test tokens passed to the API are rejected", "The server runs without tests", "Every test that passed before still runs, and login now returns a session"]) expect(isSuitePassRequirement(text)).toBe(false);
  });
});

describe("angle-bracket text is kept as inert text, never stripped (B: 'Hi, <name>!' became 'Hi, !')", () => {
  const J = "\u200D";
  it("the quoted request and plan lines keep it as text that GitHub shows and cannot run", () => {
    // A zero-width joiner after a `<` that could open a tag: no tag, comment or closing tag can form, and no entity is written (the same words are plain text on the app's proof page).
    expect(inertPlanLine("returns 'Hi, <name>!' instead of 'Hello, <name>!'")).toBe(`returns 'Hi, <${J}name>!' instead of 'Hello, <${J}name>!'`);
    expect(inertLine("returns 'Hi, <name>!'", 200)).toBe("returns 'Hi, &lt;name>!'");
    // Nothing that was inert before is live now: tags and comments are text, a URL in angle brackets is still unwrapped, a `<` that opens nothing is left alone.
    expect(inertPlanLine("<script>x</script> <!-- hide --> <https://example.test/a> a < b")).toBe(`<${J}script>x<${J}/script> <${J}!-- hide --> https://‍example.test/a a < b`);
    expect(inertPlanLine("<?php x ?> <A HREF=y>")).not.toMatch(/<[!/?A-Za-z]/u);
    expect(inertLine("<img src=x onerror=y> <!-- x", 200)).not.toMatch(/<[^&]/u);
    // A `&lt;` the writer typed is not turned into a bracket.
    expect(inertPlanLine("write &lt; for <")).toBe("write &lt; for <");
  });

  it("the app's proof page shows the bracket, never an entity's letters", () => {
    expect(proofWords("Check <name> passes")).toBe(`Check <${J}name> passes`);
    expect(proofWords("Check <name> passes")).not.toContain("&lt;");
  });

  it("a `&lt;` typed in a title survives as typed", () => {
    expect(pullRequestTitle("Show &lt; and <b> literally", true)).toBe("Rovara: Show &lt; and <b> literally");
  });

  it("the pull request title shows <name> as the plain text a title is", () => {
    expect(pullRequestTitle("In the core package, change greet(name) so it returns \"Hi, <name>!\" instead of \"Hello, <name>!\"", true)).toBe("Rovara: In the core package, change greet(name) so it returns \"Hi, <name>!\" instead of \"Hello, <name>!\"");
    // Slack's own markup is still taken out of a title.
    expect(pullRequestTitle("Ping <@U123ABC> about <name> <!here>", true)).toBe("Rovara: Ping about <name>");
  });

  it("the description's opening line quotes the request with the text kept", () => {
    const workflow = workflowWith([suite()]);
    const body = workflowPullRequestBody({ title: "change greet(name) so it returns \"Hi, <name>!\"" }, workflow, "# Plan\n", undefined, {});
    // The description is markdown: the quoted request is written with an entity there, which GitHub shows as the bracket.
    expect(body).toContain("Hi, &lt;name>!");
    expect(body).not.toContain("Hi, !");
  });
});

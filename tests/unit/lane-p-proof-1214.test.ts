// Lane P (PLAN-OPEN-ISSUES-1214, issues 2, 3, 4 and 8): per-test proof reading. Every case names the false Proven or the false finding it kills; each fails without the change it pins.
//   2   X2 (Maven): a plan links `src/test/java/demo/CalcTest.java::gcdX`, the clean round's id is `demo/CalcTest::gcdX`; they never matched, so every gcd requirement read "the test was not added or changed".
//   3   X7 (Gradle): the control run of a check filtered to a NEW test class meets "No tests found for given includes" on the old code; the control read unknown, so the new tests read "could not load on unchanged code".
//   4   API projects: "GET /health answers 200" counted as a page, so the pack said "Couldn't check: Rovara could not start the app".
//   8a  fx-orders-ui #6: a proven page check of a requirement lets the visual naming rule give way for THAT requirement only.
//   8b  the plan check steers a heading level / exact order requirement to a file check.
//   8c  a row held back by a part names the part.
import { randomUUID } from "node:crypto";
import { readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PROOF_RULES_VERSION, builtinFileCheckCommand, testMatchesLink, testRequirementProofOf, testReviewKey, testReviewKeyForRequirement, type CommandRunReport, type PageCheck, type PlanClaim, type PlanDocument, type ProjectCommand, type TestRequirementInput, type TestRequirementItem } from "@agentx/contracts";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import type { TestReviewOutcome } from "../../packages/contracts/src/test-review-verdict.js";
import { NO_TEST_MATCHED } from "../../packages/stacks/src/runners.js";
import { NEEDS_CHANGE_TO_LOAD, NOTHING_MATCHED_OUTPUT_MAX, OLD_CODE_DOES_NOT_BUILD, TEST_MISSING_ON_OLD, controlBuiltNothingMatched, decideTest, needsHeadBuild, type CheckFacts } from "../../packages/worker/src/verification/fails-without-change.js";
import { runTestProof, runnerIdOf } from "../../packages/worker/src/verification/test-proof.js";
import type { CheckRunners } from "../../packages/worker/src/verification/checks.js";
import { pagePathsIn, planPages, recipePagesOf } from "../../packages/broker/src/core/proof/browser-evidence-derived.js";
import { heldByPartWords, pageProvenClaimIdsOf } from "../../packages/broker/src/core/proof/proof-table.js";
import { proofParts, type ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import { testSourcesOf } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { asksForMarkupStructure, planQualityFindings } from "../../packages/broker/src/developer/plan-quality.js";
import { STRUCTURE_CLAIM_GUIDANCE, planChecksInstructions } from "../../packages/broker/src/developer/plan-instructions.js";
import { headRowOf, reportingRunner } from "../support/fails-without-change-fixture.js";
import { passedEntry, repositoryWithCandidate } from "../support/test-proof-fixture.js";

const cleanup: string[] = [];
afterEach(async () => { await Promise.all(cleanup.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

const answer = (pass: boolean) => ({ pass, reason: pass ? "ok" : "no good" });
const PASS: TestReviewOutcome = { ran: true, verdict: { checks: answer(true), failsForRightReason: answer(true), real: answer(true) } };
const FAIL: TestReviewOutcome = { ran: true, verdict: { checks: answer(false), failsForRightReason: answer(true), real: answer(true) } };

// ---- issue 2

describe("issue 2: a plan link that names the test's source file matches the clean round's class id", () => {
  it("a Maven id matches a path link, a class-relative link and a link ending in ()", () => {
    expect(testMatchesLink("demo/CalcTest::gcdHandlesZero", "src/test/java/demo/CalcTest.java::gcdHandlesZero")).toBe(true);
    expect(testMatchesLink("demo/CalcTest::gcdHandlesZero()", "src/test/java/demo/CalcTest.java::gcdHandlesZero()")).toBe(true);
    expect(testMatchesLink("demo/CalcTest::gcdHandlesZero()", "src/test/java/demo/CalcTest.java::gcdHandlesZero")).toBe(true);
    expect(testMatchesLink("demo/CalcTest::gcdHandlesZero", "demo/CalcTest::gcdHandlesZero")).toBe(true);
    expect(testMatchesLink("demo/CalcTest::gcdHandlesZero", "CalcTest::gcdHandlesZero")).toBe(true);
    expect(testMatchesLink("demo/CalcTest::gcdHandlesZero", "CalcTest.java::gcdHandlesZero")).toBe(true);
  });

  it("Kotlin, Groovy, Scala and Rust path links; a Go link by its package folder", () => {
    expect(testMatchesLink("dev/fixture/app/EchoControllerTest::echoes the body", "src/test/kotlin/dev/fixture/app/EchoControllerTest.kt::echoes the body")).toBe(true);
    expect(testMatchesLink("dev/app/SpecTest::works", "src/test/groovy/dev/app/SpecTest.groovy::works")).toBe(true);
    expect(testMatchesLink("dev/app/SpecTest::works", "src/test/scala/dev/app/SpecTest.scala::works")).toBe(true);
    expect(testMatchesLink("tests/calc::adds", "crate/tests/calc.rs::adds")).toBe(true);
    expect(testMatchesLink("example.com/mod/pkg/calc::TestGcd", "pkg/calc/calc_test.go::TestGcd")).toBe(true);
    expect(testMatchesLink("example.com/mod/calc::TestGcd", "calc/calc_test.go::TestGcd")).toBe(true);
  });

  // Kills a matcher that compares only the class name or only the method.
  it("never matches the same class in another package, another method, or a one-word id against a link with folders", () => {
    expect(testMatchesLink("other/CalcTest::gcdHandlesZero", "src/test/java/demo/CalcTest.java::gcdHandlesZero")).toBe(false);
    expect(testMatchesLink("demo/CalcTest::gcdOfCommonCase", "src/test/java/demo/CalcTest.java::gcdHandlesZero")).toBe(false);
    expect(testMatchesLink("CalcTest::gcdHandlesZero", "src/test/java/demo/CalcTest.java::gcdHandlesZero")).toBe(false);
    expect(testMatchesLink("demo/CalcTestExtra::gcd", "src/test/java/demo/CalcTest.java::gcd")).toBe(false);
    expect(testMatchesLink("xdemo/CalcTest::gcd", "src/test/java/demo/CalcTest.java::gcd")).toBe(false);
    // Review 1214: a link whose path holds MORE package folders is another package (`com.acme.demo.CalcTest`), never `demo.CalcTest`; only a source root may come before the class path.
    expect(testMatchesLink("demo/CalcTest::gcd", "src/test/java/com/acme/demo/CalcTest.java::gcd")).toBe(false);
    expect(testMatchesLink("demo/CalcTest::gcd", "app/src/integrationTest/java/demo/CalcTest.java::gcd")).toBe(true);
    // A nested class and a parameterized name are not the linked method: never matched.
    expect(testMatchesLink("demo/CalcTest$Zero::gcd", "src/test/java/demo/CalcTest.java::gcd")).toBe(false);
    expect(testMatchesLink("demo/CalcTest::gcd(int)[1]", "src/test/java/demo/CalcTest.java::gcd")).toBe(false);
    // Go: another package, another test, and the module's root package (no folder: the module path is unknown) never match.
    expect(testMatchesLink("example.com/mod/other::TestGcd", "pkg/calc_test.go::TestGcd")).toBe(false);
    expect(testMatchesLink("example.com/mod/pkg::TestLcm", "pkg/calc_test.go::TestGcd")).toBe(false);
    expect(testMatchesLink("example.com/mod::TestGcd", "calc_test.go::TestGcd")).toBe(false);
    // A file that is no class source (a JS test file) keeps the exact rule: the id names the file itself.
    expect(testMatchesLink("demo/calc::adds", "tests/demo/calc.test.ts::adds")).toBe(false);
  });

  // The regression: X2's exact items and links. Without the fix rows 1, 1.1 and 1.2 read test_not_among_new.
  it("X2: the gcd requirements read their own tests' measurement (and still need the review)", () => {
    const items: TestRequirementItem[] = ["gcdOfCommonCase", "gcdHandlesZero", "gcdOfNegatives"].map((name) => ({ checkId: "readiness:0", granularity: "test", test: `demo/CalcTest::${name}`, verdict: "proves_change", reason: "needs_change_to_load" }));
    const links = { "1": ["src/test/java/demo/CalcTest.java::gcdOfCommonCase"], "1.1": ["src/test/java/demo/CalcTest.java::gcdHandlesZero"], "1.2": ["src/test/java/demo/CalcTest.java::gcdOfNegatives"] };
    const input = (reviews: Record<string, TestReviewOutcome>): TestRequirementInput => ({
      claims: ["1", "1.1", "1.2"].map((claimId) => ({ claimId, text: `gcd case ${claimId} returns the right value`, visual: false })),
      checkProves: { "readiness:0": ["1", "1.1", "1.2"] }, checkResults: [{ checkId: "readiness:0", status: "PASS" }], proofItems: items, weakening: [],
      changedTests: [{ path: "src/test/java/demo/CalcTest.java", source: "x" }], changedSources: ["src/main/java/demo/Calc.java"], reviews, testLinks: links,
    });
    const reviewed = Object.fromEntries(["1", "1.1", "1.2"].map((id) => [testReviewKeyForRequirement("readiness:0", id), PASS]));
    expect(testRequirementProofOf(input(reviewed)).map((verdict) => [verdict.claimId, verdict.result, verdict.reason])).toEqual([
      ["1", "checked_not_proven", "test_needed_new_code"], ["1.1", "checked_not_proven", "test_needed_new_code"], ["1.2", "checked_not_proven", "test_needed_new_code"],
    ].map(([id]) => [id, "proven", "test_failed_before_passes_now"]));
    // FALSE PROVEN guard: the match only lets the requirement see its test; without a review it is never Proven.
    expect(testRequirementProofOf(input({})).every((verdict) => verdict.result !== "proven")).toBe(true);
    // And a link to a test of another package still reads "not among the new tests".
    const elsewhere = { ...input(reviewed), testLinks: { ...links, "1": ["src/test/java/other/CalcTest.java::gcdOfCommonCase"] } };
    expect(testRequirementProofOf(elsewhere)[0]).toMatchObject({ claimId: "1", result: "checked_not_proven", reason: "test_not_among_new" });
  });
});

// ---- issue 3

const GRADLE_NONE = "> Task :compileJava UP-TO-DATE\n> Task :compileTestJava\n> Task :test FAILED\n\nFAILURE: Build failed with an exception.\n\n* What went wrong:\nExecution failed for task ':test'.\n> No tests found for given includes: [dev.fixture.app.EchoControllerTest](--tests filter)\n\nBUILD FAILED in 4s";
const MAVEN_NONE = "[INFO] --- surefire:3.2.5:test (default-test) @ demo ---\n[ERROR] Failed to execute goal org.apache.maven.plugins:maven-surefire-plugin:3.2.5:test (default-test) on project demo: No tests matching pattern \"CalcTest\" were executed! (Set -Dsurefire.failIfNoSpecifiedTests=false to ignore this error.)";

describe("issue 3: a filtered control run that matched no test on the old code reads 'the old code built'", () => {
  const ran = { after: "failed" as const, exitCode: 1 };
  it("each runner's exact words, with its exact exit code", () => {
    expect(controlBuiltNothingMatched("gradle-test", { ...ran, output: GRADLE_NONE }, false)).toBe(true);
    expect(controlBuiltNothingMatched("maven-surefire", { ...ran, output: MAVEN_NONE }, false)).toBe(true);
    expect(controlBuiltNothingMatched("maven-surefire", { ...ran, output: "[ERROR] No tests were executed!  (Set -DfailIfNoTests=false to ignore this error.)" }, false)).toBe(true);
    expect(controlBuiltNothingMatched("pytest", { after: "failed", exitCode: 5, output: "collected 3 items / 3 deselected / 0 selected\n\n===== 3 deselected in 0.02s =====" }, false)).toBe(true);
  });

  // Kills a loose match: every one of these is a control that did NOT show the old code building.
  it("a compile or load error beside the sentence, another exit code, a runner with no words, a cut output or a test that ran stays unknown", () => {
    expect(controlBuiltNothingMatched("gradle-test", { ...ran, output: `src/main/java/App.java:3: error: cannot find symbol\n${GRADLE_NONE}` }, false)).toBe(false);
    expect(controlBuiltNothingMatched("gradle-test", { ...ran, output: `e: file:///src/App.kt:3:5 Unresolved reference: echo\n${GRADLE_NONE}` }, false)).toBe(false);
    expect(controlBuiltNothingMatched("gradle-test", { ...ran, output: `FAILURE: Build completed with 2 failures.\n${GRADLE_NONE}\nThere were failing tests.` }, false)).toBe(false);
    expect(controlBuiltNothingMatched("maven-surefire", { ...ran, output: `[ERROR] COMPILATION ERROR :\n[ERROR] /x/App.java:[3,5] cannot find symbol\n${MAVEN_NONE}` }, false)).toBe(false);
    expect(controlBuiltNothingMatched("pytest", { after: "failed", exitCode: 2, output: "ERROR collecting tests/test_old.py\nImportError: cannot import name 'x'\n=== no tests ran in 0.1s ===" }, false)).toBe(false);
    expect(controlBuiltNothingMatched("pytest", { after: "failed", exitCode: 1, output: "=== no tests ran in 0.01s ===" }, false)).toBe(false);
    expect(controlBuiltNothingMatched("pytest", { after: "failed", exitCode: 4, output: "ERROR: file or directory not found: tests/test_new.py\n\n=== no tests ran in 0.01s ===" }, false)).toBe(false);
    expect(controlBuiltNothingMatched("jest", { ...ran, output: "Test suite failed to run\nCannot find module './x'\nNo tests found, exiting with code 1" }, false)).toBe(false);
    expect(controlBuiltNothingMatched("gradle-test", { ...ran, output: "BUILD FAILED in 4s" }, false)).toBe(false);
    expect(controlBuiltNothingMatched("gradle-test", { ...ran, output: "No tests found" }, false)).toBe(false);
    expect(controlBuiltNothingMatched("gradle-test", { after: "failed", exitCode: 2, output: GRADLE_NONE }, false)).toBe(false);
    expect(controlBuiltNothingMatched("gradle-test", { after: "timed_out", exitCode: null, output: GRADLE_NONE }, false)).toBe(false);
    expect(controlBuiltNothingMatched("go-test", { ...ran, output: GRADLE_NONE }, false)).toBe(false);
    expect(controlBuiltNothingMatched(undefined, { ...ran, output: GRADLE_NONE }, false)).toBe(false);
    expect(controlBuiltNothingMatched("gradle-test", { ...ran, output: GRADLE_NONE }, true)).toBe(false);
    expect(controlBuiltNothingMatched("gradle-test", { ...ran, output: `${"x".repeat(NOTHING_MATCHED_OUTPUT_MAX)}\n${GRADLE_NONE}` }, false)).toBe(false);
    // The stack table names only these three runners.
    expect(Object.keys(NO_TEST_MATCHED).sort()).toEqual(["gradle-test", "maven-surefire", "pytest"]);
  });

  const ID = "src/test/java/dev/fixture/app/EchoControllerTest.java::echoes";
  const facts = (control: CheckFacts["control"], buildChanged = false): CheckFacts => ({
    base: { after: "failed", exitCode: 1, text: { verdict: "could_not_run_on_old", reason: "load_failure_on_old" }, tests: { kind: "not_written" } },
    newTests: [ID], buildChanged, sourceChanged: true, control,
  });
  it("the per-test reading: built-nothing-matched reads needs_change_to_load; without it, test_missing_on_old as before", () => {
    expect(decideTest(facts({ after: "failed", exitCode: 1, builtNothingMatched: true }), ID)).toEqual(NEEDS_CHANGE_TO_LOAD);
    expect(decideTest(facts({ after: "failed", exitCode: 1 }), ID)).toEqual(TEST_MISSING_ON_OLD);
    // A test of the old code that ran and failed always wins over the flag (the old suite is broken there).
    expect(decideTest(facts({ after: "failed", exitCode: 1, ranAndFailed: true, builtNothingMatched: true }), ID)).toEqual(OLD_CODE_DOES_NOT_BUILD);
    // A flag on a control that did not end with an exit code (stopped) never counts.
    expect(decideTest(facts({ after: "failed", exitCode: null, builtNothingMatched: true }), ID)).toEqual(TEST_MISSING_ON_OLD);
  });

  it("a changed build file still goes through the extra run (BH), which decides", () => {
    const changed = facts({ after: "failed", exitCode: 1, builtNothingMatched: true }, true);
    expect(needsHeadBuild(changed)).toBe(true);
    expect(decideTest(changed, ID)).toEqual(TEST_MISSING_ON_OLD);
    expect(decideTest({ ...changed, headBuild: { after: "failed", exitCode: 1, text: { verdict: "could_not_run_on_old", reason: "load_failure_on_old" }, tests: { kind: "not_written" } } }, ID)).toEqual(NEEDS_CHANGE_TO_LOAD);
    expect(decideTest({ ...changed, headBuild: { after: "passed", exitCode: 0, text: { verdict: "does_not_prove", reason: "passed_on_old" }, tests: { kind: "read", statuses: new Map([[ID, "passed"]]), complete: true, failedOutside: false } } }, ID)).toMatchObject({ verdict: "does_not_prove" });
  });

  it("finds the runner row of a check's command (a gradle wrapper, Maven, pytest, an npm script over vitest); none for an unknown program", async () => {
    const command = (executable: string, args: string[]): ProjectCommand => ({ cwd: ".", executable, args, timeoutSeconds: 60 });
    expect(await runnerIdOf(command("./gradlew", ["test", "--tests", "dev.fixture.app.EchoControllerTest"]), "/nonexistent")).toBe("gradle-test");
    expect(await runnerIdOf(command("./mvnw", ["-B", "test", "-Dtest=CalcTest"]), "/nonexistent")).toBe("maven-surefire");
    expect(await runnerIdOf(command("pytest", ["-k", "new"]), "/nonexistent")).toBe("pytest");
    expect(await runnerIdOf(command("make", ["test"]), "/nonexistent")).toBeUndefined();
    const made = await repositoryWithCandidate({ "package.json": JSON.stringify({ scripts: { test: "vitest run" } }) }, { "README.md": "x\n" });
    cleanup.push(made.directory);
    expect(await runnerIdOf(command("npm", ["test"]), made.directory)).toBe("vitest");
  });

  /** A Gradle-like runner over the fixture: a run on code with no EchoControllerTest prints Gradle's "No tests found" (or `controlText`) and writes no report; a test that cannot load writes none either. */
  function filteredRunner(root: string, controlText = GRADLE_NONE): CheckRunners & { runs: () => number } {
    const inner = reportingRunner(root, { noReportOnLoadError: true });
    let none = false;
    let runs = 0;
    return {
      ...inner,
      runs: () => runs,
      lastReport: (): CommandRunReport | undefined => (none ? { state: "none", reason: "not_written" } : inner.lastReport!()),
      async runProjectCommand(command, signal) {
        runs += 1;
        const present = await stat(join(root, command.cwd, "src/test/EchoControllerTest.txt")).then(() => true, () => false);
        none = !present;
        if (!present) return { exitCode: 1, timedOut: false, stdout: controlText, stderr: "" };
        return inner.runProjectCommand(command, signal);
      },
    };
  }

  const GRADLE: ProjectCommand = { cwd: ".", executable: "./gradlew", args: ["test", "--tests", "dev.fixture.app.EchoControllerTest"], timeoutSeconds: 60 };
  async function x7(controlText?: string, extraCandidate: Record<string, string> = {}) {
    const made = await repositoryWithCandidate(
      { "src/feature.txt": "old\n", "build.gradle": "plugins {}\n" },
      { "src/feature.txt": "new\n", "src/Echo.txt": "echo\n", "src/test/EchoControllerTest.txt": 'requires: src/Echo.txt\ntest echoes: src/Echo.txt has "echo"\n', ...extraCandidate },
    );
    cleanup.push(made.directory);
    const runner = filteredRunner(made.directory, controlText);
    const head = await headRowOf(runner as never, GRADLE);
    const proof = await runTestProof({
      plan: { source: "project", readiness: [GRADLE], projectBefore: ["unknown"] }, newEntries: [passedEntry("readiness:0", "gradle test")], runners: runner,
      repositories: [{ repositoryId: "app", directory: made.directory, startCommit: made.startCommit, candidateTreeSha: made.candidateTreeSha }],
      candidateDigest: "a".repeat(64), rootPath: made.directory, signal: new AbortController().signal, budgetMs: 120_000, headReports: [head],
    });
    return { proof, runs: runner.runs() };
  }
  const itemOf = (proof: Awaited<ReturnType<typeof x7>>["proof"]) => proof.items.find((item) => item.test === "src/test/EchoControllerTest.txt::echoes");

  // The regression: X7's shape end to end (head, B, then the control C). Without the fix the item reads could_not_run_on_old / test_missing_on_old.
  it("X7 end to end: the new test reads needs_change_to_load", async () => {
    const { proof } = await x7();
    expect(itemOf(proof)).toMatchObject({ verdict: "proves_change", reason: "needs_change_to_load" });
  });

  it("X7 end to end, adversarial: the same control with a compile error in it stays test_missing_on_old", async () => {
    const { proof } = await x7(`src/main/java/App.java:3: error: cannot find symbol\n${GRADLE_NONE}`);
    expect(itemOf(proof)).toMatchObject({ verdict: "could_not_run_on_old", reason: "test_missing_on_old" });
  });

  it("X7 end to end with a changed build file: the extra run (BH) still runs and decides", async () => {
    const { proof, runs } = await x7(undefined, { "build.gradle": "plugins { id 'java' }\n" });
    // head, B, C and BH.
    expect(runs).toBe(4);
    expect(itemOf(proof)).toMatchObject({ verdict: "proves_change", reason: "needs_change_to_load" });
  });

  // Review 1214, FALSE PROVEN: B (the old code WITH the new test laid over it) printing the same "No tests found" never had the new test (the overlay did not carry it); its failure is not a load failure of that test.
  it("X7 end to end, adversarial: B that also matched no test never reads needs_change_to_load", async () => {
    const made = await repositoryWithCandidate(
      { "src/feature.txt": "old\n", "build.gradle": "plugins {}\n" },
      { "src/feature.txt": "new\n", "src/Echo.txt": "echo\n", "src/test/EchoControllerTest.txt": 'requires: src/Echo.txt\ntest echoes: src/Echo.txt has "echo"\n' },
    );
    cleanup.push(made.directory);
    const inner = filteredRunner(made.directory);
    // Every run without the change's code (B and C) prints Gradle's "No tests found" and writes no report, as if the test file never reached B.
    let none = false;
    const runner: CheckRunners = {
      ...inner,
      lastReport: (): CommandRunReport | undefined => (none ? { state: "none", reason: "not_written" } : inner.lastReport!()),
      async runProjectCommand(command, signal) {
        none = !(await stat(join(made.directory, command.cwd, "src/Echo.txt")).then(() => true, () => false));
        return none ? { exitCode: 1, timedOut: false, stdout: GRADLE_NONE, stderr: "" } : inner.runProjectCommand(command, signal);
      },
    };
    const head = await headRowOf(runner as never, GRADLE);
    const proof = await runTestProof({
      plan: { source: "project", readiness: [GRADLE], projectBefore: ["unknown"] }, newEntries: [passedEntry("readiness:0", "gradle test")], runners: runner,
      repositories: [{ repositoryId: "app", directory: made.directory, startCommit: made.startCommit, candidateTreeSha: made.candidateTreeSha }],
      candidateDigest: "a".repeat(64), rootPath: made.directory, signal: new AbortController().signal, budgetMs: 120_000, headReports: [head],
    });
    expect(itemOf(proof)).toMatchObject({ verdict: "could_not_run_on_old", reason: "test_missing_on_old" });
  });

  // Review of #2236: a control that RAN NO TEST and loaded nothing is no control, for a filtered check and a whole-suite check alike (an old code with no test of its own).
  it("a control that collected or loaded nothing never reads as built (pytest 'no tests ran', jest, vitest)", () => {
    expect(controlBuiltNothingMatched("pytest", { after: "failed", exitCode: 5, output: "collected 0 items\n\n============================ no tests ran in 0.01s =============================" }, false)).toBe(false);
    expect(controlBuiltNothingMatched("pytest", { after: "failed", exitCode: 5, output: "\nno tests ran in 0.00s\n" }, false)).toBe(false);
    expect(controlBuiltNothingMatched("jest", { after: "failed", exitCode: 1, output: "No tests found, exiting with code 1\nRun with `--passWithNoTests` to exit with code 0" }, false)).toBe(false);
    expect(controlBuiltNothingMatched("vitest", { after: "failed", exitCode: 1, output: "filter: tests/new.test.ts\ninclude: **/*.test.ts\n\nNo test files found, exiting with code 1" }, false)).toBe(false);
  });

  it("pytest's 'deselected' needs exit code 5 exactly (the row says so)", async () => {
    expect(NO_TEST_MATCHED.pytest?.exitCode).toBe(5);
    expect(await readFile(join(import.meta.dirname, "../../packages/stacks/src/runners.ts"), "utf8")).toContain("No tests found for given includes");
  });
});

// ---- issue 4

describe("issue 4: a path named as an HTTP call is not a page", () => {
  it("GET /health answers 200, POST /orders returns 201 and /orders/1001 returns JSON give no page", () => {
    expect(pagePathsIn(["GET /health answers 200"])).toEqual([]);
    expect(pagePathsIn(["POST /orders returns 201 with the new order"])).toEqual([]);
    expect(pagePathsIn(["/orders/1001 returns JSON for the order"])).toEqual([]);
    expect(pagePathsIn(["A GET request to /status responds with 503 while starting"])).toEqual([]);
    expect(pagePathsIn(["The /items endpoint lists every item"])).toEqual([]);
  });

  // Kills a filter that is too broad: a UI page stays a page.
  it("a UI page stays a page: on /settings, the /settings page beside an API word, visiting /reports", () => {
    expect(pagePathsIn(["The plan name is shown on /settings"])).toEqual(["/settings"]);
    expect(pagePathsIn(["The /settings page shows the API key"])).toEqual(["/settings"]);
    expect(pagePathsIn(["Visiting /reports shows the JSON export button"])).toEqual(["/reports"]);
    expect(pagePathsIn(["The orders list at /orders shows the total"])).toEqual(["/orders"]);
  });

  it("only the clause the path is in decides: an API aside never drops a page in another clause", () => {
    expect(pagePathsIn(["The home page links to /pricing; the API at /v2/export stays as it is"])).toEqual(["/pricing"]);
    expect(pagePathsIn(["The banner shows on /dashboard. GET /health answers 200."])).toEqual(["/dashboard"]);
  });

  it("mixed claims: only the page is kept", () => {
    expect(planPages({ claims: [{ id: "1", text: "GET /health answers 200" }, { id: "2", text: "The banner is shown on /dashboard" }, { id: "3", text: "PUT /items/1 returns 204" }] })).toEqual(["/dashboard"]);
  });

  it("an API-only plan gives no recipe page, so nothing is asked of the browser and no 'could not start' note is due", () => {
    const plan = { claims: [{ id: "1", text: "GET /health answers 200" }, { id: "2", text: "POST /orders returns 201" }] };
    expect(recipePagesOf(plan, undefined)).toEqual([]);
  });
});

// ---- issue 8a / 8c (the proof table) and 8b (the plan check)

const taskId = "5c0e4f1e-3b7a-4b38-9b55-3f6f3c1a8e21";
const now = "2026-12-14T21:00:00.000Z";
const CODE = createCandidateManifest([{ repositoryId: "app", commitSha: "f".repeat(40), treeSha: "9".repeat(40), baseCommitSha: "6".repeat(40) }]);
const SUITE = { id: "proposed-1", label: "npm test", command: { cwd: "app", executable: "vitest", args: ["run", "--reporter=json", "--outputFile=r.json"], timeoutSeconds: 120 } };
const TEST = "test/app.test.js::serves the orders page";
const workflow = (status: "PASS" | "FAILED" = "PASS"): WorkflowSnapshot => {
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }),
    stage: "PULL_REQUEST", state: "READY", candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [SUITE] },
    verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: "ws-1", recordedAt: now, results: [{ checkId: "proposed-1", status }] },
    reviews: [review("CRITIC"), review("SECURITY")], flow: { rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: now } },
  });
};
const flat = (claims: readonly PlanClaim[]): PlanClaim[] => claims.flatMap((claim) => [claim, ...flat(claim.children ?? [])]);
const HEADING = 'The orders page shows a "Recent orders" heading directly above the orders table.';
const LEVEL = "The heading is a level-2 heading placed between the page title and the table.";
const FX: PlanClaim[] = [{ id: "1", text: HEADING, children: [{ id: "1.1", text: LEVEL, children: [{ id: "1.1.1", text: "Add an h2 line before the table in public/index.html." }] }] }];
const PC1: PageCheck = { id: "pc1", proves: ["1"], route: "/", expect: [{ kind: "visible", by: { role: "heading", name: "Recent orders" } }] };

interface FxOptions { claims?: PlanClaim[]; pageCheck?: PageCheck; pageResult?: { before: "pass" | "fail" | "not_run"; after: "pass" | "fail" | "not_run" }; proves?: string[]; item?: Pick<TestRequirementItem, "verdict" | "reason">; reviews?: Record<string, TestReviewOutcome>; links?: Record<string, string[]>; checkStatus?: "PASS" | "FAILED" }
/** The fx-orders-ui #6 shape: pc1 on requirement 1; proposed-1 (a test matching served markup) proves 1 and 1.1. */
function fxRows(options: FxOptions = {}) {
  const claims = options.claims ?? FX;
  const plan: PlanDocument = {
    schemaVersion: 1, title: "Recent orders heading", why: [{ text: "People look for recent orders.", author: "Priya" }], notChanging: [], risks: [], decisions: [], claims,
    checks: { proposed: [SUITE], proves: { "proposed-1": options.proves ?? ["1", "1.1"] }, expectOnBase: { "proposed-1": "fail" } },
    provesTests: options.links ?? { "1": [TEST] }, pageChecks: [options.pageCheck ?? PC1],
  };
  const patched = [{ path: "test/app.test.js", status: "modified", patch: "@@ -1 +1,4 @@\n+test(\"serves the orders page\", async () => {\n+  const html = await (await fetch(url)).text();\n+  assert.match(html, /<h2>Recent orders<\\/h2>\\s*<table id=\"orders\">/u);\n+});" }];
  const ids = flat(claims).map((claim) => claim.id);
  const reviews = { [testReviewKey("proposed-1")]: PASS, ...Object.fromEntries(ids.map((id) => [testReviewKeyForRequirement("proposed-1", id), options.reviews?.[id] ?? PASS])) };
  const item = options.item ?? { verdict: "proves_change", reason: "assertion_failed_on_old" };
  const proof: ProofContext = {
    plan, planOnly: true, checkBaseRuns: { "proposed-1": "failed" },
    testProof: { schemaVersion: 1, candidateDigest: CODE.digest, status: "checked", note: "completed", changedTests: { added: 0, changed: 1, deleted: 0 }, durationMs: 10, proofRules: PROOF_RULES_VERSION, items: [{ checkId: "readiness:0", label: SUITE.label, granularity: "test", test: TEST, ...item }] } as never,
    testRules: { reviews, testSources: testSourcesOf(patched) },
    pageAssertions: [{ id: `${(options.pageCheck ?? PC1).id}.1`, ...(options.pageResult ?? { before: "fail", after: "pass" }) }],
  };
  const files = { files: [{ repository: "app", path: "public/index.html", added: 1, removed: 0 }, { repository: "app", path: "test/app.test.js", added: 4, removed: 0 }], complete: true };
  return proofParts(workflow(options.checkStatus), proof, files)!.table.rows;
}
const rowOf = (rows: ReturnType<typeof fxRows>, id: string) => rows.find((row) => row.claimId === id)!;
const ONLY_1: PlanClaim[] = [{ id: "1", text: HEADING }];

describe("issue 8a: a proven page check of a requirement lets the visual naming rule give way for it", () => {
  it("pageProvenClaimIdsOf: only proven / failed_before_passes_now counts", () => {
    expect([...pageProvenClaimIdsOf([
      { claimId: "1", result: "proven", reason: "failed_before_passes_now", checkIds: ["pc1"] },
      { claimId: "2", result: "could_not_check", reason: "candidate_not_run", checkIds: ["pc2"] },
      { claimId: "3", result: "could_not_check", reason: "base_not_run", checkIds: ["pc3"] },
      { claimId: "4", result: "checked_not_proven", reason: "passes_without_change", checkIds: ["pc4"] },
      { claimId: "5", result: "checked_not_proven", reason: "negative_only", checkIds: ["pc5"] },
    ])]).toEqual(["1"]);
    expect(pageProvenClaimIdsOf(undefined).size).toBe(0);
  });

  it("row 1 alone (the task's shape without 1.1): the page check proved it, the test failed before and its review passed, so it is Proven", () => {
    expect(rowOf(fxRows({ claims: ONLY_1, proves: ["1"] }), "1")).toMatchObject({ result: "proven", ruleVerdict: { result: "proven" } });
  });

  // FALSE PROVEN guards: the page check is not "proven" -> the naming finding stands.
  it("a page check that did not run on the change, or passes without the change, keeps the naming finding", () => {
    for (const pageResult of [{ before: "fail", after: "not_run" }, { before: "pass", after: "pass" }, { before: "not_run", after: "pass" }] as const) {
      const row = rowOf(fxRows({ claims: ONLY_1, proves: ["1"], pageResult }), "1");
      expect(row.result).not.toBe("proven");
      expect(row.ruleVerdict).toMatchObject({ result: "checked_not_proven", reason: "test_does_not_name_requirement" });
    }
  });

  it("with a proven page check, a linked test that did not fail before, a failed review, or no review still holds the row", () => {
    expect(rowOf(fxRows({ claims: ONLY_1, proves: ["1"], item: { verdict: "does_not_prove", reason: "passed_on_old" } }), "1")).toMatchObject({ result: "passed", ruleVerdict: { result: "checked_not_proven", reason: "test_passes_without_change" } });
    expect(rowOf(fxRows({ claims: ONLY_1, proves: ["1"], reviews: { "1": FAIL } }), "1")).toMatchObject({ result: "passed", ruleVerdict: { result: "checked_not_proven" } });
    expect(rowOf(fxRows({ claims: ONLY_1, proves: ["1"], reviews: { "1": { ran: false, reason: "timed_out" } as never } }), "1").result).not.toBe("proven");
  });

  it("the rule itself: pageProven skips only the visual rule; a failing check, an unmeasured test or a refusal still decide", () => {
    const input = (over: Partial<TestRequirementInput> = {}, pageProven = true): TestRequirementInput => ({
      claims: [{ claimId: "1", text: HEADING, visual: true, ...(pageProven ? { pageProven: true } : {}) }], checkProves: { k: ["1"] }, checkResults: [{ checkId: "k", status: "PASS" }],
      proofItems: [{ checkId: "k", granularity: "test", test: TEST, verdict: "proves_change", reason: "assertion_failed_on_old" }], weakening: [],
      changedTests: [{ path: "test/app.test.js", source: "assert.match(html, /<h2>Recent orders/u)" }], changedSources: ["public/index.html"], reviews: { [testReviewKeyForRequirement("k", "1")]: PASS }, testLinks: { "1": [TEST] }, ...over,
    });
    expect(testRequirementProofOf(input())[0]).toMatchObject({ result: "proven" });
    expect(testRequirementProofOf(input({}, false))[0]).toMatchObject({ result: "checked_not_proven", reason: "test_does_not_name_requirement" });
    expect(testRequirementProofOf(input({ checkResults: [{ checkId: "k", status: "FAILED" }] }))[0]).toMatchObject({ result: "failed" });
    expect(testRequirementProofOf(input({ weakening: [{ checkId: "k", skippedBefore: 0, skippedAfter: 2, absentOnNewCount: 0 }] }))[0]).toMatchObject({ result: "checked_not_proven", reason: "test_weakened_existing" });
    expect(testRequirementProofOf(input({ proofItems: [{ checkId: "k", granularity: "test", test: TEST, verdict: "could_not_run_on_old", reason: "unrecognized_failure_on_old" }] }))[0]).toMatchObject({ result: "could_not_check" });
    expect(testRequirementProofOf(input({ reviews: {} }))[0]!.result).not.toBe("proven");
    expect(testRequirementProofOf(input({ reviewPending: true, reviews: {} }))[0]!.result).not.toBe("proven");
  });

  it("a page check that proves the PARENT does not lift a child; one that proves the child does not lift the parent", () => {
    const tree: PlanClaim[] = [{ id: "1", text: HEADING, children: [{ id: "1.1", text: 'The "Recent orders" heading is a level-2 heading on the orders page.' }] }];
    const onParent = fxRows({ claims: tree, proves: ["1", "1.1"], links: { "1": [TEST], "1.1": [TEST] } });
    expect(rowOf(onParent, "1.1").ruleVerdict).toMatchObject({ result: "checked_not_proven", reason: "test_does_not_name_requirement" });
    const onChild = fxRows({ claims: tree, proves: ["1", "1.1"], links: { "1": [TEST], "1.1": [TEST] }, pageCheck: { ...PC1, proves: ["1.1"] } });
    expect(rowOf(onChild, "1").ruleVerdict).toMatchObject({ result: "checked_not_proven", reason: "test_does_not_name_requirement" });
    expect(rowOf(onChild, "1.1")).toMatchObject({ result: "proven" });
  });
});

describe("issue 8c: a row held back by a part names the part", () => {
  it("the task's exact shape: row 1's own reading is Proven, the row stays held by 1.1, and its words name 1.1", () => {
    const rows = fxRows();
    expect(rowOf(rows, "1.1")).toMatchObject({ result: "passed", ruleVerdict: { result: "checked_not_proven", reason: "test_does_not_name_requirement" } });
    const one = rowOf(rows, "1");
    expect(one.result).toBe("passed");
    expect(one.evidence).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "page_check", state: "proven" })]));
    expect(one.ruleVerdict?.words).toBe("Not proven: in part 1.1, the test does not name what the requirement names");
  });

  it("the words: a label keeps its place; a part already named by its own part is kept as it is", () => {
    expect(heldByPartWords("1.1", "Not proven: the test does not name what the requirement names")).toBe("Not proven: in part 1.1, the test does not name what the requirement names");
    expect(heldByPartWords("2", "Couldn't check: Rovara could not start the app")).toBe("Couldn't check: in part 2, Rovara could not start the app");
    expect(heldByPartWords("1", "Not proven: in part 1.1, the test does not name it")).toBe("Not proven: in part 1.1, the test does not name it");
    expect(heldByPartWords("3", "Something else")).toBe("In part 3: Something else");
  });
});

describe("issue 8b(i): the plan check steers a heading level or exact order requirement to a file check", () => {
  it("reads a level, an order or a position in the markup; not time or behaviour", () => {
    expect(asksForMarkupStructure(LEVEL)).toBe(true);
    expect(asksForMarkupStructure("The rows are listed in this order: newest, then oldest.")).toBe(true);
    expect(asksForMarkupStructure("The Save button is directly below the form fields.")).toBe(true);
    expect(asksForMarkupStructure("The email is sent directly after sign-up.")).toBe(false);
    expect(asksForMarkupStructure("A payment is never charged twice.")).toBe(false);
    expect(asksForMarkupStructure("The total is between 1 and 10.")).toBe(false);
  });

  const plan = (over: Partial<PlanDocument> = {}): PlanDocument => ({
    schemaVersion: 1, title: "Recent orders heading", why: [{ text: "x", author: "Priya" }], notChanging: [], risks: [], decisions: [], claims: FX,
    checks: { proposed: [{ id: "proposed-1", label: "npm test", command: { cwd: "app", executable: "npm", args: ["test"], timeoutSeconds: 60 } }], proves: { "proposed-1": ["1", "1.1"] } },
    provesTests: { "1": [TEST], "1.1": [TEST] }, pageChecks: [PC1], ...over,
  });
  const structure = (doc: PlanDocument) => planQualityFindings(doc, { kind: "plan" }).filter((finding) => finding.code === "structure-claim-test-linked");

  it("the planner is told up front to prove a level, order or position with a file check", () => {
    expect(planChecksInstructions(["repo/app"])).toContain(STRUCTURE_CLAIM_GUIDANCE);
    expect(STRUCTURE_CLAIM_GUIDANCE).toMatch(/heading's level, an exact order, or where an element sits.*`file-contains`/u);
  });

  it("the task's plan: 1.1 (a level and a position, only a test proves it) is named; 1 (its page check proves it) is not", () => {
    const [finding] = structure(plan());
    expect(finding).toMatchObject({ code: "structure-claim-test-linked", revisable: true, claimIds: ["1.1"] });
    expect(finding!.plannerLine).toContain("file-contains");
  });

  it("a built-in file check that proves it, or no test check, gives no finding", () => {
    const fileCheck = { id: "proposed-2", label: "heading markup", command: { ...builtinFileCheckCommand({ kind: "file-contains", cwd: "app", path: "public/index.html", text: "<h2>Recent orders</h2>" }), timeoutSeconds: 10 } };
    expect(structure(plan({ checks: { proposed: [plan().checks!.proposed[0]!, fileCheck], proves: { "proposed-1": ["1", "1.1"], "proposed-2": ["1.1"] } } }))).toEqual([]);
    expect(structure(plan({ checks: { proposed: [plan().checks!.proposed[0]!, fileCheck], proves: { "proposed-1": ["1"], "proposed-2": ["1.1"] } } }))).toEqual([]);
    expect(structure(plan({ checks: { proposed: [], proves: {} } }))).toEqual([]);
  });
});

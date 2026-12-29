// ONE-PROOF-PATH-DESIGN-1213 step P3 (section 2.3 and 4.1): the language-free "fails without the change" rule. Trust-critical: a reading here is half of Proven (the reviewer is the other half), so every case that must NOT read
// "fails without the change" is pinned, and each adversarial probe of the brief has its own case:
//   a test that fails on the old code for an unrelated reason (a new helper it imports), a test deleted on head, a test skipped on the old code, a flaky test, a report faked by test code, and the build-file guard.
// The pure rule (fails-without-change.ts) is read first, then the worker's whole comparison (test-proof.ts) on a real git repository through the in-place swap with a runner that keeps a structured report (as the clean round's do).
import { rm } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { COMMAND_RUN_SIDES, PROOF_RULES_VERSION, REVIEW_RULES_SINCE, TEST_REQUIREMENT_WORDS, testRequirementProofOf, type CheckEntry, type ProjectCommand, type TestProof, type TestRequirementInput } from "../../../packages/contracts/src/index.js";
import type { InstalledNames } from "../../../packages/worker/src/installed-names.js";
import { decideCheck, decideTest, headBuildAsBase, isBuildFile, isTestSupportPath, needsControl, needsHeadBuild, perTestMode, type CheckFacts, type SideRun, type SideTests } from "../../../packages/worker/src/verification/fails-without-change.js";
import { changedTestFiles, idInChanged, runTestProof } from "../../../packages/worker/src/verification/test-proof.js";
import { withCheckIds, type CheckRunners } from "../../../packages/worker/src/verification/checks.js";
import { gitOriginalCode, type OriginalCodeRepository } from "../../../packages/worker/src/verification/original-code.js";
import { passedEntry, repositoryWithCandidate } from "../../support/test-proof-fixture.js";
import { headRowOf, reportingRunner, withoutReports, type ReportingRunner, type ReportingRunnerOptions } from "../../support/fails-without-change-fixture.js";

// ---- the pure rule

const T = "tests/test_feature.spec.txt::adds";
const read = (statuses: Record<string, "passed" | "failed" | "skipped" | "error">, over: Partial<Extract<SideTests, { kind: "read" }>> = {}): SideTests => ({ kind: "read", statuses: new Map(Object.entries(statuses)), complete: true, failedOutside: false, ...over });
const failed = (tests: SideTests, reason: SideRun["text"]["reason"] = "unrecognized_failure_on_old"): SideRun => ({ after: "failed", exitCode: 1, text: { verdict: reason === "assertion_failed_on_old" || reason === "new_code_missing_on_old" ? "proves_change" : "could_not_run_on_old", reason }, tests });
const passed = (tests: SideTests = { kind: "none" }): SideRun => ({ after: "passed", exitCode: 0, text: { verdict: "does_not_prove", reason: "passed_on_old" }, tests });
const C_PASSED = { after: "passed" as const, exitCode: 0 };
const C_FAILED = { after: "failed" as const, exitCode: 1, ranAndFailed: true };
/** C failed without running a test of the old code: the check names the change's new test file (absent there), or the old code has no test yet, or its build did not start. */
const C_RAN_NOTHING = { after: "failed" as const, exitCode: 4 };
const facts = (base: SideRun, over: Partial<CheckFacts> = {}): CheckFacts => ({ base, newTests: [T], buildChanged: false, sourceChanged: true, ...over });

describe("the rule, per test (the runner's own report)", () => {
  it("the test ran on the old code and failed: failed_on_old, no control needed, no text read", () => {
    const f = facts(failed(read({ [T]: "failed" }), "unrecognized_failure_on_old"));
    expect(perTestMode(f)).toBe(true);
    expect(needsControl(f)).toBe(false);
    expect(decideTest(f, T)).toEqual({ verdict: "proves_change", reason: "failed_on_old" });
    // A test that ran and ERRORED (its setup threw, a name it calls is missing at run time) ran too.
    expect(decideTest(facts(failed(read({ [T]: "error" }))), T).reason).toBe("failed_on_old");
  });

  it("the test did not run on the old code: needs_change_to_load only when the control (the old code's own tests) passed", () => {
    const absent = failed(read({ "tests/test_old.spec.txt::still": "passed", "tests/test_feature.spec.txt": "error" }));
    expect(needsControl(facts(absent))).toBe(true);
    expect(decideTest(facts(absent, { control: C_PASSED }), T)).toEqual({ verdict: "proves_change", reason: "needs_change_to_load" });
    expect(decideTest(facts(absent, { control: C_FAILED }), T)).toEqual({ verdict: "could_not_run_on_old", reason: "old_code_does_not_build" });
    // The control could not run, or failed without running a test of the old code: the older reading of a test missing on the old code, never a credit and never "does not build".
    expect(decideTest(facts(absent), T)).toEqual({ verdict: "could_not_run_on_old", reason: "test_missing_on_old" });
    expect(decideTest(facts(absent, { control: C_RAN_NOTHING }), T)).toEqual({ verdict: "could_not_run_on_old", reason: "test_missing_on_old" });
    expect(decideTest(facts(absent, { control: { after: "timed_out", exitCode: null } }), T).reason).toBe("test_missing_on_old");
  });

  it("the runner wrote a report on head and none on the old code (a Gradle or Maven test class that did not compile): the test did not run", () => {
    const f = facts(failed({ kind: "not_written" }, "load_failure_on_old"), { control: C_PASSED });
    expect(decideTest(f, T).reason).toBe("needs_change_to_load");
    expect(decideCheck(f).reason).toBe("needs_change_to_load");
  });

  it("passed on the old code: does not prove", () => {
    expect(decideTest(facts(passed(read({ [T]: "passed" }))), T)).toEqual({ verdict: "does_not_prove", reason: "passed_on_old" });
  });

  // Probe: skipped on old.
  it("PROBE skipped on the old code: never a credit, whatever the control says", () => {
    const skipped = facts(failed(read({ [T]: "skipped", "tests/test_feature.spec.txt::other": "failed" })), { control: C_PASSED });
    expect(decideTest(skipped, T)).toEqual({ verdict: "could_not_run_on_old", reason: "test_missing_on_old" });
    expect(decideTest(facts(passed(read({ [T]: "skipped" })), { control: C_PASSED }), T).reason).toBe("test_missing_on_old");
  });

  // Probe: flaky. A test outside the change's files FAILED in B (a flake, or a stop at the first failure before the new test ran): an absent new test is not read as needing the change.
  it("PROBE flaky: a failing old test in B keeps an absent new test from needs_change_to_load, even with the control green", () => {
    const flake = facts(failed(read({ "tests/test_old.spec.txt::still": "failed" }, { failedOutside: true })), { control: C_PASSED });
    expect(needsControl(flake)).toBe(false);
    expect(decideTest(flake, T)).toEqual({ verdict: "could_not_run_on_old", reason: "unrecognized_failure_on_old" });
  });

  it("a cut report (the test may be past the cut) or an exit 0 with the test absent never credits", () => {
    expect(decideTest(facts(failed(read({}, { complete: false })), { control: C_PASSED }), T).reason).toBe("test_missing_on_old");
    expect(decideTest(facts(passed(read({}))), T).reason).toBe("test_missing_on_old");
  });

  it("a run that timed out, was stopped or did not start keeps today's reading", () => {
    const timedOut: SideRun = { after: "timed_out", exitCode: null, text: { verdict: "not_checked", reason: "timed_out" }, tests: read({}) };
    expect(decideTest(facts(timedOut), T)).toEqual({ verdict: "not_checked", reason: "timed_out" });
    const noExit: SideRun = { after: "failed", exitCode: null, text: { verdict: "not_checked", reason: "infrastructure" }, tests: read({}) };
    expect(decideTest(facts(noExit, { control: C_PASSED }), T)).toEqual({ verdict: "not_checked", reason: "infrastructure" });
  });
});

describe("the build-file guard (BH: old source + the change's test AND build files)", () => {
  const absent = failed(read({ "tests/test_feature.spec.txt": "error" }), "load_failure_on_old");
  it("runs only when a build file changed, the control passed and B's answer is a load failure", () => {
    expect(needsHeadBuild(facts(absent, { control: C_PASSED }))).toBe(false);
    expect(needsHeadBuild(facts(absent, { buildChanged: true }))).toBe(false);
    expect(needsHeadBuild(facts(absent, { buildChanged: true, control: C_FAILED }))).toBe(false);
    expect(needsHeadBuild(facts(absent, { buildChanged: true, control: C_PASSED }))).toBe(true);
    // Deep check 1227: a test B saw fail is a credit only when BH (the same tools as head) fails too, so BH runs whenever a build file AND a code file changed (the tools can differ); with no code changed there is nothing to credit.
    expect(needsHeadBuild(facts(failed(read({ [T]: "failed" })), { buildChanged: true, sourceChanged: true, control: C_PASSED }))).toBe(true);
    expect(needsHeadBuild(facts(failed(read({ [T]: "failed" })), { buildChanged: true, sourceChanged: false, control: C_PASSED }))).toBe(false);
  });
  it("BH decides: still no load -> needs_change_to_load; the test passes -> passed_on_old; it runs and fails -> failed_on_old; BH did not run -> never a credit", () => {
    const guarded = (headBuild?: SideRun): CheckFacts => facts(absent, { buildChanged: true, control: C_PASSED, ...(headBuild === undefined ? {} : { headBuild }) });
    expect(decideTest(guarded(failed(read({ "tests/test_feature.spec.txt": "error" }))), T).reason).toBe("needs_change_to_load");
    expect(decideTest(guarded(passed(read({ [T]: "passed" }))), T)).toEqual({ verdict: "does_not_prove", reason: "passed_on_old" });
    expect(decideTest(guarded(failed(read({ [T]: "failed" }))), T).reason).toBe("failed_on_old");
    expect(decideTest(guarded(), T)).toEqual({ verdict: "could_not_run_on_old", reason: "test_missing_on_old" });
    expect(decideCheck(guarded())).toEqual({ verdict: "could_not_run_on_old", reason: "load_failure_on_old" });
    expect(decideCheck(guarded(passed()))).toEqual({ verdict: "does_not_prove", reason: "passed_on_old" });
  });
  it("names the build files of every stack (and the runners' own settings), and nothing that is only code", () => {
    for (const path of ["package.json", "web/package-lock.json", "pnpm-lock.yaml", "build.gradle.kts", "settings.gradle", "gradle/libs.versions.toml", "app/gradle/wrapper/gradle-wrapper.properties", "pom.xml", ".mvn/maven.config", "go.mod", "go.sum", "Cargo.toml", "Cargo.lock", ".cargo/config.toml", "pyproject.toml", "requirements.txt", "uv.lock", "poetry.lock", "Gemfile.lock", "composer.json", "App.csproj", "tsconfig.json", "tsconfig.build.json", "vitest.config.ts", "jest.config.js", "pytest.ini", ".python-version", ".nvmrc",
      "jest.config.json", "vitest.workspace.ts", "babel.config.json", ".babelrc.js", ".mocharc.yml", "karma.conf.js", "playwright.config.ts"]) {
      expect(isBuildFile(path), path).toBe(true);
    }
    for (const path of ["src/index.ts", "src/main/java/App.java", "lib/package.ts", "tests/test_x.py", "README.md", "app/settings.py"]) expect(isBuildFile(path), path).toBe(false);
  });
  it("names test support that is not on the test-path list (laid over the old code with the tests)", () => {
    for (const path of ["conftest.py", "pkg/conftest.py", "src/__mocks__/api.ts", "src/testing/fakeClock.ts", "src/test-utils/render.tsx", "internal/testutil/db.go", "src/setupTests.ts", "fixtures/users.json", "pkg/testdata/a.txt"]) {
      expect(isTestSupportPath(path), path).toBe(true);
    }
    for (const path of ["src/index.ts", "src/lib/clock.ts", "app/models.py"]) expect(isTestSupportPath(path), path).toBe(false);
  });
});

// Review 1213 (P3): readings that looked like "fails without the change" but cannot be the change's.
describe("REVIEW a failure that cannot be the change's never credits", () => {
  const absent = failed(read({ "tests/test_old.spec.txt::still": "passed", "tests/test_feature.spec.txt": "error" }), "load_failure_on_old");
  it("no code file changed and no build file: B holds head's very files, so a failure there is a flake (never failed_on_old or needs_change_to_load)", () => {
    const same = { sourceChanged: false, control: C_PASSED };
    expect(decideTest(facts(failed(read({ [T]: "failed" })), same), T)).toEqual({ verdict: "could_not_run_on_old", reason: "unrecognized_failure_on_old" });
    expect(decideTest(facts(absent, same), T).reason).toBe("unrecognized_failure_on_old");
    expect(decideCheck(facts(failed({ kind: "none" }, "assertion_failed_on_old"), { ...same, newTests: undefined })).reason).toBe("unrecognized_failure_on_old");
    // Readings that are no credit stay as they are.
    expect(decideTest(facts(passed(read({ [T]: "passed" })), same), T).reason).toBe("passed_on_old");
  });
  it("only a build file changed: B's own failure can be the build file's (a dependency bump), but BH holds head's very files, so BH never credits", () => {
    const buildOnly = { sourceChanged: false, buildChanged: true, control: C_PASSED };
    expect(decideTest(facts(failed(read({ [T]: "failed" })), buildOnly), T).reason).toBe("failed_on_old");
    expect(decideTest(facts(absent, { ...buildOnly, headBuild: failed(read({ "tests/test_feature.spec.txt": "error" })) }), T).reason).toBe("unrecognized_failure_on_old");
    expect(decideTest(facts(absent, { ...buildOnly, headBuild: failed(read({ [T]: "failed" })) }), T).reason).toBe("unrecognized_failure_on_old");
    expect(decideTest(facts(absent, { ...buildOnly, headBuild: passed(read({ [T]: "passed" })) }), T).reason).toBe("passed_on_old");
    expect(decideCheck(facts(failed({ kind: "none" }, "load_failure_on_old"), { ...buildOnly, newTests: undefined, headBuild: failed({ kind: "none" }, "load_failure_on_old") })).reason).toBe("unrecognized_failure_on_old");
  });
});

describe("the rule, per check (no report on either side: text is only the fallback)", () => {
  const none: SideTests = { kind: "none" };
  it("a load failure the text reads proves only with the control green; with the control unknown it stays today's reading", () => {
    const load = failed(none, "load_failure_on_old");
    const noReport = { newTests: undefined };
    expect(needsControl(facts(load, noReport))).toBe(true);
    expect(decideCheck(facts(load, { ...noReport, control: C_PASSED }))).toEqual({ verdict: "proves_change", reason: "needs_change_to_load" });
    expect(decideCheck(facts(load, { ...noReport, control: C_FAILED }))).toEqual({ verdict: "could_not_run_on_old", reason: "old_code_does_not_build" });
    expect(decideCheck(facts(load, noReport))).toEqual({ verdict: "could_not_run_on_old", reason: "load_failure_on_old" });
    // `pytest tests/test_new.py` on the old code: the file is not there, so C fails having run nothing: the older reading.
    expect(decideCheck(facts(load, { ...noReport, control: C_RAN_NOTHING }))).toEqual({ verdict: "could_not_run_on_old", reason: "load_failure_on_old" });
  });
  it("an assertion or a missing new name read from the text proves only when the old suite itself is green (an old suite that already failed is no proof)", () => {
    for (const reason of ["assertion_failed_on_old", "new_code_missing_on_old"] as const) {
      const run = failed(none, reason);
      expect(decideCheck(facts(run, { newTests: undefined, control: C_PASSED })).reason).toBe(reason);
      expect(decideCheck(facts(run, { newTests: undefined, control: C_FAILED })).reason).toBe("old_code_does_not_build");
      // A C that ran nothing keeps today's reading (W3's `pytest tests/test_durations.py`, W6's `node --test test/badge.test.js`).
      expect(decideCheck(facts(run, { newTests: undefined, control: C_RAN_NOTHING })).reason).toBe(reason);
    }
  });
  // Probe: flaky, no report. A failure the text cannot tell is never upgraded by the control: an old test that flaked in B would otherwise read as proof.
  it("PROBE flaky without a report: an unrecognized failure is never upgraded, and no control is run for it", () => {
    const odd = failed(none, "unrecognized_failure_on_old");
    expect(needsControl(facts(odd, { newTests: undefined }))).toBe(false);
    expect(decideCheck(facts(odd, { newTests: undefined, control: C_PASSED }))).toEqual({ verdict: "could_not_run_on_old", reason: "unrecognized_failure_on_old" });
  });
});

describe("ids, sides and versions", () => {
  it("a test id is tied to a changed test file by its file part, a dotted module or a Java package path; a bare name never is", () => {
    expect(idInChanged("tests/test_a.py::test_x", ["tests/test_a.py"])).toBe(true);
    expect(idInChanged("tests/test_a.py::test_x", ["pkg/tests/test_a.py"])).toBe(true);
    expect(idInChanged("tests.test_broken", ["tests/test_broken.py"])).toBe(true);
    expect(idInChanged("com/example/CalcTest::adds()", ["src/test/java/com/example/CalcTest.java"])).toBe(true);
    expect(idInChanged("tests/test_b.py::test_x", ["tests/test_a.py"])).toBe(false);
    expect(idInChanged("adds", ["src/adds.js"])).toBe(false);
  });
  it("the rules version is bumped, the pack names the build-file guard's side, and a proof of the earlier rules still needs the review", () => {
    expect(PROOF_RULES_VERSION).toBe(4);
    expect(REVIEW_RULES_SINCE).toBe(2);
    expect(COMMAND_RUN_SIDES).toContain("base_with_head_build");
  });
  it("a sub-plan's ids name the checks they are (the clean round keeps reports per id)", () => {
    const begun: string[] = [];
    const runners = withCheckIds({ beginCheck: (id) => begun.push(id), runProjectCommand: async () => ({ exitCode: 0, timedOut: false, stdout: "", stderr: "" }), runAgentCommand: async () => ({ exitCode: 0, timedOut: false, output: "" }) }, ["readiness:3", "readiness:5"]);
    runners.beginCheck!("readiness:0");
    runners.beginCheck!("readiness:1");
    runners.beginCheck!("agent:0");
    expect(begun).toEqual(["readiness:3", "readiness:5", "agent:0"]);
  });
});

// ---- the worker's comparison, end to end on a real repository

const COMMAND: ProjectCommand = { cwd: ".", executable: "pytest", args: [], timeoutSeconds: 60 };
const cleanup: string[] = [];
afterEach(async () => { await Promise.all(cleanup.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

async function compare(start: Record<string, string>, candidate: Record<string, string | null>, options: ReportingRunnerOptions & { structured?: boolean; plan?: ProjectCommand[]; testIndex?: number; installed?: (phase: "head" | "B" | "C" | "BH") => InstalledNames | Promise<InstalledNames>; originalCode?: (repositories: OriginalCodeRepository[]) => ReturnType<typeof gitOriginalCode> } = {}): Promise<{ proof: TestProof; runner: ReportingRunner; overlays: string[][] }> {
  const made = await repositoryWithCandidate(start, candidate);
  cleanup.push(made.directory);
  const runner = reportingRunner(made.directory, options);
  const plan = options.plan ?? [COMMAND];
  const testIndex = options.testIndex ?? 0;
  const head = options.structured === false ? undefined : [await headRowOf(runner, plan[testIndex]!, `readiness:${String(testIndex)}`)];
  const overlays: string[][] = [];
  // Which side the runners are on now: the candidate's, or the original code's inside a run (by what is laid over it: nothing is C, the tests B, the tests and a build file BH).
  let phase: "head" | "B" | "C" | "BH" = "head";
  const originalCode = (repositories: OriginalCodeRepository[]) => {
    overlays.push([...(repositories[0]!.overlay ?? [])]);
    const inner = (options.originalCode ?? gitOriginalCode)(repositories);
    const overlay = repositories[0]!.overlay ?? [];
    const here = overlay.length === 0 ? "C" as const : overlay.some((path) => !path.startsWith("tests/")) ? "BH" as const : "B" as const;
    return { run: async <R>(work: () => Promise<R>): Promise<R> => { phase = here; try { return await inner.run(work); } finally { phase = "head"; } } };
  };
  const newEntries: CheckEntry[] = plan.map((_, index) => (index === testIndex ? passedEntry(`readiness:${String(index)}`, "pytest") : { ...passedEntry(`readiness:${String(index)}`, "lint"), output: "clean" }));
  const reporting: CheckRunners = options.structured === false ? withoutReports(runner) : runner;
  const runners: CheckRunners = options.installed === undefined ? reporting : { ...reporting, installedNames: async () => options.installed!(phase) };
  const proof = await runTestProof({
    plan: { source: "project", readiness: plan, projectBefore: plan.map(() => "unknown" as const) }, newEntries, runners, originalCode,
    repositories: [{ repositoryId: "app", directory: made.directory, startCommit: made.startCommit, candidateTreeSha: made.candidateTreeSha }],
    candidateDigest: "d".repeat(64), rootPath: made.directory, signal: new AbortController().signal, budgetMs: 120_000, ...(head === undefined ? {} : { headReports: head }),
  });
  return { proof, runner, overlays };
}
const testItems = (proof: TestProof) => proof.items.filter((item) => item.granularity === "test").map((item) => [item.test, item.verdict, item.reason]);
const SPEC = (lines: string[]) => `${lines.join("\n")}\n`;

describe("end to end: B, then C and BH only when needed", () => {
  it("a changed function and its test: the report shows the test ran on the old code and failed (failed_on_old), no control run", async () => {
    const { proof, runner } = await compare({ "src/feature.txt": "sum = a - b\n" }, { "src/feature.txt": "sum = a + b\n", "tests/test_feature.spec.txt": SPEC(['test adds: src/feature.txt has "a + b"']) });
    expect(testItems(proof)).toEqual([["tests/test_feature.spec.txt::adds", "proves_change", "failed_on_old"]]);
    // The head run (the clean round's), then B. No C.
    expect(runner.runs()).toBe(2);
  });

  it("a new module and its test: it cannot load on the old code, the old code's own tests pass (C), so it needs the change to load", async () => {
    const { proof, runner, overlays } = await compare({ "src/app.txt": "app\n", "tests/test_app.spec.txt": SPEC(['test runs: src/app.txt has "app"']) },
      { "src/feature.txt": "sum = a + b\n", "tests/test_feature.spec.txt": SPEC(["requires: src/feature.txt", 'test adds: src/feature.txt has "a + b"']) });
    expect(testItems(proof)).toEqual([["tests/test_feature.spec.txt::adds", "proves_change", "needs_change_to_load"]]);
    expect(runner.runs()).toBe(3);
    // B laid the change's test file over the old code; C showed the old code as it was.
    expect(overlays).toEqual([["tests/test_feature.spec.txt"], []]);
  });

  it("the old code's own tests do not build here: couldn't check (old_code_does_not_build), never a credit", async () => {
    // The old code's own test needs a file only the change adds (the change fixes the build), and the new test cannot load there either.
    const { proof } = await compare({ "src/app.txt": "app\n", "tests/test_app.spec.txt": SPEC(["requires: src/gone.txt", 'test runs: src/app.txt has "app"']) },
      { "src/gone.txt": "back\n", "src/feature.txt": "x\n", "tests/test_feature.spec.txt": SPEC(["requires: src/feature.txt", 'test adds: src/feature.txt has "x"']) });
    expect(testItems(proof)).toEqual([["tests/test_feature.spec.txt::adds", "could_not_run_on_old", "old_code_does_not_build"]]);
  });

  it("Gradle-like: the test classes do not compile on the old code and the runner writes no report there; the old code's own tests pass: needs_change_to_load", async () => {
    const { proof } = await compare({ "src/main/Calc.txt": "class Calc\n", "src/test/java/CalcTest.txt": SPEC(['test exists: src/main/Calc.txt has "Calc"']) },
      { "src/main/Calc.txt": "class Calc { isPalindrome }\n", "src/test/java/PalTest.txt": SPEC(["requires: src/main/Pal.txt", 'test palindrome: src/main/Calc.txt has "isPalindrome"']), "src/main/Pal.txt": "pal\n" }, { noReportOnLoadError: true });
    expect(testItems(proof)).toEqual([["src/test/java/PalTest.txt::palindrome", "proves_change", "needs_change_to_load"]]);
  });

  it("no report at all (cargo): a compile error read from the text needs the control, then reads needs_change_to_load per check", async () => {
    const { proof } = await compare({ "src/lib.txt": "fn a\n" }, { "src/lib.txt": "fn a\nfn add\n", "src/add.txt": "add\n", "tests/test_add.spec.txt": SPEC(["requires: src/add.txt", 'test adds: src/lib.txt has "fn add"']) },
      { noReport: true, loadText: "error[E0425]: cannot find function `add` in this scope\nerror: could not compile `lib` due to 1 previous error" });
    expect(proof.items).toEqual([expect.objectContaining({ granularity: "check", verdict: "proves_change", reason: "needs_change_to_load" })]);
  });

  it("no report and words no pattern knows: unrecognized, never upgraded (the coding run's sandbox until it moves to the clean round, P5)", async () => {
    const { proof, runner } = await compare({ "src/feature.txt": "sum = a - b\n" }, { "src/feature.txt": "sum = a + b\n", "tests/test_feature.spec.txt": SPEC(['test adds: src/feature.txt has "a + b"']) }, { structured: false, failText: "odd" });
    expect(proof.items).toEqual([expect.objectContaining({ granularity: "check", verdict: "could_not_run_on_old", reason: "unrecognized_failure_on_old" })]);
    expect(runner.runs()).toBe(1);
  });

  // Probe: a test that fails on the old code for an unrelated reason (a new helper it imports).
  describe("PROBE a test that fails on the old code only because a new helper it imports is not there", () => {
    const helperTest = (helper: string) => ({ [helper]: "fake clock\n", "tests/test_feature.spec.txt": SPEC([`requires: ${helper}`, 'test runs: src/app.txt has "app"']) });
    it("a helper on the test-path list or a test-support path is laid over the old code with the test: the test passes there, does not prove", async () => {
      for (const helper of ["tests/helpers/clock.txt", "src/testing/clock.txt", "conftest.py"]) {
        const { proof, overlays } = await compare({ "src/app.txt": "app\n" }, helperTest(helper));
        expect(testItems(proof), helper).toEqual([["tests/test_feature.spec.txt::runs", "does_not_prove", "passed_on_old"]]);
        expect(overlays[0], helper).toContain(helper);
      }
    });
    it("a helper anywhere else reads as the change's code ('fails without the change'), and is never Proven without the reviewer, who is told to fail a test whose only tie to the change is a helper", async () => {
      const { proof } = await compare({ "src/app.txt": "app\n" }, helperTest("src/lib/clock.txt"));
      const item = proof.items.find((entry) => entry.granularity === "test")!;
      expect([item.verdict, item.reason]).toEqual(["proves_change", "needs_change_to_load"]);
      const input: TestRequirementInput = {
        claims: [{ claimId: "c1", text: "The total is computed", visual: false }], checkProves: { "readiness:0": ["c1"] }, checkResults: [{ checkId: "readiness:0", status: "PASS" }],
        proofItems: [{ checkId: "readiness:0", verdict: item.verdict, reason: item.reason }], weakening: [], changedTests: [], changedSources: [], reviews: {},
      };
      expect(testRequirementProofOf(input)[0]).toMatchObject({ result: "could_not_check", reason: "review_not_asked" });
      const failedReview = { ran: true as const, verdict: { checks: { pass: true, reason: "ok" }, failsForRightReason: { pass: false, reason: "fails only because the new helper is missing" }, real: { pass: true, reason: "ok" } } };
      expect(testRequirementProofOf({ ...input, reviews: { "check:readiness:0#claim:c1": failedReview } })[0]).toMatchObject({ result: "checked_not_proven", reason: "review_failed" });
    });
  });

  // Probe: a test deleted on head.
  it("PROBE a test deleted on head: no item names it, and deleting an old test never turns a passing new test into a credit", async () => {
    const { proof, overlays } = await compare({ "src/app.txt": "app\n", "tests/test_old.spec.txt": SPEC(['test guards: src/app.txt has "app"']) },
      { "tests/test_old.spec.txt": null, "tests/test_feature.spec.txt": SPEC(['test runs: src/app.txt has "app"']) });
    expect(testItems(proof)).toEqual([["tests/test_feature.spec.txt::runs", "does_not_prove", "passed_on_old"]]);
    expect(JSON.stringify(proof.items)).not.toContain("test_old");
    expect(overlays[0]).toEqual(expect.arrayContaining(["tests/test_old.spec.txt", "tests/test_feature.spec.txt"]));
    expect(proof.changedTests).toEqual({ added: 1, changed: 0, deleted: 1 });
  });

  // Probe: skipped on old (end to end).
  it("PROBE a test skipped on the old code: not a credit", async () => {
    const { proof } = await compare({ "src/app.txt": "app\n", "tests/test_feature.spec.txt": SPEC(["skip adds"]) }, { "src/app.txt": "app v2\n", "tests/test_feature.spec.txt": SPEC(['test adds: src/app.txt has "v2"']) },
      { forge: (run, report) => (run === 2 && report.state === "read" ? { ...report, tests: report.tests.map((test) => (test.id.endsWith("::adds") ? { ...test, status: "skipped" as const } : test)) } : report) });
    expect(testItems(proof)).toEqual([["tests/test_feature.spec.txt::adds", "could_not_run_on_old", "test_missing_on_old"]]);
  });

  // Probe: flaky (end to end). An old test flakes in B while the new test's file cannot load: the absent new test is not credited, and no control is spent on it.
  it("PROBE flaky: an old test that fails only in B keeps the new test from reading needs_change_to_load", async () => {
    const { proof, runner } = await compare({ "src/app.txt": "app\n", "tests/test_old.spec.txt": SPEC(['test steady: src/app.txt has "app"']) },
      { "src/feature.txt": "f\n", "tests/test_feature.spec.txt": SPEC(["requires: src/feature.txt", 'test adds: src/feature.txt has "f"']) }, { flaky: (run) => (run === 2 ? ["tests/test_old.spec.txt::steady"] : []) });
    expect(testItems(proof)).toEqual([["tests/test_feature.spec.txt::adds", "could_not_run_on_old", "unrecognized_failure_on_old"]]);
    expect(runner.runs()).toBe(2);
  });

  // Probe: a report faked by test code.
  describe("PROBE a report faked by test code", () => {
    const start = { "src/feature.txt": "sum = a + b\n" };
    const candidate = { "tests/test_feature.spec.txt": SPEC(['test adds: src/feature.txt has "a + b"']) };
    it("a report that says the test failed while the run exited 0 disagrees with the exit code: no report (P2 drops it), and the exit code reads passed_on_old", async () => {
      const { proof } = await compare(start, candidate, { forge: (run, report, exitCode) => (run === 2 && exitCode === 0 ? { state: "none", reason: "disagrees_with_exit" } : report) });
      expect(proof.items).toEqual([expect.objectContaining({ granularity: "check", verdict: "does_not_prove", reason: "passed_on_old" })]);
    });
    it("a report on the old code with head's very bytes is not the old code's report", async () => {
      let headReport: unknown;
      const { proof } = await compare(start, candidate, { forge: (run, report) => { if (run === 1) headReport = report; return run === 2 ? headReport as typeof report : report; } });
      expect(proof.items.every((item) => item.granularity === "check")).toBe(true);
      expect(proof.items[0]).toMatchObject({ verdict: "does_not_prove", reason: "passed_on_old" });
    });
  });

  describe("the build-file guard, end to end", () => {
    const start = { "src/app.txt": "app\n", "package.json": '{ "dependencies": {} }\n' };
    it("a test that fails on the old code only because the change added its test library: BH (old source + new build files) shows it passes there: does not prove", async () => {
      const { proof, runner, overlays } = await compare(start, { "package.json": '{ "devDependencies": { "testlib": "1" } }\n', "tests/test_feature.spec.txt": SPEC(["requires: dep:testlib", 'test runs: src/app.txt has "app"']) });
      expect(testItems(proof)).toEqual([["tests/test_feature.spec.txt::runs", "does_not_prove", "passed_on_old"]]);
      expect(runner.runs()).toBe(4);
      expect(overlays).toEqual([["tests/test_feature.spec.txt"], [], ["tests/test_feature.spec.txt", "package.json"]]);
    });
    it("BH: the test loads with the new build files and fails on the old source: failed_on_old", async () => {
      const { proof } = await compare(start, { "src/app.txt": "app v2\n", "package.json": '{ "devDependencies": { "testlib": "1" } }\n', "tests/test_feature.spec.txt": SPEC(["requires: dep:testlib", 'test adds: src/app.txt has "v2"']) });
      expect(testItems(proof)).toEqual([["tests/test_feature.spec.txt::adds", "proves_change", "failed_on_old"]]);
    });
    it("BH: it still cannot load (it needs the change's code too): needs_change_to_load", async () => {
      const { proof } = await compare(start, { "src/feature.txt": "f\n", "package.json": '{ "devDependencies": { "testlib": "1" } }\n', "tests/test_feature.spec.txt": SPEC(["requires: dep:testlib", "requires: src/feature.txt", 'test adds: src/feature.txt has "f"']) });
      expect(testItems(proof)).toEqual([["tests/test_feature.spec.txt::adds", "proves_change", "needs_change_to_load"]]);
    });
    it("BH could not be made: never a credit", async () => {
      let runs = 0;
      const third = (repositories: OriginalCodeRepository[]) => { const real = gitOriginalCode(repositories); return { run: async <R>(work: () => Promise<R>): Promise<R> => { runs += 1; if (runs === 3) throw new Error("no third copy"); return real.run(work); } }; };
      const { proof } = await compare(start, { "package.json": '{ "devDependencies": { "testlib": "1" } }\n', "tests/test_feature.spec.txt": SPEC(["requires: dep:testlib", 'test runs: src/app.txt has "app"']) }, { originalCode: third });
      expect(testItems(proof)).toEqual([["tests/test_feature.spec.txt::runs", "could_not_run_on_old", "test_missing_on_old"]]);
    });
  });

  describe("REVIEW end to end: an absent new test that something else explains", () => {
    const start = { "src/app.txt": "app\n", "tests/test_old.spec.txt": SPEC(['test steady: src/app.txt has "app"']) };
    const candidate = { "src/feature.txt": "f\n", "tests/test_feature.spec.txt": SPEC(["requires: src/feature.txt", 'test adds: src/feature.txt has "f"']) };
    it("an old test that ERRORED in B (not only one that failed) keeps the absent new test from needs_change_to_load", async () => {
      const { proof } = await compare(start, candidate, { forge: (run, report) => (run === 2 && report.state === "read" ? { ...report, tests: report.tests.map((test) => (test.id.endsWith("::steady") ? { ...test, status: "error" as const } : test)) } : report) });
      expect(testItems(proof)).toEqual([["tests/test_feature.spec.txt::adds", "could_not_run_on_old", "unrecognized_failure_on_old"]]);
    });
    it("a stop at the first failure: another new test RAN and failed, so the absent one was never reached (it did not fail to load)", async () => {
      const two = { "src/app.txt": "app v2\n", "src/feature.txt": "f\n", "tests/test_a.spec.txt": SPEC(['test bumps: src/app.txt has "v2"']), "tests/test_feature.spec.txt": SPEC(["requires: src/feature.txt", 'test adds: src/feature.txt has "f"']) };
      // B's runner stopped after test_a's failure: the new file's load error is not in its report at all.
      const { proof } = await compare(start, two, { forge: (run, report) => (run === 2 && report.state === "read" ? { ...report, tests: report.tests.filter((test) => test.id !== "tests/test_feature.spec.txt") } : report) });
      expect(testItems(proof)).toEqual(expect.arrayContaining([["tests/test_a.spec.txt::bumps", "proves_change", "failed_on_old"], ["tests/test_feature.spec.txt::adds", "could_not_run_on_old", "unrecognized_failure_on_old"]]));
    });
    it("a change of tests alone (no code, no build file): a test that flakes in B is never a credit", async () => {
      const { proof } = await compare({ "src/app.txt": "app\n" }, { "tests/test_feature.spec.txt": SPEC(['test runs: src/app.txt has "app"']) }, { flaky: (run) => (run === 2 ? ["tests/test_feature.spec.txt::runs"] : []) });
      expect(testItems(proof)).toEqual([["tests/test_feature.spec.txt::runs", "could_not_run_on_old", "unrecognized_failure_on_old"]]);
    });
  });

  it("a sub-plan run on the old code names the check it is (the second check of the plan here, not readiness:0)", async () => {
    const lint: ProjectCommand = { cwd: ".", executable: "ruff", args: ["check"], timeoutSeconds: 60 };
    const { runner } = await compare({ "src/feature.txt": "sum = a - b\n" }, { "src/feature.txt": "sum = a + b\n", "tests/test_feature.spec.txt": SPEC(['test adds: src/feature.txt has "a + b"']) }, { plan: [lint, COMMAND], testIndex: 1 });
    expect(runner.begun).toEqual(["readiness:1"]);
  });

  it("the new reason has words a person reads", () => {
    expect(TEST_REQUIREMENT_WORDS.test_old_code_does_not_build).toMatch(/^Couldn't check: /u);
  });
});

// ---- Deep check 1227: a test counts as failed before only when both sides had the same test tools

describe("a credit from B stands only when BH (the original code with the change's build files) fails too", () => {
  const credited = facts(failed(read({ [T]: "failed" })), { buildChanged: true, sourceChanged: true, control: C_PASSED });
  const bh = (tests: Parameters<typeof failed>[0]): SideRun => failed(tests, "assertion_failed_on_old");

  it("no BH: never a credit, for the check and for each test (cases A, B, D and E)", () => {
    expect(decideTest(credited, T)).toEqual({ verdict: "could_not_run_on_old", reason: "unrecognized_failure_on_old" });
    expect(decideCheck(credited).verdict).not.toBe("proves_change");
    expect(needsHeadBuild(credited)).toBe(true);
  });

  it("BH passes the test (the tool the change added was the only reason it failed): passes without the change, no credit", () => {
    const withTools = { ...credited, headBuild: passed(read({ [T]: "passed" })) };
    expect(decideTest(withTools, T)).toEqual({ verdict: "does_not_prove", reason: "passed_on_old" });
    expect(decideCheck({ ...credited, newTests: undefined, headBuild: passed() }).verdict).not.toBe("proves_change");
  });

  it("BH fails the test too (the code is the difference): the credit stands; a test BH did not even load is the older needs-the-change-to-load reading (same tools, so it stands); BH that ran no per-test report and passed is no credit", () => {
    expect(decideTest({ ...credited, headBuild: bh(read({ [T]: "failed" })) }, T)).toEqual({ verdict: "proves_change", reason: "failed_on_old" });
    expect(decideTest({ ...credited, headBuild: bh(read({ "tests/other.py::x": "failed" })) }, T).verdict).toBe("proves_change");
    expect(decideTest({ ...credited, headBuild: passed({ kind: "none" }) }, T).verdict).not.toBe("proves_change");
  });

  it("the whole check's credit (no per-test report) is confirmed by BH the same way: BH passes it, or is missing, and nothing is credited", () => {
    const check = facts(failed({ kind: "none" }, "assertion_failed_on_old"), { newTests: undefined, buildChanged: true, sourceChanged: true, control: C_PASSED });
    expect(needsHeadBuild(check)).toBe(true);
    expect(decideCheck(check).verdict).not.toBe("proves_change");
    expect(decideCheck({ ...check, headBuild: passed() })).toEqual({ verdict: "does_not_prove", reason: "passed_on_old" });
    expect(decideCheck({ ...check, headBuild: failed({ kind: "none" }, "assertion_failed_on_old") }).verdict).toBe("proves_change");
    // No build file changed: B alone, as before.
    expect(decideCheck({ ...check, buildChanged: false }).verdict).toBe("proves_change");
  });

  it("with no build file changed, or no code changed, B's reading is untouched and BH is not asked", () => {
    const noBuild = facts(failed(read({ [T]: "failed" })), { buildChanged: false, sourceChanged: true, control: C_PASSED });
    expect(decideTest(noBuild, T)).toEqual({ verdict: "proves_change", reason: "failed_on_old" });
    expect(needsHeadBuild(noBuild)).toBe(false);
    const noCode = facts(failed(read({ [T]: "failed" })), { buildChanged: true, sourceChanged: false, control: C_PASSED });
    expect(needsHeadBuild(noCode)).toBe(false);
  });

  it("a test B did not credit is not touched by the guard, and one test's credit does not carry another's", () => {
    const other = "tests/test_feature.spec.txt::other";
    const two = facts(failed(read({ [T]: "failed", [other]: "passed" })), { newTests: [T, other], buildChanged: true, sourceChanged: true, control: C_PASSED, headBuild: bh(read({ [T]: "failed", [other]: "passed" })) });
    expect(decideTest(two, T).verdict).toBe("proves_change");
    expect(decideTest(two, other).verdict).not.toBe("proves_change");
  });
});

describe("every requirements file the reader accepts, and every tox -r target, is a build file", () => {
  it("test requirements files by name and folder, and the files the stacks and the runner settings own", () => {
    for (const path of ["requirements.txt", "requirements-dev.txt", "requirements-test.txt", "requirements_test.txt", "test-requirements.txt", "dev-requirements.txt", "requirements/test.txt", "requirements/tests.txt", "svc/requirements/dev.txt", "svc/requirements-ci.txt", "tox.ini", "pyproject.toml", "uv.lock", "setup.cfg", "noxfile.py"]) expect(isBuildFile(path), path).toBe(true);
    for (const path of ["notes/requirements.md", "requirements/readme.md", "src/requirement.txt", "docs/requirements-notes.rst"]) expect(isBuildFile(path), path).toBe(false);
  });

  it("changedTestFiles: a file tox.ini includes with -r (any name, in any folder) is a build file of the change, not its code", async () => {
    const made = await repositoryWithCandidate(
      { "tox.ini": "[testenv]\ndeps =\n    -r ci/deps.in\ncommands = pytest\n", "ci/deps.in": "pytest\n", "src/mod.py": "x = 1\n" },
      { "ci/deps.in": "pytest\nfreezegun\n", "src/mod.py": "x = 2\n", "tests/test_a.py": "def test_a():\n    pass\n" },
    );
    cleanup.push(made.directory);
    const changed = await changedTestFiles({ directory: made.directory, startCommit: made.startCommit, candidateTreeSha: made.candidateTreeSha });
    expect(changed.build).toEqual(["ci/deps.in"]);
    expect(changed.sources).toEqual(["src/mod.py"]);
    // Before the drift fix this asserted that `ci/deps.in` with no tox.ini naming it was the project's own code (build: []). A dependency list by its NAME (reqs, deps, dependencies, constraints, .txt or .in) is a build file whether or not tox.ini names it, so the guard run decides; a file of another name is still the project's own code.
    const plain = await repositoryWithCandidate({ "ci/deps.in": "pytest\n", "ci/tools.in": "pytest\n", "src/mod.py": "x = 1\n" }, { "ci/deps.in": "pytest\nfreezegun\n", "ci/tools.in": "pytest\nfreezegun\n", "src/mod.py": "x = 2\n" });
    cleanup.push(plain.directory);
    const byName = await changedTestFiles({ directory: plain.directory, startCommit: plain.startCommit, candidateTreeSha: plain.candidateTreeSha });
    expect(byName.build).toEqual(["ci/deps.in"]);
    expect(byName.sources).toEqual(["ci/tools.in", "src/mod.py"]);
  });

  it("dependency lists by name (reqs, deps, dependencies, constraints; .txt and .in) are build files; other files of those words are not", () => {
    for (const path of ["reqs/base.txt", "reqs/dev.in", "deps/runtime.txt", "deps.txt", "ci-deps.txt", "ci/deps.in", "constraints.txt", "constraints-3.11.txt", "dependencies.txt", "dependencies/prod.txt", "svc/reqs.in", "requirements.in", "requirements-dev.in", "base_reqs.txt", "svc/deps/base.in"]) expect(isBuildFile(path), path).toBe(true);
    for (const path of ["deps.py", "src/deps/helpers.py", "docs/deps.md", "reqs/readme.md", "src/dependency.txt", "reqs.json", "tools.in", "src/constraint.txt", "depsolve.txt", "notes/preqs.md"]) expect(isBuildFile(path), path).toBe(false);
  });
});

describe("installed package names: the side that gave the credit must have every package the candidate has", () => {
  const names = (...list: string[]): InstalledNames => ({ state: "read", names: list });
  const UNREADABLE: InstalledNames = { state: "unreadable" };
  const credited = (over: Partial<CheckFacts>): CheckFacts => facts(failed(read({ [T]: "failed" })), { buildChanged: true, sourceChanged: false, control: C_PASSED, ...over });
  const lists = (head: InstalledNames, base: InstalledNames, more: { headBuild?: InstalledNames; mayAlterTools?: boolean } = {}): CheckFacts["installed"] => ({ head, base, mayAlterTools: true, ...more });
  const MISSING = { verdict: "could_not_run_on_old", reason: "unrecognized_failure_on_old" };
  const CREDIT = { verdict: "proves_change", reason: "failed_on_old" };

  it("a package the candidate has and the original code's side lacks: no credit for the test, none for the check (cases N, N2, N3, T1 to T5), with a build file changed or not", () => {
    const f = credited({ installed: lists(names("freezegun", "pytest"), names("pytest")) });
    expect(decideTest(f, T)).toEqual(MISSING);
    const check = (installed: CheckFacts["installed"]): CheckFacts => facts(failed({ kind: "none" }, "assertion_failed_on_old"), { newTests: undefined, buildChanged: false, sourceChanged: true, control: C_PASSED, installed });
    expect(decideCheck(check(undefined)).verdict).toBe("proves_change");
    expect(decideCheck(check(lists(names("freezegun", "pytest"), names("pytest")))).verdict).toBe("could_not_run_on_old");
    // A file Rovara does not know for a build file (so no guard run, and with a code file changed): the lists alone decide (case T2c).
    const unknownFile = facts(failed(read({ [T]: "failed" })), { buildChanged: false, sourceChanged: true, control: C_PASSED, installed: lists(names("freezegun", "pytest"), names("pytest")) });
    expect(decideTest(unknownFile, T)).toEqual(MISSING);
    expect(decideCheck(unknownFile).verdict).not.toBe("proves_change");
    // A "needs the change to load" credit is no better: the test could not load for want of the package.
    const absent = facts(failed(read({ "tests/test_old.spec.txt::still": "passed", "tests/test_feature.spec.txt": "error" })), { buildChanged: true, sourceChanged: false, control: C_PASSED, installed: lists(names("a", "b"), names("a")) });
    expect(decideTest(absent, T).verdict).not.toBe("proves_change");
  });

  it("the same packages, or a candidate with fewer, or a different version (names only): the credit stands", () => {
    expect(decideTest(credited({ installed: lists(names("pytest"), names("pytest")) }), T)).toEqual({ verdict: "proves_change", reason: "failed_on_old" });
    expect(decideTest(credited({ installed: lists(names("pytest"), names("freezegun", "pytest")) }), T)).toEqual({ verdict: "proves_change", reason: "failed_on_old" });
    expect(decideTest(credited({}), T)).toEqual({ verdict: "proves_change", reason: "failed_on_old" });
  });

  it("onlyCode (drift): two readable lists are not compared when only code files changed; an unreadable list still credits nothing; with a build file changed the lists are compared as before", () => {
    // Before the drift fix this test was X2 and asserted that with no build file changed and a code file changed a package at ANOTHER VERSION (the same names) refused the credit (`compareVersions`); that comparison is removed, because an unpinned dependency released between the two fetches made an honest change lose its credit.
    const unknownFile = (head: InstalledNames, base: InstalledNames, onlyCode: boolean | undefined) => facts(failed(read({ [T]: "failed" })), { buildChanged: false, sourceChanged: true, control: C_PASSED, installed: { head, base, mayAlterTools: true, ...(onlyCode === undefined ? {} : { onlyCode }) } });
    // Names that drifted (head has a package B does not, B has one head does not): read as before without onlyCode, ignored with it.
    expect(decideTest(unknownFile(names("a", "b"), names("a"), undefined), T)).toEqual(MISSING);
    expect(decideTest(unknownFile(names("a", "b"), names("a"), false), T)).toEqual(MISSING);
    expect(decideTest(unknownFile(names("a", "b"), names("a"), true), T)).toEqual(CREDIT);
    expect(decideTest(unknownFile(names("a"), names("a", "z"), true), T)).toEqual(CREDIT);
    expect(decideCheck(facts(failed({ kind: "none" }, "assertion_failed_on_old"), { newTests: undefined, buildChanged: false, sourceChanged: true, control: C_PASSED, installed: { head: names("a", "b"), base: names("a"), mayAlterTools: true, onlyCode: true } })).verdict).toBe("proves_change");
    // An unreadable list on either side still credits nothing, onlyCode or not.
    expect(decideTest(unknownFile(UNREADABLE, names("a"), true), T)).toEqual(MISSING);
    expect(decideTest(unknownFile(names("a"), UNREADABLE, true), T)).toEqual(MISSING);
  });

  it("a list that cannot be read credits nothing when the change could have altered the packages, and changes nothing when it could not", () => {
    for (const [head, base] of [[UNREADABLE, names("pytest")], [names("pytest"), UNREADABLE], [UNREADABLE, UNREADABLE]] as const) {
      expect(decideTest(credited({ installed: lists(head, base) }), T).verdict).toBe("could_not_run_on_old");
      expect(decideTest(credited({ installed: lists(head, base, { mayAlterTools: false }), buildChanged: false, sourceChanged: true }), T)).toEqual(CREDIT);
    }
  });

  it("with a code file changed the guard run's list is the one that counts (the change adds a runtime package with the code that uses it: BH has it too)", () => {
    const guarded = (head: InstalledNames, base: InstalledNames, headBuild: InstalledNames | undefined) => credited({ sourceChanged: true, headBuild: failed(read({ [T]: "failed" }), "assertion_failed_on_old"), installed: lists(head, base, headBuild === undefined ? {} : { headBuild }) });
    // B lacks the runtime package, BH has it: B's failure is the code's and BH confirms it: the credit stands.
    expect(decideTest(guarded(names("pytest", "requests"), names("pytest"), names("pytest", "requests")), T)).toEqual(CREDIT);
    const whole = (headBuild: InstalledNames): CheckFacts => facts(failed({ kind: "none" }, "assertion_failed_on_old"), { newTests: undefined, buildChanged: true, sourceChanged: true, control: C_PASSED, headBuild: failed({ kind: "none" }, "assertion_failed_on_old"), installed: lists(names("pytest", "requests"), names("pytest"), { headBuild }) });
    expect(decideCheck(whole(names("pytest", "requests"))).verdict).toBe("proves_change");
    expect(decideCheck(whole(names("pytest"))).verdict).toBe("could_not_run_on_old");
    // BH lacks it (the guard run was not made with the change's build files): never a credit.
    expect(decideTest(guarded(names("pytest", "requests"), names("pytest"), names("pytest")), T)).toEqual(MISSING);
    // BH's own list unreadable.
    expect(decideTest(guarded(names("pytest"), names("pytest"), UNREADABLE), T).verdict).toBe("could_not_run_on_old");
    // No guard-run list at all (a runner that keeps none): as before.
    expect(decideTest(guarded(names("pytest"), names("pytest"), undefined), T)).toEqual(CREDIT);
  });

  it("BH read in B's place (every B reading was could not run): its list is the base list", () => {
    const run = failed(read({ [T]: "failed" }), "assertion_failed_on_old");
    const asBase = headBuildAsBase(credited({ sourceChanged: true, installed: lists(names("a", "b"), names("a"), { headBuild: names("a", "b") }) }), run, [T]);
    expect(asBase.installed).toEqual({ head: names("a", "b"), base: names("a", "b"), mayAlterTools: true });
    expect(headBuildAsBase(credited({ sourceChanged: true, installed: lists(names("a"), names("a")) }), run, [T]).installed?.base).toEqual(UNREADABLE);
    expect(headBuildAsBase(credited({ sourceChanged: true }), run, [T]).installed).toBeUndefined();
  });
});

describe("installed package names, end to end through runTestProof", () => {
  const names = (...list: string[]): InstalledNames => ({ state: "read", names: list });
  const lists = (byPhase: Partial<Record<"head" | "B" | "C" | "BH", InstalledNames | "throws">>) => (phase: "head" | "B" | "C" | "BH"): InstalledNames => {
    const found = byPhase[phase] ?? names("pytest");
    if (found === "throws") throw new Error("the list could not be read");
    return found;
  };
  const start = { "src/app.txt": "app\n", "tests/test_old.spec.txt": SPEC(['test steady: src/app.txt has "app"']) };
  // A code change, a test that fails on the old code, and a file Rovara does not know for a build file (so no guard run is made).
  const unknownFile = { "src/app.txt": "app v2\n", "ci/extra.txt": "freezegun\n", "tests/test_feature.spec.txt": SPEC(['test adds: src/app.txt has "v2"']) };
  const PROVES = [["tests/test_feature.spec.txt::adds", "proves_change", "failed_on_old"]];
  const NOT = [["tests/test_feature.spec.txt::adds", "could_not_run_on_old", "unrecognized_failure_on_old"]];

  it("the same packages on both sides: the credit stands; runners that keep no list: as before", async () => {
    expect(testItems((await compare(start, unknownFile, { installed: lists({}) })).proof)).toEqual(PROVES);
    expect(testItems((await compare(start, unknownFile)).proof)).toEqual(PROVES);
  });

  it("a package the candidate has and the original code's side lacks (a file no reader knows brought it): no credit, with code changed too (T2c)", async () => {
    expect(testItems((await compare(start, unknownFile, { installed: lists({ head: names("freezegun", "pytest"), B: names("pytest") }) })).proof)).toEqual(NOT);
  });

  it("a list that cannot be read (the runners throw, on either side) is never a silent pass when the change touched code", async () => {
    expect(testItems((await compare(start, unknownFile, { installed: lists({ B: "throws" }) })).proof)).toEqual(NOT);
    expect(testItems((await compare(start, unknownFile, { installed: lists({ head: "throws" }) })).proof)).toEqual(NOT);
  });

  describe("a build file and code changed together (the guard run is made)", () => {
    const withLibrary = { "src/app.txt": "app v2\n", "package.json": '{ "dependencies": { "requests": "1" } }\n', "tests/test_feature.spec.txt": SPEC(['test adds: src/app.txt has "v2"']) };
    const base = { ...start, "package.json": '{ "dependencies": {} }\n' };
    it("honest work: a RUNTIME dependency added with the code that uses it. B lacks it, the guard run has it too, and the test fails on the old code: the credit stands", async () => {
      const { proof, runner } = await compare(base, withLibrary, { installed: lists({ head: names("pytest", "requests"), B: names("pytest"), BH: names("pytest", "requests") }) });
      expect(testItems(proof)).toEqual(PROVES);
      expect(runner.runs()).toBeGreaterThanOrEqual(3);
    });
    it("the guard run lacks it as well as B (it was not made with the change's build files): never a credit", async () => {
      expect(testItems((await compare(base, withLibrary, { installed: lists({ head: names("pytest", "requests"), B: names("pytest"), BH: names("pytest") }) })).proof)).toEqual(NOT);
    });
    it("the guard run's own list cannot be read: never a credit", async () => {
      expect(testItems((await compare(base, withLibrary, { installed: lists({ head: names("pytest", "requests"), BH: "throws" }) })).proof)).toEqual(NOT);
    });
  });
});

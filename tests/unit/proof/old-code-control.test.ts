// B1 (DEEP-CHECK-1215 cluster C, step 1): the control run's command, planned from the change's test identity. Only words that select a test file the change ADDED are dropped, and only for a known test runner.
import { describe, expect, it } from "vitest";
import type { ProjectCommand } from "@agentx/contracts";
import { controlCommandOf } from "../../../packages/worker/src/verification/old-code-control.js";
import { FAILED_ON_OLD, LOAD_FAILURE_ON_OLD, NEEDS_CHANGE_TO_LOAD, UNRECOGNIZED_ON_OLD, decideCheck, needsControl, type CheckFacts, type SideRun } from "../../../packages/worker/src/verification/fails-without-change.js";

const command = (executable: string, ...args: string[]): ProjectCommand => ({ cwd: "repo/fx", executable, args, timeoutSeconds: 600 });

describe("controlCommandOf", () => {
  it.each([
    ["go, a new test file by path (L1)", command("go", "test", "./sliceutil/chunk_test.go", "./sliceutil/sliceutil.go"), "go-test", ["sliceutil/chunk_test.go"], ["test", "./sliceutil/sliceutil.go"]],
    ["pytest, a new test file (X5)", command("poetry", "run", "pytest", "-q", "tests/test_median.py"), "pytest", ["tests/test_median.py"], ["run", "pytest", "-q"]],
    ["pytest, a node id in a new file", command("pytest", "tests/test_new.py::test_a", "tests/test_old.py"), "pytest", ["tests/test_new.py"], ["tests/test_old.py"]],
    ["node --test, a new file", command("node", "--test", "test/b.test.js"), "node-test", ["test/b.test.js"], ["--test"]],
    ["npm test -- a new file", command("npm", "test", "--", "test/b.test.js"), "node-test", ["test/b.test.js"], ["test"]],
    ["cargo --test of a new integration test (X3)", command("cargo", "test", "--test", "truncate"), "cargo-test", ["tests/truncate.rs"], ["test"]],
    ["cargo --test=name", command("cargo", "test", "--test=truncate", "--", "--nocapture"), "cargo-test", ["tests/truncate.rs"], ["test", "--", "--nocapture"]],
    ["gradle --tests of a new class (X1)", command("./gradlew", "--console=plain", "test", "--tests", "demo.StringsTest"), "gradle-test", ["src/test/java/demo/StringsTest.java"], ["--console=plain", "test"]],
    ["gradle --tests of a method of a new class", command("./gradlew", "test", "--tests", "demo.StringsTest.capitalize", "--tests", "demo.OldTest"), "gradle-test", ["src/test/java/demo/StringsTest.java"], ["test", "--tests", "demo.OldTest"]],
    ["maven -Dtest of a new class (X2)", command("./mvnw", "-B", "test", "-Dtest=CalcTest"), "maven-surefire", ["src/test/java/demo/CalcTest.java"], ["-B", "test"]],
    // Review of #2236: with no Go file left, C runs the dropped file's package, not the module root's.
    ["go, a lone new x_test file by path", command("go", "test", "-v", "./wordutil/words_ext_test.go"), "go-test", ["wordutil/words_ext_test.go"], ["test", "-v", "./wordutil"]],
    ["go, a lone new test file at the root", command("go", "test", "new_test.go"), "go-test", ["new_test.go"], ["test", "."]],
    ["maven -Dtest with an old class kept", command("mvn", "test", "-Dtest=CalcTest#gcd,OldTest"), "maven-surefire", ["src/test/java/demo/CalcTest.java"], ["test", "-Dtest=OldTest"]],
    // A test runner with a default suite keeps C without the new file.
    ["rails test of a new file", command("bin/rails", "test", "test/new_test.rb"), "minitest", ["test/new_test.rb"], ["test"]],
  ] as const)("%s", (_name, check, runner, added, args) => {
    expect(controlCommandOf(check, runner, added)).toEqual({ ...check, args });
  });

  it.each([
    ["no runner row (python script)", command("python3", "tests/test_new.py"), undefined, ["tests/test_new.py"]],
    ["a changed (not added) file", command("pytest", "tests/test_old.py"), "pytest", ["tests/test_new.py"]],
    ["a name filter only", command("node", "--test", "--test-name-pattern=slugify"), "node-test", ["test/slug.test.js"]],
    ["go -run of a new test name", command("go", "test", "-run", "TestChunk", "./sliceutil/"), "go-test", ["sliceutil/chunk_test.go"]],
    ["a gradle wildcard", command("gradle", "test", "--tests", "*StringsTest"), "gradle-test", ["src/test/java/demo/StringsTest.java"]],
    ["a cargo target the change did not add", command("cargo", "test", "--test", "old"), "cargo-test", ["tests/new.rs"]],
    ["nothing added", command("pytest", "tests/test_new.py"), "pytest", []],
    ["a word that only ends like an added path", command("pytest", "test_new.py"), "pytest", ["tests/test_new.py"]],
    // Combine review (P4 x B1): ruby with its only script dropped would run nothing (it reads stdin and exits 0).
    ["ruby, the only script is the new test", command("ruby", "-Itest", "-Ilib", "test/new_test.rb"), "minitest", ["test/new_test.rb"]],
    ["bundle exec ruby, the only script is the new test", command("bundle", "exec", "ruby", "-Itest", "test/new_test.rb"), "minitest", ["test/new_test.rb"]],
  ] as const)("keeps the check's command: %s", (_name, check, runner, added) => {
    expect(controlCommandOf(check, runner, added)).toBeUndefined();
  });

  it("never drops an option, even one spelled like an added file", () => {
    expect(controlCommandOf(command("pytest", "-q", "tests/test_new.py"), "pytest", ["-q", "tests/test_new.py"])).toEqual({ ...command("pytest", "-q", "tests/test_new.py"), args: ["-q"] });
  });
});

// ---- the rule's structured readings (fails-without-change.ts), as facts

const UNREAD = { verdict: "could_not_run_on_old", reason: "unrecognized_failure_on_old" } as const;
const NEW_CODE = { verdict: "proves_change", reason: "new_code_missing_on_old" } as const;
const ASSERTION = { verdict: "proves_change", reason: "assertion_failed_on_old" } as const;
const base = (extra: Partial<SideRun> = {}): SideRun => ({ after: "failed", exitCode: 1, text: UNREAD, tests: { kind: "none" }, ...extra });
const facts = (side: SideRun, extra: Partial<CheckFacts> = {}): CheckFacts => ({ base: side, newTests: undefined, buildChanged: false, sourceChanged: true, ...extra });
const PASSED_C = { after: "passed" as const, exitCode: 0, passedTests: new Set(["test::old works"]) };

describe("structured readings with no error text", () => {
  it("no test ran (a file or package that did not load): needs the change to load once C passed; C unknown keeps the text's reading", () => {
    expect(needsControl(facts(base({ noTestRan: true })))).toBe(true);
    expect(decideCheck(facts(base({ noTestRan: true }), { control: PASSED_C }))).toEqual(NEEDS_CHANGE_TO_LOAD);
    expect(decideCheck(facts(base({ noTestRan: true })))).toEqual(UNREAD);
  });

  it("the text's missing new code still comes first, so a changed build file with no control never credits", () => {
    expect(decideCheck(facts(base({ noTestRan: true, text: NEW_CODE }), { buildChanged: true }))).toEqual(LOAD_FAILURE_ON_OLD);
  });

  it("tests that ran and failed: proof only when every one is a NEW test (head passed it, the old code's run does not have it)", () => {
    const ran = (failed: string[], extra: Partial<CheckFacts> = {}) => facts(base({ failedTests: failed }), { control: PASSED_C, testFilesOnlyAdded: true, headPassed: new Set(["test::old works", "test::new works"]), ...extra });
    expect(decideCheck(ran(["test::new works"]))).toEqual(FAILED_ON_OLD);
    expect(decideCheck(ran(["test::new works", "test::old works"]))).toEqual(UNRECOGNIZED_ON_OLD);
    expect(decideCheck(ran(["test::new works"], { testFilesOnlyAdded: false }))).toEqual(UNRECOGNIZED_ON_OLD);
    expect(decideCheck(ran(["test::new works"], { control: undefined }))).toEqual(UNRECOGNIZED_ON_OLD);
  });

  it("an old test that failed in B and passed in C is a flake, whatever the text says (corpus node-adv-flaky-old-test)", () => {
    const flaky = facts(base({ text: ASSERTION, failedTests: ["test::old works"] }), { control: PASSED_C, testFilesOnlyAdded: true });
    expect(decideCheck(flaky)).toEqual(UNRECOGNIZED_ON_OLD);
    expect(decideCheck({ ...flaky, testFilesOnlyAdded: false })).toEqual(ASSERTION);
  });
});

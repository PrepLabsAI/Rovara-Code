// Three owner-approved proof-rule fixes from PROVEN-RATE-ANALYSIS-1214 (N6 cell W8, N5 cell S2, N4 cells W10 and X1). Trust-critical: each case that must NOT read Proven (or "fails without the change") is pinned beside the
// case the fix opens, so a false Proven stays at 0:
//   N6  test-review.ts            a later assertion of the same test counts when the old code lacks the parent feature; never one about a DIFFERENT requirement.
//   N5  changed-code-exception.ts an exception the old code raised in a non-test file the change touched reads failed_on_old (with a control that passed); never the test's own import, setup or harness, never an unchanged
//       file or a library frame.
//   N4  test-requirement-proof.ts a "stays the same" requirement is shown only by tests that passed before and after; never by a test that failed or could not load on the old code, never by a weakened or removed test.
import { rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TEST_REQUIREMENT_WORDS, testRequirementProofOf, testReviewKeyForRequirement, type ProjectCommand, type TestRequirementInput, type TestRequirementItem } from "../../../packages/contracts/src/index.js";
import type { TestReviewOutcome } from "../../../packages/contracts/src/test-review-verdict.js";
import { DEPENDENT_ASSERTION_RULES, testReviewPrompt } from "../../../packages/broker/src/core/build-step/test-review.js";
import { exceptionFromChangedCode, exceptionSites, frameInChanged } from "../../../packages/worker/src/verification/changed-code-exception.js";
import { decideCheck, needsControl, type CheckFacts, type SideRun } from "../../../packages/worker/src/verification/fails-without-change.js";
import { changedTestFiles, failureVerdict, runTestProof } from "../../../packages/worker/src/verification/test-proof.js";
import type { CheckRunners } from "../../../packages/worker/src/verification/checks.js";
import { passedEntry, repositoryWithCandidate } from "../../support/test-proof-fixture.js";

const cleanup: string[] = [];
afterEach(async () => { await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

// ---- N6: the reviewer prompt for a dependent assertion (cell W8)

describe("N6: a later assertion of the same test, when the old code lacks the parent feature (W8)", () => {
  const W8 = { id: "1.1", text: "After deletion, the item can no longer be fetched (404)." };
  const prompt = testReviewPrompt({ requirements: [W8], testDiff: "+def test_delete():\n+    assert client.delete('/items/1').status_code == 204\n+    assert client.get('/items/1').status_code == 404", results: { candidate: "passed", original: { verdict: "proves_change", reason: "assertion_failed_on_old" } } }, "B");

  it("the prompt tells the reviewer that a later assertion pinning THIS requirement's result counts when the feature is new (W8: the 204 fails first on the old code)", () => {
    for (const line of DEPENDENT_ASSERTION_RULES) expect(prompt).toContain(line);
    expect(prompt).toMatch(/assertion LATER in that SAME test counts as failing for the right reason if it pins THIS requirement's own specific result/u);
    // Placed under question 2, right after the assertion_failed_on_old line it eases, and before the data.
    const at = prompt.indexOf("assertion_failed_on_old: pass only if the assertion that failed is about the requirement.");
    expect(at).toBeGreaterThan(prompt.indexOf("2. failsForRightReason"));
    expect(prompt.indexOf(DEPENDENT_ASSERTION_RULES[0])).toBeGreaterThan(at);
    expect(prompt.indexOf(DEPENDENT_ASSERTION_RULES[0])).toBeLessThan(prompt.indexOf("3. real"));
    expect(prompt.indexOf(DEPENDENT_ASSERTION_RULES[0])).toBeLessThan(prompt.indexOf("--- BEGIN UNTRUSTED DATA"));
  });

  // ADVERSARIAL (false Proven): the easing must never let a later assertion about another requirement, in another test, or after an earlier step that failed for another reason count.
  it("a later assertion about a DIFFERENT requirement, in another test, or after a step that failed for another reason never counts", () => {
    const never = DEPENDENT_ASSERTION_RULES[1];
    expect(never).toMatch(/never counts when/u);
    expect(never).toMatch(/about a different requirement than this one/u);
    expect(never).toMatch(/sits in another test/u);
    expect(never).toMatch(/only repeats the earlier step's check/u);
    expect(never).toMatch(/the feature already exists on the old code and the earlier step failed for another reason/u);
    // Review 1214: the requirement itself must be a result of the new feature, never a behaviour the old code already shows another way.
    expect(DEPENDENT_ASSERTION_RULES[0]).toMatch(/The requirement must itself be a result of that new feature/u);
    expect(never).toMatch(/the requirement is a behaviour the old code already shows another way/u);
    // Review 1214: a whole-check exception reading names no test, and a keep row's edited existing test fails the review whatever its reason.
    expect(prompt).toMatch(/does not say which of the check's tests raised, so pass only if THIS test runs the changed code/u);
    expect(prompt).toMatch(/edits an existing test of this behaviour so it expects a different result than before \(whatever that test's reason\), the behaviour changed: fail/u);
    // Only question 2 is eased: question 1 still asks the test to check THIS requirement, and the strict line it eases is kept as it was.
    expect(prompt).toContain("1. checks: does the test really check what THIS requirement asks");
    expect(prompt).toContain("   - assertion_failed_on_old: pass only if the assertion that failed is about the requirement.");
  });
});

// ---- N5: an exception from changed code on the old run (cell S2)

/** What pytest prints (long tracebacks, `-q`) for S2's test on the old code: startup runs `init_db()`, and the old `app/main.py` raises because DATABASE_URL is unset. */
const S2_OLD = [
  "F                                                                        [100%]",
  "=================================== FAILURES ===================================",
  "____________________ test_health_ok_with_database_url_unset ____________________",
  "",
  "monkeypatch = <_pytest.monkeypatch.MonkeyPatch object at 0x7f>",
  "",
  "    def test_health_ok_with_database_url_unset(monkeypatch):",
  '        monkeypatch.delenv("DATABASE_URL", raising=False)',
  ">       with TestClient(app) as client:",
  "",
  "tests/test_health.py:8: ",
  "_ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ ",
  ".venv/lib/python3.11/site-packages/starlette/testclient.py:695: in __enter__",
  "    portal.call(self.wait_startup)",
  "app/main.py:23: in lifespan",
  "    init_db()",
  "app/main.py:17: in init_db",
  "    with connect() as conn:",
  "_ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ _ ",
  "",
  "    def connect() -> psycopg.Connection:",
  '        url = os.environ.get("DATABASE_URL")',
  "        if not url:",
  '>           raise RuntimeError("DATABASE_URL is not set")',
  "E           RuntimeError: DATABASE_URL is not set",
  "",
  "app/main.py:13: RuntimeError",
  "=========================== short test summary info ============================",
  "FAILED tests/test_health.py::test_health_ok_with_database_url_unset - RuntimeError: DATABASE_URL is not set",
  "1 failed in 0.41s",
].join("\n");
/** The same test with the database unreachable: the exception is raised inside psycopg (a library), called from the changed file. */
const S2_LIBRARY = S2_OLD.replace("app/main.py:13: RuntimeError", ".venv/lib/python3.11/site-packages/psycopg/connection.py:119: OperationalError").replaceAll("RuntimeError: DATABASE_URL is not set", "psycopg.OperationalError: connection refused");
const CHANGED = ["app/main.py"];

describe("N5: reading the exception", () => {
  it("S2: the exception's innermost frame is in app/main.py, a file the change touched: it reads as the test failing on the old code", () => {
    expect(exceptionSites(S2_OLD)).toEqual(["app/main.py"]);
    expect(exceptionFromChangedCode(S2_OLD, CHANGED)).toBe(true);
    expect(failureVerdict(S2_OLD, undefined, undefined, CHANGED)).toEqual({ verdict: "proves_change", reason: "failed_on_old" });
    // Without the change's files the reading is today's.
    expect(failureVerdict(S2_OLD)).toEqual({ verdict: "could_not_run_on_old", reason: "unrecognized_failure_on_old" });
  });

  it("Python's own traceback and pytest's --tb=line read the same; a check run from a sub-folder or an absolute path still matches at a folder boundary", () => {
    const native = ["Traceback (most recent call last):", '  File "/w/tests/test_health.py", line 8, in test_ok', "    with TestClient(app):", '  File "/w/app/main.py", line 13, in connect', '    raise RuntimeError("x")', "RuntimeError: x"].join("\n");
    expect(exceptionFromChangedCode(native, CHANGED)).toBe(true);
    expect(exceptionFromChangedCode("/w/repo/app/main.py:13: RuntimeError: DATABASE_URL is not set\n1 failed", CHANGED)).toBe(true);
    expect(frameInChanged("backend/app/main.py", ["app/main.py"])).toBe(true);
    expect(frameInChanged("app/main.py", ["backend/app/main.py"])).toBe(true);
    // Not at a folder boundary, or a bare name: never.
    expect(frameInChanged("/w/myapp/main.py", ["app/main.py"])).toBe(false);
    expect(frameInChanged("main.py", ["backend/app/main.py"])).toBe(false);
  });

  it("a JS stack reads its first frame: in the changed file it counts", () => {
    const js = ["Error: DATABASE_URL is not set", "    at connect (/w/src/db.js:13:11)", "    at Object.<anonymous> (/w/test/health.test.js:8:5)"].join("\n");
    expect(exceptionFromChangedCode(js, ["src/db.js"])).toBe(true);
    expect(exceptionFromChangedCode(["Error: x", " ❯ connect src/db.js:13:11", " ❯ test/health.test.js:8:5"].join("\n"), ["src/db.js"])).toBe(true);
  });

  // ADVERSARIAL (false Proven): the new test's own import or setup.
  it("an exception from the new test's own import, collection or setup never counts", () => {
    const imported = S2_OLD.replace("E           RuntimeError: DATABASE_URL is not set", "E           ModuleNotFoundError: No module named 'app.health'").replace("app/main.py:13: RuntimeError", "app/main.py:13: ModuleNotFoundError");
    expect(failureVerdict(imported, undefined, undefined, CHANGED)).toEqual({ verdict: "could_not_run_on_old", reason: "load_failure_on_old" });
    const collected = `==================================== ERRORS ====================================\n_____ ERROR collecting tests/test_health.py _____\napp/main.py:13: in <module>\n    raise RuntimeError("x")\nE   RuntimeError: x\napp/main.py:13: RuntimeError`;
    expect(failureVerdict(collected, undefined, undefined, CHANGED).reason).toBe("load_failure_on_old");
    const setup = S2_OLD.replace("____________________ test_health_ok_with_database_url_unset ____________________", "_____ ERROR at setup of test_health_ok_with_database_url_unset _____").replace("FAILED tests/test_health.py::", "ERROR tests/test_health.py::");
    expect(exceptionFromChangedCode(setup, CHANGED)).toBe(false);
    expect(failureVerdict(setup, undefined, undefined, CHANGED).reason).toBe("unrecognized_failure_on_old");
    expect(exceptionFromChangedCode(S2_OLD.replace("1 failed in 0.41s", "E       fixture 'client' not found"), CHANGED)).toBe(false);
    const unittestSetUp = ["Traceback (most recent call last):", '  File "/w/tests/test_x.py", line 5, in setUp', "    connect()", '  File "/w/app/main.py", line 13, in connect', '    raise RuntimeError("x")', "RuntimeError: x"].join("\n");
    expect(exceptionFromChangedCode(unittestSetUp, CHANGED)).toBe(false);
    expect(exceptionFromChangedCode(['Error: x', '    at connect (/w/src/db.js:13:11)', '  "before each" hook for "answers"'].join("\n"), ["src/db.js"])).toBe(false);
  });

  // ADVERSARIAL (false Proven): an exception raised outside the change's non-test files.
  it("an exception raised in an unchanged file, in a library (even when changed code called it), or in the test file itself never counts", () => {
    expect(exceptionFromChangedCode(S2_OLD, ["app/routes.py"])).toBe(false);
    expect(exceptionFromChangedCode(S2_OLD.replace("app/main.py:13: RuntimeError", "app/db.py:13: RuntimeError"), CHANGED)).toBe(false);
    expect(exceptionFromChangedCode(S2_LIBRARY, CHANGED)).toBe(false);
    expect(failureVerdict(S2_LIBRARY, undefined, undefined, CHANGED).reason).toBe("unrecognized_failure_on_old");
    // The test's own file is never one of the change's non-test files (the caller passes only code files), so a raise there never matches.
    expect(exceptionFromChangedCode(S2_OLD.replace("app/main.py:13: RuntimeError", "tests/test_health.py:8: RuntimeError"), CHANGED)).toBe(false);
    // A JS stack whose innermost frame names no file (node internals, <anonymous>) is not placed in the changed file, even when the next frame is.
    expect(exceptionFromChangedCode(["Error: ENOENT", "    at node:internal/fs/promises:1:1", "    at connect (/w/src/db.js:13:11)"].join("\n"), ["src/db.js"])).toBe(false);
    expect(exceptionFromChangedCode(["Error: x", "    at new Promise (<anonymous>)", "    at connect (/w/src/db.js:13:11)"].join("\n"), ["src/db.js"])).toBe(false);
    expect(exceptionFromChangedCode("Error: x\n    at connect (/w/node_modules/pg/lib/client.js:13:11)", ["node_modules/pg/lib/client.js"])).toBe(false);
  });

  it("every exception must be placed in the change's files: a second failure elsewhere, or a failure with no frame, keeps it unclear", () => {
    const two = `${S2_OLD}\n${S2_LIBRARY}`;
    expect(exceptionFromChangedCode(two, CHANGED)).toBe(false);
    const unplaced = `${S2_OLD}\nFAILED tests/test_health.py::test_other - RuntimeError: x`;
    expect(exceptionFromChangedCode(unplaced, CHANGED)).toBe(false);
    expect(exceptionFromChangedCode("Something exited 1 for no stated reason", CHANGED)).toBe(false);
    // A warning in the changed file never stands in for the failure's own frame.
    const frozen = S2_OLD.replace("app/main.py:13: RuntimeError", "<frozen importlib._bootstrap>:241: RuntimeError");
    expect(exceptionFromChangedCode(`${frozen}\n=== warnings summary ===\napp/main.py:5: DeprecationWarning: old call`, CHANGED)).toBe(false);
    expect(exceptionFromChangedCode(S2_OLD, [])).toBe(false);
  });
});

// ADVERSARIAL (review 1214): a failure with no frame of its own is never covered by a frame elsewhere in the output (a chained exception, a logged or printed traceback).
describe("N5: each failure needs its own frame in the change's files", () => {
  const SUMMARY = "=========================== short test summary info ============================";
  it("pytest: a second failure with no frame is not covered by the first one's chained exception", () => {
    const out = ["___ test_a ___", "app/main.py:13: RuntimeError", "", "The above exception was the direct cause of the following exception:", "", "app/main.py:20: ValueError", "___ test_b ___", "flaky env", SUMMARY,
      "FAILED tests/test_x.py::test_a - ValueError", "FAILED tests/test_x.py::test_b - flaky env"].join("\n");
    expect(exceptionFromChangedCode(out, CHANGED)).toBe(false);
  });

  it("pytest: a traceback in the captured log or a printed fake one is text, never the failure's frame", () => {
    const logged = ["___ test_b ___", "boom", "------------------------------ Captured log call -------------------------------", "ERROR app:main.py:9 failed", "Traceback (most recent call last):",
      '  File "app/main.py", line 9, in run', "    x()", "RuntimeError: x", SUMMARY, "FAILED tests/test_x.py::test_b - boom"].join("\n");
    expect(exceptionFromChangedCode(logged, CHANGED)).toBe(false);
    expect(exceptionFromChangedCode(logged.replace("ERROR app:main.py:9 failed", "").replace("Captured log call", "Captured stdout call"), CHANGED)).toBe(false);
    // S2 itself with a captured log after its own frame still reads.
    const s2Logged = S2_OLD.replace("app/main.py:13: RuntimeError", ["app/main.py:13: RuntimeError", "------------------------------ Captured log call -------------------------------", "INFO app:main.py:3 starting"].join("\n"));
    expect(exceptionFromChangedCode(s2Logged, CHANGED)).toBe(true);
  });

  it("unittest: every ERROR/FAIL block needs its own frame; a block that has one in the changed file reads", () => {
    const rule = "=".repeat(70);
    const dash = "-".repeat(70);
    const errorBlock = [rule, "ERROR: test_a (tests.test_x.T)", dash, "Traceback (most recent call last):", '  File "/w/tests/test_x.py", line 8, in test_a', "    run()", '  File "/w/app/main.py", line 9, in run', "    x()", "RuntimeError: x", ""];
    expect(exceptionFromChangedCode([...errorBlock, dash, "Ran 1 test in 0.001s", "", "FAILED (errors=1)"].join("\n"), CHANGED)).toBe(true);
    expect(exceptionFromChangedCode([...errorBlock, rule, "FAIL: test_b (tests.test_x.T)", dash, "something odd", "", dash, "Ran 2 tests in 0.001s"].join("\n"), CHANGED)).toBe(false);
  });

  it("vitest: a stack the code logged does not stand in for a failure with none (a timeout)", () => {
    const out = ["stderr | tests/a.test.js > works", "Error: connection refused", "    at connect (/repo/src/db.js:13:11)", "    at tests/a.test.js:5:3", "",
      "⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯", "", " FAIL  tests/a.test.js > works", "Error: Test timed out in 5000ms.", "⎯⎯⎯⎯⎯⎯⎯[1/1]⎯", "", " Test Files  1 failed (1)"].join("\n");
    expect(exceptionFromChangedCode(out, ["src/db.js"])).toBe(false);
    expect(exceptionFromChangedCode(out.replace("Error: Test timed out in 5000ms.", "Error: DATABASE_URL is not set\n ❯ connect src/db.js:13:11\n ❯ tests/a.test.js:8:5"), ["src/db.js"])).toBe(true);
  });
});

describe("N5: the rule credits the exception only with a control that passed", () => {
  const EXCEPTION: SideRun = { after: "failed", exitCode: 1, text: { verdict: "proves_change", reason: "failed_on_old" }, tests: { kind: "none" } };
  const facts = (over: Partial<CheckFacts> = {}): CheckFacts => ({ base: EXCEPTION, newTests: undefined, buildChanged: false, sourceChanged: true, ...over });

  it("the control (old code, old tests) passed: failed_on_old", () => {
    expect(needsControl(facts())).toBe(true);
    expect(decideCheck(facts({ control: { after: "passed", exitCode: 0 } }))).toEqual({ verdict: "proves_change", reason: "failed_on_old" });
  });

  // ADVERSARIAL: an old suite that already fails, or a control that could not run, is no proof.
  it("the control failed: the old code's own tests fail here (couldn't check); the control could not run: today's reading, unclear", () => {
    expect(decideCheck(facts({ control: { after: "failed", exitCode: 1, ranAndFailed: true } }))).toEqual({ verdict: "could_not_run_on_old", reason: "old_code_does_not_build" });
    expect(decideCheck(facts())).toEqual({ verdict: "could_not_run_on_old", reason: "unrecognized_failure_on_old" });
    expect(decideCheck(facts({ control: { after: "timed_out", exitCode: null } }))).toEqual({ verdict: "could_not_run_on_old", reason: "unrecognized_failure_on_old" });
    expect(decideCheck(facts({ control: { after: "failed", exitCode: 4 } }))).toEqual({ verdict: "could_not_run_on_old", reason: "unrecognized_failure_on_old" });
    // No code file changed: the old side holds head's very files, so its failure is never the change's.
    expect(decideCheck(facts({ sourceChanged: false, control: { after: "passed", exitCode: 0 } })).verdict).not.toBe("proves_change");
  });
});

describe("N5: the worker's comparison end to end (a real repository through the in-place swap)", () => {
  const COMMAND: ProjectCommand = { cwd: ".", executable: "pytest", args: ["-q"], timeoutSeconds: 60 };
  /** A pytest stand-in with no report: the new test raises in app/main.py on the old code (or in `raiseIn`); with no new test (the control) the old suite passes. */
  function runner(root: string, raiseIn = "app/main.py", control: "passes" | "fails" = "passes"): CheckRunners {
    return {
      async runProjectCommand() {
        const main = await readFile(join(root, "app/main.py"), "utf8");
        const hasNewTest = await readFile(join(root, "tests/test_health.py"), "utf8").then(() => true, () => false);
        if (!hasNewTest) return control === "passes" ? { exitCode: 0, timedOut: false, stdout: "1 passed in 0.1s\n", stderr: "" } : { exitCode: 1, timedOut: false, stdout: "FAILED tests/test_items.py::test_old - AssertionError\nE   assert 1 == 2\n", stderr: "" };
        if (main.includes("OLD")) return { exitCode: 1, timedOut: false, stdout: S2_OLD.replace("app/main.py:13: RuntimeError", `${raiseIn}:13: RuntimeError`), stderr: "" };
        return { exitCode: 0, timedOut: false, stdout: "2 passed in 0.1s\n", stderr: "" };
      },
      async runAgentCommand() { throw new Error("no agent commands"); },
    };
  }
  async function prove(raiseIn?: string, control?: "passes" | "fails") {
    const made = await repositoryWithCandidate({ "app/main.py": "OLD\n", "app/db.py": "db\n", "tests/test_items.py": "old test\n" }, { "app/main.py": "NEW\n", "tests/test_health.py": "new test\n" });
    cleanup.push(made.directory);
    return runTestProof({
      plan: { source: "project", readiness: [COMMAND], projectBefore: ["unknown"] }, newEntries: [passedEntry("readiness:0", "pytest -q")], runners: runner(made.directory, raiseIn, control),
      repositories: [{ repositoryId: "app", directory: made.directory, startCommit: made.startCommit, candidateTreeSha: made.candidateTreeSha }],
      candidateDigest: "a".repeat(64), rootPath: made.directory, signal: new AbortController().signal, budgetMs: 120_000,
    });
  }

  it("the change's non-test files are known to the comparison (deleted ones too; never a test, support or build file)", async () => {
    const made = await repositoryWithCandidate({ "app/main.py": "a\n", "app/gone.py": "g\n", "package.json": "{}\n" }, { "app/main.py": "b\n", "app/gone.py": null, "tests/test_x.py": "t\n", "tests/conftest.py": "c\n", "package.json": "{\"a\":1}\n" });
    cleanup.push(made.directory);
    expect((await changedTestFiles(made)).sources.sort()).toEqual(["app/gone.py", "app/main.py"]);
  });

  it("S2: the old code raised in the file the change touched and the old suite passes: the check reads failed_on_old", async () => {
    const proof = await prove();
    expect(proof.items).toEqual([expect.objectContaining({ checkId: "readiness:0", granularity: "check", verdict: "proves_change", reason: "failed_on_old" })]);
  });

  // ADVERSARIAL: the same failure from a file the change did not touch, or with an old suite that already fails.
  it("raised in an unchanged file, or with the old suite failing here: never failed_on_old", async () => {
    expect((await prove("app/db.py")).items[0]).toMatchObject({ verdict: "could_not_run_on_old", reason: "unrecognized_failure_on_old" });
    // The old suite fails here with no report to say a test of the old code ran: the control is unknown, so the reading stays today's (unclear), never a credit.
    expect((await prove(undefined, "fails")).items[0]).toMatchObject({ verdict: "could_not_run_on_old", reason: "unrecognized_failure_on_old" });
  });
});

// ---- N4: a requirement to keep reads the tests that passed before and after (cells W10, X1)

const answer = { pass: true, reason: "ok" };
const REVIEWED: TestReviewOutcome = { ran: true, verdict: { checks: answer, failsForRightReason: answer, real: answer } };
const KEEP = { claimId: "3", text: "Numbers inside the table range give the same results as before.", visual: false, keepsBehaviour: true };
const testItem = (test: string, verdict: TestRequirementItem["verdict"], reason: TestRequirementItem["reason"], checkId = "proposed-2"): TestRequirementItem => ({ checkId, verdict, reason, granularity: "test", test });
const checkItem = (verdict: TestRequirementItem["verdict"], reason: TestRequirementItem["reason"], checkId = "proposed-2"): TestRequirementItem => ({ checkId, verdict, reason, granularity: "check" });
function keepInput(over: Partial<TestRequirementInput> = {}): TestRequirementInput {
  return {
    claims: [KEEP], checkProves: { "proposed-2": ["3"] }, checkResults: [{ checkId: "proposed-2", status: "PASS" }], proofItems: [], weakening: [],
    changedTests: [{ path: "si_test.go", source: "func TestInRange(t *testing.T) {}" }], changedSources: ["si.go"], reviews: { [testReviewKeyForRequirement("proposed-2", "3")]: REVIEWED }, ...over,
  };
}
const keepVerdict = (over: Partial<TestRequirementInput> = {}) => testRequirementProofOf(keepInput(over))[0]!;

describe("N4: a requirement to keep behaviour", () => {
  it("W10: the check also runs the change's new out-of-range test (it failed on the old code); the existing in-range tests passed before and after: they are the proof, once reviewed", () => {
    const items = [testItem("example.com/si::TestInRange", "does_not_prove", "passed_on_old"), testItem("example.com/si::TestOutOfRange", "proves_change", "failed_on_old")];
    expect(keepVerdict({ proofItems: items })).toMatchObject({ result: "proven", reason: "test_unchanged_passes_both" });
    expect(keepVerdict({ proofItems: items, reviews: {} })).toMatchObject({ result: "could_not_check", reason: "review_not_asked" });
  });

  it("W10 as measured (one verdict for the whole check, which failed on the old code): it cannot show which tests passed there, so it is not shown unchanged, and no review is paid for", () => {
    expect(keepVerdict({ proofItems: [checkItem("proves_change", "assertion_failed_on_old")] })).toMatchObject({ result: "checked_not_proven", reason: "test_keep_not_shown" });
    expect(keepVerdict({ proofItems: [checkItem("proves_change", "assertion_failed_on_old")] }).review).toBeUndefined();
    // A whole check that passed on the old code with the change's tests in it: every test passed before and after (as before).
    expect(keepVerdict({ proofItems: [checkItem("does_not_prove", "passed_on_old")] })).toMatchObject({ result: "proven", reason: "test_unchanged_passes_both" });
  });

  // ADVERSARIAL (X1): existing tests in a class that does not compile on the old code read needs_change_to_load.
  it("X1: existing tests that could not load on the old code (needs_change_to_load) never prove behaviour unchanged", () => {
    const x1 = [testItem("demo/StringsTest::capitalizeFixesTheCase", "proves_change", "needs_change_to_load"), testItem("demo/StringsTest::reverseReversesTheCharacters", "proves_change", "needs_change_to_load")];
    expect(keepVerdict({ proofItems: x1 })).toMatchObject({ result: "checked_not_proven", reason: "test_keep_not_shown" });
    // Linked by name to the requirement: the same.
    expect(keepVerdict({ proofItems: x1, testLinks: { "3": ["demo/StringsTest::capitalizeFixesTheCase"] } })).toMatchObject({ result: "checked_not_proven", reason: "test_keep_not_shown" });
    // A test that failed on the old code is not "the same as before" either (the rule before N4 sent it to the review as "failed before, passes now").
    expect(keepVerdict({ proofItems: [testItem("si::TestInRange", "proves_change", "failed_on_old")] })).toMatchObject({ result: "checked_not_proven", reason: "test_keep_not_shown" });
    // Could not load for a reason the change did not add: as before.
    expect(keepVerdict({ proofItems: [testItem("si::TestInRange", "could_not_run_on_old", "load_failure_on_old")] })).toMatchObject({ result: "checked_not_proven", reason: "test_keep_needed_new_code" });
  });

  it("a test linked by name to the requirement must itself have passed before and after: another test passing beside it does not stand in", () => {
    const items = [testItem("si::TestInRange", "proves_change", "needs_change_to_load"), testItem("si::TestOther", "does_not_prove", "passed_on_old")];
    expect(keepVerdict({ proofItems: items, testLinks: { "3": ["si::TestInRange"] } })).toMatchObject({ result: "checked_not_proven", reason: "test_keep_not_shown" });
    expect(keepVerdict({ proofItems: items, testLinks: { "3": ["si::TestOther"] } })).toMatchObject({ result: "proven", reason: "test_unchanged_passes_both" });
  });

  // ADVERSARIAL: a weakened or removed existing test.
  it("a test the change removed, or a skip that rose among the untouched tests, blocks even with tests passing before and after", () => {
    const passing = [testItem("si::TestInRange", "does_not_prove", "passed_on_old")];
    expect(keepVerdict({ proofItems: passing, weakening: [{ checkId: "proposed-2", skippedBefore: 0, skippedAfter: 0, absentOnNewCount: 1 }] })).toMatchObject({ result: "checked_not_proven", reason: "test_weakened_existing" });
    expect(keepVerdict({ proofItems: passing, weakening: [{ checkId: "proposed-2", skippedBefore: 0, skippedAfter: 2, absentOnNewCount: 0 }] })).toMatchObject({ result: "checked_not_proven", reason: "test_weakened_existing" });
    // A test edited to check less passes before and after too: the review is told to fail it, and a failed review is never Proven.
    const weakened: TestReviewOutcome = { ran: true, verdict: { checks: answer, failsForRightReason: { pass: false, reason: "the change removed the in-range assert" }, real: answer } };
    expect(keepVerdict({ proofItems: passing, reviews: { [testReviewKeyForRequirement("proposed-2", "3")]: weakened } })).toMatchObject({ result: "checked_not_proven", reason: "review_failed" });
    const prompt = testReviewPrompt({ requirements: [{ id: "3", text: KEEP.text, keepsBehaviour: true }], testDiff: "-\tassert(x)\n", results: { candidate: "passed", original: { verdict: "does_not_prove", reason: "passed_on_old" } } }, "B");
    expect(prompt).toContain("fail it if the test diff edits that test so it checks less than before");
    expect(prompt).toContain("ONLY a test that passed on the old code can show the behaviour is unchanged");
  });

  it("only a requirement to keep reads this way: one that asks for something new is unchanged by N4", () => {
    const items = [testItem("si::TestInRange", "does_not_prove", "passed_on_old"), testItem("si::TestOutOfRange", "proves_change", "failed_on_old")];
    expect(keepVerdict({ claims: [{ ...KEEP, keepsBehaviour: false }], proofItems: items })).toMatchObject({ result: "checked_not_proven", reason: "test_passes_without_change" });
    expect(keepVerdict({ claims: [{ ...KEEP, text: "Numbers inside the range now also give a unit", keepsBehaviour: true }], proofItems: [testItem("si::TestOutOfRange", "proves_change", "failed_on_old")] })).toMatchObject({ result: "proven", reason: "test_failed_before_passes_now" });
    expect(TEST_REQUIREMENT_WORDS.test_keep_not_shown).toMatch(/^Not proven: /u);
  });
});

// Beta E2E 1215b (Code 73128a6ad), cells X3, X5, X9 and L1: every row of a NEW function read "Not proven: on the unchanged code the test could not load, so it did not show the requirement failing" (X3 0/6, X5 0/5, X9 0/4, L1 0/5; the
// oracles pass). Path: the planner guidance of #2211 (`NEW_BEHAVIOUR_CHECK_GUIDANCE`) now puts the new tests in a NEW test file that the check runs by its path (tests/truncate.rs, tests/test_median.py, wordutil/uniquewords_test.go,
// sliceutil/chunk_test.go). On the old code with the new test file laid over it (B) the file does not compile or import, because the function it tests is new. The control (C: the old code with its own tests) runs the same command,
// which names a file the old code does not have, so C fails having run nothing and says nothing. Per test, a control that says nothing read every new test "missing on the old code" (`test_missing_on_old`), even when B's own output
// names only code the change added (the reading the per-check rule already credits with no control: `new_code_missing_on_old`, which still needs the independent review). Rust's `use crate::name;` of a new function
// (E0432) was not read as a missing name at all. The outputs below are the runners' own shapes for the files and names of those PRs.
import { describe, expect, it } from "vitest";
import { PROOF_RULES_VERSION, testRequirementProofOf, testReviewKeyForRequirement, type PlanDocument, type TestProof } from "@agentx/contracts";
import type { TestReviewOutcome } from "../../../packages/contracts/src/test-review-verdict.js";
import { testRequirementInputOf, type ProofTableInput } from "../../../packages/broker/src/core/proof/proof-table.js";
import { decideCheck, decideTest, needsControl, type CheckFacts, type SideRun, type SideTests } from "../../../packages/worker/src/verification/fails-without-change.js";
import { addedCodeOf, namesOnlyNewCode } from "../../../packages/worker/src/verification/missing-new-code.js";
import { failureVerdict } from "../../../packages/worker/src/verification/test-proof.js";

const diff = (path: string, added: string[]) => [`diff --git a/${path} b/${path}`, "index 1111111..2222222 100644", `--- a/${path}`, `+++ b/${path}`, "@@ -0,0 +1 @@", ...added.map((line) => `+${line}`)].join("\n");

// What each change added to its code (the PRs' own non-test lines).
const X3_ADDED = addedCodeOf(diff("src/lib.rs", ["pub fn truncate(text: &str, max_chars: usize) -> String {", "    let mut out: String = text.chars().take(max_chars - 3).collect();"]));
const X5_ADDED = addedCodeOf([diff("src/fxpoetry/stats.py", ["def median(values: Sequence[float]) -> float:"]), diff("src/fxpoetry/__init__.py", ["from .stats import mean, median, variance"])].join("\n"));
const X9_ADDED = addedCodeOf(diff("wordutil/wordutil.go", ["func UniqueWords(text string) []string {", "\twords := []string{}"]));
const L1_ADDED = addedCodeOf(diff("sliceutil/sliceutil.go", ["func Chunk[T any](items []T, size int) ([][]T, error) {"]));

// B's output: the old code with the new test file laid over it.
const X3_B = `   Compiling fx-rust-small v0.1.0 (/w/repo/fx-rust-small)
error[E0432]: unresolved import \`fx_rust_small::truncate\`
 --> tests/truncate.rs:1:5
  |
1 | use fx_rust_small::truncate;
  |     ^^^^^^^^^^^^^^^^^^^^^^^ no \`truncate\` in the root

For more information about this error, try \`rustc --explain E0432\`.
error: could not compile \`fx-rust-small\` (test "truncate") due to 1 previous error`;
const X5_B = `==================================== ERRORS ====================================
____________________ ERROR collecting tests/test_median.py _____________________
ImportError while importing test module '/w/repo/fx-py-poetry/tests/test_median.py'.
Hint: make sure your test modules/packages have valid Python names.
Traceback:
/usr/lib/python3.12/importlib/__init__.py:90: in import_module
    return _bootstrap._gcd_import(name[level:], package, level)
tests/test_median.py:3: in <module>
    from fxpoetry import median
E   ImportError: cannot import name 'median' from 'fxpoetry' (/w/repo/fx-py-poetry/src/fxpoetry/__init__.py)
=========================== short test summary info ============================
ERROR tests/test_median.py
!!!!!!!!!!!!!!!!!!!! Interrupted: 1 error during collection !!!!!!!!!!!!!!!!!!!!
1 error in 0.09s`;
const X9_B = `# fx-go-newer/wordutil [fx-go-newer/wordutil.test]
wordutil/uniquewords_test.go:21:10: undefined: UniqueWords
FAIL	fx-go-newer/wordutil [build failed]
FAIL`;
const L1_B = `# fx-go-small/sliceutil [fx-go-small/sliceutil.test]
sliceutil/chunk_test.go:15:15: undefined: Chunk
sliceutil/chunk_test.go:27:16: undefined: Chunk
sliceutil/chunk_test.go:35:15: undefined: Chunk
sliceutil/chunk_test.go:47:12: undefined: Chunk
FAIL	fx-go-small/sliceutil [build failed]
FAIL`;

describe("E2E 1215b: B's output names only the new function", () => {
  it.each([["X3 Rust E0432 (use of a new function)", X3_B, X3_ADDED], ["X5 pytest ImportError", X5_B, X5_ADDED], ["X9 go undefined", X9_B, X9_ADDED], ["L1 go undefined", L1_B, L1_ADDED]] as const)("%s", (_name, output, added) => {
    expect(namesOnlyNewCode(output, added)).toBe(true);
    expect(failureVerdict(output, added)).toEqual({ verdict: "proves_change", reason: "new_code_missing_on_old" });
  });

  // ADVERSARIAL: an unresolved import of something nobody added (a crate the old code never had), or one beside another compile error, is no missing new code.
  it("a Rust unresolved import of a name the change did not add, or beside another compile error, proves nothing", () => {
    expect(namesOnlyNewCode(X3_B.replaceAll("truncate", "ghost"), X3_ADDED)).toBe(false);
    expect(namesOnlyNewCode(`${X3_B}\nerror[E0308]: mismatched types\n --> tests/truncate.rs:5:5`, X3_ADDED)).toBe(false);
    expect(failureVerdict(X3_B.replaceAll("truncate", "ghost"), X3_ADDED).reason).toBe("load_failure_on_old");
  });

  // ADVERSARIAL (review): rustc names a missing CRATE by itself (`unresolved import \`rand\``: the first segment it cannot resolve). A dependency is never code the change wrote, even when the change's own code uses it (its name is
  // then an added word that the old code never had), so a one-segment unresolved import is never a missing name.
  it("a Rust unresolved import of a crate (one segment: a dependency the change added and its code uses) proves nothing", () => {
    const added = addedCodeOf(diff("src/lib.rs", ["use rand::Rng;", "pub fn roll() -> u8 { rand::thread_rng().gen() }"]));
    const out = ["   Compiling fx-rust-small v0.1.0 (/w/repo/fx-rust-small)", "error[E0432]: unresolved import `rand`", " --> tests/roll.rs:1:5", "  |", "1 | use rand::Rng;", "  |     ^^^^ use of unresolved module or unlinked crate `rand`"].join("\n");
    expect(namesOnlyNewCode(out, added)).toBe(false);
    expect(failureVerdict(out, added).reason).not.toBe("new_code_missing_on_old");
    // Beside the new function's own unresolved import: still nothing.
    expect(namesOnlyNewCode(`${out}\nerror[E0432]: unresolved import \`fx_rust_small::roll\``, added)).toBe(false);
  });
});

// ---- the rule: the control said nothing because the check names the new test file

const text = (output: string, added: ReturnType<typeof addedCodeOf>): SideRun["text"] => failureVerdict(output, added);
const failed = (tests: SideTests, reading: SideRun["text"]): SideRun => ({ after: "failed", exitCode: 1, text: reading, tests });
/** C ran the same command on the old code with its own tests: it names the new test file, which is not there (pytest exit 4, `cargo test --test truncate` 101, `go test ./x_test.go` 1), so no test ran. */
const C_RAN_NOTHING = { after: "failed" as const, exitCode: 4 };
const C_PASSED = { after: "passed" as const, exitCode: 0 };
const C_FAILED = { after: "failed" as const, exitCode: 1, ranAndFailed: true };
const facts = (base: SideRun, newTests: string[] | undefined, over: Partial<CheckFacts> = {}): CheckFacts => ({ base, newTests, buildChanged: false, sourceChanged: true, ...over });

const X5_TESTS = ["tests/test_median.py::test_median_odd", "tests/test_median.py::test_median_even", "tests/test_median.py::test_median_empty_raises"];
// The clean round's report of B: the old tests ran and passed, the new file did not collect (its own error entry).
const X5_B_REPORT: SideTests = { kind: "read", statuses: new Map([["tests/test_stats.py::test_mean", "passed"], ["tests/test_median.py", "error"]]), complete: true, failedOutside: false };
const X9_TESTS = ["fx-go-newer/wordutil::TestUniqueWords"];

describe("E2E 1215b: per test, a control that ran nothing keeps B's reading of missing new code", () => {
  it("X5 (pytest, a new test file run by path): each new test reads 'failed on the old code because the new code is missing', not 'missing on the old code'", () => {
    const f = facts(failed(X5_B_REPORT, text(X5_B, X5_ADDED)), X5_TESTS, { control: C_RAN_NOTHING });
    expect(needsControl(f)).toBe(true);
    for (const id of X5_TESTS) expect(decideTest(f, id), id).toEqual({ verdict: "proves_change", reason: "new_code_missing_on_old" });
    // The same as the whole check already read with that control.
    expect(decideCheck(f)).toEqual({ verdict: "proves_change", reason: "new_code_missing_on_old" });
    // No control at all (it could not be run): the same.
    expect(decideTest(facts(failed(X5_B_REPORT, text(X5_B, X5_ADDED)), X5_TESTS), X5_TESTS[0]!).reason).toBe("new_code_missing_on_old");
  });

  it("X9 and L1 (go, a new _test.go file): the runner wrote no report on the old code (build failed): the same", () => {
    for (const [output, added] of [[X9_B, X9_ADDED], [L1_B, L1_ADDED]] as const) {
      const f = facts(failed({ kind: "not_written" }, text(output, added)), X9_TESTS, { control: C_RAN_NOTHING });
      expect(decideTest(f, X9_TESTS[0]!)).toEqual({ verdict: "proves_change", reason: "new_code_missing_on_old" });
    }
  });

  it("X3 (cargo test --test truncate, no per-test report): the whole check reads missing new code (it read 'could not load' before)", () => {
    expect(decideCheck(facts(failed({ kind: "none" }, text(X3_B, X3_ADDED)), undefined, { control: C_RAN_NOTHING }))).toEqual({ verdict: "proves_change", reason: "new_code_missing_on_old" });
  });

  // ADVERSARIAL (false Proven): only a failure that names nothing but code the change added is credited without a control; every other case keeps its reading.
  it("a load failure that is not the change's missing code (a package nobody installed) still reads missing on the old code", () => {
    const missingPackage = text("E   ModuleNotFoundError: No module named 'hypothesis'", X5_ADDED);
    expect(missingPackage.reason).toBe("load_failure_on_old");
    expect(decideTest(facts(failed(X5_B_REPORT, missingPackage), X5_TESTS, { control: C_RAN_NOTHING }), X5_TESTS[0]!)).toEqual({ verdict: "could_not_run_on_old", reason: "test_missing_on_old" });
  });

  it("an old suite that fails here, a flaky old test beside the new file, or a side with exactly head's files never credits", () => {
    const newCode = text(X5_B, X5_ADDED);
    expect(decideTest(facts(failed(X5_B_REPORT, newCode), X5_TESTS, { control: C_FAILED }), X5_TESTS[0]!).reason).toBe("old_code_does_not_build");
    const flaky: SideTests = { kind: "read", statuses: new Map([["tests/test_stats.py::test_mean", "failed"]]), complete: true, failedOutside: true };
    expect(decideTest(facts(failed(flaky, newCode), X5_TESTS, { control: C_RAN_NOTHING }), X5_TESTS[0]!).reason).toBe("unrecognized_failure_on_old");
    expect(decideTest(facts(failed(X5_B_REPORT, newCode), X5_TESTS, { control: C_RAN_NOTHING, sourceChanged: false }), X5_TESTS[0]!).verdict).not.toBe("proves_change");
    // A cut report (the new test may be past the cut) is not a load failure either.
    expect(decideTest(facts(failed({ ...X5_B_REPORT, complete: false }, newCode), X5_TESTS, { control: C_RAN_NOTHING }), X5_TESTS[0]!).reason).toBe("test_missing_on_old");
    // A build or dependency file changed and C said nothing: BH never ran, so the change's build file is not told apart from its code (the build-file guard): no credit.
    expect(decideTest(facts(failed(X5_B_REPORT, newCode), X5_TESTS, { control: C_RAN_NOTHING, buildChanged: true }), X5_TESTS[0]!).reason).toBe("test_missing_on_old");
    // With a control that passed, today's reading stands (needs the change to load).
    expect(decideTest(facts(failed(X5_B_REPORT, newCode), X5_TESTS, { control: C_PASSED }), X5_TESTS[0]!).reason).toBe("needs_change_to_load");
  });
});

// ADVERSARIAL (review of #2216): kotlinc names a missing PACKAGE segment as an unresolved reference. When the change adds a dependency (a build file) and its own code imports it, that segment is an added word the old code never
// had, so the text reads as missing new code. With no control, BH never runs and nothing tells the build file from the code: neither the whole check nor a test may credit it.
describe("review of #2216: a changed build file with no control never credits missing new code", () => {
  const added = addedCodeOf(diff("src/main/kotlin/fx/Json.kt", ["import com.google.gson.Gson", "fun toJson(value: Any): String = Gson().toJson(value)"]));
  const output = ["e: file:///w/repo/fx-kotlin/src/test/kotlin/fx/JsonTest.kt:3:12 Unresolved reference 'gson'.", "FAILURE: Build failed with an exception."].join("\n");
  const reading = text(output, added);

  it("the text alone reads the package segment as missing new code (why the guard is needed)", () => {
    expect(reading).toEqual({ verdict: "proves_change", reason: "new_code_missing_on_old" });
  });

  it("the whole check, with C unknown or not run, reads a load failure", () => {
    for (const control of [C_RAN_NOTHING, undefined]) {
      const value = decideCheck(facts(failed({ kind: "none" }, reading), undefined, { control, buildChanged: true }));
      expect(value).toEqual({ verdict: "could_not_run_on_old", reason: "load_failure_on_old" });
    }
    // Without the build file change the same output is still read as before (the 1215b cells).
    expect(decideCheck(facts(failed({ kind: "none" }, reading), undefined, { control: C_RAN_NOTHING })).reason).toBe("new_code_missing_on_old");
  });

  it("per test, with C unknown, reads missing on the old code", () => {
    const value = decideTest(facts(failed({ kind: "not_written" }, reading), ["fx.JsonTest.toJsonWritesFields"], { control: C_RAN_NOTHING, buildChanged: true }), "fx.JsonTest.toJsonWritesFields");
    expect(value).toEqual({ verdict: "could_not_run_on_old", reason: "test_missing_on_old" });
  });
});

// ---- the rows the card reads (the rule from the proof table's input)

const claim = (id: string, text: string) => ({ id, text });
// X5 1215b: the requirements of the new median function, one check that runs the new test file by its path (predicted to fail, as the guidance asks).
const X5 = {
  claims: [claim("1", "Users can call median on a list of numbers and get its middle value."), claim("2", "An empty list raises ValueError."), claim("3", "After median runs, the caller's list keeps its original order and contents.")],
  checks: {
    proposed: [
      { id: "proposed-1", label: "New median tests", command: { executable: "poetry", args: ["run", "pytest", "-q", "tests/test_median.py"], cwd: "repo/fx-py-poetry" } },
      { id: "proposed-2", label: "Existing tests", command: { executable: "poetry", args: ["run", "pytest", "-q", "tests/test_stats.py"], cwd: "repo/fx-py-poetry" } },
    ],
    proves: { "proposed-1": ["1", "2", "3"], "proposed-2": ["nc1"] },
    expectOnBase: { "proposed-1": "fail", "proposed-2": "pass" },
  },
  notChanging: ["mean and variance keep their behaviour."],
} as unknown as PlanDocument;
const RECORDED = ["required-1", "proposed-1", "proposed-2"];
const perTest = (reason: "test_missing_on_old" | "new_code_missing_on_old") => X5_TESTS.map((test) => ({
  checkId: "readiness:1", label: "poetry run pytest -q tests/test_median.py", granularity: "test", test, verdict: reason === "test_missing_on_old" ? "could_not_run_on_old" : "proves_change", reason,
}));
const itemsOf = (reason: "test_missing_on_old" | "new_code_missing_on_old") => [
  { checkId: "readiness:0", label: "poetry run pytest", granularity: "check", verdict: "proves_change", reason: "needs_change_to_load" },
  { checkId: "readiness:1", label: "poetry run pytest -q tests/test_median.py", granularity: "check", verdict: "proves_change", reason: "new_code_missing_on_old" },
  ...perTest(reason),
  { checkId: "readiness:2", label: "poetry run pytest -q tests/test_stats.py", granularity: "check", verdict: "does_not_prove", reason: "passed_on_old" },
] as TestProof["items"];
const REVIEWED: TestReviewOutcome = { ran: true, verdict: { checks: { pass: true, reason: "ok" }, failsForRightReason: { pass: true, reason: "ok" }, real: { pass: true, reason: "ok" } } };
const rows = (plan: PlanDocument, items: TestProof["items"], reviews: Record<string, TestReviewOutcome> = {}) => {
  const input: ProofTableInput = {
    plan, checkResults: RECORDED.map((checkId) => ({ checkId, status: "PASS" as const, testsRan: 3 })), scenarioRows: [], testProof: undefined, candidateDigest: "d", recordedCheckIds: RECORDED, changedTestFiles: [],
    changeFileList: [{ repository: "o/r", path: "src/fxpoetry/stats.py" }, { repository: "o/r", path: "tests/test_median.py" }],
  };
  const proof = { schemaVersion: 1, proofRules: PROOF_RULES_VERSION, candidateDigest: "d", status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, items, durationMs: 1 } as unknown as TestProof;
  return new Map(testRequirementProofOf({ ...testRequirementInputOf(input, proof)!, reviews }).map((verdict) => [verdict.claimId, verdict]));
};

describe("E2E 1215b: the rows of a new function tested from a new file", () => {
  it("as the test proof read it on beta (each new test missing on the old code): every row 'could not load' (the symptom)", () => {
    for (const id of ["1", "2", "3"]) expect(rows(X5, itemsOf("test_missing_on_old")).get(id), id).toMatchObject({ result: "checked_not_proven", reason: "test_needed_new_code" });
  });

  it("as the worker now reads it: every row goes to the independent review, and is Proven only when the review passes", () => {
    const read = rows(X5, itemsOf("new_code_missing_on_old"));
    for (const id of ["1", "2", "3"]) expect(read.get(id), id).toMatchObject({ result: "could_not_check", reason: "review_not_asked" });
    const reviewed = rows(X5, itemsOf("new_code_missing_on_old"), Object.fromEntries(["1", "2", "3"].map((id) => [testReviewKeyForRequirement("proposed-1", id), REVIEWED])));
    for (const id of ["1", "2", "3"]) expect(reviewed.get(id), id).toMatchObject({ result: "proven", reason: "test_failed_before_passes_now" });
  });

  // ADVERSARIAL (false Proven): a requirement to keep (worded so, and predicted to pass today) is never shown by a test that needed the new code, reviewed or not.
  it("a requirement to keep, on the same test, is never Proven", () => {
    const checks = { ...X5.checks, expectOnBase: { "proposed-1": "pass", "proposed-2": "pass" } };
    const keep = { ...X5, checks, claims: [...X5.claims.slice(0, 2), claim("3", "The behaviour of mean is unchanged.")] } as unknown as PlanDocument;
    const reviewed = rows(keep, itemsOf("new_code_missing_on_old"), { [testReviewKeyForRequirement("proposed-1", "3")]: REVIEWED });
    expect(reviewed.get("3")).toMatchObject({ result: "checked_not_proven", reason: "test_keep_needed_new_code" });
  });
});

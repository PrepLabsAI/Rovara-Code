// FALSE PROVEN 1213 (tests ran): a project with no per-test report (no JUnit or JSON file) read "Couldn't check (run_no_tests_shown)" even when its suite plainly ran. The test runner's OWN summary line, read from the output of the
// check Rovara's worker ran, is the second source after the per-test report. Each case names the mutant it kills.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { VerificationResultsSchema, testsRanCountOf, showsTestsRan, type CheckEntry, type PlanDocument } from "@agentx/contracts";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { proofParts, type ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import { verificationResultsOf } from "../../packages/broker/src/core/build-step/check-results.js";

const goJson = (names: readonly string[]) => names.map((name) => JSON.stringify({ Action: "pass", Package: "example.com/core", Test: name })).join("\n");

describe("testsRanCountOf: the runner's own summary line, as a number", () => {
  // Kills: a runner's format read wrongly (the wrong group, the total taken for the passed count, a skip counted as a pass).
  it.each([
    ["vitest", " Test Files  2 passed (2)\n      Tests  12 passed (12)\n   Start at  10:00:00\n   Duration  1.2s", 12],
    ["vitest with a skip", "      Tests  11 passed | 1 skipped (12)\n   Duration  1.2s", 11],
    ["jest", "Test Suites: 1 passed, 1 total\nTests:       1 skipped, 5 passed, 6 total\nSnapshots:   0 total\nTime:        1.1 s\nRan all test suites.", 5],
    ["pytest", "tests/test_a.py ....\n\n============ 12 passed in 1.20s ============", 12],
    ["pytest -q with skips and warnings", "12 passed, 2 skipped, 1 warning in 1.20s", 12],
    ["pytest with a duration clock", "== 7 passed in 61.00s (0:01:01) ==", 7],
    ["go test with ok lines", "ok  \texample.com/a\t0.003s\nok  \texample.com/b\t(cached)\n?   \texample.com/c\t[no test files]\nok  \texample.com/d\t0.001s [no tests to run]", 2],
    ["go test -v", "=== RUN   TestA\n--- PASS: TestA (0.00s)\n=== RUN   TestB\n--- PASS: TestB (0.00s)\n    --- PASS: TestB/sub (0.00s)\nPASS\nok  \texample.com/a\t0.003s", 3],
    ["go test -json", `${goJson(["TestA", "TestB", "TestA"])}\n{"Action":"pass","Package":"example.com/core"}`, 2],
    ["cargo (a line for each binary)", "test result: ok. 5 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.00s\n\ntest result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s", 8],
    ["maven surefire", "[INFO] Results:\n[INFO] \n[INFO] Tests run: 12, Failures: 0, Errors: 0, Skipped: 0\n[INFO] \n[INFO] BUILD SUCCESS\n[INFO] Total time:  5.1 s", 12],
    ["maven surefire with skips", "[WARNING] Tests run: 12, Failures: 0, Errors: 0, Skipped: 2\n[INFO] BUILD SUCCESS", 10],
    ["gradle", "12 tests completed, 2 failed", 10],
    ["rspec", "Finished in 0.5 seconds (files took 0.1 seconds to load)\n12 examples, 0 failures", 12],
    ["rspec with pending", "12 examples, 0 failures, 2 pending", 10],
    ["mocha", "  5 passing (12ms)", 5],
    ["node:test", "# tests 5\n# pass 5\n# fail 0", 5],
    ["unittest", "Ran 5 tests in 0.010s\n\nOK (skipped=1)", 4],
    ["phpunit", "OK (5 tests, 9 assertions)", 5],
    ["dotnet", "Passed!  - Failed:     0, Passed:     5, Skipped:     0, Total:     5, Duration: 1 s - a.dll (net8.0)", 5],
    ["colour codes around the line", "\u001b[32m      Tests  \u001b[1m12 passed\u001b[22m (12)\u001b[39m", 12],
  ])("%s", (_name, output, expected) => { expect(testsRanCountOf(output)).toBe(expected); });

  // Kills: an unknown or ambiguous line giving a number (a guess), an empty run, a "no tests" line, or a count under 1.
  it.each([
    ["empty output", ""],
    ["a script that only echoes", "skipping tests"],
    ["a runner it does not know", "all good, 40 passed somewhere"],
    ["pytest with none", "============ no tests ran in 0.01s ============"],
    ["pytest all skipped", "============ 4 skipped in 0.01s ============"],
    ["pytest with a word it does not know", "3 passed, 2 flaky in 0.1s"],
    ["jest with none", "No tests found, exiting with code 0\nTests:       0 total"],
    ["vitest with none", "No test files found, exiting with code 0"],
    ["go with no test files", "?   \texample.com/core\t[no test files]"],
    ["cargo with none", "test result: ok. 0 passed; 0 failed; 0 ignored"],
    ["cargo with a failure", "test result: FAILED. 4 passed; 1 failed; 0 ignored"],
    ["maven with a failure", "[ERROR] Tests run: 12, Failures: 1, Errors: 0, Skipped: 0"],
    ["maven with none", "[INFO] Tests run: 0, Failures: 0, Errors: 0, Skipped: 0"],
    ["maven's line for one class", "[INFO] Tests run: 3, Failures: 0, Errors: 0, Skipped: 0, Time elapsed: 0.1 s - in app.AppTest"],
    ["unittest that failed", "Ran 5 tests in 0.010s\n\nFAILED (failures=1)"],
    ["rspec with failures", "12 examples, 2 failures"],
    ["a number far over any real suite", "99999999999 passing"],
  ])("%s is none", (_name, output) => { expect(testsRanCountOf(output)).toBeUndefined(); });

  // Kills: two different counts, or two different runners, resolved by picking one.
  it("two summaries that disagree are none, whatever the runner", () => {
    expect(testsRanCountOf("      Tests  12 passed (12)\n      Tests  99 passed (99)")).toBeUndefined();
    expect(testsRanCountOf("      Tests  12 passed (12)\n============ 3 passed in 0.42s ============")).toBeUndefined();
    expect(testsRanCountOf("      Tests  12 passed (12)\n      Tests  12 passed (12)")).toBe(12);
  });

  // Kills: a line a test prints in the middle of the output counted as the summary (only the last lines are the runner's own).
  it("a summary-shaped line printed by a test, long before the end of the output, is not read", () => {
    const noise = Array.from({ length: 40 }, (_, index) => `log line ${String(index)}`);
    expect(testsRanCountOf(["      Tests  99 passed (99)", ...noise, "all good"].join("\n"))).toBeUndefined();
    // One that disagrees with the real summary makes the output ambiguous, wherever it is: never the real count's word against a printed one.
    expect(testsRanCountOf(["      Tests  99 passed (99)", ...noise, "      Tests  4 passed (4)", "   Duration  1s"].join("\n"))).toBeUndefined();
    expect(testsRanCountOf(["      Tests  4 passed (4)", ...noise, "      Tests  4 passed (4)", "   Duration  1s"].join("\n"))).toBe(4);
  });

  // Review 1213 (false Proven): the agent edits test files, and a test can print a summary-shaped line, in the middle, in an afterAll hook or at exit (after the runner's own summary). Each kills the mutant named.
  describe("a summary line a test printed never makes a count the real run does not show", () => {
    const noise = Array.from({ length: 40 }, (_, index) => `log line ${String(index)}`);
    // Kills: the zero-pass real summary (`4 skipped`, `no tests ran`) dropped as "no summary", so a fake printed at exit is the only one read.
    it.each([
      ["pytest all skipped, then a fake at exit", "============ 4 skipped in 0.01s ============\n== 500 passed in 0.1s =="],
      ["pytest none ran, then a fake at exit", "============ no tests ran in 0.01s ============\n== 500 passed in 0.1s =="],
      ["vitest all skipped, then a fake", "      Tests  5 skipped (5)\n   Duration  1s\n      Tests  500 passed (500)"],
      ["jest none, then a fake", "Tests:       0 total\nTests:       500 passed, 500 total"],
      ["a zero summary of one runner beside a fake of another", "============ 4 skipped in 0.01s ============\n      Tests  500 passed (500)"],
      ["mocha none, then a fake of another runner", "  0 passing (1ms)\n      Tests  500 passed (500)"],
    ])("%s is none", (_name, output) => { expect(testsRanCountOf(output)).toBeUndefined(); });
    // Kills: only the last lines read for disagreement, so the real zero summary pushed up by 40 printed lines lets the fake through.
    it("the real summary pushed out of the last lines by printed ones still vetoes a fake", () => {
      expect(testsRanCountOf(["============ 4 skipped in 0.01s ============", ...noise, "== 500 passed in 0.1s =="].join("\n"))).toBeUndefined();
      expect(testsRanCountOf(["      Tests  3 passed (3)", ...noise, "      Tests  500 passed (500)"].join("\n"))).toBeUndefined();
    });
    // Kills: go `--- PASS:` lines a test package's init printed counted when no test ran, and a raw `-json` event line a test printed among plain output.
    it("go: printed PASS lines or event lines without a package that had tests are none", () => {
      expect(testsRanCountOf("--- PASS: TestFake (0.00s)\nok  \texample.com/a\t0.001s [no tests to run]")).toBeUndefined();
      expect(testsRanCountOf(`${goJson(["TestFake"])}\nok  \texample.com/a\t0.001s [no tests to run]`)).toBeUndefined();
      expect(testsRanCountOf(`${goJson(["TestFake"])}\n?   \texample.com/a\t[no test files]`)).toBeUndefined();
    });
  });

  // Kills: the count disagreeing with the guard that already exists for detected commands (a runner one knows and the other does not).
  it("shows a count only when showsTestsRan would say tests ran", () => {
    for (const output of ["      Tests  12 passed (12)", "12 passed in 1.0s", "5 passing (1ms)", "Ran 5 tests in 0.1s\n\nOK", "OK (5 tests, 9 assertions)", "[INFO] Tests run: 12, Failures: 0, Errors: 0, Skipped: 0"]) {
      expect(showsTestsRan(output), output).toBe(true);
      expect(testsRanCountOf(output), output).toBeGreaterThan(0);
    }
  });
});

const entryOf = (output: string, over: Partial<CheckEntry> = {}): CheckEntry => ({ id: "readiness:0", label: "suite", source: "project", before: "passed", after: "passed", class: "passing", output, durationMs: 10, exitCode: 0, ...over });
const check = { id: "suite", command: { executable: "npm", args: ["test"], cwd: "repo/app" } };

describe("the recorded result carries the count, only from the trusted run", () => {
  // Kills: the count missing from a passing run, or recorded for a run that did not pass.
  it("a passing run records the runner's count; a failed or unknown run records none", () => {
    expect(verificationResultsOf([check], [entryOf("      Tests  12 passed (12)")])).toEqual([{ checkId: "suite", status: "PASS", testsRan: 12 }]);
    expect(verificationResultsOf([check], [entryOf("      Tests  12 passed (12)\n      Tests  1 failed", { after: "failed", class: "regression" })])[0]).not.toHaveProperty("testsRan");
    expect(verificationResultsOf([check], [entryOf("      Tests  12 passed (12)", { after: "unknown" })])[0]).not.toHaveProperty("testsRan");
    expect(verificationResultsOf([check], [])[0]).not.toHaveProperty("testsRan");
  });

  // Kills: an unknown line recorded as a count (a guess).
  it("an unknown or ambiguous line records no count", () => {
    expect(verificationResultsOf([check], [entryOf("all good")])).toEqual([{ checkId: "suite", status: "PASS" }]);
    expect(verificationResultsOf([check], [entryOf("      Tests  12 passed (12)\n      Tests  99 passed (99)")])).toEqual([{ checkId: "suite", status: "PASS" }]);
  });

  // Kills: the agent's own command (its text and output are the agent's) read as the run of the check: a fake line in it never counts.
  it("an agent-written line never counts: the agent's own command is not the check's run", () => {
    const fake = "      Tests  99 passed (99)";
    expect(verificationResultsOf([check], [entryOf(fake, { id: "agent:0", source: "agent_commands" })])).toEqual([{ checkId: "suite", status: "UNKNOWN" }]);
    expect(verificationResultsOf([check], [entryOf(fake, { id: "agent:0", source: "agent_commands" }), entryOf("all good")])).toEqual([{ checkId: "suite", status: "PASS" }]);
  });

  // Kills: the field missing from the strict schema (a recorded count refused) or left unbounded (0, a fraction, a made-up huge number).
  it("the verification schema takes testsRan as a whole number from 1, and nothing else", () => {
    const record = (result: Record<string, unknown>) => ({ candidateDigest: "a".repeat(64), producer: "p", environmentId: "e", recordedAt: "2026-12-13T16:30:00.000Z", results: [{ checkId: "suite", status: "PASS", ...result }] });
    expect(VerificationResultsSchema.safeParse(record({ testsRan: 12 })).success).toBe(true);
    expect(VerificationResultsSchema.safeParse(record({})).success).toBe(true);
    for (const testsRan of [0, -1, 1.5, "12", 10_000_001]) expect(VerificationResultsSchema.safeParse(record({ testsRan })).success, String(testsRan)).toBe(false);
    expect(VerificationResultsSchema.safeParse(record({ testsRanBy: 12 })).success).toBe(false);
  });
});

// The suite-run proof: the per-test report first, the runner's summary second.
const now = "2026-12-13T16:30:00.000Z";
const CODE = createCandidateManifest([{ repositoryId: "app", commitSha: "f".repeat(40), treeSha: "9".repeat(40), baseCommitSha: "6".repeat(40) }]);
const SUITE = { id: "suite", label: "The whole test suite", command: { cwd: "repo/app", executable: "npm", args: ["test"], timeoutSeconds: 900 } };
const PLAN: PlanDocument = {
  schemaVersion: 1, title: "Run the suite", why: [{ text: "Run the whole suite.", author: "w" }], notChanging: [], risks: [], decisions: [],
  claims: [{ id: "1", text: "The whole test suite is run and reported" }], checks: { proposed: [], alsoRun: [SUITE], proves: {} },
};
function proofOf(testsRan: number | undefined, evidence?: ProofContext["evidence"], changed: readonly string[] = ["src/a.ts"]) {
  const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
  const workflow = WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId: "f8f2e898-559a-44d4-9bc1-f803845b8aef", ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }),
    stage: "PULL_REQUEST", state: "READY", candidate: CODE, checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [SUITE] },
    verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: "ws-1", recordedAt: now, results: [{ checkId: SUITE.id, status: "PASS", ...(testsRan === undefined ? {} : { testsRan }) }] },
    reviews: [review("CRITIC"), review("SECURITY")], flow: { rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: now } },
  });
  const context: ProofContext = { plan: PLAN, planOnly: true, ...(evidence === undefined ? {} : { evidence }) };
  const built = proofParts(workflow, context, { files: changed.map((path) => ({ repository: "app", path, added: 1, removed: 0 })), complete: true })!;
  const row = built.table.rows.find((candidate) => candidate.claimId === "1")!;
  return { result: row.result, reason: row.ruleVerdict?.reason };
}
const packOf = (passed: number) => ({ pack: { candidateDigest: CODE.digest, checks: [{ checkId: "readiness:0", tests: { total: passed, passed, failed: 0, skipped: 0, errored: 0 } }] } as never, mode: "link" as const });

describe("the suite-run requirement reads the runner's count as the second source", () => {
  // Kills: a project with no per-test report still reading couldn't-check although the runner said 12 tests passed.
  it("no per-test report, a runner count above 0: shown by the run", () => {
    expect(proofOf(12)).toEqual({ result: "proven", reason: "run_passed" });
  });
  // Kills: both sources missing or 0 read as shown by the run.
  it("run_no_tests_shown only when both the report and the count are missing or 0", () => {
    expect(proofOf(undefined)).toMatchObject({ reason: "run_no_tests_shown" });
    expect(proofOf(undefined, packOf(0))).toMatchObject({ reason: "run_no_tests_shown" });
    expect(proofOf(undefined)).not.toMatchObject({ result: "proven" });
  });
  // Kills: the report no longer first or no longer enough on its own (the count needed as well).
  it("the per-test report alone is still enough, with or without a count", () => {
    expect(proofOf(undefined, packOf(41))).toEqual({ result: "proven", reason: "run_passed" });
    expect(proofOf(12, packOf(41))).toEqual({ result: "proven", reason: "run_passed" });
  });
  // Kills: the count outvoting a per-test report that says 0 passed (review 1213: a test can print a summary line; the report cannot be printed).
  it("a per-test report of 0 passed is never outvoted by a summary count", () => {
    expect(proofOf(12, packOf(0))).toMatchObject({ reason: "run_no_tests_shown" });
  });
  // Kills: the count bypassing the setup-file rule (a change to package.json's test script that only echoes a summary).
  it("a count never overrides a change to the files that set up the suite", () => {
    expect(proofOf(12, undefined, ["package.json"])).toMatchObject({ reason: "run_setup_changed" });
  });
});

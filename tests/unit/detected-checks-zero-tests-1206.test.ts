// G1206 review: a detected test command stands in for the builder's own checks only when its output shows that tests ran. A pass with no test (a "no tests found" exit 0, an empty output, a runner Rovara cannot read) is
// "no checks", exactly as before the fallback existed; a failure is still a failure.
import { describe, expect, it } from "vitest";
import { parseCommandLine, type CheckEntry } from "../../packages/contracts/src/index.js";
import { planChecks } from "../../packages/worker/src/verification/checks.js";
import { verificationExtension, type VerificationOptions } from "../../packages/worker/src/verification/extension.js";
import { showsTestsRan } from "../../packages/worker/src/verification/tests-ran.js";

describe("showsTestsRan", () => {
  it.each([
    ["jest", "Test Suites: 1 passed, 1 total\nTests:       6 passed, 6 total\nTime: 1s"],
    ["vitest", " Test Files  2 passed (2)\n      Tests  5 passed (5)\n   Duration  1s"],
    ["pytest", "============ 3 passed in 0.42s ============"],
    ["mocha", "  5 passing (12ms)"],
    ["go", "ok  \texample.com/core\t0.003s"],
    ["go verbose", "=== RUN   TestA\n--- PASS: TestA (0.00s)\nPASS"],
    ["cargo", "test result: ok. 5 passed; 0 failed; 0 ignored; 0 measured"],
    ["maven", "[INFO] Tests run: 12, Failures: 0, Errors: 0, Skipped: 0"],
    ["unittest", "Ran 5 tests in 0.010s\n\nOK"],
    ["rspec", "5 examples, 0 failures"],
    ["phpunit", "OK (5 tests, 9 assertions)"],
    ["dotnet", "Passed!  - Failed:     0, Passed:     5, Skipped:     0, Total:     5"],
  ])("a %s run that passed tests shows tests ran", (_name, output) => { expect(showsTestsRan(output)).toBe(true); });

  it.each([
    ["empty output", ""],
    ["go with no test files", "?   \texample.com/core\t[no test files]"],
    ["jest with none", "No tests found, exiting with code 0\nTests:       0 total"],
    ["vitest with none", "No test files found, exiting with code 0"],
    ["pytest with none", "============ no tests ran in 0.01s ============"],
    ["pytest all skipped", "============ 4 skipped in 0.01s ============"],
    ["cargo with none", "test result: ok. 0 passed; 0 failed; 0 ignored"],
    ["maven with none", "[INFO] Tests run: 0, Failures: 0, Errors: 0, Skipped: 0"],
    ["unittest with none", "Ran 0 tests in 0.000s\n\nOK"],
    ["a script that only echoes", "skipping tests"],
    ["a runner it does not know", "all good"],
  ])("%s does not", (_name, output) => { expect(showsTestsRan(output)).toBe(false); });
});

describe("the detected command in a round", () => {
  const cwd = ".";
  const detected = [parseCommandLine("pnpm test", cwd, 600)];
  const entryOf = (output: string, exitCode: number): { exitCode: number | null; timedOut: boolean; stdout: string; stderr: string } => ({ exitCode, timedOut: false, stdout: output, stderr: "" });

  async function run(plan: ReturnType<typeof planChecks>, output: string, exitCode = 0) {
    const reports: Array<{ status: string; source?: string; notVerifiedReason?: string; checks: CheckEntry[] }> = [];
    const extension = verificationExtension({
      plan: () => plan,
      runners: { async runProjectCommand() { return entryOf(output, exitCode); }, async runAgentCommand() { return { exitCode: 0, timedOut: false, output: "" }; } },
      budgetMs: () => 30 * 60_000, signal: new AbortController().signal,
      recorder: { settled: async () => undefined, observeCall: async () => undefined, observe: () => undefined, observeExecutionEnd: () => undefined, observeTurnEnd: () => undefined } as unknown as VerificationOptions["recorder"],
      onReport: (report) => { reports.push(report as never); },
    });
    const handlers = new Map<string, (event: unknown, context: unknown) => unknown>();
    (extension as unknown as { factory: (pi: unknown) => void }).factory({ on: (name: string, handler: (event: unknown, context: unknown) => unknown) => { handlers.set(name, handler); } });
    await handlers.get("agent_before_settle")!({ outcome: "completed", entries: [] }, { signal: new AbortController().signal });
    return reports;
  }
  const fallback = () => planChecks([], { firstRuns: () => [] }, undefined, detected);

  it("the plan is marked as detected only on the fallback", () => {
    expect(fallback().detected).toBe(true);
    expect(planChecks(detected, { firstRuns: () => [] }).detected).toBeUndefined();
  });

  it("a pass that ran no test is 'no checks', not a pass", async () => {
    for (const output of ["", "?   \texample.com/core\t[no test files]", "No tests found, exiting with code 0", "skipping tests"]) {
      const reports = await run(fallback(), output);
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({ status: "not_verified", notVerifiedReason: "no_checks" });
      expect(reports[0]!.source).not.toBe("project");
    }
  });

  it("a pass whose output shows tests ran is a pass", async () => {
    const reports = await run(fallback(), "Tests  5 passed (5)");
    expect(reports[0]).toMatchObject({ status: "verified", source: "project" });
  });

  it("a failure is still reported as a failure, whatever its output says", async () => {
    const reports = await run(fallback(), "Tests  1 failed | 4 passed (5)", 1);
    expect(reports[0]!.source).toBe("project");
    expect(reports[0]!.checks[0]).toMatchObject({ after: "failed" });
  });

  it("the project's own selected checks are untouched: a pass with no test output is still a pass for them", async () => {
    const reports = await run(planChecks(detected, { firstRuns: () => [] }), "");
    expect(reports[0]).toMatchObject({ status: "verified", source: "project" });
  });
});

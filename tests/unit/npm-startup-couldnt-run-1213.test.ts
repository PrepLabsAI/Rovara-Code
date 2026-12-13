// Beta 12-13: npm (10.9+) stopped on `double-loading config "/dev/null" as "global", previously loaded as "user"` before it read package.json, and every npm check read "fails on the change" (Proven 0 of 6, 6 failed).
// A tool that stops on its own configuration read nothing of the project: the check could not run, and the change cannot be the cause. A check that PASSED on the unchanged code stays the change's failure (the rule above all others).
import { describe, expect, it } from "vitest";
import { verificationResultsOf } from "../../packages/broker/src/core/build-step/check-results.js";
import { TOOL_STARTUP_BROKEN_REASON, toolStartupBrokenReason } from "../../packages/broker/src/core/build-step/couldnt-run.js";

const NPM_OUTPUT = "npm error Exit prior to config file resolving\nnpm error cause\nnpm error double-loading config \"/dev/null\" as \"global\", previously loaded as \"user\"\n";
const check = { id: "detected-1", command: { executable: "npm", args: ["test"], cwd: "repo/demo" } };
const entry = (over: Record<string, unknown>) => ({ id: "readiness:0", label: "npm test", source: "project", before: "failed", after: "failed", class: "already_failing", output: NPM_OUTPUT, exitCode: 1, durationMs: 5, ...over });

describe("a tool that stops on its own configuration is a check that could not run", () => {
  it("reads npm's config errors, and nothing else", () => {
    expect(toolStartupBrokenReason(NPM_OUTPUT)).toBe(TOOL_STARTUP_BROKEN_REASON);
    expect(toolStartupBrokenReason("Exit prior to config file resolving\ncause\n")).toBe(TOOL_STARTUP_BROKEN_REASON);
    expect(toolStartupBrokenReason("FAIL src/a.test.ts\nAssertionError: expected 1 to be 2\n")).toBeUndefined();
    expect(toolStartupBrokenReason("expected the text 'double-loading config' to be shown")).toBeUndefined();
  });
  it("a failing npm check with that output could not run, whether the unchanged code failed or was not measured", () => {
    for (const over of [{}, { before: "unknown", class: "failed" }, { before: "unknown", after: "failed", class: "failed" }]) {
      const [result] = verificationResultsOf([check], [entry(over) as never]);
      expect(result, JSON.stringify(over)).toMatchObject({ status: "FAILED", broken: true, reason: TOOL_STARTUP_BROKEN_REASON });
      // "broken" with a reason is how a check that could not run is recorded (it is not the change's failure, so it keeps no output tail and is not "already failing")
      expect((result as { outputTail?: string; alreadyFailing?: true }).outputTail).toBeUndefined();
      expect((result as { alreadyFailing?: true }).alreadyFailing).toBeUndefined();
    }
  });
  it("a check that passed on the unchanged code stays the change's failure, whatever its output says", () => {
    const [result] = verificationResultsOf([check], [entry({ before: "passed", class: "regression" }) as never]);
    expect(result?.status).toBe("FAILED");
    expect((result as { broken?: true }).broken).toBeUndefined();
  });
  it("an ordinary failing test is still a failure of the change", () => {
    const [result] = verificationResultsOf([check], [entry({ before: "unknown", class: "failed", output: "FAIL a.test.ts\nAssertionError: expected 1 to be 2\n" }) as never]);
    expect(result?.status).toBe("FAILED");
    expect((result as { broken?: true }).broken).toBeUndefined();
  });
});

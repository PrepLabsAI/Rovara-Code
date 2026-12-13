// Beta 12-13: npm (10.9+) stopped on `double-loading config "/dev/null" as "global", previously loaded as "user"` before it read package.json, and every npm check read "fails on the change" (Proven 0 of 6, 6 failed).
// A tool that stops on its own configuration read nothing of the project: the check could not run, and the change cannot be the cause. A check that PASSED on the unchanged code stays the change's failure (the rule above all others).
import { describe, expect, it } from "vitest";
import { verificationResultsOf } from "../../packages/broker/src/core/build-step/check-results.js";
import { TOOL_STARTUP_BROKEN_REASON, toolStartupBrokenReason } from "../../packages/broker/src/core/build-step/couldnt-run.js";

const NPM_OUTPUT = "npm error Exit prior to config file resolving\nnpm error cause\nnpm error double-loading config \"/dev/null\" as \"global\", previously loaded as \"user\"\n";
const NPM_PLAIN = "Exit prior to config file resolving\ncause\ndouble-loading config \"/dev/null\" as \"global\", previously loaded as \"user\"\n";
const check = { id: "detected-1", command: { executable: "npm", args: ["test"], cwd: "repo/demo" } };
const entry = (over: Record<string, unknown>) => ({ id: "readiness:0", label: "npm test", source: "project", before: "failed", after: "failed", class: "already_failing", output: NPM_OUTPUT, exitCode: 1, durationMs: 5, ...over });

describe("a tool that stops on its own configuration is a check that could not run", () => {
  it("reads npm's config errors, and nothing else", () => {
    expect(toolStartupBrokenReason("npm", NPM_OUTPUT)).toBe(TOOL_STARTUP_BROKEN_REASON);
    // npm 10.9.9 (Node 22.24.0), as it really prints it: no prefix, before its logger starts
    expect(toolStartupBrokenReason("npx", NPM_PLAIN)).toBe(TOOL_STARTUP_BROKEN_REASON);
    expect(toolStartupBrokenReason("npm", "Exit prior to config file resolving\ncause\n")).toBe(TOOL_STARTUP_BROKEN_REASON);
    expect(toolStartupBrokenReason("npm", "FAIL src/a.test.ts\nAssertionError: expected 1 to be 2\n")).toBeUndefined();
    expect(toolStartupBrokenReason("npm", "expected the text 'double-loading config' to be shown")).toBeUndefined();
  });
  it("never reads the project's own output as npm's startup error (a real failure cannot dodge into couldn't-run)", () => {
    // a test that prints npm's words among its own output
    expect(toolStartupBrokenReason("npm", `FAIL src/a.test.ts\n${NPM_PLAIN}AssertionError: expected 1 to be 2\n`)).toBeUndefined();
    expect(toolStartupBrokenReason("npm", `${NPM_PLAIN}FAIL src/a.test.ts\n`)).toBeUndefined();
    expect(toolStartupBrokenReason("npm", `${NPM_PLAIN}Tests: 1 failed, 3 passed\n`)).toBeUndefined();
    // npm started the project's script (its `>` header), and the script printed the words
    expect(toolStartupBrokenReason("npm", `> demo@1.0.0 test\n> node t.js\n\n${NPM_PLAIN}`)).toBeUndefined();
    // the words, but not first
    expect(toolStartupBrokenReason("npm", `cause\n${NPM_PLAIN}`)).toBeUndefined();
    // a program that is not npm by plain name: the repository's own file, or another runner
    for (const executable of ["./bin/npm", "node_modules/.bin/npm", "/workspace/repo/npm", "node", "pnpm", "sh"]) expect(toolStartupBrokenReason(executable, NPM_PLAIN), executable).toBeUndefined();
  });
  it("a project check that prints npm's words in its own failure stays a failure of the change", () => {
    for (const command of [{ executable: "node", args: ["t.js"], cwd: "repo/demo" }, { executable: "./bin/npm", args: ["test"], cwd: "repo/demo" }]) {
      const [result] = verificationResultsOf([{ id: "detected-1", command }], [entry({ before: "unknown", class: "failing_no_before", output: NPM_PLAIN }) as never]);
      expect(result?.status).toBe("FAILED");
      expect((result as { broken?: true }).broken, command.executable).toBeUndefined();
    }
    const [mixed] = verificationResultsOf([check], [entry({ before: "unknown", class: "failing_no_before", output: `${NPM_PLAIN}FAIL a.test.ts\nAssertionError: expected 1 to be 2\n` }) as never]);
    expect((mixed as { broken?: true }).broken).toBeUndefined();
  });
  it("a failing npm check with that output could not run, whether the unchanged code failed or was not measured", () => {
    for (const over of [{}, { before: "unknown", class: "failing_no_before" }, { before: "unknown", class: "failing_no_before", output: NPM_PLAIN }]) {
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
    const [result] = verificationResultsOf([check], [entry({ before: "unknown", class: "failing_no_before", output: "FAIL a.test.ts\nAssertionError: expected 1 to be 2\n" }) as never]);
    expect(result?.status).toBe("FAILED");
    expect((result as { broken?: true }).broken).toBeUndefined();
  });
});

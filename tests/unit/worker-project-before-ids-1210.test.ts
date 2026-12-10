// ONE-PLAN 1210 (M4/M6a): a failing check whose failing test ids are the ones that failed on the unchanged code is "already failing", read from the ids the runner printed. Before, the lines of output were compared as text, so a
// passed test whose NAME held a word like "error" (a new test the change added) read as a new failure and the check as a regression (the known-failing fixture's two broken tests: W3 and S4 on beta stopped "could not tell").
import { describe, expect, it } from "vitest";
import type { ProjectCommand } from "@agentx/contracts";
import { failingTestIdsFromOutput, readFailingTestIds } from "@agentx/contracts";
import { runChecks, planChecks, type CheckRunners } from "../../packages/worker/src/verification/checks.js";
import type { CheckHistory } from "../../packages/worker/src/verification/check-history.js";
import { measureProjectBefore, type MeasuredBefore } from "../../packages/worker/src/verification/project-before.js";
import type { OriginalCode } from "../../packages/worker/src/verification/original-code.js";

const BROKEN_ADDITION = "tests/test_calc.py::test_known_broken_addition";
const BROKEN_MULTIPLICATION = "tests/test_calc.py::test_known_broken_multiplication";
const commands: ProjectCommand[] = [{ cwd: ".", executable: "node", args: ["pytest.js"], timeoutSeconds: 600 }];
const noHistory: CheckHistory = { lastOutcomes: {}, preparedKeys: [] };

const pytestOutput = (failed: string[], extraPassed: string[] = []): string => [
  "tests/test_calc.py::test_add PASSED", ...extraPassed.map((name) => `${name} PASSED`),
  "=================================== FAILURES ===================================",
  ...failed.map((id) => `_______ ${id.split("::")[1]} _______\nE       AssertionError: 2 != 3`),
  "=========================== short test summary info ============================",
  ...failed.map((id) => `FAILED ${id} - AssertionError: 2 != 3`),
  `======================== ${String(failed.length)} failed, ${String(1 + extraPassed.length)} passed in 0.05s ========================`,
].join("\n");

async function classOf(afterOutput: string, beforeOutput: string): Promise<string | undefined> {
  let showingOriginal = false;
  const runners: CheckRunners = {
    runProjectCommand: async () => ({ exitCode: 1, timedOut: false, stdout: showingOriginal ? beforeOutput : afterOutput, stderr: "" }),
    runAgentCommand: async () => ({ exitCode: 0, timedOut: false, output: "" }),
  };
  const originalCode: OriginalCode = { run: async (work) => { showingOriginal = true; try { return await work(); } finally { showingOriginal = false; } } };
  const plan = planChecks(commands, { firstRuns: () => [] }, noHistory);
  const ran = await runChecks(plan, runners, { budgetMs: 60_000, signal: new AbortController().signal });
  const entries = await measureProjectBefore({ plan, entries: ran.entries, measured: new Map<string, MeasuredBefore>(), originalCode, runners, budgetMs: 60_000, signal: new AbortController().signal });
  return entries[0]?.class;
}

describe("the failing test ids a runner printed", () => {
  it("reads pytest's short summary and unittest's FAIL lines, and nothing else", () => {
    expect(failingTestIdsFromOutput(pytestOutput([BROKEN_ADDITION, BROKEN_MULTIPLICATION]))).toEqual([BROKEN_ADDITION, BROKEN_MULTIPLICATION]);
    expect(failingTestIdsFromOutput("FAIL: test_known_broken_addition (tests.test_calc.CalcTests.test_known_broken_addition)\nERROR: test_x (tests.test_y.Y.test_x)\nFAILED (failures=1, errors=1)")).toEqual(["tests.test_calc.CalcTests.test_known_broken_addition", "tests.test_y.Y.test_x"]);
  });
  it("fails closed: an output that names no failing test by id, or one that is not a valid id, is unparsable", () => {
    expect(failingTestIdsFromOutput("not ok 1 - adds\nTests: 1 failed, 3 passed")).toBeUndefined();
    expect(failingTestIdsFromOutput("")).toBeUndefined();
    expect(failingTestIdsFromOutput("FAILED tests/test_a.py::test_‮x")).toBeUndefined();
  });
});

describe("the id reader fails closed on anything it cannot account for", () => {
  const two = pytestOutput([BROKEN_ADDITION, BROKEN_MULTIPLICATION]);
  const unparsable: Record<string, string> = {
    "a parameterized id with a space": pytestOutput([BROKEN_ADDITION, "tests/test_calc.py::test_params[a b]"]).replace("test_params[a b] - ", "test_params[a b] - "),
    "a collection error from a new file": `${two}\nERROR tests/test_new.py - ImportError: cannot import name x`,
    "a pytest -x run that stopped early": `${two}\n!!!!!!!!!!!!!!!!!!!! stopping after 1 failures !!!!!!!!!!!!!!!!!!!!`,
    "a second runner (jest) in the same output": `${two}\nFAIL src/a.test.ts\nTests:       1 failed, 3 passed, 4 total`,
    "a second runner (unittest) in the same output": `${two}\nFAIL: test_x (tests.test_y.Y.test_x)`,
    "a count that is not pytest's own summary count": two.replace("2 failed", "3 failed"),
    "no summary count": two.split("\n").filter((line) => !line.startsWith("====") || line.includes("FAILURES") || line.includes("short test")).join("\n"),
    "the same id twice": `${two}\nFAILED ${BROKEN_ADDITION} - again`,
  };
  for (const [name, output] of Object.entries(unparsable)) {
    it(`${name}: no ids, so no exemption`, () => {
      expect(readFailingTestIds(output).kind).toBe("unparsable");
      expect(failingTestIdsFromOutput(output)).toBeUndefined();
    });
  }
  it("counts failures and errors together against pytest's summary, and reads unittest's own count", () => {
    expect(readFailingTestIds(["FAILED tests/a.py::t1 - x", "ERROR tests/a.py::t2", "==== 1 failed, 1 error, 3 passed in 0.10s ===="].join("\n"))).toEqual({ kind: "ids", ids: ["tests/a.py::t1", "tests/a.py::t2"] });
    expect(readFailingTestIds(["FAIL: t1 (tests.a.A.t1)", "ERROR: t2 (tests.a.A.t2)", "FAILED (failures=1, errors=1)"].join("\n"))).toEqual({ kind: "ids", ids: ["tests.a.A.t1", "tests.a.A.t2"] });
    expect(readFailingTestIds("all passed\n==== 4 passed in 0.10s ====")).toEqual({ kind: "none" });
  });
});

describe("the known-failing fixture: two tests are broken on purpose", () => {
  it("fails with exactly the two ids that failed before: already failing, even when the change adds a passing test whose name says 'error'", async () => {
    expect(await classOf(pytestOutput([BROKEN_ADDITION, BROKEN_MULTIPLICATION]), pytestOutput([BROKEN_ADDITION, BROKEN_MULTIPLICATION]))).toBe("already_failing");
    expect(await classOf(pytestOutput([BROKEN_ADDITION, BROKEN_MULTIPLICATION], ["tests/test_durations.py::test_rejects_bad_input_error", "tests/test_durations.py::test_fails_on_empty"]), pytestOutput([BROKEN_ADDITION, BROKEN_MULTIPLICATION]))).toBe("already_failing");
  });
  it("one of the two now passes: still already failing; a failing id that was not failing before is a regression", async () => {
    expect(await classOf(pytestOutput([BROKEN_ADDITION]), pytestOutput([BROKEN_ADDITION, BROKEN_MULTIPLICATION]))).toBe("already_failing");
    expect(await classOf(pytestOutput([BROKEN_ADDITION, BROKEN_MULTIPLICATION, "tests/test_durations.py::test_new_feature"]), pytestOutput([BROKEN_ADDITION, BROKEN_MULTIPLICATION]))).toBe("regression");
  });
  it("a new failure whose id has a space (a parameterized test) is a regression, however the before read", async () => {
    const before = pytestOutput([BROKEN_ADDITION, BROKEN_MULTIPLICATION]);
    const spaced = pytestOutput([BROKEN_ADDITION, BROKEN_MULTIPLICATION, "tests/test_calc.py::test_params[a b]"]);
    expect(await classOf(spaced, before)).toBe("regression");
    expect(await classOf(`${before}\nERROR tests/test_new.py - ImportError`, before)).toBe("regression");
    expect(await classOf(`${before}\n!!!!!!!!!! stopping after 2 failures !!!!!!!!!!`, before)).toBe("regression");
  });
  it("a new failure that is not a test (a missing import) is still a regression", async () => {
    expect(await classOf(`${pytestOutput([BROKEN_ADDITION, BROKEN_MULTIPLICATION])}\nerror: cannot import name parse_duration`, pytestOutput([BROKEN_ADDITION, BROKEN_MULTIPLICATION]))).toBe("regression");
  });
});

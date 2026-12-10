// ONE-PLAN 1210 (M4/M6a): a failed check that fails ONLY on the tests the stored baseline says failed before is "failing before, unchanged": it does not stop the task. The known-failing fixture has two broken tests,
// tests/test_calc.py::test_known_broken_addition and ::test_known_broken_multiplication; W3 and S4 on beta stopped on them ("could not tell whether the code or the setup is at fault").
import { describe, expect, it } from "vitest";
import { workflowCheckResultCleared, type CheckEntry } from "@agentx/contracts";
import { withFailingBeforeUnchanged, baselineIdsFor } from "../../packages/broker/src/core/build-step/failing-before.js";
import type { RecordedCheckResult } from "../../packages/broker/src/core/build-step/check-results.js";
import { UNKNOWN_BEFORE_WORDS, autoFixAskReasonSentence } from "../../packages/broker/src/developer/autofix-messages.js";
import type { KnownFailingEntry } from "../../packages/broker/src/core/proof/verification-result.js";

const ADD = "tests/test_calc.py::test_known_broken_addition";
const MUL = "tests/test_calc.py::test_known_broken_multiplication";
const NEW = "tests/test_durations.py::test_new_feature";
const pytest = (ids: string[]): string => ["tests/test_calc.py::test_add PASSED", ...ids.map((id) => `FAILED ${id} - AssertionError: 2 != 3`), `== ${String(ids.length)} failed, 1 passed in 0.05s ==`].join("\n");
const entry = (output: string, before: CheckEntry["before"] = "failed", klass: CheckEntry["class"] = "already_failing"): CheckEntry => ({ id: "readiness:0", label: "pytest unit tests", source: "project", before, after: "failed", class: klass, output, durationMs: 5 });
const failed: RecordedCheckResult = { checkId: "pytest", status: "FAILED" };
const marks: KnownFailingEntry[] = [{ name: ADD, checkId: "pytest" }, { name: MUL, checkId: "pytest" }];
const run = (output: string, baseline: readonly KnownFailingEntry[] = marks, over: { before?: CheckEntry["before"]; mustFail?: boolean; klass?: CheckEntry["class"] } = {}): RecordedCheckResult | undefined =>
  withFailingBeforeUnchanged([failed], [entry(output, over.before, over.klass)], baseline, new Set(over.mustFail === true ? ["pytest"] : []))[0];

describe("failing before, unchanged", () => {
  it("fails with exactly the stored baseline's two ids and failed on the unchanged code too: not this change's failure, so the task is not stopped", () => {
    const result = run(pytest([ADD, MUL]))!;
    expect(result).toMatchObject({ checkId: "pytest", status: "FAILED", alreadyFailing: true });
    expect(workflowCheckResultCleared(result)).toBe(true);
  });
  it("a baseline id that now passes is fine", () => {
    expect(run(pytest([ADD]))).toMatchObject({ alreadyFailing: true });
  });
  it("any new failing id blocks as before", () => {
    for (const ids of [[ADD, MUL, NEW], [NEW]]) {
      const result = run(pytest(ids))!;
      expect(result.alreadyFailing).toBeUndefined();
      expect(workflowCheckResultCleared(result)).toBe(false);
    }
  });
  it("fails closed: no stored baseline, ids that cannot be parsed, a base run that did not fail, or a check the plan said should fail", () => {
    expect(run(pytest([ADD, MUL]), [])!.alreadyFailing).toBeUndefined();
    expect(run("not ok 1 - add\nTests: 2 failed, 3 passed")!.alreadyFailing).toBeUndefined();
    expect(run(pytest([ADD, MUL]), marks, { before: "unknown" })!.alreadyFailing).toBeUndefined();
    expect(run(pytest([ADD, MUL]), marks, { before: "passed" })!.alreadyFailing).toBeUndefined();
    expect(run(pytest([ADD, MUL]), marks, { mustFail: true })!.alreadyFailing).toBeUndefined();
  });
  it("a check the worker read as a regression (or with no before) is never excused by the baseline", () => {
    for (const klass of ["regression", "failing_no_before", "passing", "fixed", "not_rerun"] as const) expect(run(pytest([ADD, MUL]), marks, { klass })!.alreadyFailing, klass).toBeUndefined();
  });
  it("an output with a line the id reader cannot account for excuses nothing (an id with a space, a collection error, a run stopped by -x, a second runner)", () => {
    const base = pytest([ADD, MUL]);
    const cases: Record<string, string> = {
      "an id with a space": `${base}\nFAILED tests/test_calc.py::test_params[a b] - assert 1 == 2`,
      "a collection error from a new file": `${base}\nERROR tests/test_new.py - ImportError: cannot import name x`,
      "a pytest -x run that stopped early": `${base}\n!!!!!!!!!! stopping after 2 failures !!!!!!!!!!`,
      "jest after pytest in the same command": `${base}\nFAIL src/a.test.ts\nTests:       1 failed, 3 passed, 4 total`,
      "a count that is not the summary's": base.replace("2 failed", "3 failed"),
      "no summary line": base.split("\n").filter((line) => !line.startsWith("==")).join("\n"),
    };
    for (const [name, output] of Object.entries(cases)) expect(run(output)!.alreadyFailing, name).toBeUndefined();
  });
  it("a mark is for the check it was made for; the nightly's failing tests count for every check", () => {
    expect(run(pytest([ADD, MUL]), [{ name: ADD, checkId: "lint" }, { name: MUL, checkId: "lint" }])!.alreadyFailing).toBeUndefined();
    expect(run(pytest([ADD, MUL]), [ADD, MUL])).toMatchObject({ alreadyFailing: true });
    expect([...baselineIdsFor("pytest", [ADD, { name: MUL, checkId: "pytest" }, { name: NEW, checkId: "other" }])]).toEqual([ADD, MUL]);
  });
  it("a check that could not run is never excused", () => {
    expect(withFailingBeforeUnchanged([{ ...failed, broken: true }], [entry(pytest([ADD, MUL]))], marks, new Set())[0]!.alreadyFailing).toBeUndefined();
  });
});

describe("with no stored baseline the ask says what Rovara could not tell", () => {
  it("words a failed check of unknown cause as 'also failed before your change?', and leaves every other ask as it was", () => {
    expect(autoFixAskReasonSentence("unclear-fault", undefined, true, ["check-failed-cause-unknown"])).toBe(UNKNOWN_BEFORE_WORDS);
    expect(UNKNOWN_BEFORE_WORDS).toBe("This check also failed before your change? Rovara couldn't tell.");
    expect(autoFixAskReasonSentence("unclear-fault", undefined, true, ["e2e-evidence-unknown"])).toBe("I could not tell whether the code or the setup is at fault.");
    expect(autoFixAskReasonSentence("unclear-fault")).toBe("I could not tell whether the code or the setup is at fault.");
  });
});

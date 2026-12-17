// Combine review (Batch P, P1 field + P2 veto): `regressedCount` counts the tests that passed in C (the old code with its own tests) and failed or errored in H (head). Above 0, head broke behaviour the old code had, or the runner
// exits 0 with failing tests (a misconfigured runner): the keep reading never shows the check unchanged. A run with no count (an older writer) shows nothing kept.
import { describe, expect, it } from "vitest";
import { TestProofSchema, TestProofWriteSchema, controlKeepReadingOf, keepShownByControl, type TestRequirementControlRun } from "../../../packages/contracts/src/index.js";
import { controlRunOf, type ControlRunInput, type ReadReport } from "../../../packages/worker/src/verification/old-code-control.js";

const report = (tests: Array<[string, ReadReport["tests"][number]["status"]]>, digest: string, truncated = false): ReadReport => {
  const totals = { passed: 0, failed: 0, skipped: 0, error: 0 };
  for (const [, status] of tests) totals[status] += 1;
  return { digest, truncated, totals, tests: tests.map(([id, status]) => ({ id, status })) };
};
const input = (head: ReadReport, control = report([["t.test.js::a", "passed"], ["t.test.js::b", "passed"]], "a".repeat(64))): ControlRunInput => ({
  checkId: "readiness:0", planned: false, after: "passed", exitCode: 0, trusted: true, touchedTests: [], testFilesOnlyAdded: true, headTestFiles: [], idOut: (id) => id, control, head,
});

describe("controlRunOf writes regressedCount", () => {
  it("counts each test that passed in C and failed or errored in H, and is 0 when none did", () => {
    expect(controlRunOf(input(report([["t.test.js::a", "passed"], ["t.test.js::b", "passed"]], "b".repeat(64)))).regressedCount).toBe(0);
    const broken = controlRunOf(input(report([["t.test.js::a", "failed"], ["t.test.js::b", "error"], ["new.test.js::n", "failed"]], "b".repeat(64))));
    expect(broken).toMatchObject({ tests: "read", regressedCount: 2, keptPassed: [] });
    expect(TestProofWriteSchema.shape.controlRuns.safeParse([broken]).success).toBe(true);
  });

  it("a head report whose failures are not all listed is read as cut: nothing kept, no count", () => {
    const cut = { ...report([["t.test.js::a", "passed"]], "b".repeat(64)), totals: { passed: 1, failed: 3, skipped: 0, error: 0 } };
    const run = controlRunOf(input(cut));
    expect(run.tests).toBe("report_cut");
    expect(run.regressedCount).toBeUndefined();
  });

  it("readers keep the count and still read a proof written without it", () => {
    const base = { checkId: "readiness:0", command: "check", after: "passed", exitCode: 0, tests: "read", keptPassed: ["t::a"], keptPassedCount: 1, controlPassedCount: 1, headPassedCount: 1, controlFailed: [], controlFailedCount: 0 };
    const parsed = TestProofSchema.shape.controlRuns.parse([{ ...base, regressedCount: 1 }, base]);
    expect(parsed?.map((run) => run.regressedCount)).toEqual([1, undefined]);
  });
});

describe("the keep reading vetoes a regressed run", () => {
  const run = (over: Partial<TestRequirementControlRun>): TestRequirementControlRun => ({ checkId: "c", after: "passed", tests: "read", keptPassed: ["t::a"], controlFailedCount: 0, regressedCount: 0, ...over });

  it("property: for every count and link, a run is shown only with regressedCount 0, never shown above 0, and says nothing without one", () => {
    for (const regressedCount of [undefined, 0, 1, 2, 50]) for (const links of [undefined, [], ["t::a"], ["t::other"]]) {
      const { regressedCount: _dropped, ...unsaid } = run({});
      void _dropped;
      const reading = controlKeepReadingOf(regressedCount === undefined ? unsaid : run({ regressedCount }), links);
      if (regressedCount === undefined) expect(reading).toBeUndefined();
      else if (regressedCount > 0) expect(reading).toEqual({ shown: false });
      else if (links?.[0] === "t::other") expect(reading).toBeUndefined();
      else expect(reading).toEqual({ shown: true, tests: ["t::a"] });
    }
  });

  it("one regressed run on a check blocks it even beside a run that shows it", () => {
    expect(keepShownByControl([run({}), run({ regressedCount: 1 })], "c", undefined)).toEqual({ shown: false });
    const unsaid: TestRequirementControlRun = { checkId: "c", after: "passed", tests: "read", keptPassed: ["t::a"], controlFailedCount: 0 };
    expect(keepShownByControl([unsaid], "c", undefined)).toBeUndefined();
  });
});

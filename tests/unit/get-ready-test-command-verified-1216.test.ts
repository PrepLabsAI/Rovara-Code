// C10 (proven-rate batch P, lane P5): Get ready's recorded test command is saved as VERIFIED only when it ran. A test command that never ran, ran out of time, or failed without counting any test (the runner is not
// installed, the path does not exist) leaves the row unverified, says why in plain words, is never auto-saved, and gives the planner no "verified" test command. A failure that counted tests (some tests failed) is a command that ran.
import { describe, expect, it } from "vitest";
import { environmentRepoRowKey } from "../../packages/broker/src/core/environment/keys.js";
import { startEnvironmentSession, testCommandProblems } from "../../packages/broker/src/core/environment/session.js";
import { readEnvironment } from "../../packages/broker/src/core/environment/store.js";
import { COMMIT_API, ORG, PROJECT, REQUEST, report, scanOf, world } from "../support/environment-session-world.js";

const API = { name: "api", url: "https://github.com/acme/api", path: "repo/api" };
const test = (extra: Record<string, unknown>) => ({ id: "unit", label: "Unit tests", text: ".venv/bin/pytest -q", kind: "test", ...extra });
// The scan's own test check for pytest names a report the run counts; `npm test` names none.
const REPORTING = [{ id: "unit", text: ".venv/bin/pytest -q", reportPath: "reports/junit.xml" }];
const counted = { total: 3, passed: 2, failed: 1, skipped: 0, failedIds: ["tests/test_a.py::test_b"] };

describe("which test commands count as run", () => {
  it.each([
    ["no result at all (never run)", test({}), true],
    ["a result of `slow` (ran out of time)", test({ result: { status: "slow", seconds: 600 } }), true],
    ["a failure with no test report (a missing runner: not found, no module named pytest)", test({ result: { status: "failed", seconds: 1 } }), true],
    ["a failure whose report counted no test", test({ result: { status: "failed", seconds: 1 }, tests: { total: 0, passed: 0, failed: 0, skipped: 0, failedIds: [] } }), true],
    ["a pass", test({ result: { status: "passed", seconds: 4 } }), false],
    ["a failure whose report counted tests (some tests failed)", test({ result: { status: "failed", seconds: 4 }, tests: counted }), false],
  ])("%s", (_name, check, problem) => {
    expect(testCommandProblems([check as never], REPORTING).length > 0).toBe(problem);
  });
  it("a failure with no test count is a recorded result (not unverified) where the command has no report to count: npm test, an unknown scan, or a command the AI changed", () => {
    const failed = test({ result: { status: "failed", seconds: 3 } }) as never;
    expect(testCommandProblems([failed], [{ id: "unit", text: ".venv/bin/pytest -q" }])).toEqual([]);
    expect(testCommandProblems([failed], undefined)).toEqual([]);
    expect(testCommandProblems([failed], [{ id: "unit", text: "pytest -x", reportPath: "reports/junit.xml" }])).toEqual([]);
    // never run and out of time are unverified whatever the command is
    expect(testCommandProblems([test({}) as never], undefined)).toHaveLength(1);
    expect(testCommandProblems([test({ result: { status: "slow", seconds: 600 } }) as never], [])).toHaveLength(1);
  });
  it("only a test check is judged: a lint that failed is a result, not a missing test command", () => {
    expect(testCommandProblems([{ id: "lint", label: "Lint", text: "ruff check .", kind: "lint", result: { status: "failed", seconds: 1 } } as never])).toEqual([]);
  });
  it("names the command and says it is not saved as verified", () => {
    const [words] = testCommandProblems([test({ result: { status: "failed", seconds: 1 } }) as never], REPORTING);
    expect(words).toContain("`.venv/bin/pytest -q`");
    expect(words).toContain("not saved as verified");
  });
});

describe("a repository's row with a test command that did not run", () => {
  const reportingScan = scanOf(COMMIT_API, { checks: [{ id: "unit", label: "Unit tests", text: "npm test", kind: "test", reportPath: "reports/junit.xml", source: { kind: "scan", detector: "python", file: "pytest.ini", quote: "pytest" } }] });
  async function stored(checks: unknown[], extra: Record<string, unknown> = {}, scan?: unknown) {
    const w = await world({ autoSave: true, ...(scan === undefined ? {} : { scan }) });
    const { started } = await startEnvironmentSession(w.deps, PROJECT, { requestId: REQUEST });
    await w.record(started.taskId, report("api", COMMIT_API, { checks: checks.map((check) => ({ ...(check as object), text: "npm test" })), ...extra }));
    const row = (await w.store.get(environmentRepoRowKey(w.scope(started.taskId), "api")))?.["row"] as { verified: boolean; outcome: string; notes: string[] };
    return { ...row, saved: (await readEnvironment(w.store, ORG, PROJECT, API)).state };
  }
  it("a test command that exited `not found` is not verified, and the row says why", async () => {
    const row = await stored([test({ result: { status: "failed", seconds: 1 } })], {}, reportingScan);
    expect(row.verified).toBe(false);
    expect(row.notes.join(" ")).toContain("not saved as verified");
    expect(row.saved).toBe("not_set_up");
  });
  it("a failing test command with no report to count (npm test) stays a verified row, as before", async () => {
    const row = await stored([test({ result: { status: "failed", seconds: 2 } })]);
    expect(row.verified).toBe(true);
    expect(row.notes).toEqual([]);
  });
  it("a test command with no result is not verified", async () => {
    expect((await stored([test({})])).verified).toBe(false);
  });
  it("a test command that passed keeps the row verified, with no note", async () => {
    const row = await stored([test({ result: { status: "passed", seconds: 2 } })]);
    expect(row.verified).toBe(true);
    expect(row.notes).toEqual([]);
    expect(row.saved).not.toBe("not_set_up");
  });
  it("a test command that ran and had failing tests keeps the row verified (the baseline records those tests)", async () => {
    expect((await stored([test({ result: { status: "failed", seconds: 2 }, tests: counted })])).verified).toBe(true);
  });
  it("a row the worker did not call verified keeps its own words (no extra note about the test command)", async () => {
    const row = await stored([test({})], { verified: false, outcome: "needs_you", reason: "install_failed" });
    expect(row.verified).toBe(false);
    expect(row.notes).toEqual([]);
  });
});

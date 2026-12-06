// A project check that fails after the change, with no before (a fresh hosted workspace has no history), is rerun ONCE on the unchanged code: failed there too is "already failing", passed there is a regression (the agent's to
// fix), and a check that could not be measured stays a failure. Only failing checks are rerun, once each, inside half of the round's budget.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ProjectCommand } from "@agentx/contracts";
import { runChecks, planChecks, type CheckRunners } from "../../packages/worker/src/verification/checks.js";
import { projectCheckKey, type CheckHistory } from "../../packages/worker/src/verification/check-history.js";
import { failureSignatureOf, measureProjectBefore, withMeasuredProjectBefore, type MeasuredBefore } from "../../packages/worker/src/verification/project-before.js";
import type { OriginalCode } from "../../packages/worker/src/verification/original-code.js";

const command = (name: string): ProjectCommand => ({ cwd: ".", executable: "node", args: [name], timeoutSeconds: 600 });
const COMMANDS = [command("unit.js"), command("lint.js")];
const noHistory: CheckHistory = { lastOutcomes: {}, preparedKeys: [] };

/** Runners whose answer depends on whether the original code is shown: `changed` maps a command's script to its exit code on the candidate, `original` on the original code. */
function world(changed: Record<string, number>, original: Record<string, number>, output: { changed?: Record<string, string>; original?: Record<string, string> } = {}) {
  let showingOriginal = false;
  const ran: Array<{ script: string; original: boolean }> = [];
  const runners: CheckRunners = {
    runProjectCommand: async (entry) => { const script = entry.args[0]!; ran.push({ script, original: showingOriginal }); return { exitCode: (showingOriginal ? original : changed)[script] ?? 0, timedOut: false, stdout: (showingOriginal ? output.original : output.changed)?.[script] ?? "", stderr: "" }; },
    runAgentCommand: async () => ({ exitCode: 0, timedOut: false, output: "" }),
  };
  const budgets: number[] = [];
  const originalCode: OriginalCode = { run: async (work) => { showingOriginal = true; try { return await work(); } finally { showingOriginal = false; } } };
  const round = (plan = planChecks(COMMANDS, { firstRuns: () => [] }, noHistory), measured = new Map<string, MeasuredBefore>(), code: OriginalCode | "none" = originalCode, budgetMs = 60_000) => (async () => {
    const ranRound = await runChecks(plan, runners, { budgetMs, signal: new AbortController().signal });
    budgets.push(budgetMs);
    return { plan, measured, entries: await measureProjectBefore({ plan, entries: ranRound.entries, measured, originalCode: code === "none" ? undefined : code, runners, budgetMs, signal: new AbortController().signal }) };
  })();
  return { ran, round };
}

describe("a failing project check with no before is measured on the unchanged code", () => {
  it("failed there too: already failing (not the change's failure)", async () => {
    const w = world({ "unit.js": 1 }, { "unit.js": 1 });
    const { entries } = await w.round();
    expect(entries[0]).toMatchObject({ id: "readiness:0", before: "failed", after: "failed", class: "already_failing" });
    expect(entries[1]).toMatchObject({ after: "passed", class: "passing" });
  });

  it("passed there, fails now: a regression, still the change's to fix", async () => {
    const w = await world({ "unit.js": 1 }, { "unit.js": 0 }).round();
    expect(w.entries[0]).toMatchObject({ before: "passed", after: "failed", class: "regression" });
  });

  it("only the failing check is rerun, once, and a passing round reruns nothing", async () => {
    const w = world({ "unit.js": 1 }, { "unit.js": 1 });
    await w.round();
    expect(w.ran.filter((entry) => entry.original)).toEqual([{ script: "unit.js", original: true }]);
    const passing = world({}, {});
    await passing.round();
    expect(passing.ran.some((entry) => entry.original)).toBe(false);
  });

  it("a second round of the same task uses what was measured and does not rerun it", async () => {
    const w = world({ "unit.js": 1 }, { "unit.js": 1 });
    const first = await w.round();
    const next = withMeasuredProjectBefore(planChecks(COMMANDS, { firstRuns: () => [] }, noHistory), first.measured);
    expect(next.projectBefore?.[0]).toBe("failed");
    const second = await w.round(next, first.measured);
    expect(second.entries[0]).toMatchObject({ before: "failed", class: "already_failing" });
    expect(w.ran.filter((entry) => entry.original)).toHaveLength(1);
  });

  it("with no original code to show, the failure stays a failure of unknown cause (never excused)", async () => {
    const w = await world({ "unit.js": 1 }, { "unit.js": 1 }).round(undefined, undefined, "none");
    expect(w.entries[0]).toMatchObject({ before: "unknown", class: "failing_no_before" });
  });

  it("the reruns are held to half of the round's budget", async () => {
    const seen: number[] = [];
    const runners: CheckRunners = { runProjectCommand: async () => ({ exitCode: 1, timedOut: false, stdout: "", stderr: "" }), runAgentCommand: async () => ({ exitCode: 0, timedOut: false, output: "" }) };
    const plan = planChecks(COMMANDS, { firstRuns: () => [] }, noHistory);
    const ranRound = await runChecks(plan, runners, { budgetMs: 10_000, signal: new AbortController().signal });
    const spy: CheckRunners = { ...runners, runProjectCommand: async (entry, signal, session) => { seen.push(entry.timeoutSeconds); return runners.runProjectCommand(entry, signal, session); } };
    await measureProjectBefore({ plan, entries: ranRound.entries, measured: new Map(), originalCode: { run: (work) => work() }, runners: spy, budgetMs: 10_000, signal: new AbortController().signal });
    expect(Math.max(...seen)).toBeLessThanOrEqual(5);
    expect(projectCheckKey(COMMANDS[0]!)).not.toBe(projectCheckKey(COMMANDS[1]!));
  });
});


/** A check that exits with the given codes and, with a report named on its command line, writes a junit file listing the given failing tests (undefined: writes no report). */
function reportWorld(input: { changed: { code: number; failing?: string[] }; original: { code: number; failing?: string[] } }, dir: string) {
  const reported = command("unit.js");
  const withReport: ProjectCommand = { ...reported, args: ["unit.js", "--junitxml", "junit.xml"] };
  let showingOriginal = false;
  const xml = (failing: string[]) => `<testsuite name="s">${["ok", ...failing].map((name) => `<testcase classname="s" name="${name}">${failing.includes(name) ? "<failure message=\"boom\"/>" : ""}</testcase>`).join("")}</testsuite>`;
  const runners: CheckRunners = {
    runProjectCommand: async () => {
      const side = showingOriginal ? input.original : input.changed;
      if (side.failing !== undefined) await writeFile(join(dir, "junit.xml"), xml(side.failing));
      return { exitCode: side.code, timedOut: false, stdout: "", stderr: "" };
    },
    runAgentCommand: async () => ({ exitCode: 0, timedOut: false, output: "" }),
  };
  // As the worker's own hook does (`beforeOriginalRuns`): the change's report files are deleted before the original code runs.
  const originalCode: OriginalCode = { run: async (work) => { await rm(join(dir, "junit.xml"), { force: true }); showingOriginal = true; try { return await work(); } finally { showingOriginal = false; } } };
  const run = async () => {
    const plan = planChecks([withReport], { firstRuns: () => [] }, noHistory);
    const startedAt = Date.now() - 1_000;
    const ran = await runChecks(plan, runners, { budgetMs: 60_000, signal: new AbortController().signal });
    const entries = await measureProjectBefore({ plan, entries: ran.entries, measured: new Map(), originalCode, runners, budgetMs: 60_000, signal: new AbortController().signal, rootPath: dir, roundStartedAtMs: startedAt });
    return entries;
  };
  return { run };
}

describe("failing both times is not always the same failure", () => {
  const dirs: string[] = [];
  afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
  const temp = async () => { const dir = await mkdtemp(join(tmpdir(), "project-before-")); dirs.push(dir); return dir; };

  it("a command that could not run (127) after the change but ran before: the change broke it", async () => {
    const entries = (await world({ "unit.js": 127 }, { "unit.js": 0 }).round()).entries;
    expect(entries[0]).toMatchObject({ before: "passed", class: "regression" });
    const ranBefore = (await world({ "unit.js": 127 }, { "unit.js": 1 }).round()).entries;
    expect(ranBefore[0]).toMatchObject({ before: "failed", after: "failed", class: "regression" });
  });

  it("a command that could not run both times is the environment's: already failing", async () => {
    const entries = (await world({ "unit.js": 127 }, { "unit.js": 127 }).round()).entries;
    expect(entries[0]).toMatchObject({ class: "already_failing" });
  });

  it("a test that fails after the change and did not fail before is a regression inside an already failing check", async () => {
    const dir = await temp();
    const entries = await reportWorld({ changed: { code: 1, failing: ["a", "b"] }, original: { code: 1, failing: ["a"] } }, dir).run();
    expect(entries[0]).toMatchObject({ before: "failed", after: "failed", class: "regression" });
  });

  it("the same failing tests (or fewer) stay already failing", async () => {
    const dir = await temp();
    expect((await reportWorld({ changed: { code: 1, failing: ["a"] }, original: { code: 1, failing: ["a", "b"] } }, dir).run())[0]).toMatchObject({ class: "already_failing" });
    expect((await reportWorld({ changed: { code: 1, failing: ["a"] }, original: { code: 1, failing: ["a"] } }, dir).run())[0]).toMatchObject({ class: "already_failing" });
  });

  it("failing tests after the change with no readable report before: not the same failure", async () => {
    const dir = await temp();
    const entries = await reportWorld({ changed: { code: 1, failing: ["a"] }, original: { code: 1 } }, dir).run();
    expect(entries[0]).toMatchObject({ class: "regression" });
  });

  it("the change's own report is put back after the original code ran", async () => {
    const dir = await temp();
    await reportWorld({ changed: { code: 1, failing: ["a"] }, original: { code: 1, failing: ["old"] } }, dir).run();
    const text = await readFile(join(dir, "junit.xml"), "utf8");
    expect(text).toContain("name=\"a\"");
    expect(text).not.toContain("old");
  });

  it("a report only the original code wrote is removed, not left for the evidence to read", async () => {
    const dir = await temp();
    await reportWorld({ changed: { code: 1 }, original: { code: 1, failing: ["old"] } }, dir).run();
    await expect(readFile(join(dir, "junit.xml"), "utf8")).rejects.toThrow();
  });
});

describe("with no test report, failed both times is compared by the output's failure lines, never by exit status alone", () => {
  const BEFORE = "\u001b[31m FAIL \u001b[39m tests/a.test.ts > adds (12ms)\n ✓ tests/b.test.ts (3 tests) 40ms\n Tests  1 failed | 3 passed\n Duration 1.52s";
  it("the same failing test, with other times and a new passing test file: already failing", async () => {
    const after = " FAIL  tests/a.test.ts > adds (19ms)\n ✓ tests/b.test.ts (3 tests) 51ms\n ✓ tests/new.test.ts (2 tests) 8ms\n Tests  1 failed | 5 passed\n Duration 2.01s";
    const w = await world({ "unit.js": 1 }, { "unit.js": 1 }, { changed: { "unit.js": after }, original: { "unit.js": BEFORE } }).round();
    expect(w.entries[0]).toMatchObject({ before: "failed", class: "already_failing" });
  });

  it("failed before for one test and after for another: a regression (the change's to fix)", async () => {
    const after = " FAIL  tests/a.test.ts > adds (12ms)\n FAIL  tests/b.test.ts > subtracts (2ms)\n Tests  2 failed | 2 passed";
    const w = await world({ "unit.js": 1 }, { "unit.js": 1 }, { changed: { "unit.js": after }, original: { "unit.js": BEFORE } }).round();
    expect(w.entries[0]).toMatchObject({ before: "failed", class: "regression" });
  });

  it("a missing secret the original code's run did not name is a regression (the change made it needed)", async () => {
    const w = await world({ "unit.js": 1 }, { "unit.js": 1 }, { changed: { "unit.js": `${BEFORE}\nError: STRIPE_TEST_KEY is not set` }, original: { "unit.js": BEFORE } }).round();
    expect(w.entries[0]).toMatchObject({ class: "regression" });
  });

  it("the signature keeps failure lines only, with every token that holds a digit blanked and paths kept", () => {
    expect(failureSignatureOf("ok 1 - adds\nnot ok 2 - subtracts\nsrc/a.ts(12,5): error TS2322: Type\nDone in 3.2s")).toEqual(["not ok # - subtracts", "src/a.ts(#,#): error #: Type"]);
  });
});

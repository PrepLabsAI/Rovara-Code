// A project check that fails after the change, with no before (a fresh hosted workspace has no history), is rerun ONCE on the unchanged code: failed there too is "already failing", passed there is a regression (the agent's to
// fix), and a check that could not be measured stays a failure. Only failing checks are rerun, once each, inside half of the round's budget.
import { describe, expect, it } from "vitest";
import type { CheckOutcome, ProjectCommand } from "@agentx/contracts";
import { runChecks, planChecks, type CheckRunners } from "../../packages/worker/src/verification/checks.js";
import { projectCheckKey, type CheckHistory } from "../../packages/worker/src/verification/check-history.js";
import { measureProjectBefore, withMeasuredProjectBefore } from "../../packages/worker/src/verification/project-before.js";
import type { OriginalCode } from "../../packages/worker/src/verification/original-code.js";

const command = (name: string): ProjectCommand => ({ cwd: ".", executable: "node", args: [name], timeoutSeconds: 600 });
const COMMANDS = [command("unit.js"), command("lint.js")];
const noHistory: CheckHistory = { lastOutcomes: {}, preparedKeys: [] };

/** Runners whose answer depends on whether the original code is shown: `changed` maps a command's script to its exit code on the candidate, `original` on the original code. */
function world(changed: Record<string, number>, original: Record<string, number>) {
  let showingOriginal = false;
  const ran: Array<{ script: string; original: boolean }> = [];
  const runners: CheckRunners = {
    runProjectCommand: async (entry) => { const script = entry.args[0]!; ran.push({ script, original: showingOriginal }); return { exitCode: (showingOriginal ? original : changed)[script] ?? 0, timedOut: false, stdout: "", stderr: "" }; },
    runAgentCommand: async () => ({ exitCode: 0, timedOut: false, output: "" }),
  };
  const budgets: number[] = [];
  const originalCode: OriginalCode = { run: async (work) => { showingOriginal = true; try { return await work(); } finally { showingOriginal = false; } } };
  const round = (plan = planChecks(COMMANDS, { firstRuns: () => [] }, noHistory), measured = new Map<string, CheckOutcome>(), code: OriginalCode | "none" = originalCode, budgetMs = 60_000) => (async () => {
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

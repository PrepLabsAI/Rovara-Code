// A project check that FAILED after the change and has no `before` (a fresh hosted workspace holds no history, so every `before` is unknown and the class would be `failing_no_before`, which counts as the change's own failure) is
// rerun ONCE on the unchanged code, inside the round's own time budget, the way D-16 measures an agent command's before (original-code.ts shows the original files and puts the agent's back exactly). What the original code
// answered becomes the check's `before`, and the class follows from the one rule (`classifyCheck`): failed before is `already_failing` (it does not block, and says so), passed before is a `regression` (the agent's to fix, as
// ever). A check that could not be measured keeps its unknown `before` and stays a failure: a regression is never excused for want of a measurement. Only failing checks are rerun, so a passing round costs nothing more.
//
// "Failed both times" is never read as "the same failure" when the two runs can be told apart:
//   - a check that could not RUN on one side (exit 126 or 127, a program that would not start) and ran on the other is a different failure: the change broke it (it deleted a script) or fixed the environment;
//   - when the check's own test report (the file its command line names) is readable on both sides, a test that fails after the change and did not fail before is a regression, whatever else failed before; a report that
//     lists failing tests after the change and cannot be read before is the same (the old run died before it reported);
//   - without a report, the failure lines of the output are compared (`failureSignatureOf`): a line that reads as a failure (FAIL, error, ×, not ok, panic, missing, not set, not found...) after the change, with every token
//     that holds a digit blanked (counts, times, line numbers, temporary names), that no output line of the original code's run matches is a different failure, so a regression. Exit status alone is never the comparison:
//     a suite that failed before for one test and fails after for another must not read as "already failing". Paths are kept (both runs share the workspace), so a new failing file is told apart. Comparing line by line
//     rather than a fixed tail keeps the order of a parallel runner from mattering, and only failure lines are read, so a test file the change added (a new "PASS" line) is not a difference.
// The check's own report files (junit, SARIF, coverage) are saved before the original code runs and put back after, so the evidence that reads them next reads THIS change's reports, never the old code's.
import { constants } from "node:fs";
import { lstat, open, realpath, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { classifyCheck, readFailingTestIds, type CheckEntry, type CheckOutcome, type FailingIdsRead, type ProjectCommand } from "@agentx/contracts";
import { declaredReportPaths } from "./check-report-paths.js";
import { projectCheckKey } from "./check-history.js";
import { readCheckTests } from "./check-tests.js";
import { runChecks, withCheckIds, type CheckPlan, type CheckRunners } from "./checks.js";
import { isWorkspaceUnsafe, type OriginalCode } from "./original-code.js";
import { containedReportPath } from "./report-file.js";
import { isFailingState, testStatesOf } from "./test-states.js";

/** The share of a round's budget the before reruns may use (the same as an agent command's), so the after runs always have time left. */
export const PROJECT_BEFORE_BUDGET_SHARE = 0.5;
/** The largest report file saved and put back around a before run. A bigger one cannot be put back, so it is never overwritten by guesswork: it is removed (the evidence then says it has none). */
const SAVED_REPORT_MAX_BYTES = 64 * 1024 * 1024;

/** What the original code answered for one command: the outcome (the check's `before`), whether the command could not run at all, the tests that failed (undefined: no readable report), and its output's failure lines. */
export interface MeasuredBefore {
  outcome: CheckOutcome; couldNotRun: boolean; failing?: readonly string[] | undefined; signature?: readonly string[] | undefined;
  /** The failure lines of the original code's output that are not a test named by id nor a passed test's line (compared only when both runs named their failing tests by id). */
  otherLines?: readonly string[] | undefined;
  /** What the runner printed of the failing test ids on the original code (`readFailingTestIds`). */
  outputRead?: FailingIdsRead | undefined;
}

/** A line of check output that reads as a failure (a test runner's FAIL or ×, a compiler's or linter's error, a missing program or setting). */
const FAILURE_LINE = /\b(?:fail(?:s|ed|ing|ure|ures)?|errors?|exception|panic(?:ked)?|not ok|missing|not set|not found|not defined|assert(?:ion)?)\b|[×✕✗✖]/iu;
// eslint-disable-next-line no-control-regex -- ANSI colour codes are stripped before lines are compared.
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/gu;
/** At most this many failure lines are kept of one output (the output is already cut to its tail). */
const SIGNATURE_LINES_MAX = 2_000;

/** The output's failure lines, normalized so two runs of the same failure match: colours removed, every token holding a digit blanked, spaces collapsed. Lines the same after that are kept once. */
export function failureSignatureOf(output: string): string[] {
  const lines = new Set<string>();
  for (const line of output.replace(ANSI, "").split(/\r?\n/u)) {
    if (!FAILURE_LINE.test(line)) continue;
    const normal = line.replace(/[\p{L}\p{N}_.-]*\p{N}[\p{L}\p{N}_.-]*/gu, "#").replace(/\s+/gu, " ").trim();
    if (normal !== "") lines.add(normal);
    if (lines.size >= SIGNATURE_LINES_MAX) break;
  }
  return [...lines];
}

/** A verbose runner's line for a test that passed (`tests/test_x.py::test_rejects_bad_input_error PASSED`): its NAME may hold a word that reads as a failure ("error", "fail"), and a test the change added is no difference between two runs. */
const PASSED_TEST_LINE = /\b(?:PASSED|XPASS)\b|^\s*(?:ok\b|✓|✔)|\.\.\. ok\s*$/u;
/** The runner's own lines that name a failing test (`FAILED path::name - why`, `FAIL: name (dotted.path)`): compared by test id, not as text, so a changed reason or another number never reads as another failure. */
const TEST_ID_LINE = /^\s*(?:(?:FAILED|ERROR)\s+\S+::\S+|(?:FAIL|ERROR): \S+ \([A-Za-z_][\w.]*\))/u;
/** The failure lines of an output that are neither a failing test named by id (those are compared by id) nor a passed test's line: what a non-test failure (an import error, a missing file) looks like in both runs. */
function otherFailureLinesOf(output: string): string[] {
  return failureSignatureOf(output.split(/\r?\n/u).filter((line) => !TEST_ID_LINE.test(line) && !PASSED_TEST_LINE.test(line)).join("\n"));
}

const FAILED = (outcome: CheckOutcome): boolean => outcome === "failed" || outcome === "timed_out";
const indexOf = (entry: Pick<CheckEntry, "id">): number | undefined => { const match = /^readiness:(\d+)$/u.exec(entry.id); return match === null ? undefined : Number(match[1]); };

/** Whether a run's own words say the command never ran: the shell refused it (126, 127) or the worker could not start the program. */
function couldNotRunBy(entry: Pick<CheckEntry, "exitCode" | "output">): boolean {
  return entry.exitCode === 126 || entry.exitCode === 127 || /^spawn \S+ E[A-Z]+$/u.test(entry.output.trim());
}

/** The plan with every measured before in place of an unknown one (a later round of the same task does not rerun what was already measured). */
export function withMeasuredProjectBefore(plan: CheckPlan, measured: ReadonlyMap<string, MeasuredBefore>): CheckPlan {
  if (plan.source !== "project" || plan.readiness === undefined || measured.size === 0) return plan;
  return { ...plan, projectBefore: plan.readiness.map((command, index) => { const known = plan.projectBefore?.[index] ?? "unknown"; return known === "unknown" ? measured.get(projectCheckKey(command))?.outcome ?? known : known; }) };
}

/** The names of the tests a command's own report lists as failing, or undefined when it names no report or none can be read (never throws). */
async function failingTestsOf(root: string | undefined, command: ProjectCommand, notBeforeMs: number | undefined): Promise<string[] | undefined> {
  if (root === undefined || notBeforeMs === undefined) return undefined;
  const read = await readCheckTests(root, command, { notBeforeMs });
  return read === undefined ? undefined : [...testStatesOf(read.report)].filter(([, state]) => isFailingState(state)).map(([id]) => id);
}

interface SavedReport { path: string; bytes: Buffer | undefined }

/** The saved state of one declared report path: its bytes, or "absent" (no file now), or undefined when the path is unsafe (the evidence cannot read it either, so it is left alone). */
async function saveReport(root: string, command: ProjectCommand, declared: string): Promise<SavedReport | undefined> {
  const contained = await containedReportPath(root, command.cwd, declared);
  if (contained === undefined) return undefined;
  if (contained === "missing") {
    const target = resolve(root, command.cwd, declared);
    return { path: join(await realpath(dirname(target)), basename(target)), bytes: undefined };
  }
  const handle = await open(contained.path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    // Too large to hold: remembered as "to be removed" rather than left holding the old code's report.
    return { path: contained.path, bytes: info.isFile() && info.size <= SAVED_REPORT_MAX_BYTES ? await handle.readFile() : undefined };
  } finally { await handle.close(); }
}

/** The bytes of every report file the commands declare (or that they are absent), read through the contained, link-refusing path. */
async function saveReports(root: string, commands: readonly ProjectCommand[]): Promise<SavedReport[]> {
  const saved = new Map<string, SavedReport>();
  for (const command of commands) {
    for (const declared of declaredReportPaths(command)) {
      // A report that cannot be read here is not put back; the evidence reads what is there, as it always did.
      const one = await saveReport(root, command, declared).catch(() => undefined);
      if (one !== undefined && !saved.has(one.path)) saved.set(one.path, one);
    }
  }
  return [...saved.values()];
}

/** Puts every saved report back as it was (or removes the one the original code's run made where there was none). A file that cannot be put back is removed, so the evidence never reads the old code's report as this change's. */
async function restoreReports(saved: readonly SavedReport[]): Promise<void> {
  for (const report of saved) {
    try {
      const info = await lstat(report.path).catch(() => undefined);
      if (info !== undefined && !info.isFile()) continue;
      if (report.bytes === undefined) { if (info !== undefined) await rm(report.path, { force: true }); continue; }
      try {
        const handle = await open(report.path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o644);
        try { await handle.writeFile(report.bytes); } finally { await handle.close(); }
      } catch { await rm(report.path, { force: true }).catch(() => undefined); }
    } catch { /* nothing more can be done for this path */ }
  }
}

/**
 * No report to read the tests from. When the runner printed the failing tests by id on BOTH sides, a test that fails now and did not fail before is the change's; the same ids, or fewer, are the old failures; and a failure line that is
 * not a test (a missing import, a missing file) must still be one the original code's output had. When either side's ids cannot be read whole (an id with a space, a collection error, a run stopped early, another runner's lines) or
 * are not printed, the whole failure lines decide, as before ids were read: a failure line the original code's output did not have is a different failure (fail closed when the before's lines were not kept).
 */
function sameFailuresWithoutReport(entry: CheckEntry, measured: MeasuredBefore): boolean {
  const after = readFailingTestIds(entry.output);
  if (after.kind === "ids" && measured.outputRead?.kind === "ids") {
    if (measured.otherLines === undefined) return false;
    const knownOther = new Set(measured.otherLines);
    const beforeIds = new Set(measured.outputRead.ids);
    return after.ids.every((id) => beforeIds.has(id)) && otherFailureLinesOf(entry.output).every((line) => knownOther.has(line));
  }
  if (measured.signature === undefined) return false;
  const known = new Set(measured.signature);
  return failureSignatureOf(entry.output).every((line) => known.has(line));
}

/** The class of a failing check once its before is measured: the one rule, then a different failure (could not run on one side only, or a test that did not fail before) is the change's. */
function classOfMeasured(entry: CheckEntry, measured: MeasuredBefore, afterFailing: readonly string[] | undefined): CheckEntry["class"] {
  const base = classifyCheck(measured.outcome, entry.after);
  if (base !== "already_failing") return base;
  if (measured.couldNotRun !== couldNotRunBy(entry)) return "regression";
  if (afterFailing === undefined || afterFailing.length === 0) return sameFailuresWithoutReport(entry, measured) ? base : "regression";
  if (measured.failing === undefined) return "regression";
  const before = new Set(measured.failing);
  return afterFailing.some((name) => !before.has(name)) ? "regression" : base;
}

/**
 * Measures the before of the round's failing project checks that have none, once each (`measured` keeps the answers for the task's later rounds), and reads every measured failing check against its before (see the top of the
 * file). Never throws except for an unsafe workspace, which the caller must not go on from. Nothing is measured without the original code (no repository commit known), after a stop, or when nothing failed without a before.
 * `rootPath` (where the checks' reports are written) and `roundStartedAtMs` let the tests that failed be named and the report files be kept; without them only the exit status is compared.
 */
export async function measureProjectBefore(input: {
  plan: CheckPlan; entries: readonly CheckEntry[]; measured: Map<string, MeasuredBefore>; originalCode: OriginalCode | undefined; runners: CheckRunners; budgetMs: number; signal: AbortSignal;
  rootPath?: string | undefined; roundStartedAtMs?: number | undefined; onDiagnostic?: ((message: string) => void) | undefined;
}): Promise<CheckEntry[]> {
  const { plan, entries, measured } = input;
  if (plan.source !== "project" || plan.readiness === undefined || input.signal.aborted) return [...entries];
  const readiness = plan.readiness;
  const commandOf = (entry: CheckEntry): ProjectCommand | undefined => { const index = indexOf(entry); return index === undefined || entry.source !== "project" ? undefined : readiness[index]; };
  const root = input.runners.reportRoot?.() ?? input.rootPath;
  // The tests that fail after the change, read before the original code runs (its run writes the same report files).
  const afterFailing = new Map<string, readonly string[] | undefined>();
  for (const entry of entries) {
    const command = commandOf(entry);
    if (command !== undefined && FAILED(entry.after) && (entry.before === "unknown" || measured.has(projectCheckKey(command)))) afterFailing.set(entry.id, await failingTestsOf(root, command, input.roundStartedAtMs));
  }
  const wanted = entries.flatMap((entry) => {
    const command = commandOf(entry);
    return command !== undefined && entry.before === "unknown" && FAILED(entry.after) && !measured.has(projectCheckKey(command)) ? [command] : [];
  });
  const unique = [...new Map(wanted.map((command) => [projectCheckKey(command), command])).values()];
  // Each rerun is named as the first check that runs the command (the clean round keeps its report under that id).
  const idOf = (command: ProjectCommand): string => entries.find((entry) => { const own = commandOf(entry); return own !== undefined && projectCheckKey(own) === projectCheckKey(command); })?.id ?? "readiness:0";
  if (unique.length > 0 && input.originalCode !== undefined) await measureOnOriginal(input, unique.map((command) => ({ command, id: idOf(command) })), root);
  return entries.map((entry) => {
    const command = commandOf(entry);
    const known = command === undefined || !FAILED(entry.after) ? undefined : measured.get(projectCheckKey(command));
    return known === undefined ? entry : { ...entry, before: known.outcome, class: classOfMeasured(entry, known, afterFailing.get(entry.id)) };
  });
}

/** Reruns the commands once on the original code, keeping the check reports the change's own run wrote. */
async function measureOnOriginal(input: Parameters<typeof measureProjectBefore>[0], unique: ReadonlyArray<{ command: ProjectCommand; id: string }>, root: string | undefined): Promise<void> {
  const original = input.originalCode!;
  const saved = root === undefined ? [] : await saveReports(root, unique.map((entry) => entry.command));
  const allowed = input.budgetMs * PROJECT_BEFORE_BUDGET_SHARE;
  const started = Date.now();
  let unsafe = false;
  try {
    await original.run(async () => {
      for (const { command, id } of unique) {
        const began = Date.now();
        const round = await runChecks({ source: "project", readiness: [command], projectBefore: ["unknown"] }, withCheckIds(input.runners, [id]), { budgetMs: Math.max(0, allowed - (began - started)), signal: input.signal });
        const entry = round.entries[0];
        if (entry === undefined || entry.after === "not_run" || entry.after === "unknown") continue;
        input.measured.set(projectCheckKey(command), { outcome: entry.after, couldNotRun: couldNotRunBy(entry), failing: FAILED(entry.after) ? await failingTestsOf(input.runners.reportRoot?.() ?? root, command, began) : undefined, signature: failureSignatureOf(entry.output), otherLines: otherFailureLinesOf(entry.output), outputRead: readFailingTestIds(entry.output) });
      }
    });
  } catch (error) {
    if (isWorkspaceUnsafe(error)) { unsafe = true; throw error; }
    try { input.onDiagnostic?.(`Rovara could not run the failing checks on the original code, so they have no before result: ${error instanceof Error ? error.message : String(error)}`); } catch { /* Reporting must not break the round. */ }
  } finally {
    // An unsafe workspace is not written again (nothing in it may be touched).
    if (!unsafe) await restoreReports(saved);
  }
}

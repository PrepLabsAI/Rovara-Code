// ONE-PROOF-PATH-DESIGN-1213, step P2 (section 2.2): in the clean proof round ONLY, ask the project's test runner for its own structured report, using the stack table's runner rows (`@agentx/stacks`), and keep one result per test.
// Nothing here decides a verdict (P3 reads these); this file only records what each runner said, and keeps the check's own result exactly what it would have been without the flag:
//   TRUST    the report lands in a folder Rovara made for the side (a nonce subfolder, outside the checkout, mounted into the side's container and nowhere else), is read without following a link, is size-capped, parsed strictly by the
//            shared parsers, and trusted only if it agrees with the exit code (a passing run has no failing test; a failing run has one). A missing, cut or garbled report is "no structured report", never a guess. A test can still lie
//            about itself from inside the runner: the report is no more trusted than the output, and the decision "this test checks the requirement" stays with the reviewer.
//   SAFETY   the flag is added only where it provably reaches the runner (`allows`), never when the command already names its own report, and always BEFORE a `--`. A run that exits non-zero and wrote no report, fast (a runner that refused
//            the flag does so at once), is run once more without it and THAT run is the check's result; a command whose run timed out is never run again. `go test -json`'s output is turned back into the text `go test` prints, so every
//            other reader of the check's output sees what it always saw.
import { randomBytes } from "node:crypto";
import { mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { STACK_ROWS, type CommandLike, type ReportRow, type RunnerRow, type SideFiles } from "@agentx/stacks";
import { isValidTestId, redactText, testIdOf, totalsOf, COMMAND_RUN_TESTS_MAX, TEST_RESULT_MESSAGE_MAX, type CommandRunReport, type ProjectCommand, type ReportNoneReason, type TestResult, type TestResultStatus } from "@agentx/contracts";
import { goEventsAsText, readBuildFolders, readGoJson, readReportFileOf, readReportFolderOf, reportFoldersOf, snapshotOf, type FolderSnapshot, type Read } from "./runner-report-readers.js";
import type { ParsedTestReport, ReportedTest } from "./test-report.js";
import { withTestIds } from "./test-ids.js";

/** What a project command's run returns (the clean round's runners). */
export interface RunOutput { exitCode: number | null; timedOut: boolean; stdout: string; stderr: string; refused?: string }

/** The folders of one side of the round: its checkout, and the folder Rovara made for reports (mounted into the side's container; the checkout and this folder are the container's only writable mounts). */
export interface ReportFolders { rootPath: string; reportsRoot: string }

const ALL_RUNNERS: readonly RunnerRow[] = [...new Map(STACK_ROWS.flatMap((row) => row.tests.runners).map((runner) => [runner.id, runner])).values()];
const READ_KIND = { junit: "junit", "vitest-json": "vitest-json", "jest-json": "jest-json", "gotest-json": "go-json", trx: "trx", "rspec-json": "rspec-json", "libtest-json": "libtest-json", "records-folder": "junit" } as const;
type ReportKind = (typeof READ_KIND)[keyof typeof READ_KIND];
/** A run that exits non-zero without a report and ran for less than this share of its time limit is a refused flag (a usage error comes at once); a longer one is a crash, and its result stands. */
const REFUSAL_SHARE_OF_TIMEOUT = 0.5;

const likeOf = (command: ProjectCommand): CommandLike => ({ executable: command.executable, args: command.args, ...(command.env === undefined ? {} : { env: command.env }) });
const withLike = (command: ProjectCommand, like: CommandLike): ProjectCommand => ({ ...command, executable: like.executable, args: [...like.args], ...(like.env === undefined ? {} : { env: { ...like.env } }) });

/** The files of one command's own folder in the side's checkout, for a runner row's questions (`package.json` of the folder the command runs in). Never follows a link out of the checkout; at most 1 MiB. */
function sideFilesOf(rootPath: string, cwd: string): SideFiles {
  return {
    async read(path) {
      try {
        const real = await realpath(resolve(rootPath, cwd, path));
        const root = await realpath(rootPath);
        if (real !== root && !real.startsWith(`${root}/`)) return undefined;
        const info = await stat(real);
        return info.isFile() && info.size <= 1_048_576 ? await readFile(real, "utf8") : undefined;
      } catch { return undefined; }
    },
  };
}

async function runnerOf(command: ProjectCommand, side: SideFiles): Promise<RunnerRow | undefined> {
  for (const runner of ALL_RUNNERS) if (await runner.matches(likeOf(command), side)) return runner;
  return undefined;
}

/** One line, redacted, cut: the failure text a report kept for a test. */
export const messageOf = (text: string): string => redactText(text).replace(/\s+/gu, " ").trim().slice(0, TEST_RESULT_MESSAGE_MAX);
const STATUS: Record<ReportedTest["status"], TestResultStatus> = { passed: "passed", failed: "failed", skipped: "skipped", errored: "error" };
const ORDER: Record<TestResultStatus, number> = { error: 0, failed: 1, skipped: 2, passed: 3 };

/** The per-test results of a parsed report, in the order the pack keeps them (errored, failed, skipped, passed) and cut at the per-run limit. Totals count every test the report held, including one whose id is not valid (never listed) or past the cut. */
export async function resultsOf(parsed: ParsedTestReport, context: { root: string; cwd: string }): Promise<{ totals: ReturnType<typeof totalsOf>; tests: TestResult[]; truncated: boolean }> {
  const named = await withTestIds(parsed, context);
  const all = named.tests.map((test) => ({ test, id: testIdOf(test), status: STATUS[test.status] }));
  const totals = totalsOf(all);
  const listed = all.filter((entry) => isValidTestId(entry.id)).sort((a, b) => ORDER[a.status] - ORDER[b.status]).slice(0, COMMAND_RUN_TESTS_MAX);
  const tests = listed.map((entry): TestResult => {
    const message = entry.status === "passed" || entry.test.failureText === undefined ? "" : messageOf(entry.test.failureText);
    return { id: entry.id, status: entry.status, ...(message === "" ? {} : { message }) };
  });
  return { totals, tests, truncated: tests.length < all.length };
}

/**
 * DEEP-CHECK-PROOF-DROP-1224 F1: each failing test's own failure text, whole, by test id, for TESTPROOF's per-test reading of a run on the original code. The report's `message` is one line of 300 characters for the pack: it can lose the
 * rest of a failure, so it never says that nothing else failed. Kept beside the report object in this process only: never in the pack, a log or a message. One entry per failing case of the id; undefined where its text is missing or cut.
 */
const FAILURE_TEXTS = new WeakMap<CommandRunReport, ReadonlyMap<string, ReadonlyArray<string | undefined>>>();
export const failureTextsOf = (report: CommandRunReport | undefined): ReadonlyMap<string, ReadonlyArray<string | undefined>> => (report === undefined ? undefined : FAILURE_TEXTS.get(report)) ?? new Map();
/** The report kinds whose reader says when a failure text is cut (`failureTextCut`). */
const WHOLE_TEXT_KINDS: ReadonlySet<ReportKind> = new Set<ReportKind>(["junit", "vitest-json", "jest-json"]);

async function failureTextsIn(parsed: ParsedTestReport, at: { root: string; cwd: string }): Promise<ReadonlyMap<string, ReadonlyArray<string | undefined>>> {
  const texts = new Map<string, Array<string | undefined>>();
  for (const test of (await withTestIds(parsed, at)).tests) {
    if (test.status !== "failed" && test.status !== "errored") continue;
    const id = testIdOf(test);
    texts.set(id, [...(texts.get(id) ?? []), test.failureTextCut === true ? undefined : test.failureText]);
  }
  return texts;
}

/** A report that agrees with the exit code: a run that exited 0 has no failing or errored test, and one that did not has one. */
export const agreesWithExit = (exitCode: number | null, totals: { failed: number; error: number }): boolean => exitCode !== null && (exitCode === 0) === (totals.failed + totals.error === 0);

const noReport = (reason: ReportNoneReason): CommandRunReport => ({ state: "none", reason });
const reasonOf = (read: Extract<Read, { ok: false }>): ReportNoneReason => (read.reason === "missing" ? "not_written" : read.reason);

/** What one run of a runner-row command gives: the result the check keeps, and what its report said (undefined: no runner row names this command, so nothing is recorded). */
export interface ReportedRun { result: RunOutput; report: CommandRunReport | undefined }

export interface ReportRunInput {
  command: ProjectCommand;
  folders: ReportFolders;
  /** Runs one project command in the side's container. */
  run(command: ProjectCommand): Promise<RunOutput>;
  /** Test seam: the folder name of this run's report (default: random). */
  nonce?: () => string;
  now?: () => number;
}

/** Runs `input.command` through `input.run`, asking its runner for a report when the stack table knows how. Never throws for a report problem; a fault of `run` itself reaches the caller as it is. */
export async function runWithReport(input: ReportRunInput): Promise<ReportedRun> {
  const { command, folders } = input;
  const side = sideFilesOf(folders.rootPath, command.cwd);
  const runner = await runnerOf(command, side);
  if (runner === undefined) return { result: await input.run(command), report: undefined };
  const row = runner.report;
  if (row === undefined) return { result: await input.run(command), report: noReport("no_runner_report") };
  if (row.allows !== undefined && !(await row.allows(likeOf(command), side))) return { result: await input.run(command), report: noReport("flag_not_added") };
  return row.how === "default_folder" ? folderRun(input, runner) : flaggedRun(input, runner);
}

const context = (input: ReportRunInput): { root: string; cwd: string } => ({ root: input.folders.rootPath, cwd: input.command.cwd });

/** The report of a parsed read, as the pack keeps it, or why not. */
async function reportOf(read: Read, input: ReportRunInput, runner: RunnerRow, result: RunOutput, source: "rovara_flag" | "customer_flag" | "default_folder"): Promise<CommandRunReport> {
  if (!read.ok) return noReport(reasonOf(read));
  const kind: ReportKind = READ_KIND[runner.report!.read];
  try {
    const { totals, tests, truncated } = await resultsOf(read.report, context(input));
    if (!agreesWithExit(result.exitCode, totals)) return noReport("disagrees_with_exit");
    const report: CommandRunReport = { state: "read", kind, source, totals, tests, truncated, digest: read.digest };
    if (totals.failed + totals.error > 0 && WHOLE_TEXT_KINDS.has(kind)) FAILURE_TEXTS.set(report, await failureTextsIn(read.report, context(input)));
    return report;
  } catch { return noReport("unreadable"); }
}

/** Gradle and Maven: the command is not changed; the report is the folder the build always writes, and only files the run wrote count. */
async function folderRun(input: ReportRunInput, runner: RunnerRow): Promise<ReportedRun> {
  const from = resolve(input.folders.rootPath, input.command.cwd);
  const tool = runner.id === "gradle-test" ? "gradle" : "maven";
  // No picture before the run means no way to tell a file the run wrote from one that was there: never an empty picture (every file would then look new).
  const before: FolderSnapshot | undefined = await reportFoldersOf(from, tool).then(snapshotOf).catch(() => undefined);
  const result = await input.run(input.command);
  if (result.timedOut) return { result, report: noReport("timed_out") };
  if (before === undefined) return { result, report: noReport("unreadable") };
  const read = await readBuildFolders(from, tool, before, input.folders.rootPath).catch((): Read => ({ ok: false, reason: "unreadable" }));
  return { result, report: await reportOf(read, input, runner, result, "default_folder") };
}

/** A runner that takes a flag: pytest (a variable), vitest, jest, dotnet, PHPUnit and RSpec (arguments), go (`-json`, the output is the report). */
async function flaggedRun(input: ReportRunInput, runner: RunnerRow): Promise<ReportedRun> {
  const { command, folders } = input;
  const row = runner.report!;
  const nonceDir = join(folders.reportsRoot, (input.nonce ?? (() => randomBytes(8).toString("hex")))());
  const realRoot = await realpath(folders.reportsRoot).catch(() => undefined);
  const made = realRoot !== undefined && await mkdir(nonceDir, { mode: 0o755 }).then(() => true, () => false);
  // A reporter of Rovara's own that the flag loads (node:test's, which names each test's file) is written first; one that cannot be written means no flag at all.
  const wrote = made && await writeRowFiles(nonceDir, row.files);
  if (realRoot === undefined || !made || !wrote) {
    if (made) await rm(nonceDir, { recursive: true, force: true }).catch(() => undefined);
    return { result: await input.run(command), report: noReport("flag_not_added") };
  }
  try {
    const flagged = withLike(command, row.apply(likeOf(command), nonceDir));
    const changed = JSON.stringify([flagged.args, flagged.env]) !== JSON.stringify([command.args, command.env]);
    const source = changed ? "rovara_flag" as const : "customer_flag" as const;
    const started = (input.now ?? Date.now)();
    const first = await input.run(flagged);
    if (first.timedOut) return { result: first, report: noReport("timed_out") };
    const read = await readFlagged(runner, nonceDir, realRoot, first).catch((): Read => ({ ok: false, reason: "unreadable" }));
    const outcome = row.how === "stdout_json" && changed ? normalizedOutput(first) : first;
    // A run with no exit code (stopped, killed) or one the runner refused to start is not a refused flag: it is never run again.
    if (!read.ok && read.reason === "missing" && first.exitCode !== null && first.exitCode !== 0 && first.refused === undefined && changed && (input.now ?? Date.now)() - started < command.timeoutSeconds * 1_000 * REFUSAL_SHARE_OF_TIMEOUT) {
      // No report, a non-zero exit, and quick: the runner most likely refused the flag. The check's result is the run WITHOUT it.
      await rm(nonceDir, { recursive: true, force: true });
      return { result: await input.run(command), report: noReport("flag_refused") };
    }
    return { result: outcome, report: await reportOf(read, input, runner, first, source) };
  } finally {
    await rm(nonceDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** The row's own files (`ReportRow.files`), each written new into the run's report folder, readable by the side's user. False when any cannot be written. */
async function writeRowFiles(nonceDir: string, files: ReportRow["files"]): Promise<boolean> {
  for (const [name, text] of Object.entries(files ?? {})) {
    if (!/^[\w.-]+$/u.test(name) || name.startsWith(".")) return false;
    const ok = await writeFile(join(nonceDir, name), text, { flag: "wx", mode: 0o644 }).then(() => true, () => false);
    if (!ok) return false;
  }
  return true;
}

/** `go test -json` (the flag Rovara added) stands in the check's output as the text `go test` prints. */
const normalizedOutput = (result: RunOutput): RunOutput => (result.stdout.includes('"Action"') ? { ...result, stdout: goEventsAsText(result.stdout) } : result);

function readFlagged(runner: RunnerRow, nonceDir: string, realRoot: string, result: RunOutput): Promise<Read> {
  const row = runner.report!;
  if (row.how === "stdout_json") return Promise.resolve(readGoJson(result.stdout));
  const kind = READ_KIND[row.read];
  return row.file === undefined ? readReportFolderOf(nonceDir, kind, ".trx", realRoot) : readReportFileOf(nonceDir, row.file, kind, realRoot);
}

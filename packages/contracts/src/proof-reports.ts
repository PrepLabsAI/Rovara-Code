// ONE-PROOF-PATH-DESIGN-1213, step P2: the runner's own structured report, per command run, in the proof pack. In the clean proof round Rovara asks each test runner for its own report (pytest `--junitxml`, vitest and jest JSON, `go test
// -json`, Gradle and Maven's report folders, dotnet's trx, PHPUnit's JUnit log, RSpec's JSON) in a folder of its own, reads it strictly, and keeps one result per test: id, status, a short redacted message. P2 only RECORDS them;
// no verdict reads them yet (P3 does). A missing, cut or garbled report is `none` with a fixed reason, never a guess: it means "no structured report", and the check is judged as it was.
//
// The worker's pack is untrusted at the broker: `readCommandRuns` reads it row by row against these schemas (a row that does not fit is dropped), so a broker ships the reader before any worker writes a new row kind.
import { z } from "zod";
import { TestIdSchema } from "./test-id.js";

/** The report formats a runner's own report can be (`libtest-json` is the design's, for a nightly cargo; no worker writes it yet). */
export const COMMAND_REPORT_KINDS = ["junit", "vitest-json", "jest-json", "go-json", "trx", "rspec-json", "libtest-json"] as const;
export type CommandReportKind = (typeof COMMAND_REPORT_KINDS)[number];

/** Who asked for the report: Rovara's flag (or variable), a flag the customer's own command already carried, or the folder the tool always writes. */
export const COMMAND_REPORT_SOURCES = ["rovara_flag", "customer_flag", "default_folder"] as const;

/** The status of one test in a runner's report. `error` is a test or suite that could not run (a collection or load error, a crash), which a report counts apart from a failed assertion. */
export const TEST_RESULT_STATUSES = ["passed", "failed", "skipped", "error"] as const;
export type TestResultStatus = (typeof TEST_RESULT_STATUSES)[number];

/** Why a command run has no structured report. Fixed codes only; never the runner's own text. */
export const REPORT_NONE_REASONS = [
  /** The runner has no structured report Rovara can ask for (cargo test). */
  "no_runner_report",
  /** Rovara did not add its flag: the command names its own report, or the flag would not reach the runner, or this runner is not supported yet. The command ran exactly as the project wrote it. */
  "flag_not_added",
  /** The runner refused Rovara's flag; the check was run again once without it, and that run is the check's result. */
  "flag_refused",
  /** The run wrote no report (it stopped before it could, or the command did not pass the flag on). */
  "not_written",
  /** The report was not read: too large, too many tests, not a regular file, a link, cut off, not the format, or no test in it. */
  "unreadable",
  /** The runner's report is its output, and the output was cut (only the end of it is kept). */
  "output_cut",
  /** The report and the exit code disagree (a passing run with a failing test, or a failing run with none): neither is trusted over the other, so the check is judged by its exit code alone. */
  "disagrees_with_exit",
  /** A report file was there before the run and the run did not write it again. */
  "stale_files",
  /** The command timed out or was stopped. */
  "timed_out",
] as const;
export type ReportNoneReason = (typeof REPORT_NONE_REASONS)[number];

/**
 * The sides a command runs on in the clean round (design 1.2): the candidate; the original code with the change's test files laid over it; the original code as it was; and (P3's build-file guard) the original code with the change's test files
 * AND its build files laid over it.
 */
export const COMMAND_RUN_SIDES = ["head", "base_with_new_tests", "base_control", "base_with_head_build"] as const;
export type CommandRunSide = (typeof COMMAND_RUN_SIDES)[number];

/** The most tests one run's report keeps in the pack; the totals count all of them. A report with more than `TEST_REPORT_MAX_TESTS` tests (50 000) is not read at all. */
export const COMMAND_RUN_TESTS_MAX = 5_000;
export const COMMAND_RUNS_MAX = 100;
/** The longest message kept for a failed, errored or skipped test (redacted before it is stored). */
export const TEST_RESULT_MESSAGE_MAX = 300;

const Count = z.number().int().min(0).max(10_000_000);

export const TestResultSchema = z.object({
  id: TestIdSchema,
  status: z.enum(TEST_RESULT_STATUSES),
  message: z.string().max(TEST_RESULT_MESSAGE_MAX).optional(),
}).strict();
export type TestResult = z.infer<typeof TestResultSchema>;

export const CommandRunReportSchema = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("read"),
    kind: z.enum(COMMAND_REPORT_KINDS),
    source: z.enum(COMMAND_REPORT_SOURCES),
    /** What the whole report held (counted from every test it listed, whatever the pack kept). */
    totals: z.object({ passed: Count, failed: Count, skipped: Count, error: Count }).strict(),
    /** The tests the pack kept: failing and errored first, then skipped, then passed, cut at `COMMAND_RUN_TESTS_MAX` or the pack's size budget. `truncated`: some tests of the report are not here. */
    tests: z.array(TestResultSchema).max(COMMAND_RUN_TESTS_MAX),
    truncated: z.boolean(),
    /** sha-256 of the report's own bytes (a folder: of its files in name order), so the same bytes on two sides are seen as the same. */
    digest: z.string().regex(/^[a-f0-9]{64}$/u),
  }).strict(),
  z.object({ state: z.literal("none"), reason: z.enum(REPORT_NONE_REASONS) }).strict(),
]);
export type CommandRunReport = z.infer<typeof CommandRunReportSchema>;

export const CommandRunSchema = z.object({
  /** The ledger's check id (`readiness:<n>`). */
  checkId: z.string().min(1).max(120),
  side: z.enum(COMMAND_RUN_SIDES),
  exitCode: z.number().int().min(-1_000_000).max(1_000_000).nullable(),
  report: CommandRunReportSchema,
}).strict();
export type CommandRun = z.infer<typeof CommandRunSchema>;

export const CommandRunsSchema = z.array(CommandRunSchema).max(COMMAND_RUNS_MAX);

/** The totals of a list of results (what a report that kept every test would say). */
export function totalsOf(tests: ReadonlyArray<Pick<TestResult, "status">>): { passed: number; failed: number; skipped: number; error: number } {
  const totals = { passed: 0, failed: 0, skipped: 0, error: 0 };
  for (const test of tests) totals[test.status] += 1;
  return totals;
}

/**
 * The command runs of a worker's pack, read row by row: a row that does not fit its schema is dropped (a later writer's new row kind never costs the rows this reader knows), and a (check, side) pair keeps its first row. Anything that
 * is not a list is no runs. Untrusted input: nothing here is a verdict.
 */
export function readCommandRuns(value: unknown): CommandRun[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const runs: CommandRun[] = [];
  for (const candidate of value.slice(0, COMMAND_RUNS_MAX)) {
    const parsed = CommandRunSchema.safeParse(candidate);
    if (!parsed.success) continue;
    const key = `${parsed.data.checkId}\u0000${parsed.data.side}`;
    if (seen.has(key)) continue;
    seen.add(key);
    runs.push(parsed.data);
  }
  return runs;
}

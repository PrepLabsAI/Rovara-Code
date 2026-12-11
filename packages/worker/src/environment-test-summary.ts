// ONE-PLAN 1210 M6a: what a Get ready run says about the tests of a test check it just ran, in counts and test ids only. The worker reads the check's own test report (the path the scan found for it: a pytest `--junitxml`, a
// gotestsum file, a Gradle or Maven results folder) right after the check ended, with the same contained reader the nightly and a task's checks use (no `..`, no link in the path, a size cap).
//
// This is a CLAIM and nothing here decides anything: the broker's `recordSetupBaseline` (core/test-env/setup-baseline.ts) checks the run, the commit, the branch and the arithmetic again before a baseline exists. What this
// module adds is only that a report which cannot be the report of THIS check's run is not sent at all:
//   - the file was written before the check started (a report committed to the repository, or left by an earlier command): refused;
//   - the report has no test in it, or the check's exit code and the report disagree (the check passed and the report names a failing test, or the check failed and the report names none): refused. A check that fails
//     with no failing test (a build or collection error) has no failing set to store, and a baseline of "nothing fails" must never be made from it;
//   - more failing tests than a baseline lists: refused (a set that is cut excuses nothing, so nothing is stored).
// A test that failed once is listed as failing: a Get ready run has no rerun, so it does not tell a flaky test from a failing one (the nightly does).
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { NIGHTLY_FAILED_MAX, SetupTestSummarySchema, isValidTestId, testIdOf, type SetupTestSummary } from "@agentx/contracts";
import { readTestReportAt } from "./verification/test-report-folder.js";
import { withTestIds } from "./verification/test-ids.js";

type State = "passed" | "failed" | "skipped";
const WORSE: Record<State, number> = { skipped: 0, passed: 1, failed: 2 };
/** The clock between the worker and the files it reads is one machine's; this much is allowed for a file system that rounds times. */
const MTIME_SLACK_MS = 2_000;

/** Each test once, as passed, failed or skipped (a test that appears twice is the worse of its two, as the nightly reads a report). */
function statesOf(tests: ReadonlyArray<{ file?: string | undefined; name: string; status: string }>): Map<string, State> {
  const states = new Map<string, State>();
  for (const test of tests) {
    const id = testIdOf(test);
    const state: State = test.status === "failed" || test.status === "errored" ? "failed" : test.status === "skipped" ? "skipped" : "passed";
    const was = states.get(id);
    if (was === undefined || WORSE[state] > WORSE[was]) states.set(id, state);
  }
  return states;
}

/** Whether a report FILE was written by this run: not before the check began. (A folder of reports has no one time.) */
async function writtenByThisRun(path: string, startedMs: number): Promise<boolean> {
  const written = await lstat(path).catch(() => undefined);
  return written !== undefined && written.mtimeMs >= startedMs - MTIME_SLACK_MS;
}

/**
 * The tests of a test check's report, or undefined when there is no report that can be believed for this run. `directory` is where the check ran (the repository's own folder, so the scan's relative path resolves against it);
 * `startedMs` is when the check's command began; `passed` is whether the command exited 0.
 */
export async function testSummaryOf(input: { directory: string; reportPath: string; startedMs: number; passed: boolean }): Promise<SetupTestSummary | undefined> {
  try {
    const read = await readTestReportAt(input.directory, input.reportPath);
    if (read.report === undefined) return undefined;
    if (read.folder === undefined && !(await writtenByThisRun(join(input.directory, input.reportPath), input.startedMs))) return undefined;
    const states = statesOf((await withTestIds(read.report, { root: input.directory, cwd: "." })).tests);
    if (states.size === 0) return undefined;
    const failing = [...states].filter(([, state]) => state === "failed").map(([id]) => id);
    const listed = failing.filter(isValidTestId).sort();
    // More failing than a baseline lists, or a report that disagrees with the check's exit code: nothing is said.
    if (listed.length > NIGHTLY_FAILED_MAX || (failing.length === 0) !== input.passed) return undefined;
    const count = (state: State): number => [...states.values()].filter((value) => value === state).length;
    const unlisted = failing.length - listed.length;
    const summary = SetupTestSummarySchema.safeParse({ total: states.size, passed: count("passed"), failed: failing.length, skipped: count("skipped"), failedIds: listed, ...(unlisted === 0 ? {} : { unlisted }) });
    return summary.success ? summary.data : undefined;
  } catch {
    return undefined;
  }
}

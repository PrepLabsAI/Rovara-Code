// ONE-PLAN 1210 (M4/M6a): the failing test ids a test runner printed, for a check that has no report file to read them from. Used to tell "the same failures as before" from "a new failure" by id, never by how many lines of output look alike.
// Only formats whose failing tests are named whole and on their own line are read, and the read FAILS CLOSED: anything it cannot account for is `unparsable`, which no caller may treat as "no new failures".
//   pytest's short summary   `FAILED tests/test_calc.py::test_known_broken_addition - assert 2 == 3`, `ERROR tests/test_x.py::test_y`   (the id is pytest's node id, as the nightly's failing set names it)
//   unittest                 `FAIL: test_known_broken_addition (tests.test_calc.CalcTests.test_known_broken_addition)`, `ERROR: ...`        (the id is the dotted path in the brackets)
// Unparsable: a FAILED / ERROR / FAIL: line that is not in those shapes (an id with a space, a collection error that names no test), a run that stopped early (`pytest -x`), a second runner's failure lines in the same output
// (jest, TAP, go, phpunit), both formats at once, and a count of ids that is not the count the runner's own summary says. `none`: no failing test is named at all (another runner, or nothing failed).
// Nothing here imports a Node module.
import { TEST_ID_MAX, isValidTestId } from "./test-id.js";

export type FailingIdsRead = { kind: "ids"; ids: string[] } | { kind: "none" } | { kind: "unparsable" };

const PYTEST_LINE = /^(?:FAILED|ERROR)\s+(\S+::\S+?)(?:\s+-\s.*)?$/u;
const UNITTEST_LINE = /^(?:FAIL|ERROR): \S+ \(([A-Za-z_][\w.]*)\)\s*$/u;
/** unittest's own last line ("FAILED (failures=2)") starts like a pytest line but is its count, not a test. */
const PYTEST_START = /^(?:FAILED|ERROR)\s+(?!\()/u;
const UNITTEST_START = /^(?:FAIL|ERROR): /u;
/** `pytest -x` and Ctrl-C: the run stopped before every test ran, so the failures it names are not all the failures. */
const STOPPED_EARLY = /^!+\s.*(?:stopping after|Interrupted)/iu;
/** Another runner's failure lines in the same output (jest `FAIL src/a.test.ts` and `Tests: 1 failed`, TAP `not ok`, go `--- FAIL`, phpunit `FAILURES!`, a cross mark). */
const FOREIGN_FAILURE = /^(?:FAIL\s+\S|Tests:\s.*\bfailed\b|not ok\b|--- FAIL|FAILURES!|[✕×✗✖])/u;
/** At most this many ids are read from one output; more than that is not a list a person can compare, so it is read as unparsable. */
export const OUTPUT_TEST_IDS_MAX = 500;
// eslint-disable-next-line no-control-regex -- colour codes are removed before the lines are read
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/gu;

/** The failed and errored counts of pytest's own last summary line ("2 failed, 3 passed in 0.05s"); undefined when there is none. */
function pytestSummaryCount(lines: readonly string[]): number | undefined {
  const summary = [...lines].reverse().find((line) => /\bin \d+(?:\.\d+)?s\b/u.test(line) && /\b(?:passed|failed|errors?)\b/u.test(line));
  if (summary === undefined) return undefined;
  return Number(/(?<![A-Za-z])(\d+) failed/u.exec(summary)?.[1] ?? 0) + Number(/(\d+) errors?\b/u.exec(summary)?.[1] ?? 0);
}

/** The failures unittest's own last line counts ("FAILED (failures=2, errors=1)"); undefined when there is none. */
function unittestSummaryCount(lines: readonly string[]): number | undefined {
  const summary = [...lines].reverse().find((line) => /^FAILED \(.*\)$/u.test(line));
  if (summary === undefined) return undefined;
  return Number(/failures=(\d+)/u.exec(summary)?.[1] ?? 0) + Number(/errors=(\d+)/u.exec(summary)?.[1] ?? 0);
}

/** The ids each runner's lines name, or undefined at the first line that cannot be accounted for (a stop early, another runner's failure, a FAILED / ERROR / FAIL: line that is not a whole id). */
function namedIdsOf(lines: readonly string[]): { pytest: string[]; unittest: string[] } | undefined {
  const named = { pytest: [] as string[], unittest: [] as string[] };
  for (const line of lines) {
    if (STOPPED_EARLY.test(line) || FOREIGN_FAILURE.test(line)) return undefined;
    const isPytest = PYTEST_START.test(line);
    if (!isPytest && !UNITTEST_START.test(line)) continue;
    const id = (isPytest ? PYTEST_LINE : UNITTEST_LINE).exec(line)?.[1];
    if (id === undefined || id.length > TEST_ID_MAX || !isValidTestId(id)) return undefined;
    (isPytest ? named.pytest : named.unittest).push(id);
  }
  return named;
}

/** The failing test ids named in a runner's output (see the top of the file for what is read and what is unparsable). */
export function readFailingTestIds(output: string): FailingIdsRead {
  const lines = output.replace(ANSI, "").split(/\r?\n/u).map((line) => line.trim());
  const named = namedIdsOf(lines);
  if (named === undefined) return { kind: "unparsable" };
  if (named.pytest.length === 0 && named.unittest.length === 0) return { kind: "none" };
  if (named.pytest.length > 0 && named.unittest.length > 0) return { kind: "unparsable" };
  const isPytest = named.pytest.length > 0;
  const all = isPytest ? named.pytest : named.unittest;
  const ids = [...new Set(all)];
  const counted = isPytest ? pytestSummaryCount(lines) : unittestSummaryCount(lines);
  return counted !== all.length || ids.length !== all.length || ids.length > OUTPUT_TEST_IDS_MAX ? { kind: "unparsable" } : { kind: "ids", ids };
}

/** The failing test ids when they can be read whole; undefined for `none` and for `unparsable` alike (no caller may excuse a failure on it). */
export function failingTestIdsFromOutput(output: string): string[] | undefined {
  const read = readFailingTestIds(output);
  return read.kind === "ids" ? read.ids : undefined;
}

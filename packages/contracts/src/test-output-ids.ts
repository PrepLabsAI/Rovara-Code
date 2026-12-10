// ONE-PLAN 1210 (M4/M6a): the failing test ids a test runner printed, for a check that has no report file to read them from. Used to tell "the same failures as before" from "a new failure" by id, never by how many lines of output look alike.
// Only formats whose failing tests are named whole and on their own line are read; every other output answers `undefined` (the ids cannot be parsed: the caller fails closed and treats it as no baseline).
//   pytest's short summary   `FAILED tests/test_calc.py::test_known_broken_addition - assert 2 == 3`, `ERROR tests/test_x.py::test_y`   (the id is pytest's node id, as the nightly's failing set names it)
//   unittest                 `FAIL: test_known_broken_addition (tests.test_calc.CalcTests.test_known_broken_addition)`, `ERROR: ...`        (the id is the dotted path in the brackets)
// Nothing here imports a Node module.
import { TEST_ID_MAX, isValidTestId } from "./test-id.js";

const PYTEST_LINE = /^(?:FAILED|ERROR)\s+(\S+::\S+?)(?:\s+-\s.*)?$/u;
const UNITTEST_LINE = /^(?:FAIL|ERROR): \S+ \(([A-Za-z_][\w.]*)\)\s*$/u;
/** At most this many ids are read from one output; more than that is not a list a person can compare, so it is read as unparsable. */
export const OUTPUT_TEST_IDS_MAX = 500;
// eslint-disable-next-line no-control-regex -- colour codes are removed before the lines are read
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/gu;

/**
 * The failing test ids named in a runner's output, each once, in the order printed. `undefined` when none could be read, when one is not a valid test id, or when there are too many: an output that says tests failed but names none
 * is never read as "no failures".
 */
export function failingTestIdsFromOutput(output: string): string[] | undefined {
  const ids = new Set<string>();
  for (const raw of output.replace(ANSI, "").split(/\r?\n/u)) {
    const line = raw.trim();
    const id = PYTEST_LINE.exec(line)?.[1] ?? UNITTEST_LINE.exec(line)?.[1];
    if (id === undefined) continue;
    if (id.length > TEST_ID_MAX || !isValidTestId(id)) return undefined;
    ids.add(id);
    if (ids.size > OUTPUT_TEST_IDS_MAX) return undefined;
  }
  return ids.size === 0 ? undefined : [...ids];
}

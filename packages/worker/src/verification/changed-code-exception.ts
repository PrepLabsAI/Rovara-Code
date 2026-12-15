// N5 (PROVEN-RATE-ANALYSIS-1214, cell S2, owner-approved): an exception raised on the ORIGINAL code by a file the change touched reads "failed on the old code (needs the change)", not "no clear answer".
//
// S2: on the old code `with TestClient(app)` runs the app's startup, and the old `app/main.py` raises `RuntimeError: DATABASE_URL is not set`: the very crash the change fixes. The test ran and failed with an exception, not an
// assertion, and the check wrote no report, so the whole-check reader (`failureVerdict`) had no reading for it. Pure text: it reads no file and runs nothing.
//
// GUARDS (each keeps a false Proven out; whatever is not read for sure stays "unclear"):
//  1. TOP FRAME: every exception the output shows is read at its innermost frame (where it was raised), and every one must be in a NON-TEST file the change touched (`changedSources`: not a test, test-support or build file). An
//     exception raised in a library (site-packages, node_modules), in an unchanged file, or in the test's own file never counts, even when changed code called it.
//  2. NOT THE HARNESS: an output that shows the test's own setup or harness failing (pytest "ERROR at setup of", an `ERROR` summary line, a missing fixture, unittest setUp, a JS before/after hook) never counts, nor does a load or
//     import failure (the caller reads those first: `LOAD_FAILURE`).
//  3. SOMETHING TO READ: at least one exception with a frame must be found; output with none stays unclear.
// The caller (`fails-without-change.ts`) credits it only when the control run of the old code with its own tests PASSED, and the requirement still needs the independent review.

/** Python, pytest long and line formats: the last line of a failure, `app/main.py:13: RuntimeError` (a frame in the middle reads `path:12: in name`, never an exception). */
const PYTEST_SITE = /^([^\s:"'][^:\n"']*\.py):(\d+): (?!in )([A-Za-z_][\w.]*)(?::[^\n]*)?$/gmu;
/** pytest's short summary line of one failed test (`FAILED tests/test_health.py::test_ok - RuntimeError: ...`). */
const PYTEST_FAILED_LINE = /^FAILED \S+::\S+/gmu;
/** Python's own traceback (`--tb=native`, unittest, a plain script): `  File "app/main.py", line 13, in connect`. */
const PYTHON_FRAME = /^\s*File "([^"\n]+)", line \d+, in [^\n]*$/u;
const PYTHON_TRACEBACK = /^Traceback \(most recent call last\):$/u;
/** A line of a JS stack: V8's (`    at connect (/repo/src/db.js:13:11)`, `    at new Promise (<anonymous>)`) or vitest's (` ❯ connect src/db.js:13:11`). */
const JS_STACK_LINE = /^\s*(?:at\s|❯\s[^\n]*:\d+:\d+\s*$)/u;
/** The file of a JS stack line, when it names one; a line with none (`<anonymous>`, `node:internal/...`) is a frame Rovara cannot place. */
const JS_FRAME = /^\s*(?:at\s+(?:[^\n(]*\()?|❯\s+(?:\S+\s+)?)((?:file:\/\/)?[^\s():]+\.[cm]?[jt]sx?):\d+(?::\d+)?\)?\s*$/u;
/** Where an exception was raised in a frame Rovara cannot place: never a changed file. */
const UNPLACED = "<unplaced>";

/** The output shows the test's own setup or harness failing, not the code under test. */
const HARNESS = [
  /\bERROR at (?:setup|teardown) of\b/u, /^ERROR \S+::/mu, /\bfixture '[^'\n]+' not found\b/u, /\bin (?:setUp|setUpClass|setUpModule|tearDown|tearDownClass|tearDownModule|asyncSetUp|asyncTearDown)\b/u,
  /"(?:before|after) (?:each|all)" hook\b/iu, /\b(?:beforeEach|beforeAll|afterEach|afterAll)\b/u,
];

/** A path in a library, never the project's code. */
const LIBRARY_PATH = /(?:^|[/\\])(?:site-packages|dist-packages|node_modules|\.venv|venv|lib\/python[\d.]+)(?:[/\\]|$)|^<[^>]+>$|^node:/u;

const plainPath = (path: string): string => path.replace(/^file:\/\//u, "").replace(/\\/gu, "/").replace(/^\.\//u, "");

/** Whether a frame's path is one of the change's non-test files: the same path, or one ends with the other at a folder boundary (a check run in the repository's subfolder, an absolute path in a stack). */
export function frameInChanged(framePath: string, changedSources: readonly string[]): boolean {
  const frame = plainPath(framePath);
  if (frame === "" || LIBRARY_PATH.test(frame)) return false;
  return changedSources.some((source) => {
    const path = plainPath(source);
    return path !== "" && (frame === path || frame.endsWith(`/${path}`) || (frame.includes("/") && path.endsWith(`/${frame}`)));
  });
}

/** The innermost frame of each Python traceback (the last `File "..."` line before the exception line). */
function pythonTracebackTops(lines: readonly string[]): string[] {
  const tops: string[] = [];
  let current: string | undefined;
  let inside = false;
  for (const line of lines) {
    if (PYTHON_TRACEBACK.test(line)) { if (current !== undefined) tops.push(current); current = undefined; inside = true; continue; }
    if (!inside) continue;
    const frame = PYTHON_FRAME.exec(line);
    if (frame !== null) { current = frame[1]!; continue; }
    // A source line under a frame is indented; the exception line is the first one that is not.
    if (/^\S/u.test(line)) { if (current !== undefined) tops.push(current); current = undefined; inside = false; }
  }
  if (current !== undefined) tops.push(current);
  return tops;
}

/** The innermost frame of each JS stack: the first line of each run of stack lines (`UNPLACED` when that line names no file). */
function jsStackTops(lines: readonly string[]): string[] {
  const tops: string[] = [];
  let previousWasStack = false;
  for (const line of lines) {
    const stack = JS_STACK_LINE.test(line);
    if (stack && !previousWasStack) tops.push(JS_FRAME.exec(line)?.[1] ?? UNPLACED);
    previousWasStack = stack;
  }
  return tops;
}

/** Where each exception the output shows was raised (its innermost frame's file), in every format read here. */
export function exceptionSites(output: string): string[] {
  const lines = output.split(/\r?\n/u);
  // pytest's warnings summary names a file the same way (`app/main.py:5: DeprecationWarning: ...`): a warning is never where an exception was raised.
  const pytest = [...output.matchAll(PYTEST_SITE)].filter((match) => !/Warning$/u.test(match[3]!)).map((match) => match[1]!);
  return [...pytest, ...pythonTracebackTops(lines), ...jsStackTops(lines)];
}

/**
 * Whether a failed run on the ORIGINAL code shows the test ran and raised an exception inside a non-test file the change touched (guards above). Load and import failures are read by the caller before this, and an assertion
 * failure has its own reading; this is the last reading before "unclear".
 */
export function exceptionFromChangedCode(output: string, changedSources: readonly string[]): boolean {
  if (changedSources.length === 0 || HARNESS.some((pattern) => pattern.test(output))) return false;
  // A pytest failure Rovara found no raising frame for (a frozen or generated frame, a cut output) is an exception it cannot place: the whole check is then unclear.
  const sites = exceptionSites(output);
  if ((output.match(PYTEST_FAILED_LINE)?.length ?? 0) > sites.length) return false;
  return sites.length > 0 && sites.every((site) => frameInChanged(site, changedSources));
}

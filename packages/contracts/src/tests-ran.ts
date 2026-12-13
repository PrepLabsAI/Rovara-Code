// G1206 review (shared by the worker, for the build that first runs the detected commands, and the broker, for every later round and retry that runs them as selected checks): a detected test command may stand in for the builder's own checks only when its output SHOWS that tests ran. An exit code of 0 is not that: `go test` prints "[no test files]", jest with
// `--passWithNoTests` and a runner given no matching file print "no tests" and exit 0, and a `test` script that is only `echo` prints nothing. The runner's own final summary is read (the last lines only, as
// `skippedTestsOf` does); a runner whose summary is not one of the known shapes, and an empty output, is "not shown", which is never a pass. Pure.
const SUMMARY_LINES = 60;
// eslint-disable-next-line no-control-regex -- the escape character is what colour codes start with
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/gu;

/** The count a line states for one word, e.g. `5 passed` -> 5; undefined when the line does not state it. */
const count = (text: string, word: RegExp): number | undefined => {
  const found = new RegExp(`(\\d+) ${word.source}`, "iu").exec(text);
  return found === null ? undefined : Number(found[1]);
};

/** Summary lines that state at least one test ran and passed (a failed run never reaches here: only a passing exit is asked). */
const RAN: ReadonlyArray<(lines: string[], whole: string) => boolean> = [
  // jest `Tests:       6 passed, 10 total`, vitest `Tests  5 passed (5)`
  (lines) => lines.some((line) => /^\s*Tests:?\s+/u.test(line) && (count(line, /passed/u) ?? 0) > 0),
  // pytest `==== 3 passed in 0.42s ====`, bun `5 pass`, node:test `# pass 5`
  (lines) => lines.some((line) => /\bin [\d.]+s\b/u.test(line) && (count(line, /passed/u) ?? 0) > 0) || lines.some((line) => /^\s*(?:# pass |(\d+) pass\b)/u.test(line) && Number(/(\d+)/u.exec(line)?.[1] ?? 0) > 0),
  // mocha `5 passing`
  (lines) => lines.some((line) => /^\s*\d+ passing\b/u.test(line) && Number(/(\d+)/u.exec(line)?.[1]) > 0),
  // go test: a package line `ok  pkg 0.01s` that is not `[no test files]`, or a per-test `--- PASS` / `"Action":"pass"` with a Test
  (lines, whole) => lines.some((line) => /^ok\s+\S+\s+[\d.]+s\b(?!.*no test files)/u.test(line)) || /^\s*--- PASS: /mu.test(whole) || /"Action":"pass".*"Test":"|"Test":"[^"]*".*"Action":"pass"/u.test(whole),
  // cargo `test result: ok. 5 passed; 0 failed`
  (lines) => lines.some((line) => /^test result: ok\./u.test(line) && (count(line, /passed/u) ?? 0) > 0),
  // maven `Tests run: 12, Failures: 0, Errors: 0, Skipped: 0`
  (lines) => lines.some((line) => !line.includes("Time elapsed") && /^\[INFO\] Tests run: (\d+)/u.test(line) && Number(/Tests run: (\d+)/u.exec(line)?.[1]) > 0),
  // unittest `Ran 5 tests in 0.1s`
  (lines) => lines.some((line) => /^Ran ([1-9]\d*) tests? in /u.test(line)),
  // rspec `5 examples, 0 failures`, phpunit `OK (5 tests, 9 assertions)`
  (lines) => lines.some((line) => /^([1-9]\d*) examples?, /u.test(line) || /^OK \(([1-9]\d*) tests?\b/u.test(line)),
  // dotnet `Passed!  - Failed: 0, Passed: 5, Skipped: 0`
  (lines) => lines.some((line) => /\bPassed:\s+([1-9]\d*)\b/u.test(line)),
];

/** Whether the output of a passing test command shows that at least one test ran. False for an empty output, a "no tests" line and any runner summary this does not know. */
export function showsTestsRan(output: string): boolean {
  const whole = output.replace(ANSI, "");
  const lines = whole.split(/\r?\n/u).map((line) => line.trim());
  const tail = lines.slice(-SUMMARY_LINES);
  return RAN.some((reads) => reads(tail, whole));
}

// ---- How many tests passed: the same trusted summary, read as a number. ("tests ran" count, FALSE PROVEN 1213)
// A project with no per-test report (no JUnit or JSON file) shows nothing for "the suite ran and N tests passed" but the runner's own summary. This reads that summary and nothing else, and only ever as a LOWER BOUND the output proves: a line or
// shape it does not know, an output whose summaries disagree (two different counts, or two different runners), and a count under 1 are all "none", never a guess. It takes the OUTPUT of a check Rovara's own worker ran: the broker passes it
// nothing an agent wrote (not an agent's own command, its messages or its description). Only the last lines are read, so a line a test prints in the middle of its output is never the summary, and one that disagrees with the real summary makes
// the output ambiguous. A script that prints a summary and nothing else is not caught here: the run-record rule refuses a change to the files that set up the suite (`run_setup_changed`).
const COUNT_TAIL_LINES = 20;
/** The most tests a recorded count can say (a bound, so a made-up huge number is none). */
export const TESTS_RAN_MAX = 10_000_000;
/** What one reader found: the number, "ambiguous" when its own lines disagree, or nothing. */
type Counted = number | "ambiguous" | undefined;
const INT = "(\\d+)";

/** The number every line gave, when they all agree; "ambiguous" when two lines give different ones. */
function agreed(counts: readonly number[]): Counted {
  const first = counts[0];
  if (first === undefined) return undefined;
  return counts.every((value) => value === first) ? first : "ambiguous";
}
const sum = (counts: readonly number[]): Counted => (counts.length === 0 ? undefined : counts.reduce((total, value) => total + value, 0));
const matches = (lines: readonly string[], pattern: RegExp): RegExpExecArray[] => lines.flatMap((line) => { const found = pattern.exec(line); return found === null ? [] : [found]; });
const num = (found: RegExpExecArray, group: number): number => Number(found[group] ?? 0);

/**
 * A body of `N word` parts joined by `,` or `|` (jest and vitest `Tests`, pytest's summary): the count of one word, 0 when every part is known but the word is not there (`4 skipped`, pytest's `no tests ran`: a real summary that shows no pass,
 * which must veto a pass-shaped line a test printed), or undefined when any part is not a known word or the word is there twice.
 */
function partsCount(body: string, words: readonly string[], pick: string): number | undefined {
  const parts = body.split(/\s*[,|]\s*/u).filter((part) => part.trim() !== "no tests ran").map((part) => /^(\d+) ([a-z]+)$/u.exec(part.trim()));
  if (parts.some((part) => part === null || !words.includes(part[2] ?? ""))) return undefined;
  const picked = parts.filter((part) => part?.[2] === pick);
  if (picked.length > 1) return undefined;
  return picked.length === 1 ? Number(picked[0]?.[1]) : 0;
}
const TEST_LINE_WORDS = ["failed", "passed", "skipped", "todo", "pending", "total", "errored", "queued"];
const PYTEST_WORDS = ["passed", "failed", "skipped", "deselected", "xfailed", "xpassed", "warning", "warnings", "error", "errors", "rerun"];
const passedOf = (lines: readonly string[], line: RegExp, words: readonly string[]): number[] => lines.flatMap((text) => { const body = line.exec(text)?.[1]; const passed = body === undefined ? undefined : partsCount(body, words, "passed"); return passed === undefined ? [] : [passed]; });

function unittestCount(tail: readonly string[]): Counted {
  const ok = tail.find((line) => /^OK(?: \(.*\))?$/u.test(line));
  if (ok === undefined) return undefined;
  const skipped = Number(/skipped=(\d+)/u.exec(ok)?.[1] ?? 0);
  return agreed(matches(tail, new RegExp(`^Ran ${INT} tests? in [\\d.]+s$`, "u")).map((found) => num(found, 1) - skipped));
}

/** The distinct passing tests of a `go test -json` stream; 0 unless EVERY line read is an event (test2json wraps all a test prints in an `output` event, so a raw event line among plain lines is one a test printed). */
function goJsonCount(lines: readonly string[]): number {
  const passed = new Set<string>();
  for (const line of lines) {
    if (line === "") continue;
    try {
      const event = JSON.parse(line) as { Action?: unknown; Package?: unknown; Test?: unknown } | null;
      if (event === null || typeof event !== "object") return 0;
      if (event.Action === "pass" && typeof event.Test === "string" && event.Test !== "") passed.add(`${String(event.Package)}/${event.Test}`);
    } catch { return 0; }
  }
  return passed.size;
}

/**
 * go test: the passing tests of `-json`, else the `--- PASS:` lines of `-v`, else one test at least for each `ok` package line (a package with no tests prints `[no tests to run]`, no test files print `?`). `-v` lines count only beside an `ok`
 * line of a package that had tests (go prints one for every passing package): a test package's `init` runs, and can print `--- PASS:`, even when no test ran, and that reads 0.
 */
function goCount(lines: readonly string[]): Counted {
  const passedJson = goJsonCount(lines);
  if (passedJson > 0) return passedJson;
  const okWithTests = lines.filter((line) => /^ok\s+\S+\s+(?:[\d.]+s|\(cached\))/u.test(line) && !line.includes("no tests to run") && !line.includes("no test files")).length;
  const verbose = lines.filter((line) => /^--- PASS: \S/u.test(line)).length;
  if (verbose > 0) return okWithTests > 0 ? verbose : 0;
  return okWithTests > 0 ? okWithTests : undefined;
}

/**
 * Each runner's reader, with the lines it reads: "tail" readers find the summary in the last lines, then are read again over the WHOLE output, so a summary-shaped line elsewhere that disagrees (a test that printed a fake one, or the real
 * summary pushed up by lines printed after it) makes the output ambiguous; "wide" readers (go, cargo: one line for each package or binary) read the last SUMMARY_LINES.
 */
const COUNTERS: ReadonlyArray<readonly ["tail" | "wide", (lines: readonly string[]) => Counted]> = [
  // jest `Tests:       6 passed, 10 total`, vitest `Tests  5 passed (5)` / `Tests  1 failed | 4 passed (5)`
  ["tail", (lines) => agreed(passedOf(lines, /^Tests:?\s+(.+?)(?:\s*\(\d+\))?$/u, TEST_LINE_WORDS))],
  // pytest `==== 3 passed in 0.42s ====`, `3 passed, 1 skipped in 0.4s`
  ["tail", (lines) => agreed(passedOf(lines, /^(?:=+\s*)?(.+?) in \d+(?:\.\d+)?s(?: \(\d+:\d{2}:\d{2}\))?(?:\s*=+)?$/u, PYTEST_WORDS))],
  ["wide", goCount],
  // cargo `test result: ok. 5 passed; 0 failed; ...` (one line for each test binary and for the doc tests)
  ["wide", (lines) => sum(matches(lines, new RegExp(`^test result: ok\\. ${INT} passed; \\d+ failed;`, "u")).map((found) => num(found, 1)))],
  // maven surefire's total `[INFO] Tests run: 12, Failures: 0, Errors: 0, Skipped: 1` (never a class's line, which ends with its time)
  ["tail", (lines) => agreed(matches(lines, new RegExp(`^(?:\\[(?:INFO|WARNING)\\] )?Tests run: ${INT}, Failures: 0, Errors: 0, Skipped: ${INT}$`, "u")).map((found) => num(found, 1) - num(found, 2)))],
  // gradle's own summary line, `12 tests completed, 1 failed` (it prints one only when a test failed; a clean run prints none)
  ["tail", (lines) => agreed(matches(lines, new RegExp(`^${INT} tests? completed, ${INT} failed$`, "u")).map((found) => num(found, 1) - num(found, 2)))],
  // rspec `12 examples, 0 failures` (and `, 2 pending`)
  ["tail", (lines) => agreed(matches(lines, new RegExp(`^${INT} examples?, 0 failures?(?:, ${INT} pending)?$`, "u")).map((found) => num(found, 1) - num(found, 2)))],
  // mocha `5 passing (30ms)`
  ["tail", (lines) => agreed(matches(lines, new RegExp(`^${INT} passing(?: \\(.*\\))?$`, "u")).map((found) => num(found, 1)))],
  // node:test `# pass 5`
  ["tail", (lines) => agreed(matches(lines, new RegExp(`^# pass ${INT}$`, "u")).map((found) => num(found, 1)))],
  // unittest `Ran 5 tests in 0.1s` followed by `OK` or `OK (skipped=1)`
  ["tail", unittestCount],
  // phpunit `OK (5 tests, 9 assertions)`
  ["tail", (lines) => agreed(matches(lines, new RegExp(`^OK \\(${INT} tests?, \\d+ assertions?\\)$`, "u")).map((found) => num(found, 1)))],
  // dotnet `Passed!  - Failed:     0, Passed:     5, Skipped:     0, Total:     5` (one line for each test assembly)
  ["tail", (lines) => sum(matches(lines, new RegExp(`^Passed!\\s+-\\s+Failed:\\s+0,\\s+Passed:\\s+${INT},`, "u")).map((found) => num(found, 1)))],
];

/**
 * How many tests the runner's own final summary says passed, as a lower bound: undefined when the output shows no summary this reads, a count under 1, or two summaries that disagree (a different count, or a different runner). Never a guess.
 * Only for the output of a check Rovara's own worker ran that PASSED; the caller never gives it an agent's own text.
 */
export function testsRanCountOf(output: string): number | undefined {
  const lines = output.replace(ANSI, "").split(/\r?\n/u).map((line) => line.trim());
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const wide = lines.slice(-SUMMARY_LINES);
  const tail = lines.slice(-COUNT_TAIL_LINES);
  const readOf = ([scope, read]: (typeof COUNTERS)[number]): Counted => (scope === "wide" ? read(wide) : read(tail) === undefined ? undefined : read(lines));
  // A runner's summary that shows no pass (0) is a summary too: beside a pass-shaped line of another runner it makes the output ambiguous, never a count.
  const found = COUNTERS.map(readOf).filter((counted) => counted !== undefined);
  const only = found.length === 1 ? found[0] : undefined;
  return typeof only === "number" && Number.isSafeInteger(only) && only >= 1 && only <= TESTS_RAN_MAX ? only : undefined;
}

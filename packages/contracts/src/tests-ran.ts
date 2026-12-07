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

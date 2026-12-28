// How a check's command reads: the folder inside its repository it runs in, its words, and whether it names a test file or runs only part of a suite. Moved out of `proof-table.ts` so the table and the scope of a check's review
// (`check-test-files.ts`) read a command the same way. Pure.
import { isTestPath } from "@agentx/contracts";

export const normalFolder = (path: string): string => path.replace(/^(?:\.\/)+/u, "").replace(/\/+$/u, "").replace(/^\.$/u, "");
/** The folder inside its repository a check runs in: a check's folder is `repo/<name>` and below (a bare `.` is the workspace itself). */
export const insideRepository = (cwd: string): string => { const folder = normalFolder(cwd); const match = /^repo\/[^/]+(?:\/(.*))?$/u.exec(folder); return match === null ? folder : (match[1] ?? ""); };
export const underFolder = (path: string, folder: string): boolean => { const inner = normalFolder(folder); return inner === "" || path === inner || path.startsWith(`${inner}/`); };

/** The words of a check's arguments, a shell wrapper's script text split too (`sh -c "pytest -k slow"`). */
export const argWordsOf = (args: readonly string[]): string[] => args.flatMap((arg) => arg.split(/\s+/u)).filter((word) => word !== "");
/** A test file named by a check's own arguments (a path, or `path::name`): such a check runs a test of the code, not the project's whole suite. */
export const namesTestFile = (check: { command: { args: readonly string[] } }): boolean => argWordsOf(check.command.args).some((arg) => isTestPath(arg.replace(/::.*$/u, "").replace(/:\d+$/u, "")));
/** An argument that runs only PART of a suite: a name or path filter, a marker, only the changed or last-failed tests, a shard (`-k`, `-t`, `--filter`, `--grep`, `-run`, `--testPathPattern`, `--onlyChanged`, `--shard`...). */
const FILTER_ARG = /^(?:-k|-t|-g|-run|--filter|--grep|--fgrep|--testNamePattern|--test-name-pattern|--test-skip-pattern|--test-only|--test-shard|--test_filter|--testPathPattern|--testPathPatterns|--testMatch|--findRelatedTests|--onlyChanged|--changed|--related|--only|--spec|--project|--tests|--lf|--last-failed|--sw|--stepwise|--shard|--selectProjects|--deselect|--ignore|--ignore-glob|--testPathIgnorePatterns|--exclude|--skip)(?:=|$)/u;
/** The arguments of `cargo test` / libtest that take a value after them (`-- --test-threads 4`): that value is not a test name. */
const LIBTEST_VALUE_FLAG = /^--(?:test-threads|format|color|logfile|report-time|ensure-time|shuffle-seed)$/u;
/** `cargo test -- <name>` (E2E 1215 X3: `cargo test --lib -- tests::truncate_`): after the bare `--`, a word that is not a flag is a libtest name filter and runs only the tests whose name has it. Also cargo's own `--test <target>` (one integration test), which is not node's plain `--test` (run the test runner). */
/** The `cargo test` options that take a value after them (`-p core`, `--features x`): that value is not a test name. */
const CARGO_VALUE_FLAG = /^(?:-p|--package|-F|--features|--bin|--example|--bench|--target|--target-dir|--manifest-path|-j|--jobs|--profile|--color|--message-format|--config|-Z|--lockfile-path)$/u;
const cargoFilters = (words: readonly string[]): boolean => {
  const cargoAt = words.findIndex((word) => /(?:^|\/)cargo$/u.test(word));
  if (cargoAt < 0) return false;
  const rest = words.slice(cargoAt + 1);
  if (rest.some((word) => word === "--test" || word.startsWith("--test="))) return true;
  const testAt = rest.indexOf("test");
  if (testAt < 0) return false;
  const dashes = rest.indexOf("--");
  const end = dashes < 0 ? rest.length : dashes;
  // Combined review 1215: `cargo test truncate_` (the name before any `--`) is the same libtest name filter as `cargo test -- truncate_`.
  if (testAt < end && rest.slice(testAt + 1, end).some((word, index, before) => !word.startsWith("-") && !CARGO_VALUE_FLAG.test(before[index - 1] ?? ""))) return true;
  if (dashes < 0 || dashes < testAt) return false;
  return rest.slice(dashes + 1).some((word, index, after) => !word.startsWith("-") && !LIBTEST_VALUE_FLAG.test(after[index - 1] ?? ""));
};
/** A check that runs only part of a suite: a filter argument, `cargo test -- <name>`, or pytest's `-m <marker>` (after `pytest`, so `python -m pytest` is not one). Node's plain `--test` is the test runner, not a filter. */
export const runsPartOfSuite = (check: { command: { executable?: string | undefined; args: readonly string[] } }): boolean => {
  const words = [...(check.command.executable === undefined ? [] : [check.command.executable]), ...argWordsOf(check.command.args)];
  return cargoFilters(words) || words.some((word, index) => FILTER_ARG.test(word) || (word === "-m" && words.slice(0, index).some((before) => /(?:^|\/)pytest$/u.test(before))));
};

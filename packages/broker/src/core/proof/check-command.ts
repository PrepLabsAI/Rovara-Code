// How a check's command reads: the folder inside its repository it runs in, its words, and whether it names a test file or runs only part of a suite. Moved out of `proof-table.ts` so the table and the scope of a check's review
// (`check-test-files.ts`) read a command the same way. Pure.
import { isTestPath, testMatchesLink } from "@agentx/contracts";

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

// ---- which changed test files a command runs (`check-test-files.ts`): a file or folder it names, a Java class it selects, everything, or not known

/**
 * What a command says it runs of some changed test files: those it names (possibly none of them), the whole suite, a test script whose own words do not say
 * which tests it runs (`npm run test:integration`), or something this code cannot read (`unknown`: a filter, a word that is not known). */
export type CommandRuns<File> = { runs: "files"; files: File[] } | { runs: "suite" } | { runs: "script" } | { runs: "unknown" };

const FILE_WORD = /\.[A-Za-z0-9]+$/u;
/** Runners whose arguments are the files and folders to run, so a bare `test` among them is the folder of that name (for `npm test`, `go test` or `make test` it is the subcommand). */
const DIRECT_RUNNER = /^(?:pytest|py\.test|vitest|jest|mocha|ava|rspec|phpunit|node|ruby)$/u;
/** The words of a plain run of a suite: programs, wrappers, subcommands, joiners, durations, everything under this folder. Any other word may select tests, so the command is then not known. */
const PLAIN_WORD = /^(?:env|corepack|npx|bunx|pnpx|uvx|uv|poetry|pipenv|bundle|tool|exec|dlx|run|run-script|npm|pnpm|yarn|bun|composer|node|python[\d.]*|ruby|php|artisan|rails|rake|go|cargo|nextest|dotnet|mvn|mvnw|mvnd|gradle\d*|gradlew|make|gmake|sh|bash|timeout|cd|test|check|verify|spec|pytest|py\.test|unittest|discover|jest|vitest|mocha|ava|tox|nox|rspec|phpunit|pest|ctest|&&|;|\.{1,3}|\d+[smhd]?)$/u;
/** Flags that take the next word as their value and select no test. */
const VALUE_FLAG = /^(?:--reporter|--outputFile|--junit-?xml|--config|-c|-lc|--tb|--cov|--cov-report|--rootdir|--console|--test-reporter|--test-reporter-destination|--test-concurrency|--test-timeout|--maxWorkers|--minWorkers|--pool|--environment|--timeout|--format|--out|-o|-n|-j|-W|-count|-timeout|--color|--durations)$/u;
/** Other flags and settings that run only part of a suite, or another project's, beside `FILTER_ARG`. */
const SELECTING_WORD = /^(?:(?:-e|--testsuite|--group|--exclude-group|--tags?|--example|--pattern|--include|--dir|--root|--rootDir|--roots|--scope|-pl|--projects|-w|--workspace|-p|--package|-F|--testcase|--name|--features?)(?:=|$)|-Dtest|-Dgroups|-DincludeTags|TESTS?=|TEST_\w+=)/u;
/** A script of the project named after its tests (`test:unit`, `test2`, `integration-tests`, `e2e`). */
const TEST_SCRIPT = /^(?:[\w.-]+[:-])*(?:tests?|specs?|e2e)\d*(?:[:-][\w.-]+)*$/u;
const JVM_SELECTOR = /^(?:--tests=?|-Dtest=)(.*)$/u;

/** The words of a command, its program first, without the quotes of a shell line. */
const wordsOfCommand = (command: { executable: string; args: readonly string[] }): string[] => argWordsOf([command.executable, ...command.args]).map((word) => word.replace(/^["']+|["';]+$/gu, "")).filter((word) => word !== "");
/** A command's word as the path it may be: with no test name or line after it (`::name`, `:12`), no `./` and no `/...`. */
const pathWord = (word: string): string => normalFolder(word.replace(/::.*$/u, "").replace(/:\d+$/u, "").replace(/\/\.{3}$/u, ""));

/**
 * The folders of the repository a path a command (or its report) gives may be under. A check's folder is `repo/<name>/...`, so it is exactly one; any other form does not say where the repository starts, so each end of it is one.
 */
export function foldersOf(cwd: string): string[] {
  const folder = normalFolder(cwd);
  if (/^repo\/[^/]+/u.test(folder)) return [insideRepository(folder)];
  const parts = folder === "" ? [] : folder.split("/");
  return ["", ...parts.map((_, at) => parts.slice(at).join("/"))];
}
export const joinedPath = (folder: string, path: string): string => (folder === "" ? path : path === "" ? folder : `${folder}/${path}`);

/** A path with `*`, `**` or `?` in it as a pattern of whole paths. */
const globOf = (path: string): RegExp => new RegExp(`^${path.replace(/[.+^${}()|[\]\\]/gu, "\\$&").replace(/\*\*\/|\*\*|\*|\?/gu, (mark) => (mark === "**/" ? "(?:.*/)?" : mark === "**" ? ".*" : mark === "*" ? "[^/]*" : "[^/]"))}$`, "u");

/** Whether a word of the command names this file: the file, a folder it is in, or a pattern it matches; for a runner that takes a part of a path (`filters`: vitest, jest), any path with that word in it. */
function wordNames(word: string, folders: readonly string[], path: string, filters = false): boolean {
  const wanted = pathWord(word);
  if (wanted === "" || word.startsWith("-")) return false;
  if (filters && path.includes(wanted)) return true;
  return folders.some((folder) => { const full = joinedPath(folder, wanted); return /[*?]/u.test(full) ? globOf(full).test(path) : underFolder(path, full); });
}

const directRunner = (words: readonly string[]): boolean => words.some((word) => DIRECT_RUNNER.test(word.slice(word.lastIndexOf("/") + 1)));

/** The words of a command that may name what it runs: not the values of its reporting flags, and a word such as `test` only for a runner that takes folders. */
function namingWordsOf(words: readonly string[]): string[] {
  const direct = directRunner(words);
  return words.slice(1).filter((word, at) => !word.startsWith("-") && !VALUE_FLAG.test(words[at]!) && !(PLAIN_WORD.test(word) && !(direct && word === "test")));
}

/** The Java or Kotlin classes a command selects (`--tests demo.CalcTest`, `-Dtest=CalcTest#adds`), as the class paths a report names; none for any other command. */
function jvmClassesOf(words: readonly string[]): string[] {
  const values = words.flatMap((word, at) => (word === "--tests" ? [words[at + 1] ?? ""] : [JVM_SELECTOR.exec(word)?.[1] ?? ""])).flatMap((value) => value.split(","));
  return values.map((value) => value.replace(/#.*$/u, "")).filter((value) => /^[\w$.]+$/u.test(value)).flatMap((value) => [value, value.replace(/\.[^.]+$/u, "")]).map((value) => value.replaceAll(".", "/"));
}

/** What a check's command runs of these changed test files (`CommandRuns`). `isSuite`: the command is a run of the project's tests (`isTestSuiteRun`). Its own words alone: whether the report agrees is `check-test-files.ts`. */
export function commandRuns<File extends { path: string }>(command: { cwd: string; executable: string; args: readonly string[] }, isSuite: boolean, files: readonly File[]): CommandRuns<File> {
  const words = wordsOfCommand(command);
  const folders = foldersOf(command.cwd);
  const naming = namingWordsOf(words);
  const testFiles = naming.filter((word) => FILE_WORD.test(pathWord(word)) && isTestPath(pathWord(word)) && !/[*?]/u.test(word));
  if (testFiles.length > 0) return { runs: "files", files: files.filter((file) => testFiles.some((word) => wordNames(word, folders, file.path))) };
  const classes = jvmClassesOf(words);
  const selected = classes.length === 0 ? [] : files.filter((file) => classes.some((name) => testMatchesLink(`${name}::x`, `${file.path}::x`)));
  if (selected.length > 0) return { runs: "files", files: selected };
  if (runsPartOfSuite({ command }) || words.some((word) => SELECTING_WORD.test(word))) return { runs: "unknown" };
  if (naming.length === 1 && TEST_SCRIPT.test(naming[0]!) && !directRunner(words)) return { runs: "script" };
  if (!isSuite) return { runs: "unknown" };
  if (naming.length === 0) return { runs: "suite" };
  // Every word left must be a folder or a pattern some changed test file is in: one that is none of them selects something this code cannot read.
  const filters = words.some((word) => /(?:^|\/)(?:vitest|jest)$/u.test(word));
  const under = files.filter((file) => naming.some((word) => wordNames(word, folders, file.path, filters)));
  return naming.every((word) => files.some((file) => wordNames(word, folders, file.path, filters))) ? { runs: "files", files: under } : { runs: "unknown" };
}

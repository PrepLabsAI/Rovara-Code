// The test runners a stack uses: how a command is recognised as that runner, how Rovara asks it for a structured report in the clean round (design 2.2; NEW data, no code asks yet: step P2 does), and the wording a
// check's output is read by without a report. Recognition reads the command's own program and arguments (the DIRECT form: `uv run pytest`, `npm test` and the other wrappers are `isTestRunnerCommand`'s reading,
// which keeps its own table until T2d; `RUNNERS_WITHOUT_ROWS` names what that reading knows and no row has).
import {
  ASSERTION_ERROR, ASSERTION_WORD, CANNOT_FIND_MODULE, CANNOT_IMPORT_NAME, COLLECTION_ERROR, COMPILED_MISSING_NAME_PATTERNS, COMPILER_ERROR, EXPECTED_ACTUAL, EXPECTED_TO_BE, FAILED_TO_RESOLVE, GO_BUILD_ERROR, GO_FAIL_LINE,
  GO_MISSING_METHOD, GO_UNDEFINED, GO_UNDEFINED_NAME, MISSING_MODULE_NODE, MISSING_MODULE_PYTHON, MISSING_MODULE_VITE, MODULE_NOT_FOUND, NAME_NOT_A_FUNCTION, NAME_NOT_DEFINED, NAMED_EXPORT_MISSING, NO_ATTRIBUTE, NO_EXPORTED_MEMBER,
  NO_EXPORT_NAMED, NO_SUCH_FILE, NOT_A_FUNCTION, NOT_EXPORTED, PYTEST_ASSERT_WHERE, PYTEST_E_ASSERT, PYTEST_FAILED_ASSERTION, PYTHON_IMPORT_ERROR, PYTHON_NAME_NOT_DEFINED, REFERENCE_ERROR, SUITE_FAILED_TO_RUN,
  SYNTAX_ERROR, TESTING_LIBRARY_ELEMENT, TS_ERROR,
} from "./failure-words.js";
import { NODE_TEST_REPORTER_FILE, NODE_TEST_REPORTER_SOURCE } from "./node-test-reporter.js";
import type { CommandLike, FallbackWords, RunnerId, RunnerRow, SideFiles } from "./types.js";

/** The file name of a program (`./gradlew` -> `gradlew`, `/usr/bin/python3.11` -> `python3.11`), lower case, without a Windows suffix. */
export const programNameOf = (program: string): string => program.slice(program.lastIndexOf("/") + 1).toLowerCase().replace(/\.(?:cmd|bat|exe)$/u, "");

/** The words that are neither flags nor flags' values (`--` ends the flags). */
function positionals(args: readonly string[], valueFlags: ReadonlySet<string>): string[] {
  const found: string[] = [];
  let index = 0;
  while (index < args.length) {
    const word = args[index]!;
    if (word === "--") { found.push(...args.slice(index + 1)); break; }
    if (word.startsWith("-") && word !== "-") index += valueFlags.has(word) ? 2 : 1;
    else { found.push(word); index += 1; }
  }
  return found;
}
const NONE: ReadonlySet<string> = new Set();
const GRADLE_VALUE_FLAGS: ReadonlySet<string> = new Set(["-p", "--project-dir", "-c", "--settings-file", "-b", "--build-file", "-g", "--gradle-user-home", "-I", "--init-script", "--console", "--warning-mode", "-x", "--exclude-task", "--tests", "--include-build", "--project-cache-dir"]);
const MAVEN_VALUE_FLAGS: ReadonlySet<string> = new Set(["-pl", "-f", "-P", "-T", "-s", "-rf", "-t", "-l", "-gs", "-b"]);
const CARGO_VALUE_FLAGS: ReadonlySet<string> = new Set(["-Z", "--config", "--manifest-path", "-C"]);
const GO_VALUE_FLAGS: ReadonlySet<string> = new Set(["-C"]);

/** `python [flags] -m <module>` for one of `modules` (the interpreter's own flags come first; a script name ends the search). */
function pythonModule(command: CommandLike, modules: ReadonlySet<string>): boolean {
  if (!/^python[\d.]*$/u.test(programNameOf(command.executable))) return false;
  const args = command.args;
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index]!;
    if (word === "-m") return modules.has(args[index + 1] ?? "");
    if (word.startsWith("-m") && !word.startsWith("--")) return modules.has(word.slice(2));
    if (word === "-X" || word === "-W") index += 1;
    else if (!word.startsWith("-") || word === "-c") return false;
  }
  return false;
}

/** The script a package manager would run for `test` or `run <name>`, by reading the side's package.json. */
async function packageScript(command: CommandLike, side: SideFiles): Promise<string | undefined> {
  if (!["npm", "pnpm", "yarn", "bun"].includes(programNameOf(command.executable))) return undefined;
  const rest = positionals(command.args, new Set(["--prefix", "-C", "--filter", "-F", "--workspace", "-w", "--cwd", "--dir", "--cache"]));
  const name = rest[0] === "run" || rest[0] === "run-script" ? rest[1] : rest[0];
  if (name === undefined) return undefined;
  try {
    const scripts = (JSON.parse(await side.read("package.json") ?? "{}") as { scripts?: Record<string, unknown> }).scripts;
    const script = scripts?.[name];
    return typeof script === "string" ? script : undefined;
  } catch { return undefined; }
}

const withArgs = (command: CommandLike, extra: readonly string[]): CommandLike => ({ ...command, args: [...command.args, ...extra] });
/** `extra` placed before the first `--`: the words after it belong to a program the tool runs (dotnet's run settings, a test binary), not to the tool. */
const beforeDashes = (command: CommandLike, extra: readonly string[]): CommandLike => {
  const at = command.args.indexOf("--");
  return at < 0 ? withArgs(command, extra) : { ...command, args: [...command.args.slice(0, at), ...extra, ...command.args.slice(at)] };
};
/** The index of the n-th word that is neither a flag nor a flag's value, or -1. */
function positionalIndex(args: readonly string[], valueFlags: ReadonlySet<string>, n: number): number {
  let index = 0;
  let seen = 0;
  while (index < args.length) {
    const word = args[index]!;
    if (word === "--") return -1;
    if (word.startsWith("-") && word !== "-") index += valueFlags.has(word) ? 2 : 1;
    else { if (seen === n) return index; seen += 1; index += 1; }
  }
  return -1;
}
/** An npm script that is the runner and only plain words after it (`vitest run --config x`): arguments appended to a script go to the END of its line, so a script with `&&`, `|`, `;`, a redirect or a substitution would hand them to another program. */
const PLAIN_TAIL = /^[\w\s@./=:,+-]*$/u;
const isPlainRunnerScript = (script: string, runner: RegExp): boolean => { const found = runner.exec(script.trim()); return found !== null && PLAIN_TAIL.test(script.trim().slice(found[0].length)); };
/** Flags of a package manager that move the script's package away from the folder the command runs in: the script read from this folder's package.json would be the wrong one. */
const REDIRECTING_FLAGS = new Set(["--prefix", "-C", "--workspace", "-w", "--workspaces", "--filter", "-F", "--cwd", "--dir", "-r", "--recursive"]);
const namesAny = (words: readonly string[], pattern: RegExp): boolean => words.some((word) => pattern.test(word));
/** `npm` needs `--` before flags meant for the script; the others pass them through. */
const forwarded = (command: CommandLike, extra: readonly string[]): CommandLike => (programNameOf(command.executable) === "npm" && !command.args.includes("--") ? withArgs(command, ["--", ...extra]) : withArgs(command, extra));
const isPackageManager = (command: CommandLike): boolean => ["npm", "pnpm", "yarn", "bun"].includes(programNameOf(command.executable));
const noWords: Pick<FallbackWords, "summary" | "missingName" | "loadFailure" | "assertion"> = { summary: [], missingName: [], loadFailure: [], assertion: [] };

const MISSING_NAME_JS = [NAME_NOT_A_FUNCTION, NAME_NOT_DEFINED, NAMED_EXPORT_MISSING, NO_EXPORTED_MEMBER];
const MISSING_MODULE_JS = [MISSING_MODULE_NODE, MISSING_MODULE_VITE];

const PYTEST_OWN_REPORT = /^(?:--junit-?xml(?:=.*)?|no:junitxml)$/u;
const pytestOwnsReport = (command: CommandLike): boolean => namesAny([...command.args, ...(command.env?.["PYTEST_ADDOPTS"] ?? "").split(/\s+/u)], PYTEST_OWN_REPORT);

const PYTEST_MODULES: ReadonlySet<string> = new Set(["pytest", "py.test"]);
const isPytestProgram = (command: CommandLike): boolean => PYTEST_MODULES.has(programNameOf(command.executable)) || pythonModule(command, PYTEST_MODULES);
/** The environment tools that run a program of the project's own environment: `uv run`, `poetry run`, `pipenv run`, `pdm run`, `rye run`. */
const PYTHON_RUN_WRAPPERS: ReadonlySet<string> = new Set(["uv", "poetry", "pipenv", "pdm", "rye"]);
/** The wrappers' own options that take a value (`uv run --with pkg --python 3.12 pytest`), so a value is never taken for the program. */
const PYTHON_WRAPPER_VALUE_FLAGS: ReadonlySet<string> = new Set(["--with", "--with-requirements", "--with-editable", "-p", "--python", "--project", "--directory", "--env-file", "--group", "--extra", "--package", "--index", "--index-url", "--no-binary-package", "--cache-dir", "--config-file"]);
/** `uv run pytest ...`, `poetry run python -m pytest ...`: the wrapper's `run`, its own options, then the runner. The wrapper hands its environment on, so the report variable reaches pytest. */
function pytestThroughWrapper(command: CommandLike): boolean {
  if (!PYTHON_RUN_WRAPPERS.has(programNameOf(command.executable))) return false;
  const run = command.args.indexOf("run");
  if (run < 0 || command.args.slice(0, run).some((word) => !word.startsWith("-") && !PYTHON_WRAPPER_VALUE_FLAGS.has(word))) return false;
  const after = command.args.slice(run + 1);
  let index = 0;
  while (index < after.length && after[index]!.startsWith("-") && after[index] !== "--") index += PYTHON_WRAPPER_VALUE_FLAGS.has(after[index]!) ? 2 : 1;
  if (after[index] === "--") index += 1;
  const program = after[index];
  return program !== undefined && isPytestProgram({ executable: program, args: after.slice(index + 1) });
}

export const PYTEST: RunnerRow = {
  id: "pytest",
  matches: async (command) => isPytestProgram(command) || pytestThroughWrapper(command),
  report: {
    how: "env", read: "junit", file: "report.xml", allows: async (command) => !pytestOwnsReport(command),
    // The proof shell already sets `PYTEST_ADDOPTS=-p no:cacheprovider` (proof-tools.ts); a variable the command sets replaces it, so this keeps that and adds the report. A command that sets its own value keeps its words and gets only the report.
    apply: (command, nonceDir) => {
      const own = command.env?.["PYTEST_ADDOPTS"];
      return { ...command, env: { ...command.env, PYTEST_ADDOPTS: own === undefined || own.trim() === "" ? `--junitxml=${nonceDir}/report.xml -p no:cacheprovider` : `${own} --junitxml=${nonceDir}/report.xml` } };
    },
  },
  fallback: {
    summary: [/^(?:=+\s*)?(?:\d+ \w+(?:, )?)+ in \d+(?:\.\d+)?s\b/u],
    missingName: [CANNOT_IMPORT_NAME, NO_ATTRIBUTE, PYTHON_NAME_NOT_DEFINED, MISSING_MODULE_PYTHON],
    loadFailure: [PYTHON_IMPORT_ERROR, SYNTAX_ERROR, COLLECTION_ERROR, NO_SUCH_FILE],
    assertion: [ASSERTION_ERROR, PYTEST_E_ASSERT, PYTEST_ASSERT_WHERE, PYTEST_FAILED_ASSERTION, ASSERTION_WORD],
  },
};

const scriptIsVitest = (script: string | undefined): boolean => script !== undefined && /^vitest run(?:\s|$)/u.test(script.trim());
const scriptIsJest = (script: string | undefined): boolean => script !== undefined && /^jest(?:\s|$)/u.test(script.trim());

/** Whether Rovara's flags reach the runner for this command: the runner is the command, or an npm script that is the runner and plain words, in this folder's package.json, and nothing already names a report. */
async function jsFlagsReach(command: CommandLike, side: SideFiles, runner: RegExp, ownReport: RegExp): Promise<boolean> {
  let words = [...command.args];
  if (isPackageManager(command)) {
    if (command.args.some((word) => REDIRECTING_FLAGS.has(word) || word.startsWith("--workspace=") || word.startsWith("--prefix=") || word.startsWith("--filter="))) return false;
    const script = await packageScript(command, side);
    if (script === undefined || !isPlainRunnerScript(script, runner)) return false;
    words = [...words, ...script.split(/\s+/u)];
  }
  return !namesAny(words, ownReport);
}
const VITEST_OWN_REPORT = /^--(?:outputFile(?:\.\w+)?(?:=.*)?|json|reporter=(?:json|junit)\b.*)$/u;
const JEST_OWN_REPORT = /^--(?:outputFile(?:=.*)?|json|testResultsProcessor(?:=.*)?)$/u;
const hasReporterFlag = (words: readonly string[]): boolean => words.some((word) => word === "--reporter" || word.startsWith("--reporter="));

export const VITEST: RunnerRow = {
  id: "vitest",
  matches: async (command, side) => programNameOf(command.executable) === "vitest" || (isPackageManager(command) && scriptIsVitest(await packageScript(command, side))),
  report: {
    how: "args", read: "vitest-json", file: "vitest.json", allows: (command, side) => jsFlagsReach(command, side, /^vitest run(?=\s|$)/u, VITEST_OWN_REPORT),
    // The default reporter stays unless the command names reporters of its own (then its own stay and only the JSON one is added).
    apply: (command, nonceDir) => (isPackageManager(command) ? forwarded : beforeDashes)(command, [...(hasReporterFlag(command.args) ? [] : ["--reporter=default"]), "--reporter=json", `--outputFile.json=${nonceDir}/vitest.json`]),
  },
  fallback: {
    summary: [/^\s*Tests\s+(?:\d+ failed \| )?\d+ passed\b/u],
    missingName: [...MISSING_NAME_JS, ...MISSING_MODULE_JS],
    loadFailure: [CANNOT_FIND_MODULE, FAILED_TO_RESOLVE, NO_EXPORT_NAMED, MODULE_NOT_FOUND, SYNTAX_ERROR, TS_ERROR, NOT_EXPORTED, NOT_A_FUNCTION, REFERENCE_ERROR, NO_SUCH_FILE],
    assertion: [ASSERTION_ERROR, EXPECTED_TO_BE, ASSERTION_WORD, TESTING_LIBRARY_ELEMENT],
  },
};

export const JEST: RunnerRow = {
  id: "jest",
  matches: async (command, side) => programNameOf(command.executable) === "jest" || (isPackageManager(command) && scriptIsJest(await packageScript(command, side))),
  report: {
    how: "args", read: "jest-json", file: "jest.json", allows: (command, side) => jsFlagsReach(command, side, /^jest(?=\s|$)/u, JEST_OWN_REPORT),
    apply: (command, nonceDir) => (isPackageManager(command) ? forwarded : beforeDashes)(command, ["--json", `--outputFile=${nonceDir}/jest.json`]),
  },
  fallback: {
    summary: [/^\s*Tests:\s+(?:\d+ failed, )?\d+ passed\b/u],
    missingName: [...MISSING_NAME_JS, MISSING_MODULE_NODE],
    loadFailure: [CANNOT_FIND_MODULE, MODULE_NOT_FOUND, SYNTAX_ERROR, TS_ERROR, SUITE_FAILED_TO_RUN, NOT_A_FUNCTION, REFERENCE_ERROR, NO_SUCH_FILE],
    assertion: [ASSERTION_ERROR, EXPECTED_TO_BE, ASSERTION_WORD, TESTING_LIBRARY_ELEMENT],
  },
};

/** The node:test runner's flag, as a package script writes it: `node --test` first, then plain words (a path, a glob, a name pattern). */
const NODE_TEST_SCRIPT = /^node(?:\s+--[\w-]+(?:=\S+)?)*\s+--test(?=\s|$)/u;
const NODE_OWN_REPORTER = /^--test-reporter(?:=.*)?$/u;
const nodeOwnsReport = (command: CommandLike, script: string | undefined): boolean => namesAny([...command.args, ...(script?.split(/\s+/u) ?? []), ...(command.env?.["NODE_OPTIONS"] ?? "").split(/\s+/u)], NODE_OWN_REPORTER);
const isNodeTestWords = (words: readonly string[]): boolean => words.includes("--test") && !words.slice(0, words.indexOf("--test")).some((word) => !word.startsWith("-"));

/**
 * node:test (Node 20 and later). The report is asked for in `NODE_OPTIONS` (an option placed after a script's own words would go to the test file, not to the runner), kept beside the TAP the check always printed (a non-terminal run's default
 * reporter), so every reader of the check's output sees what it always saw. A command or script that names a reporter of its own is left as it is.
 * DEEP-CHECK-1220 Issue 2: Node's own `junit` reporter names no test file (every class is `test`), so the report is written by Rovara's reporter (`node-test-reporter.ts`, written into the run's report folder): the same JUnit XML
 * with each test case's `file`, so a test's id is `file::name` like every other runner's. Only the reporting is added: the command, its arguments, its tests, its exit code and its stdout stay as they were.
 */
export const NODE_TEST: RunnerRow = {
  id: "node-test",
  matches: async (command, side) => (programNameOf(command.executable) === "node" && isNodeTestWords(command.args)) || (isPackageManager(command) && NODE_TEST_SCRIPT.test((await packageScript(command, side))?.trim() ?? "")),
  report: {
    how: "env", read: "junit", file: "node.xml", files: { [NODE_TEST_REPORTER_FILE]: NODE_TEST_REPORTER_SOURCE },
    allows: async (command, side) => {
      const script = isPackageManager(command) ? await packageScript(command, side) : undefined;
      // The variable reaches every node the script starts, so the script need not be only the runner; it must be this folder's own (a flag that moves the script's package would read the wrong package.json).
      if (isPackageManager(command) && (command.args.some((word) => REDIRECTING_FLAGS.has(word) || word.startsWith("--workspace=") || word.startsWith("--prefix=") || word.startsWith("--filter=")) || script === undefined)) return false;
      return !nodeOwnsReport(command, script);
    },
    apply: (command, nonceDir) => {
      const own = command.env?.["NODE_OPTIONS"];
      const flags = `--test-reporter=tap --test-reporter-destination=stdout --test-reporter=${nonceDir}/${NODE_TEST_REPORTER_FILE} --test-reporter-destination=${nonceDir}/node.xml`;
      return { ...command, env: { ...command.env, NODE_OPTIONS: own === undefined || own.trim() === "" ? flags : `${own} ${flags}` } };
    },
  },
  fallback: {
    summary: [/^# pass [1-9]\d*\b/mu],
    missingName: [...MISSING_NAME_JS, MISSING_MODULE_NODE],
    loadFailure: [CANNOT_FIND_MODULE, MODULE_NOT_FOUND, SYNTAX_ERROR, NOT_EXPORTED, NOT_A_FUNCTION, REFERENCE_ERROR, NO_SUCH_FILE],
    assertion: [ASSERTION_ERROR, EXPECTED_TO_BE, ASSERTION_WORD],
  },
};

export const GO_TEST: RunnerRow = {
  id: "go-test",
  matches: async (command) => programNameOf(command.executable) === "go" && positionals(command.args, GO_VALUE_FLAGS)[0] === "test",
  report: {
    how: "stdout_json", read: "gotest-json",
    // `-json` goes right after `test` (not at the end, where `-args` or a package list may be, and not at `args[0]`, which `go -C dir test` has as a flag).
    apply: (command) => {
      const at = positionalIndex(command.args, GO_VALUE_FLAGS, 0);
      return at < 0 || command.args.includes("-json") ? command : { ...command, args: [...command.args.slice(0, at + 1), "-json", ...command.args.slice(at + 1)] };
    },
  },
  fallback: {
    summary: [/^ok\s+\S+\s+[\d.]+s\b(?!.*no test files)/u, /^\s*--- PASS: /mu],
    missingName: [GO_UNDEFINED_NAME, GO_MISSING_METHOD],
    loadFailure: [COMPILER_ERROR, GO_BUILD_ERROR, GO_UNDEFINED, NO_SUCH_FILE],
    assertion: [GO_FAIL_LINE, EXPECTED_ACTUAL],
  },
};

/** The folder Gradle always writes for the test task, read as a folder of per-test records. */
export const GRADLE_TEST: RunnerRow = {
  id: "gradle-test",
  matches: async (command) => {
    const name = programNameOf(command.executable);
    return (/^gradle\d*$/u.test(name) || name === "gradlew") && positionals(command.args, GRADLE_VALUE_FLAGS).some((word) => /^(?:[\w.-]*:)*test$/u.test(word));
  },
  report: { how: "default_folder", read: "records-folder", apply: (command) => command },
  fallback: {
    // Gradle prints a count only when a test failed (`12 tests completed, 1 failed`); a clean run prints none, so a passing run has no summary line to read.
    summary: [/^\d+ tests? completed, \d+ failed$/u],
    missingName: [...COMPILED_MISSING_NAME_PATTERNS],
    loadFailure: [COMPILER_ERROR, NO_SUCH_FILE],
    assertion: [ASSERTION_ERROR, EXPECTED_ACTUAL],
  },
};

export const MAVEN_SUREFIRE: RunnerRow = {
  id: "maven-surefire",
  matches: async (command) => {
    const name = programNameOf(command.executable);
    return ["mvn", "mvnw", "mvnd"].includes(name) && !command.args.some((word) => /^-D(?:skipTests|maven\.test\.skip)(?:=true)?$/u.test(word)) && positionals(command.args, MAVEN_VALUE_FLAGS).includes("test");
  },
  report: { how: "default_folder", read: "records-folder", apply: (command) => command },
  fallback: {
    summary: [/^\[INFO\] Tests run: \d+/u],
    missingName: [...COMPILED_MISSING_NAME_PATTERNS],
    loadFailure: [COMPILER_ERROR, NO_SUCH_FILE],
    assertion: [ASSERTION_ERROR, EXPECTED_ACTUAL],
  },
};

const cargoSubcommand = (command: CommandLike): string[] => positionals(command.args, CARGO_VALUE_FLAGS).filter((word) => !word.startsWith("+"));

export const CARGO_TEST: RunnerRow = {
  id: "cargo-test",
  matches: async (command) => programNameOf(command.executable) === "cargo" && cargoSubcommand(command)[0] === "test",
  // A libtest JSON report needs a nightly toolchain (`-Z unstable-options --format json`): no report on the image's stable Rust.
  report: undefined,
  fallback: {
    summary: [/^test result: ok\./u],
    missingName: [...COMPILED_MISSING_NAME_PATTERNS],
    loadFailure: [COMPILER_ERROR, NO_SUCH_FILE],
    assertion: [ASSERTION_WORD, EXPECTED_ACTUAL],
  },
};

export const NEXTEST: RunnerRow = {
  id: "nextest",
  matches: async (command) => programNameOf(command.executable) === "cargo" && cargoSubcommand(command)[0] === "nextest" && cargoSubcommand(command)[1] === "run",
  // Needs cargo-nextest in the tool store and a Rovara-owned config that defines a JUnit profile (step T5). `--profile rovara` alone would be refused ("profile not found") on a repository that has no such profile, so P2 does not add it: `allows` is false until T5.
  report: { how: "args", read: "junit", allows: async () => false, apply: (command) => withArgs(command, ["--profile", "rovara"]) },
  fallback: { ...noWords, missingName: [...COMPILED_MISSING_NAME_PATTERNS], loadFailure: [COMPILER_ERROR, NO_SUCH_FILE] },
};

/** A project that names a `trx` logger, or a results folder, owns its report; any other logger stays and Rovara's is added beside it. Only the words before `--` are dotnet's own. */
const dotnetOwnsReport = (all: readonly string[]): boolean => { const at = all.indexOf("--"); const args = at < 0 ? all : all.slice(0, at); return args.some((word, index) => word === "--results-directory" || word.startsWith("--results-directory=") || /^(?:--logger|-l)=?.*trx/u.test(word) || ((word === "--logger" || word === "-l") && /trx/u.test(args[index + 1] ?? ""))); };

export const DOTNET_TEST: RunnerRow = {
  id: "dotnet-test",
  matches: async (command) => programNameOf(command.executable) === "dotnet" && positionals(command.args, NONE)[0] === "test",
  // One `.trx` per test project in a folder of Rovara's own (`LogFileName` would make a solution's projects write the SAME file, so only the last one would be there).
  report: { how: "args", read: "trx", allows: async (command) => !dotnetOwnsReport(command.args), apply: (command, nonceDir) => beforeDashes(command, ["--logger", "trx", "--results-directory", nonceDir]) },
  fallback: {
    summary: [/\bPassed:\s+[1-9]\d*\b/u],
    missingName: [...COMPILED_MISSING_NAME_PATTERNS],
    loadFailure: [COMPILER_ERROR, NO_SUCH_FILE],
    assertion: [ASSERTION_WORD, EXPECTED_ACTUAL],
  },
};

// ---- PHP and Ruby (P4): the wrappers a repository's own commands go through are looked through here, once, so every runner row below reads the program that really runs.

/** `bundle exec <program> ...` as the program it runs (Bundler's own options between `exec` and the program are skipped); any other command as it is. A `bundle` that is not `exec` is left alone. */
function throughBundler(command: CommandLike): CommandLike {
  if (programNameOf(command.executable) !== "bundle" && programNameOf(command.executable) !== "bundler") return command;
  const exec = command.args.indexOf("exec");
  if (exec < 0 || command.args.slice(0, exec).some((word) => !word.startsWith("-"))) return command;
  let at = exec + 1;
  while (at < command.args.length && command.args[at]!.startsWith("-") && command.args[at] !== "--") at += 1;
  if (command.args[at] === "--") at += 1;
  const program = command.args[at];
  return program === undefined ? command : { ...command, executable: program, args: command.args.slice(at + 1) };
}

/** `composer <script>` / `composer run-script <script>` as the command line of the script in composer.json (a plain string or a one-element list), or undefined. A script that calls other scripts (`@other`) is not followed. */
async function composerScript(command: CommandLike, side: SideFiles): Promise<string | undefined> {
  if (programNameOf(command.executable) !== "composer") return undefined;
  const rest = positionals(command.args, new Set(["-d", "--working-dir", "--timeout"]));
  const name = rest[0] === "run-script" || rest[0] === "run" ? rest[1] : rest[0];
  if (name === undefined || command.args.some((word) => word === "-d" || word === "--working-dir" || word.startsWith("--working-dir="))) return undefined;
  try {
    const script = (JSON.parse(await side.read("composer.json") ?? "{}") as { scripts?: Record<string, unknown> }).scripts?.[name];
    const line = typeof script === "string" ? script : Array.isArray(script) && script.length === 1 && typeof script[0] === "string" ? script[0] : undefined;
    return line?.trim().replace(/^@php\s+/u, "php ");
  } catch { return undefined; }
}

const OWN_OR_PARALLEL = /^--(?:log-junit|parallel)(?:=.*)?$/u;
/** `phpunit`, `pest`, `php vendor/bin/phpunit`, `php artisan test`: the programs that take PHPUnit's own `--log-junit`. */
const isPhpunitWords = (executable: string, args: readonly string[]): boolean => {
  const program = programNameOf(executable);
  if (program === "phpunit" || program === "pest") return true;
  if (program !== "php") return false;
  const [script, next] = positionals(args, NONE);
  return script !== undefined && (["phpunit", "pest"].includes(script.slice(script.lastIndexOf("/") + 1)) || (script === "artisan" && next === "test"));
};
/** A composer script that is the runner and only plain words after it (`phpunit --colors`, `@php artisan test`): arguments after `--` are appended to its end. */
const PHP_RUNNER_SCRIPT = /^(?:(?:php\s+)?(?:\.?\/?vendor\/bin\/)?(?:phpunit|pest)|php\s+artisan\s+test)(?=\s|$)/u;
const PHP_PLAIN_TAIL = /^[\w\s@./=:,+-]*$/u;
const isPlainPhpScript = (script: string): boolean => { const found = PHP_RUNNER_SCRIPT.exec(script); return found !== null && PHP_PLAIN_TAIL.test(script.slice(found[0].length)); };

export const PHPUNIT: RunnerRow = {
  id: "phpunit",
  matches: async (command, side) => {
    if (isPhpunitWords(command.executable, command.args)) return true;
    const script = await composerScript(command, side);
    if (script !== undefined) { const [program = "", ...args] = script.split(/\s+/u); return isPhpunitWords(program, args); }
    return false;
  },
  // `php artisan test` forwards the options it does not know to PHPUnit, except in `--parallel` mode (another runner), so that mode is left as it is; a run that refuses the flag exits at once without a report and is run again as it was (runner-reports.ts).
  // A composer script gets the flag after `--` only when the script is the runner and plain words (composer appends the words after `--` to the script's command).
  report: {
    how: "args", read: "junit", file: "r.xml",
    allows: async (command, side) => {
      if (namesAny(command.args, OWN_OR_PARALLEL)) return false;
      if (programNameOf(command.executable) !== "composer") return true;
      const script = await composerScript(command, side);
      return script !== undefined && isPlainPhpScript(script) && !namesAny(script.split(/\s+/u), OWN_OR_PARALLEL);
    },
    apply: (command, nonceDir) => {
      const flags = ["--log-junit", `${nonceDir}/r.xml`];
      if (programNameOf(command.executable) !== "composer") return beforeDashes(command, flags);
      return withArgs(command, command.args.includes("--") ? flags : ["--", ...flags]);
    },
  },
  fallback: { ...noWords, summary: [/^OK \([1-9]\d* tests?\b/u], loadFailure: [NO_SUCH_FILE], assertion: [ASSERTION_WORD, EXPECTED_ACTUAL] },
};

const rspecNamesFormat = (args: readonly string[]): boolean => args.some((word) => word === "--format" || word === "-f" || word.startsWith("--format=") || /^-f\w/u.test(word));
const rakeTasks = (command: CommandLike): string[] => positionals(command.args, NONE).filter((word) => !word.includes("="));
const RSPEC_OWN_REPORT = /^(?:json|--format=json|--out(?:=.*)?|-fj)$/u;

export const RSPEC: RunnerRow = {
  id: "rspec",
  matches: async (command) => {
    const inner = throughBundler(command);
    return programNameOf(inner.executable) === "rspec" || (programNameOf(inner.executable) === "rake" && rakeTasks(inner).some((task) => task === "spec" || task.startsWith("spec:")));
  },
  // A formatter named on the command line REPLACES the ones in `.rspec`, so naming only `json` would silence the console: `progress` keeps a summary line (a command that names formatters keeps them and only adds `json`). Exit codes are the same.
  // `rake spec` takes the same words in SPEC_OPTS (RSpec reads that variable), unless the command or its environment already sets it.
  report: {
    how: "args", read: "rspec-json", file: "r.json",
    allows: async (command) => !namesAny(command.args, RSPEC_OWN_REPORT) && (programNameOf(throughBundler(command).executable) !== "rake" || (command.env?.["SPEC_OPTS"] ?? "").trim() === ""),
    apply: (command, nonceDir) => {
      const inner = throughBundler(command);
      if (programNameOf(inner.executable) === "rake") return { ...command, env: { ...command.env, SPEC_OPTS: `--format progress --format json --out ${nonceDir}/r.json` } };
      // The flags go before a `--` and after the program: `bundle exec rspec --format json` hands them on.
      return beforeDashes(command, [...(rspecNamesFormat(command.args) ? [] : ["--format", "progress"]), "--format", "json", "--out", `${nonceDir}/r.json`]);
    },
  },
  fallback: { ...noWords, summary: [/^[1-9]\d* examples?, /u], loadFailure: [NO_SUCH_FILE], assertion: [EXPECTED_ACTUAL] },
};

/** Where the image keeps Rovara's Minitest reporter (environments/base/Dockerfile; a contract test keeps them equal). Minitest finds `minitest/*_plugin.rb` on RUBYLIB. */
export const MINITEST_PLUGIN_DIRECTORY = "/opt/rovara/ruby/lib";
const RUBY_TEST_FILE = /(?:^|\/)(?:test_[^/]*|[^/]*_test)\.rb$/u;
/** Interpreter flags that take the NEXT word as their value when written alone (`-W` does not: its level is attached, `-W2`). */
const RUBY_VALUE_FLAGS: ReadonlySet<string> = new Set(["-I", "-r", "-C", "-E", "-F", "-K"]);
/** Short flags whose value (or optional value) is the rest of the word. */
const RUBY_ATTACHED_VALUE = "IrCEFKWTxi0";
/**
 * `ruby [interpreter flags] <file> [args]`: the SCRIPT ruby runs (its first word that is not a flag) is a test file by its name. Inline code (`-e`, alone or in a cluster like `-we`) is never a test run, and a test file named only as an
 * argument of another script (`ruby script.rb test/x_test.rb`) is not either. Flags that take the next word as their value (`-I lib`, `-r helper`, `-C dir`, `-E enc`) skip it; an attached value (`-Ilib`, `-W2`) is part of the flag.
 */
function rubyRunsTestFile(args: readonly string[]): boolean {
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index]!;
    if (word === "--") return RUBY_TEST_FILE.test(args[index + 1] ?? "");
    if (!word.startsWith("-") || word === "-") return RUBY_TEST_FILE.test(word);
    const kind = rubyFlagKind(word);
    if (kind === "inline") return false;
    if (kind === "takes_next") index += 1;
  }
  return false;
}
/** What one flag word of `ruby` is: inline code (`--eval`, `-e` alone or in a cluster: never a test run), a flag whose value is the NEXT word, or a flag that stands alone (its value, if any, attached). */
function rubyFlagKind(word: string): "inline" | "takes_next" | "alone" {
  if (word.startsWith("--")) return word === "--eval" || word.startsWith("--eval=") ? "inline" : "alone";
  if (RUBY_VALUE_FLAGS.has(word)) return "takes_next";
  // A short-flag cluster: a flag whose value is attached ends it (`-Itest` holds an `e` that is not `-e`).
  for (const flag of word.slice(1)) {
    if (flag === "e") return "inline";
    if (RUBY_ATTACHED_VALUE.includes(flag)) break;
  }
  return "alone";
}
/** `ruby [-Ilib -Itest -w] test/x_test.rb`, `rake test` and its `test:` tasks, `rails test` and `bin/rails test`, each through `bundle exec` too. */
function isMinitestWords(command: CommandLike): boolean {
  const inner = throughBundler(command);
  const program = programNameOf(inner.executable);
  if (program === "ruby") return rubyRunsTestFile(inner.args);
  if (program === "rake") return rakeTasks(inner).some((task) => task === "test" || task.startsWith("test:"));
  if (program === "rails") return positionals(inner.args, NONE)[0] === "test";
  return false;
}
const minitestOwnsReport = (command: CommandLike): boolean => command.env?.["ROVARA_JUNIT_FILE"] !== undefined;

/**
 * Minitest has no report of its own: Rovara's reporter (`MINITEST_PLUGIN_DIRECTORY/minitest/rovara_junit_plugin.rb`, loaded by Minitest from RUBYLIB) writes the JUnit XML the other languages give, to the path in ROVARA_JUNIT_FILE. Nothing
 * of the repository changes; a repository that already uses its own Minitest reporter library may drop ours, and the check then has no report (judged by exit code and words, as before). The file names the test's own path and its method, so an id is `test/x_test.rb::test_adds`.
 */
export const MINITEST: RunnerRow = {
  id: "minitest",
  matches: async (command) => isMinitestWords(command),
  report: {
    how: "env", read: "junit", file: "minitest.xml", allows: async (command) => !minitestOwnsReport(command),
    apply: (command, nonceDir) => {
      const own = command.env?.["RUBYLIB"];
      return { ...command, env: { ...command.env, ROVARA_JUNIT_FILE: `${nonceDir}/minitest.xml`, RUBYLIB: own === undefined || own.trim() === "" ? MINITEST_PLUGIN_DIRECTORY : `${MINITEST_PLUGIN_DIRECTORY}:${own}` } };
    },
  },
  // Minitest's own words: the summary line a passing run prints, and its failure's `Expected: x\n  Actual: y`. A script that cannot be loaded says `No such file or directory -- <file> (LoadError)`: the existing `no such file` pattern.
  fallback: { ...noWords, summary: [/^[1-9]\d* runs?, \d+ assertions?, 0 failures, 0 errors\b/u], loadFailure: [NO_SUCH_FILE], assertion: [EXPECTED_ACTUAL] },
};

/** What `contracts/src/test-command.ts` `isTestRunnerCommand` recognises as a test run that no runner row models yet (T2d decides): runners by name, wrapper tools, and build-tool test targets. */
export const RUNNERS_WITHOUT_ROWS: readonly string[] = ["mocha", "tox", "nox", "ctest", "python -m unittest", "npm/pnpm/yarn/bun/composer test", "make test", "make check"];

// ---- "no test matched the filter" (issue 3, owner option A, 12-14)

/**
 * What one runner prints, word for word, when its run STARTED, built what it builds, and then found no test matching the command's filter (`gradle test --tests <class>`, `mvn test -Dtest=<class>`, `pytest -k <name>`) or path. The
 * proof's control run (the unchanged code with its own tests) runs the SAME filtered command as the check, so a check filtered to a test class the change added always meets this on the unchanged code. Read as "the unchanged code built,
 * and the new test did not exist there yet", never as a passing old suite.
 *   exitCode   the runner's exit code for exactly this case (Gradle and Maven 1; pytest 5, with its "N deselected" sentence).
 *   sentences  the runner's own sentence; one must be in the output.
 *   notBuilt   words that say the run did NOT build or load (a compile error, an import error, a collection error) or that a test ran and failed: any one of them and the run is never read as built.
 * Gradle and Maven compile the main and test code before they look for a matching test; pytest imports every collected module before it deselects (an import error is exit 2, never 5). A run that collected or loaded nothing
 * (pytest's "no tests ran", jest's and vitest's "no test files") is never read as built: a control that ran no test is no control (review of #2236).
 */
export interface NoTestMatchedWords {
  readonly exitCode: number;
  readonly sentences: readonly RegExp[];
  readonly notBuilt: readonly RegExp[];
}

const JVM_NOT_BUILT: readonly RegExp[] = [
  /cannot find symbol/iu, /compilation (?:failed|error|failure)/iu, /COMPILATION ERROR/u, /^e: /mu, /Unresolved reference/u, /\.(?:java|kt|groovy|scala):\[?\d+[,:\]]/u, /\berror: /u, /Could not resolve /u,
  /There were failing tests/u, /There are test failures/u, /Build completed with \d+ failures/u, /Tests run: \d+, Failures: [1-9]/u, /Tests run: \d+, Failures: \d+, Errors: [1-9]/u, /\d+ tests? completed, [1-9]\d* failed/u,
];

export const NO_TEST_MATCHED: Readonly<Partial<Record<RunnerId, NoTestMatchedWords>>> = {
  "gradle-test": { exitCode: 1, sentences: [/No tests found for given includes: \[/u], notBuilt: JVM_NOT_BUILT },
  "maven-surefire": { exitCode: 1, sentences: [/No tests matching pattern "[^"\n]*" were executed!/u, /No tests were executed!/u], notBuilt: JVM_NOT_BUILT },
  // Review of #2236: only "N deselected" (pytest collected, so imported, the old test modules, and the filter named none of them). "no tests ran" means nothing was collected (an old code with no test of its own): a control that
  // ran no test and loaded nothing is no control. jest and vitest load nothing before they look for files, so their "No tests found" / "No test files found" is the same nothing, and they have no row (B1's planned control
  // runs the old suite without the added path instead).
  pytest: { exitCode: 5, sentences: [/^=* ?\d+ deselected in \d+(?:\.\d+)?s ?=*$/mu], notBuilt: [COLLECTION_ERROR, PYTHON_IMPORT_ERROR, SYNTAX_ERROR, /\b\d+ errors?\b/u, /\b\d+ failed\b/u] },
};

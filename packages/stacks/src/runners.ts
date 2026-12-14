// The test runners a stack uses: how a command is recognised as that runner, how Rovara asks it for a structured report in the clean round (design 2.2; NEW data, no code asks yet: step P2 does), and the wording a
// check's output is read by without a report. Recognition reads the command's own program and arguments (the DIRECT form: `uv run pytest`, `npm test` and the other wrappers are `isTestRunnerCommand`'s reading,
// which keeps its own table until T2d; `RUNNERS_WITHOUT_ROWS` names what that reading knows and no row has).
import {
  ASSERTION_ERROR, ASSERTION_WORD, CANNOT_FIND_MODULE, CANNOT_IMPORT_NAME, COLLECTION_ERROR, COMPILED_MISSING_NAME_PATTERNS, COMPILER_ERROR, EXPECTED_ACTUAL, EXPECTED_TO_BE, FAILED_TO_RESOLVE, GO_BUILD_ERROR, GO_FAIL_LINE,
  GO_UNDEFINED, GO_UNDEFINED_NAME, MISSING_MODULE_NODE, MISSING_MODULE_PYTHON, MISSING_MODULE_VITE, MODULE_NOT_FOUND, NAME_NOT_A_FUNCTION, NAME_NOT_DEFINED, NAMED_EXPORT_MISSING, NO_ATTRIBUTE, NO_EXPORTED_MEMBER,
  NO_EXPORT_NAMED, NO_SUCH_FILE, NOT_A_FUNCTION, NOT_EXPORTED, PYTEST_ASSERT_WHERE, PYTEST_E_ASSERT, PYTEST_FAILED_ASSERTION, PYTHON_IMPORT_ERROR, PYTHON_NAME_NOT_DEFINED, REFERENCE_ERROR, SUITE_FAILED_TO_RUN,
  SYNTAX_ERROR, TS_ERROR,
} from "./failure-words.js";
import type { CommandLike, FallbackWords, RunnerRow, SideFiles } from "./types.js";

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
/** `npm` needs `--` before flags meant for the script; the others pass them through. */
const forwarded = (command: CommandLike, extra: readonly string[]): CommandLike => (programNameOf(command.executable) === "npm" && !command.args.includes("--") ? withArgs(command, ["--", ...extra]) : withArgs(command, extra));
const isPackageManager = (command: CommandLike): boolean => ["npm", "pnpm", "yarn", "bun"].includes(programNameOf(command.executable));
const noWords: Pick<FallbackWords, "summary" | "missingName" | "loadFailure" | "assertion"> = { summary: [], missingName: [], loadFailure: [], assertion: [] };

const MISSING_NAME_JS = [NAME_NOT_A_FUNCTION, NAME_NOT_DEFINED, NAMED_EXPORT_MISSING, NO_EXPORTED_MEMBER];
const MISSING_MODULE_JS = [MISSING_MODULE_NODE, MISSING_MODULE_VITE];

export const PYTEST: RunnerRow = {
  id: "pytest",
  matches: async (command) => ["pytest", "py.test"].includes(programNameOf(command.executable)) || pythonModule(command, new Set(["pytest", "py.test"])),
  report: { how: "env", read: "junit", apply: (command, nonceDir) => ({ ...command, env: { ...command.env, PYTEST_ADDOPTS: `--junitxml=${nonceDir}/report.xml -p no:cacheprovider` } }) },
  fallback: {
    summary: [/^(?:=+\s*)?(?:\d+ \w+(?:, )?)+ in \d+(?:\.\d+)?s\b/u],
    missingName: [CANNOT_IMPORT_NAME, NO_ATTRIBUTE, PYTHON_NAME_NOT_DEFINED, MISSING_MODULE_PYTHON],
    loadFailure: [PYTHON_IMPORT_ERROR, SYNTAX_ERROR, COLLECTION_ERROR, NO_SUCH_FILE],
    assertion: [ASSERTION_ERROR, PYTEST_E_ASSERT, PYTEST_ASSERT_WHERE, PYTEST_FAILED_ASSERTION, ASSERTION_WORD],
  },
};

const scriptIsVitest = (script: string | undefined): boolean => script !== undefined && /^vitest run(?:\s|$)/u.test(script.trim());
const scriptIsJest = (script: string | undefined): boolean => script !== undefined && /^jest(?:\s|$)/u.test(script.trim());

export const VITEST: RunnerRow = {
  id: "vitest",
  matches: async (command, side) => programNameOf(command.executable) === "vitest" || (isPackageManager(command) && scriptIsVitest(await packageScript(command, side))),
  report: { how: "args", read: "vitest-json", apply: (command, nonceDir) => (isPackageManager(command) ? forwarded : withArgs)(command, ["--reporter=default", "--reporter=json", `--outputFile.json=${nonceDir}/vitest.json`]) },
  fallback: {
    summary: [/^\s*Tests\s+(?:\d+ failed \| )?\d+ passed\b/u],
    missingName: [...MISSING_NAME_JS, ...MISSING_MODULE_JS],
    loadFailure: [CANNOT_FIND_MODULE, FAILED_TO_RESOLVE, NO_EXPORT_NAMED, MODULE_NOT_FOUND, SYNTAX_ERROR, TS_ERROR, NOT_EXPORTED, NOT_A_FUNCTION, REFERENCE_ERROR, NO_SUCH_FILE],
    assertion: [ASSERTION_ERROR, EXPECTED_TO_BE, ASSERTION_WORD],
  },
};

export const JEST: RunnerRow = {
  id: "jest",
  matches: async (command, side) => programNameOf(command.executable) === "jest" || (isPackageManager(command) && scriptIsJest(await packageScript(command, side))),
  report: { how: "args", read: "jest-json", apply: (command, nonceDir) => (isPackageManager(command) ? forwarded : withArgs)(command, ["--json", `--outputFile=${nonceDir}/jest.json`]) },
  fallback: {
    summary: [/^\s*Tests:\s+(?:\d+ failed, )?\d+ passed\b/u],
    missingName: [...MISSING_NAME_JS, MISSING_MODULE_NODE],
    loadFailure: [CANNOT_FIND_MODULE, MODULE_NOT_FOUND, SYNTAX_ERROR, TS_ERROR, SUITE_FAILED_TO_RUN, NOT_A_FUNCTION, REFERENCE_ERROR, NO_SUCH_FILE],
    assertion: [ASSERTION_ERROR, EXPECTED_TO_BE, ASSERTION_WORD],
  },
};

export const GO_TEST: RunnerRow = {
  id: "go-test",
  matches: async (command) => programNameOf(command.executable) === "go" && positionals(command.args, GO_VALUE_FLAGS)[0] === "test",
  report: { how: "stdout_json", read: "gotest-json", apply: (command) => (command.args.includes("-json") ? command : { ...command, args: [command.args[0] ?? "test", "-json", ...command.args.slice(1)] }) },
  fallback: {
    summary: [/^ok\s+\S+\s+[\d.]+s\b(?!.*no test files)/u, /^\s*--- PASS: /mu],
    missingName: [GO_UNDEFINED_NAME],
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
  // Needs cargo-nextest in the tool store (step T5) and a `rovara` profile that writes JUnit.
  report: { how: "args", read: "junit", apply: (command) => withArgs(command, ["--profile", "rovara"]) },
  fallback: { ...noWords, missingName: [...COMPILED_MISSING_NAME_PATTERNS], loadFailure: [COMPILER_ERROR, NO_SUCH_FILE] },
};

export const DOTNET_TEST: RunnerRow = {
  id: "dotnet-test",
  matches: async (command) => programNameOf(command.executable) === "dotnet" && positionals(command.args, NONE)[0] === "test",
  report: { how: "args", read: "trx", apply: (command, nonceDir) => withArgs(command, ["--logger", `trx;LogFileName=${nonceDir}/r.trx`]) },
  fallback: {
    summary: [/\bPassed:\s+[1-9]\d*\b/u],
    missingName: [...COMPILED_MISSING_NAME_PATTERNS],
    loadFailure: [COMPILER_ERROR, NO_SUCH_FILE],
    assertion: [ASSERTION_WORD, EXPECTED_ACTUAL],
  },
};

export const PHPUNIT: RunnerRow = {
  id: "phpunit",
  matches: async (command) => {
    if (programNameOf(command.executable) === "phpunit") return true;
    if (programNameOf(command.executable) !== "php") return false;
    const [script, next] = positionals(command.args, NONE);
    return script !== undefined && (script.slice(script.lastIndexOf("/") + 1) === "phpunit" || (script === "artisan" && next === "test"));
  },
  report: { how: "args", read: "junit", apply: (command, nonceDir) => withArgs(command, ["--log-junit", `${nonceDir}/r.xml`]) },
  fallback: { ...noWords, summary: [/^OK \([1-9]\d* tests?\b/u], loadFailure: [NO_SUCH_FILE], assertion: [ASSERTION_WORD, EXPECTED_ACTUAL] },
};

export const RSPEC: RunnerRow = {
  id: "rspec",
  matches: async (command) => programNameOf(command.executable) === "rspec",
  report: { how: "args", read: "rspec-json", apply: (command, nonceDir) => withArgs(command, ["--format", "json", "--out", `${nonceDir}/r.json`]) },
  fallback: { ...noWords, summary: [/^[1-9]\d* examples?, /u], loadFailure: [NO_SUCH_FILE], assertion: [EXPECTED_ACTUAL] },
};

/** What `contracts/src/test-command.ts` `isTestRunnerCommand` recognises as a test run that no runner row models yet (T2d decides): runners by name, wrapper tools, and build-tool test targets. */
export const RUNNERS_WITHOUT_ROWS: readonly string[] = ["mocha", "tox", "nox", "ctest", "python -m unittest", "node --test", "npm/pnpm/yarn/bun/composer test", "make test", "make check", "rake test", "rake spec"];

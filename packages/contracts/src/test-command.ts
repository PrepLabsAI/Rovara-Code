// ONE recogniser for "does this command run the project's tests", shared by the worker (which checks to measure on the unchanged code), the broker's check results (is a check a test-suite run) and the change
// tier (did a CI change take a test command away). It reads past `env`, `NAME=value`, `timeout N` and the `uv run` / `poetry run` / `pipenv run` / `npx` / `pnpm exec` / `bunx` wrappers, past the flags that come
// before the test subcommand (`gradle --console=plain test`, `mvn -B test`), and matches the program by its file name (`./gradlew`, `.venv/bin/pytest`). Pure.
//
// This is the BROAD reading, for deciding what to measure and report. The replay validator (`matchTestCommand`) and the auto-mutation wiring keep the narrow, exact `isTestCommandHead` in checks.ts on purpose: they
// run or rewrite a command, so they accept only the heads written out there, never a flag-skipping reading.

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=\S*$/u;
const DURATION = /^\d+(?:\.\d+)?[smhd]?$/u;
const WINDOWS_SUFFIX = /\.(?:cmd|bat|exe)$/u;

/** Runners that are a test run by themselves, whatever follows. */
const RUNNERS: ReadonlySet<string> = new Set(["pytest", "py.test", "jest", "vitest", "mocha", "tox", "nox", "rspec", "phpunit", "ctest"]);
/** `python -m <module>` that runs tests. */
const PYTHON_MODULES: ReadonlySet<string> = new Set(["pytest", "unittest", "py.test"]);
/** Package managers whose `test` script (or `run test`) is the test run. */
const PACKAGE_MANAGERS: ReadonlySet<string> = new Set(["npm", "pnpm", "yarn", "bun", "composer"]);

/** With `testScripts`: a script or make target named for the tests, as the guard's old reading took it (`test:unit`, `test-unit`, `test.ci`, `TEST`; never `tests` or `test_x`, never `build:test`). */
const TEST_SCRIPT = /^test(?![A-Za-z0-9_])/iu;
const TEST_TARGET = /^(?:test|check)(?![A-Za-z0-9_])/iu;

/** Flags that take their value as the next word, so that value is never taken for a subcommand. */
const PACKAGE_MANAGER_VALUE_FLAGS: ReadonlySet<string> = new Set(["--prefix", "-C", "--filter", "-F", "--workspace", "-w", "--cwd", "--dir", "--cache"]);
const GRADLE_VALUE_FLAGS: ReadonlySet<string> = new Set(["-p", "--project-dir", "-c", "--settings-file", "-b", "--build-file", "-g", "--gradle-user-home", "-I", "--init-script", "--console", "--warning-mode", "-x", "--exclude-task", "--tests", "--include-build", "--project-cache-dir"]);
const MAVEN_VALUE_FLAGS: ReadonlySet<string> = new Set(["-pl", "-f", "-P", "-T", "-s", "-rf", "-t", "-l", "-gs", "-b"]);
const MAKE_VALUE_FLAGS: ReadonlySet<string> = new Set(["-C", "-f", "-j", "-I", "-o", "-W", "-l"]);
const CARGO_VALUE_FLAGS: ReadonlySet<string> = new Set(["-Z", "--config", "--manifest-path", "-C"]);
const UV_VALUE_FLAGS: ReadonlySet<string> = new Set(["--python", "-p", "--with", "--with-requirements", "--extra", "--group", "--project", "--directory", "--env-file", "--package"]);
const NPX_VALUE_FLAGS: ReadonlySet<string> = new Set(["-p", "--package"]);
const GO_VALUE_FLAGS: ReadonlySet<string> = new Set(["-C"]);
const NONE: ReadonlySet<string> = new Set();
const ENV_VALUE_FLAGS: ReadonlySet<string> = new Set(["-u", "-C", "--unset", "--chdir"]);
const TIMEOUT_VALUE_FLAGS: ReadonlySet<string> = new Set(["-s", "-k", "--signal", "--kill-after"]);

/** The index of the first word at or after `from` that is not a flag or a flag's value; stops at `--`. */
function afterFlags(words: readonly string[], from: number, valueFlags: ReadonlySet<string>): number {
  let index = from;
  while (index < words.length) {
    const word = words[index]!;
    if (word === "--") return index + 1;
    if (!word.startsWith("-") || word === "-") return index;
    index += valueFlags.has(word) ? 2 : 1;
  }
  return index;
}

/** The words after `from` that are neither flags nor flags' values (`--` ends the flags: what follows is positional too). */
function positionals(words: readonly string[], from: number, valueFlags: ReadonlySet<string>): string[] {
  const found: string[] = [];
  let index = from;
  while (index < words.length) {
    const word = words[index]!;
    if (word === "--") { found.push(...words.slice(index + 1)); break; }
    if (word.startsWith("-") && word !== "-") index += valueFlags.has(word) ? 2 : 1;
    else { found.push(word); index += 1; }
  }
  return found;
}

/** `python [flags] -m pytest|unittest` (the interpreter's own flags come first; a script name ends the search). */
function pythonRunsTests(args: readonly string[]): boolean {
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index]!;
    if (word === "-m") return PYTHON_MODULES.has(args[index + 1] ?? "");
    if (word.startsWith("-m") && !word.startsWith("--")) return PYTHON_MODULES.has(word.slice(2));
    if (word === "-X" || word === "-W") index += 1;
    else if (!word.startsWith("-") || word === "-c") return false;
  }
  return false;
}

/** A package manager's `test` script: `npm test`, `npm run test`, `pnpm -r test`, `pnpm --filter app test`, `yarn workspace app test`, `bun test`; `yarn jest` and `pnpm vitest` run the runner itself. */
function packageManagerRunsTests(words: readonly string[], from: number, options: TestCommandOptions): boolean {
  const rest = positionals(words, from, PACKAGE_MANAGER_VALUE_FLAGS);
  const first = rest[0];
  const script = first === "run" || first === "run-script" ? rest[1] : first === "workspace" ? rest[2] : first;
  return script === "test" || (options.testScripts === true && script !== undefined && TEST_SCRIPT.test(script)) || (script !== undefined && script === first && RUNNERS.has(script));
}

/** A build tool's test task: cargo, make, Maven, Gradle (`gradle9` too, a versioned launcher a toolchain image installs), rake; undefined for any other program. */
function buildToolRunsTests(name: string, args: readonly string[], options: TestCommandOptions): boolean | undefined {
  if (name === "cargo") {
    const [subcommand, next] = positionals(args, 0, CARGO_VALUE_FLAGS).filter((word) => !word.startsWith("+"));
    return subcommand === "test" || (subcommand === "nextest" && next === "run");
  }
  if (name === "make" || name === "gmake") return positionals(args, 0, MAKE_VALUE_FLAGS).some((word) => word === "test" || word === "check" || (options.testScripts === true && TEST_TARGET.test(word)));
  if (name === "mvn" || name === "mvnw" || name === "mvnd") return !args.some((word) => /^-D(?:skipTests|maven\.test\.skip)(?:=true)?$/u.test(word)) && positionals(args, 0, MAVEN_VALUE_FLAGS).includes("test");
  // `gradle build -x test` leaves the tests out: `-x` takes the task as its value, so that `test` is never read as a task.
  if (/^gradle\d*$/u.test(name) || name === "gradlew") return positionals(args, 0, GRADLE_VALUE_FLAGS).some((word) => /^(?:[\w.-]*:)*test$/u.test(word));
  if (name === "rake") return positionals(args, 0, NONE).some((word) => word === "test" || word === "spec");
  return undefined;
}

/** The words that follow the program as the program's arguments are read, per program. */
function programRunsTests(name: string, words: readonly string[], from: number, options: TestCommandOptions): boolean {
  const args = words.slice(from);
  if (RUNNERS.has(name)) return true;
  if (/^python[\d.]*$/u.test(name)) return pythonRunsTests(args);
  if (name === "node") return args.slice(0, afterFlags(args, 0, NONE)).includes("--test");
  if (PACKAGE_MANAGERS.has(name)) return packageManagerRunsTests(words, from, options);
  if (name === "go") return positionals(args, 0, GO_VALUE_FLAGS)[0] === "test";
  if (name === "dotnet") return positionals(args, 0, NONE)[0] === "test";
  if (name === "php") { const [script, next] = positionals(args, 0, NONE); return script !== undefined && (script.slice(script.lastIndexOf("/") + 1) === "phpunit" || (script === "artisan" && next === "test")); }
  return buildToolRunsTests(name, args, options) ?? false;
}

export interface TestCommandOptions {
  /** Also read a package manager's `test:unit`, `test-e2e` scripts (and make's `test-unit`, `check-all` targets) as test runs, in any letter case. Off by default: a check the plan wrote to prove NEW behaviour (`npm run test:badge`) is not "the project's test suite". On for a guard that must not miss a removed test step. */
  testScripts?: boolean;
}

/** The file name of a program (`./gradlew` -> `gradlew`, `/usr/bin/python3.11` -> `python3.11`), lower case, without a Windows suffix. */
function programName(program: string): string {
  return program.slice(program.lastIndexOf("/") + 1).toLowerCase().replace(WINDOWS_SUFFIX, "");
}

/**
 * Whether `words` (an executable and its arguments) run a project's tests: a package manager's test script, a test runner by name, a build tool's test task. Leading `env`, `NAME=value`, `timeout <n>` and a runner wrapper
 * (`uv run`, `poetry run`, `pipenv run`, `npx`, `bunx`, `uvx`, `pnpm exec`, `bundle exec`) are read past, so is any flag before the subcommand; the program is matched by its file name.
 * `python -m unittest` counts. A build (`gradle build`, `mvn package`, `cargo build`, `npm run build`) or a script that only happens to run beside them does not.
 */
export function isTestRunnerCommand(words: readonly string[], options: TestCommandOptions = {}): boolean {
  let index = 0;
  // Each pass removes one wrapper or prefix; the bound only guards against a pathological line.
  for (let pass = 0; pass < 12 && index < words.length; pass += 1) {
    const next = afterPrefix(words, index);
    if (next === STOP) return false;
    if (next === undefined) return programRunsTests(programName(words[index]!), words, index + 1, options);
    index = next;
  }
  return false;
}

const STOP = -1;
/** Where the command goes on after the prefix or wrapper at `index` (`env`, `NAME=value`, `timeout N`, `corepack`, `npx`, `uv run`, `bundle exec`, `pnpm exec`), undefined when `index` is the program itself, STOP for a line that cannot run. */
function afterPrefix(words: readonly string[], index: number): number | undefined {
  const word = words[index]!;
  const name = programName(word);
  if (ASSIGNMENT.test(word)) return index + 1;
  if (name === "env") return afterFlags(words, index + 1, ENV_VALUE_FLAGS);
  if (name === "timeout") {
    const duration = afterFlags(words, index + 1, TIMEOUT_VALUE_FLAGS);
    return DURATION.test(words[duration] ?? "") ? duration + 1 : STOP;
  }
  // `corepack pnpm test`, `corepack yarn test`: corepack only picks the package manager's pinned version, then runs it.
  if (name === "corepack") return afterFlags(words, index + 1, NONE);
  if (name === "npx" || name === "bunx" || name === "pnpx" || name === "uvx") return afterFlags(words, index + 1, NPX_VALUE_FLAGS);
  return afterRunSubcommand(words, index, name);
}

/** Past a tool's run-a-program subcommand (`uv run`, `poetry run`, `pipenv run`, `bundle exec`, `pnpm exec`, `yarn dlx`), or undefined when there is none. */
function afterRunSubcommand(words: readonly string[], index: number, name: string): number | undefined {
  if ((name === "uv" || name === "poetry" || name === "pipenv") && words[index + 1] === "run") return afterFlags(words, index + 2, UV_VALUE_FLAGS);
  if (name === "bundle" && words[index + 1] === "exec") return afterFlags(words, index + 2, NONE);
  if (name !== "npm" && name !== "pnpm" && name !== "yarn") return undefined;
  const subcommand = afterFlags(words, index + 1, PACKAGE_MANAGER_VALUE_FLAGS);
  return words[subcommand] === "exec" || words[subcommand] === "dlx" ? afterFlags(words, subcommand + 1, NPX_VALUE_FLAGS) : undefined;
}

/** The longest run of words read from one starting point of a line of text. */
const TEXT_WORDS_MAX = 24;
const TEXT_COMMAND_BREAKS = /[;&|()`\n]+/u;
const TEXT_WORD_EDGES = /^["'$]+|["';}]+$/gu;

/**
 * Whether a line of shell or workflow text (a `run:` line of a CI file, a shell wrapper's script, a command line as one string) runs the tests: it is split at `;`, `&&`, `|` and the like, and
 * `isTestRunnerCommand` reads from every word of each part (so a runner named anywhere in the text counts, `pip install pytest` too, as the regexes this replaces did), so `run: npm test`, `sh -c "uv run pytest"` and `- run: ./gradlew --console=plain test` all count.
 */
export function textRunsTests(text: string, options: TestCommandOptions = {}): boolean {
  return text.split(TEXT_COMMAND_BREAKS).some((part) => {
    const words = part.split(/\s+/u).map((word) => word.replace(TEXT_WORD_EDGES, "")).filter((word) => word.length > 0);
    return words.some((_, start) => isTestRunnerCommand(words.slice(start, start + TEXT_WORDS_MAX), options));
  });
}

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
const RUNNERS: ReadonlySet<string> = new Set(["pytest", "py.test", "jest", "vitest", "mocha", "tox", "nox", "rspec", "phpunit", "pest", "ctest"]);
/** A Ruby file that is a test by its name (`test/lru_cache_test.rb`, `test/test_cache.rb`): what `ruby -Ilib -Itest <file>` runs as Minitest. */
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
const UV_VALUE_FLAGS: ReadonlySet<string> = new Set(["--python", "-p", "--with", "--with-editable", "--with-requirements", "--extra", "--group", "--project", "--directory", "--env-file", "--package"]);
const NPX_VALUE_FLAGS: ReadonlySet<string> = new Set(["-p", "--package"]);
/** `uvx` (an alias of `uv tool run`): the tool's source and extras are options with a value (`uvx --with-editable . pytest`, `uvx --from pytest --with requests pytest`), so that value is never taken for the program. */
const UVX_VALUE_FLAGS: ReadonlySet<string> = new Set(["--from", "--with", "--with-editable", "--with-requirements", "-p", "--python", "--index", "--default-index", "--index-url", "-i", "--extra-index-url", "--find-links", "-f", "--constraints", "-c", "--overrides", "--env-file", "--directory", "--project", "--config-file", "--cache-dir", "--package"]);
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

/**
 * Build-tool tasks and goals that are not a run of anything a plan could call a test, even when the plan links them (proven-rate fix N3b): a build, a package, a clean, a compile, a lint or style check, a report, a setup task.
 * Any other Gradle task or Maven goal the plan links to a requirement is read as that requirement's check (`gradle check-names --offline` runs `NamesTest.main` in a project with no JUnit).
 * Review 1214: a task that compiles the tests without running them (`mvn test-compile`, `gradle testClasses`, `integrationTestClasses`) is a build step too: on the original code it fails with the new test's missing name, which
 * would read as "fails without the change" for a test that never ran.
 */
const NON_TEST_BUILD_TASK = /^(?:build|assemble|clean|classes|\w*testclasses|test-?compile|initialize|jar|war|ear|package|install|deploy|validate|site|dependencies|dependencyinsight|tasks|help|javadoc|properties|projects|wrapper|init|run|bootrun|bootjar|shadowjar|installdist|distzip|disttar|detekt|ktlint\w*|spotless\w*|checkstyle\w*|spotbugs\w*|pmd\w*|(?:compile|process|generate|resolve|publish|kapt|bundle|dokka|jacocoTestReport|lint|format|fmt)[\w:.-]*|(?:checkstyle|spotbugs|pmd|spotless|jacoco|javadoc|dependency|versions|enforcer|release|help|clean|compiler|resources|jar|war|source|site|install|deploy)(?::[\w.-]+)?)$/iu;
/** The task or goal a word names, without the project path before it (`:app:check-names` is `check-names`). */
const taskNameOf = (word: string): string => word.replace(/^(?::?[\w.-]+:)+(?=[\w.-]+$)/u, "");
/** Whether any task or goal among the words is one a plan can link as a check (`planLinked`): not a build, a clean, a compile or a lint. A Maven goal keeps its plugin prefix (`checkstyle:check` is a lint, `exec:java` is not); a Gradle task loses its project path. */
const linkedTaskAmong = (words: readonly string[], gradle: boolean): boolean => words.length > 0 && words.some((word) => !NON_TEST_BUILD_TASK.test(gradle ? taskNameOf(word) : word));

/** A build tool's test task: cargo, make, Maven, Gradle (`gradle9` too, a versioned launcher a toolchain image installs), rake; undefined for any other program. With `planLinked`, a Gradle task or Maven goal that is not a build step counts too. */
function buildToolRunsTests(name: string, args: readonly string[], options: TestCommandOptions): boolean | undefined {
  if (name === "cargo") {
    const [subcommand, next] = positionals(args, 0, CARGO_VALUE_FLAGS).filter((word) => !word.startsWith("+"));
    return subcommand === "test" || (subcommand === "nextest" && next === "run");
  }
  if (name === "make" || name === "gmake") return positionals(args, 0, MAKE_VALUE_FLAGS).some((word) => word === "test" || word === "check" || (options.testScripts === true && TEST_TARGET.test(word)));
  if (name === "mvn" || name === "mvnw" || name === "mvnd") {
    const skipped = args.some((word) => /^-D(?:skipTests|maven\.test\.skip)(?:=true)?$/u.test(word));
    const goals = positionals(args, 0, MAVEN_VALUE_FLAGS);
    return !skipped && (goals.includes("test") || (options.planLinked === true && linkedTaskAmong(goals, false)));
  }
  // `gradle build -x test` leaves the tests out: `-x` takes the task as its value, so that `test` is never read as a task.
  if (/^gradle\d*$/u.test(name) || name === "gradlew") {
    const tasks = positionals(args, 0, GRADLE_VALUE_FLAGS);
    // Review 1214: `-x test` leaves the tests out of a linked task too (`gradle check -x test` still compiles them, so the new test's missing name would fail it on the original code).
    const testsExcluded = args.some((word, index) => ((word === "-x" || word === "--exclude-task") && /^(?:[\w.-]*:)*test$/u.test(args[index + 1] ?? "")) || /^--exclude-task=(?:[\w.-]*:)*test$/u.test(word));
    return tasks.some((word) => /^(?:[\w.-]*:)*test$/u.test(word)) || (options.planLinked === true && !testsExcluded && linkedTaskAmong(tasks, true));
  }
  // `rake test`, `rake spec`, and Rails' and RSpec's namespaced tasks (`test:units`, `test:system`, `spec:models`).
  if (name === "rake") return positionals(args, 0, NONE).some((word) => word === "test" || word === "spec" || /^(?:test|spec):[\w:.-]+$/u.test(word));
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
  // Ruby (P4): a test file run by the interpreter, and a Rails app's `rails test` / `bin/rails test`. `rake test` and `bundle exec ...` are read below and by the wrapper rule.
  if (name === "ruby") return rubyRunsTestFile(args);
  if (name === "rails") return positionals(args, 0, NONE)[0] === "test";
  if (name === "php") { const [script, next] = positionals(args, 0, NONE); return script !== undefined && (script.slice(script.lastIndexOf("/") + 1) === "phpunit" || (script === "artisan" && next === "test")); }
  return buildToolRunsTests(name, args, options) ?? false;
}

export interface TestCommandOptions {
  /** Also read a package manager's `test:unit`, `test-e2e` scripts (and make's `test-unit`, `check-all` targets) as test runs, in any letter case. Off by default: a check the plan wrote to prove NEW behaviour (`npm run test:badge`) is not "the project's test suite". On for a guard that must not miss a removed test step. */
  testScripts?: boolean;
  /**
   * The plan links this command to a requirement as its check (proven-rate fix N3b). A Gradle task or Maven goal that is not a build step (`gradle check-names`, `mvn verify`, `mvn exec:java`) is then read as a test run, so it is compared on the
   * unchanged code like any test. Off by default: a build tool task nobody linked is not "the project's tests". A caller that knows the plan's `proves` links sets it for the checks in them.
   */
  planLinked?: boolean;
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
  if (name === "uvx") return afterFlags(words, index + 1, UVX_VALUE_FLAGS);
  if (name === "npx" || name === "bunx" || name === "pnpx") return afterFlags(words, index + 1, NPX_VALUE_FLAGS);
  return afterRunSubcommand(words, index, name);
}

/** Past a tool's run-a-program subcommand (`uv run`, `poetry run`, `pipenv run`, `bundle exec`, `pnpm exec`, `yarn dlx`), or undefined when there is none. */
function afterRunSubcommand(words: readonly string[], index: number, name: string): number | undefined {
  if ((name === "uv" || name === "poetry" || name === "pipenv") && words[index + 1] === "run") return afterFlags(words, index + 2, UV_VALUE_FLAGS);
  if (name === "uv" && words[index + 1] === "tool" && words[index + 2] === "run") return afterFlags(words, index + 3, UVX_VALUE_FLAGS);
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

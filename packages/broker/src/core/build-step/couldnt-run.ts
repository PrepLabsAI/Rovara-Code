// Why a check could not run, in Rovara's own plain words, for the check result and every surface that shows it ("couldn't run: pnpm isn't installed", "couldn't run: needs secret STRIPE_TEST_KEY"). A check the environment could
// not run is not a failure of Rovara's work (owner, 2026-12-06), so it does not stop the task; the words say what was missing. Pure. Only a program name or a variable name read from the check's output is copied, each
// through a closed pattern (no spaces, bounded length) and never a line of output.
import { redactText, showsTestsRan } from "@agentx/contracts";
import { missingSecretsIn } from "../task-view/blocked-why.js";

const PROGRAM = /^[A-Za-z0-9_.@+-][A-Za-z0-9_.@+/-]{0,59}$/u;
// dash's `sh: 1: X: not found` (`/bin/sh: 1: ...`): the bare line number is read only after a shell's name, so `AssertionError: 404: user: not found` never names a program.
const NOT_FOUND = /(?:^|\n)(?:[^\n:]{0,40}sh: \d+: |(?:[^\n:]{0,40}: )?(?:line \d+: )?)([A-Za-z0-9_.@+/-]{1,60}): (?:command )?not found\b/u;
const SPAWN_MISSING = /^spawn (\S{1,60}) ENOENT$/u;
// A bash or sh line naming a runner that lives in the project's own environment folder and is not there (`bash: line 1: ./.venv/bin/pytest: No such file or directory`, exit 127): the folder is untracked setup output, so the change cannot have removed it.
// Only an environment folder counts (a virtualenv's `bin`, `node_modules/.bin`): any other path may be a tracked script the change deleted. Bounded, linear in a line.
const ENV_RUNNER_MISSING = /(?:^|\n)[^\n]{0,200}?(?<![A-Za-z0-9_.-])((?:\.?venv|virtualenv|env)\/bin\/[A-Za-z0-9_.+-]{1,40}|node_modules\/\.bin\/[A-Za-z0-9_.@+-]{1,40}): No such file or directory\b/u;
// uv: "error: Failed to spawn: `pytest`" then "Caused by: No such file or directory (os error 2)": the tool is not installed in the project's environment.
const UV_SPAWN_MISSING = /Failed to spawn: `([A-Za-z0-9_.@+-]{1,40})`\s*\n\s*Caused by: No such file or directory/u;
/** A secret named in output counts only when it reads as an environment variable (capitals with an underscore): a bare uppercase word, or a token that is a value, never does. */
const ENV_NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/u;
const SECRET_NAME = "([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)";
/** The longest secret name a check result records (its schema's limit): a longer one is not a name Rovara can offer to add, so it is left out, never cut and never an error. */
export const SECRET_NAME_MAX = 64;
const ENV_MISSING = [
  new RegExp(`\\b(?:environment variable|env var|secret)\\s+\`?${SECRET_NAME}\`?\\s+(?:is\\s+|are\\s+)?(?:missing|not set|not defined|required|undefined)`, "u"),
  new RegExp(`\\b${SECRET_NAME}\\s+(?:is|are)\\s+(?:not set|not defined|missing)\\b`, "u"),
] as const;

/** The secret names an output says are missing, most trusted words first (a "project secret" sentence, then an environment variable named as missing). At most four. */
export function missingSecretNamesIn(output: string): string[] {
  const names = new Set(missingSecretsIn(output).filter((name) => ENV_NAME.test(name)));
  for (const pattern of ENV_MISSING) {
    const found = pattern.exec(output)?.[1];
    if (found !== undefined) names.add(found);
  }
  return [...names].filter((name) => name.length <= SECRET_NAME_MAX).slice(0, 4);
}

/** The program a shell or the worker could not find, or undefined. */
export function missingProgramIn(output: string): string | undefined {
  const spawned = SPAWN_MISSING.exec(output.trim())?.[1];
  const found = spawned ?? NOT_FOUND.exec(output)?.[1] ?? ENV_RUNNER_MISSING.exec(output)?.[1] ?? UV_SPAWN_MISSING.exec(output)?.[1];
  return found !== undefined && PROGRAM.test(found) ? found : undefined;
}

/** The names a project's own database or cache is reached by. Missing, they mean the check needs a test service (a database), not a secret a person holds. */
const SERVICE_CONNECTION_NAME = /^(?:DATABASE_URL|(?:POSTGRES(?:QL)?|MYSQL|MARIADB|MONGO(?:DB)?|REDIS)_(?:URL|URI)|DB_(?:URL|HOST)|PG(?:HOST|DATABASE)|REDIS_HOST)$/u;
/** The words for a check that needs the project's database and was given none (no test service was started for it). */
export const NEEDS_DATABASE_WORDS = "needs a test database, and none was started for this project";

/**
 * Output that says a program could not reach a database, a cache or an AWS endpoint, or has no AWS credentials to send to one: a refused or unresolvable connection to a service address, a driver's own words for it, the AWS SDKs'
 * "no endpoint reachable" and "no credentials" errors. Closed patterns, linear in a line, none matching a test's own assertion text. Used ONLY beside the worker's own statement that it could not start the project's services
 * (`servicesNotStarted`): by itself such a line could be anything the code printed, and it excuses nothing.
 */
const SERVICE_UNREACHABLE = new RegExp([
  String.raw`\bECONNREFUSED\b`, String.raw`\bConnection refused\b`, String.raw`\bconnection refused\b`, String.raw`\bcould not connect to server\b`, String.raw`\bCan't connect to (?:local )?MySQL server\b`,
  String.raw`\bConnection to [\w.:-]{1,80} refused\b`, String.raw`\bMongoServerSelectionError\b`, String.raw`\bServerSelectionTimeoutError\b`, String.raw`\bRedis(?:Connection|Client)?Error\b[^\n]{0,80}\b(?:ECONNREFUSED|Connection)\b`, String.raw`\bredis\.exceptions\.ConnectionError\b`,
  String.raw`\bEndpointConnectionError\b`, String.raw`\bCould not connect to the endpoint URL\b`, String.raw`\bNoCredentialsError\b`, String.raw`\bUnable to locate credentials\b`, String.raw`\bCredentialsProviderError\b`, String.raw`\bCould not load credentials\b`,
  String.raw`\bUnrecognizedClientException\b`, String.raw`\bInvalidAccessKeyId\b`, String.raw`\bgetaddrinfo (?:ENOTFOUND|EAI_AGAIN)\b`, String.raw`\bName or service not known\b`, String.raw`\bTemporary failure in name resolution\b`,
  String.raw`\bdial tcp [\w.:\[\]-]{1,80}: connect: connection refused\b`, String.raw`\bNpgsql\.NpgsqlException\b[^\n]{0,80}\bfailed\b`, String.raw`\bPSQLException: Connection\b`, String.raw`\bCommunicationsException\b`,
].join("|"), "u");

/** Whether a failed check's output shows it could not reach a service (see `SERVICE_UNREACHABLE`: only meaningful beside `servicesNotStarted`). */
export const showsServiceUnreachable = (output: string): boolean => SERVICE_UNREACHABLE.test(output) || missingSecretNamesIn(output).some((name) => SERVICE_CONNECTION_NAME.test(name));

/** The plain reason for a check that failed for want of a service Rovara could not start: the services (catalog words), and the fixed reason the start gave. Bounded; never a line of the check's own output. */
export function servicesNotStartedReason(skipped: { names: readonly string[]; reason: string }): string {
  const names = [...new Set(skipped.names)].slice(0, 6).join(", ");
  return redactText(`needs ${names}, which Rovara couldn't start: ${skipped.reason.replace(/\s+/gu, " ").trim().replace(/\.$/u, "")}`).slice(0, 160);
}

/**
 * The plain reason a check could not run, or undefined when the check ran and failed (it is then a failure to look at). `couldNotRun`: the command was found broken (exit 126 or 127, a program that would not start).
 * A missing secret counts even when the check exited 1: the check needs something Rovara was not given, so its result says nothing about the change.
 */
export function couldNotRunReason(input: { exitCode: number | null | undefined; output: string; couldNotRun: boolean }): string | undefined {
  const secrets = missingSecretNamesIn(input.output);
  // Only database or cache connection names are missing: the check needs the project's database. It says so (and the secret names are still offered, so a person may point it at their own).
  if (secrets.length > 0 && secrets.every((name) => SERVICE_CONNECTION_NAME.test(name))) return `${NEEDS_DATABASE_WORDS} (${secrets.join(", ")})`.slice(0, 160);
  if (secrets.length > 0) return redactText(`needs secret${secrets.length === 1 ? "" : "s"} ${secrets.join(", ")}`).slice(0, 160);
  if (!input.couldNotRun) return undefined;
  const program = missingProgramIn(input.output);
  if (program !== undefined) return redactText(`${program} isn't installed`).slice(0, 160);
  return input.exitCode === 126 ? "its command isn't allowed to run" : "its command couldn't run";
}

/**
 * A tool that stopped while it was still reading ITS OWN configuration, before it looked at the project: npm's `Exit prior to config file resolving` (with `double-loading config "<file>" as "global", previously loaded as "user"`
 * when two of its config names point at one file). No test, script or package.json was read, so nothing the change did can be the cause: the check could not run, whatever the unchanged code did.
 * The output is the project's to print (a test can print these words), so the reading is closed: the check's own program is npm or npx by plain name (never a path), and the WHOLE output is npm's startup error, first line first, every line one of npm's
 * own lines of that error (`npm error ` prefix or none). Output with anything else in it (a test runner's line, npm's `> pkg@1.0.0 test` header of a script that started) is not this. Linear in a line.
 */
const NPM_PROGRAMS = new Set(["npm", "npx"]);
const NPM_LINE_PREFIX = /^npm (?:error|ERR!) ?/u;
const NPM_STARTUP_FIRST = "Exit prior to config file resolving";
const NPM_STARTUP_LINES: readonly RegExp[] = [
  /^Exit prior to config file resolving$/u,
  /^cause$/u,
  /^double-loading config "[^"\n]{1,200}" as "(?:user|global|project|builtin)", previously loaded as "(?:user|global|project|builtin)"$/u,
  /^A complete log of this run can be found in: \S{1,300}$/u,
];
export const TOOL_STARTUP_BROKEN_REASON = "npm couldn't start (its own configuration stopped it before it read the project)";

/**
 * Gradle's daemon that never got to run the build (beta trial 4: a check printed only "Starting a Gradle Daemon, 1 incompatible and 2 stopped Daemons could not be reused, use --status for details" and the step stopped): the whole output is
 * Gradle's own daemon lines and no test ran, so the build was never read and the change cannot be the cause. The program is Gradle by name: the image's `gradle` always; the repository's own wrapper script (`./gradlew`, `gradlew`) only when
 * the unchanged code was measured failing too (the worker's own before), because the wrapper is a file of the repository that the change may have edited to print what it likes.
 */
const GRADLE_PROGRAMS = new Set(["gradle", "gradle9"]);
const GRADLE_WRAPPERS = new Set(["./gradlew", "gradlew"]);
/** Whether a check's program is Gradle by name (the image's program, or the repository's wrapper script). */
export const isGradleProgram = (executable: string): boolean => GRADLE_PROGRAMS.has(executable) || GRADLE_WRAPPERS.has(executable);
const GRADLE_DAEMON_START = /^Starting a Gradle Daemon(?:, \d{1,3} [a-z]{1,12}(?: and \d{1,3} [a-z]{1,12})? Daemons? could not be reused, use --status for details| \(subsequent builds will be faster\))?$/u;
const GRADLE_DAEMON_LINES: readonly RegExp[] = [
  GRADLE_DAEMON_START,
  /^Daemon will be stopped at the end of the build(?: after running out of JVM memory| stopping after processing)?$/u,
  /^Gradle build daemon disappeared unexpectedly \(it may have been killed or may have crashed\)$/u,
  /^To honou?r the JVM settings for this build a single-use Daemon process will be forked\.(?: See https:\/\/docs\.gradle\.org\/[\w./#-]{1,100})?$/u,
  /^Daemon will be stopped at the end of the build$/u,
  /^Download https:\/\/services\.gradle\.org\/distributions\/gradle-[\w.-]{1,40}\.zip$/u,
];
/**
 * A command the proof's own tool choice did not start (`needs Go 1.27.5; Rovara offers Go 1.26.12`: the worker prints exactly `couldn't run: <sentence>` and exits 1, devcontainer.ts `refusedWords`). Decided by the WORKER's own fact, never by
 * the output alone (a project's test can print the same line and exit 1): the entry carries the worker's typed `toolchainRefused` sentence, and the whole output must be exactly that refusal, with no test run. Then nothing of the project was
 * read: the check could not run, with the worker's words as the reason. A tool that passed there before (class `regression`) is never this: it is the change's.
 */
const PROOF_REFUSAL = /^couldn't run: (needs [^;\n]{1,60}; [^\n]{1,140})$/u;
export function proofRefusalReason(entry: { output: string; toolchainRefused?: string | undefined }): string | undefined {
  const marked = entry.toolchainRefused?.trim();
  if (marked === undefined || marked === "") return undefined;
  const lines = entry.output.replace(/\r\n?/gu, "\n").split("\n").map((line) => line.trim()).filter((line) => line !== "");
  if (lines.length !== 1 || showsTestsRan(entry.output)) return undefined;
  const found = PROOF_REFUSAL.exec(lines[0]!)?.[1];
  return found === undefined || found !== marked ? undefined : redactText(found).slice(0, 160);
}
export const GRADLE_DAEMON_BROKEN_REASON = "Gradle couldn't start its build daemon here (no test ran)";

/**
 * The reason a check's output says its tool (npm, Gradle's daemon) stopped before it started on the project, or undefined. `failedBefore`: the worker measured the unchanged code failing this check too (needed for the repository's Gradle wrapper,
 * which is the repository's own file).
 */
export function toolStartupBrokenReason(executable: string, output: string, failedBefore = false): string | undefined {
  if (GRADLE_PROGRAMS.has(executable) || (failedBefore && GRADLE_WRAPPERS.has(executable))) return gradleDaemonBrokenReason(output);
  if (GRADLE_WRAPPERS.has(executable)) return undefined;
  // A plain program name only: `./bin/npm` or any other path may be a file of the repository that prints what it likes.
  if (!NPM_PROGRAMS.has(executable)) return undefined;
  const lines = output.replace(/\r\n?/gu, "\n").split("\n").map((line) => line.trim().replace(NPM_LINE_PREFIX, "")).filter((line) => line !== "");
  if (lines[0] !== NPM_STARTUP_FIRST || showsTestsRan(output)) return undefined;
  return lines.every((line) => NPM_STARTUP_LINES.some((pattern) => pattern.test(line))) ? TOOL_STARTUP_BROKEN_REASON : undefined;
}

/** The reason a check's output is only Gradle's daemon failing to start (by the output alone: the program is not named), or undefined. */
export function gradleDaemonBrokenReason(output: string): string | undefined {
  const lines = output.replace(/\r\n?/gu, "\n").split("\n").map((line) => line.trim()).filter((line) => line !== "");
  if (lines.length === 0 || lines.length > 12 || showsTestsRan(output)) return undefined;
  // The daemon must be what is named (a start that went nowhere, or one that vanished), and every line one of its own.
  const named = lines.some((line) => GRADLE_DAEMON_START.test(line) || GRADLE_DAEMON_LINES[2]!.test(line));
  return named && lines.every((line) => GRADLE_DAEMON_LINES.some((pattern) => pattern.test(line))) ? GRADLE_DAEMON_BROKEN_REASON : undefined;
}

/**
 * Output of a test runner or build that never got to run a test. The interpreter cannot start the RUNNER (`python3: No module named pytest`, only in the launcher's own unquoted form and only for a runner's module: a quoted
 * `ModuleNotFoundError` is code the check imports, and `python3 -m tests.test_new` naming a test module the change was meant to write is the change's own failure), or the project's build file cannot be read (Gradle's evaluation
 * failures, a missing npm script). Closed patterns, linear in the text. BUILD_FILE_BROKEN and TOOLCHAIN_MISMATCH also hold a toolchain that does not fit the project (an unsupported JDK for Gradle or Maven, a Rust toolchain that is not installed or lacks a
 * feature, no Python interpreter for uv): the entry carries no output of the run on the unchanged code, so "failed before" never shows it failed THIS way there, and the change itself may be what asks for the newer toolchain (it
 * raised `maven.compiler.release`, the Cargo edition, `rust-toolchain.toml`, `requires-python`). So, like a broken build file, it never excuses a check meant to prove the change.
 */
const RUNNER_MISSING = /(?:^|\n)\S{0,80}python[\d.]{0,5}: No module named (?:pytest|nose2?|coverage|tox|nox)(?:\n|$)/u;
const TOOLCHAIN_MISMATCH = /Could not determine java version from '[^'\n]{1,40}'|Unsupported class file major version \d{1,3}\b|\brelease version \d{1,3} not supported\b|\berror: (?:the )?toolchain '[^'\n]{1,100}' is not installed|\bfeature `edition\d{4}` is required\b|\bNo interpreter found for Python\b/u;
const BUILD_FILE_BROKEN = /A problem occurred (?:evaluating|configuring) (?:root |settings |script )?(?:project|settings|script)\b|Could not set unknown property '[^'\n]{1,60}'|Plugin \[id: '[^'\n]{1,80}'[^\]\n]{0,120}\] was not found/u;
/** A script the project does not have: for a check meant to prove the change, the change's to add, so even a plan's dry run that could not run it on the unchanged code does not excuse it. */
const MISSING_SCRIPT = /Missing script: "?[\w:.-]{1,40}"?/u;
/**
 * A runner's summary of a run in which tests ran and some failed (`showsTestsRan` reads only passing runs): pytest `2 failed in 0.1s`, jest and vitest `Tests: 1 failed`, mocha `1 failing`, node:test `# fail 1`, go `--- FAIL:`,
 * unittest `FAILED (failures=1)`, cargo `test result: FAILED.`, Gradle `5 tests completed, 1 failed`, Maven `Tests run: 3, Failures: 1`, rspec `3 examples, 1 failure`, bun `1 fail`, dotnet `Failed!  - Failed: 1, Passed: 2`, phpunit `Tests: 3, Assertions: 4, Failures: 1.`. Such a failure is the code's, whatever else the output
 * prints (a test's own captured output may well say "Missing script" or "No module named").
 */
const TESTS_FAILED = /^\s*(?:=+ )?[1-9]\d* (?:failed|errors?)\b.*\bin [\d.]+s\b|^\s*Tests:?\s+[^\n]*?\b[1-9]\d* failed\b|^\s*[1-9]\d* failing\b|^\s*(?:# |ℹ )fail [1-9]|^\s*--- FAIL: |^FAILED \((?:failures|errors)=[1-9]|^test result: FAILED\.|\b\d+ tests? completed, [1-9]\d* failed\b|\bTests run: [1-9]\d*, Failures: \d+|^[1-9]\d* examples?, [1-9]\d* failures?\b|^\s*[1-9]\d* fail\b|^\s*Failed!\s+-\s+Failed:\s+[1-9]\d*\b|^\s*Tests: \d+, Assertions: \d+,[^\n]*\b(?:Failures|Errors): [1-9]/mu;
export const RUNNER_BROKEN_REASON = "its test runner or build fails on the unchanged code too";

/**
 * Why a check that failed the same way before and after the change did not really run, or undefined when it did: its output shows no test ran (no passing or failing summary) and says the runner itself could not start
 * (RUNNER_MISSING), a program is not installed (`missingProgramIn`), or, unless `environmentOnly`, the project's build itself could not start (BUILD_FILE_BROKEN) or its toolchain does not fit (TOOLCHAIN_MISMATCH). `environmentOnly` is for a check the plan proposed to prove the new
 * behaviour: a missing npm script or a broken build file there is the change's to fix, so it stays the change's failure, unless `brokenOnBase` (the plan's dry run could not run it on the unchanged code either): a build the project cannot evaluate, or a toolchain
 * that does not fit, is then the same on both sides and the environment's. An assertion failure, or any output that shows a test ran, never counts: that failure is the code's.
 */
export function runnerBrokenReason(output: string, environmentOnly = false, brokenOnBase = false): string | undefined {
  if (showsTestsRan(output) || TESTS_FAILED.test(output)) return undefined;
  const program = missingProgramIn(output);
  if (program !== undefined) return redactText(`${program} isn't installed`).slice(0, 160);
  // `brokenOnBase`: the plan's own dry run could not run this proposed check on the unchanged code either, so a build the project cannot evaluate (or a toolchain that does not fit) is the same on both sides and no test ran: the environment's, not the change's.
  // A missing script stays the change's to add.
  const build = BUILD_FILE_BROKEN.test(output) || TOOLCHAIN_MISMATCH.test(output) || MISSING_SCRIPT.test(output);
  const buildExcuses = !environmentOnly ? build : brokenOnBase && (BUILD_FILE_BROKEN.test(output) || TOOLCHAIN_MISMATCH.test(output));
  return RUNNER_MISSING.test(output) || buildExcuses ? RUNNER_BROKEN_REASON : undefined;
}

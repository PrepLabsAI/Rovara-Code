// A MISSING TEST RUNNER IS ITS OWN CLASS (deep check 1227, group F2). A check whose test runner is not installed in the round (`No module named pytest`, `error: Failed to spawn: `pytest``, `Command not found: pytest`, a Node
// runner under `node_modules` that is not there, PHPUnit's `Could not open input file`, a cargo subcommand that is not installed) ran NO test. It is never a test failure (the change's tests did not fail), never a pass, and never proof on
// either side: a missing runner on the original code does not show a test failing there, and on the new code it does not show the change broken.
//
// NEVER A REAL FAILURE: the reading is CLOSED. The WHOLE output must be the runner's own start-up error: every line (blank lines aside) is one of the patterns below, at least one names the runner, and when the command is known the named
// runner is one of the command's own words. An output with a test's summary, an assertion, a traceback, a project's own `ModuleNotFoundError` (a quoted module is code the check imports, never the launcher's own words) or any other line is NOT
// a missing runner: it stays what it was (a failure to read). So a real failure of the new code cannot be turned into "could not check": a test that ran prints more than one of these lines. Exit 126 and 127 (the shell could not find or
// run the command) are the callers' own, older reading and are not read here. Every pattern is linear in a line (the longest line read is cut first).
import { redactText, type CheckEntry, type ProjectCommand } from "@agentx/contracts";

/** The runner a start-up error names and the line that says so (redacted, cut). */
export interface MissingRunner { runner: string; line: string }

/** The most a note holds: the proof's clean re-run note takes at most 600 characters (`TEST_PROOF_CLEAN_NOTE_MAX`). */
const NOTE_MAX = 600;
const LINE_MAX = 400;
const LINES_MAX = 16;
// eslint-disable-next-line no-control-regex -- ANSI colour codes are stripped before lines are compared.
const ANSI = new RegExp("\\u001b\\[[0-9;?]*[ -/]*[@-~]", "gu");

/** The Python test runners a start-up error may name (`coverage` runs a runner under it). A project's own console script (`uv run mytool`) is not a test runner and is never read here. */
const PY_RUNNERS = "pytest|py\\.test|nose2?|tox|nox|behave|green|coverage";

/** A naming line: the runner, and which form it is (the form decides which filler lines belong to it). */
const NAMING: ReadonlyArray<{ form: "python" | "uv" | "poetry" | "node" | "php" | "cargo"; pattern: RegExp }> = [
  // The interpreter cannot start the runner as a module: only the launcher's own unquoted form (`/x/.venv/bin/python: No module named pytest`).
  { form: "python", pattern: new RegExp(`^(?:\\S{1,200}[/\\\\])?python[\\d.]{0,5}(?:\\.exe)?: No module named (${PY_RUNNERS})$`, "u") },
  { form: "uv", pattern: new RegExp(`^error: Failed to spawn: \`(${PY_RUNNERS})\`$`, "u") },
  { form: "poetry", pattern: new RegExp(`^Command not found: (${PY_RUNNERS})$`, "u") },
  { form: "node", pattern: /^Error: Cannot find module '[^'\n]{0,300}?node_modules\/(?:\.bin\/)?(mocha|jest|vitest|ava|jasmine|karma|nyc|c8|playwright)(?:\/[^'\n]{0,200})?'$/u },
  { form: "php", pattern: /^Could not open input file: (?:\S{1,200}\/)?(phpunit|pest|paratest)$/u },
  { form: "cargo", pattern: /^error: no such command: `(nextest|tarpaulin|llvm-cov)`$/u },
];

/** Lines that belong to a form's start-up error and say nothing else; allowed only beside that form's naming line. */
const FILLER: Readonly<Record<string, readonly RegExp[]>> = {
  uv: [/^Caused by: No such file or directory \(os error 2\)$/u],
  node: [
    /^node:internal\/\S{1,200}$/u, /^internal\/\S{1,200}$/u, /^throw err;$/u, /^\^$/u, /^Require stack:$/u, /^- \S{1,300}$/u, /^at \S.{0,300}$/u, /^code: 'MODULE_NOT_FOUND',?$/u,
    /^requireStack: \[.{0,300}$/u, /^'[^'\n]{0,300}',?$/u, /^\],?$/u, /^[{}]$/u, /^Node\.js v\d+(?:\.\d+){0,2}$/u,
  ],
  cargo: [/^Did you mean `[^`\n]{1,60}`\?$/u, /^View all installed commands with `cargo --list`$/u, /^Find a package to install `[^`\n]{1,60}` with `cargo search cargo-[a-z0-9-]{1,40}`$/u],
};

/** The words of a command, as program names: `.venv/bin/pytest` is `pytest`, `py.test` is `pytest`. */
function wordsOf(command: ProjectCommand): Set<string> {
  const words = new Set<string>();
  for (const word of [command.executable, ...command.args]) {
    const name = (word.split(/[/\\]/u).at(-1) ?? word).replace(/\.(?:exe|cmd|bat|py|js|php)$/u, "");
    words.add(name === "py.test" ? "pytest" : name);
  }
  return words;
}

const namesOf = (command: ProjectCommand | undefined, runner: string): boolean => command === undefined || wordsOf(command).has(runner === "py.test" ? "pytest" : runner);

/**
 * Whether a run's WHOLE output is the start-up error of a test runner that is not installed. `command` (the check's own command), when given, must name that runner. Only a run that ended non-zero is read (a run that exited 0 ran something).
 * Never throws.
 */
export function missingRunnerOf(entry: Pick<CheckEntry, "exitCode" | "output">, command?: ProjectCommand): MissingRunner | undefined {
  if (typeof entry.exitCode !== "number" || entry.exitCode === 0 || entry.exitCode === 126 || entry.exitCode === 127) return undefined;
  const lines = entry.output.replace(ANSI, "").split(/\r?\n/u).map((line) => line.trim().slice(0, LINE_MAX)).filter((line) => line !== "");
  if (lines.length === 0 || lines.length > LINES_MAX) return undefined;
  const names: string[] = [];
  let first: string | undefined;
  const forms = new Set<string>();
  const unmatched: string[] = [];
  for (const line of lines) {
    const hit = NAMING.map((candidate) => ({ candidate, match: candidate.pattern.exec(line) })).find((entry) => entry.match !== null);
    if (hit?.match == null) { unmatched.push(line); continue; }
    forms.add(hit.candidate.form);
    names.push(hit.match[1]!);
    first ??= line;
  }
  if (first === undefined) return undefined;
  // Every runner a line names must be one of the check's own words (the check is the one that was meant to start it).
  if (!names.every((name) => namesOf(command, name))) return undefined;
  // Every other line must be filler of a form that is named in this output.
  const allowed = [...forms].flatMap((form) => FILLER[form] ?? []);
  if (!unmatched.every((line) => allowed.some((pattern) => pattern.test(line)))) return undefined;
  const runner = names[0]!;
  return { runner: runner === "py.test" ? "pytest" : runner, line: redactText(first).slice(0, 200) };
}

/** The folder of the round's checkout in an interpreter's or a module's path (everything before `/.venv/`, `/node_modules/` or `/vendor/`): never shown, it is a scratch folder of the worker. */
const WORKSPACE_PREFIX = /(^|[\s'"(=])\/[^\s'"():]*?(?=\/(?:\.venv|node_modules|vendor)\/)/gu;

/** The end of an output as one redacted line: the workspace folder is named `<workspace>`, and it is redacted before it is cut, so a cut never leaves half a secret. */
export const tailOf = (output: string, max: number): string => redactText(output.replace(ANSI, "").replace(WORKSPACE_PREFIX, "$1<workspace>")).replace(/\s+/gu, " ").trim().slice(-max);

/** The sentence a clean copy's missing runner gets (kept in the proof's clean re-run note and on the timeline): what happened, what Rovara does and does not install, and the end of what the run printed. */
export function missingRunnerNote(input: { label: string; runner: string; output: string; installNote?: string | undefined }): string {
  const label = redactText(input.label).replace(/\s+/gu, " ").trim().slice(0, 60);
  const said = [
    `The check "${label}" ran no test on the clean copy: its test runner ${input.runner} is not installed there, so the new tests were not compared with the original code.`,
    "Rovara installs only the test tools a project declares (tox.ini, a test extra or group, a test requirements file) and never guesses one.",
    ...(input.installNote === undefined ? [] : [input.installNote.slice(0, 150)]),
    `It printed: "${tailOf(input.output, 80)}"`,
  ];
  return said.join(" ").slice(0, NOTE_MAX);
}

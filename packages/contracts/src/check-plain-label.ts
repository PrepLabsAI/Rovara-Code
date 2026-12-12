// A check's name in plain words, for the check Rovara itself wrote the command of. The worker names each check it runs by its command; a person reading the Checks panel or the Proof table should read what the check
// does, never the `sh -c` script that does it. Any other command keeps the program and its arguments as its name (it is the person's own, and the command is the plainest words there are). Generic: nothing here names a
// project, a language or a program beyond `git`.
import { WORKFLOW_BUILTIN_CHECK_VERBS, builtinFileCheckForDisplayOf } from "./workflow-check-input.js";

/** The longest text of a file check that its plain name quotes; longer text is cut and ends in "…". */
export const PLAIN_CHECK_LABEL_TEXT_MAX = 60;
/** The name of the one git check that compares with the task's base commit and excludes the planned files. */
export const PLAIN_CHECK_LABEL_ONLY_PLANNED = "Only the planned files changed";
/** The name of a git check that lists the files changed since the base commit. */
export const PLAIN_CHECK_LABEL_CHANGED_FILES = "The files changed since the task started";

// Control characters and whitespace become one space; invisible format characters (a bidirectional override, a zero-width joiner) are dropped, so they neither hide text nor split a word.
const oneLine = (text: string): string => text.replace(/\p{Cf}/gu, "").replace(/[\p{Cc}\s]+/gu, " ").trim();
const cut = (text: string, max: number): string => {
  const points = Array.from(text);
  return points.length <= max ? text : `${points.slice(0, max - 1).join("").trimEnd()}…`;
};

/** The quoted text of a plain name: one line, double quotes shown as single, cut at `PLAIN_CHECK_LABEL_TEXT_MAX`. */
const quotedText = (text: string): string => cut(oneLine(text).replaceAll('"', "'"), PLAIN_CHECK_LABEL_TEXT_MAX);

/**
 * The plain name of a check's command: `README.md contains "the text"` or `README.md does not contain "the text"` for a built-in file check (the text cut at `PLAIN_CHECK_LABEL_TEXT_MAX`, one line, double quotes shown as single),
 * `README.md ends with the line "the line"` for the awk last-line check the planner writes, `README.md has the line "the line"` or `README.md contains "the text"` for a fixed-string `grep` of one file, and a sentence for a
 * `git diff` against the task's base commit. Undefined for any other command.
 */
export function plainCheckLabel(command: { executable: string; args: readonly string[] }): string | undefined {
  const builtin = builtinFileCheckForDisplayOf(command);
  if (builtin !== undefined) return `${cut(oneLine(builtin.path), 80)} ${WORKFLOW_BUILTIN_CHECK_VERBS[builtin.kind]} "${quotedText(builtin.text)}"`;
  return awkLastLineLabel(command.executable, command.args) ?? grepFixedLabel(command.executable, command.args) ?? gitBaseDiffLabel(command.executable, command.args);
}

/** A grep option group made only of `q` (quiet), `x` (whole line) and `F` (fixed string): the only options whose meaning the label can say exactly. */
const GREP_FLAGS = /^-[qxF]+$/u;
/**
 * `README.md has the line "# title"` for `grep -qxF <text> <file>` and `README.md contains "text"` for `grep -qF <text> <file>`: a fixed string (`-F`, so no pattern) looked for in exactly one file, `--` allowed before the
 * text. Any other grep (a pattern, another option, several files, a text that starts with `-` without `--`) keeps its own command as its name (G1204-103).
 */
function grepFixedLabel(executable: string, args: readonly string[]): string | undefined {
  if (executable !== "grep") return undefined;
  const flags: string[] = [];
  let at = 0;
  while (at < args.length && GREP_FLAGS.test(args[at]!)) flags.push(args[at++]!.slice(1));
  if (args[at] === "--") at += 1;
  const rest = args.slice(at);
  const letters = flags.join("");
  if (rest.length !== 2 || !letters.includes("F") || !isPlainText(rest[0]!) || rest[0] === "" || !isAwkFile(rest[1]!) || !isPlainText(rest[1]!)) return undefined;
  // Without `--` a text that starts with a dash would have been read as an option, so it is only named when it does not.
  if (rest[0]!.startsWith("-") && !args.includes("--")) return undefined;
  return `${cut(rest[1]!, 80)} ${letters.includes("x") ? "has the line" : "contains"} "${quotedText(rest[0]!)}"`;
}

/** The awk program the planner is told to write to compare a file's last line with a text: the text has no quote and no backslash, so it reaches awk exactly as it reads here. */
const AWK_LAST_LINE = /^END\{exit \$0=="([^"\\]*)"\?0:1\}$/u;
/** An awk argument that is a variable assignment (`x=1`) or an option is not a file name. */
const isAwkFile = (arg: string): boolean => arg !== "" && !arg.startsWith("-") && !/^[A-Za-z_][A-Za-z0-9_]*=/u.test(arg);

/** The text reads as it is: one line, no control or invisible character, and no space that is first, last or doubled. */
const isPlainText = (text: string): boolean => oneLine(text) === text;

/** `README.md ends with the line "..."` for exactly `awk 'END{exit $0=="<line>"?0:1}' <file>` (program and one file, nothing else); undefined for any other awk. */
function awkLastLineLabel(executable: string, args: readonly string[]): string | undefined {
  if (executable !== "awk" || args.length !== 2) return undefined;
  const match = AWK_LAST_LINE.exec(args[0]!);
  // Named only when the label can say exactly what the check compares: a line or file name that holds a control, invisible or doubled whitespace character would read differently from what awk gets (a tab as a space, a hidden character as nothing).
  if (match === null || !isAwkFile(args[1]!) || !isPlainText(match[1]!) || !isPlainText(args[1]!)) return undefined;
  return `${cut(args[1]!, 80)} ends with the line "${cut(match[1]!, PLAIN_CHECK_LABEL_TEXT_MAX)}"`;
}

const EXCLUDE_PATHSPEC = /^:(?:\((?:[^)]*,)?exclude(?:,[^)]*)?\)|[!^])./u;
/** Whether an argument is exactly the task's base commit: the variable, or a typed 40-character id. */
const isBaseRevision = (arg: string): boolean => /^(?:\$ROVARA_BASE_SHA|\$\{ROVARA_BASE_SHA\}|[0-9a-fA-F]{40})$/u.test(arg);

/**
 * The sentence for a `git diff` of exactly one of the two forms Rovara asks for, and nothing broader: every other option, revision or path (a different range, a `--diff-filter`, a pathspec that narrows the check to a folder, no
 * excluded file at all) is a different check, so it keeps its own command as its name. `--quiet` with the base commit, `HEAD` and only excluded paths is "only the planned files changed"; `--name-only` with the base commit
 * (and `HEAD`) and no path is the list of changed files.
 */
function gitBaseDiffLabel(executable: string, args: readonly string[]): string | undefined {
  if (executable !== "git" || args[0] !== "diff") return undefined;
  const separator = args.indexOf("--");
  const head = args.slice(1, separator === -1 ? undefined : separator);
  const paths = separator === -1 ? [] : args.slice(separator + 1);
  const options = head.filter((arg) => arg.startsWith("-"));
  const revisions = head.filter((arg) => !arg.startsWith("-"));
  const baseOnly = revisions.length >= 1 && revisions.length <= 2 && isBaseRevision(revisions[0]!) && (revisions[1] === undefined || revisions[1] === "HEAD");
  if (!baseOnly || options.length !== 1) return undefined;
  if (options[0] === "--quiet") {
    const others = paths.filter((path) => path !== ".");
    return others.length > 0 && others.every((path) => EXCLUDE_PATHSPEC.test(path)) ? PLAIN_CHECK_LABEL_ONLY_PLANNED : undefined;
  }
  return options[0] === "--name-only" && paths.every((path) => path === ".") ? PLAIN_CHECK_LABEL_CHANGED_FILES : undefined;
}

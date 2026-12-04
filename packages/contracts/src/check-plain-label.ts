// A check's name in plain words, for the check Rovara itself wrote the command of. The worker names each check it runs by its command; a person reading the Checks panel or the Proof table should read what the check
// does, never the `sh -c` script that does it. Any other command keeps the program and its arguments as its name (it is the person's own, and the command is the plainest words there are). Generic: nothing here names a
// project, a language or a program beyond `git`.
import { checkUsesBaseSha, hasShaLiteral } from "./check-base-sha.js";
import { builtinFileCheckOf } from "./workflow-check-input.js";

/** The longest text of a file check that its plain name quotes; longer text is cut and ends in "…". */
export const PLAIN_CHECK_LABEL_TEXT_MAX = 60;
/** The name of the one git check that compares with the task's base commit and excludes the planned files. */
export const PLAIN_CHECK_LABEL_ONLY_PLANNED = "Only the planned files changed";
/** The name of a git check that lists the files changed since the base commit. */
export const PLAIN_CHECK_LABEL_CHANGED_FILES = "The files changed since the task started";

const oneLine = (text: string): string => text.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
const cut = (text: string, max: number): string => {
  const points = Array.from(text);
  return points.length <= max ? text : `${points.slice(0, max - 1).join("").trimEnd()}…`;
};

/**
 * The plain name of a check's command: `README.md contains "the text"` or `README.md does not contain "the text"` for a built-in file check (the text cut at `PLAIN_CHECK_LABEL_TEXT_MAX`, one line, double quotes shown as single),
 * and a sentence for a `git diff` against the task's base commit. Undefined for any other command.
 */
export function plainCheckLabel(command: { executable: string; args: readonly string[] }): string | undefined {
  const builtin = builtinFileCheckOf(command);
  if (builtin !== undefined) {
    const text = cut(oneLine(builtin.text).replaceAll('"', "'"), PLAIN_CHECK_LABEL_TEXT_MAX);
    return `${cut(oneLine(builtin.path), 80)} ${builtin.kind === "file-contains" ? "contains" : "does not contain"} "${text}"`;
  }
  const { executable, args } = command;
  if (executable === "git" && args[0] === "diff" && args.some((arg) => checkUsesBaseSha([arg]) || hasShaLiteral(arg))) {
    if (args.includes("--quiet")) return PLAIN_CHECK_LABEL_ONLY_PLANNED;
    if (args.includes("--name-only")) return PLAIN_CHECK_LABEL_CHANGED_FILES;
  }
  return undefined;
}

// Reading the commands a document's patch adds (fenced shell commands), and a project command as text. No imports from the rest of the proof code, so the changed-files reader can use it.
import { isInstructionPath } from "../decisions/sensitive-list.js";

/** The most characters of one documented command that is kept. */
const COMMAND_CHARS_MAX = 200;
/** A document the commands are read from (an agent instruction file is not one: it keeps its own handling). */
const DOCUMENT_NAME = /\.(?:md|mdx|markdown|rst|txt|adoc)$/iu;
const FENCE = /^\s*(`{3,}|~{3,})\s*([\w+.-]*)/u;
/** Fence languages that hold shell commands; an untagged fence counts only for lines that start with a prompt (`$ `). */
const SHELL_LANGUAGES: ReadonlySet<string> = new Set(["sh", "bash", "shell", "zsh", "console", "shell-session", "shellsession"]);

/** The collapsed form two spellings of one command are compared in. */
export const squash = (text: string): string => text.trim().replace(/\s+/gu, " ");

/**
 * The commands a document's patch ADDS inside fenced shell blocks, one per line (`$ ` and `> ` prompts dropped; blank lines, comments and a line continued with a backslash skipped). The fence state is read through the hunk's
 * context lines, so a block opened above the hunk is not seen (such a line is left out: unknown is not listed). Cut to `COMMAND_CHARS_MAX`; at most 40 per file.
 */
export function documentedCommandsOfPatch(patch: string): string[] {
  const found: string[] = [];
  let fence: Fence | undefined;
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) { fence = undefined; continue; }
    const shown = shownLineOf(line);
    if (shown === undefined) continue;
    const open = FENCE.exec(shown.text);
    if (open !== null) { fence = nextFence(fence, open); continue; }
    if (!shown.added || fence === undefined) continue;
    const command = commandOfLine(shown.text, fence);
    if (command !== undefined && found.length < 40) found.push(keptCommand(command));
  }
  return found;
}

type Fence = { marker: string; shell: boolean };

/** A command as kept: one cut to the limit gets a mark no recorded command has, so the cut text can never equal a project command that is its prefix. */
const keptCommand = (command: string): string => (command.length > COMMAND_CHARS_MAX ? `${command.slice(0, COMMAND_CHARS_MAX - 1)}…` : command);

/** A line of the head the patch shows (an added or a context line), or undefined for a removed line, a file header or a marker. */
function shownLineOf(line: string): { text: string; added: boolean } | undefined {
  if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ") || line.startsWith("\\")) return undefined;
  const kind = line[0];
  return kind === "+" || kind === " " ? { text: line.slice(1), added: kind === "+" } : undefined;
}

/** The fence state after a fence marker line: it opens a block (shell when its language is one), or closes the open block with the same marker and no language. */
function nextFence(fence: Fence | undefined, open: RegExpExecArray): Fence | undefined {
  if (fence === undefined) return { marker: open[1]![0]!, shell: open[2] === "" ? false : SHELL_LANGUAGES.has(open[2]!.toLowerCase()) };
  return open[1]![0] === fence.marker && open[2] === "" ? undefined : fence;
}

/** The command an added line inside a fence holds (`$ `/`> ` prompts dropped), or undefined for a blank line, a comment, a continued line, or an unprompted line in a fence that is not a shell's. */
function commandOfLine(text: string, fence: Fence): string | undefined {
  const prompted = /^\s*[$>]\s+(\S.*)$/u.exec(text);
  const command = prompted !== null ? prompted[1]! : fence.shell ? text.trim() : "";
  return command === "" || command.startsWith("#") || command.endsWith("\\") ? undefined : command;
}

/** Whether a path is a document the commands are read from. */
export const isCommandDocument = (path: string): boolean => DOCUMENT_NAME.test(path) && !isInstructionPath(path);

/** A project command as one line of text: the program and its arguments, or the script of `sh -c "<script>"`. */
export function commandText(command: { executable: string; args: readonly string[] }): string {
  const shell = ["sh", "bash", "zsh"].includes(command.executable) && command.args[0] === "-c" && command.args.length === 2;
  return squash(shell ? command.args[1]! : [command.executable, ...command.args].join(" "));
}


import type { PlanQualityLint } from "@agentx/contracts";

/**
 * `script-escaped-quote`. A check's arguments reach the program exactly as the plan's JSON decodes them, with no shell. A planner that escapes its JSON twice stores a backslash before each
 * quote of an inline script, and awk, python and node stop with a syntax error on a backslash outside a string, so a correct change fails the check round (CHECK-QUOTING-1202).
 * Only the program text of an awk, python or node check is read: a file name, an option value or a grep pattern may hold a backslash and a quote on purpose.
 */

export type Language = "awk" | "python" | "node";
export interface ScriptCommand { executable: string; args: readonly string[] }

const AWKS = new Set(["awk", "gawk", "mawk"]);
const PYTHONS = /^python(?:3(?:\.\d+)?)?$/u;
const NODES = new Set(["node", "nodejs"]);
export const DELIMITERS: Record<Language, string> = { awk: '"', python: "\"'", node: "\"'`" };
/** The characters after which a `/` starts a regular expression in awk and in node (anywhere else it divides). */
export const BEFORE_REGEX: Record<Language, string> = { awk: "~(,!&|{};\n", python: "", node: "(,=:[!&|?{};+-*%<>~^\n" };

/**
 * The character to remember after reading `char` (a significant character) when `previous` came before it. In node `++` and `--` end an operand (`i++ / 2` divides), so after the second
 * character of either the `/` that follows is a division, not the start of a regular expression; every other character is remembered as it is.
 */
export const rememberedAfter = (previous: string, char: string, language: Language): string => (language === "node" && (char === "+" || char === "-") && previous === char ? ")" : char);

interface Step { hit: boolean; open: string | undefined; index: number }

const commentEnd = (text: string, index: number): number => {
  const end = text.indexOf("\n", index);
  return end < 0 ? text.length : end;
};

/** A `/` outside a string: a node comment (line or block, skipped), the start of a regular expression, or a division. */
function readSlash(text: string, index: number, language: Language, previous: string): Step {
  const next = text[index + 1];
  if (language === "node" && next === "/") return { hit: false, open: undefined, index: commentEnd(text, index) };
  if (language === "node" && next === "*") {
    const end = text.indexOf("*/", index + 2);
    return { hit: false, open: undefined, index: end < 0 ? text.length : end + 1 };
  }
  const regex = (previous === "" || BEFORE_REGEX[language].includes(previous)) && language !== "python";
  return { hit: false, open: regex ? "/" : undefined, index };
}

/** One character read outside any string, regular expression or comment. */
function readOutside(text: string, index: number, language: Language, previous: string): Step {
  const char = text[index]!;
  const next = text[index + 1];
  if (char === "\\" && (next === '"' || next === "'")) return { hit: true, open: undefined, index };
  if (DELIMITERS[language].includes(char)) return { hit: false, open: char, index };
  if (char === "#" && language !== "node") return { hit: false, open: undefined, index: commentEnd(text, index) };
  if (char === "/") return readSlash(text, index, language, previous);
  return { hit: false, open: undefined, index };
}

/** The last character that was neither a blank nor inside a string, with a line break counting as one. */
const lastSignificant = (previous: string, at: string): string => (at === "\n" ? at : at.trim() === "" ? previous : at);

/**
 * Whether script text has a backslash right before a quote OUTSIDE any string literal (and, in awk, any `/regex/` or comment). Inside a string `\"` is a valid escape and inside an awk
 * regular expression it is a quote; outside one it can only be a double escape.
 */
export function hasEscapedQuoteOutsideString(text: string, language: Language): boolean {
  let open: string | undefined;
  let previous = "";
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (open !== undefined) {
      if (char === "\\") index += 1;
      else if (char === open) { open = undefined; previous = char; }
      continue;
    }
    const step = readOutside(text, index, language, previous);
    if (step.hit) return true;
    open = step.open;
    index = step.index;
    if (open === undefined) {
      const read = text[index] ?? "\n";
      // A blank keeps what came before it; only a character just read can end an operand (`++`), so `a + /x/` still starts a regular expression.
      previous = read.trim() === "" ? lastSignificant(previous, read) : rememberedAfter(previous, read, language);
    }
  }
  return false;
}

/** The program text of an awk check: its first operand, unless `-f` names a program file. */
function awkProgramOf(args: readonly string[]): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "-f" || arg === "--file") return undefined;
    if (arg === "-v" || arg === "-F") index += 1;
    else if (!arg.startsWith("-")) return arg;
  }
  return undefined;
}

/** The program text of an awk, python or node check: the one argument the interpreter reads as code (`-c`, `-e`, or awk's program operand), and nothing when the code is in a file. */
export function scriptOf(item: ScriptCommand): { text: string; language: Language } | undefined {
  if (AWKS.has(item.executable)) {
    const text = awkProgramOf(item.args);
    return text === undefined ? undefined : { text, language: "awk" };
  }
  const language: Language | undefined = PYTHONS.test(item.executable) ? "python" : NODES.has(item.executable) ? "node" : undefined;
  if (language === undefined) return undefined;
  const flags = language === "python" ? ["-c"] : ["-e", "-p", "--eval", "--print"];
  const text = item.args[item.args.findIndex((arg) => flags.includes(arg)) + 1];
  return item.args.some((arg) => flags.includes(arg)) && text !== undefined ? { text, language } : undefined;
}

/** `script-escaped-quote` when some command's inline script has a backslash before a quote outside a string. */
export function scriptEscapedQuoteLints(commands: readonly ScriptCommand[]): PlanQualityLint[] {
  const found = commands.some((item) => {
    const script = scriptOf(item);
    return script !== undefined && hasEscapedQuoteOutsideString(script.text, script.language);
  });
  return found ? ["script-escaped-quote"] : [];
}

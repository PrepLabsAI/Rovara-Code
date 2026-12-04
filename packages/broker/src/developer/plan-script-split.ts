import type { PlanQualityLint } from "@agentx/contracts";
import { BEFORE_REGEX, DELIMITERS, rememberedAfter, scriptOf, type Language, type ScriptCommand } from "./plan-script-quotes.js";

/**
 * `script-split-argument`. A check's arguments reach the program exactly as the plan lists them, with no shell, so a whole awk, python or node program is ONE argument. A planner that writes the command as it would
 * type it in a shell (`python3 -c import os; print(1)`, `awk END{exit} README.md`) lists the program as several arguments: the program gets a piece of itself, stops with a syntax error, and a correct change
 * fails the check round. What gives it away is the program argument: it is only a keyword (`import`), or its brackets or quotes do not close.
 */

/** A program that is only the first word of a statement: the rest of the program went into the arguments after it. */
const LONE_KEYWORD: Record<Language, RegExp> = {
  awk: /^(?:BEGIN|END|BEGINFILE|ENDFILE)$/u,
  python: /^(?:import|from|print|exec|with|def|class|for|while|if|try|lambda|assert|raise|open)$/u,
  node: /^(?:const|let|var|require|console\.log|process|function|if|for|while|import)$/u,
};

const PAIRS: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

/** Where the reader is in script text. */
interface Reading {
  readonly stack: string[];
  /** The string or regular expression being read: its closing delimiter (three quotes for a python triple-quoted string). */
  open: string | undefined;
  inClass: boolean;
  previous: string;
  index: number;
}

const lineEnd = (text: string, index: number): number => {
  const end = text.indexOf("\n", index);
  return end < 0 ? text.length : end;
};

/** One character inside a string or a regular expression. */
function readInside(text: string, state: Reading, open: string): void {
  const char = text[state.index]!;
  if (char === "\\") state.index += 1;
  // In a regular expression a `/` inside a character class (`/[/]/`) does not end it.
  else if (open === "/" && char === "[") state.inClass = true;
  else if (open === "/" && char === "]") state.inClass = false;
  else if (text.startsWith(open, state.index) && !(open === "/" && state.inClass)) {
    state.index += open.length - 1;
    state.open = undefined;
    state.inClass = false;
    state.previous = char;
  }
}

/** The delimiter a string starts with at `index`, or undefined: a python triple-quoted string ends only at the same three quotes, so a lone quote inside it (`'''it's'''`) is text. */
function stringStart(text: string, index: number, language: Language): string | undefined {
  const char = text[index]!;
  if (language === "python" && DELIMITERS.python.includes(char) && text.startsWith(char.repeat(3), index)) return char.repeat(3);
  return DELIMITERS[language].includes(char) ? char : undefined;
}

/** A `/` outside a string: the start of a node comment (skipped), the start of a regular expression, or a division (undefined: read it as an ordinary character). */
function slashStart(text: string, state: Reading, language: Language): "comment" | "regex" | undefined {
  if (language === "python") return undefined;
  if (language === "node" && text[state.index + 1] === "/") return "comment";
  return state.previous === "" || BEFORE_REGEX[language].includes(state.previous) ? "regex" : undefined;
}

/** One character outside any string: false when it closes a bracket that is not open. */
function readOutside(text: string, state: Reading, language: Language): boolean {
  const char = text[state.index]!;
  const delimiter = stringStart(text, state.index, language);
  if (delimiter !== undefined) { state.open = delimiter; state.index += delimiter.length - 1; return true; }
  if (char === "#" && language !== "node") { state.index = lineEnd(text, state.index); return true; }
  const slash = char === "/" ? slashStart(text, state, language) : undefined;
  if (slash === "comment") { state.index = lineEnd(text, state.index); return true; }
  if (slash === "regex") { state.open = "/"; return true; }
  if ("([{".includes(char)) state.stack.push(char);
  else if (char in PAIRS && state.stack.pop() !== PAIRS[char]) return false;
  if (char.trim() !== "") state.previous = rememberedAfter(state.previous, char, language);
  return true;
}

/** Whether the brackets of script text close and its strings end, reading strings, comments and (in awk and node) regular expressions as text. */
function closes(text: string, language: Language): boolean {
  const state: Reading = { stack: [], open: undefined, inClass: false, previous: "", index: 0 };
  for (; state.index < text.length; state.index += 1) {
    if (state.open !== undefined) readInside(text, state, state.open);
    else if (!readOutside(text, state, language)) return false;
  }
  return state.open === undefined && state.stack.length === 0;
}

/** `script-split-argument` when some command's inline script is a lone keyword or does not close. */
export function scriptSplitArgumentLints(commands: readonly ScriptCommand[]): PlanQualityLint[] {
  const found = commands.some((item) => {
    const script = scriptOf(item);
    if (script === undefined) return false;
    const text = script.text.trim();
    return text === "" || LONE_KEYWORD[script.language].test(text) || !closes(text, script.language);
  });
  return found ? ["script-split-argument"] : [];
}

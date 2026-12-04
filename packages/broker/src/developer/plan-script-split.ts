import type { PlanQualityLint } from "@agentx/contracts";
import { BEFORE_REGEX, DELIMITERS, scriptOf, type Language, type ScriptCommand } from "./plan-script-quotes.js";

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

/** Whether the brackets of script text close and its strings end, reading strings, comments and (in awk and node) regular expressions as text. */
function closes(text: string, language: Language): boolean {
  const stack: string[] = [];
  let open: string | undefined;
  let inClass = false;
  let previous = "";
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (open !== undefined) {
      if (char === "\\") index += 1;
      // In a regular expression a `/` inside a character class (`/[/]/`) does not end it.
      else if (open === "/" && char === "[") inClass = true;
      else if (open === "/" && char === "]") inClass = false;
      else if (char === open && !(open === "/" && inClass)) { open = undefined; inClass = false; previous = char; }
      continue;
    }
    if (DELIMITERS[language].includes(char)) { open = char; continue; }
    if (char === "#" && language !== "node") { const end = text.indexOf("\n", index); index = end < 0 ? text.length : end; continue; }
    if (char === "/" && language !== "python") {
      if (language === "node" && text[index + 1] === "/") { const end = text.indexOf("\n", index); index = end < 0 ? text.length : end; continue; }
      if (previous === "" || BEFORE_REGEX[language].includes(previous)) { open = "/"; continue; }
    }
    if ("([{".includes(char)) stack.push(char);
    else if (char in PAIRS && stack.pop() !== PAIRS[char]) return false;
    if (char.trim() !== "") previous = char;
  }
  return open === undefined && stack.length === 0;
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

// A plan check point in words a customer reads (G1205-218). The second model that checks a plan often writes about the check's own syntax ("the awk regex has unbalanced backticks", "single quotes around $ROVARA_BASE_SHA stop the
// variable from expanding"). Rovara writes those checks, so the customer has nothing to decide about them: the card says in plain words that a check may not work, and the technical sentence stays behind a Details field.
import { redactText } from "@agentx/contracts";
import { plainLine } from "./text.js";

/** What marks a sentence as about a command's syntax: a program or shell word, a quoting or escaping word, a variable, or a character only a command holds. */
const SYNTAX_WORDS = /\b(?:awk|sed|grep|egrep|regex|regexp|regular expression|backticks?|quot(?:e|es|ed|ing)|escap(?:e|es|ed|ing)|shell|bash|zsh|argv|stdin|stdout|exit codes?|syntax|unbalanced|expansion|pathspec)\b|\$[A-Za-z_{]|[`\\|]{1}|\bROVARA_[A-Z_]+/iu;

/** The name the point gives its check ("Check <label>: ..."), when it has one that is itself plain. */
function checkNameOf(text: string): string | undefined {
  const label = /^Check\s+"?([^:"]{1,80})"?\s*:/u.exec(text)?.[1]?.trim();
  return label === undefined || label === "" || SYNTAX_WORDS.test(label) ? undefined : label;
}

/** The point as the card shows it: its own words when they are plain, else one fixed plain sentence (naming the check when its name is plain) with the original kept as `details`. */
export function plainPointOf(raw: string, max = 300): { text: string; details?: string } {
  const flat = plainLine(redactText(raw), 500);
  if (!SYNTAX_WORDS.test(flat)) return { text: plainLine(flat, max) };
  const name = checkNameOf(flat);
  const text = name === undefined ? "One of Rovara's own checks may not work as written." : `Rovara's check "${name}" may not work as written.`;
  return { text: plainLine(text, max), details: flat };
}

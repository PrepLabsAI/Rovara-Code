// A plan check point in words a customer reads (G1205-218). The second model that checks a plan often writes about the check's own syntax ("the awk regex has unbalanced backticks", "single quotes around $ROVARA_BASE_SHA stop the
// variable from expanding"). Rovara writes those checks, so the customer has nothing to decide about them: the card says in plain words that a check may not work, and the technical sentence stays behind a Details field.
import { redactText } from "@agentx/contracts";
import { plainLine } from "./text.js";

/**
 * What marks a sentence as about a command's syntax: a program or shell word, a quoting or escaping word, a variable. A backtick, a pipe or a backslash ALONE is not syntax (HO-08: a request-coverage point that quotes a file name
 * in backticks, "the request says to add the test to `tests/run.sh`", is a real point the customer can act on, and was hidden behind the fixed sentence).
 */
const SYNTAX_WORDS = /\b(?:awk|sed|grep|egrep|regex|regexp|regular expression|backticks?|quot(?:e|es|ed|ing)|escap(?:e|es|ed|ing)|shell|bash|zsh|argv|stdin|stdout|exit codes?|syntax|unbalanced|expansion|pathspec)\b|\$[A-Za-z_{]|\bROVARA_[A-Z_]+/iu;
/** What only a check Rovara writes holds: one of its own variables (`$ROVARA_BASE_SHA`) or a shell variable. */
const OWN_CHECK_MARK = /\$[A-Za-z_{]|\bROVARA_[A-Z_]+/u;

/** The name the point gives its check ("Check <label>: ..."), when it has one that is itself plain. */
function checkLeadOf(text: string): string | undefined {
  return /^Check\s+"?([^:"]{1,80})"?\s*:/u.exec(text)?.[1]?.trim();
}

/**
 * The point as the card shows it: its own words (redacted, one plain line), unless it is about the syntax of one of Rovara's OWN checks: then one fixed plain sentence (naming the check when its name is plain) with the original kept as
 * `details`. A point is about one of Rovara's checks when the plan check tied it to one (`aboutCheck`: it names a check id), when it leads with "Check <label>:", or when it quotes one of the check's own variables; and it is about that
 * check's syntax when it uses a syntax word. Any other point (a gap in what the request asks, a missing claim) keeps its words, backticks and all.
 */
export function plainPointOf(raw: string, max = 300, options: { aboutCheck?: boolean } = {}): { text: string; details?: string } {
  const flat = plainLine(redactText(raw), 500);
  const lead = checkLeadOf(flat);
  const aboutOwnCheck = options.aboutCheck === true || lead !== undefined || OWN_CHECK_MARK.test(flat);
  if (!aboutOwnCheck || !SYNTAX_WORDS.test(flat)) return { text: plainLine(flat, max) };
  const name = lead === undefined || lead === "" || SYNTAX_WORDS.test(lead) || /[`\\|]/u.test(lead) ? undefined : lead;
  const text = name === undefined ? "One of Rovara's own checks may not work as written." : `Rovara's check "${name}" may not work as written.`;
  return { text: plainLine(text, max), details: flat };
}

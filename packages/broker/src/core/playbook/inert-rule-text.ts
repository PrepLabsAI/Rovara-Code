// "How we work": the rules a maintainer writes for a project reach models, so the server makes them inert wherever they are saved or read. Hidden characters (zero-width,
// bidirectional controls, every other format character, controls except newline and tab, variation selectors) are removed, the text is trimmed, and one text is at most 4,000 characters.
import { PLAYBOOK_RULE_TEXT_MAX } from "@agentx/contracts";

/** The most characters one rule text (project-wide rules, or one stage's instructions) can have. */
export const RULE_TEXT_MAX = PLAYBOOK_RULE_TEXT_MAX;

/**
 * The same classes as the rule-file filter (`packages/worker/src/context-text.ts`): format characters (zero-width, bidi, tags, soft hyphen), the controls that are neither
 * newline nor tab, surrogates, private-use and unassigned code points, every other default-ignorable code point (Hangul fillers, the combining grapheme joiner) and the
 * variation selectors (standard and supplementary).
 */
const HIDDEN = /[\p{Cf}\p{Cc}\p{Co}\p{Cn}\p{Cs}\p{Default_Ignorable_Code_Point}\u{FE00}-\u{FE0F}\u{E0100}-\u{E01EF}]/gu;

/** One rule text, inert: line ends are `\n`, hidden characters are gone, and the ends are trimmed. */
export function inertRuleText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(HIDDEN, (character) => (character === "\n" || character === "\t" ? character : ""))
    .trim();
}

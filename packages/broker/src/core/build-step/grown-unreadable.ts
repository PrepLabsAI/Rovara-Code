// OP 1229: what may be asked again after an answer of the grown tier's code or security review that did not read as `{findings: [{text, mustFix}]}` and shows no must-fix (`tier-review-visible.ts` reads those first: such an answer is a review
// that FOUND something, and is never asked again).
//
// THE GUARD  As for the test reviews (`unreadable-ask.ts`): judged by structure, and what is unclear counts against asking. The answer is asked again only when nothing in what can be seen is a must-fix finding or could be one:
//   - there is no text, or only a part of the format's opening; or
//   - the text is the list (alone, or as `findings`; one fence allowed), EVERY entry in it closes and says `mustFix` false itself, and nothing but closing marks follows the list. It may end after an entry (cut there).
// Words before or after the list, an entry that is cut, has no `mustFix` or is shaped another way, and an entry whose words speak of a must-fix or hide another entry can each carry one: the answer then stops for a person, as it always did.
import { shapeOf, type Misread, type TextShape } from "./unreadable-ask.js";
import type { ReplyFormatWord } from "./tier-review-calls.js";

/** Why an unreadable answer was not asked again, as one fixed word; `none` when it is. `beside_empty_list`: the list was read and is empty, and something else in the reply could be a finding (`grown-empty-list.ts`). */
export type GrownStopWhy = "none" | "shows_must_fix" | "start_not_format" | "entry_unclear" | "text_after_list" | "beside_empty_list";
/** The line kept about an unreadable answer, in the test reviews' own fields (`UnreadableNote`): numbers and fixed words, never the text. Whether the answer was cut is not known here (`parse` says `unexpected_end` or `unterminated_string`). */
export interface GrownUnreadableNote extends TextShape { length: number; misread: Misread; askAgain: number; stopped: number; stopWhy: GrownStopWhy; replyFormat: ReplyFormatWord }

const FORMAT_START = "{\"findings\":[";
const OPENING = /^(?:\{\s*"findings"\s*:\s*)?\[/u;
const FALSE = String.raw`(?:false|"false")`;
/** An entry's two orders: how it opens, and how it ends after its words. The first end found is the entry's: words that hold what `HIDES` names are refused below, so an entry never swallows another. */
const ENTRIES: ReadonlyArray<{ opens: RegExp; ends: RegExp }> = [
  { opens: /^\{\s*"text"\s*:\s*"/u, ends: new RegExp(String.raw`"\s*,\s*"mustFix"\s*:\s*${FALSE}\s*\}`, "u") },
  { opens: new RegExp(String.raw`^\{\s*"mustFix"\s*:\s*${FALSE}\s*,\s*"text"\s*:\s*"`, "u"), ends: /"\s*\}(?=\s*(?:,|\]|$))/u },
];
/**
 * In an entry's words: a must-fix in any spelling, the start of another entry or list, an escape that could spell one, or the end of an object (a string closed before a brace, or a brace before a comma, a bracket or another brace):
 * the entry then ended there without its own `mustFix`, and the one found belongs to a later entry, whatever its keys are called.
 */
const HIDES = /must[\s_-]*(?:be[\s_-]*)?fix|"(?:text|findings)"\s*:|\\u|"\s*\}|\}\s*[,{[\]]/iu;
/**
 * Whether an entry's words could hold the structure of another entry: a quote that is not escaped (the string may have ended there) together with any brace or bracket, wherever it stands (`"the token leaks", {"note": ...` never closes
 * its first object). With no such quote the words are one string, and a brace in them is text.
 */
const maySplit = (words: string): boolean => /[{}[\]]/u.test(words) && words.replace(/\\[\s\S]/gu, "").includes("\"");

/** What follows the entry that opens `text`, or undefined when it is not a whole entry that plainly says it need not be fixed. */
function afterHarmlessEntry(text: string): string | undefined {
  for (const { opens, ends } of ENTRIES) {
    const open = opens.exec(text);
    if (open === null) continue;
    const words = text.slice(open[0].length);
    const end = ends.exec(words);
    const own = words.slice(0, end?.index);
    return end === null || HIDES.test(own) || maySplit(own) ? undefined : words.slice(end.index + end[0].length).trimStart();
  }
  return undefined;
}

/** The entries of a list, from just after its bracket: every one harmless, then the list's end or the text's. */
function listWhy(entries: string): GrownStopWhy {
  let rest = entries.trimStart();
  while (rest !== "" && !rest.startsWith("]")) {
    const after = afterHarmlessEntry(rest);
    if (after === undefined || !/^(?:[,\]]|$)/u.test(after)) return "entry_unclear";
    rest = after.startsWith(",") ? after.slice(1).trimStart() : after;
  }
  return /^[\s\]}]*`{0,3}\s*$/u.test(rest) ? "none" : "text_after_list";
}

/** Whether an unreadable answer that shows no must-fix may be asked again: `none`, or the word that says why not. */
export function grownStopWhyOf(text: string): GrownStopWhy {
  const trimmed = text.trim();
  if ("```json".startsWith(trimmed)) return "none";
  const body = trimmed.replace(/^```(?:json)?[ \t]*\n/u, "").trimStart();
  if (FORMAT_START.startsWith(body.replace(/\s/gu, ""))) return "none";
  const opening = OPENING.exec(body);
  return opening === null ? "start_not_format" : listWhy(body.slice(opening[0].length));
}

/** What kind of misread it was, from the answer read as JSON (`jsonIn`: the text itself when it is none). */
const misreadOf = (value: unknown): Misread => (value === null || typeof value !== "object" ? "not_json" : Array.isArray((value as { findings?: unknown }).findings) ? "entry" : "wrong_shape");

/** The log's note of an unreadable answer. */
export const grownUnreadableNote = (text: string, value: unknown, stopWhy: GrownStopWhy, replyFormat: ReplyFormatWord): GrownUnreadableNote =>
  ({ length: text.length, misread: misreadOf(value), askAgain: stopWhy === "none" ? 1 : 0, stopped: stopWhy === "none" ? 0 : 1, stopWhy, replyFormat, ...shapeOf(text) });

// OP-RULES 1227 (H2, owner A): a review answer that cannot be read is asked ONCE more, unless what can be seen of it already shows a "no" (or leaves a "no" possible). It reuses the one mechanism a cut answer has: the failure `answer_cut`
// kept for the requirement (asked once more, in smaller calls, on the spare calls) and `answer_cut_again` (final: "couldn't check"). So the one extra ask is the same one whatever mix of cut and unreadable answers comes, across retries, sweeps and
// two servers (`test-review-run.ts` `outcomeAfterCut`: a second one of either is final).
//
// THE GUARD  Judged by structure, never by the reviewer's words (`test-review-cut-start.ts`), and "ambiguous is a no": a reply is asked again only when EVERY entry in it would count (the normal reader, run on that entry alone, says it
// would let its row count: `counts`) and nothing else in it can carry a "no": the reply is
//   - not JSON (an answer cut with no flag, an empty one): only as a cut answer is (`cutAskOf`): the start is the format, every complete entry counts, and no "no" shows in the text; or
//   - JSON that is a LIST ON ITS OWN, with nothing written outside it (one fence allowed) and no key written twice: every entry has an id somebody asked, no id twice, and every entry counts. Any other JSON (other keys beside `answers`:
//     `rejected`, `concerns`, `failed` ..., or `{ answers }` alone) is not asked again: a key's name or its words can carry a "no".
// An entry that does not read itself is never asked again (its reason can say "no" in any language): the reply stays final.
import type { ReplyFormatWord } from "./tier-review-calls.js";
import { cutDecisionOf, type CutAsk, type CutWhy } from "./test-review-cut-start.js";

/** What kind of misread it was: the text is not JSON, it is JSON of another shape than `{ answers: [...] }` alone, or it is the format and an entry in it does not read. */
export type Misread = "not_json" | "wrong_shape" | "entry";
/** Why the first stopped requirement was not asked again: a fixed word (`CutWhy` for a reply that is not JSON, or one of the words for JSON that is not a bare list), `none` when nothing was stopped. */
export type StopWhy = CutWhy | "shows_no" | "not_a_bare_list" | "text_outside_list" | "key_twice" | "target_missing" | "none";
/** How the text fails to parse as JSON, as one fixed word chosen from the KIND of the parser's error (its message is never kept: it quotes the text). `text_after_quote`: a word straight after a closed string (a quote inside a string). */
export type ParseClass = "ok" | "starts_with_text" | "bad_control" | "bad_escape" | "unterminated_string" | "unexpected_end" | "trailing_text" | "text_after_quote" | "bad_punctuation" | "unexpected_token";
/** Whether the text holds a fence the reader can use (`json`: the one `jsonIn` reads), another fence (`other`: a different tag, or none closed), or none. */
export type FenceClass = "none" | "json" | "other";
/** The kind of one character, never the character. */
export type CharClass = "open_brace" | "close_brace" | "open_bracket" | "close_bracket" | "quote" | "backtick" | "letter" | "digit" | "space" | "other" | "none";
/** The shape of the text: how it fails to parse, its fence, and the kind of its first and last character (trimmed). Words only. */
export interface TextShape { parse: ParseClass; fence: FenceClass; first: CharClass; last: CharClass }
/** The line kept about an unreadable answer: its length, how it ended and the kind of misread, how many requirements are asked again or stopped, why the first one stopped, and the shape of the text. Never the text, never the parser's message. */
export interface UnreadableNote extends TextShape {
  /** OP 1228: what the call did about its reply format, in one fixed word (`sent`, `plain`, `paused`): set by the review that made the call, absent where `unreadableAskOf` is read alone. */
  replyFormat?: ReplyFormatWord; length: number; stopReason: "complete"; misread: Misread; askAgain: number; stopped: number; stopWhy: StopWhy }
export interface UnreadableTarget { id: string; plannedKind?: string | undefined }

/** A "no", or something that could be one, in text: a `pass` that is not true, a masked member, a null (a line the reviewer did not find), any other false. (`"masked": false` is the normal answer and is taken out first.) */
const SHOWS_NO = /\bfalse\b|\bnull\b|"pass"\s*:\s*(?!true\b)|"masked"\s*:\s*(?!false\b)/iu;
const textShowsNo = (text: string): boolean => SHOWS_NO.test(text.replace(/"masked"\s*:\s*false\b/gu, "\"masked\":0"));
/** The whole text is the JSON, bare or in one fence: nothing at all is written outside it (a sentence before or after it can say a "no" in words). */
const onlyJson = (text: string): boolean => {
  const bare = text.trim().replace(/^```(?:json)?[ \t]*\n([\s\S]*)\n```$/u, "$1");
  try { JSON.parse(bare); return true; } catch { return false; }
};
/** How many keys a text writes: fewer after reading means a key was written twice (the reading keeps one, and a second could have said a "no"). */
const keysIn = (text: string): number => (text.match(/"(?:[^"\\]|\\.)*"\s*:/gu) ?? []).length;

const FENCED = /```(?:json)?\s*\n([\s\S]*?)\n```/u;
const SINGLE_CHARS: Readonly<Record<string, CharClass>> = { "{": "open_brace", "}": "close_brace", "[": "open_bracket", "]": "close_bracket", "\"": "quote", "`": "backtick" };
const CHAR_KINDS: ReadonlyArray<readonly [RegExp, CharClass]> = [[/\p{L}/u, "letter"], [/\p{Nd}/u, "digit"], [/\s/u, "space"]];
const charClassOf = (c: string | undefined): CharClass => c === undefined ? "none" : SINGLE_CHARS[c] ?? CHAR_KINDS.find(([pattern]) => pattern.test(c))?.[1] ?? "other";
/** The kind of a parse error by the start of its message (the message is read here and never returned): the first of these that matches. */
const ERROR_KINDS: ReadonlyArray<readonly [RegExp, ParseClass]> = [
  [/^Bad control character/u, "bad_control"], [/^Bad (?:escaped|Unicode escape)/u, "bad_escape"], [/^Unterminated string/u, "unterminated_string"],
  [/^Unexpected end of JSON/u, "unexpected_end"], [/^Unexpected non-whitespace character after JSON/u, "trailing_text"],
];
/** A parser error that expected a mark (`Expected ...`): `text_after_quote` when a letter or digit follows a closed string straight away (a quote inside a string), else `bad_punctuation`. */
function expectedMarkClass(message: string, candidate: string): ParseClass {
  const at = Number(/at position (\d+)/u.exec(message)?.[1]);
  return Number.isSafeInteger(at) && candidate[at - 1] === "\"" && /[\p{L}\p{Nd}]/u.test(candidate[at] ?? "") ? "text_after_quote" : "bad_punctuation";
}
function parseClassOf(candidate: string): ParseClass {
  try { JSON.parse(candidate); return "ok"; } catch (error) {
    const message = error instanceof Error ? error.message : "";
    return ERROR_KINDS.find(([pattern]) => pattern.test(message))?.[1] ?? (/^Expected/u.test(message) ? expectedMarkClass(message, candidate) : "unexpected_token");
  }
}
/** The shape of an unreadable text (`TextShape`): what `jsonIn` would have read is classed `ok` (the reply was JSON, of another shape), else the fenced block or the whole text is classed by its parse error. */
export function shapeOf(text: string): TextShape {
  const trimmed = text.trim();
  const fenced = FENCED.exec(text)?.[1]?.trim();
  const candidate = fenced !== undefined && fenced !== "" ? fenced : trimmed;
  const parse: ParseClass = [trimmed, fenced].some((each) => each !== undefined && each !== "" && parseClassOf(each) === "ok") ? "ok" : !/^[{[]/u.test(candidate) ? "starts_with_text" : parseClassOf(candidate);
  return { parse, fence: !text.includes("```") ? "none" : fenced === undefined ? "other" : "json", first: charClassOf(trimmed[0]), last: charClassOf(trimmed.at(-1)) };
}

const everyone = (targets: readonly UnreadableTarget[], ask: CutAsk): Record<string, CutAsk> => Object.fromEntries(targets.map((target) => [target.id, ask]));

/** A reply that is not JSON: stopped when anything in the text shows a "no", else as a cut answer is (`cutDecisionOf`). */
function notJsonAsk(text: string, askedIds: readonly string[], targets: readonly UnreadableTarget[], counts: (id: string, entry: unknown) => boolean): { ask: Record<string, CutAsk>; why: StopWhy } {
  if (textShowsNo(text)) return { ask: everyone(targets, "stopped"), why: "shows_no" };
  const decided = cutDecisionOf(text, askedIds, counts);
  return { ask: Object.fromEntries(targets.map((target) => [target.id, decided.ask[target.id] ?? "stopped"])), why: decided.why ?? "none" };
}

/** A bare list: asked again only when every entry has an id somebody asked (none twice), every entry would count and every target has an entry; else the first of these that fails is the reason. */
function listAsk(answers: readonly unknown[], askedIds: readonly string[], targets: readonly UnreadableTarget[], counts: (id: string, entry: unknown) => boolean): { ask: Record<string, CutAsk>; why: StopWhy } {
  const asked = new Set(askedIds);
  const ids = answers.map((entry) => (entry !== null && typeof entry === "object" && !Array.isArray(entry) ? (entry as { id?: unknown }).id : undefined));
  const idBad = answers.some((_entry, index) => typeof ids[index] !== "string" || !asked.has(ids[index])) || new Set(ids).size !== ids.length;
  const notCounting = answers.some((entry, index) => typeof ids[index] === "string" && asked.has(ids[index]) && !counts(ids[index], entry));
  const missing = !targets.every((target) => ids.includes(target.id));
  const why: StopWhy = idBad ? "id_bad" : notCounting ? "entry_not_counting" : missing ? "target_missing" : "none";
  return { ask: everyone(targets, why === "none" ? "ask_again" : "stopped"), why };
}

/** Why JSON is not a bare list on its own (nothing outside it but one fence, no key written twice), or undefined when it is. */
const notBareListWhy = (text: string, value: object): StopWhy | undefined => !Array.isArray(value) ? "not_a_bare_list" : !onlyJson(text) ? "text_outside_list" : keysIn(text) !== keysIn(JSON.stringify(value)) ? "key_twice" : undefined;

/**
 * Per unreadable requirement (`targets`) of a call that asked `askedIds`: whether the unreadable answer may be asked again for it, what kind of misread it was, and the one word that says why a requirement was stopped (`StopWhy`). `value` is the
 * text read as JSON when it is (`jsonIn`: the text itself when it is not). `counts` is the normal reader on one entry alone: whether it would let its row count. The text is never returned.
 */
export function unreadableAskOf(text: string, value: unknown, askedIds: readonly string[], targets: readonly UnreadableTarget[], counts: (id: string, entry: unknown) => boolean): { ask: Record<string, CutAsk>; misread: Misread; why: StopWhy } {
  if (value === null || typeof value !== "object") return { ...notJsonAsk(text, askedIds, targets, counts), misread: "not_json" };
  // Only a BARE LIST (nothing outside it but one fence, no key written twice) is asked again: any key beside `answers` (`rejected`, `concerns`, `failed`, a `not_verified` list ...) can carry a "no" in a name or in words, and a reply
  // that is `{ answers }` alone has an entry that did not read, which can say it in any words.
  const misread: Misread = !Array.isArray(value) && Object.keys(value).length === 1 && "answers" in value ? "entry" : "wrong_shape";
  const notList = notBareListWhy(text, value);
  if (!Array.isArray(value) || notList !== undefined) return { ask: everyone(targets, "stopped"), misread, why: notList ?? "not_a_bare_list" };
  return { ...listAsk(value as unknown[], askedIds, targets, counts), misread };
}

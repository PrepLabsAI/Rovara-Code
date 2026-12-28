// OP-RULES 1227 (H2, owner A): a review answer that cannot be read is asked ONCE more, unless what can be seen of it already shows a "no" (or leaves a "no" possible). It reuses the one mechanism a cut answer has: the failure `answer_cut`
// kept for the requirement (asked once more, in smaller calls, on the spare calls) and `answer_cut_again` (final: "couldn't check"). So the one extra ask is the same one whatever mix of cut and unreadable answers comes, across retries, sweeps and
// two servers (`test-review-run.ts` `outcomeAfterCut`: a second one of either is final).
//
// THE GUARD  Judged by structure, never by the reviewer's words (`test-review-cut-start.ts`), and "ambiguous is a no": a reply is asked again only when EVERY entry in it would count (the normal reader, run on that entry alone, says it
// would let its row count: `counts`) and nothing else in it can carry a "no": the reply is
//   - not JSON (an answer cut with no flag, an empty one): only as a cut answer is (`cutAskOf`): the start is the format, every complete entry counts, and no "no" shows in the text; or
//   - JSON of another shape than `{ answers: [...] }` alone (a list on its own, or other keys beside `answers`): the other keys hold no word, no number, no false and no null (a `summary` or `failed` key can say a "no" in words), no key
//     is written twice, every entry has an id somebody asked, no id twice, and every entry counts.
// An entry that does not read itself is never asked again (its reason can say "no" in any language): the reply stays final.
import { cutAskOf, type CutAsk } from "./test-review-cut-start.js";

/** What kind of misread it was: the text is not JSON, it is JSON of another shape than `{ answers: [...] }` alone, or it is the format and an entry in it does not read. */
export type Misread = "not_json" | "wrong_shape" | "entry";
/** The line kept about an unreadable answer: its length, how it ended and the kind of misread, and how many requirements are asked again or stopped. Never the text. */
export interface UnreadableNote { length: number; stopReason: "complete"; misread: Misread; askAgain: number; stopped: number }
export interface UnreadableTarget { id: string; plannedKind?: string | undefined }

/** A "no", or something that could be one, in text: a `pass` that is not true, a masked member, a null (a line the reviewer did not find), any other false. (`"masked": false` is the normal answer and is taken out first.) */
const SHOWS_NO = /\bfalse\b|\bnull\b|"pass"\s*:\s*(?!true\b)|"masked"\s*:\s*(?!false\b)/iu;
const textShowsNo = (text: string): boolean => SHOWS_NO.test(text.replace(/"masked"\s*:\s*false\b/gu, "\"masked\":0"));
/** How many answers (`pass`, `masked`) and falses a text writes: a key written twice shows once when the text is read as JSON, so a count that is smaller after reading means something was hidden by the reading. */
const marksIn = (text: string): number => (text.match(/"(?:pass|masked)"\s*:|\bfalse\b/giu) ?? []).length;
/** A value that holds no word and no "no": only `true`, and objects and lists of it. A string, a number (0 is a doubt), a null or a false could carry or be one. */
function holdsOnlyYes(value: unknown): boolean {
  if (value === true) return true;
  if (Array.isArray(value)) return value.every(holdsOnlyYes);
  return value !== null && typeof value === "object" && Object.values(value).every(holdsOnlyYes);
}

const everyone = (targets: readonly UnreadableTarget[], ask: CutAsk): Record<string, CutAsk> => Object.fromEntries(targets.map((target) => [target.id, ask]));

/**
 * Per unreadable requirement (`targets`) of a call that asked `askedIds`: whether the unreadable answer may be asked again for it, and what kind of misread it was. `value` is the text read as JSON when it is (`jsonIn`: the text itself when
 * it is not). `counts` is the normal reader on one entry alone: whether it would let its row count. The text is never returned.
 */
export function unreadableAskOf(text: string, value: unknown, askedIds: readonly string[], targets: readonly UnreadableTarget[], counts: (id: string, entry: unknown) => boolean): { ask: Record<string, CutAsk>; misread: Misread } {
  if (value === null || typeof value !== "object") {
    const ask = textShowsNo(text) ? everyone(targets, "stopped") : cutAskOf(text, askedIds, counts);
    return { ask: Object.fromEntries(targets.map((target) => [target.id, ask[target.id] ?? "stopped"])), misread: "not_json" };
  }
  const exact = !Array.isArray(value) && Object.keys(value).length === 1 && "answers" in value;
  const answers = Array.isArray(value) ? value : (value as { answers?: unknown }).answers;
  const extras = Array.isArray(value) ? [] : Object.entries(value).filter(([key]) => key !== "answers").map(([, extra]): unknown => extra);
  const misread: Misread = exact ? "entry" : "wrong_shape";
  if (!Array.isArray(answers) || exact || marksIn(text) !== marksIn(JSON.stringify(value)) || !holdsOnlyYes(extras)) return { ask: everyone(targets, "stopped"), misread };
  const asked = new Set(askedIds);
  const ids = (answers as unknown[]).map((entry) => (entry !== null && typeof entry === "object" && !Array.isArray(entry) ? (entry as { id?: unknown }).id : undefined));
  const everyEntryCounts = (answers as unknown[]).every((entry, index) => typeof ids[index] === "string" && asked.has(ids[index]) && counts(ids[index], entry));
  const noneTwice = new Set(ids).size === ids.length;
  return { ask: everyone(targets, everyEntryCounts && noneTwice && targets.every((target) => ids.includes(target.id)) ? "ask_again" : "stopped"), misread };
}

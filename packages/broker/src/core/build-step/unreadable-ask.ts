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
import { cutAskOf, type CutAsk } from "./test-review-cut-start.js";

/** What kind of misread it was: the text is not JSON, it is JSON of another shape than `{ answers: [...] }` alone, or it is the format and an entry in it does not read. */
export type Misread = "not_json" | "wrong_shape" | "entry";
/** The line kept about an unreadable answer: its length, how it ended and the kind of misread, and how many requirements are asked again or stopped. Never the text. */
export interface UnreadableNote { length: number; stopReason: "complete"; misread: Misread; askAgain: number; stopped: number }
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
  // Only a BARE LIST (nothing outside it but one fence, no key written twice) is asked again: any key beside `answers` (`rejected`, `concerns`, `failed`, a `not_verified` list ...) can carry a "no" in a name or in words, and a reply
  // that is `{ answers }` alone has an entry that did not read, which can say it in any words.
  const exact = !Array.isArray(value) && Object.keys(value).length === 1 && "answers" in value;
  const misread: Misread = exact ? "entry" : "wrong_shape";
  if (!Array.isArray(value) || !onlyJson(text) || keysIn(text) !== keysIn(JSON.stringify(value))) return { ask: everyone(targets, "stopped"), misread };
  const answers = value;
  const asked = new Set(askedIds);
  const ids = (answers as unknown[]).map((entry) => (entry !== null && typeof entry === "object" && !Array.isArray(entry) ? (entry as { id?: unknown }).id : undefined));
  const everyEntryCounts = (answers as unknown[]).every((entry, index) => typeof ids[index] === "string" && asked.has(ids[index]) && counts(ids[index], entry));
  const noneTwice = new Set(ids).size === ids.length;
  return { ask: everyone(targets, everyEntryCounts && noneTwice && targets.every((target) => ids.includes(target.id)) ? "ask_again" : "stopped"), misread };
}

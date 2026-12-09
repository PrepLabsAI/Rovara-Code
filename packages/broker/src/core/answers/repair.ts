// REPAIR-1209: ONE follow-up turn for an answer whose parts the check left with no kept sentence, when the only reasons were rules the model can meet by copying a longer quote or leaving a name out.
// Beta: "which database does it use?" named `data/seller_intel.db`, a name no 20-character quote spelled, so the only sentence for that part was removed and the answer said "could not confirm" although the code said SQLite.
//  - It runs only when EVERY removed sentence failed for `code_name_not_in_quote`, `source_not_found` or a quote under 20 characters (REPAIRABLE_DROPS), and a part has no kept sentence (or, with no parts named, nothing was kept).
//  - The model is told, in Code's fixed words, which rule each removed sentence failed. The removed sentences are shown to the MODEL only (framed as data, its own words); they are never shown to a person.
//  - For a name rule it also lists, under each removed sentence, the code names its quotes do not spell (the model's own words, framed as data), and asks first for a rewrite in plain words without them: a name left out needs no quote (beta 2026-12-09: the first repair came back `unchanged`).
//  - The reply goes through `checkAnswer` again, exactly as the first one did. `citation-check.ts` is untouched: the rule is the same, the model gets one chance to meet it.
//  - It is one more model turn inside the answer's own turn, token, cost and time budget (`hasQuestionRoom`), and it never runs twice.
import { stripHiddenCharacters } from "@agentx/contracts";
import { neutralizeFrameTags } from "../../context-sources/present.js";
import { frameUntrusted } from "./frame.js";
import { coversParts, partsOf, shortLine } from "./parts.js";
import { parseTurn, type FinalAnswer } from "./protocol.js";
import { REPAIRABLE_DROPS, type AnswerCheck, type DropDetail } from "./verify.js";

const RULE_WORDS: Readonly<Record<DropDetail, string>> = Object.freeze({
  code_name_not_in_quote: "a code name in it (a function, file, path or variable) is not spelled exactly in any of its quotes of 20 or more characters",
  quote_too_short: "a quote in it is under 20 characters",
  source_not_found: "a quote in it was not found at the line cited in that file",
  other: "it failed another rule",
});

/** The longest the model's own earlier answer is repeated back to it (characters); a longer one is not repaired. */
const EARLIER_ANSWER_CHARS = 12_000;
/** The longest one removed sentence is shown back to the model (characters). */
const SENTENCE_SHOWN = 200;
/** How many missing names are listed for one removed sentence, and the longest one shown (characters). */
const NAMES_SHOWN = 6;
const NAME_SHOWN = 80;

/**
 * The code names a removed sentence named that none of its quotes spells, as one line of data for the model. They are the model's own words (found by the check's own scan of its sentence); they still go through the same
 * cleaning as any framed text: hidden characters out, frame-like tags defused, one line, bounded, each written as a JSON string so it cannot read as an instruction.
 */
function missingNamesLine(names: readonly string[] | undefined): string {
  const shown = (names ?? []).slice(0, NAMES_SHOWN).map((name) => shortLine(neutralizeFrameTags(stripHiddenCharacters(name).text), NAME_SHOWN)).filter((name) => name !== "");
  return shown.length === 0 ? "" : `\n   names its quotes do not spell: ${shown.map((name) => JSON.stringify(name)).join(", ")}`;
}

/** What the one follow-up says, as an exchange for the transcript, or undefined when no repair applies. */
export function repairRequest(final: FinalAnswer, checked: AnswerCheck): { call: string; result: string } | undefined {
  if (checked.droppedWhy.length === 0 || !checked.droppedWhy.every((why) => REPAIRABLE_DROPS.includes(why))) return undefined;
  const { parts, unanswered } = partsOf(final, checked);
  if (unanswered.length === 0 && !(parts.length === 0 && checked.kept.length === 0)) return undefined;
  const earlier = JSON.stringify(final);
  if (earlier.length > EARLIER_ANSWER_CHARS) return undefined;
  const rules = checked.droppedWhy.map((why, at) => `${String(at + 1)}. ${RULE_WORDS[why]}`).join("\n");
  const removed = frameUntrusted({ from: "your own final answer", item: "removed-sentences", text: checked.droppedSentences.map((sentence, at) => `${String(at + 1)}. ${shortLine(sentence, SENTENCE_SHOWN)}${missingNamesLine(checked.droppedNames[at])}`).join("\n"), maxBytes: 4_000 });
  return {
    // Its quotes were copied from repository files (untrusted): hidden characters go and frame-like tags are defused, as for any framed source, so a quote cannot close or forge a frame.
    call: `(your final answer) ${neutralizeFrameTags(stripHiddenCharacters(earlier).text)}`,
    result: [
      "Code checked your final answer and removed these sentences. They are not shown to anyone. The rule each one failed:",
      rules,
      removed,
      "Every code name in a sentence must appear exactly in a quote of at least 20 characters. Reply ONCE more with your corrected final answer: one JSON object in the same shape, keeping every sentence that stood. For each removed sentence, the most reliable fix is to rewrite it in plain words WITHOUT the names listed under it, keeping the quote that shows the fact (for example, \"The repo uses SQLite\", citing the line that says so): a name you leave out needs no quote. The other fix is to quote a line of 20 or more characters from the code you already read that contains each listed name exactly as written there (capital letters included); a name not spelled in your quote is removed again. Do not look anything up: a lookup is not accepted now. If a part still cannot be confirmed, say so in not_confirmed.",
    ].join("\n\n"),
  };
}

/**
 * Whether the corrected answer is better than the first: it keeps every part the first named and answers every part the first answered (coversParts), and then has fewer parts with no kept sentence, or the same and more
 * sentences kept. A reply that drops a part, answers one part by losing another, or leaves the parts unknown is never better.
 */
export function repairIsBetter(first: { final: FinalAnswer; checked: AnswerCheck }, again: { final: FinalAnswer; checked: AnswerCheck }): boolean {
  const before = partsOf(first.final, first.checked), after = partsOf(again.final, again.checked);
  // The first named no parts (so, to be repaired at all, it kept nothing): any kept sentence is better.
  if (before.parts.length === 0) return again.checked.kept.length > first.checked.kept.length;
  if (!coversParts(before, after)) return false;
  return after.unanswered.length < before.unanswered.length || (after.unanswered.length === before.unanswered.length && again.checked.kept.length > first.checked.kept.length);
}

export type Answered = { final: FinalAnswer; checked: AnswerCheck };
/** How the one repair turn ended: `none` it did not apply, `kept` its reply is the answer, `unchanged` its reply was no better, `unusable` it was no final answer or the turn failed. */
export type RepairEnd = "none" | "kept" | "unchanged" | "unusable";

/**
 * The answer to use after the one repair turn. `canAsk` is the answer's own budget (turns, tokens, cost, time); `ask` runs the turn (counting it) and gives the model's reply; `check` is the same check the first reply went through.
 * A turn that fails, or a reply that is not a final answer, leaves the first answer; a corrected one is used only when it is better. Never throws.
 */
export async function repairedAnswer(input: { first: Answered; canAsk: () => boolean; ask: (exchange: { call: string; result: string }) => Promise<string>; check: (final: FinalAnswer) => Promise<AnswerCheck> }): Promise<{ answered: Answered; repair: RepairEnd }> {
  const { first } = input;
  const request = repairRequest(first.final, first.checked);
  if (request === undefined || !input.canAsk()) return { answered: first, repair: "none" };
  try {
    const again = parseTurn(await input.ask(request));
    if (again.kind !== "final") return { answered: first, repair: "unusable" };
    const second: Answered = { final: again.final, checked: await input.check(again.final) };
    return repairIsBetter(first, second) ? { answered: second, repair: "kept" } : { answered: first, repair: "unchanged" };
  } catch { return { answered: first, repair: "unusable" }; }
}

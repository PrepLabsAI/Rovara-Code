// The parts of a question and what the answer says about each (BETA-ANSWERS-1208, parts). "Which test command does this repo use, and which database does it use?" is two questions. The model names its parts, labels each
// sentence with the part it answers, and says in `not_confirmed` which parts it could not confirm. Code does not trust that to be complete:
//  - a part with no kept sentence is named as not confirmed, with the files that were opened, even when the model said nothing about it or its only sentence was removed by the check;
//  - a not-confirmed line for a part says which files were checked (the model's own words when it named a file, otherwise the files Code saw it open);
//  - "not found" is therefore said per part: one part answered and one not is a partly answer, never "not found" for the whole question.
// A removed sentence is never repeated as a claim for a part it labelled: only the part's name is shown.
import { neutralizeSourceMarkers, plainLine } from "./frame.js";
import { MAX_PARTS, type FinalAnswer } from "./protocol.js";
import type { AnswerCheck } from "./verify.js";

/** The longest a "could not confirm" line is (characters), files included: it names a part and what was checked, so it fits a few lines of a Slack message. */
export const UNCONFIRMED_LINE_CHARS = 150;
export const MAX_UNCONFIRMED_LINES = 3;
/** The room a model's own line gets before the files Code adds, and the room those files get. */
const OWN_LINE_CHARS = 100;
const FILES_CHARS = 28;
/** A line, files included, never runs past the limit above (the answer record's own limit is 200). */
const TOTAL_CHARS = UNCONFIRMED_LINE_CHARS;
const FILES_SHOWN = 3;
const PART_SHOWN = 40;

/** One line cut at a word, never in the middle of one, with an ellipsis when something was left off. */
export function shortLine(text: string, max: number): string {
  const line = plainLine(text, 1_000);
  const points = Array.from(line);
  if (points.length <= max) return line;
  const cut = points.slice(0, max - 1).join("");
  const at = cut.lastIndexOf(" ");
  return `${(at > max / 2 ? cut.slice(0, at) : cut).replace(/[\s,;:.-]+$/u, "")}…`;
}

const keyOf = (name: string): string => name.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
/** Two part names are the same part when one holds the other ("Database" and "database used"). */
const samePart = (a: string, b: string): boolean => a !== "" && b !== "" && (a === b || a.includes(b) || b.includes(a));
const baseName = (path: string): string => path.slice(path.lastIndexOf("/") + 1).toLowerCase();
const FILE_NAME = /\b[\w.-]+\.(?:toml|json|md|ya?ml|py|ts|tsx|js|mjs|cjs|txt|cfg|ini|lock|mk|rs|go|rb|php|xml|gradle|sql|env|sh)\b|\bmakefile\b|\bdockerfile\b/iu;

export interface PartsView {
  /** The part names in the order asked (the model's own list first, then any a sentence named). Empty: the model named none. */
  parts: string[];
  /** The parts with no kept sentence. */
  unanswered: string[];
}

export function partsOf(final: FinalAnswer | undefined, checked: Pick<AnswerCheck, "kept" | "keptParts" | "droppedSentenceParts"> | undefined): PartsView {
  // A kept sentence that names no part cannot be tied to one: which parts are answered is then unknown, so no part is called missing and the answer is read as it was without parts.
  if (checked !== undefined && checked.kept.length > checked.keptParts.length) return { parts: [], unanswered: [] };
  const names: string[] = [];
  const add = (name: string | undefined): void => {
    if (name === undefined || names.length >= MAX_PARTS || names.some((own) => samePart(keyOf(own), keyOf(name)))) return;
    names.push(name);
  };
  for (const name of final?.parts ?? []) add(name);
  for (const name of [...(checked?.keptParts ?? []), ...(checked?.droppedSentenceParts ?? [])]) add(name);
  const answered = (checked?.keptParts ?? []).map(keyOf);
  return { parts: names, unanswered: names.filter((name) => !answered.some((key) => samePart(keyOf(name), key))) };
}

/**
 * REPAIR-1209: whether `after` keeps every part `before` knew of, and answers every part `before` answered (by the same name rule as above). A view whose parts are unknown (a kept sentence named no part) covers only a view
 * with no parts either: a reply cannot make a part disappear, or lose a part it had answered, and still count as better.
 */
export function coversParts(before: PartsView, after: PartsView): boolean {
  if (before.parts.length === 0) return true;
  if (after.parts.length === 0) return false;
  const has = (list: readonly string[], name: string): boolean => list.some((own) => samePart(keyOf(own), keyOf(name)));
  return before.parts.every((name) => has(after.parts, name) && (has(before.unanswered, name) || !has(after.unanswered, name)));
}

/** What a line says was checked: the files the model named, or else the files Code saw it open. */
function withFiles(line: string, opened: readonly string[]): string {
  const base = shortLine(line, OWN_LINE_CHARS);
  if (FILE_NAME.test(base) || opened.some((path) => base.toLowerCase().includes(baseName(path)))) return shortLine(line, UNCONFIRMED_LINE_CHARS);
  const note = filesNote(opened);
  return `${shortLine(line, Math.min(OWN_LINE_CHARS, TOTAL_CHARS - Array.from(note).length))}${note}`;
}

function filesNote(opened: readonly string[]): string {
  const shown = opened.slice(0, FILES_SHOWN).map((path) => shortLine(path, FILES_CHARS)).join(", ");
  return opened.length === 0 ? " (checked the repository overview)" : ` (checked: ${shown}${opened.length > FILES_SHOWN ? ", …" : ""})`;
}

/**
 * What the answer says it could not confirm, as inert short lines. For each part with no kept sentence there is exactly one line that names it: the model's own line for it when it wrote one, or a line Code writes. The model's other
 * lines follow. With no parts known the old rule applies: the model's lines first, then (partly answers only) the words of the sentences the check removed, as something that was NOT confirmed and never as a claim.
 */
export function unconfirmedWords(input: { final: FinalAnswer | undefined; checked: Pick<AnswerCheck, "kept" | "keptParts" | "droppedSentences" | "droppedSentenceParts"> | undefined; outcome: string; opened: readonly string[] }): string[] {
  const { final, checked, outcome, opened } = input;
  const own = (final?.not_confirmed ?? []).map((item) => shortLine(item, UNCONFIRMED_LINE_CHARS)).filter((item) => item !== "");
  const { parts, unanswered } = partsOf(final, checked);
  const removed = (checked?.droppedSentences ?? []).map((sentence, at) => ({ line: shortLine(neutralizeSourceMarkers(sentence), UNCONFIRMED_LINE_CHARS), part: checked?.droppedSentenceParts[at] })).filter((item) => item.line !== "");
  if (parts.length === 0) {
    const extra = outcome !== "partly" ? [] : removed.map((item) => item.line);
    return (own.length >= extra.length ? own : [...own, ...extra.filter((line) => !own.includes(line))]).slice(0, MAX_UNCONFIRMED_LINES);
  }
  const used = new Set<number>();
  const lines: string[] = [];
  for (const part of unanswered) {
    const key = keyOf(part);
    const at = own.findIndex((line, index) => !used.has(index) && keyOf(line).includes(key));
    if (at >= 0) { used.add(at); lines.push(withFiles(own[at]!, opened)); }
    else lines.push(`${shortLine(part, PART_SHOWN)}${filesNote(opened)}`);
  }
  const rest = own.filter((_, index) => !used.has(index)).map((line) => withFiles(line, opened));
  // A removed sentence that named no part still counts as something that could not be confirmed (partly answers only).
  const loose = outcome !== "partly" ? [] : removed.filter((item) => item.part === undefined).map((item) => item.line);
  return [...lines, ...rest, ...loose.filter((line) => !rest.includes(line))].slice(0, MAX_UNCONFIRMED_LINES);
}

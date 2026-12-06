// Text that GitHub shows to the repository's readers, made inert: nothing in it can mention or notify anyone, link anywhere, cross-reference an issue, embed an image, hide the rest of a
// description in a comment, or tell the next reader that a Rovara block starts or ends. It is used for every model-written, file-name or branch-name line of a pull request description.
import { redactText } from "@agentx/contracts";
import { neutralizeLinearWords } from "./linear-close.js";

/** The part of inertness that only inserts zero-width joiners: no mention, bare link or issue cross-reference can form. */
const breakTriggers = (text: string): string => text
  .replaceAll("@", "@\u200D")
  .replaceAll("://", "://\u200D")
  .replace(/\bwww\./giu, (match) => `${match.slice(0, 3)}\u200D.`)
  .replace(/#(?=\d)/gu, "#\u200D");

/** Images dropped, links reduced to their text and URLs in angle brackets unwrapped. */
const withoutLinks = (line: string): string => line
  .replace(/!\[[^\]]*\]\([^)]*\)/gu, "")
  .replace(/\[([^\]]*)\]\([^)]*\)/gu, "$1")
  .replace(/<((?:https?|mailto):[^>]*)>/giu, "$1");

/**
 * A model-written plan line made inert on GitHub: images dropped, links reduced to their text, URLs in angle brackets
 * unwrapped and a zero-width joiner after every `<` that could start a tag, a comment or a closing tag (a tag, a comment or `<name>` is shown as the text it is, never run and never lost: "Hi, <name>!" stays "Hi, <name>!"; a `>` alone
 * is harmless). No entity is written: the same line is plain text on the app's proof page and in a pull request title, where `&lt;` would show its own letters, and a `&lt;` the writer typed stays as typed. Every @ is followed by a
 * zero-width joiner so no one is mentioned or notified.
 * A zero-width joiner also follows each `://` and `www`, so no bare URL becomes a link, and each `#` before a digit, so
 * no `#123` or `org/repo#123` cross-references an issue or pull request.
 */
export function inertPlanLine(line: string): string {
  return breakTriggers(withoutLinks(line).replace(/<(?=[!/?A-Za-z])/gu, "<\u200D")).trim();
}

/**
 * One line of untrusted text for a Rovara pull request description: redacted, with control and format characters and line breaks gone, `&` written as an entity, made inert, any `<` that is left
 * (an unclosed tag or comment) written as an entity so it cannot open a hidden comment, and cut to `max` characters (counted in code points).
 */
export function inertLine(text: string, max: number): string {
  const plain = redactText(text).replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
  // `&` first: a character reference (`&#x40;user`, `&commat;user`) must stay text, not become an @ or a < after GitHub decodes it. Then an issue shorthand (`GH-123`) is broken up like `#123`, and a Linear magic word before an issue key (`Fixes ENG-123`, `Part of ENG-123`) is broken up so that no model-written line can close or link an issue (Plan 6 Task 20); keys and technical text are left as they are.
  const inert = neutralizeLinearWords(breakTriggers(withoutLinks(plain.replaceAll("&", "&amp;"))).trim().replaceAll("<", "&lt;").replace(/\bGH-(?=\d)/giu, (match) => `${match}\u200D`)).replace(/\s+/gu, " ").trim();
  const points = Array.from(inert);
  return points.length <= max ? inert : `${points.slice(0, max - 1).join("")}…`;
}

/**
 * One line of untrusted text for a MARKDOWN CODE SPAN (a check's command in the Checks table), as it was written: `&` and a `<` that cannot start a tag stay as they are, because GitHub shows a code span's text
 * literally and would print an entity's own letters. A `<` that could start a tag, a comment or a closing tag gets a zero-width joiner, so the text can never write a marker or an element of its own. Redacted, one line,
 * the same joiners as `inertLine` for mentions, links, issue references and Linear words, cut to `max` code points. The caller makes the backticks and the table's pipes safe (`cell`).
 */
export function inertCodeLine(text: string, max: number): string {
  const plain = redactText(text).replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
  const inert = neutralizeLinearWords(breakTriggers(plain.replace(/<(?=[!/?A-Za-z])/gu, "<\u200D")).replace(/\bGH-(?=\d)/giu, (match) => `${match}\u200D`)).replace(/\s+/gu, " ").trim();
  const points = Array.from(inert);
  return points.length <= max ? inert : `${points.slice(0, max - 1).join("")}…`;
}

/** The requester's name a plan's "Why" quote ends with ("(from Name)"), or the cut-off start of it ("(from Na..."). It is a person's name on a public page, so it never stays. */
const REQUESTER_TAIL = /\s*\(from\s[^)]*\)?\s*$/iu;
/** What a cut leaves at the end of a line: three dots or an ellipsis. */
const CUT_MARK = /(?:\.{3}|\u2026)$/u;

/**
 * `text` cut to `max` code points at a word boundary and ended with "…" (a word is never cut in half); unchanged when it fits. A word longer than half of `max` is cut where it stands.
 */
export function atWordBoundary(text: string, max: number): string {
  const points = Array.from(text);
  if (points.length <= max) return text;
  const room = points.slice(0, Math.max(0, max - 1));
  const wholeWord = /\s/u.test(points[room.length] ?? "");
  const space = room.findLastIndex((point) => /\s/u.test(point));
  const kept = wholeWord || space < max / 2 ? room : room.slice(0, space);
  return `${kept.join("").replace(/[\s,;:(-]+$/u, "")}\u2026`;
}

/**
 * A plan summary line as the public pull request shows it: without the requester's name ("(from Name)", whole or cut off) and, when an earlier cut left a partial last word ("so it run..."), ended at the last whole word
 * with "…". A line that needs neither is returned as it is.
 */
export function publicSummaryLine(text: string): string {
  const unnamed = text.replace(REQUESTER_TAIL, "").trimEnd();
  if (unnamed !== text.trimEnd()) return unnamed;
  const cut = CUT_MARK.exec(text);
  // Only a long line was cut by an earlier step (the plan's summary lines are cut at 160 characters); a short one that ends in dots is the writer's own.
  if (cut === null || cut.index < 100) return text;
  const before = text.slice(0, cut.index);
  const whole = /\s$/u.test(before) ? before : before.replace(/\S*$/u, "");
  return `${whole.trimEnd()}\u2026`;
}

// What a reviewer's answer plainly says even when it cannot be read in full (OP-MUSTFIX 1225). The grown tier's reviews are read strictly: an answer that is cut off, or has one finding in the wrong shape, did not complete (it is never
// a pass, and nothing here changes that). But an answer that visibly holds a finding marked "must fix" is not "no answer": it said there is something to fix, and counting it as nothing let a person's Retry throw it away and ask
// for a second draw that could come back clean. This reads only what is plainly there, finding by finding, from the start of the answer's own `findings` list; it never makes a pass.
//
// What counts: a finding object opened inside the list whose OWN top-level `mustFix` says true (the word, or the string "true"). Strings are read whole, so a `"mustFix": true` written inside a finding's text, or inside
// another object nested in a finding, is text, never a field. A finding whose value was cut off (`"mustFix": tr`) says nothing. A finding's words are kept only as far as they can be read safely: a string that was cut off loses its
// last, possibly partial, word (a secret cut in half is not a word to show), and one with no whole word left has no words at all.
//
// The list is found by its own opening (`{"findings": [`), not by the whole text being JSON, so an answer with words before it, or a fence that never closes, is read too. A false block read from words that only QUOTE such a list is the
// same stop as a read must-fix: it clears in the normal way, by asking for changes (a new version is reviewed afresh).

export interface VisibleFinding {
  /** The finding's own `mustFix` plainly says true. */
  mustFix: boolean;
  /** Its words, when a whole word of them can be read safely. */
  text: string | undefined;
}

/** At most this many findings are read from one answer. */
const VISIBLE_FINDINGS_MAX = 200;
const LIST_START = /\{\s*"findings"\s*:\s*\[/u;

interface Token { value: string; end: number; closed: boolean }

/** The string that opens at `at` (a quote): what is inside it as written, whether it was closed, and where it ends (the end of the text when it was cut off). */
function stringAt(text: string, at: number): Token {
  let i = at + 1;
  while (i < text.length && text[i] !== "\"") i += text[i] === "\\" ? 2 : 1;
  const closed = i < text.length;
  return { value: text.slice(at + 1, Math.min(i, text.length)), end: closed ? i + 1 : text.length, closed };
}

const unescaped = (raw: string): string => { try { return JSON.parse(`"${raw}"`) as string; } catch { return raw; } };

/** The words of a string token: a closed one whole; a cut one without its last word and any half escape, ended with an ellipsis. Undefined when no whole word is left. */
function wordsOf(token: Token): string | undefined {
  if (token.closed) return unescaped(token.value);
  const whole = token.value.replace(/\\(?:u[0-9a-fA-F]{0,3})?$/u, "");
  const lastSpace = whole.search(/\s\S*$/u);
  return lastSpace < 0 ? undefined : `${unescaped(whole.slice(0, lastSpace).replace(/\\$/u, ""))}\u2026`;
}

/** The first index at or after `at` that is not a space. */
function afterSpace(text: string, at: number): number {
  let i = at;
  while (i < text.length && /\s/u.test(text[i]!)) i += 1;
  return i;
}

/** The end of the object or list that opens at `at`, strings read whole; the end of the text when it was cut off. */
function afterNested(text: string, at: number): number {
  let depth = 0;
  let i = at;
  while (i < text.length) {
    const c = text[i]!;
    if (c === "\"") { i = stringAt(text, i).end; continue; }
    if (c === "{" || c === "[") depth += 1;
    else if ((c === "}" || c === "]") && --depth === 0) return i + 1;
    i += 1;
  }
  return text.length;
}

interface Seen { mustFix: boolean; text: string | undefined; ended: boolean; end: number }

/** The value of the field `key` that starts at `at`; what it says is noted when it is one of the two a finding has. Returns where the value ends. */
function valueAt(text: string, at: number, key: string, seen: Seen): number {
  const c = text[at];
  if (c === "\"") {
    const token = stringAt(text, at);
    if (key === "text") seen.text = wordsOf(token);
    if (key === "mustFix" && token.closed && token.value.trim().toLowerCase() === "true") seen.mustFix = true;
    return token.end;
  }
  if (c === "{" || c === "[") return afterNested(text, at);
  const literal = /^[A-Za-z0-9.+-]*/u.exec(text.slice(at, at + 12))?.[0] ?? "";
  if (key === "mustFix" && literal === "true") seen.mustFix = true;
  return at + Math.max(literal.length, 1);
}

/** The string at `at` is a key when a colon follows it: its value is read and the end of the value returned. Otherwise it is skipped. */
function fieldAt(text: string, at: number, seen: Seen): number {
  const key = stringAt(text, at);
  const colon = afterSpace(text, key.end);
  return !key.closed || text[colon] !== ":" ? key.end : valueAt(text, afterSpace(text, colon + 1), key.value, seen);
}

/** The finding object that opens at `open`: what its own top-level fields say, and where it ends. */
function findingAt(text: string, open: number): Seen {
  const seen: Seen = { mustFix: false, text: undefined, ended: false, end: text.length };
  let i = open + 1;
  while (i < text.length) {
    const c = text[i]!;
    if (c === "}") { seen.ended = true; seen.end = i + 1; break; }
    i = c === "\"" ? fieldAt(text, i, seen) : c === "{" || c === "[" ? afterNested(text, i) : i + 1;
  }
  return seen;
}

/** The end of a list entry that is not a finding object (a string, a number, a nested list): it says nothing, and the reading goes on after it. */
function afterOddEntry(text: string, at: number): number {
  const c = text[at];
  if (c === "\"") return stringAt(text, at).end;
  if (c === "[") return afterNested(text, at);
  return at + Math.max(/^[^\s,\]}]*/u.exec(text.slice(at, at + 64))?.[0].length ?? 0, 1);
}

/** The findings an answer plainly holds, in order, whether or not the answer as a whole can be read. Empty when it has no `findings` list to read. */
export function visibleFindings(text: string): VisibleFinding[] {
  const start = LIST_START.exec(text);
  if (start === null) return [];
  const found: VisibleFinding[] = [];
  let i = start.index + start[0].length;
  while (found.length < VISIBLE_FINDINGS_MAX) {
    i = afterSpace(text, i);
    while (text[i] === ",") i = afterSpace(text, i + 1);
    if (i >= text.length || text[i] === "]") break;
    if (text[i] !== "{") { i = afterOddEntry(text, i); continue; }
    const finding = findingAt(text, i);
    found.push({ mustFix: finding.mustFix, text: finding.text });
    if (!finding.ended) break;
    i = finding.end;
  }
  return found;
}

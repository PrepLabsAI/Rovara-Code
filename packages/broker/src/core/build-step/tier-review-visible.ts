// What a reviewer's answer plainly says even when it cannot be read in full (OP-MUSTFIX 1225). The grown tier's reviews are read strictly: an answer that is cut off, or has one finding in the wrong shape, did not complete (it is never
// a pass, and nothing here changes that). But an answer that visibly holds a finding marked "must fix" is not "no answer": it said there is something to fix, and counting it as nothing let a person's Retry throw it away and ask
// for a second draw that could come back clean. This reads only what is plainly there, finding by finding, from each `findings` list it holds; it never makes a pass.
//
// What counts: a finding object opened inside the list whose OWN top-level `mustFix` says true (the word, or the string "true"). Strings are read whole, so a `"mustFix": true` written inside a finding's text, or inside
// another object nested in a finding, is text, never a field. A finding whose value was cut off (`"mustFix": tr`) says nothing.
//
// Every `"findings": [` list is read, wherever its key stands outside a string (after other keys, after words, one after another); a key written inside a string is text. No other spelling or word is read.
// A false block read from words that only QUOTE such a list is the same stop as a read must-fix: it clears in the normal way, by asking for changes (a new version is reviewed afresh).
//
// Words: a finding's words are shown only when they are CERTAIN: the string was closed, it unescapes cleanly, and it ends where a finding's string ends (the end of its object, or a comma and then the next key). A secret hidden in a
// string by a control or zero-width character is refused where the words are made (`mustFixItemsOf`). Anything else (a string cut off, an escape that is not valid, a raw quote that ended it early) gives the finding no words at
// all: it still counts. Nothing is guessed about where a secret ends.

export interface VisibleFinding {
  /** The finding's own `mustFix` plainly says true. */
  mustFix: boolean;
  /** Its words, when a whole word of them can be read safely. */
  text: string | undefined;
}

/** At most this many findings are read from one answer. */
const VISIBLE_FINDINGS_MAX = 200;

interface Token { value: string; end: number; closed: boolean }

/** The string that opens at `at` (a quote): what is inside it as written, whether it was closed, and where it ends (the end of the text when it was cut off; with `singleLine`, a string with no closing quote on its line ends at the line). */
function stringAt(text: string, at: number, singleLine = false): Token {
  let i = at + 1;
  while (i < text.length && text[i] !== "\"" && !(singleLine && text[i] === "\n")) i += text[i] === "\\" ? 2 : 1;
  const closed = i < text.length && text[i] === "\"";
  return { value: text.slice(at + 1, Math.min(i, text.length)), end: closed ? i + 1 : Math.min(i, text.length), closed };
}

/** The words of a closed string when it unescapes cleanly; undefined otherwise. */
function certainWords(raw: string): string | undefined {
  try { return JSON.parse(`"${raw}"`) as string; } catch { return undefined; }
}

/** Whether what follows a closed string is where a finding's string ends: the end of its object, or a comma and then the end or the next key (a key and its colon). Anything else, the end of the text included, leaves the end in doubt. */
const endsAFindingString = (after: string): boolean => /^\s*(?:\}|,\s*(?:\}|"[^"\\]{1,40}"\s*:))/u.test(after);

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
    if (key === "text") seen.text = token.closed && endsAFindingString(text.slice(token.end, token.end + 120)) ? certainWords(token.value) : undefined;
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

/** The list entries that start at `from` (just after a `[`), read finding by finding into `found`; where the list ends (the end of the text when it was cut off). */
function readList(text: string, from: number, found: VisibleFinding[]): number {
  let i = from;
  while (found.length < VISIBLE_FINDINGS_MAX) {
    i = afterSpace(text, i);
    while (text[i] === ",") i = afterSpace(text, i + 1);
    if (i >= text.length) return text.length;
    if (text[i] === "]") return i + 1;
    if (text[i] !== "{") { i = afterOddEntry(text, i); continue; }
    const finding = findingAt(text, i);
    found.push({ mustFix: finding.mustFix, text: finding.text });
    if (!finding.ended) return text.length;
    i = finding.end;
  }
  return text.length;
}

/** Where the list opens when the string just read is the key `findings` and a colon and a bracket follow it: the index after the bracket. */
function listOpenAfter(text: string, key: Token): number | undefined {
  const open = key.closed && key.value === "findings" ? /^\s*:\s*\[/u.exec(text.slice(key.end, key.end + 40)) : null;
  return open === null ? undefined : key.end + open[0].length;
}

/** The findings an answer plainly holds, in order, whether or not the answer as a whole can be read: every `"findings": [` list outside a string. Empty when it has none. */
export function visibleFindings(text: string): VisibleFinding[] {
  const found: VisibleFinding[] = [];
  let i = 0;
  while (i < text.length && found.length < VISIBLE_FINDINGS_MAX) {
    if (text[i] !== "\"") { i += 1; continue; }
    const key = stringAt(text, i, true);
    const open = listOpenAfter(text, key);
    i = open === undefined ? Math.max(key.end, i + 1) : readList(text, open, found);
  }
  return found;
}

// OP-FIX-MATCHTEXT 1227 (unproven deep check, group E, X4 1.1): reading the words a test looks for (`getByText("Bananas (3)")`), as whole string literals.
//
// The rule that decides whether a test "names what the requirement names" (`test-requirement-proof.ts`, T4) used to cut a call's argument at the first `)` and then look for quote pairs in what was left, so a bracket INSIDE a text
// ("Bananas (3)") cut the text short, its closing quote was never seen and the whole text was ignored. This reads each argument by its tokens instead: a double- or single-quoted string (escapes included), a template string
// (`${...}` parts left out), and a regular expression, and ends the arguments at the first `)` that is code.
//
// It reads NO MORE than before. A call is found only where it is code: a call named inside a comment or inside a string is not one (text in comments, or in a string that is not a call's argument, never counts). The arguments of a
// call are the same span as before (up to its first closing bracket and at most `ARGUMENT_MAX` characters in), and a call whose closing bracket is not found is ignored, as before. A string that does not close on its own line
// (a quote that is a bracket of another language, an apostrophe in prose) is no string: it is read as the plain character it is, never as a text that swallows what follows.
// Pure, no I/O, browser-safe.

/** How far into a call its arguments are read (a call that does not close by then is ignored, as it was). */
const ARGUMENT_MAX = 300;
/** The longest a template string is read for (one that does not close within it is no string: read as the plain characters it is, as before). */
const TEMPLATE_MAX = 5_000;
/** How deep templates may nest in one another's `${}` parts (deeper is no template: read as the plain characters it is, so no input can make the reading recurse without end). */
const NESTING_MAX = 24;
/** Where a `/` begins a regular expression and not a division: after one of these characters, after one of these words, or at the start. */
const REGEX_AFTER = new Set(["(", ",", ":", "=", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "<", ">", "~", "^"]);
const REGEX_AFTER_WORD = /(?:^|[^\w$.])(?:return|typeof|case|void|delete|throw|else|do|in|of)$/u;

const isQuote = (char: string | undefined): char is "\"" | "'" => char === "\"" || char === "'";

/** Where a quoted string that starts at `at` ends (the index of its closing quote), or undefined when it does not close on its own line. */
function quotedEnd(source: string, at: number): number | undefined {
  const quote = source[at];
  for (let index = at + 1; index < source.length; index += 1) {
    const char = source[index];
    if (char === "\\") index += 1;
    else if (char === quote) return index;
    else if (char === "\n") return undefined;
  }
  return undefined;
}

/** Where the `${` expression that starts at `at` (the `$`) ends (the index of its closing `}`), skipping strings inside it; undefined when it does not close. */
function expressionEnd(source: string, at: number, nesting = 0): number | undefined {
  let depth = 0;
  for (let index = at + 1; index < source.length; index += 1) {
    const char = source[index];
    if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return index;
    } else if (isQuote(char)) index = quotedEnd(source, index) ?? index;
    else if (char === "`") {
      // A template inside the expression that does not close ends the search: reading on from its backtick would read the same text again, once for each way the rest could be cut (exponential in the nesting).
      const end = templateEnd(source, index, nesting + 1);
      if (end === undefined) return undefined;
      index = end;
    }
  }
  return undefined;
}

/** Where a template string that starts at `at` ends (the index of its closing backtick; it may span lines and hold `${...}`), or undefined when it does not close. */
function templateEnd(source: string, at: number, nesting = 0): number | undefined {
  if (nesting > NESTING_MAX) return undefined;
  for (let index = at + 1; index < source.length && index - at <= TEMPLATE_MAX; index += 1) {
    const char = source[index];
    if (char === "\\") index += 1;
    else if (char === "`") return index;
    else if (char === "$" && source[index + 1] === "{") {
      const end = expressionEnd(source, index, nesting);
      if (end === undefined) return undefined;
      index = end;
    }
  }
  return undefined;
}

const ESCAPES: Readonly<Record<string, string>> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", "0": "\0" };

/** A string's text with its escapes read (`\"` is a quote, `\n` a line break, `\u00e9` its letter). */
function unescaped(raw: string): string {
  return raw.replace(/\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/gu, (_whole, code: string) => (code.length > 1 ? String.fromCharCode(Number.parseInt(code.slice(1), 16)) : (ESCAPES[code] ?? code)));
}

/** The text of a template string: its fixed parts, each `${...}` left as a space (what it holds is not known). */
function templateText(source: string, at: number, end: number): string {
  let text = "";
  for (let index = at + 1; index < end; index += 1) {
    if (source[index] === "\\") { text += unescaped(source.slice(index, index + 2)); index += 1; }
    else if (source[index] === "$" && source[index + 1] === "{") { text += " "; index = expressionEnd(source, index) ?? end; }
    else text += source[index];
  }
  return text;
}

/** A regular expression that starts at `at` (never `//` or `/*`: a comment): its source and where it ends (exclusive, before its flags), or undefined when it does not close on its own line. */
function regexAt(source: string, at: number): { text: string; end: number } | undefined {
  let inClass = false;
  for (let index = at + 1; index < source.length; index += 1) {
    const char = source[index];
    if (char === "\n") return undefined;
    if (char === "\\") index += 1;
    else if (char === "[") inClass = true;
    else if (char === "]") inClass = false;
    else if (char === "/" && !inClass) {
      // The source with its escapes dropped, and the anchors a pattern holds (they are not part of any text it matches); its flags are not read.
      return { text: source.slice(at + 1, index).replace(/\\(.)/gu, "$1").replace(/[\\^$]/gu, ""), end: index + 1 };
    }
  }
  return undefined;
}

interface Literal { text: string; end: number }

/** Whether a `/` at `at` begins a regular expression (what is before it, past spaces, cannot end a value) and not a division. */
function regexMayStartAt(source: string, at: number): boolean {
  let before = at - 1;
  while (before >= 0 && /\s/u.test(source[before]!)) before -= 1;
  return before < 0 || REGEX_AFTER.has(source[before]!) || REGEX_AFTER_WORD.test(source.slice(Math.max(0, before - 8), before + 1));
}

/** The string, template or (where `regexAllowed`) regular-expression literal that starts at `at`, with where it ends (exclusive); undefined when none starts there or it does not close. */
function literalAt(source: string, at: number, regexAllowed: boolean): Literal | undefined {
  const char = source[at];
  if (isQuote(char)) {
    const end = quotedEnd(source, at);
    return end === undefined ? undefined : { text: unescaped(source.slice(at + 1, end)), end: end + 1 };
  }
  if (char === "`") {
    const end = templateEnd(source, at);
    return end === undefined ? undefined : { text: templateText(source, at, end), end: end + 1 };
  }
  if (char === "/" && regexAllowed && source[at + 1] !== "/" && source[at + 1] !== "*") return regexAt(source, at);
  return undefined;
}

/** Where a comment that starts at `at` ends (exclusive: a line comment ends before its line break), or undefined when none starts there. */
function commentEnd(source: string, at: number): number | undefined {
  if (source[at] !== "/") return undefined;
  if (source[at + 1] === "/") {
    const eol = source.indexOf("\n", at);
    return eol === -1 ? source.length : eol;
  }
  if (source[at + 1] !== "*") return undefined;
  const close = source.indexOf("*/", at + 2);
  return close === -1 ? source.length : close + 2;
}

/**
 * The source with every comment and every string's content blanked (same length, line breaks of a string or block comment too): what is left is the code, where a call or a `;` can be found. A quote that does not close on its
 * own line is left as it is. A regular expression is passed over whole and not blanked (it is no text a call hides in, and a quote or backtick inside one is no string).
 */
export function codeOf(source: string): string {
  const out = source.split("");
  const blank = (from: number, to: number): void => { for (let index = from; index < to; index += 1) out[index] = " "; };
  for (let at = 0; at < source.length; at += 1) {
    const char = source[at];
    const comment = commentEnd(source, at);
    if (comment !== undefined) { blank(at, comment); at = comment - 1; continue; }
    const end = isQuote(char) ? quotedEnd(source, at) : char === "`" ? templateEnd(source, at) : undefined;
    if (end !== undefined) { blank(at + 1, end); at = end; continue; }
    // A regular expression may hold a quote or a backtick that is no string: it is skipped whole, never blanked.
    const pattern = char === "/" && regexMayStartAt(source, at) ? regexAt(source, at) : undefined;
    if (pattern !== undefined) at = pattern.end - 1;
  }
  return out.join("");
}

/**
 * The text of every string or regular-expression literal among the arguments of the call whose opening bracket is just before `from` (up to its first closing bracket that is code, at most `ARGUMENT_MAX` characters in: a literal that starts inside that span is read whole).
 * A call that does not close is read as none.
 */
export function argumentLiterals(source: string, from: number): string[] {
  const literals: string[] = [];
  // The span the arguments may reach: `ARGUMENT_MAX` in, but a literal that starts inside it is read whole, and the bracket right after it is seen.
  let reach = from + ARGUMENT_MAX;
  for (let at = from; at < Math.min(source.length, reach); at += 1) {
    if (source[at] === ")") return literals;
    const comment = commentEnd(source, at);
    if (comment !== undefined) { at = comment - 1; continue; }
    const literal = literalAt(source, at, regexMayStartAt(source, at));
    if (literal !== undefined) { literals.push(literal.text); at = literal.end - 1; reach = Math.max(reach, literal.end + 1); }
  }
  return [];
}

/** The text of the literal that starts at or after `from` (spaces only between), for an option written `name: "..."`; none when the next thing is not a literal. */
export function literalFrom(source: string, from: number): string | undefined {
  let at = from;
  while (/\s/u.test(source[at] ?? "")) at += 1;
  return literalAt(source, at, true)?.text;
}

/**
 * The statements of a test source: cut at `;` and where a new test block starts, so a negation belongs to its own statement only. A `;` or a block start inside a comment or a string is no cut (`getByText("Total: 3; tax: 1")`
 * is one statement); the statement keeps its own text, comments and all.
 */
export function statementsOf(source: string): string[] {
  const code = codeOf(source);
  const parts: string[] = [];
  let from = 0;
  for (const cut of code.matchAll(/;|\n(?=\s*(?:it|test|describe|def|func)\b)/gu)) {
    parts.push(source.slice(from, cut.index));
    from = cut.index + 1;
  }
  parts.push(source.slice(from));
  return parts.map((part) => part.trim()).filter((part) => part.length > 0);
}

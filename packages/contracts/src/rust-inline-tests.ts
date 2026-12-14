// X3 Rust: Rust keeps its unit tests beside the code, in the file itself (`#[cfg(test)] mod tests { ... }` and `#[test]` functions in `src/lib.rs`), so a change's tests are not in a file the path rules call a test. The test proof must still
// (1) count such a file as one the change added or changed tests in, and (2) lay only its TEST BLOCKS over the original code, never the whole file: the whole file would carry the change's code with it, and the run on the original
// code would be the candidate's. The original file keeps its own code (and drops its own test blocks), then gets the candidate's test blocks. Where the change's code is missing, the file does not compile, which `fails-without-change.ts`
// reads as "needs the change to load".
// Pure text reading, no Rust parser: one token-aware pass (strings, raw strings, character literals and comments skipped, so a brace or an attribute inside one is never read) finds the test attributes at the TOP LEVEL of the file and the
// item each opens, to its closing brace or its `;`.
// NEVER A FALSE "needs the change to load": the merged file must not fail to compile for a reason of its own making, because the rule reads any failure to build there as the change's. So a layout this reading cannot lay over the original
// code faithfully is refused (`InlineTestsUnsafeError`, which the run on the original code reports as "the original code could not be shown"): a test item inside other code (an `impl`, a nested module, a macro) that the change
// added, changed or removed (moved to the end of the file it would change its meaning), a new test block that pulls in another file (`mod x;`, `include!`, `#[path]`: that file is the change's and is not laid over), and text that
// never closes.

/** One test block: the attribute that opens it (with the attributes and doc comments stacked above it) through the closing brace or `;` of the item it opens (offsets into the text). */
export interface TestBlock { start: number; end: number }

/** The file's tests cannot be laid over the original code faithfully; the run on the original code is not made (never a reading from a file this code put together wrongly). */
export class InlineTestsUnsafeError extends Error {
  constructor(message: string) {
    super(`Rust inline tests: ${message}`);
    this.name = "InlineTestsUnsafeError";
  }
}

const IDENTIFIER_CHAR = /[A-Za-z0-9_]/u;
const OPENERS = "([{";
const CLOSERS = ")]}";

/** Past a line comment (to the line's end) or a block comment (they nest); undefined when a block comment never ends. */
function pastComment(text: string, index: number): number | undefined {
  if (text[index + 1] === "/") { const end = text.indexOf("\n", index); return end < 0 ? text.length : end + 1; }
  let nested = 1;
  let at = index + 2;
  while (at < text.length && nested > 0) {
    const pair = text.slice(at, at + 2);
    if (pair === "/*") nested += 1;
    else if (pair === "*/") nested -= 1;
    at += pair === "/*" || pair === "*/" ? 2 : 1;
  }
  return nested > 0 ? undefined : at;
}

/** Past a raw string `r"..."`, `r#"..."#` (any number of `#`, an optional `b` or `c` prefix); `index` when none starts here (a raw identifier `r#type`, a plain name); undefined when it never ends. */
function pastRawString(text: string, index: number): number | undefined {
  if (index > 0 && IDENTIFIER_CHAR.test(text[index - 1]!)) return index;
  let at = index + (text[index] === "r" ? 1 : 2);
  if (text[at - 1] !== "r") return index;
  let hashes = 0;
  while (text[at] === "#") { hashes += 1; at += 1; }
  if (text[at] !== "\"") return index;
  const end = text.indexOf(`"${"#".repeat(hashes)}`, at + 1);
  return end < 0 ? undefined : end + 1 + hashes;
}

/** Past a `"..."` string (escapes skipped); undefined when it never ends. */
function pastString(text: string, index: number): number | undefined {
  let at = index + 1;
  while (at < text.length && text[at] !== "\"") at += text[at] === "\\" ? 2 : 1;
  return at >= text.length ? undefined : at + 1;
}

/** Past a character literal ('a', '\n', '\u{1F600}', '{'); `index` for a lifetime ('a, 'static), which closes with no quote one character on. */
function pastChar(text: string, index: number): number | undefined {
  if (text[index + 1] === "\\") { const end = text.indexOf("'", index + 3); return end < 0 ? undefined : end + 1; }
  return text[index + 2] === "'" ? index + 3 : index;
}

/** The index just past a comment, string, raw string or character literal that starts at `index`; `index` itself when none starts there; undefined when one starts and never ends. */
function pastLiteral(text: string, index: number): number | undefined {
  const char = text[index]!;
  if (char === "/" && (text[index + 1] === "/" || text[index + 1] === "*")) return pastComment(text, index);
  if (char === "r" || char === "b" || char === "c") return pastRawString(text, index);
  if (char === "\"") return pastString(text, index);
  if (char === "'") return pastChar(text, index);
  return index;
}

/** The index just past the bracket that closes the one at `open` (any of `( [ {`, counted together), literals skipped; undefined when the text ends first or a bracket closes that never opened. */
function closeOf(text: string, open: number): number | undefined {
  let depth = 0;
  let index = open;
  while (index < text.length) {
    const past = pastLiteral(text, index);
    if (past === undefined) return undefined;
    if (past !== index) { index = past; continue; }
    const char = text[index]!;
    if (OPENERS.includes(char)) depth += 1;
    else if (CLOSERS.includes(char)) { depth -= 1; if (depth === 0) return index + 1; if (depth < 0) return undefined; }
    index += 1;
  }
  return undefined;
}

/** The end of the item an attribute opens: past its body's closing brace, or past its `;` (`mod tests;`, `use ..;`, a unit struct), skipping the item's further attributes and its header's brackets (`-> [u8; 3]`). */
function itemEndAfter(text: string, from: number): number | undefined {
  let index: number | undefined = from;
  while (index !== undefined && index < text.length) {
    const past = pastLiteral(text, index);
    if (past !== index) { index = past; continue; }
    const char = text[index]!;
    if (char === "{") return closeOf(text, index);
    if (char === ";") return index + 1;
    if (CLOSERS.includes(char)) return undefined;
    index = OPENERS.includes(char) ? closeOf(text, index) : index + 1;
  }
  return undefined;
}

/** The test attributes that open a block: `#[cfg(test)]` (a module or item of tests), and `#[test]` or another runtime's `#[tokio::test]`, `#[rstest]`, `#[test_case(..)]` (a test function). Read on the attribute's whole text. */
const TEST_ATTRIBUTE = /^#\[\s*(?:cfg\s*\(\s*test\s*\)|(?:\w+\s*::\s*)*test(?:\s*\([\s\S]*\))?|rstest(?:\s*\([\s\S]*\))?|test_case\s*\([\s\S]*\))\s*\]$/u;
/** A whole line that is an attribute, or an outer doc comment: what may be stacked above a test attribute and belongs to the same item. */
const STACKED_LINE = /^[ \t]*(?:#\[.*\]|\/\/\/.*)[ \t]*$/u;

/** The block's start: the attribute's line, and the attribute and doc-comment lines stacked right above it (never before `floor`, the end of the block before it). An attribute that does not start its line starts the block itself. */
function stackedStart(text: string, attribute: number, floor: number): number {
  let lineStart = text.lastIndexOf("\n", attribute - 1) + 1;
  if (text.slice(lineStart, attribute).trim() !== "") return attribute;
  while (lineStart > floor) {
    const previousStart = text.lastIndexOf("\n", lineStart - 2) + 1;
    if (previousStart < floor || !STACKED_LINE.test(text.slice(previousStart, lineStart - 1))) break;
    lineStart = previousStart;
  }
  return Math.max(lineStart, floor);
}

interface Scanned {
  /** The top-level test blocks, in order and not overlapping. */
  blocks: TestBlock[];
  /** The text of each test item that is NOT at the top level (inside an `impl`, a module that is not a test block, a macro): it stays with the code. */
  nested: string[];
}

/** One pass over a Rust source file; throws `InlineTestsUnsafeError` when a comment, string or bracket never closes. */
function scan(text: string): Scanned {
  const found: Scanned = { blocks: [], nested: [] };
  let depth = 0;
  let index = 0;
  while (index < text.length) {
    const past = pastLiteral(text, index);
    if (past === undefined) throw new InlineTestsUnsafeError("a comment or string never ends");
    if (past !== index) { index = past; continue; }
    const char = text[index]!;
    if (char === "#" && text[index + 1] === "[") { index = pastAttribute(text, index, depth, found); continue; }
    if (OPENERS.includes(char)) depth += 1;
    else if (CLOSERS.includes(char)) depth -= 1;
    index += 1;
  }
  if (depth !== 0) throw new InlineTestsUnsafeError("the brackets do not balance");
  return found;
}

/** An attribute at `index`: a test attribute at the top level opens a block (the scan goes on past its item), one inside other code is noted with its item (the scan goes on inside it); where the scan goes on. */
function pastAttribute(text: string, index: number, depth: number, found: Scanned): number {
  const close = closeOf(text, index + 1);
  if (close === undefined) throw new InlineTestsUnsafeError("an attribute never closes");
  if (!TEST_ATTRIBUTE.test(text.slice(index, close))) return close;
  const end = itemEndAfter(text, close);
  if (end === undefined) throw new InlineTestsUnsafeError("a test item never ends");
  if (depth > 0) { found.nested.push(text.slice(index, end)); return close; }
  found.blocks.push({ start: stackedStart(text, index, found.blocks.at(-1)?.end ?? 0), end });
  return end;
}

/**
 * The top-level inline test blocks of a Rust source file, in order and not overlapping. A `#[cfg(test)]` attribute opens the item after it (a `mod tests { .. }`, a `mod tests;`, a `use`); a `#[test]`-like attribute opens the function after
 * it. Attributes and doc comments stacked above the item (`#[should_panic]`, `#[ignore]`, `///`) belong to it. Text that is not a block is never part of one. Throws `InlineTestsUnsafeError` on text that never closes.
 */
export function inlineTestBlocks(text: string): TestBlock[] {
  return scan(text).blocks;
}

const textsOf = (text: string, blocks: readonly TestBlock[]): string[] => blocks.map((block) => text.slice(block.start, block.end));

/** The text of the inline test blocks, joined: what the file's tests are. Empty when it has none. */
export function inlineTestsOf(text: string): string {
  return textsOf(text, inlineTestBlocks(text)).join("\n\n");
}

/** The file with its top-level inline test blocks taken out: the code alone (test items nested in the code stay with it). */
export function withoutInlineTests(text: string): string {
  return withoutBlocks(text, inlineTestBlocks(text));
}

function withoutBlocks(text: string, blocks: readonly TestBlock[]): string {
  let out = "";
  let at = 0;
  for (const block of blocks) { out += text.slice(at, block.start); at = block.end; }
  return out + text.slice(at);
}

/** Whether the file holds a test block. */
export const hasInlineTests = (text: string): boolean => inlineTestBlocks(text).length > 0;

/** A test block that brings in another file: an out-of-line module, an `include!`, a `#[path]`. That file is the change's and is not laid over, so the original code would fail to build for want of it. */
const PULLS_IN_A_FILE = /\bmod\s+(?:r#)?\w+\s*;|\binclude\s*!|#\[\s*path\b/u;

/**
 * The original file with the candidate's tests: the original's code, its own top-level test blocks dropped, then the candidate's test blocks at the end. A candidate with no test block of its own leaves the original file as it is (no test
 * of the change lives in this file). Throws `InlineTestsUnsafeError` when the result could fail to build for a reason that is not the change's code (see the top of this file).
 */
export function withInlineTestsOf(original: string, candidate: string): string {
  const before = scan(original);
  const after = scan(candidate);
  const tests = textsOf(candidate, after.blocks);
  if (tests.length === 0) return original;
  if (before.nested.join("\n\0") !== after.nested.join("\n\0")) throw new InlineTestsUnsafeError("a test item inside other code (an impl, a module, a macro) changed, and it cannot be laid over the original code on its own");
  const own = new Set(textsOf(original, before.blocks));
  if (tests.some((block) => !own.has(block) && PULLS_IN_A_FILE.test(block))) throw new InlineTestsUnsafeError("a test block of the change brings in another file");
  const code = withoutBlocks(original, before.blocks).replace(/\s+$/u, "");
  return `${code}\n\n${tests.join("\n\n")}\n`;
}

/**
 * What the change did to a Rust source file's tests and code: `tests` when its top-level inline test blocks differ from the original's (added, changed or removed), `code` when the rest of the file does (test items nested in the code
 * count as code). A file the original lacks (a new file) has all of it as the change's. Throws `InlineTestsUnsafeError` on text that never closes.
 */
export function inlineChangeOf(original: string | undefined, candidate: string): { tests: boolean; code: boolean } {
  if (original === undefined) return { tests: hasInlineTests(candidate), code: true };
  return { tests: inlineTestsOf(original) !== inlineTestsOf(candidate), code: withoutInlineTests(original) !== withoutInlineTests(candidate) };
}

/**
 * Whether ONE line (as a diff shows it, without its `+`) opens a Rust test: its first token is a test attribute (`#[test]`, `#[tokio::test]`, `#[rstest]`, `#[test_case(..)]`, `#[cfg(test)]`), and what follows on the line is anything (`#[cfg(test)] mod tests {`, `#[test] fn a() {}`).
 * The same attribute rule as `inlineTestBlocks` (strings, characters and comments inside the attribute are skipped, so a bracket in one does not end it), applied where only lines are known (the broker reads a diff). A line that is a comment, or has the attribute
 * inside a string or after code, is not one. `inBlockComment`: the line is inside a block comment an earlier line opened (`blockCommentAfter` tells the state a line leaves).
 */
export function rustLineOpensTest(line: string, inBlockComment = false): boolean {
  if (inBlockComment) return false;
  const trimmed = line.trimStart();
  if (!trimmed.startsWith("#[")) return false;
  const close = closeOf(trimmed, 1);
  return close !== undefined && TEST_ATTRIBUTE.test(trimmed.slice(0, close));
}

/** Whether a block comment is still open after `line`, given whether one was open before it (comments nest; strings and characters are skipped). Reads a line at a time, so it follows a comment a diff's lines open and close. */
export function blockCommentAfter(line: string, open: boolean): boolean {
  let nested = open ? 1 : 0;
  let index = 0;
  while (index < line.length) {
    const pair = line.slice(index, index + 2);
    if (nested === 0 && pair === "//") return false;
    if (pair === "/*") { nested += 1; index += 2; continue; }
    if (nested > 0) { if (pair === "*/") nested -= 1; index += pair === "*/" ? 2 : 1; continue; }
    if (line[index] === "\"") { const past = pastString(line, index); if (past === undefined) return false; index = past; continue; }
    index += 1;
  }
  return nested > 0;
}

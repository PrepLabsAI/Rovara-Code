// X3 Rust: Rust keeps its unit tests beside the code, in the file itself (`#[cfg(test)] mod tests { ... }` and `#[test]` functions in `src/lib.rs`), so a change's tests are not in a file the path rules call a test. The test proof must still
// (1) count such a file as one the change added or changed tests in, and (2) lay only its TEST BLOCKS over the original code, never the whole file: the whole file would carry the change's code with it, and the run on the original
// code would be the candidate's. The original file keeps its own code (and drops its own test blocks), then gets the candidate's test blocks. Where the change's code is missing, the file does not compile, which `fails-without-change.ts`
// reads as "needs the change to load".
// Pure text reading, no Rust parser: the attribute that opens a test block, then the braces to its end, skipping strings, raw strings, character literals and comments.

/** One test block: the attribute that opens it through the closing brace of the item it opens (offsets into the text). */
export interface TestBlock { start: number; end: number }

/** The index just past `}` closing the block whose `{` is at `open`, or undefined when the text ends first. */
function closeOf(text: string, open: number): number | undefined {
  let depth = 0;
  let index = open;
  while (index < text.length) {
    const char = text[index]!;
    const next = text[index + 1];
    if (char === "/" && next === "/") { const end = text.indexOf("\n", index); index = end < 0 ? text.length : end + 1; continue; }
    if (char === "/" && next === "*") {
      let nested = 1;
      index += 2;
      while (index < text.length && nested > 0) {
        if (text[index] === "/" && text[index + 1] === "*") { nested += 1; index += 2; } else if (text[index] === "*" && text[index + 1] === "/") { nested -= 1; index += 2; } else index += 1;
      }
      continue;
    }
    // Raw strings: r"..." and r#"..."# (any number of #), with an optional b prefix.
    if ((char === "r" || (char === "b" && next === "r")) && (index === 0 || !/[A-Za-z0-9_]/u.test(text[index - 1]!))) {
      let at = index + (char === "b" ? 2 : 1);
      let hashes = 0;
      while (text[at] === "#") { hashes += 1; at += 1; }
      if (text[at] === "\"") {
        const end = text.indexOf(`"${"#".repeat(hashes)}`, at + 1);
        if (end < 0) return undefined;
        index = end + 1 + hashes;
        continue;
      }
    }
    if (char === "\"") {
      index += 1;
      while (index < text.length && text[index] !== "\"") index += text[index] === "\\" ? 2 : 1;
      index += 1;
      continue;
    }
    if (char === "'") {
      // A character literal ('a', '\n', '\u{1F600}', '{') or a lifetime ('a, 'static): a literal closes with a quote one character on, or after an escape.
      if (next === "\\") { const end = text.indexOf("'", index + 3); index = end < 0 ? index + 1 : end + 1; continue; }
      if (text[index + 2] === "'") { index += 3; continue; }
      index += 1;
      continue;
    }
    if (char === "{") depth += 1;
    else if (char === "}") { depth -= 1; if (depth === 0) return index + 1; }
    index += 1;
  }
  return undefined;
}

/** The test attributes that open a block: `#[cfg(test)]` (a module of tests), and `#[test]` or another runtime's `#[tokio::test]`, `#[rstest]`, `#[test_case(..)]` (a test function). */
const TEST_ATTRIBUTE = /^[ \t]*#\[(?:cfg\(test\)|(?:\w+::)*test(?:\([^\]]*\))?|rstest|test_case\b[^\]]*)\][ \t]*$/gmu;

/**
 * The inline test blocks of a Rust source file, in order and not overlapping. A `#[cfg(test)]` attribute opens the item after it (a `mod tests { .. }`); a `#[test]`-like attribute opens the function after it. Attributes stacked
 * above the item (`#[should_panic]`, `#[ignore]`, doc comments) belong to it. Text that is not a block is never part of one.
 */
export function inlineTestBlocks(text: string): TestBlock[] {
  const blocks: TestBlock[] = [];
  let covered = 0;
  for (const found of text.matchAll(TEST_ATTRIBUTE)) {
    const start = found.index;
    if (start < covered) continue;
    const brace = firstBraceAfter(text, start + found[0].length);
    if (brace === undefined) continue;
    const end = closeOf(text, brace);
    if (end === undefined) continue;
    blocks.push({ start, end });
    covered = end;
  }
  return blocks;
}

/** The `{` that opens the item after an attribute: the first one before a `;` (a `mod tests;` or a declaration with no body opens nothing). Skips the item's own comments and strings in its header. */
function firstBraceAfter(text: string, from: number): number | undefined {
  for (let index = from; index < text.length; index += 1) {
    const char = text[index]!;
    if (char === "{") return index;
    if (char === ";") return undefined;
    if (char === "/" && text[index + 1] === "/") { const end = text.indexOf("\n", index); if (end < 0) return undefined; index = end; continue; }
    if (char === "\"") { index += 1; while (index < text.length && text[index] !== "\"") index += text[index] === "\\" ? 2 : 1; continue; }
  }
  return undefined;
}

/** The text of the inline test blocks, joined: what the file's tests are. Empty when it has none. */
export function inlineTestsOf(text: string): string {
  return inlineTestBlocks(text).map((block) => text.slice(block.start, block.end)).join("\n\n");
}

/** The file with its inline test blocks taken out: the code alone. */
export function withoutInlineTests(text: string): string {
  const blocks = inlineTestBlocks(text);
  let out = "";
  let at = 0;
  for (const block of blocks) { out += text.slice(at, block.start); at = block.end; }
  return out + text.slice(at);
}

/** Whether the file holds a test block. */
export const hasInlineTests = (text: string): boolean => inlineTestBlocks(text).length > 0;

/**
 * The original file with the candidate's tests: the original's code, its own test blocks dropped, then the candidate's test blocks at the end. A candidate with no test block of its own leaves the original file as it is (no test of the
 * change lives in this file).
 */
export function withInlineTestsOf(original: string, candidate: string): string {
  const tests = inlineTestsOf(candidate);
  if (tests === "") return original;
  const code = withoutInlineTests(original).replace(/\s+$/u, "");
  return `${code}\n\n${tests}\n`;
}

/**
 * What the change did to a Rust source file's tests and code: `tests` when its inline test blocks differ from the original's (added, changed or removed), `code` when the rest of the file does. A file the original lacks (a new
 * file) has all of it as the change's.
 */
export function inlineChangeOf(original: string | undefined, candidate: string): { tests: boolean; code: boolean } {
  if (original === undefined) return { tests: hasInlineTests(candidate), code: true };
  return { tests: inlineTestsOf(original) !== inlineTestsOf(candidate), code: withoutInlineTests(original) !== withoutInlineTests(candidate) };
}

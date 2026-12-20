// Rovara Code (Plan 6 Task 13): the files a task's workspace diff names, read the way the risk rules and the pull request description need them. The shared `diffStat` (the task view's list) drops a file whose
// header Git printed in quotes, records only the new name of a rename, and counts a file it cannot count as 0 lines. A risk judged on that list could miss a sensitive file or call a big change small, so this
// reader keeps the real names (unquoted, both names of a rename) and leaves a count out when the diff has none to give (a new unstaged file, a binary patch, a change of mode or name only): unknown is not 0.
import { blockCommentAfter, findLoginBypassNotes, findLoginBypasses, isTestPath, redactText, rustLineOpensTest, unquoteGitPath, type ChangeRequestFile, type LoginBypassFinding, type LoginBypassKind } from "@agentx/contracts";
import { documentedCommandsOfPatch, isCommandDocument } from "./documented-command-text.js";
import type { ChangedFileEntry } from "./verification-report.js";
import { isFixturePath, isSnapshotPath, isTestConfigPath } from "./weakening-paths.js";

/** The most files read; a diff that names this many may name more. */
export const CHANGED_FILES_MAX = 200;
/** The workspace diff's own notes that its list is not the whole change (a diff cut to fit, or a base commit that is gone so only uncommitted changes show). */
const INCOMPLETE_NOTES = [/\[workspace diff truncated/u, /\[the commit this workspace was prepared at is not in this repository/u];

/**
 * An added line that switches a test off: a skipped, pending or expected-to-fail test in the common frameworks (`it.skip`, `xit`, `@Disabled`, `t.Skip`, `pytest.skip(` and `pytest.mark.skip`, `skipif` and `xfail`, `@unittest.skip` and
 * `expectedFailure`, C#'s `[Ignore]`, JUnit's `enabled = false`).
 */
const SKIP_MARKER = /(?:\b(?:it|test|describe|context|specify)(?:\.concurrent)?\.(?:skip|todo|only|fixme)\b|\b(?:xit|xtest|xdescribe|xcontext|fit|fdescribe)\s*\(|\.skipIf\s*\(|\bpending\s*\(|@(?:Disabled|Ignore)\b|#\[ignore\]|\[Ignore\]|\bt\.Skip(?:Now|f)?\s*\(|\bpytest\.(?:mark\.(?:skip|skipif|xfail)\b|skip\s*\(|xfail\s*\(|importorskip\s*\()|@unittest\.(?:skip|expectedFailure)|\bskipTest\s*\(|@Test\s*\([^)]{0,80}\benabled\s*=\s*false)/u;
/** An added line that takes code out of the coverage numbers wherever it is written: a `# pragma: no cover` or an `istanbul`, `c8` or `v8` ignore comment. */
const COVERAGE_PRAGMA = /(?:\bpragma:\s*no\s+cover\b|\/[*/]\s*(?:istanbul|c8|v8)\s+ignore\b)/iu;
/** Option names of a test or coverage configuration file that take tests or code out of a run, read as keys (`omit = a.py`, `testPathIgnorePatterns: [...]`). */
const EXCLUDE_KEY = /\b(?:testPathIgnorePatterns|testIgnore|modulePathIgnorePatterns|coveragePathIgnorePatterns|collect_ignore(?:_glob)?|norecursedirs|exclude_lines|omit|deselect)\b["']?\s*[=:]/iu;
/** The keys a package.json holds for a jest-style runner configuration (not `omit` or `deselect`, which mean other things in a package's scripts). */
const EXCLUDE_KEY_PACKAGE = /\b(?:testPathIgnorePatterns|testIgnore|modulePathIgnorePatterns|coveragePathIgnorePatterns)\b["']?\s*[=:]/iu;
/** A command-line option that takes tests or code out of a run. It must end at its name (a space, `=` or the end of the line), so `--ignore-path`, `--ignore-scripts` and `--ignore-unknown` are not it. */
const EXCLUDE_OPTION = /--(?:ignore|ignore-glob|deselect|exclude|omit)(?=[\s=]|$)/iu;
/** A line that runs a test or coverage runner: only there do the option words above mean tests (`npm ci --omit=dev`, `tar --exclude` and `rsync --exclude` do not run tests). */
const RUNNER_LINE = /\b(?:pytest|py\.test|jest|vitest|mocha|nyc|c8|coverage|tox|nox|karma|cypress|playwright|ava|phpunit|rspec)\b|\b(?:go|cargo|npm|yarn|pnpm|bun)\s+(?:run\s+)?test\b/iu;

/**
 * Whether an added line of `path` takes tests or code out of a run. In a test or coverage runner's own configuration file (pytest.ini, jest.config.*, .coveragerc, conftest.py ...) a key or an option counts. In package.json,
 * pyproject.toml, setup.cfg, a Makefile or turbo.json, an option counts only on a line that runs a runner, and a key only where it is that runner's (jest's keys in package.json; any of the keys in pyproject.toml and setup.cfg).
 */
function excludesTests(line: string, path: string): boolean {
  const name = path.toLowerCase().replaceAll("\\", "/").split("/").at(-1) ?? "";
  const option = () => EXCLUDE_OPTION.test(line) && RUNNER_LINE.test(line);
  if (name === "package.json") return EXCLUDE_KEY_PACKAGE.test(line) || option();
  if (name === "pyproject.toml" || name === "setup.cfg") return EXCLUDE_KEY.test(line) || option();
  if (name === "makefile" || name === "turbo.json") return option();
  return isTestConfigPath(path) && (EXCLUDE_KEY.test(line) || EXCLUDE_OPTION.test(line));
}
/**
 * An added or removed line that declares one test, in the common frameworks: `def test_x(` (pytest, unittest), `it("x"` / `test("x"` / `describe("x"` (jest, mocha, vitest, rspec), Go's `func TestX(`, a JUnit, xUnit or
 * Kotlin method (`void testX(`, ``fun `x` ``), and a test annotation (`@Test`, `[Fact]`, `#[test]`) which names nothing. Only a line inside a hunk of a test file is read, and only to tell a removed test from a changed one.
 */
const TEST_DEFINITION = [
  /^[+-]\s*(?:async\s+)?def\s+(?<name>test\w*)\s*\(/u,
  /^[+-]\s*(?:it|test|describe|context|specify|scenario)(?:\.\w+)*\s*\(?\s*(?<q>['"`])(?<name>.+?)\k<q>/u,
  /^[+-]\s*func\s+(?<name>Test\w+)\s*\(/u,
  /^[+-]\s*(?:(?:public|private|protected|internal|static|async|override|final|virtual|open|suspend|void|fun)\s+)+(?<name>test\w*)\s*\(/u,
  /^[+-]\s*(?:public\s+|internal\s+)?fun\s+`(?<name>[^`]+)`/u,
];
const TEST_ANNOTATION = /^[+-]\s*(?:@(?:Test|ParameterizedTest)\b|\[(?:Test|Fact|Theory|TestMethod)\b[^\]]*\]|#\[test\])/u;
/** What a name stands for when a test is marked but its name is not on a changed line. */
const UNNAMED_TEST = "a test the diff marks but does not name";
const TEST_NAMES_MAX = 20;
/** A removed line that is only an import (JavaScript, TypeScript or Python, on one line) or blank: what widening an import takes out. Anything else removed from a test file may be an assertion. */
const IMPORT_OR_BLANK_LINE = /^-\s*(?:$|import\s|import\{|from\s+[\w.]+\s+import\s|(?:const|let|var)\s+[\w{},\s]+=\s*require\(\s*['"][^'"]+['"]\s*\)\s*;?\s*$)/u;

interface TestDefinitions { removed: Set<string>; added: Set<string>; marks: number }

/** Notes one added (`+`) or removed (`-`) hunk line of a test file if it declares a test. */
function noteTestDefinition(all: Map<ChangedFileEntry, TestDefinitions>, file: ChangedFileEntry, line: string): void {
  if (!isTestPath(file.path)) return;
  const here = all.get(file) ?? { removed: new Set<string>(), added: new Set<string>(), marks: 0 };
  all.set(file, here);
  const removal = line.startsWith("-");
  if (TEST_ANNOTATION.test(line)) here.marks += removal ? 1 : -1;
  for (const pattern of TEST_DEFINITION) {
    const name = pattern.exec(line)?.groups?.["name"];
    if (name !== undefined) { (removal ? here.removed : here.added).add(name.trim().slice(0, 200)); break; }
  }
}

/** Sets the names of the tests the file's diff takes out and does not put back; a marked test that cannot be named stands as one unnamed test. */
function applyRemovedTestNames(file: ChangedFileEntry, found: TestDefinitions | undefined): void {
  if (found === undefined) return;
  const gone = [...found.removed].filter((name) => !found.added.has(name));
  if (gone.length === 0 && found.marks > 0) gone.push(UNNAMED_TEST);
  if (gone.length > 0) file.testNamesRemoved = gone.slice(0, TEST_NAMES_MAX);
}

/** Notes a removed hunk line that is not an import or a blank line. */
function noteRemovedLine(removedOther: Set<ChangedFileEntry>, file: ChangedFileEntry, line: string): void {
  if (!IMPORT_OR_BLANK_LINE.test(line)) removedOther.add(file);
}

/** Marks a test file whose diff takes lines out and every one of them is an import or a blank line. */
function markRemovedOnlyImports(file: ChangedFileEntry, removedOther: ReadonlySet<ChangedFileEntry>): void {
  if ((file.removed ?? 0) > 0 && !removedOther.has(file)) file.removedOnlyImports = true;
}

/** "Only imports were taken out" holds only when the patch that said so is the whole patch: the host's count of removed lines is the patch's own. */
function withWholePatchFacts(entry: ChangedFileEntry, deletions: number | undefined, additions: number | undefined): ChangedFileEntry {
  const { removedOnlyImports, commentsOnly, ...rest } = entry;
  const whole = entry.removed === deletions && entry.added === additions;
  return { ...rest, ...(removedOnlyImports === true && entry.removed === deletions ? { removedOnlyImports } : {}), ...(commentsOnly === true && whole ? { commentsOnly } : {}) };
}

/**
 * How a file's language writes a comment, by extension: `//` and block comments, `#`, or `--`. A language not listed here is never read as comment-only (unknown is not "no behaviour"). The brace languages (the slash
 * list) do not read leading whitespace; every other listed language does (Python, YAML, a shell here-document), so only trailing whitespace may differ there.
 */
const SLASH_COMMENT_EXTENSIONS = new Set(["js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts", "java", "kt", "kts", "swift", "go", "rs", "c", "cc", "cpp", "cxx", "h", "hpp", "cs", "scala", "dart", "php", "groovy", "gradle"]);
const HASH_COMMENT_EXTENSIONS = new Set(["py", "rb", "sh", "bash", "zsh", "yml", "yaml", "toml", "r", "pl", "ex", "exs", "php", "tf", "cfg", "ini"]);
const DASH_COMMENT_EXTENSIONS = new Set(["sql", "lua", "hs"]);
/** A quote character: a line with one may hold a string whose inside whitespace is its value, so only its ends are trimmed. */
const QUOTE = /["'`]/u;
/**
 * A code line that may open or close a string of several lines (a triple quote, a backtick template or raw string, a shell here-document, a YAML block scalar): the lines inside such a string are its value, even when they start
 * like a comment (`# ...` in a Python triple-quoted string, `// ...` in a template literal). A hunk that shows one is not read as comment-only.
 */
const MULTILINE_STRING = /"""|'''|`|<<|[:-]\s*[|>][-+0-9]*\s*(?:#.*)?$/u;
/** A character of a name or a number (an identifier, a keyword, a literal). */
const WORD_CHARACTER = /[\p{L}\p{N}_$]/u;
/**
 * A brace-language code line with the whitespace that cannot change its meaning taken out: its ends, and a space between a name and a symbol (`a + b` is `a+b`). A space between two names or two symbols stays (one space):
 * `return x` is not `returnx`, and `j + ++k` is not `j++ + k`.
 */
function squeezed(text: string): string {
  return text.trim().replace(/\s+/gu, (space: string, at: number, whole: string) => (WORD_CHARACTER.test(whole[at - 1] ?? "") === WORD_CHARACTER.test(whole[at + space.length] ?? "") ? " " : ""));
}
/** A `#` line of a hash language that is code: a shebang, or a PHP attribute (`#[...]`). */
const HASH_CODE_LINE = /^#(?:!|\[)/u;

interface CommentStyle { slash: boolean; hash: boolean; dash: boolean }

function commentStyleOf(path: string): CommentStyle | undefined {
  const extension = path.toLowerCase().split(".").at(-1) ?? "";
  const style = { slash: SLASH_COMMENT_EXTENSIONS.has(extension), hash: HASH_COMMENT_EXTENSIONS.has(extension), dash: DASH_COMMENT_EXTENSIONS.has(extension) };
  return style.slash || style.hash || style.dash ? style : undefined;
}

/**
 * Reads one line of a file, given whether a block comment is open before it: whether the whole line is blank or comment, and whether a block comment is open after it. A block comment opens only where a line STARTS with
 * the block-comment opener (the same characters inside code or a string, as in a glob, open nothing), and a line that has code after the block comment's closer is code.
 */
function readCommentLine(style: CommentStyle, text: string, inBlock: boolean): { comment: boolean; inBlock: boolean } {
  const trimmed = text.trim();
  if (trimmed === "") return { comment: true, inBlock };
  const skipped = style.slash ? skipBlockComments(trimmed, inBlock) : { rest: trimmed, inBlock: false };
  if (skipped.inBlock || skipped.rest === "") return { comment: true, inBlock: skipped.inBlock };
  const { rest } = skipped;
  return { comment: (style.slash && rest.startsWith("//")) || (style.hash && rest.startsWith("#") && !HASH_CODE_LINE.test(rest)) || (style.dash && rest.startsWith("--")), inBlock: false };
}

/** What is left of a line after the block comments it starts with (or the one still open from the line before), and whether one is still open at its end. */
function skipBlockComments(text: string, inBlock: boolean): { rest: string; inBlock: boolean } {
  let rest = text;
  let open = inBlock;
  while (open || rest.startsWith("/*")) {
    const end = rest.indexOf("*/", open ? 0 : 2);
    if (end < 0) return { rest: "", inBlock: true };
    rest = rest.slice(end + 2).trim();
    open = false;
  }
  return { rest, inBlock: false };
}

/** The code (not blank, not comment) a hunk adds and takes out, line by line in order. */
interface CodeHunk { added: string[]; removed: string[] }
/** `known`: the language's comments are known and nothing so far says the comment structure changed around code. `oldBlock` and `newBlock`: whether a block comment is open in the old and the new file at the line being read. */
interface CodeLines { style: CommentStyle | undefined; known: boolean; hunks: CodeHunk[]; oldBlock: boolean; newBlock: boolean }

function codeLinesOf(all: Map<ChangedFileEntry, CodeLines>, file: ChangedFileEntry): CodeLines {
  let here = all.get(file);
  if (here === undefined) { const style = commentStyleOf(file.path); here = { style, known: style !== undefined, hunks: [], oldBlock: false, newBlock: false }; all.set(file, here); }
  return here;
}

/** A hunk ends where the next starts or the file ends: a block comment left open in only one of the two versions means a change of the comment structure around code (code commented out or back in), which is not read as a comment change. */
function endHunk(lines: CodeLines): void {
  if (lines.oldBlock !== lines.newBlock) lines.known = false;
  lines.oldBlock = false;
  lines.newBlock = false;
}

/** A new hunk of the file's patch starts. */
function startHunk(all: Map<ChangedFileEntry, CodeLines>, file: ChangedFileEntry): void {
  const here = codeLinesOf(all, file);
  endHunk(here);
  here.hunks.push({ added: [], removed: [] });
}

/** Notes a context line (unchanged): it moves the block-comment state of both versions; a line of code that a block comment covers in only one of them has been commented out or back in. */
function noteContextLine(all: Map<ChangedFileEntry, CodeLines>, file: ChangedFileEntry, line: string): void {
  const here = codeLinesOf(all, file);
  if (here.style === undefined) return;
  const text = line.slice(1);
  if (here.oldBlock !== here.newBlock && text.trim() !== "") here.known = false;
  const read = readCommentLine(here.style, text, here.newBlock);
  here.oldBlock = readCommentLine(here.style, text, here.oldBlock).inBlock;
  here.newBlock = read.inBlock;
  if (!read.comment && MULTILINE_STRING.test(text)) here.known = false;
}

/**
 * Notes one added or removed hunk line. A blank or comment line is nothing; a code line is kept, trimmed of the whitespace its language does not read (in a brace language all of it on a line with no quote, only the ends on a line with one; elsewhere only the end of the line), so a
 * line that only moves whitespace nets to nothing, while a line whose indentation means something (Python, YAML) or whose inside whitespace may sit in a string is a change.
 */
function noteCodeLine(all: Map<ChangedFileEntry, CodeLines>, file: ChangedFileEntry, line: string): void {
  const here = codeLinesOf(all, file);
  if (here.style === undefined) return;
  if (here.hunks.length === 0) here.hunks.push({ added: [], removed: [] });
  const added = line.startsWith("+");
  const text = line.slice(1);
  const read = readCommentLine(here.style, text, added ? here.newBlock : here.oldBlock);
  if (added) here.newBlock = read.inBlock; else here.oldBlock = read.inBlock;
  if (read.comment) return;
  if (MULTILINE_STRING.test(text)) here.known = false;
  const hunk = here.hunks.at(-1)!;
  (added ? hunk.added : hunk.removed).push(here.style.slash ? (QUOTE.test(text) ? text.trim() : squeezed(text)) : text.trimEnd());
}

/** Reads one line of a hunk for the comment-only rule: added and removed lines are code or comment, a context line moves the block-comment state. */
function noteCommentLine(all: Map<ChangedFileEntry, CodeLines>, file: ChangedFileEntry, line: string): void {
  if (line.startsWith("+") || line.startsWith("-")) noteCodeLine(all, file, line);
  else if (line.startsWith(" ")) noteContextLine(all, file, line);
}

/** Marks a file whose whole patch only adds, removes or moves comments and whitespace: what it changes is not behaviour. In every hunk, the code lines it adds are exactly the code lines it takes out, in the same order. */
function markCommentsOnly(file: ChangedFileEntry, lines: CodeLines | undefined): void {
  if (lines === undefined || file.added === undefined || file.removed === undefined) return;
  endHunk(lines);
  if (!lines.known) return;
  if (lines.hunks.every((hunk) => hunk.added.length === hunk.removed.length && hunk.added.every((entry, index) => entry === hunk.removed[index]))) file.commentsOnly = true;
}

/** A line of package.json that sets a `test` script (`test`, `test:unit`, ...), added or removed. */
const TEST_SCRIPT_LINE = /^[+-]\s*"test(?::[\w:.-]+)?"\s*:/u;
/** TE-B3: a line of package.json that sets another script CI runs (`pretest`, `posttest`, `ci`, `coverage`, `verify`, `check`, ...), added or removed: a flag, never the fix-mode high rule of the `test` script. */
const CI_SCRIPT_LINE = /^[+-]\s*"(?:(?:pre|post)test|ci|coverage|verify|check)(?::[\w:.-]+)?"\s*:/u;

/**
 * An added or removed line that declares a route or a response model: a decorator or registration in the common web frameworks (FastAPI and Flask, Express and its kin, Nest, Spring, Go's routers).
 * A handler whose body alone changes does not match; the route's own line is what says the public API is touched.
 */
const API_ROUTE_LINE = new RegExp([
  String.raw`^[+-]\s*@\w+(?:\.\w+)*\.(?:get|post|put|patch|delete|head|options|route|api_route|websocket)\s*\(`,
  String.raw`^[+-]\s*@(?:Get|Post|Put|Patch|Delete|Head|Options|All)\s*\(`,
  String.raw`^[+-]\s*@(?:Get|Post|Put|Patch|Delete|Request)Mapping\b`,
  String.raw`^[+-]\s*(?:\w+\.)*(?:app|router|api|server|routes|fastify|express|route)\.(?:get|post|put|patch|delete|head|options|all)\s*\(\s*['"\x60/]`,
  String.raw`^[+-].*\b(?:response_model|response_class)\s*=`,
  String.raw`^[+-]\s*\w+\.(?:GET|POST|PUT|PATCH|DELETE|HandleFunc|Handle)\(\s*"`,
].join("|"), "u");
/** A file that defines what a response looks like: a schema, serializer or DTO file or folder, an OpenAPI or Swagger document, a protobuf or GraphQL file. Tests of them are not. */
const API_SCHEMA_PATH = /(?:(?:^|\/)(?:schemas?|serializers?|dtos?)(?:\/|\.[a-z]+$)|(?:^|\/)[\w.-]*\.(?:schema|dto)\.[a-z]+$|(?:^|\/)(?:openapi|swagger)[\w.-]*\.(?:ya?ml|json)$|\.(?:proto|graphql|gql)$)/u;

/** The two names in a `diff --git` line (without its `a/` and `b/`), quoted or not; undefined when the line is not in a shape Git writes. */
function headerNames(rest: string): { from: string; to: string } | undefined {
  const strip = (name: string, prefix: "a/" | "b/") => (name.startsWith(prefix) ? name.slice(2) : undefined);
  let from: string | undefined;
  let to: string | undefined;
  if (rest.startsWith('"')) {
    const close = /^"(?:[^"\\]|\\.)*"/u.exec(rest)?.[0];
    if (close === undefined) return undefined;
    from = strip(unquoteGitPath(close), "a/");
    to = strip(unquoteGitPath(rest.slice(close.length).trim()), "b/");
  } else {
    const quotedTo = / ("b\/(?:[^"\\]|\\.)*")$/u.exec(rest);
    if (quotedTo !== null) {
      from = strip(rest.slice(0, quotedTo.index), "a/");
      to = strip(unquoteGitPath(quotedTo[1]!), "b/");
    } else {
      const plain = /^a\/(.+) b\/(.+)$/u.exec(rest);
      from = plain?.[1];
      to = plain?.[2];
    }
  }
  return from === undefined || to === undefined ? undefined : { from, to };
}

/** N4: per path, what the diff ADDS to that file that reads as a way to skip sign-in outside the tests (contracts: one judge for this reader, the build step and the worker's push check; the shared test-path rule). */
function loginBypassMarks(text: string): Map<string, LoginBypassKind[]> {
  const marks = new Map<string, LoginBypassKind[]>();
  for (const found of findLoginBypasses(text, isTestPath)) marks.set(found.path, [...(marks.get(found.path) ?? []), found.kind]);
  return marks;
}
const loginBypassOf = (marks: ReadonlyMap<string, LoginBypassKind[]>, path: string): { loginBypass?: LoginBypassKind[] } => (marks.has(path) ? { loginBypass: marks.get(path)! } : {});

/** A test file the change deletes or moves out of the test paths (`gone`: `testFileDeleted`, Fable 1213B P1-1), or one that loses more lines than it gains: `testsRemoved` (Plan 6 Task 16). */
function markRemovedTests(file: ChangedFileEntry, gone: boolean): void {
  if (gone) file.testFileDeleted = true;
  if (gone || (file.removed ?? 0) > (file.added ?? 0)) file.testsRemoved = true;
}

/**
 * The files of a `workspace.diff` artifact: per repository a `## <name>` section with `### status` and `### diff`. Lines are counted only inside hunks. A file has no count when the diff gave no hunk for it
 * (a new file that Git does not track yet, a binary patch, a mode or name change alone). `complete` is false when the diff says it is cut, when its base is gone, or when it names as many files as are kept.
 */
/**
 * X3 Rust: remembers a Rust source file that adds a line opening a test (`#[test]`, `#[tokio::test]`, `#[rstest]`, `#[test_case(..)]`, `#[cfg(test)]`, alone or before code on the same line, as `#[cfg(test)] mod tests {`). It is the worker's own rule
 * (`rustLineOpensTest`, `@agentx/contracts`): a comment or a string that mentions an attribute is not one, and neither is a line inside a block comment the diff's lines open (`inComment`, kept per hunk by the caller).
 */
function noteInlineTest(found: Set<ChangedFileEntry>, file: ChangedFileEntry, line: string, inComment: boolean): void {
  if (file.path.endsWith(".rs") && line.startsWith("+") && rustLineOpensTest(line.slice(1), inComment)) found.add(file);
}

/** X3 Rust: a source file (not a test path) that adds tests beside its code counts as a test added. */
/** DEEP-CHECK-1220 Issue 2: whether the file is new or deleted, from the diff's own mode lines (or Git's untracked list) only. A rename is neither: its old name was there. */
function markAddedOrDeleted(file: ChangedFileEntry, created: ReadonlySet<ChangedFileEntry>, deleted: ReadonlySet<ChangedFileEntry>): void {
  if (created.has(file) && file.renamedFrom === undefined) file.fileAdded = true;
  if (deleted.has(file)) file.fileDeleted = true;
}

function markInlineTests(file: ChangedFileEntry, found: ReadonlySet<ChangedFileEntry>): void {
  if (found.has(file) && !isTestPath(file.path)) file.inlineTestsAdded = true;
}

/** Whether a Rust block comment is open after this hunk line (added or context lines are shown; a removed line is not in the file): its inner lines are not code. */
function rustCommentAfter(path: string, line: string, open: boolean): boolean {
  return path.endsWith(".rs") && !line.startsWith("-") ? blockCommentAfter(line.slice(1), open) : open;
}

/**
 * What a `workspace.diff` reads as. `complete`: the list names every file and the text is whole (the risk rules and the description need both). `textComplete`: the diff text itself was not cut and its base was there, so a scan of
 * the text saw every change it shows, however many files it names (HO-12: 505 new files in a folder a coder installed into capped the LIST, not the text). `loginBypass`: the scan's findings over every path.
 */
export interface ParsedChangedFiles { files: ChangedFileEntry[]; complete: boolean; textComplete: boolean; loginBypass: LoginBypassFinding[] }

export function parseChangedFiles(text: string): ParsedChangedFiles {
  const tracked: ChangedFileEntry[] = [];
  const untracked: ChangedFileEntry[] = [];
  let repository = "";
  let section: "none" | "status" | "diff" = "none";
  let current: ChangedFileEntry | undefined;
  let inHunk = false;
  let rustComment = false;
  const deleted = new Set<ChangedFileEntry>();
  const skipped = new Set<ChangedFileEntry>();
  const testCommand = new Set<ChangedFileEntry>();
  const ciScript = new Set<ChangedFileEntry>();
  const apiRoute = new Set<ChangedFileEntry>();
  const excluded = new Set<ChangedFileEntry>();
  const inlineTests = new Set<ChangedFileEntry>();
  const created = new Set<ChangedFileEntry>();
  const definitions = new Map<ChangedFileEntry, TestDefinitions>();
  const removedOther = new Set<ChangedFileEntry>();
  const codeLines = new Map<ChangedFileEntry, CodeLines>();
  for (const line of text.split("\n")) {
    const heading = /^## (\S+)$/u.exec(line);
    if (heading !== null) {
      repository = heading[1]!;
      section = "none";
      current = undefined;
      inHunk = false;
      continue;
    }
    if (line === "### status") { section = "status"; continue; }
    if (line === "### diff") { section = "diff"; continue; }
    if (section === "status") {
      const entry = /^\?\? (.+)$/u.exec(line);
      if (entry !== null) untracked.push({ repository, path: unquoteGitPath(entry[1]!) });
      continue;
    }
    if (section !== "diff") continue;
    if (line.startsWith("diff --git ")) {
      const names = headerNames(line.slice("diff --git ".length));
      inHunk = false;
      if (names === undefined) { current = undefined; continue; }
      current = { repository, path: names.to, ...(names.from === names.to ? {} : { renamedFrom: names.from }) };
      tracked.push(current);
      continue;
    }
    if (current === undefined) continue;
    if (!inHunk && line.startsWith("deleted file mode")) deleted.add(current);
    if (!inHunk && line.startsWith("new file mode")) created.add(current);
    if (line.startsWith("@@")) {
      inHunk = true;
      current.added ??= 0;
      current.removed ??= 0;
      startHunk(codeLines, current);
      rustComment = false;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("+")) {
      current.added = (current.added ?? 0) + 1;
      if (SKIP_MARKER.test(line)) skipped.add(current);
      noteInlineTest(inlineTests, current, line, rustComment);
      if (COVERAGE_PRAGMA.test(line) || excludesTests(line, current.path)) excluded.add(current);
      noteTestDefinition(definitions, current, line);
    } else if (line.startsWith("-")) {
      current.removed = (current.removed ?? 0) + 1;
      noteRemovedLine(removedOther, current, line);
      noteTestDefinition(definitions, current, line);
    }
    noteCommentLine(codeLines, current, line);
    rustComment = rustCommentAfter(current.path, line, rustComment);
    if (TEST_SCRIPT_LINE.test(line) && (current.path === "package.json" || current.path.endsWith("/package.json"))) testCommand.add(current);
    if (CI_SCRIPT_LINE.test(line) && (current.path === "package.json" || current.path.endsWith("/package.json"))) ciScript.add(current);
    if ((line.startsWith("+") || line.startsWith("-")) && API_ROUTE_LINE.test(line)) apiRoute.add(current);
  }
  // What a change does to the tests it touches (Plan 6 Task 16): a test file deleted, moved out of the test paths, or losing more lines than it gains; a line added that skips or focuses a test; the test command changed.
  for (const file of tracked) {
    markAddedOrDeleted(file, created, deleted);
    markCommentsOnly(file, codeLines.get(file));
    if (testCommand.has(file)) file.testCommandChanged = true;
    if (ciScript.has(file)) file.ciScriptChanged = true;
    if (excluded.has(file)) file.testsExcluded = true;
    // X3 Rust: a source file that adds tests beside its code (`#[cfg(test)] mod tests`) adds tests, though its path is not a test path.
    markInlineTests(file, inlineTests);
    // The public API (task P, blind test 02): a route or response model line changed, or a schema file did (not a test of one). A file in a schema folder with no changed line is only moved or re-moded.
    if (!isTestPath(file.path) && (apiRoute.has(file) || (API_SCHEMA_PATH.test(file.path.toLowerCase()) && ((file.added ?? 0) + (file.removed ?? 0) > 0)))) file.apiShapeChanged = true;
    const wasTest = file.renamedFrom !== undefined && isTestPath(file.renamedFrom);
    if (!isTestPath(file.path) && !wasTest) continue;
    markRemovedTests(file, deleted.has(file) || (wasTest && !isTestPath(file.path)));
    if (skipped.has(file)) file.testsSkipped = true;
    markRemovedOnlyImports(file, removedOther);
    applyRemovedTestNames(file, definitions.get(file));
  }
  const known = new Set(tracked.map((file) => `${file.repository}\u0000${file.path}`));
  const all = [...tracked, ...untracked.filter((file) => !known.has(`${file.repository}\u0000${file.path}`))];
  // TE-B3: what a reviewer looks at first because it can make a test pass without fixing anything, from the path alone (so a new file Git does not track yet is flagged too). Either name of a renamed file counts.
  // A test configuration file is flagged when it is added too (a new conftest.py changes what runs); a snapshot or a fixture only when it was modified, deleted or renamed: a new one adds an expectation, it does not change one.
  const untrackedOnly = new Set(untracked.filter((file) => !known.has(`${file.repository}\u0000${file.path}`)));
  for (const file of all) {
    const names = [file.path, ...(file.renamedFrom === undefined ? [] : [file.renamedFrom])];
    const added = (created.has(file) || untrackedOnly.has(file)) && file.renamedFrom === undefined;
    markAddedOrDeleted(file, untrackedOnly, new Set());
    if (names.some(isTestConfigPath)) file.testConfigChanged = true;
    if (!added && names.some(isSnapshotPath)) file.snapshotChanged = true;
    if (!added && names.some(isFixturePath)) file.fixtureChanged = true;
  }
  const bypasses = loginBypassMarks(text);
  const examples = new Set(findLoginBypassNotes(text, isTestPath).map((note) => note.path));
  const files = all.slice(0, CHANGED_FILES_MAX).map((file) => ({
    ...file, repository: redactText(file.repository), path: redactText(file.path), ...loginBypassOf(bypasses, file.path), ...(examples.has(file.path) ? { localAuthExample: true as const } : {}),
    ...(file.renamedFrom === undefined ? {} : { renamedFrom: redactText(file.renamedFrom) }),
  }));
  const textComplete = !INCOMPLETE_NOTES.some((note) => note.test(text));
  return { files, complete: all.length < CHANGED_FILES_MAX && textComplete, textComplete, loginBypass: loginBypassFindingsOfText(bypasses) };
}

/**
 * HO-12 (alarm 2): every way to skip sign-in the diff TEXT adds, over every path it shows, not only the files the list keeps (`CHANGED_FILES_MAX`). The list is cut for the description and the risk rules; the scan is not: a bypass
 * in the 201st file is found here. Paths are redacted the way the listed files' are, so a person's release of a finding matches it.
 */
function loginBypassFindingsOfText(marks: ReadonlyMap<string, LoginBypassKind[]>): LoginBypassFinding[] {
  return [...marks].flatMap(([path, kinds]) => kinds.map((kind) => ({ path: redactText(path), kind })));
}

/** A path from the host that a one-line diff header could not carry honestly (a line break or a control character) is not listed, and the list is then not complete. */
export const plainChangedPath = (path: string): boolean => !/[\p{Cc}\p{Cf}]/u.test(path) && path.length > 0 && path.length <= 4_096;

/**
 * The files one change request changes, as the code host reports them, in the shape the risk rules read. The host's counts are kept; the flags the risk rules read from the diff (a removed or skipped test, a changed test
 * command, a route) come from the patch the host gave for the file, when it gave one. `complete` is false when the host's list was cut or a file had a path that cannot be listed.
 */
export function changedFilesFromHostFiles(repositoryId: string, files: readonly ChangeRequestFile[], listComplete: boolean): { files: ChangedFileEntry[]; complete: boolean } {
  const usable = files.filter((file) => plainChangedPath(file.path) && (file.previousPath === undefined || plainChangedPath(file.previousPath)));
  const text = [`## ${repositoryId}`, "### status", "### diff", ...usable.map((file) => {
    const from = file.previousPath ?? file.path;
    return [`diff --git a/${from} b/${file.path}`, ...(file.status === "removed" ? ["deleted file mode 100644"] : []), ...(file.status === "added" ? ["new file mode 100644"] : []), `--- a/${from}`, `+++ b/${file.path}`, ...(file.patch === undefined ? [] : [file.patch.startsWith("@@") ? file.patch : `@@ -0,0 +0,0 @@\n${file.patch}`])].join("\n");
  })].join("\n");
  const parsed = parseChangedFiles(text);
  const counts = new Map(usable.map((file) => [`${file.previousPath ?? ""}\u0000${file.path}`, file]));
  return {
    // The host's own counts replace the ones read from a patch (a file with no patch has none to read, and "unknown" is not 0).
    files: parsed.files.map((entry) => {
      const source = counts.get(`${entry.renamedFrom ?? ""}\u0000${entry.path}`);
      if (source === undefined) return entry;
      const commands = source.patch !== undefined && isCommandDocument(source.path) ? documentedCommandsOfPatch(source.patch) : [];
      return { ...withWholePatchFacts(entry, source.deletions, source.additions), added: source.additions, removed: source.deletions, ...(commands.length === 0 ? {} : { documentedCommands: commands }) };
    }),
    complete: listComplete && usable.length === files.length && parsed.complete,
  };
}

// Beta 1212: a task that adds a plain new function and its test was never Proven. On the original code the new test fails because the function is not there ("slugify is not a function", "cannot import name 'clamp'"),
// which is a failure the run could not call an assertion (a load failure never proves), so every requirement read "nothing shows it would fail". That failure IS the test showing the change is needed, but only when
// what it cannot find is code THE CHANGE ADDED. A missing package, a syntax error in a file the change did not write, or a name nobody added is some other failure and proves nothing.
//
// The two halves, both read from facts the run has: what the change's own non-test code adds (`addedCodeOf`, from the diff between the start commit's tree and the candidate's), and what a failure says is missing
// (`namesOnlyNewCode`). The failure is the change's only when it names at least one missing thing, every missing thing it names is an added one, and no other line of it is a file that does not parse or compile.
// A missing NAME counts only when it is on a line the change adds AND appears in no code file of the original commit (`absentOnBase`): a word that was already there (`map`, `config`, `json`) is missing for some other
// reason. A missing MODULE counts only when it is a code file the change created (never a word on an added line: `import requests` does not make a missing `requests` package the change's).
// When the two cannot be told apart (no diff, a language whose messages are not read here, Git cannot answer) the caller keeps the older reading (a load failure, which proves nothing).
import { basename, dirname } from "node:path";
import { isTestPath } from "./test-paths.js";
import { git } from "./original-code.js";
import { COMPILED_MISSING_NAME, COMPILED_TEST_PATH, COMPILED_UNRELATED } from "./missing-compiled-names.js";

/** A file whose added lines say nothing about code: data, documents and lock files. Their words (a dependency's name) must never stand for code the change wrote. */
const NOT_CODE = /\.(?:json|lock|md|mdx|txt|ya?ml|toml|ini|cfg|csv|svg|snap|map)$|(?:^|\/)go\.sum$/iu;
const isCodePath = (path: string): boolean => !isTestPath(path) && !COMPILED_TEST_PATH.test(path) && !NOT_CODE.test(path);
const WORD = /[A-Za-z_$][\w$]*/gu;
const WORDS_MAX = 200_000;
const LINE_MAX = 2_000;
/** The most missing names one failure check asks the original commit about; a failure naming more is not read as missing new code. */
const NAMES_ASKED_MAX = 20;

/** What the change's own code adds: every word on a line it adds to a non-test code file (`words`), and the name of each code file it creates (`files`: `slugify.js` is `slugify`; `app/__init__.py` is `app`). */
export interface AddedCode { readonly words: ReadonlySet<string>; readonly files: ReadonlySet<string> }

const stemOf = (path: string): string => {
  const name = basename(path).replace(/\.[^.]*$/u, "");
  return name === "index" || name === "__init__" ? basename(dirname(path)) : name;
};

const pathOfHeader = (line: string): string => line.slice(4).replace(/^"?b\//u, "").replace(/"$/u, "");
/** Whether the file a `+++ ` header names is code the change wrote (not removed, not a test, not data). */
const countsAsCode = (line: string): boolean => line !== "+++ /dev/null" && isCodePath(pathOfHeader(line));

/** The words of one added line, up to `WORDS_MAX` in all. */
const addWords = (words: Set<string>, line: string): void => {
  if (words.size >= WORDS_MAX) return;
  for (const word of line.slice(1, LINE_MAX).match(WORD) ?? []) words.add(word);
};

/** The added words of a unified diff (`git diff -U0` between two trees). Pure. */
export function addedCodeOf(diff: string): AddedCode {
  const words = new Set<string>();
  const files = new Set<string>();
  let counting = false;
  let created = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) { counting = false; created = false; continue; }
    if (line.startsWith("--- ")) { created = line === "--- /dev/null"; continue; }
    if (line.startsWith("+++ ")) {
      counting = countsAsCode(line);
      if (counting && created) files.add(stemOf(pathOfHeader(line)));
      continue;
    }
    if (counting && line.startsWith("+")) addWords(words, line);
  }
  return { words, files };
}

interface Repository { directory: string; startCommit: string; candidateTreeSha: string }

/** What the change added to the code of one repository (`diff-tree` of the start commit's tree against the candidate's); undefined when Git cannot say. Never throws. */
export async function addedCodeIn(repository: Repository): Promise<AddedCode | undefined> {
  try {
    return addedCodeOf(await git(repository.directory, ["diff-tree", "-r", "-p", "-U0", "--no-renames", "--no-ext-diff", "--no-textconv", `${repository.startCommit}^{tree}`, repository.candidateTreeSha], {}, false));
  } catch {
    return undefined;
  }
}

/** Whether a word is in a code file (not a test, not data) of the original commit. Git's "no match" (exit 1) is false; any other fault throws. */
async function onBase(repository: Repository, name: string): Promise<boolean> {
  let out: string;
  try {
    out = await git(repository.directory, ["grep", "-l", "-w", "-F", "-I", "-e", name, repository.startCommit, "--"], {}, false);
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return false;
    throw error;
  }
  const prefix = `${repository.startCommit}:`;
  return out.split("\n").some((line) => line !== "" && isCodePath(line.startsWith(prefix) ? line.slice(prefix.length) : line));
}

/**
 * `added` without the missing names these failures give that were already in the original code of any repository (`items.map is not a function`: `map` was there before the change, so it is missing for another reason).
 * `queried` are words a test looks up that the output does not name (see `queriedByNewTest`), asked the same way. Undefined when Git cannot answer or a failure names too many: then no failure is taken for missing new code. Never throws.
 */
export async function absentOnBase(added: AddedCode, outputs: readonly string[], repositories: readonly Repository[], queried: readonly string[] = []): Promise<AddedCode | undefined> {
  const asked = [...new Set([...outputs.flatMap((output) => missingOf(output).names), ...queried])].filter((name) => added.words.has(name));
  if (asked.length === 0) return added;
  if (asked.length > NAMES_ASKED_MAX) return undefined;
  try {
    const present = new Set<string>();
    for (const name of asked) for (const repository of repositories) if (await onBase(repository, name)) present.add(name);
    return { words: new Set([...added.words].filter((word) => !present.has(word))), files: added.files };
  } catch {
    return undefined;
  }
}

// The messages that say a name or a module is missing, one capture each. JavaScript and TypeScript (Node, Vitest, Jest, tsc), Python (unittest, pytest), Go, and the compilers of Java, Kotlin, C#, Rust, Swift and Scala (`COMPILED_MISSING_NAME`); other languages are not read here and keep the older reading.
export const MISSING_NAME: readonly RegExp[] = [
  /([A-Za-z_$][\w$]*)\)? is not a (?:function|constructor)\b/gu,
  /(?<![\w$'])([A-Za-z_$][\w$]*) is not defined\b/gu,
  /does not provide an export named '([^']+)'/gu,
  /has no exported member (?:named )?'([^']+)'/gu,
  /cannot import name '([^']+)'/gu,
  /has no attribute '([^']+)'/gu,
  /name '([^']+)' is not defined/gu,
  // Go: `undefined: Chunk`, and from an external test package (`package sliceutil_test`) `undefined: sliceutil.Chunk`, where the name is the one after the package (the package is never what is missing there).
  /\bundefined: (?:[A-Za-z_]\w*\.)?([A-Za-z_]\w*)/gu,
  // Go, a method or field: `s.Peek undefined (type *Stack has no field or method Peek)`.
  /\bundefined \(type [^)\n]{1,200} has no field or method ([A-Za-z_]\w*)/gu,
  ...COMPILED_MISSING_NAME,
];
export const MISSING_MODULE: readonly RegExp[] = [
  /Cannot find (?:module|package) '([^']+)'/gu,
  /No module named '([^']+)'/gu,
  /Failed to (?:resolve import|load url) "?([^"\s]+)/gu,
];
/**
 * A line that names no missing thing and says some other file does not parse or compile: a failure that is not about missing code. Review of #2225: with Go's `build-output` kept, a cgo or C compiler failure of another package
 * (`cgo: C compiler "gcc" not found`, `hash.c:3:10: fatal error: ...`) can sit beside a test package's `undefined:` lines; it is some other failure too.
 */
const UNRELATED = /\bSyntaxError\b|\bIndentationError\b|error TS\d{3,5}:|error\[E\d{4}\]|\.go:\d+:\d+:|no such file or directory|\bcgo: |\.(?:c|cc|cpp|cxx|h|hpp|m|s):\d+:\d+: (?:fatal )?error\b/iu;
/** A line that says a VALUE is missing (`None.json`, `undefined()`), not code: never the change's missing code, whatever name it gives. */
const MISSING_VALUE = /'NoneType' object has no attribute|\b(?:undefined|null) is not a (?:function|constructor)\b/u;

/** The name a module path ends in: `../src/slugify.js` and `app.slug` are `slugify` and `slug`. */
const moduleStemOf = (path: string): string => {
  const name = (path.split(/[\\/]/u).filter((part) => part !== "").at(-1) ?? "").replace(/\.(?:[cm]?[jt]sx?|py)$/u, "");
  return name.split(".").at(-1)!;
};

/** What a failure says is missing, line by line, and whether any line is a failure of another kind. */
function missingOf(output: string): { names: string[]; modules: string[]; unrelated: boolean } {
  const found = { names: [] as string[], modules: [] as string[], unrelated: false };
  for (const rawLine of output.split("\n")) {
    const line = rawLine.slice(0, LINE_MAX);
    const names = MISSING_NAME.flatMap((pattern) => [...line.matchAll(pattern)].map((match) => match[1]!));
    const modules = MISSING_MODULE.flatMap((pattern) => [...line.matchAll(pattern)].map((match) => moduleStemOf(match[1]!)));
    if (MISSING_VALUE.test(line) || (names.length + modules.length === 0 && (UNRELATED.test(line) || COMPILED_UNRELATED.test(line)))) found.unrelated = true;
    found.names.push(...names);
    found.modules.push(...modules);
  }
  return found;
}

/** Whether a failure's output says only that code the change added is missing (see the top of this file). `added` must already be `absentOnBase` for the same output. */
export function namesOnlyNewCode(output: string, added: AddedCode): boolean {
  const { names, modules, unrelated } = missingOf(output);
  if (unrelated || names.length + modules.length === 0) return false;
  return names.every((name) => added.words.has(name)) && modules.every((module) => added.files.has(module));
}

/** An error's own header (`TypeError: ...`, `Error [ERR_X]: ...`, pytest's `Failed: ...`): each one in a test's message must itself name the missing code. Vitest's `Serialized Error: {...}` lists the fields of the error above it and is none. */
const ERROR_HEADER = /(?<!Serialized )\b(?:\w*(?:Error|Exception)|Failed|SystemExit|KeyboardInterrupt)\b(?:\s*\[[^\]\n]{0,80}\])?\s*:/u;

/** Python's words for a second exception raised while the first was handled (or from it), and for several raised together: the missing code is then not all that failed, whatever the other exception's class is called (`Timeout`, `queue.Empty`). */
const SECOND_EXCEPTION = /During handling of the above exception|The above exception was the direct cause|\bExceptionGroup\b|\bsub-exceptions?\b/u;
/** A line that starts another error with no `Error` in its name: a cause (`Caused by: ...`, `[cause]: ...`) or a class of any other name at the start of a line (`Timeout: ...`, pytest's `E   app.NotFound: ...`). It must name the missing code too. */
const OTHER_FAILURE_LINE = /^\s*(?:Caused by|\[cause\]|\[errors\]):|^(?:E\s+)?(?:\w+\.)*[A-Z]\w*: \S/u;

/**
 * DEEP-CHECK-PROOF-DROP-1224 F1: whether ONE test's own failure message says only that code the change added is missing: `namesOnlyNewCode`, and nothing else in the message is another failure. Stricter than the whole check's reading,
 * because a message holds one test's failure and nothing around it: an assertion, or an error header (a chained exception, a cause) that names no missing thing, is some other failure. `added` must already be `absentOnBase` for this message.
 */
export function messageNamesOnlyNewCode(message: string, added: AddedCode, assertions: readonly RegExp[]): boolean {
  if (!namesOnlyNewCode(message, added) || SECOND_EXCEPTION.test(message) || assertions.some((pattern) => pattern.test(message))) return false;
  const lines = message.split("\n");
  // Only the start of a very long line is read (`missingOf`), so the rest of one could hide another failure.
  if (lines.some((line) => line.length > LINE_MAX)) return false;
  const headers = lines.filter((line) => ERROR_HEADER.test(line));
  const namesMissing = (line: string): boolean => { const { names, modules } = missingOf(line); return names.length + modules.length > 0; };
  if (![...headers, ...lines.filter((line) => OTHER_FAILURE_LINE.test(line))].every(namesMissing)) return false;
  // The missing code must be what was RAISED, not words in the test's source that a report prints beside the failure: pytest's own `E ` lines, else the first line or an error header.
  const raised = lines.filter((line) => /^E\s/u.test(line));
  return (raised.length > 0 ? raised : [...lines.filter((line) => line.trim() !== "").slice(0, 1), ...headers]).some(namesMissing);
}

// A new test's lookup that finds nothing (`document.querySelector(".badge").textContent`) fails on the original code with V8's "Cannot read properties of undefined (reading 'textContent')". That is a missing VALUE, which the rules above never
// take for missing new code (it can come from unrelated breakage), so it proves the change only when all of this holds: the output holds no other kind of error, EVERY such error is thrown from a line of a changed test file (the
// first stack frame), and the lookup on or just above that line uses a word the change added and the original code did not have (`absentOnBase`, asked with these words). The test's text is the candidate's.
const READ_OF_MISSING = /Cannot read propert(?:y|ies) of (?:undefined|null) \(reading '[^'\n]{1,60}'\)/u;
/** A stack frame: `at fn (path:line:col)`, `at path:line:col`, Node's TAP `fn (path:line:col)` or a reporter's `❯ path:line:col`. */
const FRAME = /^\s*(?:(?:at|❯)\s+)?(?:[^()\n]*\()?([^\s()]+?):(\d+):\d+\)?\s*$/u;
/** The line of the lookup and this many lines above it (the element is often found one statement earlier). */
const LOOKUP_LINES_ABOVE = 3;
const FRAME_LINES_MAX = 12;
const LITERAL = /(["'`])((?:\\.|(?!\1)[^\\\n]){1,200}?)\1/gu;
/** A test's declaration (`it("shows the badge", …)`): its title, and any line above it (another test), says nothing about the lookup. */
const TEST_DECLARATION = /^\s*(?:it|test|describe|context|suite|specify)(?:\.\w+)*\s*\(/u;
/** A comment line, and a comment after code: its words are not what the test looks up. */
const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*|#)/u;
const TRAILING_COMMENT = /\s\/\/.*$|\/\*.*?\*\//gu;

/**
 * The words in the string literals on the failing line of a test (`frame`: its file and line) and the lines just above it inside the same test (never a comment, and never the test's title or a line above it); undefined when that
 * file is not one of the changed tests.
 */
function lookupWords(frame: RegExpExecArray, tests: ReadonlyMap<string, string>): string[] | undefined {
  const file = [...tests.keys()].find((path) => frame[1]!.endsWith(`/${path}`) || frame[1] === path);
  if (file === undefined) return undefined;
  const at = Number(frame[2]);
  const window = tests.get(file)!.split("\n").slice(Math.max(0, at - 1 - LOOKUP_LINES_ABOVE), at).map((text) => text.slice(0, LINE_MAX));
  const kept: string[] = [];
  for (const [offset, text] of window.reverse().entries()) {
    if (TEST_DECLARATION.test(text)) {
      // A one-line test (`it("t", () => find(".x").y)`): only its body, after the arrow, is the lookup.
      const body = offset === 0 ? text.indexOf("=>") : -1;
      if (body >= 0) kept.push(text.slice(body + 2));
      break;
    }
    if (!COMMENT_LINE.test(text)) kept.push(text.replace(TRAILING_COMMENT, ""));
  }
  return kept.flatMap((text) => [...text.matchAll(LITERAL)].flatMap((literal) => literal[2]!.match(WORD) ?? [])).filter((word) => word.length >= 3);
}

/**
 * The words in the string literals of the lookup (on and just above the failing line of the test) for each such error, or undefined when the output is not only that error thrown from changed test files (`tests`: path to the
 * candidate's text). The caller keeps only words the change added (`absentOnBase`); with none of them the failure stays "unrecognized".
 */
export function queriedByNewTest(output: string, tests: ReadonlyMap<string, string>): string[] | undefined {
  const lines = output.split("\n").map((line) => line.slice(0, LINE_MAX));
  const words = new Set<string>();
  let errors = 0;
  for (const [index, line] of lines.entries()) {
    if (!READ_OF_MISSING.test(line)) {
      if (/\b[A-Za-z]*Error\b/u.test(line) && !/^\s*name: 'TypeError',?$/u.test(line)) return undefined;
      continue;
    }
    errors += 1;
    const frame = lines.slice(index + 1, index + 1 + FRAME_LINES_MAX).map((next) => FRAME.exec(next)).find((found) => found !== null);
    const found = frame === undefined || frame === null ? undefined : lookupWords(frame, tests);
    if (found === undefined) return undefined;
    for (const word of found) words.add(word);
  }
  return errors === 0 ? undefined : [...words];
}

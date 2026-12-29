// Which kept tests come first (a requirement to KEEP behaviour is judged on tests that passed before and after the change). A repository can have hundreds; the worker keeps `TEST_PROOF_CONTROL_IDS_MAX` of them and the reviewer
// is shown fewer, so what comes first is what is judged. Report order put every test of the first big file there and none of the changed code's own. The order here, used before BOTH cuts:
//   1. tests the plan links to a requirement, a few from each link in turn;
//   2. tests related to the changed code: their file (or their own name) names a definition the change touched, then files that only import the changed file;
//   3. a spread: one test from every file in turn.
// Related rests on text that is really there, in any language: a definition's name used as a whole word, or an import line that names the changed file. With nothing known, only the spread applies. No file or link takes more than
// its share before the others had their turn. Order only: no test is added, dropped or judged here, and every caller keeps its own cap. Pure and deterministic, browser-safe.
import { testMatchesLink } from "./test-requirement-proof.js";

/** The changed code as the ordering reads it. */
export interface ChangedCode {
  /** The definitions the change touched, by name, with how much each says: an outer one (a class, a top-level function) says more than one inside it. */
  names: ReadonlyMap<string, number>;
  /** The changed files that are not tests. */
  paths: readonly string[];
}

const LINE_MAX = 400;
const NAMES_MAX = 60;
const MODIFIERS = String.raw`(?:(?:export|default|public|private|protected|internal|static|abstract|final|sealed|open|override|async|pub(?:\([^)]*\))?|unsafe|inline|data|partial|suspend|virtual|extern|declare|readonly)\s+)*`;
const DEFINITION = new RegExp(String.raw`^\s*${MODIFIERS}(?:class|def|function\*?|func|fun|fn|struct|enum|trait|impl(?:<[^>]*>)?|interface|type|object|record|module|namespace|protocol|extension)\s+(?:\([^)]*\)\s*)?(?:self\.)?([A-Za-z_$][\w$]*)`, "u");
/** A name given a value at the top level (`export const parse = ...`); inside a function it is only a local. */
const TOP_LEVEL_VALUE = new RegExp(String.raw`^${MODIFIERS}(?:const|let|var|val|static)\s+([A-Za-z_$][\w$]*)`, "u");
/** The type a Go method belongs to, and the type a Rust `impl Trait for Type` is about. */
const OWNER_TYPE = /^\s*func\s*\(\s*(?:\w+\s+)?\*?([A-Za-z_]\w*)|^\s*impl\b.*\bfor\s+([A-Za-z_]\w*)/u;
/** A method with no keyword (`public int size() {`, `get(key) {`). */
const METHOD = /^\s+(?:[\w$<>[\],.?@]+\s+)*([A-Za-z_$][\w$]*)\s*\(/u;
const NOT_A_METHOD = new Set(["if", "for", "while", "switch", "catch", "return", "function", "constructor", "with", "using", "synchronized", "match"]);
/** A language's own protocol names (`__init__`): every test file may use them, so they say nothing. */
const PROTOCOL_NAME = /^__\w+__$/u;

const indentOf = (line: string): number => line.length - line.trimStart().length;

/** The names a line defines (none for any other line). */
function definedBy(line: string): string[] {
  if (line.length > LINE_MAX) return [];
  const owner = OWNER_TYPE.exec(line);
  const method = line.trimEnd().endsWith("{") ? METHOD.exec(line)?.[1] : undefined;
  const name = DEFINITION.exec(line)?.[1] ?? TOP_LEVEL_VALUE.exec(line)?.[1] ?? (method === undefined || NOT_A_METHOD.has(method) ? undefined : method);
  return [owner?.[1] ?? owner?.[2], name].filter((found): found is string => found !== undefined && found.length > 1 && !PROTOCOL_NAME.test(found));
}

/** The definitions around the current line, outermost first. */
class Enclosing {
  private open: Array<{ indent: number; names: string[] }> = [];
  restart(line: string): void { this.open = []; this.enter(line); }
  enter(line: string): void {
    if (line.trim() === "") return;
    const indent = indentOf(line);
    // A lone opening brace or the end of a long parameter list belongs to the definition above it.
    if (!/^\s*[{)\]]/u.test(line)) this.open = this.open.filter((entry) => entry.indent < indent);
    const names = definedBy(line);
    if (names.length > 0) this.open.push({ indent, names });
  }
  note(into: Map<string, number>): void {
    this.open.forEach((entry, depth) => { for (const name of entry.names) into.set(name, Math.max(into.get(name) ?? 0, depth === 0 ? 1 : 0.25)); });
  }
}

/** One file's patch: every added or removed line notes the definitions it is in (the hunk's own heading names the one the hunk starts in). */
function noteNamesOf(patch: string, into: Map<string, number>): void {
  const around = new Enclosing();
  let inHunk = false;
  for (const line of patch.split("\n")) {
    const heading = /^@@ [^@]*@@ ?(.*)$/u.exec(line);
    if (heading !== null) { inHunk = true; around.restart(heading[1]!); continue; }
    if (line.startsWith("diff --git ")) inHunk = false;
    if (!inHunk || !/^[ +-]/u.test(line)) continue;
    const text = line.slice(1);
    around.enter(text);
    if (line[0] !== " " && text.trim() !== "") around.note(into);
  }
}

/** File names that stand for their folder. */
const FOLDER_FILE = new Set(["index", "__init__", "mod", "lib", "main", "init"]);
/** The word an import names a file by: its name without the extension, or its folder's for `index.ts`, `__init__.py` and a Go package. */
function moduleWordOf(path: string): string | undefined {
  const parts = path.split("/");
  const stem = parts.at(-1)!.replace(/\.[^.]+$/u, "");
  const word = FOLDER_FILE.has(stem) || path.endsWith(".go") ? parts.at(-2) : stem;
  return word === undefined || word === "" || word === "src" ? undefined : word;
}

/** The changed code from the patches of the change's files that are not tests (a unified diff each; a host that gives no patch leaves the path alone). */
export function changedCodeOf(files: ReadonlyArray<{ path: string; patch?: string | undefined }>): ChangedCode {
  const names = new Map<string, number>();
  for (const file of files) {
    if (file.patch !== undefined) noteNamesOf(file.patch, names);
    // A file named like a type (`Calc.java`, `TtlCache.tsx`) holds that type: tests use the name, often with no import.
    const stem = moduleWordOf(file.path);
    if (stem !== undefined && /^[A-Z]\w+$/u.test(stem)) names.set(stem, 1);
  }
  const kept = [...names].sort((left, right) => right[1] - left[1]).slice(0, NAMES_MAX);
  return { names: new Map(kept), paths: files.map((file) => file.path) };
}

const IMPORTING = /\b(?:import|from|require|require_relative|use|using|include|load|mock)\b|^\s*(?:[\w.]+\s+)?"[^"]+"\s*$/u;
const WORD = /[A-Za-z_$][\w$]*/gu;

/** Whether a test file's text names a changed file: its path, or an import line with its module's word; a Go test names nothing of its own package, which is its folder. */
function namesFile(path: string | undefined, text: string, imported: ReadonlySet<string>, changed: string): boolean {
  if (path !== undefined && changed.endsWith(".go") && path.endsWith(".go") && folderOf(path) === folderOf(changed)) return true;
  const word = moduleWordOf(changed);
  return (word !== undefined && imported.has(word)) || text.includes(changed);
}
const folderOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf("/")));

const wordsOf = (text: string): Set<string> => new Set(text.match(WORD) ?? []);
/** The words of a file's import lines, a dashed file name (`ttl-cache`) whole beside its parts. */
const importedWordsOf = (text: string): Set<string> => new Set(text.split("\n").filter((line) => line.length <= LINE_MAX && IMPORTING.test(line)).flatMap((line) => [...(line.match(WORD) ?? []), ...(line.match(/[\w$-]+/gu) ?? [])]));

/** Whether a test's own id names a changed definition: as a word, or inside a longer one (`TestTTLCache`) when it is long enough to mean it. */
function idNames(id: string, name: string): boolean {
  return name.length >= 4 ? id.toLowerCase().includes(name.toLowerCase()) : wordsOf(id).has(name);
}

/** Where a test is: the file the caller found for it, with that file's text when it could be read. */
export interface KeptTestPlace { file: string; path?: string | undefined; text?: string | undefined }

export interface KeptTestOrderInput {
  tests: readonly string[];
  /** The plan's links to the tests of a requirement, the most important first. */
  links?: readonly string[] | undefined;
  /** Undefined: what changed is not known. */
  changed?: ChangedCode | undefined;
  /** Absent: a test is in the file (class, package) its id starts with, and no text is known. */
  placeOf?: ((test: string) => KeptTestPlace) | undefined;
  /** How many the caller keeps: what no single file or link may take alone. */
  limit: number;
}

/** The most tests one link or one related file gives before the others had their turn: half of what is kept, and never more than one review is shown. */
const shareOf = (limit: number): number => Math.min(20, Math.max(1, Math.ceil(limit / 2)));
/** The same for a file that is tied to the changed code: the larger part of what is kept, so the rest is there but never crowds it out. */
const relatedShareOf = (limit: number): number => Math.min(20, Math.max(1, Math.ceil((limit * 3) / 4)));
/** How many a link or a related file gives in one turn: enough of one file to judge it by. */
const TURN = 5;

/** The place an id names by itself. */
export const placeInId = (test: string): KeptTestPlace => { const at = test.indexOf("::"); return { file: at < 0 ? "" : test.slice(0, at) }; };

/** Takes from the groups in turn, `turn` tests at a time and at most `share` of each, what is not taken yet. */
function takeInTurn(groups: ReadonlyArray<readonly string[]>, taken: Set<string>, turn: number, share: number): void {
  const longest = Math.min(share, Math.max(0, ...groups.map((group) => group.length)));
  const left = groups.map((group) => group.filter((test) => !taken.has(test)).slice(0, share));
  for (let from = 0; from < longest; from += turn) for (const group of left) for (const test of group.slice(from, Math.min(share, from + turn))) taken.add(test);
}

interface FileGroup { tests: string[]; score: number; imports: boolean }

/** The tests by file, each with what ties the file to the changed code. A definition few of the files name says more than one they all name. */
function groupsOf(tests: readonly string[], changed: ChangedCode, placeOf: (test: string) => KeptTestPlace): FileGroup[] {
  const files = new Map<string, { place: KeptTestPlace; tests: string[] }>();
  for (const test of tests) {
    const place = placeOf(test);
    const file = files.get(place.file) ?? { place, tests: [] };
    file.tests.push(test);
    files.set(place.file, file);
  }
  const names = [...changed.names];
  const read = [...files.values()].map(({ place, tests: own }) => {
    const words = place.text === undefined ? new Set<string>() : wordsOf(place.text);
    const named = new Set(names.map(([name]) => name).filter((name) => words.has(name) || own.some((test) => idNames(test, name))));
    const imported = place.text === undefined ? new Set<string>() : importedWordsOf(place.text);
    return { tests: own, named, imports: place.text !== undefined && changed.paths.some((path) => namesFile(place.path, place.text!, imported, path)) };
  });
  const spreadOf = new Map(names.map(([name]) => [name, read.filter((file) => file.named.has(name)).length]));
  return read.map((file) => ({
    // Of one file, the tests that say the changed definition in their own name come first.
    tests: [...file.tests.filter((test) => names.some(([name]) => idNames(test, name))), ...file.tests.filter((test) => !names.some(([name]) => idNames(test, name)))],
    score: names.reduce((sum, [name, weight]) => sum + (file.named.has(name) ? weight / spreadOf.get(name)! : 0), 0),
    imports: file.imports,
  }));
}

/** The kept tests, each once, in the order they should be kept and shown (see the head of this file). */
export function orderKeptTests(input: KeptTestOrderInput): string[] {
  const tests = [...new Set(input.tests)];
  const taken = new Set<string>();
  const share = shareOf(input.limit);
  const linked = (input.links ?? []).map((link) => tests.filter((test) => testMatchesLink(test, link)));
  // One of every link first: many links to whole files must not leave the last ones with none in the list.
  takeInTurn(linked, taken, 1, 1);
  takeInTurn(linked, taken, TURN, share);
  const groups = groupsOf(tests, input.changed ?? { names: new Map(), paths: [] }, input.placeOf ?? placeInId);
  const related = groups.filter((group) => group.score > 0).sort((left, right) => right.score - left.score || Number(right.imports) - Number(left.imports));
  takeInTurn(related.map((group) => group.tests), taken, TURN, relatedShareOf(input.limit));
  takeInTurn(groups.filter((group) => group.score === 0 && group.imports).map((group) => group.tests), taken, TURN, relatedShareOf(input.limit));
  takeInTurn(groups.map((group) => group.tests), taken, 1, tests.length);
  return [...taken];
}

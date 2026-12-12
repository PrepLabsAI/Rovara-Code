// Beta 1212: a task that adds a plain new function and its test was never Proven. On the original code the new test fails because the function is not there ("slugify is not a function", "cannot import name 'clamp'"),
// which is a failure the run could not call an assertion (a load failure never proves), so every requirement read "nothing shows it would fail". That failure IS the test showing the change is needed, but only when
// what it cannot find is code THE CHANGE ADDED. A missing package, a syntax error in a file the change did not write, or a name nobody added is some other failure and proves nothing.
//
// The two halves, both read from facts the run has: the names the change's own non-test code adds (`addedCodeOf`, from the diff between the start commit's tree and the candidate's), and the names a failure says are missing
// (`namesOnlyNewCode`). The failure is the change's only when it names at least one missing thing, every missing thing it names is an added one, and no other line of it is a file that does not parse or compile.
// When the two cannot be told apart (no diff, a language whose messages are not read here) the caller keeps the older reading (a load failure, which proves nothing).
import { basename, dirname } from "node:path";
import { isTestPath } from "./test-paths.js";
import { git } from "./original-code.js";

/** A file whose added lines say nothing about code: data, documents and lock files. Their words (a dependency's name) must never stand for code the change wrote. */
const NOT_CODE = /\.(?:json|lock|md|mdx|txt|ya?ml|toml|ini|cfg|csv|svg|snap|map)$|(?:^|\/)go\.sum$/iu;
const WORD = /[A-Za-z_$][\w$]*/gu;
const WORDS_MAX = 200_000;
const LINE_MAX = 2_000;

/** What the change's own code adds: every word on a line it adds to a non-test code file, and the name of each code file it creates (`slugify.js` adds `slugify`; `app/__init__.py` adds `app`). */
export type AddedCode = ReadonlySet<string>;

const stemOf = (path: string): string => {
  const name = basename(path).replace(/\.[^.]*$/u, "");
  return name === "index" || name === "__init__" ? basename(dirname(path)) : name;
};

/** The added words of a unified diff (`git diff -U0` between two trees). Pure. */
export function addedCodeOf(diff: string): AddedCode {
  const words = new Set<string>();
  let counting = false;
  let created = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) { counting = false; created = false; continue; }
    if (line.startsWith("--- ")) { created = line === "--- /dev/null"; continue; }
    if (line.startsWith("+++ ")) {
      const path = line.slice(4).replace(/^"?b\//u, "").replace(/"$/u, "");
      counting = line !== "+++ /dev/null" && !isTestPath(path) && !NOT_CODE.test(path);
      if (counting && created) words.add(stemOf(path));
      continue;
    }
    if (!counting || !line.startsWith("+") || words.size >= WORDS_MAX) continue;
    for (const word of line.slice(1, LINE_MAX).match(WORD) ?? []) words.add(word);
  }
  return words;
}

/** What the change added to the code of one repository (`diff-tree` of the start commit's tree against the candidate's); undefined when Git cannot say. Never throws. */
export async function addedCodeIn(repository: { directory: string; startCommit: string; candidateTreeSha: string }): Promise<AddedCode | undefined> {
  try {
    return addedCodeOf(await git(repository.directory, ["diff-tree", "-r", "-p", "-U0", "--no-renames", "--no-ext-diff", "--no-textconv", `${repository.startCommit}^{tree}`, repository.candidateTreeSha], {}, false));
  } catch {
    return undefined;
  }
}

// The messages that say a name or a module is missing, one capture each. JavaScript and TypeScript (Node, Vitest, Jest, tsc), Python (unittest, pytest) and Go; other languages are not read here and keep the older reading.
const MISSING_NAME: readonly RegExp[] = [
  /([A-Za-z_$][\w$]*)\)? is not a (?:function|constructor)\b/gu,
  /(?<![\w$'])([A-Za-z_$][\w$]*) is not defined\b/gu,
  /does not provide an export named '([^']+)'/gu,
  /has no exported member (?:named )?'([^']+)'/gu,
  /cannot import name '([^']+)'/gu,
  /has no attribute '([^']+)'/gu,
  /name '([^']+)' is not defined/gu,
  /\bundefined: ([A-Za-z_]\w*)/gu,
];
const MISSING_MODULE: readonly RegExp[] = [
  /Cannot find module '([^']+)'/gu,
  /No module named '([^']+)'/gu,
  /Failed to (?:resolve import|load url) "?([^"\s]+)/gu,
];
/** A line that says some other file does not parse or compile: a failure that is not about missing code. */
const UNRELATED = /\bSyntaxError\b|\bIndentationError\b|error TS\d{3,5}:|error\[E\d{4}\]|\.go:\d+:\d+:|no such file or directory/iu;

/** The name a module path ends in: `../src/slugify.js` and `app.slug` are `slugify` and `slug`. */
const moduleStemOf = (path: string): string => {
  const name = (path.split(/[\\/]/u).filter((part) => part !== "").at(-1) ?? "").replace(/\.(?:[cm]?[jt]sx?|py)$/u, "");
  return name.split(".").at(-1)!;
};

/** Whether a failure's output says only that code the change added is missing (see the top of this file). */
export function namesOnlyNewCode(output: string, added: AddedCode): boolean {
  let named = false;
  for (const rawLine of output.split("\n")) {
    const line = rawLine.slice(0, LINE_MAX);
    const names = MISSING_NAME.flatMap((pattern) => [...line.matchAll(pattern)].map((match) => match[1]!));
    const modules = MISSING_MODULE.flatMap((pattern) => [...line.matchAll(pattern)].map((match) => moduleStemOf(match[1]!)));
    if (names.length + modules.length === 0) {
      if (UNRELATED.test(line)) return false;
      continue;
    }
    if (![...names, ...modules].every((name) => added.has(name))) return false;
    named = true;
  }
  return named;
}

// What the test reviewer is shown beside the diff (complete retest 1214, fix 4). The reviewer saw only the patch of the test files (`test-review-run.ts` testDiff), so it judged a test against data it could not see: W4 failed
// "the fixture is not shown to have quantities above 1" while order 1001's quantities sat in the seed data the test runs against, and W10 failed "does not check in-range values" while those cases were the existing table of the
// same test file, outside the hunks. Now the reviewer is also shown, bounded:
//   - testFiles: the whole text of each changed test file at the pull request's head;
//   - readFiles: the files those tests import or read (relative imports, fixture or seed data named by a path, a Python test's own conftest.py), and the files THOSE import or read: two levels, test files first.
// Read from the code host at the head commit Rovara checked. Best effort and never a gate: a file the host does not give is left out, and a read that fails leaves the reviewer with the diff alone, as before.

/** The most characters kept of one file, of all files together, and the most files read. */
export const REVIEW_CONTEXT_FILE_MAX_CHARS = 20_000;
export const REVIEW_CONTEXT_MAX_CHARS = 60_000;
export const REVIEW_CONTEXT_FILES_MAX = 12;
/** How many levels of "imports or reads" are followed from a test file. */
const CONTEXT_DEPTH = 2;

export interface ReviewContextFile { path: string; text: string }
export interface ReviewContext {
  /** The whole text of each changed test file, at the head. */
  testFiles: ReviewContextFile[];
  /** Files the tests import or read (source, fixtures, seed data), for context. */
  readFiles: ReviewContextFile[];
}
export const EMPTY_REVIEW_CONTEXT: ReviewContext = { testFiles: [], readFiles: [] };

/** Reads one file of the change's repository at the head Rovara checked; undefined when the host has no such file. May throw (the caller ignores it). */
export type HeadFileReader = (repository: string | undefined, path: string) => Promise<string | undefined>;

const DATA_EXTENSIONS = /\.(?:json|jsonl|ya?ml|csv|tsv|sql|txt|xml|toml|ini|ndjson|graphql|gql)$/iu;
const SOURCE_EXTENSIONS = [".js", ".ts", ".mjs", ".cjs", ".jsx", ".tsx", ".py", ".go", ".rb", ".java", ".kt", ".rs"];
/** A relative module import (`from "./x"`, `require("../x")`, `import("./x")`). */
const RELATIVE_IMPORT = /(?:\bfrom\s+|\brequire\s*\(\s*|\bimport\s*\(\s*|^\s*import\s+)["'](\.{1,2}\/[^"'\n]+)["']/gmu;
/** A string literal that names a data file (`"fixtures/orders.json"`, `'testdata/in.txt'`, `"./seed.sql"`). */
const DATA_LITERAL = /["'`]((?:\.{1,2}\/)?[\w@./-]+\.(?:json|jsonl|ya?ml|csv|tsv|sql|txt|xml|toml|ini|ndjson|graphql|gql))["'`]/giu;
/** A Python relative import (`from .fixtures import x`, `from ..app import y`). */
const PYTHON_RELATIVE = /^\s*from\s+(\.+)([\w.]*)\s+import\b/gmu;

const dirOf = (path: string): string => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
/** `base/relative` with `.` and `..` resolved; undefined when it climbs out of the repository. */
function joined(base: string, relative: string): string | undefined {
  const parts: string[] = base === "" ? [] : base.split("/");
  for (const part of relative.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") { if (parts.length === 0) return undefined; parts.pop(); continue; }
    parts.push(part);
  }
  return parts.length === 0 ? undefined : parts.join("/");
}

/** The paths a file names to import or read, each with the candidates to try in order (an import with no extension tries the usual ones). */
export function referencedPathsOf(path: string, text: string): string[][] {
  const directory = dirOf(path);
  const found: string[][] = [];
  for (const match of text.matchAll(RELATIVE_IMPORT)) {
    const target = joined(directory, match[1]!);
    if (target === undefined) continue;
    found.push(/\.\w{1,5}$/u.test(target) ? [target] : [...SOURCE_EXTENSIONS.map((extension) => `${target}${extension}`), ...SOURCE_EXTENSIONS.slice(0, 2).map((extension) => `${target}/index${extension}`)]);
  }
  for (const match of text.matchAll(PYTHON_RELATIVE)) {
    let base = directory;
    for (let level = 1; level < match[1]!.length; level += 1) base = dirOf(base);
    const module = match[2]!.replace(/\./gu, "/");
    if (module === "") continue;
    const target = joined(base, module);
    if (target !== undefined) found.push([`${target}.py`, `${target}/__init__.py`]);
  }
  for (const match of text.matchAll(DATA_LITERAL)) {
    const literal = match[1]!;
    if (/^[a-z]+:\/\//iu.test(literal)) continue;
    // A data path is tried beside the file first, then from the repository's root (tests often name `tests/fixtures/x.json` from the root).
    const beside = joined(directory, literal);
    const root = literal.startsWith(".") ? undefined : joined("", literal);
    found.push([...new Set([beside, root].filter((entry): entry is string => entry !== undefined))]);
  }
  // A Python test runs with its folder's conftest.py (its fixtures).
  if (path.endsWith(".py")) found.push([joined(directory, "conftest.py") ?? "conftest.py"]);
  return found.filter((candidates) => candidates.length > 0);
}

/**
 * The context of the review: the whole changed test files and the files they import or read, bounded. Never throws. `tests`: the changed test files (repository and path); `read`: the host read at the head.
 */
export async function reviewContextOf(tests: ReadonlyArray<{ repository?: string | undefined; path: string }>, read: HeadFileReader | undefined): Promise<ReviewContext> {
  if (read === undefined || tests.length === 0) return EMPTY_REVIEW_CONTEXT;
  const context: ReviewContext = { testFiles: [], readFiles: [] };
  const seen = new Set<string>();
  let budget = REVIEW_CONTEXT_MAX_CHARS;
  let files = 0;
  const take = async (repository: string | undefined, path: string): Promise<string | undefined> => {
    const key = `${repository ?? ""}\u0000${path}`;
    if (seen.has(key) || files >= REVIEW_CONTEXT_FILES_MAX || budget <= 0) return undefined;
    seen.add(key);
    // A host that fails (a rate limit, an outage) is not asked again in this pass: the reviewer gets what was read so far.
    const text = await read(repository, path).catch(() => { budget = 0; return undefined; });
    if (text === undefined || text.includes("\u0000")) return undefined;
    const kept = text.slice(0, Math.min(REVIEW_CONTEXT_FILE_MAX_CHARS, budget));
    budget -= kept.length;
    files += 1;
    return kept;
  };
  let frontier: Array<{ repository?: string | undefined; path: string; text: string }> = [];
  for (const test of tests) {
    const text = await take(test.repository, test.path);
    if (text === undefined) continue;
    context.testFiles.push({ path: test.path, text });
    frontier.push({ repository: test.repository, path: test.path, text });
  }
  for (let level = 0; level < CONTEXT_DEPTH && frontier.length > 0; level += 1) {
    const next: typeof frontier = [];
    for (const file of frontier) {
      for (const candidates of referencedPathsOf(file.path, file.text)) {
        for (const candidate of candidates) {
          if (seen.has(`${file.repository ?? ""}\u0000${candidate}`)) break;
          const text = await take(file.repository, candidate);
          if (text === undefined) continue;
          context.readFiles.push({ path: candidate, text });
          // A data file reads nothing further.
          if (!DATA_EXTENSIONS.test(candidate)) next.push({ repository: file.repository, path: candidate, text });
          break;
        }
      }
    }
    frontier = next;
  }
  return context;
}

/** The whole test files as lines of a diff that adds them: what the stated-condition check may find a quoted line in (a line of the test outside the hunks is still the test's own). */
export const testFilesAsAddedLines = (context: ReviewContext | undefined): string => (context?.testFiles ?? []).map((file) => `--- ${file.path}\n${file.text.split("\n").map((line) => `+${line}`).join("\n")}`).join("\n");

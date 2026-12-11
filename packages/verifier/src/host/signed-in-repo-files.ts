// R3-2, the host's reader of the checkout's text files for a signed-in run: the repo's own login files (setup projects, seeds, package.json), its `.env*` files, and the database, cache and settings configs the helper and the repo login
// are checked against (`planRepoLogin`, `refuseExternalServices`). Read only; bounded in count, size and depth; a link, a binary file and the usual dependency folders are skipped. Nothing here writes.
import { lstat, readdir, readFile } from "node:fs/promises";
import { join, posix } from "node:path";

const SKIP_DIRS = new Set([".git", "node_modules", ".next", "dist", "build", "coverage", "vendor", ".venv", "venv", "__pycache__", "target", ".gradle"]);
const FILE_BYTES = 256 * 1024;
const FILES_MAX = 4_000;
const TOTAL_BYTES = 24 * 1024 * 1024;
const DEPTH_MAX = 8;
const TEXT_FILE = /(?:\.(?:[cm]?[jt]sx?|json|ya?ml|toml|rb|py|prisma|env|ini|cfg|conf|sql|md|txt|sh)|\.env(?:\.[\w.-]+)?|Gemfile|Procfile|Dockerfile|manage\.py)$/iu;

type Budget = { files: Record<string, string>; total: number };

/** Reads one file into the budget when it is a plain, small, text file. */
async function readOne(path: string, name: string, relPath: string, size: number, budget: Budget): Promise<void> {
  if (size > FILE_BYTES || !TEXT_FILE.test(name)) return;
  const text = await readFile(path, "utf8").catch(() => undefined);
  if (text === undefined || text.includes("\u0000")) return;
  budget.files[relPath] = text;
  budget.total += size;
}

/** One directory entry: a folder is walked (unless skipped or too deep), a plain file is read, a link is left alone. */
async function visit(dir: string, rel: string, name: string, depth: number, budget: Budget): Promise<void> {
  const path = join(dir, name);
  const relPath = rel === "" ? name : posix.join(rel, name);
  const info = await lstat(path).catch(() => undefined);
  if (info === undefined || info.isSymbolicLink()) return;
  if (info.isDirectory()) { if (depth < DEPTH_MAX && !SKIP_DIRS.has(name)) await walk(path, relPath, depth + 1, budget); return; }
  if (info.isFile()) await readOne(path, name, relPath, info.size, budget);
}

async function walk(dir: string, rel: string, depth: number, budget: Budget): Promise<void> {
  const names = (await readdir(dir).catch(() => [] as string[])).sort();
  for (const name of names) {
    if (Object.keys(budget.files).length >= FILES_MAX || budget.total >= TOTAL_BYTES) return;
    await visit(dir, rel, name, depth, budget);
  }
}

/** The checkout's text files by repo-relative path, read in a stable order. */
export async function readRepoTextFiles(root: string): Promise<Record<string, string>> {
  const budget: Budget = { files: {}, total: 0 };
  await walk(root, "", 0, budget);
  return budget.files;
}

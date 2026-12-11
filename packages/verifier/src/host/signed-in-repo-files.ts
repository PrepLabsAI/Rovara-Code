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

/** The checkout's text files by repo-relative path, read in a stable order. */
export async function readRepoTextFiles(root: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  let total = 0;
  async function walk(dir: string, rel: string, depth: number): Promise<void> {
    const names = (await readdir(dir).catch(() => [] as string[])).sort();
    for (const name of names) {
      if (Object.keys(files).length >= FILES_MAX || total >= TOTAL_BYTES) return;
      const path = join(dir, name);
      const relPath = rel === "" ? name : posix.join(rel, name);
      const info = await lstat(path).catch(() => undefined);
      if (info === undefined || info.isSymbolicLink()) continue;
      if (info.isDirectory()) { if (depth < DEPTH_MAX && !SKIP_DIRS.has(name)) await walk(path, relPath, depth + 1); continue; }
      if (!info.isFile() || info.size > FILE_BYTES || !TEXT_FILE.test(name)) continue;
      const text = await readFile(path, "utf8").catch(() => undefined);
      if (text === undefined || text.includes("\u0000")) continue;
      files[relPath] = text;
      total += info.size;
    }
  }
  await walk(root, "", 0);
  return files;
}

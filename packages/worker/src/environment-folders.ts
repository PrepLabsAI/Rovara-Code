// HO-12 (alarm 2): an environment folder that setup or the task made in a repository is never part of the task's change.
//
// Setup makes `.venv` with `python -m venv .venv`, and the coder may install more into it (`.venv/bin/pip install -e '.[test]'`) or make one of its own. When the repository does not ignore that folder, every file the later install
// wrote was listed as the task's own: 505 new files in one diff, the file list capped, and the pull request would have carried them. The install record (install-baseline.ts) only hides the files setup wrote, with the bytes it
// left, so it cannot cover what came after.
//
// THE RULE. A folder is an environment folder when the environment itself marks it so, wherever it is and whatever it is called:
//   - it holds `pyvenv.cfg` (every Python virtual environment: venv, virtualenv, uv, poetry's in-project one) or a `conda-meta` folder (a conda environment);
//   - it holds a `CACHEDIR.TAG` file with the standard signature (pytest, mypy, ruff, cargo's `target`: tools that mark their own cache);
//   - or it has the fixed name a package manager gives its install folder: `node_modules`, `__pycache__`, `.tox`, `.nox`, `vendor/bundle`.
// ...AND the task's base commit tracks nothing at that folder. A folder the repository itself commits (a project that vendors its `node_modules`) is the repository's code: changes there are judged and shipped as always.
//
// What it hides: only files the base does not have, under such a folder. It can only take files OUT of a change, never put one in, and the same rule is used by the diff the task page and the checks read (artifacts.ts), the
// status a publication and a workspace close read (install-baseline-record.ts), and the tree a candidate and a publication commit (isolated-git.ts), so what is shown and what is pushed agree.
//
// What it does NOT guard (security review, PR #2261): the folder rule is a convenience, not a wall. A coder can mark any NEW folder (a planted `pyvenv.cfg`, a signed `CACHEDIR.TAG`, a folder named `node_modules`), and could already
// leave one out through the work tree's own `.git/info/exclude`, which the snapshot honours (isolated-git.ts). What holds whatever the coder does:
//   - a hidden file is never pushed, and the push guard (login-bypass-guard.ts) scans the commit that IS pushed, so nothing hidden here can carry a sign-in bypass into a pull request;
//   - a proof round runs over a clean checkout of the candidate commit, which does not hold the hidden files. Its dependencies are installed by Rovara's own offline install line from the dependency store (dependency-store.ts)
//     only for an ecosystem the store prefetches; for any other, nothing is installed and the round's notes say so. Proof rounds do NOT rebuild every dependency: what holds is that the clean checkout never holds a hidden file, so
//     shipped code that imports one fails its proof round, and a check that fails there gives no comparison, never the agent's sandbox (clean-build-proof.ts).
//   - Where the work tree still decides, the stage's FALLBACK when no proof round can be made (no sandbox image, a dev container, an unsupported stack, a clean re-run that fell back), the checks run in the work tree, hidden files
//     included, as they always did for ignored folders. A comparison made there never proves a change that leaves out an environment folder the CODER made (one with no file of setup's install record under it): it is read as not
//     proven, with the typed reason `hidden_environment_in_work_tree` (work-tree-proof-guard.ts).
import { lstat, open } from "node:fs/promises";
import { constants } from "node:fs";
import { join } from "node:path";
import type { IsolatedGit } from "./isolated-git.js";

/** The names package managers give the folder they install into or cache in: a path segment with one of these names starts an environment folder. */
export const ENVIRONMENT_FOLDER_NAMES: ReadonlySet<string> = new Set(["node_modules", "__pycache__", ".tox", ".nox"]);
/** Install folders known by their last two segments (Bundler's `bundle install --path vendor/bundle`). */
const ENVIRONMENT_FOLDER_TAILS: readonly string[] = ["vendor/bundle"];
/** The Cache Directory Tagging Specification's signature: the first bytes of a real `CACHEDIR.TAG`. */
const CACHEDIR_SIGNATURE = "Signature: 8a477f597d28d172789f06886806bc55";

async function isPlainFile(path: string): Promise<boolean> {
  const stat = await lstat(path).catch(() => undefined);
  return stat?.isFile() === true;
}

async function isPlainDirectory(path: string): Promise<boolean> {
  const stat = await lstat(path).catch(() => undefined);
  return stat?.isDirectory() === true;
}

/** Whether `CACHEDIR.TAG` in `folder` is a plain file that starts with the standard signature (read without following a link, a few bytes only). */
export async function hasCacheTag(folder: string): Promise<boolean> {
  const file = join(folder, "CACHEDIR.TAG");
  if (!(await isPlainFile(file))) return false;
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
  if (handle === undefined) return false;
  try {
    const buffer = Buffer.alloc(CACHEDIR_SIGNATURE.length);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead).toString("latin1") === CACHEDIR_SIGNATURE;
  } catch {
    return false;
  } finally {
    await handle.close();
  }
}

/** Whether the folder at `relative` (inside `workTree`) is an environment folder by its name or by what it holds. Pure name rules first; the disk is read only for the markers. */
async function isEnvironmentFolder(workTree: string, relative: string): Promise<boolean> {
  const segments = relative.split("/");
  if (ENVIRONMENT_FOLDER_NAMES.has(segments[segments.length - 1]!)) return true;
  if (ENVIRONMENT_FOLDER_TAILS.some((tail) => relative === tail || relative.endsWith(`/${tail}`))) return true;
  const folder = join(workTree, relative);
  if (!(await isPlainDirectory(folder))) return false;
  return (await isPlainFile(join(folder, "pyvenv.cfg"))) || (await isPlainDirectory(join(folder, "conda-meta"))) || (await hasCacheTag(folder));
}

/** The folders above a path, shallowest first (`a/b/c.txt` gives `a`, `a/b`). */
function foldersAbove(path: string): string[] {
  const segments = path.split("/");
  return segments.slice(0, -1).map((_, at) => segments.slice(0, at + 1).join("/"));
}

/** Whether `path` is `root` or inside it. */
export const isUnderRoot = (path: string, root: string): boolean => path === root || path.startsWith(`${root}/`);

/** Whether `path` is inside one of `roots`. */
export const isUnderAnyRoot = (path: string, roots: readonly string[]): boolean => roots.some((root) => isUnderRoot(path, root));

/**
 * The environment folders that hold any of `paths` (repository-relative), shallowest first and without one inside another, among those `baseTracks` says the base has nothing at. `paths` are what Git listed as new or
 * changed; a path is never itself taken as a folder.
 */
export async function environmentRootsOf(workTree: string, paths: readonly string[], baseTracks: (root: string) => Promise<boolean>): Promise<string[]> {
  const roots: string[] = [];
  const judged = new Map<string, boolean>();
  for (const path of paths) {
    if (isUnderAnyRoot(path, roots)) continue;
    for (const folder of foldersAbove(path)) {
      let environment = judged.get(folder);
      if (environment === undefined) {
        environment = (await isEnvironmentFolder(workTree, folder)) && !(await baseTracks(folder));
        judged.set(folder, environment);
      }
      if (environment) { roots.push(folder); break; }
    }
  }
  return roots.sort();
}

/** Whether the commit `base` has anything at `root` (a file, a folder or a link). A read that fails counts as "tracked", so nothing is hidden on a guess. */
export function baseTracksWith(git: Pick<IsolatedGit, "text">, base: string): (root: string) => Promise<boolean> {
  return async (root) => {
    try {
      return (await git.text(["--literal-pathspecs", "ls-tree", "--name-only", "-z", base, "--", root], { index: "none", maxBuffer: 1024 * 1024 })).length > 0;
    } catch {
      return true;
    }
  };
}

/**
 * Takes out of `git`'s temporary index every entry the base does not have that sits under an environment folder (see the rule above). Run after the work tree was staged; `restoreFrom` is the task's base commit (else the commit
 * the snapshot started from). Returns the folders it hid.
 */
export async function dropEnvironmentEntries(git: IsolatedGit, restoreFrom: string): Promise<string[]> {
  const added = (await git.text(["diff", "--cached", "--name-only", "--diff-filter=A", "--no-renames", "-z", restoreFrom], { index: "temporary", maxBuffer: 64 * 1024 * 1024 })).split("\0").filter((path) => path !== "");
  if (added.length === 0) return [];
  const roots = await environmentRootsOf(git.layout.workTree, added, baseTracksWith(git, restoreFrom));
  const hidden = added.filter((path) => isUnderAnyRoot(path, roots));
  if (hidden.length > 0) await git.text(["update-index", "--force-remove", "-z", "--stdin"], { index: "temporary", input: hidden.map((path) => `${path}\0`).join("") });
  return roots;
}

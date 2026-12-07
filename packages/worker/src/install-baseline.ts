// What Rovara's own install and setup steps left in a repository's files is not the task's change.
//
// A task with no saved setup runs the project's install lines (`npm install`, `pnpm install`, a setup step) in EVERY repository of the project before the agent starts. Those lines can create files that
// were not in the repository (a `package-lock.json`) or rewrite tracked ones (a lockfile in an older format). Every snapshot of the work tree (the candidate, the commit a publication builds, the diff the
// task page shows) takes "everything that differs from the base", so the install's files were published as the task's own: a pull request for a repository the task never changed, and a stray lockfile in
// the one it did.
//
// So the end of the preparation records, per repository, each file that differs from the checked-out commit at that moment, with the content it has (`recordInstallBaseline`, install-baseline-record.ts).
// A snapshot then treats a recorded file that still has EXACTLY that content as "not changed by the task": its entry is put back to the base's (absent, or the base's own). A file the task changed after the
// install (an agent that adds a dependency and so edits the lockfile) no longer has the recorded content and stays in the change, in full.
//
// The record is one file under the workspace root's `.agentx` folder, read by walking up from a work tree (the same way every snapshot finds its repository), and is bounded and validated on every read. A missing,
// unreadable or odd record means no baseline: every file counts as it did before. The record only ever hides a file whose bytes are the ones the install left, so it cannot hide work.
import { lstat, open } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { IsolatedGit } from "./isolated-git.js";

export const INSTALL_BASELINE_FILE = ".agentx/install-baseline.json";
/** The most files recorded for one repository: past it the rest count as the task's, as they did before this record existed. */
export const INSTALL_BASELINE_MAX_PATHS = 1_000;
const FILE_MAX_BYTES = 1024 * 1024;
const WALK_UP_MAX = 6;
const FINGERPRINT = /^100(?:644|755) [0-9a-f]{40,64}$/u;

/** One file's content as a snapshot would stage it: the mode and the blob id, `100644 <id>`. */
export type FileFingerprint = string;

/** The shape of the record: per repository path (relative to the workspace root, `.` for the root itself), the files and their fingerprints. */
export interface InstallBaselineFile { schemaVersion: 1; repositories: Record<string, Record<string, FileFingerprint>> }

/** A path the record may hold: relative, inside the repository, no control characters. Anything else is dropped on read. */
export function isBaselinePath(path: string): boolean {
  if (path === "" || path.length > 1_024 || path.startsWith("/") || path.includes("\\") || path.includes("\0") || path.includes("\n")) return false;
  return path.split("/").every((part) => part !== "" && part !== "." && part !== ".." && part !== ".git");
}

/** The record's text, read without following a link and bounded; undefined when it is absent, not a plain file, or too big. */
async function readRecord(path: string): Promise<string | undefined> {
  let handle;
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size > FILE_MAX_BYTES) return undefined;
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    return (await handle.readFile()).toString("utf8");
  } catch {
    return undefined;
  } finally {
    await handle?.close();
  }
}

/** The recorded files of the repository whose work tree is `workTree` (a real path), as path to fingerprint; empty when there is no record or it does not read. Never throws. */
export async function readInstallBaseline(workTree: string): Promise<ReadonlyMap<string, FileFingerprint>> {
  const none = new Map<string, FileFingerprint>();
  let directory = workTree;
  for (let step = 0; step <= WALK_UP_MAX; step += 1) {
    const record = await readInstallRecord(join(directory, INSTALL_BASELINE_FILE));
    if (record !== undefined) return new Map(Object.entries(record.repositories[relative(directory, workTree) || "."] ?? {}));
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return none;
}

/** The record at `path`, validated: only repositories that are plain objects, only well-formed paths and fingerprints, at most the bound per repository. Undefined when absent or not a record. */
export async function readInstallRecord(path: string): Promise<InstallBaselineFile | undefined> {
  const text = await readRecord(path);
  if (text === undefined) return undefined;
  try {
    const parsed = JSON.parse(text) as Partial<InstallBaselineFile>;
    if (parsed.schemaVersion !== 1 || typeof parsed.repositories !== "object" || parsed.repositories === null) return undefined;
    const repositories: InstallBaselineFile["repositories"] = Object.create(null) as InstallBaselineFile["repositories"];
    for (const [key, held] of Object.entries(parsed.repositories)) {
      if (typeof held !== "object" || held === null) continue;
      const entries: Record<string, FileFingerprint> = Object.create(null) as Record<string, FileFingerprint>;
      let count = 0;
      for (const [file, fingerprint] of Object.entries(held)) {
        if (count >= INSTALL_BASELINE_MAX_PATHS) break;
        if (typeof fingerprint === "string" && FINGERPRINT.test(fingerprint) && isBaselinePath(file)) { entries[file] = fingerprint; count += 1; }
      }
      repositories[key] = entries;
    }
    return { schemaVersion: 1, repositories };
  } catch {
    return undefined;
  }
}

type Hasher = Pick<IsolatedGit, "text" | "layout">;

/**
 * The fingerprints of the regular files among `paths` in the work tree as they are now (a path that is absent, a folder or a link has none). The blob id is Git's own for the file (`hash-object`, so the repository's
 * line-ending settings apply as they do when a snapshot stages it), one call for all the files, and the mode is whether the file is executable. Recording and checking both use this, so they always agree. When Git
 * cannot hash them, none has a fingerprint: nothing is then taken for the install's.
 */
export async function fingerprintsOf(git: Hasher, paths: readonly string[]): Promise<Map<string, FileFingerprint>> {
  const found = new Map<string, FileFingerprint>();
  const files: Array<{ path: string; executable: boolean }> = [];
  for (const path of paths) {
    const stat = await lstat(join(git.layout.workTree, path)).catch(() => undefined);
    if (stat !== undefined && stat.isFile()) files.push({ path, executable: (stat.mode & 0o111) !== 0 });
  }
  if (files.length === 0) return found;
  try {
    const out = await git.text(["hash-object", "--stdin-paths"], { index: "none", maxBuffer: 16 * 1024 * 1024, input: files.map((file) => `${join(git.layout.workTree, file.path)}\n`).join("") });
    const ids = out.split("\n").filter((id) => id !== "");
    if (ids.length !== files.length) return found;
    files.forEach((file, at) => { if (/^[0-9a-f]{40,64}$/u.test(ids[at]!)) found.set(file.path, `${file.executable ? "100755" : "100644"} ${ids[at]!}`); });
  } catch {
    found.clear();
  }
  return found;
}

/** The recorded files that still hold exactly the content the install left: the files that are not the task's change. */
export async function installOnlyPaths(git: Hasher): Promise<string[]> {
  const baseline = await readInstallBaseline(git.layout.workTree);
  if (baseline.size === 0) return [];
  const now = await fingerprintsOf(git, [...baseline.keys()]);
  return [...baseline].filter(([path, recorded]) => now.get(path) === recorded).map(([path]) => path);
}

/**
 * Puts the temporary index's entry of each file the install left, and the task has not touched, back to what `restoreFrom` (the task's base commit, else the commit the snapshot started from) holds: the base's own
 * entry, or none when the base has no such file. Run after the work tree was staged. A file the task changed since the install is not in the list and keeps its staged content.
 */
export async function dropInstallOnlyEntries(git: IsolatedGit, restoreFrom: string): Promise<string[]> {
  const only = await installOnlyPaths(git);
  for (const path of only) {
    const held = (await git.text(["--literal-pathspecs", "ls-tree", "-z", restoreFrom, "--", path], { index: "none", maxBuffer: 1024 * 1024 })).split("\0").filter((entry) => entry !== "")
      .map((entry) => ({ meta: entry.slice(0, entry.indexOf("\t")).split(" "), name: entry.slice(entry.indexOf("\t") + 1) })).find((entry) => entry.name === path);
    if (held === undefined || held.meta[1] !== "blob") {
      // The base has no file there (or a folder, which a file cannot replace here): the install's file leaves the snapshot.
      if (held === undefined) await git.text(["update-index", "--force-remove", "--", path], { index: "temporary" });
      continue;
    }
    await git.text(["update-index", "--add", "--cacheinfo", `${held.meta[0]!},${held.meta[2]!},${path}`], { index: "temporary" });
  }
  return only;
}

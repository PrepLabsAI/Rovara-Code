// What Rovara's own install and setup steps left in a repository's files is not the task's change.
//
// A task with no saved setup runs the project's install lines (`npm install`, `pnpm install`, a setup step) in EVERY repository of the project before the agent starts. Those lines can create files that
// were not in the repository (a `package-lock.json`), rewrite tracked ones (a lockfile in an older format) or remove some. Every snapshot of the work tree (the candidate, the commit a publication builds, the diff the
// task page shows) takes "everything that differs from the base", so the install's files were published as the task's own: a pull request for a repository the task never changed, and a stray lockfile in the one it did.
//
// So the end of the preparation records, per repository, each file that differs from the checked-out commit, with the content it has (`recordInstallBaseline`, install-baseline-record.ts). A snapshot that is asked to
// (an explicit option of its caller: `installBaselineRoot`) treats a recorded file that still has EXACTLY that content as "not changed by the task": its entry is put back to the base's (absent, or the base's own). A
// file the task changed after the install (an agent that adds a dependency and so edits the lockfile) no longer has the recorded content and stays in the change, in full.
//
// WHO WRITES THE RECORD, AND WHO MAY READ IT. The record is the worker's own: one file, `<workspace root>/.agentx/install-baseline.json`. That folder is hidden from every task container (workspace-state.ts), so the agent
// cannot write it. It is read ONLY at that path, from the workspace root the worker names; a file of the same name inside a repository's checkout, or in any folder above or below it, is never read. A missing, unreadable
// or odd record means no baseline: every file counts as it did before. The record only ever hides a file whose bytes are the ones the install left, so it cannot hide work.
//
// A lockfile the base does not have and the task creates (an agent that runs `npm install some-package` in a repository with no lockfile) is left out too, unless the task asks for it: the agent says so with a
// `Setup file kept: <path> :: <why>` line in its final message, and the file is then taken out of the record for good (`claimInstallFiles`).
import { lstat, open, readlink } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, isAbsolute, join, relative } from "node:path";
import type { IsolatedGit } from "./isolated-git.js";

export const INSTALL_BASELINE_FILE = ".agentx/install-baseline.json";
/** The most files recorded for one repository. Past it the rest count as the task's, and the record says how many (`summary.overflow`) so the pull request does. */
export const INSTALL_BASELINE_MAX_PATHS = 20_000;
const FILE_MAX_BYTES = 16 * 1024 * 1024;
const FINGERPRINT = /^(?:100(?:644|755)|120000) [0-9a-f]{40,64}$|^deleted$/u;
/** A file's content as a snapshot would stage it (`100644 <blob id>`), or `deleted` for a file that is gone. */
export type FileFingerprint = string;

/** Lockfiles that only record resolved versions: one the base does not have is not added by the task's own work unless the task asks for it. */
const LOCKFILE_NAMES: ReadonlySet<string> = new Set([
  "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb", "poetry.lock", "uv.lock", "pipfile.lock", "gemfile.lock", "composer.lock",
]);
export const isLockfilePath = (path: string): boolean => LOCKFILE_NAMES.has(basename(path).toLowerCase());

/** What setup left in one repository, in plain counts: what the pull request and the agent are told. */
export interface LeftOutSummary {
  /** The first created files with plain names (letters, digits, `. _ / -`), sorted. */
  created: string[];
  createdCount: number;
  rewritten: number;
  removed: number;
  overflow: number;
  noLockfile: boolean;
}
/** `base`: the commit the repository was at when the record was made (the task's base unless the task committed since); absent in a record made before it was kept. */
export interface RepositoryRecord { files: Record<string, FileFingerprint>; claimed: string[]; summary: LeftOutSummary; base?: string }
/** The shape of the record: per repository path (relative to the workspace root, `.` for the root itself). */
export interface InstallBaselineFile { schemaVersion: 1; repositories: Record<string, RepositoryRecord> }

/** A path the record may hold: relative, inside the repository, no control characters. Anything else is dropped on read. */
export function isBaselinePath(path: string): boolean {
  if (path === "" || path.length > 1_024 || path.startsWith("/") || path.includes("\\") || path.includes("\0") || path.includes("\n")) return false;
  return path.split("/").every((part) => part !== "" && part !== "." && part !== ".." && part !== ".git");
}

/** The record's text, read without following a link and bounded; undefined when it is absent, not a plain file, or too big. */
async function readText(path: string): Promise<string | undefined> {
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

const count = (value: unknown): number => (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 1_000_000_000 ? value : 0);
const PLAIN = /^[A-Za-z0-9._/-]{1,200}$/u;

/** The recorded files of one repository: valid paths with valid fingerprints, at most the bound. */
function recordedFilesOf(value: object): Record<string, FileFingerprint> {
  const files: Record<string, FileFingerprint> = Object.create(null) as Record<string, FileFingerprint>;
  let kept = 0;
  for (const [path, fingerprint] of Object.entries(value)) {
    if (kept >= INSTALL_BASELINE_MAX_PATHS) break;
    if (typeof fingerprint === "string" && FINGERPRINT.test(fingerprint) && isBaselinePath(path)) { files[path] = fingerprint; kept += 1; }
  }
  return files;
}

function summaryOf(value: unknown): LeftOutSummary {
  const summary = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  const created = Array.isArray(summary["created"]) ? summary["created"].filter((path): path is string => typeof path === "string" && PLAIN.test(path)).slice(0, 5) : [];
  return { created, createdCount: count(summary["createdCount"]), rewritten: count(summary["rewritten"]), removed: count(summary["removed"]), overflow: count(summary["overflow"]), noLockfile: summary["noLockfile"] === true };
}

function repositoryRecordOf(value: unknown): RepositoryRecord | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const held = value as { files?: unknown; claimed?: unknown; summary?: unknown; base?: unknown };
  if (typeof held.files !== "object" || held.files === null) return undefined;
  const claimed = Array.isArray(held.claimed) ? held.claimed.filter((path): path is string => typeof path === "string" && isBaselinePath(path)).slice(0, 1_000) : [];
  const base = typeof held.base === "string" && /^[0-9a-f]{40,64}$/u.test(held.base) ? held.base : undefined;
  return { files: recordedFilesOf(held.files), claimed, ...(base === undefined ? {} : { base }), summary: summaryOf(held.summary) };
}

/** The whole record of a workspace, validated; undefined when absent or not a record. Only `<root>/.agentx/install-baseline.json` is read. */
export async function readInstallRecord(rootPath: string): Promise<InstallBaselineFile | undefined> {
  const text = await readText(join(rootPath, INSTALL_BASELINE_FILE));
  if (text === undefined) return undefined;
  try {
    const parsed = JSON.parse(text) as { schemaVersion?: unknown; repositories?: unknown };
    if (parsed.schemaVersion !== 1 || typeof parsed.repositories !== "object" || parsed.repositories === null) return undefined;
    const repositories: Record<string, RepositoryRecord> = Object.create(null) as Record<string, RepositoryRecord>;
    for (const [key, value] of Object.entries(parsed.repositories)) {
      const record = repositoryRecordOf(value);
      if (record !== undefined) repositories[key] = record;
    }
    return { schemaVersion: 1, repositories };
  } catch {
    return undefined;
  }
}

/** The record key of a work tree under the workspace root: its path from the root (`.` for the root itself); undefined for a work tree that is not inside it. */
export function repositoryKeyOf(rootPath: string, workTree: string): string | undefined {
  const from = relative(rootPath, workTree);
  return from.startsWith("..") || isAbsolute(from) ? undefined : from === "" ? "." : from;
}

/** The record of the repository whose work tree is `workTree` (a real path), from the workspace root `rootPath` only. Undefined when there is none. */
export async function readRepositoryRecord(rootPath: string, workTree: string): Promise<RepositoryRecord | undefined> {
  const key = repositoryKeyOf(rootPath, workTree);
  return key === undefined ? undefined : (await readInstallRecord(rootPath))?.repositories[key];
}

type Hasher = Pick<IsolatedGit, "text" | "layout">;

/**
 * The fingerprints of `paths` in the work tree as they are now: a regular file's mode and Git's own blob id (one `hash-object` call for all of them, so the repository's line-ending settings apply as they do when a
 * snapshot stages it), a link's mode and the id of its target text, `deleted` for a file that is gone. A folder has none. Recording and checking both use this, so they always agree. When Git cannot hash them, none has a
 * fingerprint: nothing is then taken for the install's.
 */
export async function fingerprintsOf(git: Hasher, paths: readonly string[]): Promise<Map<string, FileFingerprint>> {
  const found = new Map<string, FileFingerprint>();
  const files: Array<{ path: string; executable: boolean }> = [];
  for (const path of paths) {
    const absolute = join(git.layout.workTree, path);
    const stat = await lstat(absolute).catch((error: unknown) => ((error as { code?: unknown }).code === "ENOENT" || (error as { code?: unknown }).code === "ENOTDIR" ? null : undefined));
    if (stat === null) found.set(path, "deleted");
    else if (stat === undefined) continue;
    else if (stat.isFile()) files.push({ path, executable: (stat.mode & 0o111) !== 0 });
    else if (stat.isSymbolicLink()) {
      try {
        const id = (await git.text(["hash-object", "--stdin"], { index: "none", input: await readlink(absolute) })).trim();
        if (/^[0-9a-f]{40,64}$/u.test(id)) found.set(path, `120000 ${id}`);
      } catch { /* a link that cannot be read has no fingerprint */ }
    }
  }
  if (files.length === 0) return found;
  try {
    const out = await git.text(["hash-object", "--stdin-paths"], { index: "none", maxBuffer: 64 * 1024 * 1024, input: files.map((file) => `${join(git.layout.workTree, file.path)}\n`).join("") });
    const ids = out.split("\n").filter((id) => id !== "");
    if (ids.length === files.length) files.forEach((file, at) => { if (/^[0-9a-f]{40,64}$/u.test(ids[at]!)) found.set(file.path, `${file.executable ? "100755" : "100644"} ${ids[at]!}`); });
  } catch { /* none of them has a fingerprint */ }
  return found;
}

/** The recorded files that still hold exactly the content the install left (or are still gone), and that the task has not claimed: the files that are not the task's change. */
export async function installOnlyPaths(git: Hasher, record: RepositoryRecord): Promise<string[]> {
  const claimed = new Set(record.claimed);
  const paths = Object.keys(record.files).filter((path) => !claimed.has(path));
  if (paths.length === 0) return [];
  const now = await fingerprintsOf(git, paths);
  return paths.filter((path) => now.get(path) === record.files[path]);
}

/** One path in the temporary index put back to what `restoreFrom` holds: its entry there, or none. A folder or a submodule there is left alone. */
async function restoreEntry(git: IsolatedGit, restoreFrom: string, path: string): Promise<void> {
  const held = (await git.text(["--literal-pathspecs", "ls-tree", "-z", restoreFrom, "--", path], { index: "none", maxBuffer: 1024 * 1024 })).split("\0").filter((entry) => entry !== "")
    .map((entry) => ({ meta: entry.slice(0, entry.indexOf("\t")).split(" "), name: entry.slice(entry.indexOf("\t") + 1) })).find((entry) => entry.name === path);
  if (held === undefined) await git.text(["update-index", "--force-remove", "--", path], { index: "temporary" });
  else if (held.meta[1] === "blob") await git.text(["update-index", "--add", "--cacheinfo", `${held.meta[0]!},${held.meta[2]!},${path}`], { index: "temporary" });
}

/**
 * Puts the temporary index's entry of each file the install left, and the task has not touched, back to what `restoreFrom` (the task's base commit, else the commit the snapshot started from) holds: the base's own
 * entry, or none when the base has no such file; a file the install deleted comes back as the base has it. A lockfile that `restoreFrom` does not have and the task has not claimed leaves too. Run after the work tree
 * was staged. A file the task changed since the install is not in the list and keeps its staged content. `rootPath` is the workspace root the record is read from.
 */
export async function dropInstallOnlyEntries(git: IsolatedGit, restoreFrom: string, rootPath: string): Promise<string[]> {
  const record = await readRepositoryRecord(rootPath, git.layout.workTree);
  if (record === undefined) return [];
  const only = await installOnlyPaths(git, record);
  for (const path of only) await restoreEntry(git, restoreFrom, path);
  const claimed = new Set(record.claimed);
  const added = (await git.text(["diff", "--cached", "--name-only", "--diff-filter=A", "--no-renames", "-z", restoreFrom], { index: "temporary", maxBuffer: 64 * 1024 * 1024 })).split("\0").filter((path) => path !== "");
  for (const path of added) if (isLockfilePath(path) && !claimed.has(path)) await restoreEntry(git, restoreFrom, path);
  return only;
}

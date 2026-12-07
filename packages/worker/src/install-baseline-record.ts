// The preparation records what its install and setup steps left in each repository, so no snapshot takes it for the task's change (install-baseline.ts says why, how, and who may read the record).
//
// For each repository: the files that differ from the commit the preparation checked out (untracked files that Git does not ignore, tracked files the steps rewrote or removed, links), each with its content's
// fingerprint. Files that already differed when the install began (a reading step ran before it and wrote some) are not the install's and are not recorded. Never throws: a repository Git cannot read, or a record that
// cannot be written, is a repository with no baseline, which is how every snapshot behaved before it existed.
import { mkdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { parseTestChangeLine, type SetupLeftOut } from "@agentx/contracts";
import {
  INSTALL_BASELINE_FILE, INSTALL_BASELINE_MAX_PATHS, fingerprintsOf, installOnlyPaths, isBaselinePath, isLockfilePath, readInstallRecord, readRepositoryRecord, repositoryKeyOf,
  type FileFingerprint, type InstallBaselineFile, type LeftOutSummary, type RepositoryRecord,
} from "./install-baseline.js";
import { withIsolatedGit, type IsolatedGit } from "./isolated-git.js";

const GIT_OUTPUT_MAX_BYTES = 64 * 1024 * 1024;
const PLAIN = /^[A-Za-z0-9._/-]{1,200}$/u;
/** The marker a coder puts at the start of a line of its final message to say a file setup left is part of its task: `Setup file kept: <path> :: <why>`. */
export const SETUP_FILE_KEPT_PREFIX = "Setup file kept:";
const SHOWN = 5;

/** The files that differ from the checked-out commit now, with what each holds; `untracked` is the subset Git did not know. */
interface Changed { fingerprints: Map<string, FileFingerprint>; untracked: Set<string> }

async function changedOf(git: IsolatedGit, limit: number): Promise<{ changed: Changed; total: number; noLockfile: boolean }> {
  const head = await git.headCommit();
  await git.text(["read-tree", head]);
  const options = { index: "temporary", maxBuffer: GIT_OUTPUT_MAX_BYTES, timeout: 120_000 } as const;
  const untrackedList = (await git.text(["ls-files", "-z", "--others", "--exclude-standard"], options)).split("\0");
  // `diff` (not `diff-files`): it compares the content of a file whose stat data differs, so a file that only looks touched after the read-tree is not listed.
  const modifiedList = (await git.text(["diff", "-z", "--name-only", "--no-renames", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all"], options)).split("\0");
  const untracked = new Set(untrackedList.filter(isBaselinePath));
  const paths = [...new Set([...untracked, ...modifiedList.filter(isBaselinePath)])].sort();
  const tracked = (await git.text(["ls-tree", "-r", "--name-only", "-z", head], { index: "none", maxBuffer: GIT_OUTPUT_MAX_BYTES })).split("\0");
  return { changed: { fingerprints: await fingerprintsOf(git, paths.slice(0, limit)), untracked }, total: paths.length, noLockfile: !tracked.some((path) => path !== "" && isLockfilePath(path)) };
}

/** What every repository differs by now, by record key: the state before the install begins. Never throws (a repository it cannot read has none). */
export async function captureChangedFiles(rootPath: string, repositoryPaths: readonly string[], limit = INSTALL_BASELINE_MAX_PATHS): Promise<Map<string, Map<string, FileFingerprint>>> {
  const held = new Map<string, Map<string, FileFingerprint>>();
  try {
    const root = await realpath(rootPath);
    for (const path of repositoryPaths) {
      try {
        const real = await realpath(resolve(root, path));
        const key = repositoryKeyOf(root, real);
        if (key !== undefined) held.set(key, (await withIsolatedGit(real, "read", (git) => changedOf(git, limit))).changed.fingerprints);
      } catch { /* this repository has no earlier state */ }
    }
  } catch { /* none has */ }
  return held;
}

async function recordOf(real: string, before: ReadonlyMap<string, FileFingerprint> | undefined, previous: RepositoryRecord | undefined, limit: number): Promise<RepositoryRecord> {
  return withIsolatedGit(real, "read", async (git) => {
    const { changed, total, noLockfile } = await changedOf(git, limit);
    const files: Record<string, FileFingerprint> = {};
    for (const [path, fingerprint] of changed.fingerprints) if (before?.get(path) !== fingerprint) files[path] = fingerprint;
    // An earlier record of this repository (the preparation was resumed) still holds for a file that still has what it recorded.
    if (previous !== undefined) for (const path of await installOnlyPaths(git, previous)) files[path] = previous.files[path]!;
    const created = Object.keys(files).filter((path) => changed.untracked.has(path) && files[path] !== "deleted").sort();
    const summary: LeftOutSummary = {
      created: created.filter((path) => PLAIN.test(path)).slice(0, SHOWN), createdCount: created.length,
      rewritten: Object.keys(files).filter((path) => !changed.untracked.has(path) && files[path] !== "deleted").length,
      removed: Object.keys(files).filter((path) => files[path] === "deleted").length,
      overflow: Math.max(0, total - limit), noLockfile,
    };
    return { files, claimed: previous?.claimed ?? [], summary };
  });
}

/** The record file, written whole and atomically. */
async function writeRecord(root: string, repositories: InstallBaselineFile["repositories"]): Promise<void> {
  const file = join(root, INSTALL_BASELINE_FILE);
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify({ schemaVersion: 1, repositories } satisfies InstallBaselineFile)}\n`, { mode: 0o600 });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** Forgets the record: a workspace made again from a fresh clone holds nothing the earlier one's install left. */
export async function clearInstallBaseline(rootPath: string): Promise<void> {
  await rm(join(rootPath, INSTALL_BASELINE_FILE), { force: true }).catch(() => undefined);
}

export interface RecordedLeftOut extends LeftOutSummary { path: string }

/**
 * Records, for each repository (its path relative to the workspace root), the files the preparation's steps left, replacing any earlier record of that repository, and returns what was left in each. Call it once the
 * steps and readiness commands have ended and nothing else is running in the workspace. `before` (from `captureChangedFiles`, taken when the setup began) leaves out what already differed. Never throws; `onDiagnostic`
 * hears of a repository it could not read, and of one with more files than the record holds.
 */
export async function recordInstallBaseline(
  rootPath: string, repositoryPaths: readonly string[], onDiagnostic?: (message: string) => void,
  options: { before?: ReadonlyMap<string, ReadonlyMap<string, FileFingerprint>>; limit?: number } = {},
): Promise<RecordedLeftOut[]> {
  const left: RecordedLeftOut[] = [];
  try {
    const root = await realpath(rootPath);
    const previous = await readInstallRecord(root);
    const repositories: InstallBaselineFile["repositories"] = { ...previous?.repositories };
    for (const path of repositoryPaths) {
      const key = repositoryKeyOf(root, resolve(root, path)) ?? path;
      try {
        const real = await realpath(resolve(root, path));
        const record = await recordOf(real, options.before?.get(key), previous?.repositories[key], options.limit ?? INSTALL_BASELINE_MAX_PATHS);
        repositories[key] = record;
        left.push({ path, ...record.summary });
        if (record.summary.overflow > 0) onDiagnostic?.(`Setup left ${String(record.summary.overflow)} more files in ${key} than Rovara records; they may be in the pull request`);
      } catch {
        // An earlier record of this repository is not trusted when this one could not be made.
        delete repositories[key];
        onDiagnostic?.("Rovara could not record what the install left in a repository, so every file there counts as the task's change");
      }
    }
    await writeRecord(root, repositories);
  } catch {
    onDiagnostic?.("Rovara could not record what the install left in the workspace, so every file counts as the task's change");
  }
  return left;
}

/** The files a coder's final message says belong to its task (`Setup file kept: <path> :: <why>`), at most 60. */
export function setupFilesKeptOf(message: string | undefined): string[] {
  const paths: string[] = [];
  for (const line of message?.split(/\r?\n/u) ?? []) {
    const parsed = parseTestChangeLine(line, SETUP_FILE_KEPT_PREFIX);
    if (parsed !== undefined && isBaselinePath(parsed.test)) paths.push(parsed.test);
    if (paths.length >= 60) break;
  }
  return paths;
}

/**
 * Takes the files the coder claimed out of the record for good: they are part of its change from now on, in every snapshot, even a lockfile the repository did not have. Claiming only shows reviewers more. Never throws.
 * Returns the claimed paths that were left out until now.
 */
export async function claimInstallFiles(rootPath: string, paths: readonly string[]): Promise<string[]> {
  if (paths.length === 0) return [];
  try {
    const root = await realpath(rootPath);
    const record = await readInstallRecord(root);
    if (record === undefined) return [];
    const taken: string[] = [];
    for (const repository of Object.values(record.repositories)) {
      for (const path of paths) {
        if (repository.claimed.includes(path) || (repository.files[path] === undefined && !isLockfilePath(path))) continue;
        delete repository.files[path];
        repository.claimed.push(path);
        taken.push(path);
      }
    }
    if (taken.length > 0) await writeRecord(root, record.repositories);
    return taken;
  } catch {
    return [];
  }
}

/** What the agent is told about the files setup left (empty text when it left none, or the task writes no code): which are out of its change, and how to say one is part of its task. Starts with a blank line, ready to append. */
export async function installLeftOutPrompt(rootPath: string, mode: string): Promise<string> {
  if (mode !== "IMPLEMENT") return "";
  const record = await readInstallRecord(rootPath).catch(() => undefined);
  const rows = Object.entries(record?.repositories ?? {}).filter(([, repository]) => repository.summary.createdCount > 0 || repository.summary.rewritten > 0 || repository.summary.removed > 0);
  if (rows.length === 0) return "";
  const lines = rows.slice(0, 10).map(([key, repository]) => {
    const { created, createdCount, rewritten, removed } = repository.summary;
    const parts = [
      createdCount === 0 ? undefined : `created ${created.join(", ")}${createdCount > created.length ? ` and ${createdCount - created.length} more` : ""}`,
      rewritten === 0 ? undefined : `changed ${rewritten} tracked file${rewritten === 1 ? "" : "s"}`,
      removed === 0 ? undefined : `removed ${removed} tracked file${removed === 1 ? "" : "s"}`,
    ].filter((part) => part !== undefined);
    return `- ${key}: setup ${parts.join(", ")}`;
  });
  return "\n\n" + [
    "Rovara's setup ran the project's install steps before you started. It left these files behind; they are not part of your change and are left out of the pull request, unchanged by anything you do not edit:",
    ...lines,
    "A lockfile that a repository does not already have is also left out unless the task asks for it. If one of these files really is part of your task (you were asked to add it, or you changed it on purpose), end your final message with a line like \"" + `${SETUP_FILE_KEPT_PREFIX} <path from the repository root> :: <why>` + "\".",
  ].join("\n");
}

/** The files of the repository in `directory` that the install left and the task has not touched; empty (and no Git is started) when the workspace holds no record for it. Never throws. */
export async function installOnlyPathsOf(directory: string, rootPath: string): Promise<string[]> {
  try {
    const real = await realpath(directory);
    const record = await readRepositoryRecord(await realpath(rootPath), real);
    if (record === undefined || Object.keys(record.files).length === 0) return [];
    return await withIsolatedGit(directory, "read", (git) => installOnlyPaths(git, record));
  } catch {
    return [];
  }
}

/**
 * A `git status --porcelain=v1` text without the lines of files the install left and the task has not touched (and of a lockfile the repository does not have, which is left out too): what it says is the task's own
 * change. A path Git quotes is kept (it is never hidden on a guess).
 */
export async function statusWithoutInstallOnly(directory: string, rootPath: string, status: string): Promise<string> {
  if (status.trim() === "") return status;
  try {
    const record = await readRepositoryRecord(await realpath(rootPath), await realpath(directory));
    if (record === undefined) return status;
    return withoutInstallOnlyLines(status, await installOnlyPathsOf(directory, rootPath), new Set(record.claimed));
  } catch {
    return status;
  }
}

/** The status text without the lines of `only` (`XY path`, or `?? path`) and without an untracked lockfile that was not claimed. */
export function withoutInstallOnlyLines(status: string, only: readonly string[], claimed: ReadonlySet<string> = new Set()): string {
  const left = new Set(only);
  const hidden = (line: string): boolean => line.length > 3 && (left.has(line.slice(3)) || (line.startsWith("?? ") && isLockfilePath(line.slice(3)) && !claimed.has(line.slice(3)) && basename(line.slice(3)) !== ""));
  return status.split("\n").filter((line) => !hidden(line)).join("\n");
}

/** What the preparation's outcome says about the files setup left: one row per repository that has any, under the repository's name in the project. */
export function leftOutOutcomeOf(repositories: ReadonlyArray<{ name: string; path: string }>, recorded: readonly RecordedLeftOut[]): SetupLeftOut[] {
  const rows: SetupLeftOut[] = [];
  for (const entry of recorded) {
    const name = repositories.find((repository) => repository.path === entry.path)?.name;
    if (name === undefined || !PLAIN.test(name) || (entry.createdCount === 0 && entry.rewritten === 0 && entry.removed === 0 && entry.overflow === 0)) continue;
    rows.push({
      repo: name, created: entry.created, createdCount: entry.createdCount, rewritten: entry.rewritten, removed: entry.removed,
      ...(entry.overflow > 0 ? { overflow: entry.overflow } : {}), ...(entry.noLockfile && entry.createdCount > 0 ? { noLockfile: true as const } : {}),
    });
  }
  return rows.slice(0, 10);
}

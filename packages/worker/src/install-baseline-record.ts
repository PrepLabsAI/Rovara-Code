// The preparation records what its install and setup steps left in each repository, so no snapshot takes it for the task's change (install-baseline.ts says why, how, and who may read the record).
//
// For each repository: the files that differ from the commit the preparation checked out (untracked files that Git does not ignore, tracked files the steps rewrote or removed, links), each with its content's
// fingerprint. Files that already differed when the install began (a reading step ran before it and wrote some) are not the install's and are not recorded. Never throws: a repository Git cannot read, or a record that
// cannot be written, is a repository with no baseline, which is how every snapshot behaved before it existed.
import { mkdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { parseTestChangeLine, unquoteGitPath, type SetupLeftOut } from "@agentx/contracts";
import {
  FINGERPRINT, INSTALL_BASELINE_FILE, INSTALL_BASELINE_MAX_PATHS, fingerprintsOf, installOnlyPaths, isBaselinePath, isLockfilePath, readInstallRecord, readRepositoryRecord, readText, repositoryKeyOf,
  type FileFingerprint, type InstallBaselineFile, type LeftOutSummary, type RepositoryRecord,
} from "./install-baseline.js";
import { snapshotTree, withIsolatedGit, type IsolatedGit } from "./isolated-git.js";
import { baseTracksWith, environmentRootsOf, isUnderAnyRoot } from "./environment-folders.js";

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
    return { files, claimed: previous?.claimed ?? [], base: await git.headCommit(), summary };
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

const BEFORE_FILE = ".agentx/install-before.json";

/** Forgets the record and the state taken before the install: a workspace made again from a fresh clone holds nothing the earlier one's install left. */
export async function clearInstallBaseline(rootPath: string): Promise<void> {
  await rm(join(rootPath, INSTALL_BASELINE_FILE), { force: true }).catch(() => undefined);
  await rm(join(rootPath, BEFORE_FILE), { force: true }).catch(() => undefined);
}

/** The kept state, read as the record is (no link followed, bounded, every key and fingerprint validated); undefined when absent or not valid. */
async function readKeptBefore(file: string): Promise<Map<string, Map<string, FileFingerprint>> | undefined> {
  const text = await readText(file);
  if (text === undefined) return undefined;
  try {
    const parsed = JSON.parse(text) as { schemaVersion?: unknown; changed?: unknown };
    if (parsed.schemaVersion !== 1 || typeof parsed.changed !== "object" || parsed.changed === null) return undefined;
    const held = new Map<string, Map<string, FileFingerprint>>();
    for (const [key, files] of Object.entries(parsed.changed).slice(0, 64)) {
      if (typeof files !== "object" || files === null) continue;
      const valid = Object.entries(files as Record<string, unknown>).filter(([path, fingerprint]) => isBaselinePath(path) && typeof fingerprint === "string" && FINGERPRINT.test(fingerprint)).slice(0, INSTALL_BASELINE_MAX_PATHS);
      held.set(key, new Map(valid as Array<[string, FileFingerprint]>));
    }
    return held;
  } catch {
    return undefined;
  }
}

/**
 * What already differed from each checkout before the install began. Taken once and kept in the workspace's own `.agentx` (a preparation that is resumed after its install ran would otherwise see the install's files as
 * already there and take them for the task's); a resumed preparation reads the kept state. A kept state that cannot be read counts as not kept: the capture is taken again.
 */
export async function loadOrCaptureBefore(rootPath: string, repositoryPaths: readonly string[]): Promise<Map<string, Map<string, FileFingerprint>>> {
  const file = join(rootPath, BEFORE_FILE);
  const kept = await readKeptBefore(file);
  if (kept !== undefined) return kept;
  const held = await captureChangedFiles(rootPath, repositoryPaths);
  try {
    await mkdir(dirname(file), { recursive: true });
    const temporary = `${file}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify({ schemaVersion: 1, changed: Object.fromEntries([...held].map(([key, files]) => [key, Object.fromEntries(files)])) })}\n`, { mode: 0o600 });
    await rename(temporary, file);
  } catch { /* the capture still serves this attempt */ }
  return held;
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

/** The repository a claim names and the path inside it: `<record key>/<file>` names one repository; a bare path applies to every repository the task changed. */
function claimTargetOf(keys: readonly string[], claim: string): { key?: string; path: string } {
  const key = [...keys].filter((candidate) => candidate !== "." && claim.startsWith(`${candidate}/`)).sort((a, b) => b.length - a.length)[0];
  return key === undefined ? { path: claim } : { key, path: claim.slice(key.length + 1) };
}

/** Whether the task changed the repository: what a snapshot of it holds (the install's files left out) is not what its base holds. */
async function repositoryChangedByTask(root: string, key: string, record: RepositoryRecord): Promise<boolean> {
  try {
    const directory = key === "." ? root : join(root, key);
    return await withIsolatedGit(directory, "write", async (git) => {
      const base = record.base ?? await git.headCommit();
      const baseTree = (await git.text(["rev-parse", `${base}^{tree}`], { index: "none" })).trim();
      return (await snapshotTree(git, await git.headCommit(), base, { installBaselineRoot: root })) !== baseTree;
    });
  } catch {
    return false;
  }
}

/** Whether the file is the task's own (it made or changed it) rather than the install's untouched one: it is not in the record, or it no longer holds what the record says. */
async function fileMadeByTask(root: string, key: string, record: RepositoryRecord, path: string): Promise<boolean> {
  const recorded = record.files[path];
  const directory = key === "." ? root : join(root, key);
  const now = await withIsolatedGit(directory, "read", async (git) => (await fingerprintsOf(git, [path])).get(path)).catch(() => undefined);
  if (now === undefined) return false;
  return recorded === undefined ? now !== "deleted" : now !== recorded;
}

/** Whether a claim of `path` in the repository `key` is believed: one that names its repository is the coder's own word; a bare one only in a repository the task changed (or, in a workspace of one repository, for a file it made or changed there). */
async function claimBelieved(root: string, key: string, record: RepositoryRecord, path: string, named: boolean, single: boolean, changed: Map<string, boolean>): Promise<boolean> {
  if (named) return true;
  if (!changed.has(key)) changed.set(key, await repositoryChangedByTask(root, key, record));
  // A file the task made or changed counts for an unchanged repository only when the workspace has one repository: with several, the claim may be meant for another, and naming the repository is how to reach this one.
  return changed.get(key)! || (single && fileMadeByTask(root, key, record, path));
}

/**
 * Takes the files the coder claimed out of the record for good: they are part of its change from now on, in every snapshot, even a lockfile the repository did not have. A bare claim reaches a repository only when the
 * task changed it (or made or changed that very file there): a repository the task never touched does not get a pull request for the install's file, whatever the claim says. `<repository path>/<file>` names one
 * repository. `repositoryCount` is how many repositories the project has (the record may hold fewer, one that could not be recorded having no key); "one repository" is decided from it. Never throws. Returns the claimed paths (with their repository) that were left out until now.
 */
export async function claimInstallFiles(rootPath: string, paths: readonly string[], repositoryCount?: number): Promise<string[]> {
  if (paths.length === 0) return [];
  try {
    const root = await realpath(rootPath);
    const record = await readInstallRecord(root);
    if (record === undefined) return [];
    const keys = Object.keys(record.repositories);
    const changed = new Map<string, boolean>();
    const taken: string[] = [];
    for (const claim of paths) {
      const target = claimTargetOf(keys, claim);
      for (const key of target.key === undefined ? keys : [target.key]) {
        const repository = record.repositories[key]!;
        const known = repository.files[target.path] !== undefined || isLockfilePath(target.path);
        if (repository.claimed.includes(target.path) || !known || !(await claimBelieved(root, key, repository, target.path, target.key !== undefined, (repositoryCount ?? keys.length) === 1, changed))) continue;
        delete repository.files[target.path];
        repository.claimed.push(target.path);
        taken.push(`${key}/${target.path}`);
      }
    }
    if (taken.length > 0) await writeRecord(root, record.repositories);
    return taken;
  } catch {
    return [];
  }
}

/**
 * What the agent is told about the files left out of its change (empty text for a task that writes no code, or a workspace with no record): which files setup left, the rule for a lockfile a repository does not have (it
 * applies whether or not setup left anything), and how to say a file is part of its task. Starts with a blank line, ready to append.
 */
export async function installLeftOutPrompt(rootPath: string, mode: string): Promise<string> {
  if (mode !== "IMPLEMENT") return "";
  const record = await readInstallRecord(rootPath).catch(() => undefined);
  const entries = Object.entries(record?.repositories ?? {});
  if (entries.length === 0) return "";
  const rows = entries.filter(([, repository]) => repository.summary.createdCount > 0 || repository.summary.rewritten > 0 || repository.summary.removed > 0);
  const lines = rows.slice(0, 10).map(([key, repository]) => {
    const { created, createdCount, rewritten, removed } = repository.summary;
    const parts = [
      createdCount === 0 ? undefined : `created ${created.join(", ")}${createdCount > created.length ? ` and ${createdCount - created.length} more` : ""}`,
      rewritten === 0 ? undefined : `changed ${rewritten} tracked file${rewritten === 1 ? "" : "s"}`,
      removed === 0 ? undefined : `removed ${removed} tracked file${removed === 1 ? "" : "s"}`,
    ].filter((part) => part !== undefined);
    return `- ${key}: setup ${parts.join(", ")}`;
  });
  const example = `${entries[0]![0]}/package-lock.json`;
  return "\n\n" + [
    ...(lines.length === 0 ? [] : ["Rovara's setup ran the project's install steps before you started. It left these files behind; they are not part of your change. A file listed here stays out of the pull request while you leave it as setup left it. If you edit a tracked file, your edit ships, a lockfile the repository already has included, so revert accidental churn such as a lockfile an install you ran rewrote:", ...lines]),
    "A lockfile the repository does not have yet (a new package-lock.json, yarn.lock or pnpm-lock.yaml, in any folder) is left out of the pull request unless the task asks for it, even when you create it by adding a dependency.",
    `If the task needs a left-out file kept (a new lockfile it asks for, or setup's version of a file it changed or removed), add a claim: end your final message with a line like "${SETUP_FILE_KEPT_PREFIX} <repository path>/<file> :: <why>", for example "${SETUP_FILE_KEPT_PREFIX} ${example} :: the task asks for a lockfile". Without a claim, a file setup left stays out of the pull request.`,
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
 * change. A path Git quotes is read back first (`withoutInstallOnlyLines`).
 */
export async function statusWithoutInstallOnly(directory: string, rootPath: string, status: string, environmentRoots?: readonly string[]): Promise<string> {
  if (status.trim() === "") return status;
  let record: RepositoryRecord | undefined;
  try {
    record = await readRepositoryRecord(await realpath(rootPath), await realpath(directory));
  } catch {
    record = undefined;
  }
  // HO-12: what sits under an environment folder the base does not track is never the task's change, with or without a record (environment-folders.ts).
  const roots = environmentRoots ?? await environmentRootsIn(directory, record?.base, statusPathsOf(status));
  const left = withoutEnvironmentLines(status, roots);
  if (record === undefined) return left;
  try {
    return withoutInstallOnlyLines(left, await installOnlyPathsOf(directory, rootPath), new Set(record.claimed));
  } catch {
    return left;
  }
}

/** The paths a `git status --porcelain=v1` (or `--short`) text names, read back from Git's quoting; a rename line (`old -> new`) is left out, so it is never hidden. */
export function statusPathsOf(status: string): string[] {
  return status.split("\n").filter((line) => line.length > 3 && !line.slice(3).includes(" -> ")).map((line) => unquoteGitPath(line.slice(3))).filter((path) => path !== "");
}

/** The status text without the lines of files under `roots` (a rename line is kept: it is never hidden). */
export function withoutEnvironmentLines(status: string, roots: readonly string[]): string {
  if (roots.length === 0) return status;
  return status.split("\n").filter((line) => line.length <= 3 || line.slice(3).includes(" -> ") || !isUnderAnyRoot(unquoteGitPath(line.slice(3)), roots)).join("\n");
}

/**
 * The environment folders of the repository in `directory` that hold any of `paths` and that `base` (the task's base commit; else HEAD) tracks nothing at (environment-folders.ts). Never throws: a repository Git cannot read
 * has none, so nothing is hidden.
 */
export async function environmentRootsIn(directory: string, base: string | undefined, paths: readonly string[]): Promise<string[]> {
  if (paths.length === 0) return [];
  try {
    // Most statuses hold no environment folder at all: that is decided from the disk alone, and Git is asked what the base tracks only when one is there.
    if ((await environmentRootsOf(directory, paths, async () => false)).length === 0) return [];
    return await withIsolatedGit(directory, "read", async (git) => environmentRootsOf(git.layout.workTree, paths, baseTracksWith(git, base ?? await git.headCommit())));
  } catch {
    return [];
  }
}

/**
 * The status text without the lines of `only` (`XY path`, or `?? path`) and without an untracked lockfile that was not claimed. Git quotes a path with a space or a non-ASCII letter in `status --short`, so the path is
 * read back before it is compared (beta 1212: `.venv/.../launcher manifest.xml` stayed in the status and was listed as a file the plan did not name).
 */
export function withoutInstallOnlyLines(status: string, only: readonly string[], claimed: ReadonlySet<string> = new Set()): string {
  const left = new Set(only);
  const hidden = (line: string): boolean => {
    const path = line.length > 3 ? unquoteGitPath(line.slice(3)) : "";
    return path !== "" && (left.has(path) || (line.startsWith("?? ") && isLockfilePath(path) && !claimed.has(path) && basename(path) !== ""));
  };
  return status.split("\n").filter((line) => !hidden(line)).join("\n");
}

/** What the preparation's outcome says about the files setup left: one row per repository that has any, under the repository's name in the project. */
export function leftOutOutcomeOf(repositories: ReadonlyArray<{ name: string; path: string }>, recorded: readonly RecordedLeftOut[]): SetupLeftOut[] {
  const rows: SetupLeftOut[] = [];
  for (const entry of recorded) {
    const name = repositories.find((repository) => repository.path === entry.path)?.name;
    if (name === undefined || !PLAIN.test(name) || (entry.createdCount === 0 && entry.rewritten === 0 && entry.removed === 0 && entry.overflow === 0)) continue;
    rows.push({ repo: name, created: entry.created, createdCount: entry.createdCount, rewritten: entry.rewritten, removed: entry.removed, ...(entry.overflow > 0 ? { overflow: entry.overflow } : {}) });
  }
  return rows.slice(0, 10);
}

/**
 * Whether the lockfile rule is in force in this workspace: whenever it holds a record. The snapshot leaves out every lockfile the base lacks, in any folder (a new `api/package-lock.json` in a repository that tracks
 * `web/package-lock.json` included), and the pull request line is written before the task runs, when it cannot know which one will be left out.
 */
export async function lockfileRuleApplies(rootPath: string): Promise<boolean> {
  return Object.keys((await readInstallRecord(rootPath))?.repositories ?? {}).length > 0;
}

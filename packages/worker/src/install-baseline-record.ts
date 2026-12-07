// The end of a preparation records what its install and setup steps left in each repository, so no snapshot takes it for the task's change (install-baseline.ts says why and how it is used).
//
// For each repository: the files that differ from the commit the preparation checked out (untracked files that Git does not ignore, and tracked files the steps rewrote), each with its content's fingerprint.
// Never throws: a repository Git cannot read, or a record that cannot be written, is a repository with no baseline, which is how every snapshot behaved before it existed.
import { mkdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { INSTALL_BASELINE_FILE, INSTALL_BASELINE_MAX_PATHS, fingerprintsOf, installOnlyPaths, isBaselinePath, readInstallBaseline, readInstallRecord, type FileFingerprint, type InstallBaselineFile } from "./install-baseline.js";
import { withIsolatedGit, type IsolatedGit } from "./isolated-git.js";

const GIT_OUTPUT_MAX_BYTES = 16 * 1024 * 1024;

/** The paths (relative to the repository) that differ from the checked-out commit now: untracked, not ignored, and tracked with other content. Folders and links are not listed. */
async function changedPathsOf(git: IsolatedGit): Promise<string[]> {
  await git.text(["read-tree", await git.headCommit()]);
  const options = { index: "temporary", maxBuffer: GIT_OUTPUT_MAX_BYTES, timeout: 120_000 } as const;
  const untracked = await git.text(["ls-files", "-z", "--others", "--exclude-standard"], options);
  // `diff` (not `diff-files`): it compares the content of a file whose stat data differs, so a file that only looks touched after the read-tree is not listed.
  const modified = await git.text(["diff", "-z", "--name-only", "--no-renames", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all"], options);
  return [...new Set([...untracked.split("\0"), ...modified.split("\0")].filter((path) => path !== ""))];
}

/** One repository's record: each changed regular file and what it holds, up to the bound. */
async function baselineOf(directory: string): Promise<Record<string, FileFingerprint>> {
  return withIsolatedGit(directory, "read", async (git) => {
    const paths = (await changedPathsOf(git)).filter(isBaselinePath).sort().slice(0, INSTALL_BASELINE_MAX_PATHS);
    return Object.fromEntries(await fingerprintsOf(git, paths));
  });
}

/**
 * Records, for each repository (its path relative to the workspace root), the files the preparation's steps left, replacing any earlier record of that repository. Call it once the steps and readiness commands
 * have ended and nothing else is running in the workspace. Never throws; `onDiagnostic` hears of a repository it could not read.
 */
export async function recordInstallBaseline(rootPath: string, repositoryPaths: readonly string[], onDiagnostic?: (message: string) => void): Promise<void> {
  try {
    const root = await realpath(rootPath);
    const file = join(root, INSTALL_BASELINE_FILE);
    const repositories: InstallBaselineFile["repositories"] = { ...(await readInstallRecord(file))?.repositories };
    for (const path of repositoryPaths) {
      const directory = resolve(root, path);
      const key = relative(root, directory) || ".";
      try {
        const real = await realpath(directory);
        repositories[relative(root, real) || "."] = await baselineOf(real);
      } catch {
        // An earlier record of this repository (a workspace that was prepared again) is not trusted when this one could not be made.
        delete repositories[key];
        onDiagnostic?.("Rovara could not record what the install left in a repository, so every file there counts as the task's change");
      }
    }
    await mkdir(dirname(file), { recursive: true });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify({ schemaVersion: 1, repositories } satisfies InstallBaselineFile)}\n`, { mode: 0o600 });
      await rename(temporary, file);
    } finally {
      await rm(temporary, { force: true });
    }
  } catch {
    onDiagnostic?.("Rovara could not record what the install left in the workspace, so every file counts as the task's change");
  }
}

/** The files of the repository in `directory` that the install left and the task has not touched; empty (and no Git is started) when the workspace holds no record for it. Never throws. */
export async function installOnlyPathsOf(directory: string): Promise<string[]> {
  try {
    if ((await readInstallBaseline(await realpath(directory))).size === 0) return [];
    return await withIsolatedGit(directory, "read", (git) => installOnlyPaths(git));
  } catch {
    return [];
  }
}

/** A `git status --porcelain=v1` text without the lines of files the install left and the task has not touched: what it says is the task's own change. A path Git quotes is kept (it is never hidden on a guess). */
export async function statusWithoutInstallOnly(directory: string, status: string): Promise<string> {
  if (status.trim() === "") return status;
  return withoutInstallOnlyLines(status, await installOnlyPathsOf(directory));
}

/** The status text without the lines of `only` (`XY path`, or `?? path`). */
export function withoutInstallOnlyLines(status: string, only: readonly string[]): string {
  if (only.length === 0) return status;
  const left = new Set(only);
  return status.split("\n").filter((line) => !(line.length > 3 && left.has(line.slice(3)))).join("\n");
}

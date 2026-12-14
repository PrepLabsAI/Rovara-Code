// Spec 051 D-16 (#290): AgentX measures an agent command's before result itself, on the code as it was before the task,
// so the regression rule no longer depends on the agent testing before it edits. For the length of the before runs, each
// repository's files are put back to its starting commit, then the agent's files are restored and checked to be exact.
//
// Only Git's object store and a private ref are written: the repository's own index, HEAD, branches and stash are never
// touched, and ignored files (built extensions, node_modules, virtual environments) stay as they are, so the before runs
// use the same environment as the agent's. The agent's files are kept under ORIGINAL_CODE_REF until they are restored,
// so a worker that stops mid-way loses nothing: recoverAgentFiles puts them back before the next task.
import { realpath, rmdir, unlink } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { RunnerKillUnconfirmedError } from "../collected-process.js";
import { assertNoEmbeddedRepositories } from "../git.js";
import { addWorkTree, hiddenPathsOf } from "../isolated-git.js";
import { runIsolatedGit, withIsolatedRepository } from "../isolated-repository.js";
import { isTestPath } from "./test-paths.js";
import { withInlineTestsOf } from "./rust-inline-tests.js";

const MAX_GIT_OUTPUT_BYTES = 268_435_456;
const GIT_TIMEOUT_MS = 10 * 60_000;
const REGULAR_FILE_MODES: ReadonlySet<string> = new Set(["100644", "100755"]);
/** Holds the agent's files (a tree) while a repository shows its original code. Never a branch, so `git branch` stays quiet. */
export const ORIGINAL_CODE_REF = "refs/agentx/agent-files";
/** A gitlink (a submodule's commit): never written or deleted here. */
const GITLINK_MODE = "160000";

export interface OriginalCodeRepository {
  /** The repository's directory on the worker. */
  directory: string;
  /** The commit the task started from: the preparation commit, or an eval's base commit. */
  commit: string;
  /**
   * TESTPROOF: paths (relative to the repository's top level) that keep the agent's version while the rest shows the original code: a file the agent
   * added or changed is shown as the agent left it, and one the agent deleted stays deleted. Absent or empty: the whole original tree, as before.
   */
  overlay?: readonly string[];
  /**
   * ONE-PROOF-PATH P3: the overlay also holds the change's build files (the build-file guard's run). Only a label for what the clean proof round records (`base_with_head_build`); the in-place swap shows the overlay the same way.
   */
  withHeadBuild?: true;
}

export interface OriginalCode {
  /** Shows every repository's original code, runs `work`, and restores the agent's files exactly, even when `work` fails. */
  run<T>(work: () => Promise<T>): Promise<T>;
}

/**
 * An original-code provider whose every run first calls `before` (the stage deletes the candidate's own check reports, which the original-code round trip leaves where they are). The provider's own behaviour is unchanged.
 */
export function beforeOriginalRuns<Repositories>(provider: (repositories: Repositories) => OriginalCode, before: () => Promise<void>): (repositories: Repositories) => OriginalCode {
  return (repositories) => {
    const inner = provider(repositories);
    return { run: async (work) => { await before(); return await inner.run(work); } };
  };
}

/** The agent's files could not be restored exactly. They are kept under ORIGINAL_CODE_REF; the task must not go on. */
export class AgentFilesRestoreError extends Error {
  /** True when the files were not restored because a command that was stopped could not be confirmed stopped (nothing in the workspace may be touched). */
  readonly unconfirmedStop: boolean;
  constructor(message: string, options: { unconfirmedStop?: boolean } = {}) {
    super(message);
    this.name = "AgentFilesRestoreError";
    this.unconfirmedStop = options.unconfirmedStop === true;
  }
}

/**
 * An error a caller of `OriginalCode.run` (or of a check round) must NOT absorb: the workspace is not in a state anyone may trust, so the task
 * must stop and nothing may read or write the workspace on its way out. Either the agent's files could not be put back, or a command that
 * was stopped could not be confirmed stopped and may still be writing (FIX-RUNNER-ABORT-JOIN).
 */
export function isWorkspaceUnsafe(error: unknown): boolean {
  return error instanceof AgentFilesRestoreError || error instanceof RunnerKillUnconfirmedError;
}

/** The narrower case: a stopped command could not be confirmed stopped, so a caller's own clean-up must not write the workspace either. */
export function isUnconfirmedStop(error: unknown): boolean {
  return error instanceof RunnerKillUnconfirmedError || (error instanceof AgentFilesRestoreError && error.unconfirmedStop);
}

export function gitOriginalCode(repositories: readonly OriginalCodeRepository[]): OriginalCode {
  return {
    async run<T>(work: () => Promise<T>): Promise<T> {
      const swapped: { directory: string; agentTree: string }[] = [];
      let result: { value: T } | undefined;
      let workError: unknown;
      try {
        for (const repository of repositories) {
          const directory = await git(repository.directory, ["rev-parse", "--show-toplevel"]);
          const agentTree = await workingTree(directory);
          const originalTree = await git(directory, ["rev-parse", "--verify", `${repository.commit}^{tree}`]);
          const shownTree = repository.overlay === undefined || repository.overlay.length === 0
            ? originalTree : await overlayTree(directory, originalTree, agentTree, repository.overlay);
          if (agentTree === shownTree) continue;
          // The agent's files are safe in the object store before any of them is changed.
          await git(directory, ["update-ref", ORIGINAL_CODE_REF, agentTree]);
          swapped.push({ directory, agentTree });
          await writeTree(directory, agentTree, shownTree);
        }
        result = { value: await work() };
      } catch (error) {
        workError = error;
      }
      // FIX-RUNNER-ABORT-JOIN: work stopped a command that could not be confirmed stopped, so it may still be writing this tree. Restoring now
      // would race it, and a restore it then overwrote would be trusted. Nothing is touched: the agent's files stay under ORIGINAL_CODE_REF
      // (recoverAgentFiles puts them back before the next task) and the task must not go on, as for any restore that failed.
      if (workError instanceof RunnerKillUnconfirmedError && swapped.length > 0) {
        throw new AgentFilesRestoreError(`Rovara could not confirm that the command it ran on the original code stopped, so it did not restore the agent's files; they are kept under ${ORIGINAL_CODE_REF}.`, { unconfirmedStop: true });
      }
      // Restore in reverse order; every repository is tried even when one fails.
      const failures: string[] = [];
      for (const { directory, agentTree } of swapped.reverse()) {
        try {
          await restore(directory, agentTree);
        } catch (error) {
          failures.push(`${directory}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (failures.length > 0) {
        throw new AgentFilesRestoreError(`Rovara could not restore the agent's files after running the original code; they are kept under ${ORIGINAL_CODE_REF}. ${failures.join("; ")}`);
      }
      if (result === undefined) throw workError;
      return result.value;
    },
  };
}

/**
 * Runs `work` on the agent's own files and puts them back exactly afterwards: whatever `work` wrote to the working tree (a started app's lockfile, a generated type file, a database file, a file it created) is undone, and the
 * tree must equal the one recorded before (checked, as `gitOriginalCode` checks it). The agent's tree is kept under ORIGINAL_CODE_REF while `work` runs, so a worker that stops meanwhile is recovered by `recoverAgentFiles`.
 * Fails closed like `gitOriginalCode`: a restore that fails, or a command that was stopped without the stop being confirmed, is an `AgentFilesRestoreError` (the task must not go on). A `work` that fails with another error
 * is thrown again once the files are back.
 */
export async function keepingAgentTree<T>(directories: readonly string[], work: () => Promise<T>): Promise<T> {
  const kept: { directory: string; agentTree: string }[] = [];
  let result: { value: T } | undefined;
  let workError: unknown;
  try {
    for (const entry of directories) {
      const directory = await git(entry, ["rev-parse", "--show-toplevel"]);
      if (kept.some((other) => other.directory === directory)) continue;
      const agentTree = await workingTree(directory);
      // The agent's files are safe in the object store before `work` can change any of them.
      await git(directory, ["update-ref", ORIGINAL_CODE_REF, agentTree]);
      kept.push({ directory, agentTree });
    }
    result = { value: await work() };
  } catch (error) {
    workError = error;
  }
  // As in `gitOriginalCode`: a command that could not be confirmed stopped may still be writing, so nothing is restored (the agent's files stay under the ref) and the task must not go on.
  if (workError instanceof RunnerKillUnconfirmedError && kept.length > 0) {
    throw new AgentFilesRestoreError(`Rovara could not confirm that the command it ran stopped, so it did not restore the agent's files; they are kept under ${ORIGINAL_CODE_REF}.`, { unconfirmedStop: true });
  }
  const failures: string[] = [];
  for (const { directory, agentTree } of kept.reverse()) {
    try {
      await restore(directory, agentTree);
    } catch (error) {
      failures.push(`${directory}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (failures.length > 0) throw new AgentFilesRestoreError(`Rovara could not restore the agent's files after running the app; they are kept under ${ORIGINAL_CODE_REF}. ${failures.join("; ")}`);
  if (result === undefined) throw workError;
  return result.value;
}

/**
 * Puts back the agent's files a stopped worker left under ORIGINAL_CODE_REF, before a task starts. Returns the
 * directories it restored. A repository without the ref is left alone.
 */
export async function recoverAgentFiles(directories: readonly string[]): Promise<string[]> {
  const recovered: string[] = [];
  for (const repositoryDirectory of directories) {
    let directory: string;
    let agentTree: string;
    try {
      directory = await git(repositoryDirectory, ["rev-parse", "--show-toplevel"]);
      agentTree = await git(directory, ["rev-parse", "--verify", "--quiet", ORIGINAL_CODE_REF]);
    } catch {
      continue;
    }
    if (agentTree === "") continue;
    await restore(directory, agentTree);
    recovered.push(directory);
  }
  return recovered;
}

/** Makes the working tree equal `agentTree`, checks it, and only then drops the ref that keeps it. */
async function restore(directory: string, agentTree: string): Promise<void> {
  await writeTree(directory, await workingTree(directory), agentTree);
  const now = await workingTree(directory);
  if (now !== agentTree) throw new Error(`the files differ from the agent's after restoring (${now} is not ${agentTree})`);
  await git(directory, ["update-ref", "-d", ORIGINAL_CODE_REF]);
}

/**
 * The tree of the working tree as it is: tracked files as they are now, and untracked files that are not ignored.
 * Built in a copy of the index, so the repository's own index is never changed and unchanged files are not rehashed.
 */
async function workingTree(directory: string): Promise<string> {
  // In a throwaway repository that never reads the workspace repository's config (isolated-repository.ts), on a copy of the repository's index.
  return withIsolatedRepository(directory, "write", { index: "work" }, async (repository) => {
    const gitlinks = await assertNoEmbeddedRepositories(repository.layout.workTree, repository.env("work"), repository.location, repository.workTreeCwd);
    await addWorkTree(repository, "work", gitlinks);
    return (await repository.text(["write-tree"], { index: "work", maxBuffer: MAX_GIT_OUTPUT_BYTES })).trim();
  });
}

/**
 * X3 Rust: a source file whose tests live in the file itself (`#[cfg(test)] mod tests`) is shown as the ORIGINAL file with the agent's test blocks, never as the agent's whole file (that would carry the change's code over the original
 * code). The merged text's blob id, or undefined when the path is not such a file (a test path, another language, a file the original lacks, or one whose test blocks the agent did not write).
 */
async function inlineTestsBlob(directory: string, originalTree: string, agent: { mode: string; oid: string }, path: string): Promise<string | undefined> {
  if (!path.endsWith(".rs") || isTestPath(path)) return undefined;
  const listed = (await git(directory, ["ls-tree", "-z", originalTree, "--", path], {}, false)).split("\0").find((line) => line.slice(line.indexOf("\t") + 1) === path);
  if (listed === undefined) return undefined;
  // A link or a folder on either side: neither the agent's whole file (it carries the change's code) nor a merge of a link's target will do.
  if (!REGULAR_FILE_MODES.has(listed.split(" ")[0]!) || !REGULAR_FILE_MODES.has(agent.mode)) throw new Error("a Rust source file with tests of the change is not a plain file");
  const original = await git(directory, ["cat-file", "blob", listed.slice(0, listed.indexOf("\t")).split(" ")[2]!], {}, false);
  const candidate = await git(directory, ["cat-file", "blob", agent.oid], {}, false);
  const merged = withInlineTestsOf(original, candidate);
  return merged === candidate ? undefined : (await git(directory, ["hash-object", "-w", "--stdin"], {}, true, merged)).trim();
}

/**
 * The original tree with `paths` taken from the agent's tree: a path the agent's tree has (a file, in any directory) is set to the agent's version,
 * and one it lacks is removed. Built in a throwaway index, so the repository's own index is never touched. A submodule (gitlink) path is left as it is.
 */
async function overlayTree(directory: string, originalTree: string, agentTree: string, paths: readonly string[]): Promise<string> {
  const entries: string[] = [];
  for (const path of paths) {
    const listed = (await git(directory, ["ls-tree", "-z", agentTree, "--", path], {}, false)).split("\0").filter((entry) => entry !== "");
    // `ls-tree <tree> -- <path>` lists the path itself (a file), or the entries directly under it when it is a directory: only an exact file path counts.
    const entry = listed.find((line) => line.slice(line.indexOf("\t") + 1) === path);
    if (entry === undefined) {
      entries.push(`0 ${"0".repeat(originalTree.length)}\t${path}`);
      continue;
    }
    const [mode, type, oid] = entry.slice(0, entry.indexOf("\t")).split(" ");
    if (type !== "blob" || mode === GITLINK_MODE || oid === undefined) continue;
    entries.push(`${mode} ${await inlineTestsBlob(directory, originalTree, { mode: mode!, oid }, path) ?? oid}\t${path}`);
  }
  return withIsolatedRepository(directory, "write", {}, async (repository) => {
    await repository.text(["read-tree", originalTree], { index: "temporary", maxBuffer: MAX_GIT_OUTPUT_BYTES });
    if (entries.length > 0) {
      await repository.text(["update-index", "-z", "--index-info"], { index: "temporary", maxBuffer: MAX_GIT_OUTPUT_BYTES, input: `${entries.join("\0")}\0` });
    }
    return (await repository.text(["write-tree"], { index: "temporary", maxBuffer: MAX_GIT_OUTPUT_BYTES })).trim();
  });
}

/**
 * Changes the working tree from `from` to `to`, touching only the paths that differ: files only in `from` are deleted
 * (with any directory left empty), and files in `to` that are new or changed are written from Git's object store.
 * `directory` is the repository's top level, which the paths in both trees are relative to. Hidden paths are never touched.
 */
async function writeTree(directory: string, from: string, to: string): Promise<void> {
  // A hidden path (a check's report file) is not part of the working-tree view: both trees hold the entry the repository has for it, never the file on disk. Where the two trees differ at such a path
  // (the agent committed it, or the original commit lacks it), the file on disk is the agent's and is left exactly as it is, not deleted and not written over.
  const hidden = hiddenPathsOf(await realpath(directory).catch(() => directory));
  const raw = await git(directory, ["diff-tree", "-r", "-z", "--no-renames", "--raw", from, to], {}, false);
  const remove: string[] = [];
  const write: string[] = [];
  const fields = raw.split("\0");
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const header = fields[index]!;
    const path = fields[index + 1]!;
    const [fromMode, toMode, , , status] = header.replace(/^:/, "").split(" ");
    if (fromMode === GITLINK_MODE || toMode === GITLINK_MODE || path === "" || hidden.has(path)) continue;
    if (status === "D") remove.push(path);
    else write.push(path);
  }
  for (const path of remove) await removeFile(directory, path);
  if (write.length === 0) return;
  // The files are written from Git's object store with no filter of the repository's: none is defined in the throwaway repository.
  await withIsolatedRepository(directory, "read", {}, async (repository) => {
    await repository.text(["read-tree", to], { index: "temporary", maxBuffer: MAX_GIT_OUTPUT_BYTES });
    await repository.text(["checkout-index", "--force", "-z", "--stdin"], { index: "temporary", maxBuffer: MAX_GIT_OUTPUT_BYTES, input: `${write.join("\0")}\0` });
  });
}

async function removeFile(root: string, path: string): Promise<void> {
  const target = resolve(root, path);
  const fromRoot = relative(root, target);
  if (fromRoot === "" || fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) return;
  await unlink(target).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
  // Directories the file leaves empty go too, up to the repository root; a directory with anything left stays.
  for (let parent = dirname(target); parent !== root && parent.startsWith(`${root}${sep}`); parent = dirname(parent)) {
    try {
      await rmdir(parent);
    } catch {
      break;
    }
  }
}

/**
 * Runs one Git command for the repository `directory` names, in a throwaway repository that never reads the repository's own config, hooks or attributes files
 * (isolated-repository.ts), starting in the work tree. `env` is ignored: the throwaway repository's environment is the worker's own. Exported for tests.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export async function git(directory: string, args: string[], _env: Record<string, string> = {}, trim = true, input?: string): Promise<string> {
  const stdout = await runIsolatedGit(directory, args, { timeout: GIT_TIMEOUT_MS, maxBuffer: MAX_GIT_OUTPUT_BYTES, cwd: "worktree", ...(input === undefined ? {} : { input }) });
  return trim ? stdout.trim() : stdout;
}

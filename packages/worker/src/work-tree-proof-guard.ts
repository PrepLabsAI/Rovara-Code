// Hotfix H2 safety tightening (security review of PR #2261): a comparison made in the work tree never proves a change whose candidate left out an environment folder the CODER made.
//
// The environment-folders rule (environment-folders.ts) takes files under an environment folder the base does not track out of the candidate, so they are never pushed. A proof round runs over a clean checkout of the candidate commit,
// which does not hold them. But when no proof round can be made (no sandbox image, a dev container, an unsupported stack, a fallback of the build's clean re-run), the checks and the comparison run in the work tree, where those files
// still are: a coder could plant code there (a `sitecustomize.py` in a `.venv` it made, a `node_modules/<package>` the tests import) that makes a test fail on the original code and pass now, and the pushed code would not hold it.
//
// THE RULE. When the comparison was made in the work tree and any repository has an environment folder the coder made (one the base does not track, that holds a new or changed file, and under which setup's install record holds no
// file), the test proof is read as not proven: every measured item becomes `not_checked` with the typed reason `hidden_environment_in_work_tree`, and the control runs a keep reading would use are dropped. A folder setup made (the
// HO-12 `.venv` that the coder installed more into) keeps today's reading: setup made it, so it is the environment the checks are meant to run in. When the folders cannot be read, the proof is withheld too (fail closed).
// Only ever takes a proof away; a comparison made on a clean proof round is never touched.
//
// REGENERABLE CACHES (`__pycache__`, and any folder marked with a signed `CACHEDIR.TAG`: pytest's, mypy's, ruff's caches, cargo's `target`). A test or lint run writes them, so in a repository that does not ignore them every
// work-tree comparison would be withheld. They are never simply skipped: a planted `.pyc` or cache entry is the same attack. Their contents are regenerable by definition (the cache-tag standard says so; Python writes bytecode
// again), so before the CHECKS stage's fallback checks run, every such folder that is untracked and that the base does not track is DELETED, and the fallback runners run each project command with PYTHONDONTWRITEBYTECODE=1.
// Nothing the coder left in them reaches a check. What Rovara's own checks write there again is deleted once more right before the guard reads the folders, so only folders that are not regenerable caches (a virtual
// environment, `node_modules`, ...) decide.
import { lstat, realpath, rm } from "node:fs/promises";
import { join, sep } from "node:path";
import type { TestProof } from "@agentx/contracts";
import type { CheckRunners } from "./verification/checks.js";
import { readRepositoryRecord } from "./install-baseline.js";
import { statusPathsOf } from "./install-baseline-record.js";
import { withIsolatedGit } from "./isolated-git.js";
import { runIsolatedGit } from "./isolated-repository.js";
import { baseTracksWith, environmentRootsOf, hasCacheTag, isUnderRoot } from "./environment-folders.js";

export const HIDDEN_ENVIRONMENT_REASON = "hidden_environment_in_work_tree" as const;

/** The progress line a withheld proof is said with (no folder name: a coder chooses those). */
export const HIDDEN_ENVIRONMENT_SENTENCE = "Rovara ran these checks in the task's own workspace because it could not make a clean copy, and the change leaves out environment folders the agent made there, so the comparison with the original code is not counted as proof.";

export interface GuardedRepository { directory: string; baseCommitSha?: string | undefined }

/** The folder name Python writes bytecode into. */
const BYTECODE_FOLDER = "__pycache__";

/**
 * The regenerable cache folders that hold an untracked file (the shallowest on each path: a `__pycache__`, or a folder with a signed `CACHEDIR.TAG`), among those the base does not track. Throws when Git cannot read the repository.
 */
async function untrackedCacheFolders(repository: GuardedRepository): Promise<string[]> {
  const status = await runIsolatedGit(repository.directory, ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=dirty"], { timeout: 30_000, maxBuffer: 64 * 1024 * 1024 });
  const untrackedPaths = statusPathsOf(status.split("\n").filter((line) => line.startsWith("?? ")).join("\n"));
  const folders = new Set<string>();
  const tagged = new Map<string, boolean>();
  const isCache = async (folder: string): Promise<boolean> => {
    if (folder.split("/").at(-1) === BYTECODE_FOLDER) return true;
    if (!tagged.has(folder)) tagged.set(folder, await hasCacheTag(join(repository.directory, folder)));
    return tagged.get(folder) === true;
  };
  for (const path of untrackedPaths) {
    if ([...folders].some((folder) => isUnderRoot(path, folder))) continue;
    const segments = path.split("/");
    for (let at = 1; at < segments.length; at += 1) {
      const folder = segments.slice(0, at).join("/");
      if (await isCache(folder)) { folders.add(folder); break; }
    }
  }
  if (folders.size === 0) return [];
  return await withIsolatedGit(repository.directory, "read", async (git) => {
    const tracks = baseTracksWith(git, repository.baseCommitSha ?? await git.headCommit());
    const untracked: string[] = [];
    for (const folder of folders) if (!(await tracks(folder))) untracked.push(folder);
    return untracked;
  });
}

/**
 * Deletes every untracked regenerable cache folder the base does not track (`untrackedCacheFolders`), in each repository: a plain folder inside the repository only, never through a link. Run before the fallback checks and again before
 * the guard reads the folders. Never throws: a folder left behind is seen by the guard, which then withholds the proof. Returns how many folders it deleted.
 */
export async function purgeRegenerableCaches(repositories: readonly GuardedRepository[]): Promise<number> {
  let purged = 0;
  for (const repository of repositories) {
    try {
      const root = await realpath(repository.directory);
      for (const folder of await untrackedCacheFolders(repository)) {
        const path = join(root, folder);
        const stat = await lstat(path).catch(() => undefined);
        if (stat?.isDirectory() !== true || !(await realpath(path)).startsWith(`${root}${sep}`)) continue;
        await rm(path, { recursive: true, force: true });
        purged += 1;
      }
    } catch {
      // Left as it is: the guard sees it.
    }
  }
  return purged;
}

/** The runners with every project command run with PYTHONDONTWRITEBYTECODE=1 (the command's own variables otherwise kept), so a fallback round writes no `__pycache__`. */
export function withoutBytecodeWrites(runners: CheckRunners): CheckRunners {
  return { ...runners, runProjectCommand: (command, signal, session) => runners.runProjectCommand({ ...command, env: { ...(command.env ?? {}), PYTHONDONTWRITEBYTECODE: "1" } }, signal, session) };
}

/** The environment folders of one repository the coder made: those holding a new or changed file, untracked by the base, with no file of setup's install record under them. Throws when Git cannot read the repository. */
export async function coderEnvironmentRootsIn(rootPath: string, repository: GuardedRepository): Promise<string[]> {
  const status = await runIsolatedGit(repository.directory, ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=dirty"], { timeout: 30_000, maxBuffer: 64 * 1024 * 1024 });
  const paths = statusPathsOf(status);
  if (paths.length === 0) return [];
  // Most work trees hold no environment folder at all: that is decided from the disk alone.
  if ((await environmentRootsOf(repository.directory, paths, async () => false)).length === 0) return [];
  const record = await readRepositoryRecord(await realpath(rootPath), await realpath(repository.directory)).catch(() => undefined);
  const roots = await withIsolatedGit(repository.directory, "read", async (git) => environmentRootsOf(git.layout.workTree, paths, baseTracksWith(git, repository.baseCommitSha ?? record?.base ?? await git.headCommit())));
  const setupFiles = Object.keys(record?.files ?? {});
  return roots.filter((root) => !setupFiles.some((path) => isUnderRoot(path, root)));
}

/** Whether any repository holds an environment folder the coder made; true when it cannot be told (fail closed). */
export async function hasCoderEnvironment(rootPath: string, repositories: readonly GuardedRepository[]): Promise<boolean> {
  try {
    for (const repository of repositories) if ((await coderEnvironmentRootsIn(rootPath, repository)).length > 0) return true;
    return false;
  } catch {
    return true;
  }
}

/** The proof read as not proven: every measured item `not_checked` with the typed reason, no control runs or build reading. Items that are not test checks stay as they are; a proof with nothing measured is returned unchanged. */
export function withheldForHiddenEnvironment(proof: TestProof): TestProof {
  if (proof.status === "no_changed_tests" && proof.items.length === 0) return proof;
  const rest: TestProof = { ...proof };
  delete rest.controlRuns;
  delete rest.readOnHeadBuild;
  return {
    ...rest,
    status: "not_checked",
    note: HIDDEN_ENVIRONMENT_REASON,
    items: proof.items.map((item) => (item.verdict === "not_applicable" ? item : { ...item, verdict: "not_checked", reason: HIDDEN_ENVIRONMENT_REASON })),
  };
}

/**
 * Measures a comparison and returns the proof as it may be kept: unchanged when it was made on a clean proof round or no coder-made environment folder is in the work tree, else withheld (said once on the timeline, and only when it
 * took a measurement away). The folders are read BEFORE the comparison runs, while the work tree holds the candidate; `measure` is told, so it does not post its own counts for a proof that will not stand.
 */
export async function guardedWorkTreeProof<Proof extends TestProof>(input: {
  clean: boolean; rootPath: string; repositories: readonly GuardedRepository[]; say?: ((message: string) => Promise<unknown>) | undefined; measure: (withheld: boolean) => Promise<Proof | undefined>;
}): Promise<Proof | TestProof | undefined> {
  // What Rovara's own fallback checks wrote into regenerable caches is not the coder's: deleted before the folders are read (the coder's were deleted before the checks ran).
  if (!input.clean) await purgeRegenerableCaches(input.repositories);
  const hidden = !input.clean && await hasCoderEnvironment(input.rootPath, input.repositories);
  const proof = await input.measure(hidden);
  if (proof === undefined || !hidden) return proof;
  const withheld = withheldForHiddenEnvironment(proof);
  if (withheld !== proof) await input.say?.(HIDDEN_ENVIRONMENT_SENTENCE).catch(() => undefined);
  return withheld;
}

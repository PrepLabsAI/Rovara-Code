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
import { realpath } from "node:fs/promises";
import type { TestProof } from "@agentx/contracts";
import { readRepositoryRecord } from "./install-baseline.js";
import { statusPathsOf } from "./install-baseline-record.js";
import { withIsolatedGit } from "./isolated-git.js";
import { runIsolatedGit } from "./isolated-repository.js";
import { baseTracksWith, environmentRootsOf, isUnderRoot } from "./environment-folders.js";

export const HIDDEN_ENVIRONMENT_REASON = "hidden_environment_in_work_tree" as const;

/** The progress line a withheld proof is said with (no folder name: a coder chooses those). */
export const HIDDEN_ENVIRONMENT_SENTENCE = "Rovara ran these checks in the task's own workspace because it could not make a clean copy, and the change leaves out environment folders the agent made there, so the comparison with the original code is not counted as proof.";

export interface GuardedRepository { directory: string; baseCommitSha?: string | undefined }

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
 * Measures a comparison and returns the proof as it may be kept: unchanged when it was made on a clean proof round or no coder-made environment folder is in the work tree, else withheld (said once on the timeline). The folders are read
 * BEFORE the comparison runs, while the work tree holds the candidate.
 */
export async function guardedWorkTreeProof<Proof extends TestProof>(input: {
  clean: boolean; rootPath: string; repositories: readonly GuardedRepository[]; say?: ((message: string) => Promise<unknown>) | undefined; measure: () => Promise<Proof | undefined>;
}): Promise<Proof | TestProof | undefined> {
  const hidden = !input.clean && await hasCoderEnvironment(input.rootPath, input.repositories);
  const proof = await input.measure();
  if (proof === undefined || !hidden) return proof;
  await input.say?.(HIDDEN_ENVIRONMENT_SENTENCE).catch(() => undefined);
  return withheldForHiddenEnvironment(proof);
}

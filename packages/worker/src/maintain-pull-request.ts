import { assertPushCarriesNoRovaraWorkingFiles, unstageRovaraWorkingFiles } from "./never-commit-guard.js";
import { assertNoLoginBypass } from "./login-bypass-guard.js";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import {
  workingBranchName,
  AgentXError,
  CONFLICT_PATHS_MAX,
  ROVARA_NEVER_COMMIT_EXCLUDE,
  WORKFLOW_FIX_DROPS_BASE_CHANGES,
  PullRequestLifecycleResultSchema,
  WORKFLOW_PUBLISH_CANDIDATE_CHANGED_MESSAGE,
  agentXError,
  type WorkerInvocation,
  type PullRequestLifecycleResult,
} from "@agentx/contracts";
import { AGENTX_GIT_EMAIL, AGENTX_GIT_NAME } from "./git.js";
import { commitLock, lockIn, openDirectory, readFileIn, releaseLock, type DirectoryLock, type HeldDirectory } from "./candidate-fs.js";
import { assertCredentialFreeRemote, type GitCredential } from "./git-auth.js";
import { assertWorkspaceIsPlain, runIsolatedGit, withIsolatedRepository } from "./isolated-repository.js";
import type { PullRequestUpdateSink } from "./callback-client.js";
import { runCodeBuildGates, type CodeBuildSink } from "./codebuild.js";
import type { RepositoryCredentialProvider } from "./repository-credentials.js";
import { CANDIDATE_EXCLUDE_PYTHON_USER_SITE_PATHSPEC } from "./isolated-git.js";
import { statusWithoutInstallOnly } from "./install-baseline-record.js";
import { fetchContainedCredential, runReadinessChecks, temporaryIndexTree, type OtherOperationWait } from "./publish.js";
import type { TaskShellSelection } from "./task-sandbox.js";
import { storedCommandOutput } from "./command-failure.js";
import type { PreparationManifest } from "./prepare.js";
import type { DevcontainerCli } from "./devcontainer.js";

const MAX_GIT_OUTPUT = 1_048_576;
/** The most a regenerated lockfile may be (the bytes are read into the worker). */
const MAX_LOCKFILE_BYTES = 64 * 1024 * 1024;
/** The most an index may be when it is read for comparing (the worker's own limit for copying it). */
const INDEX_LIMIT_BYTES = 512 * 1024 * 1024;
type MaintainInvocation = Extract<WorkerInvocation, { kind: "maintain" }>;

/**
 * A merge of the base that did not go through. A workflow task's merge that conflicted is a result, not an error: the conflicting files are returned and the workspace is left with the merge's files; "merged" when the
 * conflict was only lockfiles the project lists and they were regenerated (the same path as a clean merge follows); anything else that failed is an error.
 */
async function conflictedMerge(input: {
  rootPath: string; repositoryPath: string; repository: { name: string; path: string }; invocation: MaintainInvocation; manifest: PreparationManifest;
  readinessOptions: { devcontainerCli?: DevcontainerCli; taskShell?: TaskShellSelection }; pullRequestUpdateSink: PullRequestUpdateSink; head: string; base: string;
}): Promise<PullRequestLifecycleResult | "merged"> {
  const { repositoryPath, invocation, head: remoteHead, base: remoteBase } = input;
  const workflowSync = invocation.payload.workflowSync;
  // A workflow task's merge that conflicted is a result, not an error: the conflicting files are returned and the workspace is left with the merge's files (markers in the conflicting ones, the branch
  // still on the pull request's head) for the coding round that resolves them. Nothing is pushed.
  const unmerged = workflowSync === undefined ? [] : await unmergedPaths(repositoryPath);
  // PR-SYNC-3b: a merge that conflicts in nothing but lockfiles the project lists is finished by regenerating them (no paid round). A command that fails leaves the conflict as it was, for the fix round.
  const regenerated = unmerged.length > 0 && await regenerateLockfiles({ rootPath: input.rootPath, repositoryPath, repositoryRoot: input.repository.path, invocation, manifest: input.manifest, readinessOptions: input.readinessOptions, unmerged, head: remoteHead, base: remoteBase });
  if (!regenerated && unmerged.length > 0) {
    // The merge's files stay as it left them (markers in the conflicting ones, the base's new files in place), and the branch of the workspace moves to a local merge commit of them (parents: the
    // head, then the base commit; never pushed). A candidate cannot be captured from a repository with unmerged index entries, and one is compared with the base commit it is reviewed against,
    // which the workspace's history must therefore hold; the coder resolving the files by editing them, as it edits anything, must not also have to mark each one in Git.
    await git(repositoryPath, ["add", "--all", "--", ".", CANDIDATE_EXCLUDE_PYTHON_USER_SITE_PATHSPEC, ...ROVARA_NEVER_COMMIT_EXCLUDE]);
    await unstageRovaraWorkingFiles((args) => git(repositoryPath, args), remoteHead);
    const markedTree = (await git(repositoryPath, ["write-tree"])).trim();
    const marked = (await git(repositoryPath, [
      "-c", `user.name=${AGENTX_GIT_NAME}`, "-c", `user.email=${AGENTX_GIT_EMAIL}`,
      "commit-tree", markedTree, "-p", remoteHead, "-p", remoteBase, "-m", "Rovara: the base branch merged in, conflicts not yet resolved (local, not pushed)",
    ])).trim();
    await git(repositoryPath, ["checkout", "--force", "-B", invocation.payload.headBranch, marked]);
    const callback = await input.pullRequestUpdateSink({
      repository: input.repository.name,
      pullRequestNumber: invocation.payload.pullRequestNumber,
      action: "sync",
      headBranch: invocation.payload.headBranch,
      baseBranch: invocation.payload.baseBranch,
      previousCommit: remoteHead,
      commit: remoteHead,
    });
    return PullRequestLifecycleResultSchema.parse({
      action: "sync", repository: input.repository.name, number: invocation.payload.pullRequestNumber,
      url: callback.url, state: callback.state, headBranch: invocation.payload.headBranch,
      baseBranch: invocation.payload.baseBranch, previousCommit: remoteHead, commit: remoteHead,
      conflicts: unmerged, checks: [], codeBuildChecks: [], reconciled: true,
    });
  }
  // The merge ran in a throwaway repository, so no MERGE_HEAD exists for `merge --abort`: the workspace was clean before it (checked above), so putting it back
  // on the pull request head, with the index the failed merge left, removes everything the merge wrote.
  // A merge finished by regenerating its lockfiles is merged: the same path as a clean merge (checks, then the push) follows.
  if (!regenerated) {
    await git(repositoryPath, ["reset", "--hard", remoteHead]).catch(() => undefined);
    throw agentXError("CONFIG_INVALID", "pull request branch conflicts with the latest base");
  }
  return "merged";
}

/**
 * Whether a listed lockfile sits where its command may run: a relative path inside the repository checkout, every part of it (the directories the command runs in, and the file) an ordinary directory or file in the work tree, never a
 * symbolic link, and resolving inside the checkout. Anything else is not regenerated (the fix round takes the conflict).
 */
export async function lockfileLocationIsPlain(repositoryPath: string, path: string): Promise<boolean> {
  const parts = path.split("/");
  if (path === "" || isAbsolute(path) || path.includes("\\") || parts.some((part) => part === "" || part === "." || part === "..")) return false;
  const root = await realpath(repositoryPath).catch(() => undefined);
  if (root === undefined) return false;
  let current = repositoryPath;
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    const stats = await lstat(current).catch(() => undefined);
    if (stats === undefined || stats.isSymbolicLink() || (index === parts.length - 1 ? !stats.isFile() : !stats.isDirectory())) return false;
  }
  const real = await realpath(current).catch(() => undefined);
  if (real === undefined) return false;
  const inside = relative(root, real);
  return inside !== "" && !inside.startsWith("..") && !isAbsolute(inside);
}

let lockfileReadHook: ((absolutePath: string) => Promise<void>) | undefined;
/** For tests: called right before a listed file is read, to swap it the way a process left running in a devcontainer could. Returns the way back. */
export function lockfileReadHookForTests(hook: (absolutePath: string) => Promise<void>): () => void {
  lockfileReadHook = hook;
  return () => { lockfileReadHook = undefined; };
}

/**
 * The bytes of one listed file, read without ever following a link: the directories on the way are opened one by one without following a symbolic link and the file is opened with O_NOFOLLOW, as a regular file within a size limit
 * (candidate-fs.ts). A check made earlier by path (lockfileLocationIsPlain) cannot cover a process the command left running in a devcontainer, which can swap the file or a directory for a link between the check and the read.
 * Undefined when anything on the way is not plain or the file is missing or too big.
 */
async function readListedFile(workTree: string, path: string): Promise<Buffer | undefined> {
  const parts = path.split("/");
  let directory: HeldDirectory | undefined;
  try {
    directory = await openDirectory(join(workTree, ...parts.slice(0, -1)));
    await lockfileReadHook?.(join(workTree, ...parts));
    return await readFileIn(directory, parts.at(-1) ?? "", MAX_LOCKFILE_BYTES);
  } catch {
    return undefined;
  } finally {
    await directory?.close().catch(() => undefined);
  }
}

/** The bytes of the workspace's index as they are now: the worker's own git calls keep it, and a command that ran in the workspace must not have changed it. */
async function indexSnapshot(repositoryPath: string): Promise<{ gitDirectory: string; bytes: Buffer | undefined }> {
  const gitDirectory = await withIsolatedRepository(repositoryPath, "read", {}, async (repository) => repository.layout.gitDirectory);
  const directory = await openDirectory(gitDirectory);
  try {
    // Read without following a link (a process left running by the command could have swapped `index` for one).
    return { gitDirectory, bytes: await readFileIn(directory, "index", INDEX_LIMIT_BYTES) };
  } finally {
    await directory.close().catch(() => undefined);
  }
}

/** Puts the saved index back through `index.lock` and a rename, as the worker's own git calls do: a link left at `index` is replaced, never written through. */
async function restoreIndex(snapshot: { gitDirectory: string; bytes: Buffer | undefined }): Promise<void> {
  if (snapshot.bytes === undefined) return;
  const directory = await openDirectory(snapshot.gitDirectory);
  let lock: DirectoryLock | undefined;
  try {
    lock = await lockIn(directory, "index");
    await commitLock(lock, snapshot.bytes);
  } finally {
    if (lock !== undefined) await releaseLock(lock);
    await directory.close().catch(() => undefined);
  }
}

const sameBytes = (left: Buffer | undefined, right: Buffer | undefined): boolean => (left === undefined || right === undefined ? left === right : left.equals(right));

/** The head's mode of each listed file, when every one is a content conflict: a plain file in the head and in the base. A file one side deleted stays as that side left it (the fix round decides), never put back by regenerating it. */
async function contentConflictModes(repository: { text(args: readonly string[], options: { index: "none"; timeout: number; maxBuffer: number }): Promise<string> }, head: string, base: string, listed: readonly string[], options: { index: "none"; timeout: number; maxBuffer: number }): Promise<Map<string, string> | undefined> {
  const modes = new Map<string, string>();
  for (const [side, revision] of [["head", head], ["base", base]] as const) {
    const entries = (await repository.text(["ls-tree", "-z", revision, "--", ...listed], options)).split("\0").filter((entry) => entry !== "");
    if (entries.length !== listed.length) return undefined;
    for (const entry of entries) {
      const match = /^(100644|100755) blob [0-9a-f]+\t(.+)$/u.exec(entry);
      if (match === null) return undefined;
      if (side === "head") modes.set(match[2] ?? "", match[1] ?? "");
    }
  }
  return modes;
}

/** What a merge of the head and the base gives before any project code runs: its tree (the conflicting files with their markers) and the head's mode of each listed file. Undefined: not a content conflict of the listed files alone. */
async function mergeBeforeCommand(repositoryPath: string, head: string, base: string, listed: readonly string[]): Promise<{ tree: string; modes: Map<string, string> } | undefined> {
  const options = { index: "none" as const, timeout: 120_000, maxBuffer: MAX_GIT_OUTPUT };
  return withIsolatedRepository(repositoryPath, "write", { refs: false }, async (repository) => {
    let output: string;
    try {
      output = await repository.text(["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", head, base], options);
    } catch (error) {
      const printed = (error as { stdout?: unknown }).stdout;
      if (typeof printed !== "string" || printed === "") return undefined;
      output = printed;
    }
    const [tree = "", ...names] = output.split("\0");
    const conflicted = names.filter((name) => name !== "");
    if (!/^[a-f0-9]{40}$/u.test(tree) || conflicted.length !== listed.length || conflicted.some((name) => !listed.includes(name))) return undefined;
    const modes = await contentConflictModes(repository, head, base, listed, options);
    if (modes === undefined) return undefined;
    return { tree, modes };
  }).catch(() => undefined);
}

/**
 * The commit of a merge finished by regenerating lockfiles: the merge's own tree (computed before any project code ran) with ONLY the listed files replaced by the bytes the commands left in the work tree. The index of the workspace
 * is never read: project code ran in the workspace and could have rewritten it. Undefined unless the result differs from the merge's tree in the listed paths alone and the work tree holds no other change to a tracked file.
 */
async function commitOfRegeneratedMerge(input: { repositoryPath: string; head: string; base: string; tree: string; modes: ReadonlyMap<string, string>; listed: readonly string[] }): Promise<string | undefined> {
  const options = { index: "none" as const, timeout: 120_000, maxBuffer: MAX_GIT_OUTPUT };
  // Nothing but the listed files differs from the merge in the work tree (a changed other file is a failure, not something to leave out quietly). The index read here is the worker's (it was checked unchanged), used only to know which files are tracked.
  const changed = await withIsolatedRepository(input.repositoryPath, "read", { refs: false, index: "work" }, async (repository) =>
    (await repository.text(["diff", "--name-only", "-z", "--no-renames", input.tree], { ...options, index: "work" })).split("\0").filter((name) => name !== ""));
  if (changed.some((name) => !input.listed.includes(name))) return undefined;
  return withIsolatedRepository(input.repositoryPath, "write", { refs: false }, async (repository) => {
    const workTree = repository.layout.workTree;
    await repository.text(["read-tree", input.tree], options);
    for (const path of input.listed) {
      const bytes = await readListedFile(workTree, path);
      if (bytes === undefined) return undefined;
      const blob = (await repository.text(["hash-object", "-w", "--stdin"], { ...options, input: bytes })).trim();
      if (!/^[a-f0-9]{40}$/u.test(blob)) return undefined;
      await repository.text(["update-index", "--add", "--cacheinfo", `${input.modes.get(path) ?? "100644"},${blob},${path}`], options);
    }
    const final = (await repository.text(["write-tree"], options)).trim();
    const names = (await repository.text(["diff-tree", "-r", "--name-only", "-z", "--no-renames", input.tree, final], options)).split("\0").filter((name) => name !== "");
    if (!/^[a-f0-9]{40}$/u.test(final) || names.some((name) => !input.listed.includes(name))) return undefined;
    const merged = (await repository.text([
      "-c", `user.name=${AGENTX_GIT_NAME}`, "-c", `user.email=${AGENTX_GIT_EMAIL}`, "commit-tree", final, "-p", input.head, "-p", input.base,
      "-m", `Rovara: the base branch merged in, lockfiles regenerated (${input.listed.join(", ").slice(0, 200)})`,
    ], options)).trim();
    return /^[a-f0-9]{40}$/u.test(merged) ? merged : undefined;
  }).catch(() => undefined);
}

/**
 * PR-SYNC-3b: the conflicting files are all lockfiles the project listed (`payload.lockfiles`), each a content conflict (in the head and in the base): each takes the head's version and its listed command (an argument list, no shell, run
 * where the readiness checks run) brings it up to date with the merged manifests; all of them succeeding finishes the merge. Project code runs in the workspace during that, so what is committed never comes from the workspace's index:
 * it is the merge's own tree (computed first) plus the bytes of the listed files, and anything else changed (the index, another file) fails the regeneration. Anything else (a file that is not listed or was deleted on one side, a failed
 * command, a change outside the listed files) restores the conflict as the merge left it and says no.
 */
async function regenerateLockfiles(input: {
  rootPath: string; repositoryPath: string; repositoryRoot: string; invocation: MaintainInvocation; manifest: PreparationManifest;
  readinessOptions: { devcontainerCli?: DevcontainerCli; taskShell?: TaskShellSelection }; unmerged: readonly string[]; head: string; base: string;
}): Promise<boolean> {
  const listed = new Map((input.invocation.payload.lockfiles ?? []).map((entry) => [entry.path, entry.argv] as const));
  if (listed.size === 0 || input.unmerged.some((path) => !listed.has(path))) return false;
  for (const path of input.unmerged) if (!(await lockfileLocationIsPlain(input.repositoryPath, path))) return false;
  const before = await indexSnapshot(input.repositoryPath).catch(() => undefined);
  const merge = before === undefined ? undefined : await mergeBeforeCommand(input.repositoryPath, input.head, input.base, input.unmerged);
  if (before === undefined || merge === undefined) return false;
  try {
    await git(input.repositoryPath, ["checkout", "--ours", "--", ...input.unmerged]);
    // The worker's own git call may have refreshed the index: what the command must leave alone is the index as it is when the command starts.
    const started = await indexSnapshot(input.repositoryPath);
    // One group of at most 15 minutes in all, however many files are listed.
    const timeoutSeconds = Math.max(60, Math.floor(900 / input.unmerged.length));
    const readiness = input.unmerged.map((path) => {
      const argv = listed.get(path)!;
      return { cwd: posix.normalize(posix.join(input.repositoryRoot, posix.dirname(path))), executable: argv[0]!, args: argv.slice(1), timeoutSeconds };
    });
    const asRun = { ...input.invocation, payload: { ...input.invocation.payload, project: { ...input.invocation.payload.project, readiness } } } as MaintainInvocation;
    const results = await runReadinessChecks(input.rootPath, asRun, input.manifest, input.readinessOptions);
    if (results.length !== readiness.length || results.some((result) => result.outcome !== "passed")) throw new Error("a lockfile command did not succeed");
    // The index is the worker's: a command that changed it is refused (and the index put back below).
    if (!sameBytes((await indexSnapshot(input.repositoryPath)).bytes, started.bytes)) throw new Error("a lockfile command changed the index");
    const merged = await commitOfRegeneratedMerge({ repositoryPath: input.repositoryPath, head: input.head, base: input.base, tree: merge.tree, modes: merge.modes, listed: input.unmerged });
    if (merged === undefined) throw new Error("the regenerated merge differs from the merge in more than the listed files");
    await git(input.repositoryPath, ["checkout", "--force", "-B", input.invocation.payload.headBranch, merged]);
    // What the commands created in the work tree goes too (the next append would otherwise capture it).
    await git(input.repositoryPath, ["clean", "--force", "-d", "--quiet"]).catch(() => undefined);
    return true;
  } catch {
    // The index is put back as it was (the worker's own copy, never what project code left), what the command left behind is removed (edits to tracked files that are not part of the conflict, and files it created), and the
    // conflict is rebuilt from the index, so the fix round starts from the merge as it was and its candidate holds nothing of the command's.
    await restoreIndex(before).catch(() => { throw agentXError("CONFIG_INVALID", "the workspace's index could not be put back after a lockfile command, so nothing was merged"); });
    await git(input.repositoryPath, ["restore", "--worktree", "--ignore-unmerged", "--", "."]).catch(() => undefined);
    await git(input.repositoryPath, ["clean", "--force", "-d", "--quiet"]).catch(() => undefined);
    await git(input.repositoryPath, ["checkout", "--merge", "--", ...input.unmerged]).catch(() => undefined);
    return false;
  }
}

export async function maintainPullRequest(options: {
  rootPath: string;
  invocation: MaintainInvocation;
  credentialProvider: RepositoryCredentialProvider;
  pullRequestUpdateSink: PullRequestUpdateSink;
  codeBuildSink?: CodeBuildSink;
  /** The `devcontainer` CLI, as a seam for tests. */
  devcontainerCli?: DevcontainerCli;
  /** Where readiness checks run in a project without a devcontainer (R56). Default: from the worker's environment. */
  taskShell?: TaskShellSelection;
  /** A workflow task's fix stops every process left from the workspace before the push credential is fetched. A seam for tests, as in publication. */
  stopWorkspaceProcesses?: (rootPath: string) => Promise<{ stopped: number } | void>;
  /** A workflow task's fix removes every container but the worker's own before the push credential is fetched. A seam for tests, as in publication. */
  sweepWorkspaceContainers?: (rootPath: string) => Promise<{ removed: number }>;
  /** Whether another operation is still running in this worker (server.ts). As in publication, the push waits a bounded time for it to end and then fails closed. Default: none. */
  otherOperationActive?: () => boolean;
  /** How long the push waits for it. A seam for tests. */
  otherOperationWait?: OtherOperationWait;
}): Promise<PullRequestLifecycleResult> {
  const { invocation } = options;
  // In the devcontainer preparation recorded, as at publication (#183).
  const readinessOptions = {
    ...(options.devcontainerCli !== undefined ? { devcontainerCli: options.devcontainerCli } : {}),
    ...(options.taskShell !== undefined ? { taskShell: options.taskShell } : {}),
  };
  const rootPath = await realpath(resolve(options.rootPath));
  const manifest = await loadManifest(rootPath, invocation);
  const repository = invocation.payload.project.repositories.find(
    (candidate) => candidate.name === invocation.payload.repository,
  );
  if (!repository) throw agentXError("CONFIG_INVALID", "repository is not registered for this project");
  const prepared = manifest.repositories.find((candidate) => candidate.name === repository.name);
  if (!prepared || prepared.path !== repository.path) {
    throw agentXError("WORKSPACE_NOT_READY", "prepared repository is missing from the workspace manifest");
  }
  const repositoryPath = containedPath(rootPath, repository.path);
  if (!(await stat(repositoryPath).catch(() => undefined))?.isDirectory()) {
    throw agentXError("WORKSPACE_NOT_READY", "prepared repository checkout is missing");
  }
  assertContained(rootPath, await realpath(repositoryPath));
  const remoteUrl = (await git(repositoryPath, ["remote", "get-url", "origin"])).trim();
  assertCredentialFreeRemote(remoteUrl);
  if (remoteUrl !== repository.url) throw agentXError("CONFIG_INVALID", "repository remote does not match the registered project");

  // Two tokens, as in publication, each fetched through fetchContainedCredential: no container but the worker's own and no process of the worker's user is left when a token is requested, and when
  // that cannot be done no token is fetched. This first one only reads the head and the base. This worker's provider asks for push access for every maintenance (repository-credentials.ts: only a preparation asks
  // for a clone token), so it is a contained push token that is never kept: it is not in a variable that outlives this call, and it is gone before any readiness check runs project code. The token that pushes is
  // fetched again (`pushCredential`), after the checks, right before the first push.
  await credentialedGit(repositoryPath, [
    // From the registered URL, never the remote's name, so a repository remote setting cannot redirect it.
    "fetch", "--no-tags", repository.url,
    `refs/heads/${invocation.payload.headBranch}:refs/remotes/origin/${invocation.payload.headBranch}`,
    `refs/heads/${invocation.payload.baseBranch}:refs/remotes/origin/${invocation.payload.baseBranch}`,
  ], await fetchContainedCredential({ ...options, rootPath, repository }), "Git fetch failed", { mode: "write", refs: true });
  /** The token that pushes: fetched after the readiness checks, once the cleanup has run again, and used by the pushes that follow and nothing else. */
  const pushCredential = () => fetchContainedCredential({ ...options, rootPath, repository });
  const remoteHead = (await git(repositoryPath, ["rev-parse", `refs/remotes/origin/${invocation.payload.headBranch}^{commit}`])).trim();
  if (remoteHead !== invocation.payload.expectedHeadCommit) {
    throw agentXError("STALE_FENCE", "pull request head changed since Rovara last observed it");
  }
  // A conflict round's fix is pushed from the workspace the conflicting merge left (its tree is the reviewed one, whatever the index says), so only that push may start with unmerged paths.
  const conflicts = await git(repositoryPath, ["diff", "--name-only", "--diff-filter=U", "--ignore-submodules=dirty"]);
  const mergeBase = invocation.payload.workflowMergeBase;
  if (conflicts.trim() && mergeBase === undefined) throw agentXError("CONFIG_INVALID", "repository has unresolved merge conflicts");

  let commit: string;
  let reconciled = false;
  if (invocation.payload.action === "append") {
    const currentHead = (await git(repositoryPath, ["rev-parse", "HEAD"])).trim();
    if (!(await isAncestor(repositoryPath, remoteHead, currentHead))) {
      throw agentXError("STALE_FENCE", "workspace history is not a fast-forward of the pull request head");
    }
    const status = await statusWithoutInstallOnly(repositoryPath, rootPath, await git(repositoryPath, ["status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=dirty"]));
    if (currentHead === remoteHead && !status.trim() && mergeBase === undefined) {
      throw agentXError("CONFIG_INVALID", "repository has no new changes to append");
    }
    // A conflict round's fix is a merge commit of the base: the commit it merges must be one the workspace has and the base branch holds, so the push cannot name any other commit as a parent.
    if (mergeBase !== undefined) {
      await git(repositoryPath, ["cat-file", "-e", `${mergeBase}^{commit}`]).catch(() => {
        throw agentXError("WORKSPACE_NOT_READY", "the base commit of the merge is missing from the workspace");
      });
      if (!(await isAncestor(repositoryPath, mergeBase, `refs/remotes/origin/${invocation.payload.baseBranch}`))) {
        throw agentXError("CONFIG_INVALID", "the base commit of the merge is not part of the base branch");
      }
    }
    // A workflow task's fix runs no project command here: its checks already ran, on this same tree, before its
    // reviews, and the tree is checked again below. Any other append runs the project's readiness checks.
    const reviewedTree = invocation.payload.workflowCandidateTreeSha;
    const baseCommit = invocation.payload.workflowBaseCommit;
    if (reviewedTree !== undefined && baseCommit !== undefined) {
      await git(repositoryPath, ["cat-file", "-e", `${baseCommit}^{commit}`]).catch(() => {
        throw agentXError("WORKSPACE_NOT_READY", "the task's base commit is missing from the workspace");
      });
      if (!(await isAncestor(repositoryPath, baseCommit, currentHead))) {
        throw agentXError("CONFIG_INVALID", WORKFLOW_PUBLISH_CANDIDATE_CHANGED_MESSAGE);
      }
    }
    const checks = reviewedTree === undefined ? await runReadinessChecks(rootPath, invocation, manifest, readinessOptions) : [];
    if (checks.some((check) => check.outcome !== "passed")) {
      throw agentXError("CONFIG_INVALID", "one or more registered readiness checks failed");
    }
    try {
      await assertWorkspaceIsPlain(repositoryPath);
    } catch (error) {
      if (error instanceof AgentXError) throw error;
      throw agentXError("CONFIG_INVALID", "Git could not read the repository's files");
    }
    let workspaceTree: string;
    if (reviewedTree === undefined) {
      await git(repositoryPath, ["add", "--all", "--", ".", CANDIDATE_EXCLUDE_PYTHON_USER_SITE_PATHSPEC, ...ROVARA_NEVER_COMMIT_EXCLUDE]);
      await unstageRovaraWorkingFiles((args) => git(repositoryPath, args), remoteHead);
      workspaceTree = (await git(repositoryPath, ["write-tree"])).trim();
    } else {
      // In a temporary index, as the reviewed tree was computed, so the real index is untouched.
      workspaceTree = await temporaryIndexTree({ directory: repositoryPath }, invocation.payload.workflowBaseCommit, rootPath);
      if (workspaceTree !== reviewedTree) throw agentXError("CONFIG_INVALID", WORKFLOW_PUBLISH_CANDIDATE_CHANGED_MESSAGE);
    }
    const publishedTree = (await git(repositoryPath, ["rev-parse", `${remoteHead}^{tree}`])).trim();
    // The fix is the merge of the base: whatever the base changed outside the files that conflicted must be in the tree. The candidate is captured from the working tree, so a file the repository ignores,
    // or one the coder took back, would be missing here, and a merge commit that names the base as a parent would make GitHub treat its change as merged: merging the pull request would delete it.
    if (mergeBase !== undefined) await assertKeepsBaseChanges(repositoryPath, remoteHead, mergeBase, workspaceTree);
    // A merge commit is worth recording even when its tree is the head's own (every change of the base lay in the conflicting files, and the conflict was resolved to the pull request's side). (A round
    // that changed nothing at all is stopped earlier, by the broker.)
    if (workspaceTree === publishedTree && mergeBase === undefined) {
      throw agentXError("CONFIG_INVALID", "repository has no effective changes to append");
    }
    commit = (await git(repositoryPath, [
      "-c", `user.name=${AGENTX_GIT_NAME}`, "-c", `user.email=${AGENTX_GIT_EMAIL}`,
      "commit-tree", workspaceTree, "-p", remoteHead, ...(mergeBase === undefined ? [] : ["-p", mergeBase]),
      "-m", reviewedTree === undefined ? `Rovara: update PR #${invocation.payload.pullRequestNumber}` : reviewedFixMessage(invocation.payload.workflowFix?.source),
    ])).trim();
    await git(repositoryPath, ["checkout", "--force", "-B", invocation.payload.headBranch, commit]);
    const credential = await pushCredential();
    const codeBuildChecks = await validateCandidate(
      repositoryPath,
      invocation,
      repository.name,
      repository.url,
      repository.codeBuildGates ?? [],
      commit,
      credential,
      options.codeBuildSink,
    );
    // A workflow task's fix is pushed onto the head AgentX recorded and nothing else: GitHub is asked again right before
    // the push, so a branch that moved or was deleted (the pull request merged) meanwhile is never pushed to.
    if (reviewedTree !== undefined
      && await remoteBranchHead(repositoryPath, repository.url, invocation.payload.headBranch, credential) !== remoteHead) {
      throw agentXError("STALE_FENCE", "pull request head changed since Rovara last observed it");
    }
    await push(repositoryPath, repository.url, invocation.payload.headBranch, credential);
    const callback = await options.pullRequestUpdateSink({
      repository: repository.name,
      pullRequestNumber: invocation.payload.pullRequestNumber,
      action: "append",
      headBranch: invocation.payload.headBranch,
      baseBranch: invocation.payload.baseBranch,
      previousCommit: remoteHead,
      commit,
    });
    return PullRequestLifecycleResultSchema.parse({
      action: "append", repository: repository.name, number: invocation.payload.pullRequestNumber,
      url: callback.url, state: callback.state, headBranch: invocation.payload.headBranch,
      baseBranch: invocation.payload.baseBranch, previousCommit: remoteHead, commit,
      ...(reviewedTree === undefined ? {} : { treeSha: workspaceTree }),
      checks, codeBuildChecks, reconciled: callback.reconciled,
    });
  }

  const status = await statusWithoutInstallOnly(repositoryPath, rootPath, await git(repositoryPath, ["status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=dirty"]));
  if (status.trim() && invocation.payload.workflowSync === undefined) throw agentXError("CONFIG_INVALID", "sync requires a clean repository");
  // A workflow task's merge starts only while the task waits for the merge, when nothing of Rovara's is in flight: whatever an abandoned conflict round left (markers, half a resolution, files) goes, so the
  // merge starts from the recorded head and is not refused for it every time.
  if (status.trim()) await git(repositoryPath, ["clean", "--force", "-d", "--quiet"]);
  await git(repositoryPath, ["checkout", "--force", "-B", invocation.payload.headBranch, remoteHead]);
  const baseTip = (await git(repositoryPath, ["rev-parse", `refs/remotes/origin/${invocation.payload.baseBranch}^{commit}`])).trim();
  // A workflow task's merge takes exactly the base commit the broker named (never whatever the base is by now), and only one the base branch holds.
  const workflowSync = invocation.payload.workflowSync;
  const remoteBase = workflowSync?.baseCommit ?? baseTip;
  if (workflowSync !== undefined) {
    const present = await git(repositoryPath, ["cat-file", "-e", `${remoteBase}^{commit}`]).then(() => true, () => false);
    if (!present || !(await isAncestor(repositoryPath, remoteBase, baseTip))) {
      throw agentXError("STALE_FENCE", "the base commit is not part of the base branch as Rovara last observed it");
    }
  }
  if (await isAncestor(repositoryPath, remoteBase, remoteHead)) {
    commit = remoteHead;
    reconciled = true;
  } else {
    try {
      await git(repositoryPath, [
        "-c", `user.name=${AGENTX_GIT_NAME}`, "-c", `user.email=${AGENTX_GIT_EMAIL}`,
        "merge", "--no-edit", "--no-ff", remoteBase,
      ]);
    } catch {
      const conflicted = await conflictedMerge({ rootPath, repositoryPath, repository, invocation, manifest, readinessOptions, pullRequestUpdateSink: options.pullRequestUpdateSink, head: remoteHead, base: remoteBase });
      if (conflicted !== "merged") return conflicted;
    }
    commit = (await git(repositoryPath, ["rev-parse", "HEAD"])).trim();
  }
  let checks: Awaited<ReturnType<typeof runReadinessChecks>>;
  try {
    // A workflow task's merge that has nothing to merge pushes nothing, so its checks would cost a machine's time for no reason.
    checks = reconciled && workflowSync !== undefined ? [] : await runReadinessChecks(rootPath, invocation, manifest, readinessOptions);
  } catch (error) {
    // For example, the devcontainer did not start: the merge is not kept either.
    throw reconciled ? error : await undoMerge(repositoryPath, remoteHead, error);
  }
  if (checks.some((check) => check.outcome !== "passed")) {
    const failure = agentXError("CONFIG_INVALID", "one or more registered readiness checks failed");
    throw reconciled ? failure : await undoMerge(repositoryPath, remoteHead, failure);
  }
  // A merge that left nothing to push needs no push token.
  const credential = reconciled ? undefined : await pushCredential();
  const codeBuildChecks = credential === undefined
    ? []
    : await validateCandidate(
      repositoryPath,
      invocation,
      repository.name,
      repository.url,
      repository.codeBuildGates ?? [],
      commit,
      credential,
      options.codeBuildSink,
    );
  if (credential !== undefined && workflowSync !== undefined) {
    // A workflow task's merge is pushed onto the head AgentX recorded and nothing else: GitHub is asked again right before the push, so a branch a person moved (or deleted) meanwhile is never
    // pushed over. A push GitHub refuses (the App can't push workflow files) leaves the workspace as it was, on the pull request's head.
    try {
      if (await remoteBranchHead(repositoryPath, repository.url, invocation.payload.headBranch, credential) !== remoteHead) {
        throw agentXError("STALE_FENCE", "pull request head changed since Rovara last observed it");
      }
      await push(repositoryPath, repository.url, invocation.payload.headBranch, credential);
    } catch (error) {
      throw await undoMerge(repositoryPath, remoteHead, error);
    }
  } else if (credential !== undefined) {
    await push(repositoryPath, repository.url, invocation.payload.headBranch, credential);
  }
  const callback = await options.pullRequestUpdateSink({
    repository: repository.name,
    pullRequestNumber: invocation.payload.pullRequestNumber,
    action: "sync",
    headBranch: invocation.payload.headBranch,
    baseBranch: invocation.payload.baseBranch,
    previousCommit: remoteHead,
    commit,
  });
  return PullRequestLifecycleResultSchema.parse({
    action: "sync", repository: repository.name, number: invocation.payload.pullRequestNumber,
    url: callback.url, state: callback.state, headBranch: invocation.payload.headBranch,
    baseBranch: invocation.payload.baseBranch, previousCommit: remoteHead, commit,
    // The merged tree, for the broker to check against what GitHub shows.
    ...(workflowSync === undefined || reconciled ? {} : { treeSha: (await git(repositoryPath, ["rev-parse", `${commit}^{tree}`])).trim() }),
    checks, codeBuildChecks, reconciled: reconciled || callback.reconciled,
  });
}

/**
 * Refuses a conflict round's tree that does not hold everything the base branch brought outside the conflicting files: for each path Git's own merge (`merge-tree`) changed from the head and did not
 * conflict on, the reviewed tree must have the merged content. The coder may change the conflicting files as it needs to, and any other file of its own. All in one throwaway repository: the tree the
 * merge writes exists only in it.
 */
async function assertKeepsBaseChanges(directory: string, head: string, base: string, reviewedTree: string): Promise<void> {
  const options = { index: "none" as const, timeout: 120_000, maxBuffer: MAX_GIT_OUTPUT };
  const dropped = await withIsolatedRepository(directory, "write", { refs: false }, async (repository) => {
    let output: string;
    try {
      output = await repository.text(["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", head, base], options);
    } catch (error) {
      // A merge with conflicts exits 1 and still prints the tree it made (the conflicting files as they would be written with markers) and the names of the conflicting paths, NUL-separated.
      const printed = (error as { stdout?: unknown }).stdout;
      if (typeof printed !== "string" || printed === "") throw error;
      output = printed;
    }
    const [tree = "", ...names] = output.split("\0");
    if (!/^[a-f0-9]{40}$/u.test(tree)) throw agentXError("CONFIG_INVALID", "Git could not work out the merge of the base branch");
    const conflicted = new Set(names.filter((name) => name !== ""));
    const paths = async (from: string, to: string): Promise<string[]> =>
      (await repository.text(["diff-tree", "-r", "--name-only", "-z", "--no-renames", from, to], options)).split("\0").filter((name) => name !== "");
    const brought = (await paths(`${head}^{tree}`, tree)).filter((path) => !conflicted.has(path));
    const different = new Set(await paths(tree, reviewedTree));
    return brought.filter((path) => different.has(path));
  }).catch((error: unknown) => {
    if (error instanceof AgentXError) throw error;
    throw agentXError("CONFIG_INVALID", "Git could not work out the merge of the base branch");
  });
  if (dropped.length > 0) {
    const shown = dropped.slice(0, 3).map((path) => path.replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, 120)).join(", ");
    throw agentXError("CONFIG_INVALID", `${WORKFLOW_FIX_DROPS_BASE_CHANGES} (${shown}${dropped.length > 3 ? ` and ${String(dropped.length - 3)} more` : ""}), so it was not pushed: a fix may change the files that conflicted and its own new files, not a file the base branch changed without a conflict`);
  }
}

/** The files a conflicting merge left unmerged, by name as Git has them (NUL-separated, so a name with a quote or a line break is not misread), at most as many as a result carries. */
async function unmergedPaths(repositoryPath: string): Promise<string[]> {
  const listed = await git(repositoryPath, ["diff", "--name-only", "-z", "--diff-filter=U", "--ignore-submodules=dirty"]).catch(() => "");
  return listed.split("\0").filter((name) => name !== "").slice(0, CONFLICT_PATHS_MAX).map((name) => name.slice(0, 1024));
}

async function validateCandidate(
  repositoryPath: string,
  invocation: MaintainInvocation,
  repository: string,
  url: string,
  gates: NonNullable<MaintainInvocation["payload"]["project"]["repositories"][number]["codeBuildGates"]>,
  commit: string,
  credential: Awaited<ReturnType<RepositoryCredentialProvider>>,
  sink: CodeBuildSink | undefined,
) {
  if (gates.length === 0) return [];
  // A branch of its own for the gates to build, never the pull request's (the code is pushed there only after the gates pass).
  const validationBranch = workingBranchName({ title: "validate", operationId: invocation.operationId });
  await push(repositoryPath, url, validationBranch, credential);
  return runCodeBuildGates({
    repository,
    commit,
    gates,
    ...(sink === undefined ? {} : { sink }),
  });
}

/**
 * Pushes HEAD to the registered URL, never the remote's name: a repository's remote.origin.pushurl would send the
 * push, and the token with it, elsewhere. Then records origin's tracking branch, as a push to origin would have.
 */
async function push(directory: string, url: string, branch: string, credential: Awaited<ReturnType<RepositoryCredentialProvider>>) {
  assertCredentialFreeRemote(url);
  // TE-B9: EVERY push of this file (a fix or update round, a base merge, a validation branch) goes through here, and none carries any of Rovara's own working files (`ROVARA_NEVER_COMMIT`), whatever the workspace layout.
  await assertPushCarriesNoRovaraWorkingFiles((args) => git(directory, args), "HEAD");
  // N4 / R3-6: and none adds a way to skip sign-in outside the tests (an update to a pull request is judged like its opening).
  await assertNoLoginBypass((args) => git(directory, args), "HEAD");
  await credentialedGit(directory, ["push", "--porcelain", url, `HEAD:refs/heads/${branch}`], credential, "Git push failed",
    { mode: "read", refs: true, after: ["update-ref", `refs/remotes/origin/${branch}`, "HEAD"] });
}

/** The commit a branch of the registered URL points at, or undefined when the branch does not exist. */
async function remoteBranchHead(directory: string, url: string, branch: string, credential: Awaited<ReturnType<RepositoryCredentialProvider>>): Promise<string | undefined> {
  assertCredentialFreeRemote(url);
  const listed = await credentialedGit(directory, ["ls-remote", url, `refs/heads/${branch}`], credential, "Git ls-remote failed", { mode: "read" });
  return listed.split("\n").map((line) => line.split("\t")).find(([, ref]) => ref === `refs/heads/${branch}`)?.[0];
}

/**
 * A credentialed command run in a throwaway repository (isolated-repository.ts), never in the workspace repository: the token reaches no Git process whose
 * config the agent controls, whenever the agent wrote it. `after` runs in the same session, so refs it writes are applied to the workspace with the command's.
 */
async function credentialedGit(
  directory: string,
  args: string[],
  credential: GitCredential,
  fallback: string,
  options: { mode: "read" | "write"; refs?: boolean; after?: readonly string[] },
): Promise<string> {
  try {
    return await withIsolatedRepository(directory, options.mode, { refs: options.refs === true }, async (repository) => {
      await repository.assertNetworkSafe();
      const stdout = await repository.credentialed(args, credential, { timeout: 300_000, maxBuffer: MAX_GIT_OUTPUT });
      if (options.after !== undefined) await repository.text(options.after, { index: "none" });
      return stdout;
    });
  } catch (error) {
    // A refusal of the repository's own config is the project's to fix, not a runtime failure.
    if (error instanceof AgentXError) throw error;
    throw agentXError("RUNTIME_UNAVAILABLE", sanitize(error instanceof Error ? error.message : fallback));
  }
}

async function isAncestor(directory: string, ancestor: string, descendant: string): Promise<boolean> {
  try {
    await runIsolatedGit(directory, ["merge-base", "--is-ancestor", ancestor, descendant], { timeout: 120_000, maxBuffer: MAX_GIT_OUTPUT });
    return true;
  } catch (error) {
    const exitCode = (error as { code?: unknown }).code;
    if (exitCode === 1) return false;
    throw agentXError("CONFIG_INVALID", "Git could not compare pull request history");
  }
}

/**
 * Resets a sync's merge after its checks failed or could not run, and returns the error to throw: the
 * original one, which also says when the reset failed, so a failed reset never hides why.
 */
async function undoMerge(repositoryPath: string, remoteHead: string, error: unknown): Promise<unknown> {
  try {
    await git(repositoryPath, ["reset", "--hard", remoteHead]);
    return error;
  } catch (resetError) {
    const reason = `the merge could not be undone: ${resetError instanceof AgentXError ? resetError.message.replace(/^[A-Z_]+: /u, "") : "Git reset failed"}`;
    if (error instanceof AgentXError) return agentXError(error.code, `${error.message.replace(`${error.code}: `, "")}; ${reason}`);
    return new Error(`${error instanceof Error ? error.message : "readiness checks could not run"}; ${reason}`);
  }
}

async function loadManifest(rootPath: string, invocation: MaintainInvocation): Promise<PreparationManifest> {
  try {
    const manifest = JSON.parse(await readFile(resolve(rootPath, ".agentx/preparation-manifest.json"), "utf8")) as PreparationManifest;
    if (
      manifest.schemaVersion !== 2 || !manifest.complete || manifest.installPending === true ||
      manifest.projectName !== invocation.payload.project.name ||
      manifest.projectRevision !== invocation.projectRevision
    ) throw new Error("stale");
    return manifest;
  } catch {
    throw agentXError("WORKSPACE_NOT_READY", "workspace preparation manifest is missing or stale");
  }
}

/**
 * Git for the workspace repository, each command in a throwaway repository that never reads the workspace's config, hooks or attributes files (see
 * isolated-repository.ts): readiness checks (project code) and the agent's own processes can write those at any moment, so a read of them made before a call
 * would not hold during it.
 */
async function git(directory: string, args: readonly string[]): Promise<string> {
  try {
    // `remote get-url` reads one value of the repository's config, from a private copy of the file; nothing in it is run.
    if (args.length === 3 && args[0] === "remote" && args[1] === "get-url") {
      const url = await withIsolatedRepository(directory, "read", {}, (repository) => repository.remoteUrl(args[2]));
      if (url === undefined) throw new Error(`No such remote '${args[2]}'`);
      return `${url}\n`;
    }
    return await runIsolatedGit(directory, args, { timeout: 120_000, maxBuffer: MAX_GIT_OUTPUT });
  } catch (error) {
    if (error instanceof AgentXError) throw error;
    const processError = error as Error & { stderr?: string };
    throw agentXError("CONFIG_INVALID", sanitize(processError.stderr ?? processError.message));
  }
}

function containedPath(rootPath: string, configuredPath: string): string {
  if (isAbsolute(configuredPath)) throw agentXError("CONFIG_INVALID", "repository path must be relative");
  const candidate = resolve(rootPath, configuredPath);
  assertContained(rootPath, candidate);
  return candidate;
}

function assertContained(rootPath: string, candidate: string): void {
  const fromRoot = relative(rootPath, candidate);
  if (fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
    throw agentXError("CONFIG_INVALID", "repository path escapes the workspace root");
  }
}

function sanitize(value: string): string {
  // Redacted before it is cut to its last 16 KiB, where Git says what failed (#170).
  return storedCommandOutput(value.replace(/https:\/\/[^@\s/]+@/giu, "https://[redacted]@"), 16_384) || "Git command failed";
}

/** The message of a reviewed fix's commit: what the fix is for, when the broker says (Plan 6 Task 15), else the one PR feedback fixes always had. */
function reviewedFixMessage(source: "ci" | "conflict" | "feedback" | "tests" | undefined): string {
  return source === "ci" ? "Rovara: fix failing CI" : source === "conflict" ? "Rovara: resolve conflict with the base branch" : source === "tests" ? "Rovara: strengthen a test" : "Rovara: address PR feedback";
}

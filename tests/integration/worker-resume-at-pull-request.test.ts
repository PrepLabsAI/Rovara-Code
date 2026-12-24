// PV2: a task whose workspace volume was released while it waited for the merge is prepared again (broker `re-prepare.ts`): pinned to the commit it started from AND put back on its pull request's recorded head
// (`resumeAt`). Real Git end to end, with the worker's own clone, preparation, candidate read and push: the re-prepared workspace holds the pull request head's tree (the check the feedback review makes before it runs,
// run-task.ts), the manifest keeps the base, a fix made there is appended onto the head with one ordinary fast-forward push (no force, the published commits kept), and a head that does not hold the recorded tree,
// or that cannot be fetched, fails the preparation instead of leaving the workspace at the base. The saved-environment clone (only the default branch) is put back on the head the same way.
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { ProjectDefinition, WorkerInvocation } from "@agentx/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { allowGitFileTransportForTests } from "../../packages/worker/src/git.js";
import { RESUME_HEAD_MISMATCH, prepareWorkspace, preparedBaseResult } from "../../packages/worker/src/prepare.js";
import { readCandidateRepositories } from "../../packages/worker/src/verification/candidate.js";
import { maintainPullRequest } from "../../packages/worker/src/maintain-pull-request.js";
import { restoreFixStart } from "../../packages/worker/src/fix-start.js";

const run = promisify(execFile);
const git = async (directory: string, ...args: string[]): Promise<string> => (await run("git", ["-C", directory, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args])).stdout.trim();
const directories: string[] = [];
let disallow: () => void = () => undefined;
beforeEach(async () => {
  disallow = allowGitFileTransportForTests();
  const home = await mkdtemp(join(tmpdir(), "agentx-resume-home-"));
  directories.push(home);
  vi.stubEnv("HOME", home);
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
});
afterEach(async () => {
  disallow();
  vi.unstubAllEnvs();
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

const HEAD_BRANCH = "agentx/8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";

/** A remote whose `main` is the task's base, whose branch `agentx/task` (pull request 7) holds the task's two published commits, and whose `main` moved on after the task started. */
async function remoteWithPublishedTask() {
  const root = await mkdtemp(join(tmpdir(), "agentx-resume-"));
  directories.push(root);
  const bare = join(root, "origin.git");
  const seed = join(root, "seed");
  await run("git", ["init", "--quiet", "--bare", "--initial-branch=main", bare]);
  await run("git", ["init", "--quiet", "--initial-branch=main", seed]);
  await writeFile(join(seed, "README.md"), "base\n");
  await git(seed, "add", ".");
  await git(seed, "commit", "--quiet", "-m", "base");
  await git(seed, "remote", "add", "origin", pathToFileURL(bare).href);
  await git(seed, "push", "--quiet", "origin", "main");
  const base = await git(seed, "rev-parse", "HEAD");
  await git(seed, "checkout", "--quiet", "-b", HEAD_BRANCH);
  await writeFile(join(seed, "WORK.md"), "the task's published work\n");
  await git(seed, "add", ".");
  await git(seed, "commit", "--quiet", "-m", "work");
  const firstPublished = await git(seed, "rev-parse", "HEAD");
  await writeFile(join(seed, "MORE.md"), "a fix round already pushed\n");
  await git(seed, "add", ".");
  await git(seed, "commit", "--quiet", "-m", "fix round");
  await git(seed, "push", "--quiet", "origin", HEAD_BRANCH);
  const head = await git(seed, "rev-parse", "HEAD");
  const headTree = await git(seed, "rev-parse", "HEAD^{tree}");
  await git(bare, "update-ref", "refs/pull/7/head", head);
  // Main moves on while the task waits: a preparation that took today's head, or the base alone, is not the pull request's code.
  await git(seed, "checkout", "--quiet", "main");
  await writeFile(join(seed, "LATER.md"), "someone else's change\n");
  await git(seed, "add", ".");
  await git(seed, "commit", "--quiet", "-m", "later");
  await git(seed, "push", "--quiet", "origin", "main");
  return { root, bare, base, head, headTree, firstPublished };
}

/** The project as registered (a code host URL); the clone and the pull request fetch read the local remote, as the other preparation tests do. */
const project = (url: string): ProjectDefinition => ({
  name: "payments", revision: 1,
  repositories: [{ name: "demo", url, path: "repo/demo", defaultBranch: "main", credentialRef: "demo-readwrite" }],
  setup: [], readiness: [], orchestratorInstructions: "Delegate all code changes to the remote worker.",
});

/** The worker's own clone (`cloneRepository` in prepare.ts): no checkout, the default branch named, every branch fetched. */
const workerClone = (url: string) => async (_repository: unknown, destination: string) => {
  await run("git", ["clone", "--quiet", "--no-checkout", "--no-local", "--branch", "main", "--", url, destination]);
};
/** The saved environment's clone (saved-env/use.ts): only the default branch is fetched, so the pull request's head is not in it. */
const defaultBranchOnly = (url: string) => async (_repository: unknown, destination: string) => {
  await run("git", ["clone", "--quiet", "--no-checkout", "--no-local", "--single-branch", "--branch", "main", "--", url, destination]);
};

/** A re-prepare of the task's workspace, as the broker sends it: the base pinned, the recorded head to put it back on, the setup in best effort. */
async function rePrepare(remote: Awaited<ReturnType<typeof remoteWithPublishedTask>>, options: { root?: string; resumeAt?: { headSha?: string; headTreeSha?: string; pullRequest?: number }; materializer?: typeof workerClone } = {}) {
  const url = pathToFileURL(remote.bare).href;
  const root = options.root ?? await mkdtemp(join(tmpdir(), "agentx-resume-workspace-"));
  if (options.root === undefined) directories.push(root);
  const manifest = await prepareWorkspace({
    rootPath: root, project: project("https://github.com/example/demo.git"), creationIdentity: "33333333-3333-4333-8333-333333333333",
    materializer: (options.materializer ?? workerClone)(url), pullRequestRemote: () => url,
    commandRunner: async () => { throw new Error("no project command runs here"); },
    bestEffort: {},
    pins: [{ repository: "demo", commit: remote.base }],
    resumeAt: [{ repository: "demo", pullRequest: options.resumeAt?.pullRequest ?? 7, headSha: options.resumeAt?.headSha ?? remote.head, headTreeSha: options.resumeAt?.headTreeSha ?? remote.headTree }],
  });
  return { root, manifest, repository: join(root, "repo", "demo"), url };
}

describe("a released task's workspace prepared again is put back on its pull request's recorded head", () => {
  it("holds the head's tree (what the feedback review checks before it runs), keeps the base in the manifest, and a fix made there is appended on top with one fast-forward push", async () => {
    const remote = await remoteWithPublishedTask();
    const { root, manifest, repository, url } = await rePrepare(remote);
    expect(await git(repository, "rev-parse", "HEAD")).toBe(remote.head);
    expect(await git(repository, "rev-parse", "HEAD^{tree}")).toBe(remote.headTree);
    expect(await readFile(join(repository, "MORE.md"), "utf8")).toBe("a fix round already pushed\n");
    // The base the task started from is what the manifest records (the "before" reads, the base the broker keeps), not the head and not today's main.
    expect(manifest.repositories[0]).toMatchObject({ name: "demo", resolvedCommit: remote.base, checkedOut: { pullRequest: 7, headSha: remote.head } });
    expect(preparedBaseResult(manifest)).toMatchObject({ preparedBase: [{ repositoryId: "demo", baseCommitSha: remote.base }] });

    // The feedback review reads the candidate from the working tree as it is and refuses any tree that is not the pull request head's (run-task.ts, `runFeedbackReviewStage`): the same read, here, is the head's tree.
    const [identity] = await readCandidateRepositories([{ repositoryId: "demo", directory: repository, baseCommitSha: remote.base, installBaselineRoot: root }]);
    expect(identity).toMatchObject({ commitSha: remote.head, treeSha: remote.headTree });
    // A fix round starts from that head: nothing to restore.
    expect(await restoreFixStart(repository, remote.head)).toBe(false);

    // The approved fix is coded there and pushed as an append: one new commit whose parent is the recorded head, an ordinary fast-forward (no force), the published commits kept.
    await writeFile(join(repository, "FIX.md"), "address the reviewer's comment\n");
    const invocation = {
      protocolVersion: 1, kind: "maintain", operationId: crypto.randomUUID(), workspaceId: crypto.randomUUID(), fence: 3, projectRevision: 1, callbackCapability: "c".repeat(64),
      payload: { action: "append", project: project(url), repository: "demo", pullRequestNumber: 7, headBranch: HEAD_BRANCH, baseBranch: "main", expectedHeadCommit: remote.head, repositoryGrant: "push-grant" },
    } satisfies Extract<WorkerInvocation, { kind: "maintain" }>;
    const result = await maintainPullRequest({
      rootPath: root, invocation, credentialProvider: async () => ({}),
      pullRequestUpdateSink: vi.fn(async () => ({ url: "https://github.com/example/demo/pull/7", state: "open" as const, reconciled: false })),
    });
    expect(result).toMatchObject({ action: "append", previousCommit: remote.head });
    expect(await git(remote.bare, "rev-parse", `refs/heads/${HEAD_BRANCH}`)).toBe(result.commit);
    expect(await git(remote.bare, "rev-list", "--parents", "-n", "1", result.commit)).toBe(`${result.commit} ${remote.head}`);
    await expect(git(remote.bare, "merge-base", "--is-ancestor", remote.firstPublished, result.commit)).resolves.toBe("");
    expect((await git(remote.bare, "ls-tree", "-r", "--name-only", result.commit)).split("\n")).toEqual(["FIX.md", "MORE.md", "README.md", "WORK.md"]);
  });

  it("the saved environment's clone, which fetches only the default branch, is put back on the head too (fetched by its sha)", async () => {
    const remote = await remoteWithPublishedTask();
    const { repository, manifest } = await rePrepare(remote, { materializer: defaultBranchOnly });
    expect(await git(repository, "rev-parse", "HEAD")).toBe(remote.head);
    expect(await git(repository, "rev-parse", "HEAD^{tree}")).toBe(remote.headTree);
    expect(manifest.repositories[0]).toMatchObject({ resolvedCommit: remote.base, checkedOut: { pullRequest: 7, headSha: remote.head } });
  });

  it("fails the preparation, never resuming at the base, when the head does not hold the recorded tree or cannot be fetched", async () => {
    const remote = await remoteWithPublishedTask();
    await expect(rePrepare(remote, { resumeAt: { headTreeSha: "f".repeat(40) } })).rejects.toThrow(RESUME_HEAD_MISMATCH);
    // The base's tree is not the head's: a workspace at the base is refused by the same check.
    const baseTree = await git(remote.bare, "rev-parse", `${remote.base}^{tree}`);
    await expect(rePrepare(remote, { resumeAt: { headTreeSha: baseTree } })).rejects.toThrow(RESUME_HEAD_MISMATCH);
    // A head the repository does not hold, and a pull request whose ref names another commit: refused.
    await expect(rePrepare(remote, { resumeAt: { headSha: "e".repeat(40) } })).rejects.toThrow("pull request 7 has a new commit");
    await expect(rePrepare(remote, { resumeAt: { headSha: "e".repeat(40), pullRequest: 99 } })).rejects.toThrow();
  });

  it("a finished workspace is reused for the same resume only while it holds the head and its tree; one moved off the head is refused, never taken as resumed", async () => {
    const remote = await remoteWithPublishedTask();
    const first = await rePrepare(remote);
    const again = await rePrepare(remote, { root: first.root });
    expect(again.manifest.repositories[0]).toMatchObject({ checkedOut: { pullRequest: 7, headSha: remote.head } });
    await git(first.repository, "checkout", "--quiet", "--detach", remote.base);
    await expect(rePrepare(remote, { root: first.root })).rejects.toThrow(RESUME_HEAD_MISMATCH);
  });
});

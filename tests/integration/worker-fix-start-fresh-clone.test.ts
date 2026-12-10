// A task whose workspace volume was released while it waited for the merge is prepared again from a fresh clone of the project (`core/task-flow/re-prepare.ts`). A CI or feedback fix on its pull request must still begin on the pull request's head
// (`restoreFixStart`), so what is already published is kept. Real Git, with the clone the worker makes (`prepare.ts`: no checkout, the default branch named, tags mapped to their own namespace): the head of a branch the task pushed is in that clone, and the
// fix's start puts the workspace on it. A head that was force-pushed away is not in the clone, and then the restore changes nothing (the documented answer for a commit the workspace lacks).
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { allowGitFileTransportForTests } from "../../packages/worker/src/git.js";
import { restoreFixStart } from "../../packages/worker/src/fix-start.js";

const run = promisify(execFile);
const directories: string[] = [];
let disallow: () => void = () => undefined;
beforeEach(() => {
  disallow = allowGitFileTransportForTests();
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
});
afterEach(async () => {
  disallow();
  vi.unstubAllEnvs();
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

const git = async (directory: string, args: string[]): Promise<string> => (await run("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-C", directory, ...args])).stdout.trim();

async function remoteWithPullRequestBranch(): Promise<{ bare: string; main: string; pullRequestHead: string; root: string }> {
  const root = await mkdtemp(join(tmpdir(), "agentx-fix-start-"));
  directories.push(root);
  const bare = join(root, "origin.git");
  const seed = join(root, "seed");
  await run("git", ["init", "--bare", "--initial-branch=main", bare]);
  await run("git", ["clone", bare, seed]);
  await writeFile(join(seed, "a.txt"), "one\n");
  await git(seed, ["add", "."]);
  await git(seed, ["commit", "-m", "one"]);
  await git(seed, ["branch", "-M", "main"]);
  await git(seed, ["push", "origin", "main"]);
  const main = await git(seed, ["rev-parse", "HEAD"]);
  await git(seed, ["checkout", "-b", "rovara/task"]);
  await writeFile(join(seed, "b.txt"), "the task's published work\n");
  await git(seed, ["add", "."]);
  await git(seed, ["commit", "-m", "work"]);
  await git(seed, ["push", "origin", "rovara/task"]);
  const pullRequestHead = await git(seed, ["rev-parse", "HEAD"]);
  // Main moves on while the task waits.
  await git(seed, ["checkout", "main"]);
  await writeFile(join(seed, "c.txt"), "someone else's change\n");
  await git(seed, ["add", "."]);
  await git(seed, ["commit", "-m", "later"]);
  await git(seed, ["push", "origin", "main"]);
  return { bare, main, pullRequestHead, root };
}

const workerClone = async (bare: string, destination: string): Promise<void> => {
  await run("git", ["clone", "--no-checkout", "--branch", "main", "--config", "remote.origin.fetch=+refs/tags/*:refs/rovara/remote-tags/origin/*", "--", bare, destination]);
  await run("git", ["-C", destination, "checkout", "--detach", "--force", "origin/main"]);
};

describe("a fix after the workspace was prepared again", () => {
  it("starts on the pull request's head: the head of the task's branch is in the fresh clone, and the files the pull request published are there", async () => {
    const { bare, pullRequestHead, root } = await remoteWithPullRequestBranch();
    const clone = join(root, "clone");
    await workerClone(bare, clone);
    expect(await restoreFixStart(clone, pullRequestHead)).toBe(true);
    expect(await git(clone, ["rev-parse", "HEAD"])).toBe(pullRequestHead);
    expect(await git(clone, ["show", "HEAD:b.txt"])).toBe("the task's published work");
  });

  it("changes nothing when the head is not in the clone (a branch force-pushed away): the restore says it did not restore", async () => {
    const { bare, root } = await remoteWithPullRequestBranch();
    const clone = join(root, "clone");
    await workerClone(bare, clone);
    const before = await git(clone, ["rev-parse", "HEAD"]);
    expect(await restoreFixStart(clone, "f".repeat(40))).toBe(false);
    expect(await git(clone, ["rev-parse", "HEAD"])).toBe(before);
  });
});

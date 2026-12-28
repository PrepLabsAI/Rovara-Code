// On a hosted worker nobody but the coder writes the workspace's index, so what it staged is not a person's work to protect. Real repositories: Rovara's snapshot commit, then one ordinary Git command of the coder's.
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { commitCandidateWorktree, readCandidateRepositories } from "../../packages/worker/src/verification/candidate.js";
import { createFixtureDirectory } from "../fixtures/index.js";

const git = (repository: string, ...args: string[]) => execFileSync("git", ["-C", repository, "-c", "user.name=AgentX Test", "-c", "user.email=test@example.invalid", ...args], { encoding: "utf8" }).trim();
const TEST_FILE = "test/notes.test.js";

/** A repository whose base commit has an existing test. */
async function withExistingTest() {
  const repository = await createFixtureDirectory("agentx-staged-");
  git(repository, "init", "-q");
  await mkdir(join(repository, "test"));
  await writeFile(join(repository, TEST_FILE), "original\n");
  git(repository, "add", "--all");
  git(repository, "commit", "-qm", "existing test");
  return { repository, base: git(repository, "rev-parse", "HEAD") };
}

describe("a coder's own staging does not stop the next snapshot", () => {
  it.each([
    ["git checkout <base> -- file, then edit", async (r: string, base: string) => { git(r, "checkout", base, "--", TEST_FILE); await writeFile(join(r, TEST_FILE), "original\nadded\n"); }],
    ["git add, then edit again", async (r: string) => { await writeFile(join(r, TEST_FILE), "one\n"); git(r, "add", TEST_FILE); await writeFile(join(r, TEST_FILE), "two\n"); }],
    ["git restore --staged --source=<base> file", async (r: string, base: string) => { git(r, "restore", "--staged", `--source=${base}`, "--", TEST_FILE); }],
    ["git reset <base> -- file", async (r: string, base: string) => { git(r, "reset", "-q", base, "--", TEST_FILE); }],
    ["git rm --cached file", async (r: string) => { git(r, "rm", "-q", "--cached", TEST_FILE); }],
    ["new file: git add, stash, stash pop, then edit", async (r: string) => { await writeFile(join(r, "new.txt"), "one\n"); git(r, "add", "new.txt"); git(r, "stash", "-q"); git(r, "stash", "pop", "-q"); await writeFile(join(r, "new.txt"), "two\n"); }],
  ])("snapshots after %s", async (_name, coder) => {
    const { repository, base } = await withExistingTest();
    const inputs = [{ repositoryId: "app", directory: repository, baseCommitSha: base }];
    await writeFile(join(repository, TEST_FILE), "weakened\n");
    await commitCandidateWorktree(inputs);

    await coder(repository, base);
    const expected = (await readCandidateRepositories(inputs))[0]!.treeSha;

    await expect(commitCandidateWorktree(inputs)).resolves.toMatchObject([{ treeSha: expected }]);
    expect(git(repository, "rev-parse", "HEAD^{tree}")).toBe(expected);
  });
});

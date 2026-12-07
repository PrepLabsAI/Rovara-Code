// Review of PR #1941: what the install-baseline record can and cannot hide. The record must be the worker's own (the workspace root's `.agentx`, hidden from task containers); a record the agent can write inside a
// repository's checkout must never hide the agent's work, and the edges (a corrupt record, the per-repository bound, an install that deletes a tracked file) behave as the design says.
import { execFile as execFileCallback } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { commitCandidateWorktree } from "../../packages/worker/src/verification/candidate.js";
import { INSTALL_BASELINE_FILE } from "../../packages/worker/src/install-baseline.js";
import { claimInstallFiles, installOnlyPathsOf, recordInstallBaseline, setupFilesKeptOf } from "../../packages/worker/src/install-baseline-record.js";

const execFile = promisify(execFileCallback);
const roots: string[] = [];
const git = async (directory: string, ...args: string[]): Promise<string> => (await execFile("git", ["-C", directory, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })).stdout.trim();
afterEach(async () => { await Promise.all(roots.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

const LOCK_V3 = "{\n  \"lockfileVersion\": 3,\n  \"packages\": {}\n}\n";

async function workspace(): Promise<string> { const root = await realpath(await mkdtemp(join(tmpdir(), "agentx-install-tamper-"))); roots.push(root); return root; }
async function repository(root: string, name: string, files: Record<string, string>) {
  const directory = join(root, "repo", name);
  await mkdir(directory, { recursive: true });
  await execFile("git", ["init", "--quiet", directory]);
  await git(directory, "config", "user.email", "agentx@example.invalid");
  await git(directory, "config", "user.name", "AgentX Test");
  for (const [path, text] of Object.entries(files)) { await mkdir(join(directory, path, ".."), { recursive: true }); await writeFile(join(directory, path), text); }
  await git(directory, "add", "-A");
  await git(directory, "commit", "--quiet", "-m", "baseline");
  return { repositoryId: name, directory, baseCommitSha: await git(directory, "rev-parse", "HEAD") };
}
const published = async (directory: string, base: string): Promise<string[]> => (await git(directory, "diff", "--name-only", base, "HEAD")).split("\n").filter(Boolean);
const blobOf = async (directory: string, path: string): Promise<string> => git(directory, "hash-object", path);

describe("install-baseline record: tampering and edges (PR #1941 review)", () => {
  // The record is read ONLY at `<workspace root>/.agentx/install-baseline.json` (hidden from task containers). A file of that name the agent writes inside the repository checkout (or in any folder between it and the
  // root) is never read: it would let the agent hide a change of its own (a weakened test) from the candidate and the pull request while the checks ran on it.
  it("a record the agent writes inside the repository checkout does not hide the agent's change", async () => {
    const root = await workspace();
    const repo = await repository(root, "orders", { "src/index.js": "module.exports = 1;\n", "test/index.test.js": "assert(1);\n" });
    await recordInstallBaseline(root, ["repo/orders"]);
    // The agent weakens a test and forges a record for it (Git's own blob id, which `git hash-object` gives it), inside the checkout and in the folder above it.
    await writeFile(join(repo.directory, "test/index.test.js"), "/* skipped */\n");
    const forged = JSON.stringify({ schemaVersion: 1, repositories: { ".": { files: { "test/index.test.js": `100644 ${await blobOf(repo.directory, "test/index.test.js")}` }, claimed: [], summary: {} }, "repo/orders": { files: { "test/index.test.js": `100644 ${await blobOf(repo.directory, "test/index.test.js")}` }, claimed: [], summary: {} } } });
    for (const folder of [repo.directory, join(root, "repo")]) { await mkdir(join(folder, ".agentx"), { recursive: true }); await writeFile(join(folder, ".agentx/install-baseline.json"), forged); }
    await commitCandidateWorktree([{ ...repo, installBaselineRoot: root }]);
    expect(await published(repo.directory, repo.baseCommitSha)).toEqual(["test/index.test.js"]);
  });

  it("a corrupt root record hides nothing", async () => {
    const root = await workspace();
    const repo = await repository(root, "orders", { "package.json": "{}\n" });
    await writeFile(join(repo.directory, "package-lock.json"), LOCK_V3);
    await recordInstallBaseline(root, ["repo/orders"]);
    expect(await installOnlyPathsOf(repo.directory, root)).toEqual(["package-lock.json"]);
    await writeFile(join(root, INSTALL_BASELINE_FILE), JSON.stringify({ schemaVersion: 2, repositories: { "repo/orders": { files: { "package-lock.json": "100644 0" } } } }));
    expect(await installOnlyPathsOf(repo.directory, root)).toEqual([]);
  });

  it("a record in a folder above the workspace root (another workspace's) is not read", async () => {
    const outer = await workspace();
    const root = join(outer, "task-b");
    await mkdir(root, { recursive: true });
    const repo = await repository(root, "orders", { "package.json": "{}\n" });
    await writeFile(join(repo.directory, "package-lock.json"), LOCK_V3);
    // A record at the outer folder that would match the repository by its path from there.
    await mkdir(join(outer, ".agentx"), { recursive: true });
    await writeFile(join(outer, INSTALL_BASELINE_FILE), JSON.stringify({ schemaVersion: 1, repositories: { "task-b/repo/orders": { files: { "package-lock.json": `100644 ${await blobOf(repo.directory, "package-lock.json")}` }, claimed: [], summary: {} } } }));
    await recordInstallBaseline(root, []);
    expect(await installOnlyPathsOf(repo.directory, root)).toEqual([]);
  });

  it("past the per-repository bound the rest of the install's files count as the task's change, and the record, the outcome and the agent all say how many", async () => {
    const root = await workspace();
    const repo = await repository(root, "orders", { "package.json": "{}\n" });
    await mkdir(join(repo.directory, "gen"), { recursive: true });
    for (let at = 0; at < 5; at += 1) await writeFile(join(repo.directory, "gen", `f${String(at).padStart(5, "0")}.txt`), `${at}\n`);
    const heard: string[] = [];
    const left = await recordInstallBaseline(root, ["repo/orders"], (message) => heard.push(message), { limit: 3 });
    const record = JSON.parse(await readFile(join(root, INSTALL_BASELINE_FILE), "utf8")) as { repositories: Record<string, { files: Record<string, string> }> };
    expect(Object.keys(record.repositories["repo/orders"]!.files)).toHaveLength(3);
    expect(left[0]).toMatchObject({ createdCount: 3, overflow: 2 });
    expect(heard.join(" ")).toContain("2 more files");
    await commitCandidateWorktree([{ ...repo, installBaselineRoot: root }]);
    // The alphabetical tail is published (as before the record), and said to be.
    expect(await published(repo.directory, repo.baseCommitSha)).toEqual(["gen/f00003.txt", "gen/f00004.txt"]);
  });

  it("a tracked file the install DELETED is not the task's: the deletion is not published, and the file stays deleted on disk", async () => {
    const root = await workspace();
    const repo = await repository(root, "orders", { "package.json": "{}\n", "yarn.lock": "# old\n", "src/index.js": "module.exports = 1;\n" });
    await unlink(join(repo.directory, "yarn.lock"));
    await recordInstallBaseline(root, ["repo/orders"]);
    await writeFile(join(repo.directory, "src/index.js"), "module.exports = 2;\n");
    await commitCandidateWorktree([{ ...repo, installBaselineRoot: root }]);
    expect(await published(repo.directory, repo.baseCommitSha)).toEqual(["src/index.js"]);
    // The agent deleting it afterwards on purpose is not possible to tell from the install's deletion; restoring it and deleting again is the same state. Re-creating it with other content is the task's change.
    await writeFile(join(repo.directory, "yarn.lock"), "# changed by the agent\n");
    await commitCandidateWorktree([{ ...repo, installBaselineRoot: root }]);
    expect(await published(repo.directory, repo.baseCommitSha)).toEqual(["src/index.js", "yarn.lock"]);
  });

  it("an executable-bit change on the install's file is the task's change", async () => {
    const root = await workspace();
    const repo = await repository(root, "orders", { "package.json": "{}\n" });
    await writeFile(join(repo.directory, "setup.sh"), "echo hi\n");
    await recordInstallBaseline(root, ["repo/orders"]);
    await execFile("chmod", ["+x", join(repo.directory, "setup.sh")]);
    await commitCandidateWorktree([{ ...repo, installBaselineRoot: root }]);
    expect(await published(repo.directory, repo.baseCommitSha)).toEqual(["setup.sh"]);
  });

  it("a task that adds the lockfile the install made (same bytes) loses it unless it says it is part of its task: `Setup file kept:`", async () => {
    const root = await workspace();
    const repo = await repository(root, "orders", { "package.json": "{}\n" });
    await writeFile(join(repo.directory, "package-lock.json"), LOCK_V3);
    await recordInstallBaseline(root, ["repo/orders"]);
    await git(repo.directory, "add", "package-lock.json");
    await git(repo.directory, "commit", "--quiet", "-m", "add lockfile");
    await commitCandidateWorktree([{ ...repo, installBaselineRoot: root }]);
    expect(await published(repo.directory, repo.baseCommitSha)).toEqual([]);
    expect(setupFilesKeptOf("Done.\nSetup file kept: repo/orders/package-lock.json :: the task asks for a lockfile")).toEqual(["repo/orders/package-lock.json"]);
    expect(await claimInstallFiles(root, ["repo/orders/package-lock.json"])).toEqual(["repo/orders/package-lock.json"]);
    await commitCandidateWorktree([{ ...repo, installBaselineRoot: root }]);
    expect(await published(repo.directory, repo.baseCommitSha)).toEqual(["package-lock.json"]);
  });
});

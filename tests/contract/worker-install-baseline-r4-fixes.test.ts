// PR #1941 round 4 fixes: the single-repository test of a bare claim comes from the project's repository count, and the prompt says what ships.
import { execFile as execFileCallback } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { claimInstallFiles, installLeftOutPrompt, lockfileRuleApplies, recordInstallBaseline } from "../../packages/worker/src/install-baseline-record.js";

const execFile = promisify(execFileCallback);
const roots: string[] = [];
const git = async (directory: string, ...args: string[]): Promise<string> => (await execFile("git", ["-C", directory, ...args], { encoding: "utf8" })).stdout.trim();
afterEach(async () => { await Promise.all(roots.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

const LOCK_V3 = "{\n  \"lockfileVersion\": 3,\n  \"packages\": {}\n}\n";
const LOCK_REWRITTEN = "{\n  \"lockfileVersion\": 3,\n  \"packages\": {},\n  \"rewritten\": true\n}\n";

async function workspace(): Promise<string> { const root = await realpath(await mkdtemp(join(tmpdir(), "agentx-install-r4fix-"))); roots.push(root); return root; }
async function repository(root: string, name: string, files: Record<string, string>): Promise<string> {
  const directory = join(root, "repo", name);
  await mkdir(directory, { recursive: true });
  await execFile("git", ["init", "--quiet", directory]);
  await git(directory, "config", "user.email", "agentx@example.invalid");
  await git(directory, "config", "user.name", "AgentX Test");
  for (const [path, text] of Object.entries(files)) await writeFile(join(directory, path), text);
  await git(directory, "add", "-A");
  await git(directory, "commit", "--quiet", "-m", "baseline");
  return directory;
}

describe("PR #1941 round 4 fixes", () => {
  it("the prompt says a lockfile the repository does not have yet stays out, and that an edit of a tracked file ships", async () => {
    const root = await workspace();
    const directory = await repository(root, "orders", { "package.json": "{}\n", "package-lock.json": LOCK_V3 });
    await writeFile(join(directory, "package-lock.json"), LOCK_REWRITTEN);
    await recordInstallBaseline(root, ["repo/orders"]);
    const prompt = await installLeftOutPrompt(root, "IMPLEMENT");
    expect(prompt).toContain("A lockfile the repository does not have yet");
    expect(prompt).toContain("If you edit a tracked file, your edit ships, a lockfile the repository already has included, so revert accidental churn");
    expect(prompt).not.toContain("even if you edit it");
    expect(prompt).toContain("Without a claim, a file setup left stays out of the pull request.");
  });

  it("the lockfile rule is in force whenever the workspace holds a record, and not without one", async () => {
    const root = await workspace();
    expect(await lockfileRuleApplies(root)).toBe(false);
    await repository(root, "orders", { "package.json": "{}\n", "package-lock.json": LOCK_V3 });
    await recordInstallBaseline(root, ["repo/orders"]);
    expect(await lockfileRuleApplies(root)).toBe(true);
  });

  it("a bare claim is a single-repository claim by the project's repository count, not by how many repositories were recorded", async () => {
    const root = await workspace();
    const orders = await repository(root, "orders", { "package.json": "{}\n" });
    await repository(root, "laptop", { "package.json": "{}\n" });
    // Only orders could be recorded; the project has two repositories. The task made a lockfile there and changed nothing else.
    await recordInstallBaseline(root, ["repo/orders"]);
    await writeFile(join(orders, "package-lock.json"), LOCK_V3);
    expect(await claimInstallFiles(root, ["package-lock.json"], 2)).toEqual([]);
    expect(await claimInstallFiles(root, ["package-lock.json"], 1)).toEqual(["repo/orders/package-lock.json"]);
  });
});

// Review of PR #1941 round 4 (probe tests, m2). Each test states what SHOULD happen; a failing one is a finding.
import { execFile as execFileCallback } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { commitCandidateWorktree } from "../../packages/worker/src/verification/candidate.js";
import { installLeftOutPrompt, lockfileRuleApplies, recordInstallBaseline } from "../../packages/worker/src/install-baseline-record.js";

const execFile = promisify(execFileCallback);
const roots: string[] = [];
const git = async (directory: string, ...args: string[]): Promise<string> => (await execFile("git", ["-C", directory, ...args], { encoding: "utf8" })).stdout.trim();
afterEach(async () => { await Promise.all(roots.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

const LOCK_V3 = "{\n  \"lockfileVersion\": 3,\n  \"packages\": {}\n}\n";
const LOCK_REWRITTEN = "{\n  \"lockfileVersion\": 3,\n  \"packages\": {},\n  \"rewritten\": true\n}\n";
const LOCK_WITH_DEPENDENCY = "{\n  \"lockfileVersion\": 3,\n  \"packages\": { \"node_modules/left-pad\": { \"version\": \"1.3.0\" } }\n}\n";

async function workspace(): Promise<string> { const root = await realpath(await mkdtemp(join(tmpdir(), "agentx-install-r4-"))); roots.push(root); return root; }
async function repository(root: string, name: string, files: Record<string, string>) {
  const directory = join(root, "repo", name);
  await mkdir(directory, { recursive: true });
  await execFile("git", ["init", "--quiet", directory]);
  await git(directory, "config", "user.email", "agentx@example.invalid");
  await git(directory, "config", "user.name", "AgentX Test");
  for (const [path, text] of Object.entries(files)) { await mkdir(join(directory, path, ".."), { recursive: true }); await writeFile(join(directory, path), text); }
  await git(directory, "add", "-A");
  await git(directory, "commit", "--quiet", "-m", "baseline");
  return { repositoryId: name, directory, baseCommitSha: await git(directory, "rev-parse", "HEAD"), installBaselineRoot: root };
}
const published = async (directory: string, base: string): Promise<string[]> => (await git(directory, "diff", "--name-only", base, "HEAD")).split("\n").filter(Boolean);

describe("PR #1941 round 4 review probes", () => {
  // R4-1: the agent prompt now says "A lockfile among them stays out of the pull request unless the task asks for it, even if you edit it". For a lockfile the repository TRACKS and setup rewrote, an edit puts it in the
  // change (installOnlyPaths only drops untouched files; the new-lockfile rule only drops lockfiles the base lacks). The prompt tells the agent its lockfile edits are dropped when they ship.
  it("the prompt's 'stays out even if you edit it' holds for a tracked lockfile setup rewrote", async () => {
    const root = await workspace();
    const repo = await repository(root, "orders", { "package.json": "{\"name\":\"orders\"}\n", "package-lock.json": LOCK_V3 });
    await writeFile(join(repo.directory, "package-lock.json"), LOCK_REWRITTEN);
    await recordInstallBaseline(root, ["repo/orders"]);
    const prompt = await installLeftOutPrompt(root, "IMPLEMENT");
    await writeFile(join(repo.directory, "package.json"), "{\"name\":\"orders\",\"dependencies\":{\"left-pad\":\"1.3.0\"}}\n");
    await writeFile(join(repo.directory, "package-lock.json"), LOCK_WITH_DEPENDENCY);
    await commitCandidateWorktree([repo]);
    const shipped = await published(repo.directory, repo.baseCommitSha);
    const promisesDropEvenIfEdited = /A lockfile among them stays out of the pull request unless the task asks for it, even if you edit it/u.test(prompt);
    expect(!promisesDropEvenIfEdited || !shipped.includes("package-lock.json")).toBe(true);
  });

  // R4-2: lockfileRuleApplies is false when every repository tracks some lockfile, so the PR line drops SETUP_LOCKFILE_RULE_LINE. But the snapshot still drops a new lockfile in another folder of that repository
  // (dropInstallOnlyEntries drops every added lockfile path the base lacks). The pull request is silent about the dropped file.
  it("a new lockfile in another folder of a repository that tracks a lockfile is not dropped without the rule line", async () => {
    const root = await workspace();
    const repo = await repository(root, "mono", { "web/package.json": "{\"name\":\"web\"}\n", "web/package-lock.json": LOCK_V3 });
    await recordInstallBaseline(root, ["repo/mono"]);
    const ruleShown = await lockfileRuleApplies(root);
    // The task scaffolds a new service with its own lockfile.
    await mkdir(join(repo.directory, "api"), { recursive: true });
    await writeFile(join(repo.directory, "api", "package.json"), "{\"name\":\"api\",\"dependencies\":{\"left-pad\":\"1.3.0\"}}\n");
    await writeFile(join(repo.directory, "api", "package-lock.json"), LOCK_WITH_DEPENDENCY);
    await commitCandidateWorktree([repo]);
    const shipped = await published(repo.directory, repo.baseCommitSha);
    // Either the lockfile ships, or the pull request carries the rule line that explains why it is missing.
    expect(shipped.includes("api/package-lock.json") || ruleShown).toBe(true);
  });
});

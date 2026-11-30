// Check reports in a multi-repository workspace (beta failure 2026-11-30): repositories live under repo/<name> inside the workspace, the checks' cwd is that path, and each repository's own report paths are hidden.
import { execFile as execFileCallback } from "node:child_process";
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ProjectCommand } from "@agentx/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { commitCandidateWorktree, readCandidateRepositories } from "../../packages/worker/src/verification/candidate.js";
import { hideCheckReports } from "../../packages/worker/src/verification/check-report-paths.js";

const execFile = promisify(execFileCallback);
const roots: string[] = [];
const git = async (directory: string, ...args: string[]): Promise<string> => (await execFile("git", ["-C", directory, ...args], { encoding: "utf8" })).stdout.trim();
afterEach(async () => { await Promise.all(roots.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

async function repository(root: string, name: string, files: Record<string, string>) {
  // As preparation makes it: a clone of the code host's repository, checked out detached at the base commit.
  const origin = join(root, ".origins", name);
  await mkdir(origin, { recursive: true });
  await execFile("git", ["init", "--quiet", "--initial-branch=develop", origin]);
  await git(origin, "config", "user.email", "agentx@example.invalid");
  await git(origin, "config", "user.name", "AgentX Test");
  for (const [path, text] of Object.entries(files)) { await mkdir(join(origin, path, ".."), { recursive: true }); await writeFile(join(origin, path), text); }
  await git(origin, "add", "-A");
  await git(origin, "commit", "--quiet", "-m", "baseline");
  const directory = join(root, "repo", name);
  await mkdir(join(root, "repo"), { recursive: true });
  await execFile("git", ["clone", "--quiet", "--no-checkout", "--branch", "develop", `file://${origin}`, directory]);
  const base = await git(directory, "rev-parse", "HEAD");
  await git(directory, "checkout", "--quiet", "--detach", "--force", base);
  await git(directory, "config", "user.email", "agentx@example.invalid");
  await git(directory, "config", "user.name", "AgentX Test");
  return { repositoryId: name, directory, baseCommitSha: base };
}

const command = (name: string, ...args: string[]): ProjectCommand => ({ cwd: `repo/${name}`, executable: "uv", args: ["run", "pytest", "-q", ...args], timeoutSeconds: 60 });

describe("check reports in a multi-repository workspace", () => {
  it("hides each repository's own report paths and never counts them as code", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "agentx-reports-multi-")));
    roots.push(root);
    const api = await repository(root, "sample-api-node", { "src/app.js": "x = 1\n" });
    const agent = await repository(root, "sample-agent-py", { "src/app.py": "x = 1\n", ".gitignore": "reports/\n" });
    const other = await repository(root, "sample-unchanged", { "README.md": "hi\n" });
    const repositories = [api, agent, other];
    const checks = [command("sample-api-node", "--junitxml=reports/junit.xml"), command("sample-api-node", "--junitxml=:colon-report.xml"), command("sample-agent-py", "--junitxml=reports/junit.xml")];
    // The agent's own test run already wrote the reports before this stage starts.
    for (const directory of [api.directory, agent.directory]) { await mkdir(join(directory, "reports"), { recursive: true }); await writeFile(join(directory, "reports/junit.xml"), "<testsuite/>\n"); }
    await writeFile(join(api.directory, ":colon-report.xml"), "<x/>\n");
    const hiding = await hideCheckReports(checks, root, repositories);
    expect(hiding.refused).toEqual([]);
    expect(hiding.hidden.sort()).toEqual(["sample-agent-py/reports/junit.xml", "sample-api-node/:colon-report.xml", "sample-api-node/reports/junit.xml"]);
    const before = await readCandidateRepositories(repositories);
    for (const [index, directory] of [api.directory, agent.directory].entries()) {
      await mkdir(join(directory, "reports"), { recursive: true });
      await writeFile(join(directory, "reports/junit.xml"), `<testsuite n="${String(index)}"/>\n`);
    }
    await writeFile(join(api.directory, ":colon-report.xml"), "<x/>\n");
    expect((await readCandidateRepositories(repositories)).map((entry) => entry.treeSha)).toEqual(before.map((entry) => entry.treeSha));
    await writeFile(join(api.directory, "src/app.js"), "x = 2\n");
    await commitCandidateWorktree(repositories);
    expect(await git(api.directory, "ls-tree", "-r", "--name-only", "HEAD")).toBe("src/app.js");
    expect(await git(agent.directory, "ls-tree", "-r", "--name-only", "HEAD")).toBe(".gitignore\nsrc/app.py");
  });

  it("a fresh worker hides a report the task itself committed (an agent's git add -A), so checks no longer change the candidate", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "agentx-reports-multi-")));
    roots.push(root);
    const api = await repository(root, "sample-api-node", { "src/app.js": "x = 1\n" });
    const checks = [command("sample-api-node", "--junitxml=reports/junit.xml")];
    // The first worker hid the report, the agent ran the check and committed everything.
    expect((await hideCheckReports(checks, root, [api])).refused).toEqual([]);
    await mkdir(join(api.directory, "reports"), { recursive: true });
    await writeFile(join(api.directory, "reports/junit.xml"), "<testsuite n=\"1\"/>\n");
    await writeFile(join(api.directory, "src/app.js"), "x = 2\n");
    await git(api.directory, "add", "-A");
    await git(api.directory, "commit", "--quiet", "-m", "agent commit");
    // A restarted worker (empty registry), the same workspace under another path.
    const fresh = await realpath(await mkdtemp(join(tmpdir(), "agentx-reports-multi-fresh-")));
    roots.push(fresh);
    await cp(root, fresh, { recursive: true });
    const moved = { ...api, directory: join(fresh, "repo", "sample-api-node") };
    const explained: string[] = [];
    const hiding = await hideCheckReports(checks, fresh, [moved], (declared, why) => explained.push(`${declared}: ${why}`));
    expect(hiding).toEqual({ hidden: ["sample-api-node/reports/junit.xml"], refused: [] });
    expect(explained).toEqual([]);
    const settled = (await readCandidateRepositories([moved]))[0]!.treeSha;
    for (const run of [2, 3]) {
      await writeFile(join(moved.directory, "reports/junit.xml"), `<testsuite n="${String(run)}"/>\n`);
      expect((await readCandidateRepositories([moved]))[0]!.treeSha).toBe(settled);
    }
    await writeFile(join(moved.directory, "src/app.js"), "x = 3\n");
    expect((await readCandidateRepositories([moved]))[0]!.treeSha).not.toBe(settled);
  });

  it("still refuses a path the base holds, one only HEAD holds when the base is unknown, and says why", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "agentx-reports-multi-")));
    roots.push(root);
    const api = await repository(root, "sample-api-node", { "src/app.js": "x = 1\n", "reports/junit.xml": "<base/>\n" });
    const explained: string[] = [];
    const why = (declared: string, reason: string) => explained.push(`${declared}: ${reason}`);
    expect((await hideCheckReports([command("sample-api-node", "--junitxml=reports/junit.xml")], root, [api], why)).refused).toEqual(["reports/junit.xml"]);
    expect(explained).toEqual(["reports/junit.xml: already in the repository's code"]);
    // Committed by the task, base unknown: nothing tells a report from code.
    await writeFile(join(api.directory, "src/new.xml"), "<new/>\n");
    await git(api.directory, "add", "-A");
    await git(api.directory, "commit", "--quiet", "-m", "task commit");
    const unknownBase = { repositoryId: api.repositoryId, directory: api.directory };
    expect((await hideCheckReports([command("sample-api-node", "--junitxml=src/new.xml")], root, [unknownBase])).refused).toEqual(["src/new.xml"]);
    expect((await hideCheckReports([command("sample-api-node", "--junitxml=src/new.xml")], root, [api])).hidden).toEqual(["sample-api-node/src/new.xml"]);
    explained.length = 0;
    expect((await hideCheckReports([command("sample-api-node", "--junitxml=../outside.xml")], root, [api], why)).refused).toEqual(["../outside.xml"]);
    expect(explained).toEqual(["../outside.xml: outside the project's repositories, or Git or Rovara state"]);
  });
});

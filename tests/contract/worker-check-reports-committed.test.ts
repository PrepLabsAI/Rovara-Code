// REPORTS-FOLLOWUPS round 2 (owner go): a check's report file the AI itself committed (`git add -A` took `reports/junit.xml` into HEAD) must not be in the candidate commit, so it is not in the published pull request.
// A report the task's base already tracks is real code of the repository and is never touched. Real Git, repositories laid out as preparation makes them (repo/<name>, detached at the base commit).
import { execFile as execFileCallback } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ProjectCommand } from "@agentx/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { commitCandidateWorktree, readCandidateRepositories } from "../../packages/worker/src/verification/candidate.js";
import { hideFromCandidate } from "../../packages/worker/src/isolated-git.js";
import { hideCheckReports } from "../../packages/worker/src/verification/check-report-paths.js";

const execFile = promisify(execFileCallback);
const roots: string[] = [];
const git = async (directory: string, ...args: string[]): Promise<string> => (await execFile("git", ["-C", directory, ...args], { encoding: "utf8" })).stdout.trim();
afterEach(async () => { await Promise.all(roots.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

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
const check = (name: string): ProjectCommand => ({ cwd: `repo/${name}`, executable: "uv", args: ["run", "pytest", "-q", "--junitxml=reports/junit.xml"], timeoutSeconds: 60 });
const workspace = async (): Promise<string> => { const root = await realpath(await mkdtemp(join(tmpdir(), "agentx-reports-committed-"))); roots.push(root); return root; };
/** What the published pull request would change: the files that differ between the base and the candidate commit. */
const published = async (directory: string, base: string): Promise<string[]> => (await git(directory, "diff", "--name-only", base, "HEAD")).split("\n").filter(Boolean);
/** The agent's own `git add -A` and commit, with its test run's report in the work tree. */
async function agentCommits(directory: string, files: Record<string, string>, force = false): Promise<void> {
  for (const [path, text] of Object.entries(files)) { await mkdir(join(directory, path, ".."), { recursive: true }); await writeFile(join(directory, path), text); }
  await git(directory, "add", ...(force ? ["-A", "-f"] : ["-A"]));
  await git(directory, "commit", "--quiet", "-m", "agent change");
}

describe("a check report the agent committed is not in the candidate", () => {
  it("is absent from the published diff, stays on disk, and the candidate is stable across check runs", async () => {
    const root = await workspace();
    const repo = await repository(root, "api", { "src/app.py": "x = 1\n" });
    await agentCommits(repo.directory, { "src/app.py": "x = 2\n", "reports/junit.xml": "<testsuite n=\"1\"/>\n" });
    expect(await published(repo.directory, repo.baseCommitSha)).toContain("reports/junit.xml");
    // A fresh worker: the stage hides the declared report (HEAD holds it, the base does not).
    expect((await hideCheckReports([check("api")], root, [repo])).hidden).toEqual(["api/reports/junit.xml"]);
    const before = await readCandidateRepositories([repo]);
    await writeFile(join(repo.directory, "reports/junit.xml"), "<testsuite n=\"2\"/>\n");
    expect((await readCandidateRepositories([repo])).map((entry) => entry.treeSha)).toEqual(before.map((entry) => entry.treeSha));
    const [committed] = await commitCandidateWorktree([repo]);
    expect(await git(repo.directory, "rev-parse", "HEAD")).toBe(committed!.commitSha);
    expect(await published(repo.directory, repo.baseCommitSha)).toEqual(["src/app.py"]);
    expect(await readFile(join(repo.directory, "reports/junit.xml"), "utf8")).toBe("<testsuite n=\"2\"/>\n");
    expect(await git(repo.directory, "status", "--porcelain")).toBe("?? reports/");
    // Another check run, another edit to the code: the report stays out.
    await writeFile(join(repo.directory, "reports/junit.xml"), "<testsuite n=\"3\"/>\n");
    await writeFile(join(repo.directory, "src/app.py"), "x = 3\n");
    await commitCandidateWorktree([repo]);
    expect(await published(repo.directory, repo.baseCommitSha)).toEqual(["src/app.py"]);
  });

  it("is dropped when an ignore rule would have kept it out but the agent force-added it", async () => {
    const root = await workspace();
    const repo = await repository(root, "api", { "src/app.py": "x = 1\n", ".gitignore": "reports/\n" });
    await agentCommits(repo.directory, { "src/app.py": "x = 2\n", "reports/junit.xml": "<testsuite/>\n" }, true);
    expect(await published(repo.directory, repo.baseCommitSha)).toContain("reports/junit.xml");
    await hideCheckReports([check("api")], root, [repo]);
    await commitCandidateWorktree([repo]);
    expect(await published(repo.directory, repo.baseCommitSha)).toEqual(["src/app.py"]);
  });

  it("leaves a report the base already tracks alone: an edit to it ships", async () => {
    const root = await workspace();
    const repo = await repository(root, "api", { "src/app.py": "x = 1\n", "reports/junit.xml": "<testsuite n=\"0\"/>\n" });
    await agentCommits(repo.directory, { "src/app.py": "x = 2\n", "reports/junit.xml": "<testsuite n=\"1\"/>\n" });
    const hiding = await hideCheckReports([check("api")], root, [repo]);
    expect(hiding.hidden).toEqual([]);
    await writeFile(join(repo.directory, "src/app.py"), "x = 3\n");
    await commitCandidateWorktree([repo]);
    expect(await published(repo.directory, repo.baseCommitSha)).toEqual(["reports/junit.xml", "src/app.py"]);
    expect(await git(repo.directory, "show", "HEAD:reports/junit.xml")).toBe("<testsuite n=\"1\"/>");
  });

  it("never drops a base-tracked report even when the path was registered as a report (the base is asked at every snapshot)", async () => {
    const root = await workspace();
    const repo = await repository(root, "api", { "src/app.py": "x = 1\n", "reports/junit.xml": "<testsuite n=\"0\"/>\n" });
    hideFromCandidate(await realpath(repo.directory), "reports/junit.xml", { checkReport: true });
    await agentCommits(repo.directory, { "reports/junit.xml": "<testsuite n=\"9\"/>\n" });
    await commitCandidateWorktree([repo]);
    expect(await git(repo.directory, "show", "HEAD:reports/junit.xml")).toBe("<testsuite n=\"9\"/>");
    expect(await published(repo.directory, repo.baseCommitSha)).toEqual(["reports/junit.xml"]);
  });

  it("works across repositories in one snapshot: dropped where the AI committed it, kept where the base tracks it, nothing where it is absent", async () => {
    const root = await workspace();
    const dropped = await repository(root, "sample-api", { "src/app.js": "a\n" });
    const forced = await repository(root, "sample-agent", { "src/app.py": "a\n", ".gitignore": "reports/\n" });
    const tracked = await repository(root, "sample-tracked", { "src/app.go": "a\n", "reports/junit.xml": "<t n=\"0\"/>\n" });
    const clean = await repository(root, "sample-clean", { "README.md": "hi\n" });
    const repositories = [dropped, forced, tracked, clean];
    await agentCommits(dropped.directory, { "src/app.js": "b\n", "reports/junit.xml": "<t/>\n" });
    await agentCommits(forced.directory, { "src/app.py": "b\n", "reports/junit.xml": "<t/>\n" }, true);
    await agentCommits(tracked.directory, { "src/app.go": "b\n", "reports/junit.xml": "<t n=\"1\"/>\n" });
    const hiding = await hideCheckReports(repositories.map((entry) => check(entry.repositoryId)), root, repositories);
    expect(hiding.hidden.sort()).toEqual(["sample-agent/reports/junit.xml", "sample-api/reports/junit.xml", "sample-clean/reports/junit.xml"]);
    await commitCandidateWorktree(repositories);
    expect(await published(dropped.directory, dropped.baseCommitSha)).toEqual(["src/app.js"]);
    expect(await published(forced.directory, forced.baseCommitSha)).toEqual(["src/app.py"]);
    expect(await published(tracked.directory, tracked.baseCommitSha)).toEqual(["reports/junit.xml", "src/app.go"]);
    expect(await published(clean.directory, clean.baseCommitSha)).toEqual([]);
  });
});

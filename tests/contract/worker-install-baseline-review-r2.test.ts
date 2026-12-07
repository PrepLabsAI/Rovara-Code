// Review of PR #1941 round 2 (probe tests, m2). Each test states what SHOULD happen; a failing one is a finding.
import { execFile as execFileCallback } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { repositoriesNeedingPullRequest, setupOutcomePullRequestLine, type ProjectDefinition } from "@agentx/contracts";
import { commitCandidateWorktree } from "../../packages/worker/src/verification/candidate.js";
import { INSTALL_BASELINE_FILE } from "../../packages/worker/src/install-baseline.js";
import { claimInstallFiles, installLeftOutPrompt, leftOutOutcomeOf, recordInstallBaseline } from "../../packages/worker/src/install-baseline-record.js";
import { prepareWorkspace, type RepositoryMaterializer } from "../../packages/worker/src/prepare.js";

const execFile = promisify(execFileCallback);
const roots: string[] = [];
const git = async (directory: string, ...args: string[]): Promise<string> => (await execFile("git", ["-C", directory, ...args], { encoding: "utf8" })).stdout.trim();
afterEach(async () => { await Promise.all(roots.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

const LOCK_V3 = "{\n  \"lockfileVersion\": 3,\n  \"packages\": {}\n}\n";
const LOCK_WITH_DEPENDENCY = "{\n  \"lockfileVersion\": 3,\n  \"packages\": { \"node_modules/left-pad\": { \"version\": \"1.3.0\" } }\n}\n";

async function workspace(): Promise<string> { const root = await realpath(await mkdtemp(join(tmpdir(), "agentx-install-r2-"))); roots.push(root); return root; }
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
const inputs = <T extends { repositoryId: string }>(root: string, repositories: T[]) => repositories.map((repository) => ({ ...repository, installBaselineRoot: root }));
const published = async (directory: string, base: string): Promise<string[]> => (await git(directory, "diff", "--name-only", base, "HEAD")).split("\n").filter(Boolean);

describe("PR #1941 round 2 review probes", () => {
  // Q2: `Setup file kept: package-lock.json` names a path from ONE repository's root, but claimInstallFiles applies it to EVERY repository of the record.
  it("a claim the agent makes for one repository does not publish the install's lockfile of another repository it never touched", async () => {
    const root = await workspace();
    const orders = await repository(root, "orders", { "package.json": "{\"name\":\"orders\"}\n" });
    const laptop = await repository(root, "laptop", { "package.json": "{\"name\":\"laptop\"}\n" });
    for (const repo of [orders, laptop]) await writeFile(join(repo.directory, "package-lock.json"), LOCK_V3);
    await recordInstallBaseline(root, ["repo/orders", "repo/laptop"]);
    // The agent adds a dependency in orders only and says its lockfile is part of its task.
    await writeFile(join(orders.directory, "package.json"), "{\"name\":\"orders\",\"dependencies\":{\"left-pad\":\"1.3.0\"}}\n");
    await writeFile(join(orders.directory, "package-lock.json"), LOCK_WITH_DEPENDENCY);
    await claimInstallFiles(root, ["package-lock.json"]);
    const committed = await commitCandidateWorktree(inputs(root, [orders, laptop]));
    expect(await published(orders.directory, orders.baseCommitSha)).toEqual(["package-lock.json", "package.json"]);
    // laptop was never touched by the task: it must get no pull request (the bug this PR fixes).
    expect(await published(laptop.directory, laptop.baseCommitSha)).toEqual([]);
    expect(repositoriesNeedingPullRequest(committed).map((entry) => entry.repositoryId)).toEqual(["orders"]);
  });

  // Q2: the "lockfile the base does not have" rule applies whenever a record exists, but the agent is told about it (and how to keep one) only when setup left something.
  it("an agent whose new lockfile will be left out is told so, even when setup itself left nothing", async () => {
    const root = await workspace();
    const repo = await repository(root, "orders", { "package.json": "{\"name\":\"orders\"}\n", "src/index.js": "module.exports = 1;\n" });
    await recordInstallBaseline(root, ["repo/orders"]);
    // The agent is asked to add a dependency and runs `npm install left-pad`, which creates the lockfile.
    await writeFile(join(repo.directory, "package.json"), "{\"name\":\"orders\",\"dependencies\":{\"left-pad\":\"1.3.0\"}}\n");
    await writeFile(join(repo.directory, "package-lock.json"), LOCK_WITH_DEPENDENCY);
    await commitCandidateWorktree(inputs(root, [repo]));
    const shipped = await published(repo.directory, repo.baseCommitSha);
    const prompt = await installLeftOutPrompt(root, "IMPLEMENT");
    // Either the lockfile ships, or the agent was told the rule and the `Setup file kept:` way to keep it.
    expect(shipped.includes("package-lock.json") || prompt.includes("Setup file kept:")).toBe(true);
  });

  // Q6: the capture of "what already differed" is taken at the START of every preparation attempt. A resumed preparation (an earlier attempt ran the install, then stopped) sees the install's lockfile as already there,
  // so it is never recorded and is published as the task's change.
  it("a preparation resumed after its install step ran still records the lockfile that install created", async () => {
    const root = await workspace();
    const sources = new Map<string, string>();
    for (const name of ["orders", "laptop"]) {
      const source = join(await workspace(), name);
      await mkdir(source, { recursive: true });
      await execFile("git", ["init", "--quiet", "--initial-branch=main", source]);
      await writeFile(join(source, "package.json"), `{"name":"${name}"}\n`);
      await git(source, "add", "-A");
      await git(source, "-c", "user.name=Rovara", "-c", "user.email=rovara@example.test", "commit", "--quiet", "-m", "fixture");
      sources.set(name, source);
    }
    const materializer: RepositoryMaterializer = async (repository, destination) => { await execFile("git", ["clone", "--quiet", sources.get(repository.name)!, destination]); };
    const project: ProjectDefinition = {
      name: "pair", revision: 1,
      repositories: ["orders", "laptop"].map((name) => ({ name, url: `http://127.0.0.1/${name}.git`, path: `repo/${name}`, defaultBranch: "main", credentialRef: `${name}-readwrite` })),
      setup: ["orders", "laptop"].map((name) => ({ cwd: `repo/${name}`, executable: "npm", args: ["install"], timeoutSeconds: 600 })),
      readiness: [], orchestratorInstructions: "Delegate all code changes to the remote worker.",
    };
    let attempt = 0;
    // First attempt: orders' install runs (creates its lockfile), then the worker stops during laptop's (a crash, a restart).
    // (A strict run stands in for the stop: best effort records a failed step instead of stopping.)
    await expect(prepareWorkspace({
      rootPath: root, project, materializer,
      commandRunner: async (command) => { attempt += 1; if (command.cwd === "repo/laptop") throw new Error("worker stopped"); await writeFile(join(root, command.cwd, "package-lock.json"), LOCK_V3); return { exitCode: 0, stdout: "", stderr: "" }; },
    })).rejects.toThrow();
    expect(attempt).toBeGreaterThan(0);
    // Second attempt resumes the same workspace.
    const manifest = await prepareWorkspace({
      rootPath: root, project, materializer, bestEffort: {},
      commandRunner: async (command) => { await writeFile(join(root, command.cwd, "package-lock.json"), LOCK_V3); return { exitCode: 0, stdout: "", stderr: "" }; },
    });
    expect(manifest.complete).toBe(true);
    const record = JSON.parse(await readFile(join(root, INSTALL_BASELINE_FILE), "utf8")) as { repositories: Record<string, { files: Record<string, string> }> };
    const prepared = manifest.repositories.map((entry) => ({ repositoryId: entry.name, directory: join(root, entry.path), baseCommitSha: entry.resolvedCommit, installBaselineRoot: root }));
    const committed = await commitCandidateWorktree(prepared);
    expect(Object.keys(record.repositories).sort()).toEqual(["repo/laptop", "repo/orders"]);
    expect(Object.keys(record.repositories["repo/orders"]?.files ?? {})).toEqual(["package-lock.json"]);
    expect(Object.keys(record.repositories["repo/laptop"]?.files ?? {})).toEqual(["package-lock.json"]);
    // Neither repository changed: each candidate commit is its base, so neither needs a pull request. (`repositoriesNeedingPullRequest` answers with every repository when none changed, so the commits are compared.)
    expect(committed.filter((entry) => entry.commitSha !== entry.baseCommitSha)).toEqual([]);
  });

  // Q8: the "Test setup" line is fixed when the preparation ends. A lockfile the agent then changes on purpose (a new dependency) IS in the pull request, while the line says it was left out.
  it("the pull request line does not say a file was left out of the change when the pull request contains it", async () => {
    const root = await workspace();
    const repo = await repository(root, "orders", { "package.json": "{\"name\":\"orders\"}\n" });
    await writeFile(join(repo.directory, "package-lock.json"), LOCK_V3);
    const recorded = await recordInstallBaseline(root, ["repo/orders"]);
    const line = setupOutcomePullRequestLine({ setup: "ok", installLeftOut: leftOutOutcomeOf([{ name: "orders", path: "repo/orders" }], recorded) }) ?? "";
    await writeFile(join(repo.directory, "package.json"), "{\"name\":\"orders\",\"dependencies\":{\"left-pad\":\"1.3.0\"}}\n");
    await writeFile(join(repo.directory, "package-lock.json"), LOCK_WITH_DEPENDENCY);
    await claimInstallFiles(root, ["package-lock.json"]);
    await commitCandidateWorktree(inputs(root, [repo]));
    expect(await published(repo.directory, repo.baseCommitSha)).toContain("package-lock.json");
    expect(line).not.toMatch(/package-lock\.json, which is not part of this change and was left out of it/u);
  });
});

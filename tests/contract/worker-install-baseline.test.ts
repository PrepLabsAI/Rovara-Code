// A project with no saved setup has its install lines run in EVERY repository before the agent starts. What they leave in the files (an `npm install` that creates `package-lock.json`, one that rewrites a tracked lockfile) is
// Rovara's own work, not the task's change: it must not be committed, published or given a pull request of its own. A file the agent changes after the install (a new dependency edits the lockfile) is still the task's.
// Real Git, repositories laid out as preparation makes them (repo/<name>, checked out at the base commit), the install simulated by writing the files it writes and recording the baseline the preparation records.
import { execFile as execFileCallback } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { repositoriesNeedingPullRequest, type ProjectDefinition } from "@agentx/contracts";
import { commitCandidateWorktree, readCandidateRepositories, candidateUnchangedSinceBase } from "../../packages/worker/src/verification/candidate.js";
import { INSTALL_BASELINE_FILE } from "../../packages/worker/src/install-baseline.js";
import { installOnlyPathsOf, recordInstallBaseline, statusWithoutInstallOnly } from "../../packages/worker/src/install-baseline-record.js";
import { publishWorkspaceDiff } from "../../packages/worker/src/artifacts.js";
import { prepareWorkspace, type RepositoryMaterializer } from "../../packages/worker/src/prepare.js";

const execFile = promisify(execFileCallback);
const roots: string[] = [];
const git = async (directory: string, ...args: string[]): Promise<string> => (await execFile("git", ["-C", directory, ...args], { encoding: "utf8" })).stdout.trim();
afterEach(async () => { await Promise.all(roots.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

const LOCK_V3 = "{\n  \"lockfileVersion\": 3,\n  \"packages\": {}\n}\n";
const LOCK_WITH_DEPENDENCY = "{\n  \"lockfileVersion\": 3,\n  \"packages\": { \"node_modules/left-pad\": { \"version\": \"1.3.0\" } }\n}\n";

async function workspace(): Promise<string> { const root = await realpath(await mkdtemp(join(tmpdir(), "agentx-install-baseline-"))); roots.push(root); return root; }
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
/** The files the pull request of a repository would change: the base against the candidate commit. */
const published = async (directory: string, base: string): Promise<string[]> => (await git(directory, "diff", "--name-only", base, "HEAD")).split("\n").filter(Boolean);
/** What the preparation does when its steps have ended. */
const preparationEnds = (root: string, repositories: Array<{ directory: string }>) => recordInstallBaseline(root, repositories.map((repository) => repository.directory.slice(root.length + 1)));
async function manifestOf(root: string, repositories: Array<{ repositoryId: string; directory: string; baseCommitSha: string }>): Promise<void> {
  await mkdir(join(root, ".agentx"), { recursive: true });
  await writeFile(join(root, ".agentx/preparation-manifest.json"), JSON.stringify({ schemaVersion: 2, repositories: repositories.map((entry) => ({ name: entry.repositoryId, path: `repo/${entry.repositoryId}`, resolvedCommit: entry.baseCommitSha })) }));
}

describe("what the install left is not the task's change", () => {
  it("a lockfile the install creates is not in the candidate, so the repository it was only installed in gets no pull request", async () => {
    const root = await workspace();
    const orders = await repository(root, "orders", { "package.json": "{\"name\":\"orders\"}\n", "src/index.js": "module.exports = 1;\n" });
    const laptop = await repository(root, "laptop", { "package.json": "{\"name\":\"laptop\"}\n" });
    // The install of each repository creates a lockfile that the repository never had; then the agent edits the orders code only.
    for (const repo of [orders, laptop]) await writeFile(join(repo.directory, "package-lock.json"), LOCK_V3);
    await preparationEnds(root, [orders, laptop]);
    await writeFile(join(orders.directory, "src/index.js"), "module.exports = 2;\n");

    const committed = await commitCandidateWorktree([orders, laptop]);
    expect(await published(orders.directory, orders.baseCommitSha)).toEqual(["src/index.js"]);
    expect(await published(laptop.directory, laptop.baseCommitSha)).toEqual([]);
    // The broker's rule for which repositories get a pull request: only the one the agent changed.
    const needing = repositoriesNeedingPullRequest(committed);
    expect(needing.map((entry) => entry.repositoryId)).toEqual(["orders"]);
    // The lockfile is still on disk for the agent and its checks; the work tree matches the candidate, so a checked publication is not refused as "changed".
    expect(await readFile(join(laptop.directory, "package-lock.json"), "utf8")).toBe(LOCK_V3);
    expect((await readCandidateRepositories([orders, laptop])).map((entry) => entry.treeSha)).toEqual(committed.map((entry) => entry.treeSha));
    expect(await candidateUnchangedSinceBase([laptop], committed.filter((entry) => entry.repositoryId === "laptop"))).toBe(true);
  });

  it("a repository the install only touched is unchanged for the whole task, so a task that changed nothing else has nothing to publish", async () => {
    const root = await workspace();
    const laptop = await repository(root, "laptop", { "package.json": "{\"name\":\"laptop\"}\n" });
    await writeFile(join(laptop.directory, "package-lock.json"), LOCK_V3);
    await preparationEnds(root, [laptop]);
    const committed = await commitCandidateWorktree([laptop]);
    expect(committed[0]!.commitSha).toBe(laptop.baseCommitSha);
    expect(await candidateUnchangedSinceBase([laptop], committed)).toBe(true);
  });

  it("a tracked lockfile the install rewrote (an older format brought up to date) is not a change either", async () => {
    const root = await workspace();
    const repo = await repository(root, "orders", { "package-lock.json": "{\n  \"lockfileVersion\": 1\n}\n", "src/index.js": "module.exports = 1;\n" });
    await writeFile(join(repo.directory, "package-lock.json"), LOCK_V3);
    await preparationEnds(root, [repo]);
    await writeFile(join(repo.directory, "src/index.js"), "module.exports = 2;\n");
    await commitCandidateWorktree([repo]);
    expect(await published(repo.directory, repo.baseCommitSha)).toEqual(["src/index.js"]);
  });

  it("a lockfile the agent changes after the install (a new dependency) is kept, in full", async () => {
    const root = await workspace();
    const repo = await repository(root, "orders", { "package.json": "{\"name\":\"orders\"}\n", "src/index.js": "module.exports = 1;\n" });
    await writeFile(join(repo.directory, "package-lock.json"), LOCK_V3);
    await preparationEnds(root, [repo]);
    await writeFile(join(repo.directory, "package.json"), "{\"name\":\"orders\",\"dependencies\":{\"left-pad\":\"1.3.0\"}}\n");
    await writeFile(join(repo.directory, "package-lock.json"), LOCK_WITH_DEPENDENCY);
    await commitCandidateWorktree([repo]);
    expect(await published(repo.directory, repo.baseCommitSha)).toEqual(["package-lock.json", "package.json"]);
    expect(await git(repo.directory, "show", "HEAD:package-lock.json")).toBe(LOCK_WITH_DEPENDENCY.trim());
  });

  it("an install lockfile the agent changes and then changes back to what the install left is the install's again", async () => {
    const root = await workspace();
    const repo = await repository(root, "orders", { "package.json": "{\"name\":\"orders\"}\n" });
    await writeFile(join(repo.directory, "package-lock.json"), LOCK_V3);
    await preparationEnds(root, [repo]);
    await writeFile(join(repo.directory, "package-lock.json"), LOCK_WITH_DEPENDENCY);
    expect((await readCandidateRepositories([repo]))[0]!.treeSha).not.toBe(await git(repo.directory, "rev-parse", `${repo.baseCommitSha}^{tree}`));
    await writeFile(join(repo.directory, "package-lock.json"), LOCK_V3);
    expect((await readCandidateRepositories([repo]))[0]!.treeSha).toBe(await git(repo.directory, "rev-parse", `${repo.baseCommitSha}^{tree}`));
  });

  it("an agent that commits the install's lockfile with its own change does not ship it", async () => {
    const root = await workspace();
    const repo = await repository(root, "orders", { "src/index.js": "module.exports = 1;\n" });
    await writeFile(join(repo.directory, "package-lock.json"), LOCK_V3);
    await preparationEnds(root, [repo]);
    await writeFile(join(repo.directory, "src/index.js"), "module.exports = 2;\n");
    await git(repo.directory, "add", "-A");
    await git(repo.directory, "commit", "--quiet", "-m", "agent change");
    expect(await published(repo.directory, repo.baseCommitSha)).toContain("package-lock.json");
    await commitCandidateWorktree([repo]);
    expect(await published(repo.directory, repo.baseCommitSha)).toEqual(["src/index.js"]);
  });

  it("without a record every file counts as before (a repository that was not prepared by Rovara)", async () => {
    const root = await workspace();
    const repo = await repository(root, "orders", { "package.json": "{\"name\":\"orders\"}\n" });
    await writeFile(join(repo.directory, "package-lock.json"), LOCK_V3);
    await commitCandidateWorktree([repo]);
    expect(await published(repo.directory, repo.baseCommitSha)).toEqual(["package-lock.json"]);
  });

  it("files that Git ignores (node_modules) are never recorded, and a record that does not read hides nothing", async () => {
    const root = await workspace();
    const repo = await repository(root, "orders", { ".gitignore": "node_modules/\n", "src/index.js": "module.exports = 1;\n" });
    await mkdir(join(repo.directory, "node_modules/left-pad"), { recursive: true });
    await writeFile(join(repo.directory, "node_modules/left-pad/index.js"), "x\n");
    await writeFile(join(repo.directory, "package-lock.json"), LOCK_V3);
    await preparationEnds(root, [repo]);
    const record = JSON.parse(await readFile(join(root, INSTALL_BASELINE_FILE), "utf8")) as { repositories: Record<string, Record<string, string>> };
    expect(Object.keys(record.repositories["repo/orders"]!)).toEqual(["package-lock.json"]);
    expect(await installOnlyPathsOf(repo.directory)).toEqual(["package-lock.json"]);
    await writeFile(join(root, INSTALL_BASELINE_FILE), "{not json");
    expect(await installOnlyPathsOf(repo.directory)).toEqual([]);
  });

  it("the status a publication reads, and the diff the task page shows, leave the install's files out and keep the agent's", async () => {
    const root = await workspace();
    const orders = await repository(root, "orders", { "src/index.js": "module.exports = 1;\n" });
    const laptop = await repository(root, "laptop", { "package.json": "{\"name\":\"laptop\"}\n" });
    await manifestOf(root, [orders, laptop]);
    for (const repo of [orders, laptop]) await writeFile(join(repo.directory, "package-lock.json"), LOCK_V3);
    await preparationEnds(root, [orders, laptop]);
    await writeFile(join(orders.directory, "src/index.js"), "module.exports = 2;\n");
    const status = async (directory: string) => (await execFile("git", ["-C", directory, "status", "--porcelain=v1", "--untracked-files=all"], { encoding: "utf8" })).stdout;
    expect(await statusWithoutInstallOnly(laptop.directory, await status(laptop.directory))).toBe("");
    expect(await statusWithoutInstallOnly(orders.directory, await status(orders.directory))).toBe(" M src/index.js\n");
    const artifacts: string[] = [];
    const { changed } = await publishWorkspaceDiff(root, async (artifact) => { artifacts.push(artifact.content); });
    expect(changed).toBe(true);
    expect(artifacts[0]).toContain("src/index.js");
    expect(artifacts[0]).not.toContain("package-lock.json");
    // Only the install's files in the one repository: the other still shows the agent's change, so the task is "changed" only because of it.
    await git(orders.directory, "checkout", "--quiet", "--", "src/index.js");
    expect((await publishWorkspaceDiff(root, async () => undefined)).changed).toBe(false);
  });

  it("a real preparation of a two-repository project records what its `npm install` steps left, and the task's candidate leaves it out", async () => {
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
    const manifest = await prepareWorkspace({
      rootPath: root, project, materializer, bestEffort: {},
      // What `npm install` does in a repository that has no lockfile: it creates one.
      commandRunner: async (command) => { await writeFile(join(root, command.cwd, "package-lock.json"), LOCK_V3); return { exitCode: 0, stdout: "", stderr: "" }; },
    });
    expect(manifest.complete).toBe(true);
    const record = JSON.parse(await readFile(join(root, INSTALL_BASELINE_FILE), "utf8")) as { repositories: Record<string, Record<string, string>> };
    expect(Object.keys(record.repositories).sort()).toEqual(["repo/laptop", "repo/orders"]);
    expect(Object.keys(record.repositories["repo/laptop"]!)).toEqual(["package-lock.json"]);
    // The agent changes the orders code only.
    const inputs = manifest.repositories.map((entry) => ({ repositoryId: entry.name, directory: join(root, entry.path), baseCommitSha: entry.resolvedCommit }));
    await writeFile(join(root, "repo/orders/index.js"), "module.exports = 1;\n");
    const committed = await commitCandidateWorktree(inputs);
    expect(repositoriesNeedingPullRequest(committed).map((entry) => entry.repositoryId)).toEqual(["orders"]);
    expect(await published(join(root, "repo/orders"), inputs.find((entry) => entry.repositoryId === "orders")!.baseCommitSha)).toEqual(["index.js"]);
    expect(await published(join(root, "repo/laptop"), inputs.find((entry) => entry.repositoryId === "laptop")!.baseCommitSha)).toEqual([]);
  });
});

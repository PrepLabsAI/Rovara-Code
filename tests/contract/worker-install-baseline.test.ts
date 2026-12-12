// A project with no saved setup has its install lines run in EVERY repository before the agent starts. What they leave in the files (an `npm install` that creates `package-lock.json`, one that rewrites a tracked lockfile) is
// Rovara's own work, not the task's change: it must not be committed, published or given a pull request of its own. A file the agent changes after the install (a new dependency edits the lockfile) is still the task's.
// Real Git, repositories laid out as preparation makes them (repo/<name>, checked out at the base commit), the install simulated by writing the files it writes and recording the baseline the preparation records.
import { execFile as execFileCallback } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { repositoriesNeedingPullRequest, type ProjectDefinition } from "@agentx/contracts";
import { commitCandidateWorktree, readCandidateRepositories, candidateUnchangedSinceBase } from "../../packages/worker/src/verification/candidate.js";
import { INSTALL_BASELINE_FILE } from "../../packages/worker/src/install-baseline.js";
import { captureChangedFiles, claimInstallFiles, installLeftOutPrompt, loadOrCaptureBefore, installOnlyPathsOf, leftOutOutcomeOf, recordInstallBaseline, setupFilesKeptOf, statusWithoutInstallOnly } from "../../packages/worker/src/install-baseline-record.js";
import { setupOutcomePullRequestLine } from "@agentx/contracts";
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
/** The inputs the worker gives the candidate: each repository with the workspace root its install record is read from. */
const inputs = <T extends { repositoryId: string }>(root: string, repositories: T[]) => repositories.map((repository) => ({ ...repository, installBaselineRoot: root }));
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

    const committed = await commitCandidateWorktree(inputs(root, [orders, laptop]));
    expect(await published(orders.directory, orders.baseCommitSha)).toEqual(["src/index.js"]);
    expect(await published(laptop.directory, laptop.baseCommitSha)).toEqual([]);
    // The broker's rule for which repositories get a pull request: only the one the agent changed.
    const needing = repositoriesNeedingPullRequest(committed);
    expect(needing.map((entry) => entry.repositoryId)).toEqual(["orders"]);
    // The lockfile is still on disk for the agent and its checks; the work tree matches the candidate, so a checked publication is not refused as "changed".
    expect(await readFile(join(laptop.directory, "package-lock.json"), "utf8")).toBe(LOCK_V3);
    expect((await readCandidateRepositories(inputs(root, [orders, laptop]))).map((entry) => entry.treeSha)).toEqual(committed.map((entry) => entry.treeSha));
    expect(await candidateUnchangedSinceBase(inputs(root, [laptop]), committed.filter((entry) => entry.repositoryId === "laptop"))).toBe(true);
  });

  it("a repository the install only touched is unchanged for the whole task, so a task that changed nothing else has nothing to publish", async () => {
    const root = await workspace();
    const laptop = await repository(root, "laptop", { "package.json": "{\"name\":\"laptop\"}\n" });
    await writeFile(join(laptop.directory, "package-lock.json"), LOCK_V3);
    await preparationEnds(root, [laptop]);
    const committed = await commitCandidateWorktree(inputs(root, [laptop]));
    expect(committed[0]!.commitSha).toBe(laptop.baseCommitSha);
    expect(await candidateUnchangedSinceBase(inputs(root, [laptop]), committed)).toBe(true);
  });

  it("a tracked lockfile the install rewrote (an older format brought up to date) is not a change either", async () => {
    const root = await workspace();
    const repo = await repository(root, "orders", { "package-lock.json": "{\n  \"lockfileVersion\": 1\n}\n", "src/index.js": "module.exports = 1;\n" });
    await writeFile(join(repo.directory, "package-lock.json"), LOCK_V3);
    await preparationEnds(root, [repo]);
    await writeFile(join(repo.directory, "src/index.js"), "module.exports = 2;\n");
    await commitCandidateWorktree(inputs(root, [repo]));
    expect(await published(repo.directory, repo.baseCommitSha)).toEqual(["src/index.js"]);
  });

  it("a lockfile the agent changes after the install (a new dependency) is kept, in full", async () => {
    const root = await workspace();
    // The repository has its own (older) lockfile, which the install rewrote.
    const repo = await repository(root, "orders", { "package.json": "{\"name\":\"orders\"}\n", "src/index.js": "module.exports = 1;\n", "package-lock.json": "{\"lockfileVersion\":2}\n" });
    await writeFile(join(repo.directory, "package-lock.json"), LOCK_V3);
    await preparationEnds(root, [repo]);
    await writeFile(join(repo.directory, "package.json"), "{\"name\":\"orders\",\"dependencies\":{\"left-pad\":\"1.3.0\"}}\n");
    await writeFile(join(repo.directory, "package-lock.json"), LOCK_WITH_DEPENDENCY);
    await commitCandidateWorktree(inputs(root, [repo]));
    expect(await published(repo.directory, repo.baseCommitSha)).toEqual(["package-lock.json", "package.json"]);
    expect(await git(repo.directory, "show", "HEAD:package-lock.json")).toBe(LOCK_WITH_DEPENDENCY.trim());
  });

  it("an install lockfile the agent changes and then changes back to what the install left is the install's again", async () => {
    const root = await workspace();
    const repo = await repository(root, "orders", { "package.json": "{\"name\":\"orders\"}\n", "package-lock.json": "{\"lockfileVersion\":2}\n" });
    await writeFile(join(repo.directory, "package-lock.json"), LOCK_V3);
    await preparationEnds(root, [repo]);
    await writeFile(join(repo.directory, "package-lock.json"), LOCK_WITH_DEPENDENCY);
    expect((await readCandidateRepositories(inputs(root, [repo])))[0]!.treeSha).not.toBe(await git(repo.directory, "rev-parse", `${repo.baseCommitSha}^{tree}`));
    await writeFile(join(repo.directory, "package-lock.json"), LOCK_V3);
    expect((await readCandidateRepositories(inputs(root, [repo])))[0]!.treeSha).toBe(await git(repo.directory, "rev-parse", `${repo.baseCommitSha}^{tree}`));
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
    await commitCandidateWorktree(inputs(root, [repo]));
    expect(await published(repo.directory, repo.baseCommitSha)).toEqual(["src/index.js"]);
  });

  it("without a record every file counts as before (a repository that was not prepared by Rovara)", async () => {
    const root = await workspace();
    const repo = await repository(root, "orders", { "package.json": "{\"name\":\"orders\"}\n" });
    await writeFile(join(repo.directory, "package-lock.json"), LOCK_V3);
    await commitCandidateWorktree(inputs(root, [repo]));
    expect(await published(repo.directory, repo.baseCommitSha)).toEqual(["package-lock.json"]);
  });

  it("files that Git ignores (node_modules) are never recorded, and a record that does not read hides nothing", async () => {
    const root = await workspace();
    const repo = await repository(root, "orders", { ".gitignore": "node_modules/\n", "src/index.js": "module.exports = 1;\n" });
    await mkdir(join(repo.directory, "node_modules/left-pad"), { recursive: true });
    await writeFile(join(repo.directory, "node_modules/left-pad/index.js"), "x\n");
    await writeFile(join(repo.directory, "package-lock.json"), LOCK_V3);
    await preparationEnds(root, [repo]);
    const record = JSON.parse(await readFile(join(root, INSTALL_BASELINE_FILE), "utf8")) as { repositories: Record<string, { files: Record<string, string> }> };
    expect(Object.keys(record.repositories["repo/orders"]!.files)).toEqual(["package-lock.json"]);
    expect(await installOnlyPathsOf(repo.directory, root)).toEqual(["package-lock.json"]);
    await writeFile(join(root, INSTALL_BASELINE_FILE), "{not json");
    expect(await installOnlyPathsOf(repo.directory, root)).toEqual([]);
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
    expect(await statusWithoutInstallOnly(laptop.directory, root, await status(laptop.directory))).toBe("");
    expect(await statusWithoutInstallOnly(orders.directory, root, await status(orders.directory))).toBe(" M src/index.js\n");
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
    const record = JSON.parse(await readFile(join(root, INSTALL_BASELINE_FILE), "utf8")) as { repositories: Record<string, { files: Record<string, string> }> };
    expect(Object.keys(record.repositories).sort()).toEqual(["repo/laptop", "repo/orders"]);
    expect(Object.keys(record.repositories["repo/laptop"]!.files)).toEqual(["package-lock.json"]);
    // The agent changes the orders code only.
    const prepared = manifest.repositories.map((entry) => ({ repositoryId: entry.name, directory: join(root, entry.path), baseCommitSha: entry.resolvedCommit, installBaselineRoot: root }));
    await writeFile(join(root, "repo/orders/index.js"), "module.exports = 1;\n");
    const committed = await commitCandidateWorktree(prepared);
    expect(repositoriesNeedingPullRequest(committed).map((entry) => entry.repositoryId)).toEqual(["orders"]);
    expect(await published(join(root, "repo/orders"), prepared.find((entry) => entry.repositoryId === "orders")!.baseCommitSha)).toEqual(["index.js"]);
    expect(await published(join(root, "repo/laptop"), prepared.find((entry) => entry.repositoryId === "laptop")!.baseCommitSha)).toEqual([]);
  });

  it("a snapshot that names no root means 'physically unchanged': the setup's tracked-file guard still sees the install's files", async () => {
    const root = await workspace();
    const repo = await repository(root, "orders", { "package.json": "{}\n" });
    await writeFile(join(repo.directory, "package-lock.json"), LOCK_V3);
    await recordInstallBaseline(root, ["repo/orders"]);
    const base = await git(repo.directory, "rev-parse", `${repo.baseCommitSha}^{tree}`);
    expect((await readCandidateRepositories([repo]))[0]!.treeSha).not.toBe(base);
    expect((await readCandidateRepositories(inputs(root, [repo])))[0]!.treeSha).toBe(base);
  });

  it("a file the install deleted, and a link it made, are not the task's change; a link the agent retargets is", async () => {
    const root = await workspace();
    const repo = await repository(root, "orders", { "package.json": "{}\n", "old.lock": "x\n", "src/index.js": "module.exports = 1;\n" });
    await unlink(join(repo.directory, "old.lock"));
    await symlink("package.json", join(repo.directory, "link-made-by-install"));
    await recordInstallBaseline(root, ["repo/orders"]);
    const base = await git(repo.directory, "rev-parse", `${repo.baseCommitSha}^{tree}`);
    expect((await readCandidateRepositories(inputs(root, [repo])))[0]!.treeSha).toBe(base);
    await unlink(join(repo.directory, "link-made-by-install"));
    await symlink("src/index.js", join(repo.directory, "link-made-by-install"));
    expect((await readCandidateRepositories(inputs(root, [repo])))[0]!.treeSha).not.toBe(base);
  });

  it("a lockfile the repository does not have, created by the agent's own dependency change, is left out unless the agent says it belongs to the task", async () => {
    const root = await workspace();
    const repo = await repository(root, "orders", { "package.json": "{\"name\":\"orders\"}\n" });
    await recordInstallBaseline(root, ["repo/orders"]);
    await writeFile(join(repo.directory, "package.json"), "{\"name\":\"orders\",\"dependencies\":{\"left-pad\":\"1.3.0\"}}\n");
    await writeFile(join(repo.directory, "package-lock.json"), LOCK_WITH_DEPENDENCY);
    await commitCandidateWorktree(inputs(root, [repo]));
    expect(await published(repo.directory, repo.baseCommitSha)).toEqual(["package.json"]);
    // The status a publication reads leaves the same lockfile out, so the checked publication is not refused for it.
    const status = (await execFile("git", ["-C", repo.directory, "status", "--porcelain=v1", "--untracked-files=all"], { encoding: "utf8" })).stdout;
    expect(await statusWithoutInstallOnly(repo.directory, root, status)).toBe("");
    expect(await claimInstallFiles(root, setupFilesKeptOf("All done.\nSetup file kept: package-lock.json :: the task asked for a lockfile"))).toEqual(["repo/orders/package-lock.json"]);
    await commitCandidateWorktree(inputs(root, [repo]));
    expect(await published(repo.directory, repo.baseCommitSha)).toEqual(["package-lock.json", "package.json"]);
  });

  // Beta 1212 (W3): `status --short` quotes a path with a space or a bracket, and the quoted text was never matched to the recorded path, so `.venv/.../launcher manifest.xml` was "a file the plan did not name".
  it("a file the install left with a space or a bracket in its name is hidden from the status like any other, and the agent's own such file is not", async () => {
    const root = await workspace();
    const repo = await repository(root, "known-failing", { "app/durations.py": "x = 1\n" });
    await mkdir(join(repo.directory, ".venv/lib/site-packages/setuptools/command"), { recursive: true });
    await writeFile(join(repo.directory, ".venv/lib/site-packages/setuptools/command/launcher manifest.xml"), "<m/>\n");
    await writeFile(join(repo.directory, ".venv/lib/site-packages/setuptools/script (dev).tmpl"), "t\n");
    await writeFile(join(repo.directory, ".venv/plain.txt"), "p\n");
    await recordInstallBaseline(root, ["repo/known-failing"]);
    await writeFile(join(repo.directory, "my notes (draft).txt"), "mine\n");
    const status = (await execFile("git", ["-C", repo.directory, "status", "--short", "--untracked-files=all"], { encoding: "utf8" })).stdout;
    expect(status).toContain("script (dev).tmpl");
    expect(await statusWithoutInstallOnly(repo.directory, root, status)).toBe('?? "my notes (draft).txt"\n');
  });

  it("a file a reading step wrote before the install began is not recorded as the install's", async () => {
    const root = await workspace();
    const repo = await repository(root, "orders", { "package.json": "{}\n" });
    await writeFile(join(repo.directory, "notes-from-planning.md"), "plan\n");
    const before = await captureChangedFiles(root, ["repo/orders"]);
    await writeFile(join(repo.directory, "package-lock.json"), LOCK_V3);
    await recordInstallBaseline(root, ["repo/orders"], undefined, { before });
    expect(await installOnlyPathsOf(repo.directory, root)).toEqual(["package-lock.json"]);
    await writeFile(join(repo.directory, "src.js"), "x\n");
    await commitCandidateWorktree(inputs(root, [repo]));
    expect(await published(repo.directory, repo.baseCommitSha)).toEqual(["notes-from-planning.md", "src.js"]);
  });

  it("the agent is told which files setup left out and how to keep one, and the pull request line says so", async () => {
    const root = await workspace();
    const repo = await repository(root, "orders", { "package.json": "{}\n", "yarn.lock": "# old\n" });
    await writeFile(join(repo.directory, "package-lock.json"), LOCK_V3);
    await writeFile(join(repo.directory, "yarn.lock"), "# rewritten\n");
    const left = await recordInstallBaseline(root, ["repo/orders"]);
    const prompt = await installLeftOutPrompt(root, "IMPLEMENT");
    expect(await installLeftOutPrompt(root, "PLAN")).toBe("");
    expect(prompt).toContain("repo/orders: setup created package-lock.json, changed 1 tracked file");
    expect(prompt).toContain("Setup file kept: <repository path>/<file> :: <why>");
    expect(prompt).toContain("A lockfile the repository does not have yet");
    expect(prompt).toContain("add a claim");
    const rows = leftOutOutcomeOf([{ name: "orders", path: "repo/orders" }], left);
    const line = setupOutcomePullRequestLine({ setup: "ok", installLeftOut: rows, lockfileRule: true });
    expect(line).toContain("Setup in orders created package-lock.json. It is left out of this change unless the task asks for it, even if the change edits it, and checks ran with it present.");
    expect(line).toContain("A lockfile a repository does not already have, in any folder, is left out of this change unless the task asks for it.");
    expect(line).toContain("Setup changed 1 tracked file in orders; this pull request keeps the repository's own version unless the change edits it.");
    expect(setupOutcomePullRequestLine({ setup: "ok" })).toBeUndefined();
  });

  it("a record left by an earlier workspace is cleared when the manifest is made again", async () => {
    const root = await workspace();
    await mkdir(join(root, ".agentx"), { recursive: true });
    await writeFile(join(root, INSTALL_BASELINE_FILE), JSON.stringify({ schemaVersion: 1, repositories: { "repo/orders": { files: { "package-lock.json": "100644 " + "a".repeat(40) }, claimed: [], summary: {} } } }));
    const source = join(await workspace(), "orders");
    await mkdir(source, { recursive: true });
    await execFile("git", ["init", "--quiet", "--initial-branch=main", source]);
    await writeFile(join(source, "package.json"), "{}\n");
    await git(source, "add", "-A");
    await git(source, "-c", "user.name=Rovara", "-c", "user.email=rovara@example.test", "commit", "--quiet", "-m", "fixture");
    const project: ProjectDefinition = { name: "solo", revision: 1, repositories: [{ name: "orders", url: "http://127.0.0.1/orders.git", path: "repo/orders", defaultBranch: "main", credentialRef: "orders-readwrite" }], setup: [], readiness: [], orchestratorInstructions: "x" };
    await prepareWorkspace({ rootPath: root, project, bestEffort: {}, materializer: async (_repository, destination) => { await execFile("git", ["clone", "--quiet", source, destination]); }, commandRunner: async () => ({ exitCode: 0, stdout: "", stderr: "" }) });
    const record = JSON.parse(await readFile(join(root, INSTALL_BASELINE_FILE), "utf8")) as { repositories: Record<string, { files: Record<string, string> }> };
    expect(record.repositories["repo/orders"]!.files).toEqual({});
  });

  it("the outcome of a prepared workspace carries the lockfile rule, and the state taken before the install is kept for a resumed preparation", async () => {
    const root = await workspace();
    const source = join(await workspace(), "orders");
    await mkdir(source, { recursive: true });
    await execFile("git", ["init", "--quiet", "--initial-branch=main", source]);
    await writeFile(join(source, "package.json"), "{}\n");
    await git(source, "add", "-A");
    await git(source, "-c", "user.name=Rovara", "-c", "user.email=rovara@example.test", "commit", "--quiet", "-m", "fixture");
    const project: ProjectDefinition = { name: "solo", revision: 1, repositories: [{ name: "orders", url: "http://127.0.0.1/orders.git", path: "repo/orders", defaultBranch: "main", credentialRef: "orders-readwrite" }], setup: [], readiness: [], orchestratorInstructions: "x" };
    const manifest = await prepareWorkspace({ rootPath: root, project, bestEffort: {}, materializer: async (_repository, destination) => { await execFile("git", ["clone", "--quiet", source, destination]); }, commandRunner: async () => ({ exitCode: 0, stdout: "", stderr: "" }) });
    expect(manifest.setupOutcome?.lockfileRule).toBe(true);
    expect(setupOutcomePullRequestLine(manifest.setupOutcome)).toContain("A lockfile a repository does not already have, in any folder, is left out of this change unless the task asks for it.");
    const kept = JSON.parse(await readFile(join(root, ".agentx/install-before.json"), "utf8")) as { changed: Record<string, unknown> };
    expect(Object.keys(kept.changed)).toEqual(["repo/orders"]);
  });

  it("a bare claim reaches an unchanged repository only in a workspace of one repository", async () => {
    const root = await workspace();
    const repo = await repository(root, "orders", { "package.json": "{}\n" });
    await recordInstallBaseline(root, ["repo/orders"]);
    await writeFile(join(repo.directory, "package-lock.json"), LOCK_WITH_DEPENDENCY);
    // One repository: the lockfile the task made there is claimed even though nothing else changed.
    expect(await claimInstallFiles(root, ["package-lock.json"])).toEqual(["repo/orders/package-lock.json"]);
  });

  it("the state kept from before the install is read like the record: a link, a bad shape or a bad fingerprint is not trusted", async () => {
    const root = await workspace();
    const repo = await repository(root, "orders", { "package.json": "{}\n" });
    await mkdir(join(root, ".agentx"), { recursive: true });
    await writeFile(join(root, ".agentx/real-before.json"), JSON.stringify({ schemaVersion: 1, changed: { "repo/orders": { "package-lock.json": `100644 ${"a".repeat(40)}` } } }));
    await symlink("real-before.json", join(root, ".agentx/install-before.json"));
    // A link is not followed: the state is captured afresh (nothing differs now).
    expect((await loadOrCaptureBefore(root, ["repo/orders"])).get("repo/orders")?.size).toBe(0);
    await rm(join(root, ".agentx/install-before.json"), { force: true });
    await writeFile(join(root, ".agentx/install-before.json"), JSON.stringify({ schemaVersion: 1, changed: { "repo/orders": { "package-lock.json": "not a fingerprint", "../escape": `100644 ${"b".repeat(40)}`, "ok.txt": `100644 ${"c".repeat(40)}` } } }));
    expect([...(await loadOrCaptureBefore(root, ["repo/orders"])).get("repo/orders")!.keys()]).toEqual(["ok.txt"]);
    expect(repo.directory).toContain("orders");
  });

  it("the lockfile rule is stated only when some repository has no lockfile of its own", async () => {
    const withLock = await workspace();
    await repository(withLock, "orders", { "package.json": "{}\n", "package-lock.json": LOCK_V3 });
    await recordInstallBaseline(withLock, ["repo/orders"]);
    const record = JSON.parse(await readFile(join(withLock, INSTALL_BASELINE_FILE), "utf8")) as { repositories: Record<string, { summary: { noLockfile: boolean } }> };
    expect(record.repositories["repo/orders"]!.summary.noLockfile).toBe(false);
    const without = await workspace();
    await repository(without, "orders", { "package.json": "{}\n" });
    await recordInstallBaseline(without, ["repo/orders"]);
    expect((JSON.parse(await readFile(join(without, INSTALL_BASELINE_FILE), "utf8")) as typeof record).repositories["repo/orders"]!.summary.noLockfile).toBe(true);
  });
});

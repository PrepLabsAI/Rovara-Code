// Review of PR #1941 round 3 (probe tests, m2). Each test states what SHOULD happen; a failing one is a finding.
import { execFile as execFileCallback } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { setupOutcomePullRequestLine, type ProjectDefinition } from "@agentx/contracts";
import { commitCandidateWorktree } from "../../packages/worker/src/verification/candidate.js";
import { claimInstallFiles, leftOutOutcomeOf, recordInstallBaseline } from "../../packages/worker/src/install-baseline-record.js";
import { prepareWorkspace, type RepositoryMaterializer } from "../../packages/worker/src/prepare.js";

const execFile = promisify(execFileCallback);
const roots: string[] = [];
const git = async (directory: string, ...args: string[]): Promise<string> => (await execFile("git", ["-C", directory, ...args], { encoding: "utf8" })).stdout.trim();
afterEach(async () => { await Promise.all(roots.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

const LOCK_V3 = "{\n  \"lockfileVersion\": 3,\n  \"packages\": {}\n}\n";
const LOCK_WITH_DEPENDENCY = "{\n  \"lockfileVersion\": 3,\n  \"packages\": { \"node_modules/left-pad\": { \"version\": \"1.3.0\" } }\n}\n";

async function workspace(): Promise<string> { const root = await realpath(await mkdtemp(join(tmpdir(), "agentx-install-r3-"))); roots.push(root); return root; }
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

describe("PR #1941 round 3 review probes", () => {
  // R3-1: the r2 resumed-preparation probe's last assertion passes even with the resume fix reverted (an unclaimed new lockfile is dropped by the lockfile rule anyway). A file setup makes that is NOT a lockfile shows the fix at the
  // pull-request level.
  it("a preparation resumed after its install step ran keeps a non-lockfile file that install made out of the change", async () => {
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
      setup: ["orders", "laptop"].map((name) => ({ cwd: `repo/${name}`, executable: "npm", args: ["run", "codegen"], timeoutSeconds: 600 })),
      readiness: [], orchestratorInstructions: "Delegate all code changes to the remote worker.",
    };
    const codegen = async (cwd: string): Promise<void> => { await mkdir(join(root, cwd, "generated"), { recursive: true }); await writeFile(join(root, cwd, "generated", "client.ts"), "export const generated = 1;\n"); };
    await expect(prepareWorkspace({
      rootPath: root, project, materializer,
      commandRunner: async (command) => { if (command.cwd === "repo/laptop") throw new Error("worker stopped"); await codegen(command.cwd!); return { exitCode: 0, stdout: "", stderr: "" }; },
    })).rejects.toThrow();
    const manifest = await prepareWorkspace({
      rootPath: root, project, materializer, bestEffort: {},
      commandRunner: async (command) => { await codegen(command.cwd!); return { exitCode: 0, stdout: "", stderr: "" }; },
    });
    expect(manifest.complete).toBe(true);
    const committed = await commitCandidateWorktree(manifest.repositories.map((entry) => ({ repositoryId: entry.name, directory: join(root, entry.path), baseCommitSha: entry.resolvedCommit, installBaselineRoot: root })));
    expect(committed.filter((entry) => entry.commitSha !== entry.baseCommitSha).map((entry) => entry.repositoryId)).toEqual([]);
  });

  // R3-2: the PR line says a created file "is left out of this change unless the change edits it". For a lockfile setup created, an edit (the task adds a dependency) does not put it in the change: the new-lockfile rule drops it.
  it("the pull request line's 'unless the change edits it' holds for a lockfile setup created", async () => {
    const root = await workspace();
    const repo = await repository(root, "orders", { "package.json": "{\"name\":\"orders\"}\n" });
    await writeFile(join(repo.directory, "package-lock.json"), LOCK_V3);
    const recorded = await recordInstallBaseline(root, ["repo/orders"]);
    const line = setupOutcomePullRequestLine({ setup: "ok", installLeftOut: leftOutOutcomeOf([{ name: "orders", path: "repo/orders" }], recorded), lockfileRule: true }) ?? "";
    // The task adds a dependency: package.json and the lockfile change. No claim.
    await writeFile(join(repo.directory, "package.json"), "{\"name\":\"orders\",\"dependencies\":{\"left-pad\":\"1.3.0\"}}\n");
    await writeFile(join(repo.directory, "package-lock.json"), LOCK_WITH_DEPENDENCY);
    await commitCandidateWorktree(inputs(root, [repo]));
    const shipped = await published(repo.directory, repo.baseCommitSha);
    const promisesEditKeeps = /package-lock\.json\. It is left out of this change unless the change edits it/u.test(line);
    // Either the line does not promise that an edit keeps the lockfile, or the edited lockfile is in the change.
    expect(!promisesEditKeeps || shipped.includes("package-lock.json")).toBe(true);
  });

  // R3-3: a BARE claim reaches a repository the task did not change when the task "made" that repository's lockfile (an agent that ran `npm install` there to look around). The claim was meant for the repository it changed.
  it("a bare claim does not give a repository the task never changed a lockfile-only pull request", async () => {
    const root = await workspace();
    const orders = await repository(root, "orders", { "package.json": "{\"name\":\"orders\"}\n" });
    const laptop = await repository(root, "laptop", { "package.json": "{\"name\":\"laptop\"}\n" });
    // Setup ran with --no-package-lock: nothing left.
    await recordInstallBaseline(root, ["repo/orders", "repo/laptop"]);
    // The agent adds a dependency in orders (lockfile created), and also runs `npm install` in laptop to run its tests, which creates laptop's lockfile.
    await writeFile(join(orders.directory, "package.json"), "{\"name\":\"orders\",\"dependencies\":{\"left-pad\":\"1.3.0\"}}\n");
    await writeFile(join(orders.directory, "package-lock.json"), LOCK_WITH_DEPENDENCY);
    await writeFile(join(laptop.directory, "package-lock.json"), LOCK_V3);
    expect(await claimInstallFiles(root, ["package-lock.json"])).toContain("repo/orders/package-lock.json");
    await commitCandidateWorktree(inputs(root, [orders, laptop]));
    expect(await published(orders.directory, orders.baseCommitSha)).toEqual(["package-lock.json", "package.json"]);
    expect(await published(laptop.directory, laptop.baseCommitSha)).toEqual([]);
  });
});

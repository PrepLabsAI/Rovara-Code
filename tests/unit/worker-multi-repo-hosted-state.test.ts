// PR #1934 review (C-MULTIREPO): the hosted sandbox masks worker state (.agentx, agent-sessions) and the EC2 workspace holds Docker's data root (.docker). Both FAIL at 52d3d9f77: agent-sessions is mirrored into the sandbox-visible check root, and an unreadable .docker makes every sandbox round fall back.
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isolatedGitEnvironment } from "../../packages/worker/src/git.js";
import { createRepositoryCheckSupplier } from "../../packages/worker/src/multi-repo-supplier.js";
import { WORKER_STATE_DIRECTORIES } from "../../packages/worker/src/workspace-state.js";
import { DOCKER_DATA_DIRECTORY } from "../../packages/worker/src/devcontainer-policy.js";
import { createCheckRunners, runChecks, type CheckPlan, type CheckRunners } from "../../packages/worker/src/verification/checks.js";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) { await chmod(join(root, DOCKER_DATA_DIRECTORY), 0o700).catch(() => undefined); await rm(root, { recursive: true, force: true }); } });
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, env: isolatedGitEnvironment(cwd), encoding: "utf8" }).trim();

async function nodeWorkspace() {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), "mr-state-")));
  roots.push(root);
  const repositories: { repositoryId: string; path: string; baseCommit: string }[] = [];
  const repos: Record<string, Record<string, string>> = {
    app: { ".gitignore": "node_modules/\n", "package.json": JSON.stringify({ name: "app", dependencies: { lib: "file:../lib" } }), "test.js": "console.log(require('lib')());\n" },
    lib: { ".gitignore": "node_modules/\n", "package.json": JSON.stringify({ name: "lib", main: "index.js" }), "index.js": "module.exports = () => 'from-lib';\n" },
  };
  for (const [name, files] of Object.entries(repos)) {
    const directory = join(root, name); await mkdir(directory);
    git(directory, "init", "-q");
    for (const [path, text] of Object.entries(files)) await writeFile(join(directory, path), text);
    git(directory, "add", "-A"); git(directory, "commit", "-qm", "base");
    repositories.push({ repositoryId: name, path: name, baseCommit: git(directory, "rev-parse", "HEAD") });
  }
  await mkdir(join(root, "app/node_modules"), { recursive: true });
  await symlink("../../lib", join(root, "app/node_modules/lib"));
  return { root, repositories };
}
const sandboxRunners = (root: string): CheckRunners => ({ ...createCheckRunners({ rootPath: root, local: true }), kind: "sandbox" });
const options = () => ({ signal: new AbortController().signal, budgetMs: 60_000 });

describe("PR #1934 review: worker state the sandbox masks stays out of the check root", () => {
  it("every masked worker-state folder at the workspace root (WORKER_STATE_DIRECTORIES) is not visible from a sandbox check in the check root", async () => {
    const w = await nodeWorkspace();
    for (const name of WORKER_STATE_DIRECTORIES) { await mkdir(join(w.root, name), { recursive: true, mode: 0o700 }); await writeFile(join(w.root, name, "worker-only.jsonl"), "SECRET-TRANSCRIPT\n"); }
    // The check runs from <check root>/app and lists what the sandbox would see one level up (the check root itself).
    const probe = `const fs=require('fs');console.log(require('lib')());for (const n of ${JSON.stringify(WORKER_STATE_DIRECTORIES)}) { try { console.log(n+':'+fs.readFileSync('../'+n+'/worker-only.jsonl','utf8').trim()); } catch { console.log(n+':absent'); } }`;
    const plan: CheckPlan = { source: "project", readiness: [{ executable: process.execPath, args: ["-e", probe], cwd: "app", timeoutSeconds: 20 }] };
    const supplier = createRepositoryCheckSupplier({ live: true, rootPath: w.root, repositories: w.repositories });
    const round = await runChecks(plan, supplier.scope(sandboxRunners(w.root)), options());
    expect(supplier.notes()).toEqual([]);
    const output = round.entries[0]!.output;
    expect(output).toContain("from-lib");
    expect(output).not.toContain("SECRET-TRANSCRIPT");
  });

  it("an unreadable Docker data root at the workspace root (the EC2 layout, boot.sh DOCKER_DATA_ROOT) does not stop the sandbox round from running in the check root", async () => {
    const w = await nodeWorkspace();
    await mkdir(join(w.root, DOCKER_DATA_DIRECTORY)); await chmod(join(w.root, DOCKER_DATA_DIRECTORY), 0o000);
    const plan: CheckPlan = { source: "project", readiness: [{ executable: process.execPath, args: ["test.js"], cwd: "app", timeoutSeconds: 20 }] };
    const supplier = createRepositoryCheckSupplier({ live: true, rootPath: w.root, repositories: w.repositories });
    const scoped = supplier.scope(sandboxRunners(w.root));
    const round = await runChecks(plan, scoped, options());
    expect(round.entries.map((entry) => entry.after)).toEqual(["passed"]);
    expect(supplier.notes()).toEqual([]);
  });
});

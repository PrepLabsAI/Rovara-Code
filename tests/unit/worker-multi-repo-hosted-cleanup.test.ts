// PR #1934 re-review (C-MULTIREPO): the check root is removed through held directories. A program the sandbox left running shares the workspace; a folder swapped for a link into the worker's state during cleanup must not make the worker empty that state.
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { mkdir, mkdtemp, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isolatedGitEnvironment } from "../../packages/worker/src/git.js";
import { setCandidateWriteHookForTests } from "../../packages/worker/src/candidate-fs.js";
import { createRepositoryCheckSupplier } from "../../packages/worker/src/multi-repo-supplier.js";
import { createCheckRunners, runChecks, type CheckPlan, type CheckRunners } from "../../packages/worker/src/verification/checks.js";

// The recursive path-based removal is what the worker must not use on the check root: watch every call.
const recursiveRemovals: string[] = [];
vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof fsPromises>();
  return { ...original, rm: async (path: Parameters<typeof original.rm>[0], options?: Parameters<typeof original.rm>[1]) => { if (options?.recursive === true) recursiveRemovals.push(String(path)); return original.rm(path, options); } };
});

const roots: string[] = [];
afterEach(async () => { setCandidateWriteHookForTests(undefined); recursiveRemovals.length = 0; for (const root of roots.splice(0)) await fsPromises.rm(root, { recursive: true, force: true }); });
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, env: isolatedGitEnvironment(cwd), encoding: "utf8" }).trim();

async function nestedWorkspace() {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), "mr-clean-")));
  roots.push(root);
  const repositories: { repositoryId: string; path: string; baseCommit: string }[] = [];
  const repos: Record<string, Record<string, string>> = {
    "svc/app": { ".gitignore": "node_modules/\n", "package.json": JSON.stringify({ name: "app", dependencies: { lib: "file:../../lib" } }), "test.js": "console.log(require('lib')());\n" },
    lib: { ".gitignore": "node_modules/\n", "package.json": JSON.stringify({ name: "lib", main: "index.js" }), "index.js": "module.exports = () => 'from-lib';\n" },
  };
  for (const [name, files] of Object.entries(repos)) {
    const directory = join(root, name); await mkdir(directory, { recursive: true });
    git(directory, "init", "-q");
    for (const [path, text] of Object.entries(files)) { await mkdir(dirname(join(directory, path)), { recursive: true }); await writeFile(join(directory, path), text); }
    git(directory, "add", "-A"); git(directory, "commit", "-qm", "base");
    repositories.push({ repositoryId: name, path: name, baseCommit: git(directory, "rev-parse", "HEAD") });
  }
  await mkdir(join(root, "svc/app/node_modules"), { recursive: true });
  await symlink("../../../lib", join(root, "svc/app/node_modules/lib"));
  await mkdir(join(root, ".agentx")); await writeFile(join(root, ".agentx/state.json"), "WORKER-STATE\n");
  return { root, repositories };
}
const sandbox = (root: string): CheckRunners => ({ ...createCheckRunners({ rootPath: root, local: true }), kind: "sandbox" });
const plan: CheckPlan = { source: "project", readiness: [{ executable: process.execPath, args: ["test.js"], cwd: "svc/app", timeoutSeconds: 20 }] };
const options = () => ({ signal: new AbortController().signal, budgetMs: 60_000 });

describe("PR #1934 re-review: the check root is removed through held directories", () => {
  it("never removes the check root with the path-based recursive rm", async () => {
    const w = await nestedWorkspace();
    const supplier = createRepositoryCheckSupplier({ live: true, rootPath: w.root, repositories: w.repositories });
    const round = await runChecks(plan, supplier.scope(sandbox(w.root)), options());
    expect(round.entries.map((entry) => entry.after)).toEqual(["passed"]);
    expect((await readdir(w.root)).filter((name) => name.startsWith(".agentx-check-"))).toEqual([]);
    expect(recursiveRemovals.filter((path) => path.includes(".agentx-check-"))).toEqual([]);
  });

  it("a folder swapped for a link into .agentx during cleanup is unlinked, and the worker's state is untouched", async () => {
    const w = await nestedWorkspace();
    let swapped = false;
    setCandidateWriteHookForTests(async (step) => {
      if (swapped || step !== "remove tree svc") return;
      swapped = true;
      // The leftover program swaps the folder the worker is about to empty for a link to the worker's state.
      const [checkRoot] = (await readdir(w.root)).filter((name) => name.startsWith(".agentx-check-"));
      await fsPromises.rm(join(w.root, checkRoot!, "svc"), { recursive: true });
      await symlink(join(w.root, ".agentx"), join(w.root, checkRoot!, "svc"));
    });
    const supplier = createRepositoryCheckSupplier({ live: true, rootPath: w.root, repositories: w.repositories });
    await runChecks(plan, supplier.scope(sandbox(w.root)), options());
    expect(swapped).toBe(true);
    expect(await readFile(join(w.root, ".agentx/state.json"), "utf8")).toBe("WORKER-STATE\n");
    expect((await readdir(w.root)).filter((name) => name.startsWith(".agentx-check-"))).toEqual([]);
  });
});

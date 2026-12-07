// Follow-up to PR #1934 (C-MULTIREPO): removing a check root is bounded (depth, entries, time) and a failed cleanup never changes the round's result.
import { execFileSync } from "node:child_process";
import { readdirSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isolatedGitEnvironment } from "../../packages/worker/src/git.js";
import { openDirectory, removeTreeIn, setCandidateWriteHookForTests } from "../../packages/worker/src/candidate-fs.js";
import { createRepositoryCheckSupplier } from "../../packages/worker/src/multi-repo-supplier.js";
import { createCheckRunners, runChecks, type CheckPlan, type CheckRunners } from "../../packages/worker/src/verification/checks.js";

const roots: string[] = [];
afterEach(async () => { setCandidateWriteHookForTests(undefined); vi.restoreAllMocks(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
const temporary = async (prefix: string) => { const root = realpathSync.native(await mkdtemp(join(tmpdir(), prefix))); roots.push(root); return root; };
const openDescriptors = () => readdirSync("/dev/fd").length;
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, env: isolatedGitEnvironment(cwd), encoding: "utf8" }).trim();

describe("removeTreeIn is bounded", () => {
  it("stops at the depth cap without opening a descriptor per level, leaves the deep part, and says it is not done", async () => {
    const root = await temporary("rm-deep-");
    await mkdir(join(root, "t", ...Array.from({ length: 300 }, () => "a")), { recursive: true });
    const held = await openDirectory(root);
    const before = openDescriptors();
    try {
      expect(await removeTreeIn(held, "t", { depth: 256, entries: 1_000_000, deadline: Number.POSITIVE_INFINITY })).toBe(false);
    } finally { await held.close(); }
    expect(openDescriptors()).toBeLessThanOrEqual(before);
    // The top of the tree is still there for a later sweep; nothing above the cap was removed beyond what was empty.
    expect((await stat(join(root, "t"))).isDirectory()).toBe(true);
  });

  it("stops at the entry budget and at the deadline, leaving the rest in place", async () => {
    const root = await temporary("rm-wide-");
    await mkdir(join(root, "t"));
    for (let index = 0; index < 50; index++) await writeFile(join(root, "t", `f${index}`), "x");
    const held = await openDirectory(root);
    try {
      expect(await removeTreeIn(held, "t", { depth: 256, entries: 20, deadline: Number.POSITIVE_INFINITY })).toBe(false);
      const left = (await readdir(join(root, "t"))).length;
      expect(left).toBeGreaterThan(0);
      expect(left).toBeLessThan(50);
      expect(await removeTreeIn(held, "t", { depth: 256, entries: 1_000, deadline: Date.now() - 1 })).toBe(false);
      expect((await readdir(join(root, "t"))).length).toBe(left);
      // With room it finishes.
      expect(await removeTreeIn(held, "t", { depth: 256, entries: 1_000, deadline: Date.now() + 60_000 })).toBe(true);
      expect(await readdir(root)).toEqual([]);
    } finally { await held.close(); }
  });
});

describe("a failed cleanup never changes the round", () => {
  async function workspace() {
    const root = await temporary("mr-fail-clean-");
    const repositories: { repositoryId: string; path: string; baseCommit: string }[] = [];
    const repos: Record<string, Record<string, string>> = {
      app: { ".gitignore": "node_modules/\n", "package.json": JSON.stringify({ name: "app", dependencies: { lib: "file:../lib" } }), "test.js": "console.log(require('lib')());\n" },
      lib: { ".gitignore": "node_modules/\n", "package.json": JSON.stringify({ name: "lib", main: "index.js" }), "index.js": "module.exports = () => 'from-lib';\n" },
    };
    for (const [name, files] of Object.entries(repos)) {
      const directory = join(root, name); await mkdir(directory, { recursive: true });
      git(directory, "init", "-q");
      for (const [path, text] of Object.entries(files)) { await mkdir(dirname(join(directory, path)), { recursive: true }); await writeFile(join(directory, path), text); }
      git(directory, "add", "-A"); git(directory, "commit", "-qm", "base");
      repositories.push({ repositoryId: name, path: name, baseCommit: git(directory, "rev-parse", "HEAD") });
    }
    await mkdir(join(root, "app/node_modules"), { recursive: true });
    await symlink("../../lib", join(root, "app/node_modules/lib"));
    return { root, repositories };
  }
  const sandbox = (root: string): CheckRunners => ({ ...createCheckRunners({ rootPath: root, local: true }), kind: "sandbox" });
  const plan: CheckPlan = { source: "project", readiness: [{ executable: process.execPath, args: ["test.js"], cwd: "app", timeoutSeconds: 20 }] };
  const options = () => ({ signal: new AbortController().signal, budgetMs: 60_000 });
  const checkRoots = async (root: string) => (await readdir(root)).filter((name) => name.startsWith(".agentx-check-"));

  it("the round keeps its result, the error is logged without a path, the workspace is closed, and the next round sweeps the root", async () => {
    const w = await workspace();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    setCandidateWriteHookForTests(async (step) => { if (step.startsWith("remove tree .agentx-check-")) throw Object.assign(new Error(`cannot remove ${w.root}`), { code: "EIO" }); });
    const supplier = createRepositoryCheckSupplier({ live: true, rootPath: w.root, repositories: w.repositories });
    const scoped = supplier.scope(sandbox(w.root));
    const before = openDescriptors();
    const round = await runChecks(plan, scoped, options());
    expect(round.entries.map((entry) => entry.after)).toEqual(["passed"]);
    expect(openDescriptors()).toBeLessThanOrEqual(before);
    expect(await checkRoots(w.root)).toHaveLength(1);
    const logged = log.mock.calls.map((call) => String(call[0])).filter((line) => line.includes("multi-repo.cleanup.failed"));
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("EIO");
    expect(logged[0]).not.toContain(w.root);
    // The root was released for the sweep: the next round removes it.
    setCandidateWriteHookForTests(undefined);
    await runChecks(plan, scoped, options());
    expect(await checkRoots(w.root)).toEqual([]);
  });
  it("review probe: a leftover check root larger than the sweep's limits (a node_modules mirror a timed-out cleanup left) does not make the next round fall back", async () => {
    const w = await workspace();
    const leftover = join(w.root, ".agentx-check-leftover", "app", "node_modules", "big");
    await mkdir(leftover, { recursive: true });
    await Promise.all(Array.from({ length: 9_000 }, (_, index) => writeFile(join(leftover, `f${String(index)}.js`), "")));
    const supplier = createRepositoryCheckSupplier({ live: true, rootPath: w.root, repositories: w.repositories });
    const round = await runChecks(plan, supplier.scope(sandbox(w.root)), options());
    expect(round.entries.map((entry) => entry.after)).toEqual(["passed"]);
    expect(supplier.notes()).toEqual([]);
  });
});

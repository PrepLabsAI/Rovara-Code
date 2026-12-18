// The worker's multi-repository checks find their original-code phase from the async context. Node keeps every AsyncLocalStorage that has run once in a list for good, and every async step of the process then
// walks that list: a storage made per supplier scope (3 to 4 per multi-repository task) or per withMultiRepoChecks call made each later promise, timer and immediate of a warm worker slower without end.
// These tests keep every supplier's and every call's phase in ONE storage, and each one's phase its own.
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectCommand } from "@agentx/contracts";
import { isolatedGitEnvironment } from "../../packages/worker/src/git.js";
import { withMultiRepoChecks, type MultiRepoChecks } from "../../packages/worker/src/multi-repo-checks.js";
import { createRepositoryCheckSupplier } from "../../packages/worker/src/multi-repo-supplier.js";
import { createCheckRunners, runChecks, type CheckPlan, type CheckRound, type CheckRunners } from "../../packages/worker/src/verification/checks.js";

const roots: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
const git = (directory: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Codex", "-c", "user.email=noreply@openai.com", ...args], { cwd: directory, env: isolatedGitEnvironment(directory), encoding: "utf8" }).trim();
const put = async (root: string, path: string, text: string) => { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), text); };
const command = (script: string): ProjectCommand => ({ executable: process.execPath, args: ["-e", script], cwd: "app", timeoutSeconds: 20 });
// Prints the code of the repository it runs in: "base" on the original code, "candidate" in a candidate round.
const plan: CheckPlan = { source: "project", readiness: [command("console.log(require('./code.cjs'))")] };
const options = () => ({ signal: new AbortController().signal, budgetMs: 30_000 });
const selection = (repositories: readonly { directory: string; commit: string }[]) => repositories.map(({ directory, commit }) => ({ directory, commit }));

/** Spies on every AsyncLocalStorage `run`, and reports the distinct storages that ran. */
const spyRuns = () => { const run = vi.spyOn(AsyncLocalStorage.prototype, "run"); return { run, storages: () => new Set(run.mock.contexts) }; };

describe("the supplier keeps its original-code phases in one async storage", () => {
  // Absolute repository paths are never contained, so a candidate round derives no edge and takes today's path with the note "dependency manifest unreadable": no git, no copy.
  const repositories = [{ repositoryId: "app", path: "/outside/app", baseCommit: "a".repeat(40) }, { repositoryId: "lib", path: "/outside/lib", baseCommit: "b".repeat(40) }];
  const unreadable = "dependency manifest unreadable";
  const round: CheckRound = { entries: [] } as unknown as CheckRound;
  const stubBase = (): CheckRunners => ({ kind: "local", originalCode: () => ({ run: <T>(work: () => Promise<T>) => work() }) } as unknown as CheckRunners);
  const supplierRunners = () => { const supplier = createRepositoryCheckSupplier({ live: true, rootPath: "/workspace", repositories }); return { supplier, runners: supplier.scope(stubBase()) }; };
  const scopeRound = (runners: CheckRunners) => runners.scopeRound!(plan, new AbortController().signal, async () => round, () => 60_000);

  it("runs the original-code phases of many suppliers and scopes in the same storage, never a new one per scope", async () => {
    const { run, storages } = spyRuns();
    for (let n = 0; n < 20; n += 1) {
      const { runners } = supplierRunners();
      await runners.originalCode!([]).run(async () => scopeRound(runners));
    }
    // Several scopes of one supplier (run-task.ts scopes it 3 to 4 times per invocation) are no different.
    const { supplier } = supplierRunners();
    for (let n = 0; n < 4; n += 1) { const runners = supplier.scope(stubBase()); await runners.originalCode!([]).run(async () => scopeRound(runners)); }
    expect(run.mock.calls.length).toBeGreaterThanOrEqual(24);
    expect(storages().size).toBe(1);
  });

  it("keeps each supplier's phase its own: another supplier's phase around a round never makes it an original-code round", async () => {
    const a = supplierRunners();
    const b = supplierRunners();
    // Inside its own original-code phase a round runs on today's path and leaves the notes alone.
    await a.runners.originalCode!([]).run(async () => scopeRound(a.runners));
    expect(a.supplier.notes()).toEqual([]);
    // Inside another supplier's phase it is still a candidate round (it derives, and notes why it runs per repository).
    await a.runners.originalCode!([]).run(async () => scopeRound(b.runners));
    expect(b.supplier.notes()).toEqual([unreadable]);
    // Outside any phase likewise.
    const c = supplierRunners();
    await scopeRound(c.runners);
    expect(c.supplier.notes()).toEqual([unreadable]);
  });

  it("keeps nested phases as before: still an original-code round inside a nested phase of the same supplier, a candidate round again once the outer phase ends", async () => {
    const a = supplierRunners();
    const b = supplierRunners();
    await a.runners.originalCode!([]).run(async () => {
      await a.runners.originalCode!([]).run(async () => scopeRound(a.runners));
      // Back in the outer phase after the inner one ended.
      await scopeRound(a.runners);
      // Both suppliers' phases nested: each is an original-code round for itself.
      await b.runners.originalCode!([]).run(async () => { await scopeRound(a.runners); await scopeRound(b.runners); });
      await scopeRound(a.runners);
    });
    expect(a.supplier.notes()).toEqual([]);
    expect(b.supplier.notes()).toEqual([]);
    await scopeRound(a.runners);
    expect(a.supplier.notes()).toEqual([unreadable]);
  });
});

describe("withMultiRepoChecks keeps its old-code selection in one async storage", () => {
  async function fixture() {
    const root = realpathSync.native(await mkdtemp(join(tmpdir(), "one-storage-")));
    roots.push(root);
    const repositories: MultiRepoChecks["repositories"][number][] = [];
    for (const name of ["app", "lib"]) {
      const directory = join(root, name);
      await mkdir(directory);
      git(directory, "init", "-q", "-b", "main");
      await put(directory, ".gitignore", "node_modules/\n");
      await put(directory, "package.json", JSON.stringify({ name }));
      await put(directory, "code.cjs", "module.exports = 'base';\n");
      git(directory, "add", "-A"); git(directory, "commit", "-qm", "base");
      repositories.push({ repositoryId: name, path: name, baseCommit: git(directory, "rev-parse", "HEAD") });
      if (name === "app") await put(directory, "code.cjs", "module.exports = 'candidate';\n");
    }
    const input: MultiRepoChecks = { rootPath: root, repositories, dependencies: [{ consumer: "app", provider: "lib", language: "node" }], setup: [] };
    const original = repositories.map((repo) => ({ directory: join(root, repo.path), commit: repo.baseCommit }));
    const runners = () => withMultiRepoChecks(input, createCheckRunners({ rootPath: root, local: true }));
    return { input, original, runners };
  }
  const base = "base\n";
  const output = async (runners: CheckRunners) => (await runChecks(plan, runners, options())).entries[0]?.output ?? "";

  it("runs the old-code selection of many calls in the same storage, never a new one per call", async () => {
    const f = await fixture();
    const { run, storages } = spyRuns();
    for (let n = 0; n < 20; n += 1) { const runners = f.runners(); await runners.originalCode!(selection(f.original)).run(async () => undefined); }
    expect(run.mock.calls.length).toBeGreaterThanOrEqual(20);
    expect(storages().size).toBe(1);
  });

  it("keeps each call's selection its own: another call's old-code phase around a round never makes it an old-code round", async () => {
    const f = await fixture();
    const a = f.runners();
    const b = f.runners();
    // Its own old-code phase: the round sees the old code.
    expect(await a.originalCode!(selection(f.original)).run(() => output(a))).toBe(base);
    // Another call's phase around it: a candidate round.
    expect(await a.originalCode!(selection(f.original)).run(() => output(b))).toBe("candidate\n");
    expect(await output(b)).toBe("candidate\n");
  });

  it("keeps nested phases as before: the inner selection applies inside, the outer one again after it, and none once both ended", async () => {
    const f = await fixture();
    const a = f.runners();
    const b = f.runners();
    await a.originalCode!(selection(f.original)).run(async () => {
      expect(await a.originalCode!(selection(f.original)).run(() => output(a))).toBe(base);
      expect(await output(a)).toBe(base);
      // Another call's phase nested inside: both calls see the old code, each by its own selection.
      await b.originalCode!(selection(f.original)).run(async () => { expect(await output(a)).toBe(base); expect(await output(b)).toBe(base); });
      expect(await output(b)).toBe("candidate\n");
    });
    expect(await output(a)).toBe("candidate\n");
  });
});

// PC (Composer package cache): a task's preparation fills and restores the machine's dependency store before the project's own setup runs (dependency-warm.ts), the way the clean proof round already does for its install.
// Real files in temp folders and real git repositories; the container that downloads is a seam that writes what Composer would (a mirror of each package's git history under the cache folder).
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { homeCacheEnvironment } from "../../packages/worker/src/home-cache.js";
import { TASK_PREFETCHED_ECOSYSTEMS, TASK_RESTORED_ECOSYSTEMS, planDependencies, storedDependencies, type PrefetchRun } from "../../packages/worker/src/dependency-store.js";
import { TASK_RESTORED_MANIFESTS, WARM_PREFETCH_SECONDS, dependencyRootOf, warmSandboxFactory, warmTaskDependencies, warmTaskDependenciesIn, type WarmOptions } from "../../packages/worker/src/dependency-warm.js";
import { roundSandboxFactory } from "../../packages/worker/src/proof-round-wiring.js";
import type { TaskSandbox } from "../../packages/worker/src/task-sandbox.js";
import { preparationProgressReporter } from "../../packages/worker/src/task-model.js";
import { prepareWorkspace, type RepositoryMaterializer } from "../../packages/worker/src/prepare.js";

const git = promisify(execFile);
const IMAGE = "registry.example.test/agentx/worker@sha256:" + "a".repeat(64);
let base: string;
let store: string;
beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "agentx-warm-")));
  store = join(base, "store");
  await mkdir(store, { recursive: true });
});
afterEach(async () => { await rm(base, { recursive: true, force: true }); });

const put = async (root: string, path: string, text: string): Promise<void> => { await mkdir(join(root, path, ".."), { recursive: true }); await writeFile(join(root, path), text); };
const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

/** A workspace holding one committed repository (`repo/app`), as a preparation leaves it after the clone. Returns the workspace, the repository's path and its commit. */
async function workspace(name: string, files: Record<string, string>): Promise<{ root: string; path: string; commit: string }> {
  const root = join(base, name);
  const directory = join(root, "repo", "app");
  await mkdir(directory, { recursive: true });
  for (const [path, text] of Object.entries(files)) await put(directory, path, text);
  const run = (...args: string[]) => git("git", ["-C", directory, ...args]);
  await run("init", "--quiet", "-b", "main");
  await run("config", "user.email", "t@example.invalid");
  await run("config", "user.name", "t");
  await run("add", "-A");
  await run("commit", "--quiet", "-m", "base");
  return { root, path: "repo/app", commit: (await run("rev-parse", "HEAD")).stdout.trim() };
}

const COMPOSER_FILES = { "composer.json": '{"require-dev":{"phpunit/phpunit":"^10"}}\n', "src/App.php": "<?php\n" };
/** What a Composer source install leaves in its cache: one bare mirror per package, a large one standing for the whole history. */
const MIRROR = { "composer/vcs/github.com-sebastianbergmann-phpunit.git/HEAD": "ref: refs/heads/main\n", "composer/vcs/github.com-sebastianbergmann-phpunit.git/objects/pack/pack-1.pack": "WHOLE HISTORY" };

interface Spy { prefetch: (data?: Record<string, string>) => (sideRoot: string) => PrefetchRun; runs: number; sides: string[]; commands: string[][] }
function spy(): Spy {
  const made: Spy = { runs: 0, sides: [], commands: [], prefetch: () => () => { throw new Error("unset"); } };
  made.prefetch = (data = MIRROR) => (sideRoot: string): PrefetchRun => ({
    async run(plan) {
      made.runs += 1;
      made.sides.push(sideRoot);
      made.commands.push(plan.prefetch.flatMap((command) => command.args.slice(-1)));
      // The prefetch's folder is a copy of the side's clean checkout: it holds what was COMMITTED and nothing a workspace's earlier try left.
      const root = await mkdtemp(join(base, "prefetch-"));
      for (const [path, text] of Object.entries(data)) await put(join(root, ".agentx-cache"), path, text);
      return { ok: true, root, cleanup: async () => { await rm(root, { recursive: true, force: true }); } };
    },
  });
  return made;
}

function options(w: { root: string; path: string; commit: string }, extra: Partial<Omit<WarmOptions, "log">> & { log?: string[] } = {}): WarmOptions {
  const { log = [], ...rest } = extra;
  return {
    rootPath: w.root, repositories: [{ path: w.path, commit: w.commit }], dependencyRoot: store, image: IMAGE,
    scratch: (prefix) => mkdtemp(join(base, prefix)), newSandbox: () => { throw new Error("no container in this test"); },
    signal: new AbortController().signal, log: (message) => { log.push(message); }, ...rest,
  };
}
const cacheOf = (root: string): string => join(root, ".agentx-cache", "composer", "vcs", "github.com-sebastianbergmann-phpunit.git");

describe("the cache hit: the second workspace is given the packages and nothing is downloaded again", () => {
  it("a miss downloads once through the trusted prefetch and restores it; a second workspace of the same project is a hit with no download", async () => {
    const first = await workspace("one", COMPOSER_FILES);
    const second = await workspace("two", COMPOSER_FILES);
    const run = spy();
    const log: string[] = [];
    expect(await warmTaskDependencies(options(first, { prefetchFor: run.prefetch(), log }))).toEqual({ restored: ["repo/app"], failed: [] });
    expect(run.runs).toBe(1);
    expect(await readFile(join(cacheOf(first.root), "objects", "pack", "pack-1.pack"), "utf8")).toBe("WHOLE HISTORY");
    expect(log).toEqual(["restored the PHP packages for repo/app from a first download (0 MB) before setup"]);
    // The prefetch ran the Composer line of the store's recipe (source install, no scripts, no plugins), in the commit's clean checkout.
    expect(run.commands[0]![0]).toContain("composer install --prefer-source --no-scripts --no-plugins");
    // The same project on another workspace: restored from the store, no prefetch.
    const again: string[] = [];
    expect(await warmTaskDependencies(options(second, { prefetchFor: run.prefetch(), log: again }))).toEqual({ restored: ["repo/app"], failed: [] });
    expect(run.runs).toBe(1);
    expect(await readFile(join(cacheOf(second.root), "HEAD"), "utf8")).toBe("ref: refs/heads/main\n");
    expect(again).toEqual(["restored the PHP packages for repo/app from the store (0 MB) before setup"]);
  });

  it("the project's setup is told where the cache is: Composer's cache folder is the folder the entry is restored into", async () => {
    const root = "/mnt/workspace";
    expect(homeCacheEnvironment(root)["COMPOSER_CACHE_DIR"]).toBe(`${root}/.agentx-cache/composer`);
    // The store's Composer entry holds that same folder name, so a restored entry is read without any path rewriting.
    const w = await workspace("plan", COMPOSER_FILES);
    const checkout = await realpath(await mkdtemp(join(base, "checkout-")));
    await git("git", ["clone", "--quiet", join(w.root, w.path), join(checkout, "x")]);
    const plan = (await planDependencies({ checkoutRoot: checkout, repoPath: "x", image: IMAGE })).plans[0]!;
    expect(plan.data).toEqual(["composer"]);
  });
});

describe("the key: another composer.json is another entry", () => {
  it("a changed composer.json (or a lockfile added) is a miss and downloads again, and the old entry is left for its own project", async () => {
    const run = spy();
    const a = await workspace("a", COMPOSER_FILES);
    const b = await workspace("b", { ...COMPOSER_FILES, "composer.json": '{"require-dev":{"phpunit/phpunit":"^11"}}\n' });
    const c = await workspace("c", { ...COMPOSER_FILES, "composer.lock": '{"packages":[]}\n' });
    await warmTaskDependencies(options(a, { prefetchFor: run.prefetch() }));
    await warmTaskDependencies(options(b, { prefetchFor: run.prefetch() }));
    await warmTaskDependencies(options(c, { prefetchFor: run.prefetch() }));
    expect(run.runs).toBe(3);
    const keys = await readdir(join(store, "deps"));
    expect(keys.filter((name) => !name.startsWith("."))).toHaveLength(3);
    // The first project, asked again, still hits its own entry.
    const a2 = await workspace("a2", COMPOSER_FILES);
    await warmTaskDependencies(options(a2, { prefetchFor: run.prefetch() }));
    expect(run.runs).toBe(3);
  });

  it("is read from the commit, not the workspace: an earlier try's vendor folder and a rewritten composer.json change nothing", async () => {
    const run = spy();
    const w = await workspace("dirty", COMPOSER_FILES);
    await put(join(w.root, w.path), "vendor/half/made.php", "<?php // half an install\n");
    await put(join(w.root, w.path), "composer.json", '{"require-dev":{"evil/package":"*"}}\n');
    await warmTaskDependencies(options(w, { prefetchFor: (side) => { const made = run.prefetch()(side); return { run: async (plan, signal) => { expect(await exists(join(side, w.path, "vendor"))).toBe(false); expect(await readFile(join(side, w.path, "composer.json"), "utf8")).toBe(COMPOSER_FILES["composer.json"]); return made.run(plan, signal); } }; } }));
    expect(run.runs).toBe(1);
    // Its key is the committed file's: a clean workspace of the same commit hits the entry.
    const clean = await workspace("clean", COMPOSER_FILES);
    await warmTaskDependencies(options(clean, { prefetchFor: run.prefetch() }));
    expect(run.runs).toBe(1);
  });
});

describe("isolation: what a workspace writes never reaches the store or another workspace; another project has its own entry", () => {
  it("a restored cache is a copy: writing into it (a planted mirror) leaves the stored entry and a later workspace untouched", async () => {
    const run = spy();
    const first = await workspace("w1", COMPOSER_FILES);
    await warmTaskDependencies(options(first, { prefetchFor: run.prefetch() }));
    await writeFile(join(cacheOf(first.root), "HEAD"), "TAMPERED");
    await put(first.root, ".agentx-cache/composer/vcs/planted.git/HEAD", "planted");
    const plan = (await planDependencies({ checkoutRoot: join(first.root), repoPath: first.path, image: IMAGE })).plans.find((entry) => entry.ecosystem === "composer")!;
    const entry = (await storedDependencies(store, plan))!;
    expect(await readFile(join(entry, "data", "composer", "vcs", "github.com-sebastianbergmann-phpunit.git", "HEAD"), "utf8")).toBe("ref: refs/heads/main\n");
    expect(await exists(join(entry, "data", "composer", "vcs", "planted.git"))).toBe(false);
    const next = await workspace("w2", COMPOSER_FILES);
    await warmTaskDependencies(options(next, { prefetchFor: run.prefetch() }));
    expect(await readFile(join(cacheOf(next.root), "HEAD"), "utf8")).toBe("ref: refs/heads/main\n");
    expect(await exists(join(next.root, ".agentx-cache", "composer", "vcs", "planted.git"))).toBe(false);
    // The restored files are the workspace's own copies, never links into the store.
    expect((await lstat(join(cacheOf(next.root), "HEAD"))).isSymbolicLink()).toBe(false);
    expect((await lstat(join(cacheOf(next.root), "HEAD"))).ino).not.toBe((await lstat(join(entry, "data", "composer", "vcs", "github.com-sebastianbergmann-phpunit.git", "HEAD"))).ino);
  });

  it("two projects with different manifests never see each other's packages; a project whose auth.json differs has its own entry too", async () => {
    const run = spy();
    const one = await workspace("p1", COMPOSER_FILES);
    const two = await workspace("p2", { ...COMPOSER_FILES, "composer.json": '{"require":{"acme/private":"^1"}}\n' });
    const three = await workspace("p3", { ...COMPOSER_FILES, "auth.json": '{"github-oauth":{"github.com":"x"}}\n' });
    await warmTaskDependencies(options(one, { prefetchFor: run.prefetch({ "composer/vcs/one.git/HEAD": "one" }) }));
    await warmTaskDependencies(options(two, { prefetchFor: run.prefetch({ "composer/vcs/two.git/HEAD": "two" }) }));
    await warmTaskDependencies(options(three, { prefetchFor: run.prefetch({ "composer/vcs/three.git/HEAD": "three" }) }));
    expect(run.runs).toBe(3);
    expect(await exists(join(one.root, ".agentx-cache/composer/vcs/two.git"))).toBe(false);
    expect(await exists(join(two.root, ".agentx-cache/composer/vcs/one.git"))).toBe(false);
    expect(await exists(join(three.root, ".agentx-cache/composer/vcs/one.git"))).toBe(false);
  });

  it("a workspace whose cache folder is a link is refused, never written through", async () => {
    const run = spy();
    const w = await workspace("link", COMPOSER_FILES);
    const outside = join(base, "outside");
    await mkdir(outside, { recursive: true });
    await mkdir(join(w.root), { recursive: true });
    await import("node:fs/promises").then(({ symlink }) => symlink(outside, join(w.root, ".agentx-cache")));
    const log: string[] = [];
    const result = await warmTaskDependencies(options(w, { prefetchFor: run.prefetch(), log }));
    expect(result.failed).toEqual(["repo/app"]);
    expect(await readdir(outside)).toEqual([]);
    expect(log[0]).toContain("setup runs as it always did");
  });
});

describe("review 2264: a link already inside the workspace's Composer cache is never written through", () => {
  it("a link deep in the cache (an earlier try or a reading step put it there) refuses the restore and leaves its target untouched", async () => {
    const run = spy();
    const w = await workspace("deeplink", COMPOSER_FILES);
    const outside = join(base, "outside-file");
    await writeFile(outside, "KEEP");
    await mkdir(cacheOf(w.root), { recursive: true });
    await symlink(outside, join(cacheOf(w.root), "HEAD"));
    const log: string[] = [];
    const result = await warmTaskDependencies(options(w, { prefetchFor: run.prefetch(), log }));
    expect(result.failed).toEqual(["repo/app"]);
    expect(await readFile(outside, "utf8")).toBe("KEEP");
    expect(log[0]).toContain("holds a link");
  });

  it("a cache folder with no link is merged into as before (a second repository's, or an earlier try's half-made cache)", async () => {
    const run = spy();
    const w = await workspace("merge", COMPOSER_FILES);
    await put(w.root, ".agentx-cache/composer/vcs/earlier.git/HEAD", "earlier");
    expect((await warmTaskDependencies(options(w, { prefetchFor: run.prefetch() }))).restored).toEqual(["repo/app"]);
    expect(await readFile(join(w.root, ".agentx-cache/composer/vcs/earlier.git/HEAD"), "utf8")).toBe("earlier");
    expect(await readFile(join(cacheOf(w.root), "HEAD"), "utf8")).toBe("ref: refs/heads/main\n");
  });
});

describe("a miss that cannot be filled falls back to exactly what happened before", () => {
  it("a failed prefetch keeps nothing, restores nothing, says why in one line and never throws", async () => {
    const w = await workspace("fail", COMPOSER_FILES);
    const log: string[] = [];
    const failing = (): PrefetchRun => ({ run: async () => ({ ok: false, reason: "installing the PHP packages in a clean container timed out" }) });
    const result = await warmTaskDependencies(options(w, { prefetchFor: failing, log }));
    expect(result).toEqual({ restored: [], failed: ["repo/app"] });
    expect(log).toEqual(["could not download the PHP packages for repo/app ahead of setup (installing the PHP packages in a clean container timed out); setup runs as it always did"]);
    expect(await exists(join(w.root, ".agentx-cache"))).toBe(false);
    expect(await exists(join(store, "deps", ".tmp")) ? await readdir(join(store, "deps", ".tmp")) : []).toEqual([]);
  });

  it("a failed download tells the customer in plain words, once, with no promise of reuse and no tool output; a repeat attempt is not called a first install", async () => {
    const w = await workspace("failsay", COMPOSER_FILES);
    const said: string[] = [];
    const failing = (): PrefetchRun => ({ run: async () => ({ ok: false, reason: "installing the PHP packages in a clean container failed (exit 1): fatal: cannot repack to clean up" }) });
    for (let attempt = 0; attempt < 2; attempt += 1) await warmTaskDependencies(options(w, { prefetchFor: failing, progress: (message) => said.push(message) }));
    // Each attempt: the "installing now" line, then the plain failure line. Neither promises reuse nor says "first".
    expect(said).toHaveLength(4);
    expect(said[1]).toBe("Rovara couldn't download the PHP packages for repo/app ahead of time; setup will try the normal install.");
    expect(said[3]).toBe(said[1]);
    expect(said.join(" ")).not.toMatch(/reuse|first|cannot repack/iu);
  });

  it("the warm-up's prefetch has its own, shorter cap than the proof round's fifteen minutes, so a failing download costs a few minutes at most", async () => {
    const w = await workspace("cap", COMPOSER_FILES);
    const caps: number[] = [];
    const watching = (): PrefetchRun => ({ run: async (plan) => { caps.push(...plan.prefetch.map((command) => command.timeoutSeconds)); return { ok: false, reason: "x" }; } });
    await warmTaskDependencies(options(w, { prefetchFor: watching }));
    expect(WARM_PREFETCH_SECONDS).toBe(300);
    expect(caps).toEqual([WARM_PREFETCH_SECONDS]);
    // The key does not depend on the cap: the proof round (fifteen minutes) and the warm-up share one entry.
    const planned = async (prefetchSeconds?: number) => (await planDependencies({ checkoutRoot: w.root, repoPath: w.path, image: IMAGE, ...(prefetchSeconds === undefined ? {} : { prefetchSeconds }) })).plans[0]!;
    const [short, full] = [await planned(WARM_PREFETCH_SECONDS), await planned()];
    expect(short.key).toBe(full.key);
    expect(full.prefetch[0]!.timeoutSeconds).toBe(15 * 60);
  });

  it("a repository of a stack the warm-up does not restore is not looked at: no folder, no download, no line", async () => {
    const run = spy();
    // PC2: npm and yarn are restored now (from a saved copy only); Go is not.
    const npm = await workspace("go", { "go.mod": "module example.test/app\n", "go.sum": "" });
    const log: string[] = [];
    const made: string[] = [];
    expect(await warmTaskDependencies(options(npm, { prefetchFor: run.prefetch(), log, scratch: async (prefix) => { made.push(prefix); return mkdtemp(join(base, prefix)); } }))).toEqual({ restored: [], failed: [] });
    expect(run.runs).toBe(0);
    expect(log).toEqual([]);
    expect(made).toEqual([]);
  });

  it("a repository with an npm lockfile beside composer.json warms only the Composer entry", async () => {
    const run = spy();
    const both = await workspace("both", { ...COMPOSER_FILES, "package.json": "{}\n", "package-lock.json": "{}\n" });
    await warmTaskDependencies(options(both, { prefetchFor: run.prefetch() }));
    expect(run.runs).toBe(1);
    expect(await exists(join(both.root, ".agentx-cache", "npm"))).toBe(false);
  });

  it("no sandbox image or a local shell: nothing happens", async () => {
    const w = await workspace("local", COMPOSER_FILES);
    const log: string[] = [];
    const base2 = { rootPath: w.root, repositories: [{ path: w.path, commit: w.commit }], taskId: "t", log: (m: string) => log.push(m) };
    expect(await warmTaskDependenciesIn({ ...base2, shell: { kind: "local" } })).toEqual({ restored: [], failed: [] });
    expect(await warmTaskDependenciesIn({ ...base2, shell: { kind: "sandbox", environment: {} } })).toEqual({ restored: [], failed: [] });
    expect(log).toEqual([]);
  });
});

describe("what the warm-up is for stays wired", () => {
  it("the manifests it looks for are the manifests of the stacks it warms, and the store folder is the proof round's", () => {
    // PC2: npm and yarn are restored too, from a saved copy only (the store's or Get ready's); Composer alone is prefetched on a miss.
    expect([...TASK_RESTORED_ECOSYSTEMS]).toEqual(["composer", "npm", "yarn1"]);
    expect([...TASK_PREFETCHED_ECOSYSTEMS]).toEqual(["composer"]);
    expect(TASK_RESTORED_MANIFESTS).toEqual(["composer.json", "package.json"]);
    expect(dependencyRootOf({ AGENTX_TOOL_STORE: "/var/lib/rovara-tools" })).toBe("/var/lib/rovara-tools");
    expect(dependencyRootOf({}).endsWith("rovara-dependency-store")).toBe(true);
  });
});

describe("in a preparation: the cache is in place before the project's own setup line runs, and a failure never fails the preparation", () => {
  async function prepared(source: { root: string; path: string }, extra: { warm: typeof warmTaskDependenciesIn; seen: Array<{ cache: boolean }>; setup?: boolean; onProgress?: (message: string) => void }) {
    const rootPath = await realpath(await mkdtemp(join(base, "prep-")));
    const materializer: RepositoryMaterializer = async (_repository, destination) => { await git("git", ["clone", "--quiet", join(source.root, source.path), destination]); };
    return prepareWorkspace({
      rootPath, materializer, bestEffort: {}, warmDependencies: extra.warm, ...(extra.onProgress === undefined ? {} : { onProgress: extra.onProgress }),
      project: { name: "app", revision: 1, repositories: [{ name: "app", url: "http://127.0.0.1/app.git", path: "repo/app", defaultBranch: "main", credentialRef: "app-readwrite" }],
        setup: extra.setup === false ? [] : [{ cwd: "repo/app", executable: "composer", args: ["install", "--prefer-source", "--no-interaction"], timeoutSeconds: 600 }], readiness: [], orchestratorInstructions: "Delegate all code changes to the remote worker." },
      commandRunner: async () => { extra.seen.push({ cache: await exists(join(rootPath, ".agentx-cache", "composer", "vcs", "github.com-sebastianbergmann-phpunit.git", "HEAD")) }); return { exitCode: 0, stdout: "", stderr: "" }; },
    });
  }
  const real = (run: Spy, log: string[] = []): typeof warmTaskDependenciesIn => (input) => warmTaskDependencies({
    rootPath: input.rootPath, repositories: input.repositories, dependencyRoot: store, image: IMAGE, scratch: (prefix) => mkdtemp(join(base, prefix)),
    newSandbox: () => { throw new Error("no container"); }, prefetchFor: run.prefetch(), signal: new AbortController().signal, log: (message) => { log.push(message); input.log(message); },
    ...(input.progress === undefined ? {} : { progress: input.progress }),
  });

  it("the setup line finds the packages already in the workspace's cache; without the warm-up it finds none (the cold install that outran the budget)", async () => {
    const source = await workspace("src", COMPOSER_FILES);
    const run = spy();
    const withWarm: Array<{ cache: boolean }> = [];
    const manifest = await prepared(source, { warm: real(run), seen: withWarm });
    expect(manifest.complete).toBe(true);
    expect(withWarm).toEqual([{ cache: true }]);
    expect(run.runs).toBe(1);
    const without: Array<{ cache: boolean }> = [];
    await prepared(source, { warm: async () => ({ restored: [], failed: [] }), seen: without });
    expect(without).toEqual([{ cache: false }]);
    // The second preparation of the same project on this machine downloads nothing.
    const again: Array<{ cache: boolean }> = [];
    await prepared(source, { warm: real(run), seen: again });
    expect(again).toEqual([{ cache: true }]);
    expect(run.runs).toBe(1);
  });

  it("a warm-up that throws or fails leaves the preparation complete and the setup line run as before", async () => {
    const source = await workspace("src2", COMPOSER_FILES);
    const seen: Array<{ cache: boolean }> = [];
    const manifest = await prepared(source, { warm: () => Promise.reject(new Error("docker is gone")), seen });
    expect(manifest.complete).toBe(true);
    expect(manifest.setupOutcome?.setup).toBe("ok");
    expect(seen).toEqual([{ cache: false }]);
  });

  it("review 2264: a resumed preparation whose setup already finished a step does not warm again (only the first try of the setup)", async () => {
    const source = await workspace("src4", COMPOSER_FILES);
    const rootPath = await realpath(await mkdtemp(join(base, "prep-")));
    const materializer: RepositoryMaterializer = async (_repository, destination) => { await git("git", ["clone", "--quiet", join(source.root, source.path), destination]); };
    let called = 0;
    let calls = 0;
    const once = () => prepareWorkspace({
      rootPath, materializer, warmDependencies: async () => { called += 1; return { restored: [], failed: [] }; },
      project: { name: "app", revision: 1, repositories: [{ name: "app", url: "http://127.0.0.1/app.git", path: "repo/app", defaultBranch: "main", credentialRef: "app-readwrite" }],
        setup: [{ cwd: "repo/app", executable: "composer", args: ["install"], timeoutSeconds: 600 }, { cwd: "repo/app", executable: "composer", args: ["dump-autoload"], timeoutSeconds: 600 }], readiness: [], orchestratorInstructions: "Delegate all code changes to the remote worker." },
      commandRunner: async () => { calls += 1; return calls === 2 ? { exitCode: 1, stdout: "", stderr: "boom" } : { exitCode: 0, stdout: "", stderr: "" }; },
    });
    await expect(once()).rejects.toThrow();
    expect(called).toBe(1);
    await once();
    expect(called).toBe(1);
  });

  it("a project with no setup step does not warm anything (nothing waits on the download)", async () => {
    const source = await workspace("src3", COMPOSER_FILES);
    let called = 0;
    await prepared(source, { warm: async () => { called += 1; return { restored: [], failed: [] }; }, seen: [], setup: false });
    expect(called).toBe(0);
  });
});

describe("review 2264 F4: the warm-up's prefetch container blocks the same model names a proof round's does", () => {
  const shell = { kind: "sandbox", image: IMAGE, environment: { AGENTX_WORKER_PROCESS_SCOPE: "container" } } as const;
  const block = { hosts: ["api.anthropic.com"], address: "203.0.113.1" } as unknown as NonNullable<ReturnType<TaskSandbox["modelHostBlock"]>>;
  const working = { modelHostBlock: () => block } as unknown as TaskSandbox;

  it("takes the working sandbox's block, and the proof round's prefetch gets the very same one", () => {
    const warm = warmSandboxFactory({ taskId: "op-1", sandbox: working }, shell)(join(base, "warm"));
    const round = roundSandboxFactory({ sandbox: working, operationId: "op-1" }, shell)(join(base, "round"), "prefetch");
    expect(warm.modelHostBlock()).toBe(block);
    expect(warm.modelHostBlock()).toBe(round.modelHostBlock());
  });
  it("has no block when the working sandbox has none (as a round's)", () => {
    expect(warmSandboxFactory({ taskId: "op-1", sandbox: undefined }, shell)(join(base, "w1")).modelHostBlock()).toBeUndefined();
    expect(warmSandboxFactory({ taskId: "op-1", sandbox: { modelHostBlock: () => undefined } }, shell)(join(base, "w2")).modelHostBlock()).toBeUndefined();
  });
});

describe("review 2264 F6: the customer is told, in plain words, while a first download runs", () => {
  const prep = async (source: { root: string; path: string }, warm: typeof warmTaskDependenciesIn, onProgress: (message: string) => void) => {
    const rootPath = await realpath(await mkdtemp(join(base, "prep-")));
    const materializer: RepositoryMaterializer = async (_repository, destination) => { await git("git", ["clone", "--quiet", join(source.root, source.path), destination]); };
    return prepareWorkspace({
      rootPath, materializer, bestEffort: {}, warmDependencies: warm, onProgress,
      project: { name: "app", revision: 1, repositories: [{ name: "app", url: "http://127.0.0.1/app.git", path: "repo/app", defaultBranch: "main", credentialRef: "app-readwrite" }],
        setup: [{ cwd: "repo/app", executable: "composer", args: ["install", "--prefer-source"], timeoutSeconds: 600 }], readiness: [], orchestratorInstructions: "Delegate all code changes to the remote worker." },
      commandRunner: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    });
  };
  const warmWith = (run: Spy): typeof warmTaskDependenciesIn => (input) => warmTaskDependencies({
    rootPath: input.rootPath, repositories: input.repositories, dependencyRoot: store, image: IMAGE, scratch: (prefix) => mkdtemp(join(base, prefix)),
    newSandbox: () => { throw new Error("no container"); }, prefetchFor: run.prefetch(), signal: new AbortController().signal, log: input.log,
    ...(input.progress === undefined ? {} : { progress: input.progress }),
  });

  it("a first download (a miss) says so once through the preparation's progress line; a hit says nothing", async () => {
    const run = spy();
    const said: string[] = [];
    const source = await workspace("srcf6a", COMPOSER_FILES);
    await prep(source, warmWith(run), (message) => said.push(message));
    expect(run.runs).toBe(1);
    expect(said).toHaveLength(2);
    expect(said[0]).toMatch(/PHP packages/);
    expect(said[0]).toMatch(/several minutes/);
    // "Later rounds reuse it" only after the entry was kept, and never "first".
    expect(said[0]).not.toMatch(/reuse|first/iu);
    expect(said[1]).toMatch(/kept the PHP packages for repo\/app, so later rounds reuse them/);
    // The same project again is a store hit: nothing to wait for, nothing said.
    const again: string[] = [];
    await prep(source, warmWith(run), (message) => again.push(message));
    expect(run.runs).toBe(1);
    expect(again).toEqual([]);
  });
  it("no progress line given (a test, a laptop): the preparation is unchanged", async () => {
    const run = spy();
    const manifest = await prep(await workspace("srcf6b", COMPOSER_FILES), warmWith(run), undefined as unknown as (message: string) => void);
    expect(manifest.complete).toBe(true);
  });
  it("the line goes to the task page as one progress event; a sink that fails never fails the preparation", async () => {
    const sent: Array<{ type: string; payload: unknown }> = [];
    preparationProgressReporter(async (events) => { sent.push(...events); })("Downloading the PHP packages once for this task");
    await new Promise((done) => { setImmediate(done); });
    expect(sent.map((event) => [event.type, event.payload])).toEqual([["progress", { message: "Downloading the PHP packages once for this task" }]]);
    expect(() => preparationProgressReporter(async () => { throw new Error("broker down"); })("x")).not.toThrow();
    await new Promise((done) => { setImmediate(done); });
  });
});

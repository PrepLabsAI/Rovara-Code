// PC2: the shared package cache, worker side (dependency-cache-remote.ts, dependency-cache-fill.ts, the hooks in dependency-store.ts and dependency-warm.ts), end to end against the REAL broker handler
// (core/package-cache/callback.ts over a memory store). Only the bucket and the network are stand-ins: a bucket that keeps bytes and, like S3, refuses a PUT whose body is not the signed checksum.
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { copyFile, link, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OrgId } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { handlePackageCacheCallback, type PackageCacheObjects, type PackageCacheOperation } from "../../packages/broker/src/core/package-cache/callback.js";
import { ensureDependencies, planDependencies, storedDependencies, type DependencyPlan, type PrefetchRun } from "../../packages/worker/src/dependency-store.js";
import { assertPlainArchive, plainTreeBytes, remoteDependencyTier, unpackEntry, type PackageCacheCallback, type PackageCacheTransport } from "../../packages/worker/src/dependency-cache-remote.js";
import { planPackageCacheFill } from "../../packages/worker/src/dependency-cache-fill.js";
import { warmTaskDependencies } from "../../packages/worker/src/dependency-warm.js";

const git = promisify(execFile);
const IMAGE = "registry.example.test/agentx/worker@sha256:" + "b".repeat(64);
const ORG = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId;
const OTHER_ORG = "org_bbbbbbbbbbbbbbbbbbbb" as OrgId;
let base: string;
beforeEach(async () => { base = await realpath(await mkdtemp(join(tmpdir(), "agentx-pkgcache-"))); });
afterEach(async () => { await rm(base, { recursive: true, force: true }); });

const put = async (root: string, path: string, text: string): Promise<void> => { await mkdir(join(root, path, ".."), { recursive: true }); await writeFile(join(root, path), text); };
const sha256 = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");

/** The cloud: one bucket (files on disk, keyed by object key), one broker store. A transport that reads and writes it, and a callback per operation that runs the real broker handler. */
function cloud() {
  const dir = join(base, "bucket");
  const store = new MemoryDocumentStore();
  const keyOf = (url: string): string => decodeURIComponent(new URL(url).pathname.slice(1));
  const fileOf = (key: string): string => join(dir, key.replaceAll("/", "_"));
  const sums = new Map<string, string>();
  const objects: PackageCacheObjects = {
    async presignPut(key) { return { url: `https://bucket.example/${encodeURIComponent(key)}`, headers: {} }; },
    async presignGet(key) { return `https://bucket.example/${encodeURIComponent(key)}`; },
    async head(key) { const found = await stat(fileOf(key)).catch(() => undefined); return found === undefined ? undefined : { bytes: found.size, sha256: sums.get(key) }; },
    async delete(key) { await rm(fileOf(key), { force: true }); sums.delete(key); },
  };
  const counts = { downloads: 0, uploads: 0, calls: 0 };
  let failing = false;
  const transport: PackageCacheTransport = {
    async download(url, destination, maxBytes) {
      if (failing) throw new Error("connect ETIMEDOUT");
      counts.downloads += 1;
      const from = fileOf(keyOf(url));
      if ((await stat(from).catch(() => undefined)) === undefined) return "missing";
      if ((await stat(from)).size > maxBytes) throw new Error("too large");
      await copyFile(from, destination);
      return "ok";
    },
    async upload(url, _headers, file) {
      counts.uploads += 1;
      await mkdir(dir, { recursive: true });
      const key = keyOf(url);
      await copyFile(file, fileOf(key));
      // S3 records the checksum the PUT carried (the address signs it); the broker reads it back at finalize.
      sums.set(key, sha256(await readFile(file)));
      return true;
    },
  };
  const callback = (operation: PackageCacheOperation, project = "shop"): PackageCacheCallback => async (body) => {
    counts.calls += 1;
    if (failing) throw new Error("worker callback package-cache failed with HTTP 500");
    return handlePackageCacheCallback({ store, objects, now: () => Date.parse("2026-12-19T12:00:00Z") }, operation, async () => project, body);
  };
  return { dir, store, transport, callback, counts, fileOf, setFailing: (value: boolean) => { failing = value; }, tamper: async (mutate: (bytes: Buffer) => Buffer) => {
    for (const name of await readdir(dir)) await writeFile(join(dir, name), mutate(await readFile(join(dir, name))));
  } };
}

const getReady = (companyId: string = ORG): PackageCacheOperation => ({ id: "op-ready", companyId, workspaceId: "ws-1", kind: "task", status: "RUNNING", workflowMode: "SETUP_AGENT" });
const prepare = (companyId: string = ORG): PackageCacheOperation => ({ id: "op-prep", companyId, workspaceId: "ws-2", kind: "prepare", status: "RUNNING" });

const NPM_FILES = { "package.json": '{"name":"shop","dependencies":{"left-pad":"1.3.0"}}\n', "package-lock.json": '{"lockfileVersion":3,"packages":{}}\n' };
const NPM_DATA = { "npm/_cacache/content-v2/sha512/ab/cd/left-pad": "LEFT PAD TARBALL", "npm/_cacache/index-v5/aa/bb/entry": "INDEX" };

/** A workspace holding one committed repository (`repo/app`), as a preparation leaves it after the clone. */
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

/** The trusted prefetch stand-in: writes what the package manager would into the side's cache folder, and counts its runs. */
function prefetcher(data: Record<string, string> = NPM_DATA) {
  const made = { runs: 0, of: (): PrefetchRun => ({
    async run() {
      made.runs += 1;
      const root = await mkdtemp(join(base, "prefetch-"));
      for (const [path, text] of Object.entries(data)) await put(join(root, ".agentx-cache"), path, text);
      return { ok: true as const, root, cleanup: async () => { await rm(root, { recursive: true, force: true }); } };
    },
  }) };
  return made;
}

async function planOf(files: Record<string, string>): Promise<DependencyPlan> {
  const checkout = await mkdtemp(join(base, "checkout-"));
  for (const [path, text] of Object.entries(files)) await put(checkout, path, text);
  const planned = await planDependencies({ checkoutRoot: checkout, repoPath: ".", image: IMAGE });
  return planned.plans[0]!;
}

/** A gzipped tar of exactly these members (ustar headers written here, so a test can make what a careful tar tool never would). */
function tarOf(entries: ReadonlyArray<{ name: string; type?: "0" | "1" | "2" | "3" | "5" | "6"; body?: string; link?: string }>): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const body = Buffer.from(entry.body ?? "");
    const header = Buffer.alloc(512);
    header.write(entry.name, 0, 100);
    header.write("0000644\0", 100); header.write("0000000\0", 108); header.write("0000000\0", 116);
    header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124);
    header.write("00000000000\0", 136);
    header.write("        ", 148);
    header.write(entry.type ?? "0", 156);
    header.write(entry.link ?? "", 157, 100);
    header.write("ustar\0", 257); header.write("00", 263);
    const sum = header.reduce((total, byte) => total + byte, 0);
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

/** A tier whose broker answers one entry with this archive's own checksum (so only the archive's contents decide). */
function tierServing(archive: Buffer, plan: DependencyPlan, log: string[] = []) {
  const transport: PackageCacheTransport = { async download(_url, destination) { await writeFile(destination, archive); return "ok"; }, async upload() { return false; } };
  const callback: PackageCacheCallback = async () => ({ entries: [{ ecosystem: plan.ecosystem, key: plan.key, url: "https://bucket.example/x", sha256: sha256(archive), bytes: archive.length, expiresAt: "2026-12-19T12:15:00.000Z" }] });
  return remoteDependencyTier({ callback, transport, log: (message) => { log.push(message); } });
}
const marker = (plan: DependencyPlan): string => JSON.stringify({ key: plan.key, ecosystem: plan.ecosystem, pinned: true, files: [], image: IMAGE, createdAt: "2026-12-19T00:00:00.000Z", bytes: 1 });

describe("Get ready fills, a task on a fresh machine restores", () => {
  it("saves the npm entry at Get ready, then a fresh machine's warm-up restores it without a download, and says so", async () => {
    const c = cloud();
    const ready = await workspace("ready", NPM_FILES);
    const prefetch = prefetcher();
    const progress: string[] = [];
    const fill = await planPackageCacheFill({
      rootPath: ready.root, repositories: [{ path: ready.path, commit: ready.commit }], image: IMAGE,
      remote: remoteDependencyTier({ callback: c.callback(getReady()), transport: c.transport, log: () => undefined }),
      scratch: (prefix) => mkdtemp(join(base, prefix)), newSandbox: () => { throw new Error("no container"); }, prefetchFor: prefetch.of,
      signal: new AbortController().signal, log: () => undefined, progress: (message) => { progress.push(message); },
    });
    expect(await fill.run()).toEqual({ saved: 1, present: 0, failed: 0 });
    await fill.dispose();
    expect(prefetch.runs).toBe(1);
    expect(progress).toEqual([expect.stringMatching(/^Saved the npm packages for later tasks \(\d+ MB\)$/u)]);

    // A task's preparation on another machine: an empty store, the same commit's files.
    const later = await workspace("task", NPM_FILES);
    const taskPrefetch = prefetcher();
    const taskProgress: string[] = [];
    const warmed = await warmTaskDependencies({
      rootPath: later.root, repositories: [{ path: later.path, commit: later.commit }], dependencyRoot: join(base, "task-store"), image: IMAGE,
      scratch: (prefix) => mkdtemp(join(base, prefix)), newSandbox: () => { throw new Error("no container"); }, prefetchFor: taskPrefetch.of,
      signal: new AbortController().signal, log: () => undefined, progress: (message) => { taskProgress.push(message); },
      remote: remoteDependencyTier({ callback: c.callback(prepare()), transport: c.transport, log: () => undefined }),
    });
    expect(warmed.restored).toEqual(["repo/app"]);
    expect(taskPrefetch.runs).toBe(0);
    expect(taskProgress).toContain("Restored the npm packages saved at Get ready.");
    expect(await readFile(join(later.root, ".agentx-cache", "npm", "_cacache", "content-v2", "sha512", "ab", "cd", "left-pad"), "utf8")).toBe("LEFT PAD TARBALL");
  });

  it("Get ready saves only what its OWN prefetch made: a copy already in the machine's store (another run's) is never uploaded", async () => {
    const c = cloud();
    const ready = await workspace("ready", NPM_FILES);
    // The machine's store already holds this key, made by another run (say a proof round's candidate side) with other bytes.
    const machine = join(base, "machine-store");
    const plan = (await planDependencies({ checkoutRoot: ready.root, repoPath: ready.path, image: IMAGE, commit: ready.commit })).plans[0]!;
    expect((await ensureDependencies(machine, plan, prefetcher({ "npm/_cacache/content-v2/sha512/ab/cd/left-pad": "PLANTED" }).of(), { signal: new AbortController().signal, image: IMAGE })).ok).toBe(true);
    const prefetch = prefetcher();
    // `dependencyRoot` is how the fill was given the machine's store before the review fix; it must make no difference.
    const options = {
      rootPath: ready.root, repositories: [{ path: ready.path, commit: ready.commit }], dependencyRoot: machine, image: IMAGE,
      remote: remoteDependencyTier({ callback: c.callback(getReady()), transport: c.transport, log: () => undefined }),
      scratch: (prefix: string) => mkdtemp(join(base, prefix)), newSandbox: () => { throw new Error("no container"); }, prefetchFor: prefetch.of,
      signal: new AbortController().signal, log: () => undefined, progress: () => undefined,
    };
    const fill = await planPackageCacheFill(options);
    expect(await fill.run()).toEqual({ saved: 1, present: 0, failed: 0 });
    await fill.dispose();
    expect(prefetch.runs).toBe(1);
    // A fresh machine restores the bytes Get ready's own prefetch made, never the planted ones.
    const later = await workspace("task", NPM_FILES);
    const warmed = await warmTaskDependencies({
      rootPath: later.root, repositories: [{ path: later.path, commit: later.commit }], dependencyRoot: join(base, "task-store"), image: IMAGE,
      scratch: (prefix) => mkdtemp(join(base, prefix)), newSandbox: () => { throw new Error("no container"); }, prefetchFor: prefetcher().of,
      signal: new AbortController().signal, log: () => undefined,
      remote: remoteDependencyTier({ callback: c.callback(prepare()), transport: c.transport, log: () => undefined }),
    });
    expect(warmed.restored).toEqual(["repo/app"]);
    expect(await readFile(join(later.root, ".agentx-cache", "npm", "_cacache", "content-v2", "sha512", "ab", "cd", "left-pad"), "utf8")).toBe("LEFT PAD TARBALL");
    // The run's own store went with the run; the machine's store is untouched.
    expect((await readdir(base)).filter((name) => name.startsWith("pkgcache-store-"))).toEqual([]);
    expect(await readFile(join((await storedDependencies(machine, plan))!, "data", "npm", "_cacache", "content-v2", "sha512", "ab", "cd", "left-pad"), "utf8")).toBe("PLANTED");
  });

  it("Get ready saves nothing when it only joined another run's prefetch of the same key (that copy is not its own)", async () => {
    const c = cloud();
    const ready = await workspace("ready", NPM_FILES);
    const plan = (await planDependencies({ checkoutRoot: ready.root, repoPath: ready.path, image: IMAGE, commit: ready.commit })).plans[0]!;
    // Another run (a proof round, say) is prefetching the same key into the machine's store, and is held until the fill has joined it.
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const other = prefetcher({ "npm/_cacache/content-v2/sha512/ab/cd/left-pad": "OTHER RUN" });
    const otherRun = ensureDependencies(join(base, "machine-store"), plan, { async run(p, signal) { await held; return other.of().run(p, signal); } }, { signal: new AbortController().signal, image: IMAGE });
    const prefetch = prefetcher();
    const log: string[] = [];
    const fill = await planPackageCacheFill({
      rootPath: ready.root, repositories: [{ path: ready.path, commit: ready.commit }], image: IMAGE,
      remote: remoteDependencyTier({ callback: c.callback(getReady()), transport: c.transport, log: () => undefined }),
      scratch: async (prefix) => { const made = await mkdtemp(join(base, prefix)); if (prefix === "pkgcache-store-") setTimeout(release, 100); return made; },
      newSandbox: () => { throw new Error("no container"); }, prefetchFor: prefetch.of, signal: new AbortController().signal, log: (message) => { log.push(message); }, progress: () => undefined,
    });
    expect(await fill.run()).toEqual({ saved: 0, present: 0, failed: 1 });
    await fill.dispose();
    expect((await otherRun).ok).toBe(true);
    expect(prefetch.runs).toBe(0);
    expect(c.counts.uploads).toBe(0);
    expect(log.join("\n")).toMatch(/not made by this run's own prefetch/u);
  });

  it("an npm project nobody saved is left to its own setup line: no prefetch in the warm-up, nothing counted as failed", async () => {
    const later = await workspace("task", NPM_FILES);
    const taskPrefetch = prefetcher();
    const log: string[] = [];
    const warmed = await warmTaskDependencies({
      rootPath: later.root, repositories: [{ path: later.path, commit: later.commit }], dependencyRoot: join(base, "task-store"), image: IMAGE,
      scratch: (prefix) => mkdtemp(join(base, prefix)), newSandbox: () => { throw new Error("no container"); }, prefetchFor: taskPrefetch.of,
      signal: new AbortController().signal, log: (message) => { log.push(message); },
    });
    expect(warmed).toEqual({ restored: [], failed: [] });
    expect(taskPrefetch.runs).toBe(0);
    expect(log).toEqual(["no saved npm packages for repo/app; setup installs them as it always did"]);
  });

  it("a second Get ready of the same commit does not download or upload again", async () => {
    const c = cloud();
    const ready = await workspace("ready", NPM_FILES);
    const run = async () => {
      const prefetch = prefetcher();
      const fill = await planPackageCacheFill({
        rootPath: ready.root, repositories: [{ path: ready.path, commit: ready.commit }], image: IMAGE,
        remote: remoteDependencyTier({ callback: c.callback(getReady()), transport: c.transport, log: () => undefined }),
        scratch: (prefix) => mkdtemp(join(base, prefix)), newSandbox: () => { throw new Error("no container"); }, prefetchFor: prefetch.of, signal: new AbortController().signal, log: () => undefined, progress: () => undefined,
      });
      const result = await fill.run();
      await fill.dispose();
      return { result, runs: prefetch.runs };
    };
    expect((await run()).result.saved).toBe(1);
    const again = await run();
    expect(again).toEqual({ result: { saved: 0, present: 1, failed: 0 }, runs: 0 });
    expect(c.counts.uploads).toBe(1);
    expect(c.counts.downloads).toBe(0);
  });

  it("another company's task never gets the entry, even for the same project name and the same files", async () => {
    const c = cloud();
    const plan = await planOf(NPM_FILES);
    const filled = join(base, "filled");
    expect((await ensureDependencies(filled, plan, prefetcher().of(), { signal: new AbortController().signal, image: IMAGE })).ok).toBe(true);
    expect((await remoteDependencyTier({ callback: c.callback(getReady(ORG)), transport: c.transport, log: () => undefined }).upload(filled, plan, new AbortController().signal)).outcome).toBe("saved");
    const other = remoteDependencyTier({ callback: c.callback(prepare(OTHER_ORG)), transport: c.transport, log: () => undefined });
    expect(await other.fetch(join(base, "other"), plan, new AbortController().signal)).toBe(false);
    expect(c.counts.downloads).toBe(0);
    // And another project of the same company does not either.
    const otherProject = remoteDependencyTier({ callback: c.callback(prepare(ORG), "admin"), transport: c.transport, log: () => undefined });
    expect(await otherProject.fetch(join(base, "other2"), plan, new AbortController().signal)).toBe(false);
    // The company's own project does.
    const own = remoteDependencyTier({ callback: c.callback(prepare(ORG)), transport: c.transport, log: () => undefined });
    expect(await own.fetch(join(base, "own"), plan, new AbortController().signal)).toBe(true);
  });
});

describe("checks on the way in", () => {
  it("rejects a download whose checksum does not match the broker's record, and the round falls back to the prefetch", async () => {
    const c = cloud();
    const plan = await planOf({ "composer.json": '{"require":{"a/b":"1"}}\n', "composer.lock": '{"packages":[]}\n' });
    const filled = join(base, "filled");
    await ensureDependencies(filled, plan, prefetcher({ "composer/files/a-b.zip": "ZIP" }).of(), { signal: new AbortController().signal, image: IMAGE });
    expect((await remoteDependencyTier({ callback: c.callback(getReady()), transport: c.transport, log: () => undefined }).upload(filled, plan, new AbortController().signal)).outcome).toBe("saved");
    await c.tamper((bytes) => Buffer.concat([bytes, Buffer.from("x")]).subarray(1));
    const log: string[] = [];
    const fresh = join(base, "fresh");
    const fallback = prefetcher({ "composer/files/a-b.zip": "ZIP" });
    const ensured = await ensureDependencies(fresh, plan, fallback.of(), { signal: new AbortController().signal, image: IMAGE, remote: remoteDependencyTier({ callback: c.callback(prepare()), transport: c.transport, log: (message) => { log.push(message); } }) });
    expect(ensured).toEqual({ ok: true, hit: false });
    expect(fallback.runs).toBe(1);
    expect(log.join("\n")).toMatch(/did not match their checksum/u);
  });

  it.each([
    ["a symbolic link", [{ name: "./data/npm/link", type: "2" as const, link: "/etc/passwd" }]],
    ["a hard link", [{ name: "./data/npm/file", body: "x" }, { name: "./data/npm/hard", type: "1" as const, link: "./data/npm/file" }]],
    ["a parent path", [{ name: "../escaped", body: "x" }]],
    ["an absolute path", [{ name: "/tmp/escaped-pkgcache", body: "x" }]],
  ])("refuses an archive with %s before unpacking it, and keeps nothing", async (_label, members) => {
    const plan = await planOf(NPM_FILES);
    const archive = tarOf([{ name: "./.rovara-deps.json", body: marker(plan) }, ...members]);
    const log: string[] = [];
    const root = join(base, "store");
    expect(await tierServing(archive, plan, log).fetch(root, plan, new AbortController().signal)).toBe(false);
    expect(await storedDependencies(root, plan)).toBeUndefined();
    expect(log.join("\n")).toMatch(/could not be used/u);
    expect(await stat(join(base, "escaped")).catch(() => undefined)).toBeUndefined();
  });

  it("refuses an archive whose marker names another entry", async () => {
    const plan = await planOf(NPM_FILES);
    const archive = tarOf([{ name: "./.rovara-deps.json", body: marker({ ...plan, key: "f".repeat(32) }) }, { name: "./data/npm/x", body: "x" }]);
    expect(await tierServing(archive, plan).fetch(join(base, "store"), plan, new AbortController().signal)).toBe(false);
    await writeFile(join(base, "other.tar.gz"), archive);
    await expect(unpackEntry(join(base, "other.tar.gz"), join(base, "out"), plan)).rejects.toThrow(/not the planned entry/u);
  });

  it("the walk after unpacking refuses a symbolic link, a hard link and a special file on its own (a second check behind the listing)", async () => {
    const tree = join(base, "tree");
    await put(tree, "data/npm/file", "x");
    expect(await plainTreeBytes(tree)).toBe(1);
    await symlink("/etc/passwd", join(tree, "data", "npm", "link"));
    await expect(plainTreeBytes(tree)).rejects.toThrow(/link or a special file/u);
    await rm(join(tree, "data", "npm", "link"));
    await link(join(tree, "data", "npm", "file"), join(tree, "data", "npm", "hard"));
    await expect(plainTreeBytes(tree)).rejects.toThrow(/hard link/u);
  });

  it.each([
    ["a symbolic link", { name: "./data/npm/link", type: "2" as const, link: "/etc/passwd" }],
    ["a hard link", { name: "./data/npm/hard", type: "1" as const, link: "./.rovara-deps.json" }],
    ["a character device", { name: "./data/npm/tty", type: "3" as const }],
    ["a named pipe", { name: "./data/npm/fifo", type: "6" as const }],
    ["a parent path", { name: "./data/../../escaped", body: "x" }],
    ["an absolute path", { name: "/tmp/escaped-pkgcache", body: "x" }],
  ])("the listing check alone refuses %s (the first check, before tar or the walk see it)", async (_label, member) => {
    await writeFile(join(base, "listed.tar.gz"), tarOf([{ name: "./.rovara-deps.json", body: "{}" }, member]));
    await expect(assertPlainArchive(join(base, "listed.tar.gz"))).rejects.toThrow(/link or a special file|outside its folder|could not read the archive/u);
  });

  it("refuses an archive that unpacks larger than the cap before tar writes a byte (a small gzip of zeros)", async () => {
    const plan = await planOf(NPM_FILES);
    const archive = tarOf([{ name: "./.rovara-deps.json", body: marker(plan) }, { name: "./data/npm/zeros", body: "\0".repeat(4 * 1024 * 1024) }]);
    expect(archive.length).toBeLessThan(64 * 1024);
    await writeFile(join(base, "bomb.tar.gz"), archive);
    await expect(unpackEntry(join(base, "bomb.tar.gz"), join(base, "out"), plan, 1024 * 1024)).rejects.toThrow(/larger than the store keeps/u);
    expect(await stat(join(base, "out")).catch(() => undefined)).toBeUndefined();
    // Within the cap the same archive unpacks.
    await unpackEntry(join(base, "bomb.tar.gz"), join(base, "out"), plan, 8 * 1024 * 1024);
    expect((await stat(join(base, "out", "data", "npm", "zeros"))).size).toBe(4 * 1024 * 1024);
  });

  it("accepts a plain archive of the planned entry", async () => {
    const plan = await planOf(NPM_FILES);
    const archive = tarOf([{ name: "./.rovara-deps.json", body: marker(plan) }, { name: "./data/", type: "5" }, { name: "./data/npm/x", body: "x" }]);
    const root = join(base, "store");
    expect(await tierServing(archive, plan).fetch(root, plan, new AbortController().signal)).toBe(true);
    expect(await readFile(join((await storedDependencies(root, plan))!, "data", "npm", "x"), "utf8")).toBe("x");
  });
});

describe("any failure is a plain miss", () => {
  it("an S3 or broker error falls back to the cold install (the trusted prefetch)", async () => {
    const c = cloud();
    const plan = await planOf(NPM_FILES);
    c.setFailing(true);
    const fallback = prefetcher();
    const ensured = await ensureDependencies(join(base, "store"), plan, fallback.of(), { signal: new AbortController().signal, image: IMAGE, remote: remoteDependencyTier({ callback: c.callback(prepare()), transport: c.transport, log: () => undefined }) });
    expect(ensured).toEqual({ ok: true, hit: false });
    expect(fallback.runs).toBe(1);
  });

  it("a download that throws falls back too", async () => {
    const plan = await planOf(NPM_FILES);
    const callback: PackageCacheCallback = async () => ({ entries: [{ ecosystem: "npm", key: plan.key, url: "https://bucket.example/x", sha256: "a".repeat(64), bytes: 10, expiresAt: "2026-12-19T12:15:00.000Z" }] });
    const transport: PackageCacheTransport = { async download() { throw new Error("socket hang up"); }, async upload() { return false; } };
    const fallback = prefetcher();
    const ensured = await ensureDependencies(join(base, "store"), plan, fallback.of(), { signal: new AbortController().signal, image: IMAGE, remote: remoteDependencyTier({ callback, transport, log: () => undefined }) });
    expect(ensured).toEqual({ ok: true, hit: false });
    expect(fallback.runs).toBe(1);
  });

  it("an install without the bucket ('not available') is asked once, then left alone", async () => {
    const plan = await planOf(NPM_FILES);
    let calls = 0;
    const tier = remoteDependencyTier({ callback: async () => { calls += 1; throw new Error("worker callback package-cache failed with HTTP 404"); }, log: () => undefined });
    expect(await tier.fetch(join(base, "a"), plan, new AbortController().signal)).toBe(false);
    expect(await tier.fetch(join(base, "b"), plan, new AbortController().signal)).toBe(false);
    expect(calls).toBe(1);
  });
});

describe("only shareable entries leave the machine", () => {
  it("a Composer entry keyed with an auth.json, and a pnpm entry, are never uploaded", async () => {
    const composer = await planOf({ "composer.json": '{"require":{"a/b":"1"}}\n', "composer.lock": "{}\n", "auth.json": '{"http-basic":{}}\n' });
    const pnpm = await planOf({ "package.json": '{"name":"x"}\n', "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" });
    expect(composer.shareable).toBe(false);
    expect(pnpm.ecosystem).toBe("pnpm");
    expect(pnpm.shareable).toBe(false);
    let calls = 0;
    const tier = remoteDependencyTier({ callback: async () => { calls += 1; return {}; }, log: () => undefined });
    for (const plan of [composer, pnpm]) {
      // The machine's store holds the entry, so only the shareable rule stops the upload.
      expect((await ensureDependencies(join(base, "store"), plan, prefetcher({ "composer/x": "x", "pnpm-store/x": "x", "pnpm-cache/x": "x" }).of(), { signal: new AbortController().signal, image: IMAGE })).ok).toBe(true);
      expect((await tier.upload(join(base, "store"), plan, new AbortController().signal)).outcome).toBe("skipped");
      expect(await tier.fetch(join(base, "store"), plan, new AbortController().signal)).toBe(false);
    }
    expect(calls).toBe(0);
  });

  it("npm, yarn, pip, composer, go, cargo and maven entries with content-only keys are shareable", async () => {
    expect((await planOf(NPM_FILES)).shareable).toBe(true);
    expect((await planOf({ "package.json": "{}\n", "yarn.lock": "# yarn lockfile v1\n" })).shareable).toBe(true);
    expect((await planOf({ "requirements.txt": "requests==2.31.0\n" })).shareable).toBe(true);
    // A requirements line that points at local files makes the entry this commit's alone.
    expect((await planOf({ "requirements.txt": "-e .\n" })).shareable).toBe(false);
    expect((await planOf({ "go.mod": "module x\n", "go.sum": "" })).shareable).toBe(true);
    expect((await planOf({ "Cargo.toml": "[package]\nname='x'\n", "Cargo.lock": "" })).shareable).toBe(true);
    expect((await planOf({ "pom.xml": "<project/>\n" })).shareable).toBe(true);
  });
});

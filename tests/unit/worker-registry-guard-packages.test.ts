// The registry token scan on a big repository: package contents (`node_modules`) are read narrowly, so a large install finishes, while every place a token can really land is still read and a scan that
// cannot finish still fails closed. (Prod: a yarn 1 install with a large node_modules passed the old 6 GiB limit and every setup of the repository failed closed.)
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RegistryTokenLeakError, type SCAN_LIMITS, lastTokenIssueMs, packageFileIsRead, recordIssuedTokens, workspaceHoldsToken } from "../../packages/worker/src/registry-guard.js";

const TOKEN = "ghp_abcdefghijklmnopqrstuvwxyz0123456789ABCD";
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
const workspace = async (): Promise<string> => { const root = await mkdtemp(join(tmpdir(), "guard-packages-")); roots.push(root); return root; };
const OLD = new Date("1985-10-26T00:00:00Z");
/** Writes a file; `old` gives it the date a tarball's entry carries (yarn 1 and old npm keep it on what they unpack). */
const put = async (path: string, text: string | Buffer, old = false): Promise<void> => {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, text);
  if (old) await utimes(path, OLD, OLD);
};
type Logged = Record<string, unknown>;
const scanner = (limits?: Partial<Record<keyof typeof SCAN_LIMITS, number>>) => {
  const logged: Logged[] = [];
  // The step began a moment ago: everything written by a test is newer, except what `put(..., true)` dated back.
  const since = Date.now() - 5_000;
  const run = (root: string, extra: { changedSinceMs?: number; packagesSinceMs?: number } = {}) => workspaceHoldsToken({
    rootPath: root, skip: [], secrets: [TOKEN], issued: [], changedSinceMs: since, ...extra, ...(limits === undefined ? {} : { limits }), log: (event) => { logged.push(event); },
  });
  return { run, logged };
};
const fill = async (root: string, folder: string, count: number, size: number, old: boolean, name = (index: number) => `file-${String(index)}.js`): Promise<void> => {
  for (let index = 0; index < count; index += 1) await put(join(root, folder, name(index)), Buffer.alloc(size, 97), old);
};

describe("a large node_modules finishes", () => {
  // MUTANT P1: old-dated package files are read like any other.
  it("files a tarball dated are not read: a tree far over the byte limits is a clean scan", async () => {
    const root = await workspace();
    await fill(root, "repo/node_modules/big", 30, 10_000, true);
    const { run, logged } = scanner({ bytes: 100_000, packageBytes: 100_000 });
    expect(await run(root)).toBe(false);
    expect(logged).toEqual([]);
  });

  // MUTANT P2: compiled and media assets are read inside package contents.
  it("a freshly written compiled asset is not read, however large", async () => {
    const root = await workspace();
    await fill(root, "repo/node_modules/native", 5, 100_000, false, (index) => `addon-${String(index)}.node`);
    await fill(root, "repo/node_modules/img", 5, 100_000, false, (index) => `logo-${String(index)}.PNG`);
    const { run } = scanner({ packageBytes: 100_000 });
    expect(await run(root)).toBe(false);
  });

  // MUTANT P3: files outside package contents stop counting against `bytes`.
  it("the budget outside the packages is still enforced: files outside node_modules count against `bytes`", async () => {
    const root = await workspace();
    await fill(root, "repo/dist", 5, 30_000, true);
    const { run, logged } = scanner({ bytes: 100_000 });
    await expect(run(root)).rejects.toBeInstanceOf(RegistryTokenLeakError);
    expect(logged).toEqual([{ event: "registry.scan_unfinished", reason: "bytes", area: "workspace" }]);
  });

  // MUTANT P5: only a top-level node_modules is package contents.
  it("a node_modules deeper in the tree, and npm's tarball store, are package contents too", async () => {
    const root = await workspace();
    await fill(root, "packages/web/node_modules/x", 30, 10_000, true);
    await fill(root, ".agentx-pkgcache/npm/_cacache/content-v2/sha512/ab/cd", 30, 10_000, true, (index) => `blob${String(index)}`);
    const { run } = scanner({ bytes: 100_000, packageBytes: 100_000 });
    expect(await run(root)).toBe(false);
  });

  // MUTANT P4: a folder named content-v2 is package contents anywhere, not only under `_cacache`.
  it("a folder named content-v2 elsewhere is read as before", async () => {
    const root = await workspace();
    await fill(root, "repo/content-v2", 5, 30_000, true);
    const { run } = scanner({ bytes: 100_000 });
    await expect(run(root)).rejects.toBeInstanceOf(RegistryTokenLeakError);
  });
});

describe("a leak is still found", () => {
  // MUTANT L1: package contents are skipped whole.
  it("a token a lifecycle script wrote under node_modules (a modified file) is a leak", async () => {
    const root = await workspace();
    await fill(root, "repo/node_modules/big", 20, 1_000, true);
    await put(join(root, "repo/node_modules/dep/generated/settings"), `x${TOKEN}`);
    expect(await scanner().run(root)).toBe(true);
  });

  it("a token under a hidden cache inside node_modules is a leak", async () => {
    const root = await workspace();
    await put(join(root, "repo/node_modules/.cache/x"), TOKEN);
    expect(await scanner().run(root)).toBe(true);
  });

  // MUTANT L2: hot files are subject to the date rule like the rest (a tarball-dated package.json or yarn metadata is skipped).
  it.each([
    ["package.json", "repo/node_modules/dep/package.json"],
    ["a yarn 1 cache metadata file", ".agentx-pkgcache/yarn1/v6/npm-dep-1.0.0-abc/node_modules/dep/.yarn-metadata.json"],
    ["the npm hidden lockfile", "repo/node_modules/.package-lock.json"],
    ["an .npmrc a package ships", "repo/node_modules/dep/.npmrc"],
    ["a yarnrc", "repo/node_modules/dep/.yarnrc"],
    ["an .env a script wrote", "repo/node_modules/dep/.env.local"],
    ["a log a package wrote", "repo/node_modules/dep/npm-debug.log"],
  ])("%s is read whatever its date", async (_name, path) => {
    const root = await workspace();
    await put(join(root, path), `{"_resolved":"https://x:${TOKEN}@npm.pkg.github.com/@x/dep/-/dep-1.0.0.tgz"}`, true);
    expect(await scanner().run(root)).toBe(true);
  });

  // The yarn 1 substring leak of the private-package work: the token in a lockfile's resolved URL and in a yarnrc, outside package contents.
  it.each([
    ["a lockfile resolved URL", "repo/yarn.lock", `dep@^1.0.0:\n  resolved "https://npm.pkg.github.com/download/@x/dep/1.0.0/abc#hash?token=${TOKEN}"\n`],
    ["a .yarnrc", "repo/.yarnrc", `"//registry.yarnpkg.com/:_authToken" "${TOKEN}"\n`],
    ["a .yarnrc.yml", "repo/.yarnrc.yml", `npmAuthToken: ${TOKEN}\n`],
    ["an .npmrc", "repo/.npmrc", `//npm.pkg.github.com/:_authToken=${TOKEN}\n`],
    ["a package-lock.json", "repo/package-lock.json", `{"resolved":"https://u:${TOKEN}@npm.pkg.github.com/x.tgz"}`],
    ["yarn-error.log", "repo/yarn-error.log", `Trace: 401 with ${TOKEN}`],
    ["a registry config file in the package cache", ".agentx-pkgcache/yarn1/.yarnrc", TOKEN],
  ])("outside package contents: %s is read, old date or not", async (_name, path, text) => {
    const root = await workspace();
    await fill(root, "repo/node_modules/big", 20, 1_000, true);
    await put(join(root, path), text, true);
    expect(await scanner().run(root)).toBe(true);
  });
});

describe("a scan that cannot finish still fails closed, and says which area", () => {
  // MUTANT F1: the package total limit is not applied.
  it("modified package files over the package limit are an unfinished scan", async () => {
    const root = await workspace();
    await fill(root, "repo/node_modules/gen", 5, 30_000, false);
    const { run, logged } = scanner({ packageBytes: 100_000 });
    await expect(run(root)).rejects.toBeInstanceOf(RegistryTokenLeakError);
    expect(logged).toEqual([{ event: "registry.scan_unfinished", reason: "bytes", area: "packages" }]);
  });

  // MUTANT F2: the per-file limit is not applied.
  it("one modified package file over the per-file limit is an unfinished scan, an old-dated one is not", async () => {
    const root = await workspace();
    await put(join(root, "repo/node_modules/old/blob"), Buffer.alloc(50_000, 97), true);
    const { run, logged } = scanner({ packageFileBytes: 10_000 });
    expect(await run(root)).toBe(false);
    await put(join(root, "repo/node_modules/new/blob"), Buffer.alloc(50_000, 97));
    await expect(run(root)).rejects.toBeInstanceOf(RegistryTokenLeakError);
    expect(logged).toEqual([{ event: "registry.scan_unfinished", reason: "file_size", area: "packages" }]);
  });

  it("the file-count limit still applies to package files", async () => {
    const root = await workspace();
    await fill(root, "repo/node_modules/many", 5, 10, true);
    const { run, logged } = scanner({ files: 3 });
    await expect(run(root)).rejects.toBeInstanceOf(RegistryTokenLeakError);
    expect(logged).toEqual([{ event: "registry.scan_unfinished", reason: "files", area: "packages" }]);
  });
});

describe("the retry's start search", () => {
  // MUTANT S1: the packages' start time is ignored (the search reads every package file since time zero).
  it("reads package contents only from the time the workspace last issued a token", async () => {
    const root = await workspace();
    await fill(root, "repo/node_modules/earlier", 5, 30_000, false);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const after = Date.now();
    await put(join(root, "repo/node_modules/later/a.js"), "later");
    const { run } = scanner({ packageBytes: 100_000 });
    // changedSinceMs 0 reads the rest of the workspace entirely; packages only from `after`.
    expect(await run(root, { changedSinceMs: 0, packagesSinceMs: after })).toBe(false);
    await put(join(root, "repo/node_modules/later/b.js"), `x${TOKEN}`);
    expect(await run(root, { changedSinceMs: 0, packagesSinceMs: after })).toBe(true);
    await expect(run(root, { changedSinceMs: 0 })).rejects.toBeInstanceOf(RegistryTokenLeakError);
  });

  it("lastTokenIssueMs is the issued-tokens file's time, and 0 when there is none", async () => {
    const root = await workspace();
    expect(await lastTokenIssueMs(root)).toBe(0);
    await recordIssuedTokens(root, [TOKEN]);
    expect(Math.abs(await lastTokenIssueMs(root) - Date.now())).toBeLessThan(5_000);
  });
});

describe("packageFileIsRead", () => {
  it("reads a hot file always, a newer text file, and never an older or a compiled file", () => {
    expect(packageFileIsRead("package.json", 0, 10)).toBe(true);
    expect(packageFileIsRead(".yarn-metadata.json", 0, 10)).toBe(true);
    expect(packageFileIsRead("settings", 11, 10)).toBe(true);
    expect(packageFileIsRead("settings", 9, 10)).toBe(false);
    expect(packageFileIsRead("addon.node", 11, 10)).toBe(false);
    expect(packageFileIsRead("bundle.js.map", 11, 10)).toBe(false);
  });
});

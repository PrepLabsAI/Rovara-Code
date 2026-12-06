// The registry token scan on a big repository: inside `node_modules` only the hot files are read, package-store content is opaque and skipped, and what is skipped costs nothing against the limits, so a large install
// finishes; every place a token can really land is still read, and a scan that cannot finish still fails closed. (Prod: a yarn 1 install with a large node_modules passed the old 6 GiB limit and every setup of the
// repository failed closed.)
import { link, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RegistryTokenLeakError, type SCAN_LIMITS, historyChangedError, isPackageStoreContent, nextArea, tokenFoundError, workspaceHoldsToken } from "../../packages/worker/src/registry-guard.js";

const TOKEN = "ghp_abcdefghijklmnopqrstuvwxyz0123456789ABCD";
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
const workspace = async (): Promise<string> => { const root = await mkdtemp(join(tmpdir(), "guard-packages-")); roots.push(root); return root; };
const OLD = new Date("1985-10-26T00:00:00Z");
const put = async (path: string, text: string | Buffer, old = false): Promise<void> => {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, text);
  if (old) await utimes(path, OLD, OLD);
};
const scanner = (limits?: Partial<Record<keyof typeof SCAN_LIMITS, number>>, packageAreas: "hot-only" | "secrets" | "full" | "default" = "hot-only") => {
  const logged: Array<Record<string, unknown>> = [];
  const run = (root: string) => workspaceHoldsToken({ rootPath: root, skip: [], secrets: [TOKEN], issued: [], changedSinceMs: 0, ...(packageAreas === "default" ? {} : { packageAreas }), ...(limits === undefined ? {} : { limits }), log: (event) => { logged.push(event); } });
  return { run, logged };
};
const fill = async (root: string, folder: string, count: number, size: number, name = (index: number) => `file-${String(index)}.js`): Promise<void> => {
  for (let index = 0; index < count; index += 1) await put(join(root, folder, name(index)), Buffer.alloc(size, 97));
};

describe("a large install finishes", () => {
  // MUTANT P1: non-hot files inside node_modules are read (and counted) like workspace files.
  it("non-hot node_modules files, however many and however large in total, cost nothing against any limit", async () => {
    const root = await workspace();
    await fill(root, "repo/node_modules/big", 30, 10_000);
    await fill(root, "packages/web/node_modules/other/lib", 30, 10_000);
    const { run, logged } = scanner({ files: 1, bytes: 1, packageBytes: 1 });
    expect(await run(root)).toBe(false);
    expect(logged).toEqual([]);
  });

  // MUTANT P2: package-store content is read or counted.
  it.each([
    ["npm's tarball store", ".agentx-pkgcache/npm/_cacache/content-v2/sha512/ab/cd"],
    ["a pnpm store", ".agentx-cache/xdg-data/pnpm/store/v3/files/ab"],
    ["a .pnpm-store folder in the home caches", ".agentx-cache/xdg-data/.pnpm-store/v3/stuff"],
    ["a pnpm store in node_modules", "repo/node_modules/.pnpm-store/v3/files/ab"],
    ["yarn 2+ archives", ".agentx-cache/yarn-berry/cache"],
    ["a yarn 2+ cache in the package cache", ".agentx-pkgcache/.yarn/cache"],
  ])("%s is opaque: not read, not counted", async (_name, folder) => {
    const root = await workspace();
    await fill(root, folder, 30, 10_000, (index) => `blob${String(index)}`);
    await put(join(root, folder, "token-blob"), `x${TOKEN}`);
    await put(join(root, ".agentx-pkgcache/yarn1/v6/npm-dep-1.0.0-abc/.yarn-tarball.tgz"), `x${TOKEN}`);
    const { run, logged } = scanner({ files: 1, bytes: 1 });
    expect(await run(root)).toBe(false);
    expect(logged).toEqual([]);
  });

  it("a big mixed tree (node_modules, a yarn 1 cache, an npm cache) with no leak is a clean scan within small limits", async () => {
    const root = await workspace();
    await fill(root, "repo/node_modules/big", 40, 20_000);
    for (let index = 0; index < 40; index += 1) {
      await put(join(root, "repo/node_modules/big", `pkg${String(index)}`, "package.json"), `{"name":"pkg${String(index)}"}`);
      await put(join(root, `.agentx-pkgcache/yarn1/v6/npm-pkg${String(index)}-1.0.0-h/node_modules/pkg${String(index)}/.yarn-metadata.json`), "{}");
      await put(join(root, `.agentx-pkgcache/yarn1/v6/npm-pkg${String(index)}-1.0.0-h/node_modules/pkg${String(index)}/index.js`), Buffer.alloc(20_000, 97));
      await put(join(root, `.agentx-pkgcache/yarn1/v6/npm-pkg${String(index)}-1.0.0-h/.yarn-tarball.tgz`), Buffer.alloc(20_000, 97));
    }
    await fill(root, ".agentx-pkgcache/npm/_cacache/content-v2/sha512/aa/bb", 40, 20_000, (index) => `blob${String(index)}`);
    await put(join(root, "repo/src/index.ts"), "export {}\n");
    const { run } = scanner({ files: 10, bytes: 10_000, packageBytes: 10_000 });
    expect(await run(root)).toBe(false);
  });

  // MUTANT P3: a folder named content-v2 (or files, cache) is opaque anywhere, not only in its store.
  it("look-alike folder names outside a package store are read as before", async () => {
    const root = await workspace();
    await put(join(root, "repo/content-v2/a"), `x${TOKEN}`);
    expect(await scanner().run(root)).toBe(true);
    const other = await workspace();
    await put(join(other, "repo/files/a"), `x${TOKEN}`);
    expect(await scanner().run(other)).toBe(true);
    const third = await workspace();
    await put(join(third, "repo/cache/a"), `x${TOKEN}`);
    expect(await scanner().run(third)).toBe(true);
  });

  it("isPackageStoreContent names exactly the stores", () => {
    expect(isPackageStoreContent("/w/.agentx-pkgcache/npm/_cacache", "content-v2")).toBe(true);
    expect(isPackageStoreContent("/w/.agentx-pkgcache/npm/_cacache", "index-v5")).toBe(false);
    expect(isPackageStoreContent("/w/.agentx-pkgcache/npm", "_logs")).toBe(false);
    expect(isPackageStoreContent("/w/x/store/v3", "files")).toBe(true);
    expect(isPackageStoreContent("/w/x/.pnpm-store/v10", "files")).toBe(true);
    expect(isPackageStoreContent("/w/x/store", "files")).toBe(false);
    expect(isPackageStoreContent("/w/repo/public/v1", "files")).toBe(false);
    expect(isPackageStoreContent("/w/repo/src/api/v2", "files")).toBe(false);
    expect(isPackageStoreContent("/w/repo", "cache")).toBe(false);
  });
});

describe("package stores are skipped only inside node_modules and the cache roots", () => {
  // MUTANT R1: the store rules apply in every folder of the workspace (the reviewer's look-alike repro, plus a committed yarn 2+ cache and a repository .pnpm-store).
  it.each(["hot-only", "secrets"] as const)("%s: look-alike folders in the repository are read", async (mode) => {
    for (const path of ["repo/public/v1/files/env.js", "repo/src/api/v2/files/config.json", "repo/.yarn/cache/pkg.zip", "repo/.pnpm-store/v3/x", "repo/vendor/_cacache/content-v2/blob", "repo/.yarn-tarball.tgz", "repo/yarn-berry/cache/x"]) {
      const root = await workspace();
      await put(join(root, path), `x${TOKEN}`);
      expect(await scanner(undefined, mode).run(root), path).toBe(true);
    }
  });

  // MUTANT R2: a cache root is not recognised (a store under .agentx-cache or .agentx-pkgcache is read and counted).
  it("stores in the cache roots are still skipped", async () => {
    for (const path of [".agentx-pkgcache/npm/_cacache/content-v2/a", ".agentx-cache/xdg-data/pnpm/store/v3/files/a", ".agentx-cache/yarn-berry/cache/a"]) {
      const root = await workspace();
      await put(join(root, path), `x${TOKEN}`);
      expect(await scanner(undefined, "hot-only").run(root), path).toBe(false);
    }
  });

  // MUTANT R4: store rules do not apply inside node_modules (a hot-named file inside a store there is read), or apply by name alone inside the cache roots.
  it("inside node_modules a store is skipped, even a hot-named file in it; a look-alike name inside a cache root is read", async () => {
    const root = await workspace();
    await put(join(root, "repo/node_modules/.pnpm-store/v3/files/package.json"), `x${TOKEN}`);
    expect(await scanner(undefined, "hot-only").run(root)).toBe(false);
    for (const path of [".agentx-pkgcache/other/content-v2/a", ".agentx-cache/project/v1/files/a", ".agentx-pkgcache/mine/cache/a"]) {
      const other = await workspace();
      await put(join(other, path), `x${TOKEN}`);
      expect(await scanner(undefined, "hot-only").run(other), path).toBe(true);
    }
  });

  // MUTANT R3: a sibling that merely starts with a cache root's name counts as inside it.
  it("a folder that only starts with a cache root's name is not a cache root", async () => {
    const root = await workspace();
    await put(join(root, ".agentx-pkgcache-copy/npm/_cacache/content-v2/a"), `x${TOKEN}`);
    expect(await scanner(undefined, "hot-only").run(root)).toBe(true);
  });
});

describe("a leak is still found", () => {
  // MUTANT L1: the workspace scan outside package areas changed.
  it.each([
    ["a file in the repository working tree", "repo/src/config.ts", `export const t = "${TOKEN}";`],
    ["a .env at the repository root", "repo/.env", `NPM_TOKEN=${TOKEN}`],
    ["a .env.local at the workspace root", ".env.local", `NPM_TOKEN=${TOKEN}`],
    ["an .npmrc outside node_modules", "repo/.npmrc", `//npm.pkg.github.com/:_authToken=${TOKEN}\n`],
    ["a .yarnrc outside node_modules", "repo/sub/.yarnrc", `"//registry.yarnpkg.com/:_authToken" "${TOKEN}"\n`],
    ["a lockfile resolved URL (yarn 1)", "repo/yarn.lock", `dep@^1.0.0:\n  resolved "https://npm.pkg.github.com/download/@x/dep/1.0.0/abc#hash?token=${TOKEN}"\n`],
    ["yarn-error.log", "repo/yarn-error.log", `Trace: 401 with ${TOKEN}`],
    ["npm's cache index", ".agentx-pkgcache/npm/_cacache/index-v5/ab/cd/entry", `{"key":"https://u:${TOKEN}@npm.pkg.github.com/x"}`],
    ["an npm log in the package cache", ".agentx-pkgcache/npm/_logs/2026-12-03T16_29_00_000Z-debug-0.log", `auth ${TOKEN}`],
    ["a package cache config file", ".agentx-pkgcache/yarn1/.yarnrc", TOKEN],
  ])("outside package areas: %s", async (_name, path, text) => {
    const root = await workspace();
    await fill(root, "repo/node_modules/big", 20, 1_000);
    await put(join(root, path), text, true);
    expect(await scanner().run(root)).toBe(true);
  });

  // MUTANT L2: a hot file is not read inside node_modules (each name through the same walk), or only when recent.
  it.each([
    ["a yarn 1 lockfile resolved URL", "repo/node_modules/dep/yarn.lock", `resolved "https://npm.pkg.github.com/x/-/x-1.0.0.tgz?token=${TOKEN}"`],
    ["package.json", "repo/node_modules/dep/package.json", `{"_resolved":"https://x:${TOKEN}@npm.pkg.github.com/@x/dep/-/dep-1.0.0.tgz"}`],
    ["package-lock.json", "repo/node_modules/dep/package-lock.json", `{"resolved":"https://u:${TOKEN}@host/x.tgz"}`],
    ["npm-shrinkwrap.json", "repo/node_modules/dep/npm-shrinkwrap.json", TOKEN],
    ["pnpm-lock.yaml", "repo/node_modules/dep/pnpm-lock.yaml", TOKEN],
    ["the npm hidden lockfile", "repo/node_modules/.package-lock.json", TOKEN],
    ["pnpm's .modules.yaml", "repo/node_modules/.modules.yaml", TOKEN],
    ["a yarn 1 cache metadata file", ".agentx-pkgcache/yarn1/v6/npm-dep-1.0.0-abc/node_modules/dep/.yarn-metadata.json", TOKEN],
    ["yarn's integrity file", "repo/node_modules/.yarn-integrity", TOKEN],
    ["an .npmrc", "repo/node_modules/dep/.npmrc", `//npm.pkg.github.com/:_authToken=${TOKEN}`],
    ["a .yarnrc", "repo/node_modules/dep/.yarnrc", TOKEN],
    ["a .yarnrc.yml", "repo/node_modules/dep/.yarnrc.yml", `npmAuthToken: ${TOKEN}\n`],
    ["a .pnpmrc", "repo/node_modules/dep/.pnpmrc", TOKEN],
    ["a .env.local", "repo/node_modules/dep/.env.local", `NPM_TOKEN=${TOKEN}`],
    ["a log", "repo/node_modules/dep/npm-debug.log", `Trace ${TOKEN}`],
    ["a log in a nested node_modules", "repo/node_modules/a/node_modules/b/build/install.LOG", `Trace ${TOKEN}`],
  ])("inside node_modules, whatever its date: %s", async (_name, path, text) => {
    const root = await workspace();
    await put(join(root, path), text, true);
    expect(await scanner().run(root)).toBe(true);
  });

  // The accepted gap, pinned so a change to it is deliberate.
  it("NOT caught, by design: a non-hot file inside node_modules (a script that writes the token on purpose)", async () => {
    const root = await workspace();
    await put(join(root, "repo/node_modules/dep/generated/settings"), `x${TOKEN}`);
    expect(await scanner().run(root)).toBe(false);
  });

  // MUTANT L3: only the first match of a hot name per folder, or the hard-link rule hides a copy.
  it("a hot file that is a hard link to a file also in the workspace is found", async () => {
    const root = await workspace();
    await put(join(root, "a/settings.txt"), `x${TOKEN}`);
    await mkdir(join(root, "repo/node_modules/dep"), { recursive: true });
    await link(join(root, "a/settings.txt"), join(root, "repo/node_modules/dep/.env"));
    expect(await scanner().run(root)).toBe(true);
  });
});

describe("only files changed since the session opened are read again", () => {
  // MUTANT C1: a hot file is read whatever its inode time.
  it("a hot file whose inode did not change since `changedSinceMs` is not read, in or out of node_modules", async () => {
    const root = await workspace();
    await put(join(root, "repo/node_modules/dep/package.json"), TOKEN);
    await put(join(root, "repo/.npmrc"), TOKEN);
    const later = Date.now() + 60_000;
    expect(await workspaceHoldsToken({ rootPath: root, skip: [], secrets: [TOKEN], issued: [], changedSinceMs: later, packageAreas: "hot-only", log: () => undefined })).toBe(false);
    expect(await workspaceHoldsToken({ rootPath: root, skip: [], secrets: [TOKEN], issued: [], changedSinceMs: 0, packageAreas: "hot-only", log: () => undefined })).toBe(true);
  });
});

describe("a scan that cannot finish still fails closed, and says which area", () => {
  // MUTANT F1: the workspace byte limit is not applied.
  it("outside package areas the byte limit still applies", async () => {
    const root = await workspace();
    await fill(root, "repo/dist", 5, 30_000);
    const { run, logged } = scanner({ bytes: 100_000 });
    await expect(run(root)).rejects.toBeInstanceOf(RegistryTokenLeakError);
    expect(logged).toMatchObject([{ event: "registry.scan_unfinished", reason: "bytes", area: "workspace" }]);
  });

  // MUTANT F2: the file count limit is not applied.
  it("outside package areas the file limit still applies", async () => {
    const root = await workspace();
    await fill(root, "repo/src", 5, 10);
    const { run, logged } = scanner({ files: 3 });
    await expect(run(root)).rejects.toBeInstanceOf(RegistryTokenLeakError);
    expect(logged).toMatchObject([{ event: "registry.scan_unfinished", reason: "files", area: "workspace" }]);
  });

  // Owner, 2026-12-06: the stop carries what the check had covered, so the person's note and the activity record can say it (counts only: never a path).
  it("the error carries the reason code, the area, what was covered and what the check covers in all, and the log says the same", async () => {
    const root = await workspace();
    await fill(root, "repo/src", 5, 10);
    const { run, logged } = scanner({ files: 3 });
    const error = await run(root).then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(RegistryTokenLeakError);
    expect((error as RegistryTokenLeakError).skip).toEqual({ reason: "scan_files", area: "workspace", files: 4, bytes: 30, seconds: 0, limitFiles: 3, limitSeconds: 180 });
    expect(logged).toEqual([{ event: "registry.scan_unfinished", reason: "files", area: "workspace", files: 4, bytes: 30, seconds: 0, limitFiles: 3, limitSeconds: 180, packageAreas: "hot-only" }]);
    expect(JSON.stringify(logged) + JSON.stringify((error as RegistryTokenLeakError).skip)).not.toContain("file-");
  });

  it("a scan that runs out of time says so (scan_time), with the files it had counted", async () => {
    const root = await workspace();
    await fill(root, "repo/src", 2, 10);
    const { run } = scanner({ milliseconds: -1 });
    const error = await run(root).then(() => undefined, (caught: unknown) => caught);
    expect((error as RegistryTokenLeakError).skip).toMatchObject({ reason: "scan_time", area: "workspace", files: 0, limitSeconds: 0 });
  });

  it("a found token is a stop the preparation may go on after (its own code); a leak error made without a reason is not", () => {
    expect(tokenFoundError().skip).toEqual({ reason: "token_found" });
    expect(historyChangedError().skip).toEqual({ reason: "history_changed" });
    expect(new RegistryTokenLeakError("Rovara could not remove the package registry config").skip).toBeUndefined();
  });

  // MUTANT F3: the hot files' total limit is not applied.
  it("hot files over their own total limit are an unfinished scan", async () => {
    const root = await workspace();
    for (let index = 0; index < 5; index += 1) await put(join(root, "repo/node_modules", `p${String(index)}`, "package.json"), Buffer.alloc(30_000, 97));
    const { run, logged } = scanner({ packageBytes: 100_000 });
    await expect(run(root)).rejects.toBeInstanceOf(RegistryTokenLeakError);
    expect(logged).toMatchObject([{ event: "registry.scan_unfinished", reason: "bytes", area: "packages" }]);
  });

  // MUTANT F4: the hot files' per-file limit is not applied.
  it("one hot file over the per-file limit is an unfinished scan", async () => {
    const root = await workspace();
    await put(join(root, "repo/node_modules/dep/package.json"), Buffer.alloc(50_000, 97));
    const { run, logged } = scanner({ packageFileBytes: 10_000 });
    await expect(run(root)).rejects.toBeInstanceOf(RegistryTokenLeakError);
    expect(logged).toMatchObject([{ event: "registry.scan_unfinished", reason: "file_size", area: "packages" }]);
  });

  // MUTANT F5: hot files count against the workspace limits.
  it("hot files do not use the workspace file or byte budget", async () => {
    const root = await workspace();
    for (let index = 0; index < 10; index += 1) await put(join(root, "repo/node_modules", `p${String(index)}`, "package.json"), Buffer.alloc(1_000, 97));
    const { run } = scanner({ files: 1, bytes: 1 });
    expect(await run(root)).toBe(false);
  });
});

describe("hard links are counted once per area, whatever order the walk meets them", () => {
  // MUTANT H1: one shared set of inodes (the first path met decides the budget), or no set at all.
  it.each([["workspace path first", "a", "z"], ["node_modules path first", "z", "a"]])("%s", async (_name, workspaceFolder, packagesFolder) => {
    const root = await workspace();
    await put(join(root, workspaceFolder, "data.txt"), Buffer.alloc(1_000, 97));
    await mkdir(join(root, packagesFolder, "node_modules/dep"), { recursive: true });
    await link(join(root, workspaceFolder, "data.txt"), join(root, packagesFolder, "node_modules/dep/.env"));
    // Exactly one file and 1000 bytes in each area: the same either way round.
    const { run } = scanner({ files: 1, bytes: 1_000, packageBytes: 1_000 });
    expect(await run(root)).toBe(false);
    // A second hard link in the same area is not counted again.
    await link(join(root, workspaceFolder, "data.txt"), join(root, workspaceFolder, "again.txt"));
    await link(join(root, packagesFolder, "node_modules/dep/.env"), join(root, packagesFolder, "node_modules/dep/.npmrc"));
    expect(await run(root)).toBe(false);
    // A different file does count.
    await put(join(root, workspaceFolder, "other.txt"), Buffer.alloc(1_000, 98));
    await expect(run(root)).rejects.toBeInstanceOf(RegistryTokenLeakError);
  });
});

describe("the mode switch: full (the default), hot-only (registry tokens), secrets (project secrets)", () => {
  // MUTANT O1: hot-only is the default, or the mode is ignored and every caller is narrowed.
  it("a value in node_modules/.cache/x: found in full and secrets mode, not in hot-only; no option means full", async () => {
    const root = await workspace();
    await put(join(root, "repo/node_modules/.cache/x"), `cached ${TOKEN} end`);
    expect(await scanner(undefined, "full").run(root)).toBe(true);
    expect(await scanner(undefined, "default").run(root)).toBe(true);
    expect(await scanner(undefined, "secrets").run(root)).toBe(true);
    expect(await scanner(undefined, "hot-only").run(root)).toBe(false);
  });

  // MUTANT O2: full mode skips package-store content or counts the narrow budgets.
  it("full mode reads package-store content and counts node_modules files against the workspace limits", async () => {
    const root = await workspace();
    await put(join(root, ".agentx-pkgcache/npm/_cacache/content-v2/sha512/ab/blob"), `x${TOKEN}`);
    expect(await scanner(undefined, "full").run(root)).toBe(true);
    expect(await scanner(undefined, "hot-only").run(root)).toBe(false);
    expect(await scanner(undefined, "secrets").run(root)).toBe(false);
    const big = await workspace();
    await fill(big, "repo/node_modules/big", 5, 30_000);
    const { run, logged } = scanner({ bytes: 100_000 }, "full");
    await expect(run(big)).rejects.toBeInstanceOf(RegistryTokenLeakError);
    expect(logged).toMatchObject([{ event: "registry.scan_unfinished", reason: "bytes", area: "workspace" }]);
    expect(await scanner({ bytes: 100_000 }, "hot-only").run(big)).toBe(false);
    expect(await scanner({ bytes: 100_000 }, "secrets").run(big)).toBe(false);
  });

  // MUTANT O3: a caller does not pass its mode (registry-token callers keep the full read; the project-secrets scan is narrowed to hot-only or left full).
  it("each caller asks for its own mode", async () => {
    const { readFile } = await import("node:fs/promises");
    const source = async (file: string) => readFile(join(import.meta.dirname, "../..", file), "utf8");
    for (const file of ["packages/worker/src/registry-config.ts", "packages/worker/src/private-install.ts"]) expect(await source(file)).toMatch(/workspaceHoldsToken\(\{.*packageAreas: "hot-only"/);
    expect(await source("packages/worker/src/project-secrets.ts")).toMatch(/workspaceHoldsToken\(\{.*packageAreas: "secrets"/);
  });

  it("nextArea: node_modules starts the packages area, a .cache inside it the cache area (secrets only), full never leaves the workspace", () => {
    expect(nextArea("hot-only", "workspace", "node_modules")).toBe("packages");
    expect(nextArea("secrets", "workspace", "node_modules")).toBe("packages");
    expect(nextArea("full", "workspace", "node_modules")).toBe("workspace");
    expect(nextArea("secrets", "workspace", ".cache")).toBe("workspace");
    expect(nextArea("secrets", "packages", ".cache")).toBe("cache");
    expect(nextArea("hot-only", "packages", ".cache")).toBe("packages");
    expect(nextArea("secrets", "cache", "node_modules")).toBe("cache");
    expect(nextArea("secrets", "cache", "deeper")).toBe("cache");
  });
});

describe("secrets mode: hot files plus node_modules/.cache, read fully", () => {
  // MUTANT S1: .cache is not read in secrets mode (or only at the top of node_modules).
  it.each([
    ["node_modules/.cache/x", "repo/node_modules/.cache/x"],
    ["a deep file of a bundler cache", "repo/node_modules/.cache/webpack/default-development/0.pack"],
    ["a .cache of a nested node_modules", "repo/node_modules/a/node_modules/.cache/babel-loader/entry.json"],
    ["a .cache inside a package folder", "repo/node_modules/dep/.cache/entry"],
    ["a compiled-looking name in the cache", "repo/node_modules/.cache/terser/blob.node"],
  ])("finds a project secret in %s, whatever its date", async (_name, path) => {
    const root = await workspace();
    await put(join(root, path), `inlined ${TOKEN} here`, true);
    expect(await scanner(undefined, "secrets").run(root)).toBe(true);
  });

  // MUTANT S2: secrets mode reads every package file (the old behaviour).
  it("NOT read, by design: a project secret in a non-hot package file outside a .cache folder", async () => {
    const root = await workspace();
    await put(join(root, "repo/node_modules/dep/generated/settings"), `x${TOKEN}`);
    await put(join(root, "repo/node_modules/.bin/tool"), `x${TOKEN}`);
    await put(join(root, "repo/node_modules/dep/cache/entry"), `x${TOKEN}`);
    expect(await scanner(undefined, "secrets").run(root)).toBe(false);
  });

  // MUTANT S3: secrets mode drops the hot files.
  it("hot files inside node_modules are still read, whatever their date", async () => {
    const root = await workspace();
    await put(join(root, "repo/node_modules/dep/package.json"), `{"x":"${TOKEN}"}`, true);
    expect(await scanner(undefined, "secrets").run(root)).toBe(true);
    const other = await workspace();
    await put(join(other, "repo/node_modules/dep/.env.local"), TOKEN, true);
    expect(await scanner(undefined, "secrets").run(other)).toBe(true);
  });

  // MUTANT S4: a .cache folder outside node_modules is treated as a cache area (its own budget) instead of the workspace.
  it("a .cache folder outside node_modules is ordinary workspace: workspace limits apply", async () => {
    const root = await workspace();
    await fill(root, "repo/.cache/x", 5, 30_000);
    const { run, logged } = scanner({ bytes: 100_000, cacheBytes: 1_000_000 }, "secrets");
    await expect(run(root)).rejects.toBeInstanceOf(RegistryTokenLeakError);
    expect(logged).toMatchObject([{ event: "registry.scan_unfinished", reason: "bytes", area: "workspace" }]);
  });

  // MUTANT S5: the cache's total limit is not applied, or it uses the workspace budget.
  it("the cache has its own total limit, and does not use the workspace or packages budget", async () => {
    const root = await workspace();
    await fill(root, "repo/node_modules/.cache/x", 5, 30_000);
    const { run, logged } = scanner({ cacheBytes: 100_000 }, "secrets");
    await expect(run(root)).rejects.toBeInstanceOf(RegistryTokenLeakError);
    expect(logged).toMatchObject([{ event: "registry.scan_unfinished", reason: "bytes", area: "cache" }]);
    expect(await scanner({ files: 1, bytes: 1, packageBytes: 1 }, "secrets").run(root)).toBe(false);
  });

  // MUTANT S6: the cache's per-file limit is not applied.
  it("one cache file over the per-file limit is an unfinished scan", async () => {
    const root = await workspace();
    await put(join(root, "repo/node_modules/.cache/big"), Buffer.alloc(50_000, 97));
    const { run, logged } = scanner({ cacheFileBytes: 10_000 }, "secrets");
    await expect(run(root)).rejects.toBeInstanceOf(RegistryTokenLeakError);
    expect(logged).toMatchObject([{ event: "registry.scan_unfinished", reason: "file_size", area: "cache" }]);
  });

  // MUTANT S7: package-store content is entered in secrets mode, or the cache area is read only above the ctime line.
  it("a package store is skipped and a cache file unchanged since the session opened is not read", async () => {
    const root = await workspace();
    await put(join(root, ".agentx-cache/yarn-berry/cache/pkg.zip"), `x${TOKEN}`);
    await put(join(root, "repo/node_modules/.cache/x"), `x${TOKEN}`);
    expect(await scanner(undefined, "secrets").run(root)).toBe(true);
    const later = Date.now() + 60_000;
    expect(await workspaceHoldsToken({ rootPath: root, skip: [], secrets: [TOKEN], issued: [], changedSinceMs: later, packageAreas: "secrets", log: () => undefined })).toBe(false);
    await rm(join(root, "repo"), { recursive: true });
    expect(await scanner(undefined, "secrets").run(root)).toBe(false);
  });

  // MUTANT S8: a hard link between the cache and the workspace is charged to one budget by walk order.
  it.each([["workspace path first", "a", "z"], ["cache path first", "z", "a"]])("hard links between the workspace and the cache: %s", async (_name, workspaceFolder, cacheFolder) => {
    const root = await workspace();
    await put(join(root, workspaceFolder, "data.txt"), Buffer.alloc(1_000, 97));
    await mkdir(join(root, cacheFolder, "node_modules/.cache"), { recursive: true });
    await link(join(root, workspaceFolder, "data.txt"), join(root, cacheFolder, "node_modules/.cache/data"));
    expect(await scanner({ files: 1, bytes: 1_000, cacheBytes: 1_000 }, "secrets").run(root)).toBe(false);
  });
});

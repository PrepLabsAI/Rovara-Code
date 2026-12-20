import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RUNTIME_INSTALL_MANIFEST_MAX_BYTES, RUNTIME_INSTALL_MANIFEST_MAX_ENTRIES, RuntimeInstallManifestSchema, canonicalJson } from "../../packages/contracts/src/index.js";
import { createHash } from "node:crypto";

// The host profile fixes the installed root; a test points it at a temporary tree with the same layout.
const host = vi.hoisted(() => ({ root: "" }));
vi.mock("../../packages/verifier/src/container-envelope.js", () => ({ containedRuntimeProfileForHost: () => ({ installedRuntimeRoot: host.root }) }));
const { observeInstalledRuntimeManifestForHost } = await import("../../packages/verifier/src/installed-runtime-manifest.js");

const TREES = ["packages/code-api/dist", "packages/contracts/dist", "packages/verifier/dist", "packages/verifier/assets", "packages/worker/dist", "node_modules/e2e"] as const;
let scratchRoot = "";
beforeEach(async () => {
  scratchRoot = await realpath(await mkdtemp(join(tmpdir(), "installed-manifest-")));
  host.root = scratchRoot;
  await writeFile(join(scratchRoot, "package-lock.json"), "{}");
  for (const tree of TREES) await mkdir(join(scratchRoot, tree), { recursive: true });
});
afterEach(async () => { await rm(scratchRoot, { recursive: true, force: true }); });

/** `count` small files, spread over folders of 100 so no folder is huge, in one fixed tree. */
async function fill(tree: (typeof TREES)[number], count: number): Promise<void> {
  const folders = Math.ceil(count / 100);
  for (let folder = 0; folder < folders; folder += 1) {
    const directory = join(scratchRoot, tree, `d${folder}`);
    await mkdir(directory, { recursive: true });
    await Promise.all(Array.from({ length: Math.min(100, count - folder * 100) }, (_, index) => writeFile(join(directory, `f${index}.js`), `${tree}:${folder}:${index}`)));
  }
}
const observe = (limits?: { maxEntries: number; maxBytes: number }) => observeInstalledRuntimeManifestForHost("linux", "x64", limits);

describe("the installed runtime manifest of the web/API qualification", () => {
  it("takes a tree of more than 4096 files (the installed tree grew past that) and the contract's schema accepts what it took", async () => {
    await fill("packages/contracts/dist", 2_500);
    await fill("packages/worker/dist", 2_100);
    await fill("packages/verifier/dist", 10);
    await fill("packages/verifier/assets", 5);
    const manifest = await observe();
    expect(manifest.entries.length).toBe(1 + 2_500 + 2_100 + 10 + 5);
    expect(manifest.entries.length).toBeGreaterThan(4_096);
    expect(manifest.entries.map((entry) => entry.path)).toEqual([...manifest.entries.map((entry) => entry.path)].sort((a, b) => a.localeCompare(b)));
    // The same bounds are the proposal's: what the walk accepts is what the proposal's manifest schema accepts.
    expect(RuntimeInstallManifestSchema.safeParse(manifest).success).toBe(true);
  });

  it("refuses a tree over the entry bound, naming the bound and the fixed tree it was reading, never a path", async () => {
    await fill("packages/verifier/dist", 1);
    await fill("packages/verifier/assets", 1);
    await fill("node_modules/e2e", RUNTIME_INSTALL_MANIFEST_MAX_ENTRIES);
    const error = await observe().then(() => undefined, (cause: unknown) => cause as Error);
    expect(error?.message).toBe(`installed runtime manifest exceeds its limit of ${RUNTIME_INSTALL_MANIFEST_MAX_ENTRIES} files while reading node_modules.e2e`);
    expect(error?.message).not.toContain(scratchRoot);
  });

  it("holds exactly the bound and refuses one more, by count and by bytes", async () => {
    await fill("packages/verifier/dist", 3);
    await fill("packages/verifier/assets", 2);
    const total = 1 + 3 + 2;
    // The walk counts the bytes the way the contract's schema measures them, the entries as one canonical JSON array, so the two agree at the exact bound.
    const sizeOf = Buffer.byteLength(canonicalJson((await observe()).entries));
    await expect(observe({ maxEntries: total, maxBytes: sizeOf })).resolves.toBeDefined();
    await expect(observe({ maxEntries: total - 1, maxBytes: sizeOf })).rejects.toThrow(`exceeds its limit of ${total - 1} files`);
    await expect(observe({ maxEntries: total, maxBytes: sizeOf - 1 })).rejects.toThrow(`exceeds its limit of ${sizeOf - 1} bytes`);
  });

  it("stops hashing at the bound instead of reading the rest of the tree", async () => {
    await fill("packages/contracts/dist", 50);
    const error = await observe({ maxEntries: 10, maxBytes: RUNTIME_INSTALL_MANIFEST_MAX_BYTES }).then(() => undefined, (cause: unknown) => cause as Error);
    expect(error?.message).toBe("installed runtime manifest exceeds its limit of 10 files while reading packages.contracts.dist");
  });
});

describe("the manifest bound the proposal carries", () => {
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  const manifestOf = (entries: { path: string; sha256: string }[]) => {
    const sorted = [...entries].sort((left, right) => left.path.localeCompare(right.path));
    return { schemaVersion: "installed-runtime-manifest/v1" as const, entries: sorted, sha256: sha(canonicalJson({ schemaVersion: "installed-runtime-manifest/v1", entries: sorted })) };
  };
  const base = [{ path: "packages/verifier/dist/a.js", sha256: sha("a") }, { path: "packages/verifier/assets/a.json", sha256: sha("b") }];
  const many = (count: number, pathOf: (index: number) => string) => Array.from({ length: count }, (_, index) => ({ path: pathOf(index), sha256: sha(String(index)) }));

  it("takes 5,000 entries, where it took at most 4,096 before", () => {
    expect(RuntimeInstallManifestSchema.safeParse(manifestOf([...base, ...many(5_000, (index) => `packages/worker/dist/f${index}.js`)])).success).toBe(true);
  });

  it("refuses more entries than the bound", () => {
    const result = RuntimeInstallManifestSchema.safeParse(manifestOf([...base, ...many(RUNTIME_INSTALL_MANIFEST_MAX_ENTRIES - 1, (index) => `packages/worker/dist/f${index}.js`)]));
    expect(result.success).toBe(false);
  });

  it("refuses entries over the byte budget even when they are few, because the budget is the proposal's room", () => {
    const longPath = (index: number) => `packages/worker/dist/${"d".repeat(400)}/${String(index).padStart(6, "0")}.js`;
    const count = Math.ceil(RUNTIME_INSTALL_MANIFEST_MAX_BYTES / 500);
    expect(count).toBeLessThan(RUNTIME_INSTALL_MANIFEST_MAX_ENTRIES);
    const result = RuntimeInstallManifestSchema.safeParse(manifestOf([...base, ...many(count, longPath)]));
    expect(result.success).toBe(false);
    expect(result.success ? "" : result.error.issues.map((issue) => issue.message).join(" ")).toContain("byte budget");
    // Under the budget the same shape is fine.
    expect(RuntimeInstallManifestSchema.safeParse(manifestOf([...base, ...many(count / 2, longPath)])).success).toBe(true);
  });

  it("keeps the budget inside what the proposal can hold, with room left for the probes", () => {
    expect(RUNTIME_INSTALL_MANIFEST_MAX_BYTES * 2).toBeLessThan(5 * 1024 * 1024);
    // The count guard is no tighter than the byte budget at the installed tree's average entry (134 bytes).
    expect(RUNTIME_INSTALL_MANIFEST_MAX_ENTRIES * 134).toBeGreaterThanOrEqual(RUNTIME_INSTALL_MANIFEST_MAX_BYTES);
  });
});

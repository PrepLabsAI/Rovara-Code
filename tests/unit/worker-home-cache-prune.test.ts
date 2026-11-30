// HOME-CACHES review S-5: the cache is dropped whole when it is over a size or the volume is nearly full, and never otherwise.
import { link, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { pruneHomeCache } from "../../packages/worker/src/home-cache-prune.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
const workspace = async (bytes: number): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "prune-"));
  roots.push(root);
  await mkdir(join(root, ".agentx-cache", "go"), { recursive: true });
  await writeFile(join(root, ".agentx-cache", "go", "mod.zip"), "x".repeat(bytes));
  await mkdir(join(root, "repo"), { recursive: true });
  await writeFile(join(root, "repo", "keep.txt"), "code");
  return root;
};
const plenty = async (): Promise<number> => 100 * 1024 ** 3;

describe("pruneHomeCache", () => {
  it("leaves a small cache on a roomy volume alone, and a workspace with no cache", async () => {
    const root = await workspace(1000);
    expect(await pruneHomeCache(root, { maxBytes: 5000, freeBytes: plenty, log: () => undefined })).toBeUndefined();
    expect(await readdir(join(root, ".agentx-cache"))).toEqual(["go"]);
    const bare = await mkdtemp(join(tmpdir(), "prune-bare-"));
    roots.push(bare);
    expect(await pruneHomeCache(bare, { freeBytes: plenty })).toBeUndefined();
  });

  it("drops the whole cache over the size limit, logs a fixed event, and touches nothing else", async () => {
    const root = await workspace(6000);
    const events: Array<Record<string, unknown>> = [];
    expect(await pruneHomeCache(root, { maxBytes: 5000, freeBytes: plenty, log: (event) => events.push(event) })).toBe("size");
    expect(events).toEqual([{ event: "home-cache.pruned", reason: "size" }]);
    expect(await readdir(root)).toEqual(["repo"]);
  });

  it("drops it when the volume has too little free space, even if the cache is small", async () => {
    const root = await workspace(10);
    expect(await pruneHomeCache(root, { maxBytes: 5000, minFreeBytes: 4096, freeBytes: async () => 100, log: () => undefined })).toBe("disk");
    expect(await readdir(root)).toEqual(["repo"]);
  });

  it("counts a hard-linked file once", async () => {
    const root = await workspace(3000);
    await link(join(root, ".agentx-cache", "go", "mod.zip"), join(root, ".agentx-cache", "go", "mod2.zip"));
    expect(await pruneHomeCache(root, { maxBytes: 5000, freeBytes: plenty, log: () => undefined })).toBeUndefined();
  });
});

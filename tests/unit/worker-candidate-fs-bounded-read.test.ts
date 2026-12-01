// PR-SYNC-3 (review nit): `readFileIn` caps the READ, not only the size it saw first: a file that grows after its size was looked at (a process still running beside the worker) is refused once it passes the limit.
import type * as FsPromises from "node:fs/promises";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// The size the descriptor reports can be set per test: a file that was small when stat looked at it and grew after.
const lie = vi.hoisted(() => ({ size: undefined as number | undefined }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof FsPromises>();
  return {
    ...real,
    open: async (...args: Parameters<typeof real.open>) => {
      const handle = await real.open(...args);
      return new Proxy(handle, {
        get(target, property) {
          if (property === "stat") return async () => { const stats = await target.stat(); return lie.size === undefined ? stats : Object.assign(Object.create(Object.getPrototypeOf(stats) as object | null) as object, stats, { size: lie.size }); };
          const value = Reflect.get(target, property) as unknown;
          return typeof value === "function" ? (value as (...inner: unknown[]) => unknown).bind(target) : value;
        },
      });
    },
  };
});

const { openDirectory, readFileIn } = await import("../../packages/worker/src/candidate-fs.js");

const directories: string[] = [];
afterEach(async () => { lie.size = undefined; await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

async function held(content: string) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "agentx-bounded-read-")));
  directories.push(root);
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "f.lock"), content, "utf8");
  return openDirectory(root);
}

describe("readFileIn", () => {
  it("reads a file within the limit, whole, and the empty file", async () => {
    const directory = await held("x".repeat(100));
    expect((await readFileIn(directory, "f.lock", 100))?.length).toBe(100);
    await directory.close();
    const empty = await held("");
    expect((await readFileIn(empty, "f.lock", 100))?.length).toBe(0);
    await empty.close();
  });
  it("refuses a file whose size is over the limit when it is looked at", async () => {
    const directory = await held("x".repeat(101));
    await expect(readFileIn(directory, "f.lock", 100)).rejects.toThrow();
    await directory.close();
  });
  it("refuses a file that grew after its size was looked at: it is not read past the limit (fails safe)", async () => {
    const directory = await held("x".repeat(5000));
    lie.size = 10; // stat says 10 bytes; the descriptor then yields 5000
    await expect(readFileIn(directory, "f.lock", 1000)).rejects.toThrow();
    await directory.close();
  });
});

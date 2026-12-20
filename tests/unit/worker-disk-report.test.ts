// PH-D: a failed dependency prefetch says how much disk was free (beta 2026-12-17, HO-01: the cause of "cannot repack to clean up" is unproven, and the machine has no disk metric).
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { containerPrefetch } from "../../packages/worker/src/dependency-prefetch.js";
import type { DependencyPlan } from "../../packages/worker/src/dependency-store.js";
import { diskFreeLine, folderMegabytes, prefetchDiskNote, prefetchDiskTargets, probeDisk, type DiskReading } from "../../packages/worker/src/disk-report.js";
import type { TaskSandbox } from "../../packages/worker/src/task-sandbox.js";

const GIB = 1024 ** 3;
const folders: string[] = [];
afterEach(async () => { await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true }))); });
const reading = (device: number, freeGiB: number, totalGiB: number): DiskReading => ({ device, free: freeGiB * GIB, total: totalGiB * GIB });

describe("diskFreeLine", () => {
  it("is one entry per volume: the workspace, Docker's data root and the scratch folder on one volume read as one", async () => {
    const volumes: Record<string, DiskReading> = { "/mnt/workspace": reading(1, 1.2, 20), "/mnt/workspace/.docker": reading(1, 1.2, 20), "/tmp/p": reading(2, 14, 30) };
    const line = await diskFreeLine(prefetchDiskTargets({ scratch: "/tmp/p", environment: {} }), async (path) => volumes[path]);
    expect(line).toBe("disk free: workspace+docker 1.2 of 20.0 GiB, scratch 14.0 of 30.0 GiB");
  });

  it("names the store too when it is given, leaves out what cannot be read, and never throws", async () => {
    const targets = prefetchDiskTargets({ scratch: "/s", storeRoot: "/store", environment: { AGENTX_WORKSPACE_ROOT: "/w" } });
    expect(targets.map((target) => target.path)).toEqual(["/w", "/w/.docker", "/s", "/store"]);
    const line = await diskFreeLine(targets, async (path) => { if (path === "/w/.docker") return undefined; if (path === "/s") throw new Error("boom"); return reading(path === "/w" ? 1 : 3, 5, 20); });
    expect(line).toBe("disk free: workspace 5.0 of 20.0 GiB, store 5.0 of 20.0 GiB");
    expect(await diskFreeLine(targets, async () => undefined)).toBe("disk free: not readable");
  });

  it("reads this machine's own file system (statfs), and never puts a path in the words", async () => {
    const folder = await mkdtemp(join(tmpdir(), "disk-line-"));
    folders.push(folder);
    const real = await probeDisk(folder);
    expect(real?.total).toBeGreaterThan(0);
    const line = await diskFreeLine([{ label: "scratch", path: folder }]);
    expect(line).toMatch(/^disk free: scratch \d+\.\d of \d+\.\d GiB$/u);
    expect(line).not.toContain(folder);
    expect(await probeDisk(join(folder, "missing"))).toBeUndefined();
  });

  it("measures a folder in MB, and is undefined for one that is not there", async () => {
    const folder = await mkdtemp(join(tmpdir(), "disk-du-"));
    folders.push(folder);
    await writeFile(join(folder, "big"), Buffer.alloc(3 * 1024 * 1024, 1));
    expect(await folderMegabytes(folder)).toBeGreaterThanOrEqual(3);
    expect(await folderMegabytes(join(folder, "missing"))).toBeUndefined();
  });

  it("the note adds the download cache's size when it is known", async () => {
    const probe = async (): Promise<DiskReading> => reading(1, 0.4, 20);
    expect(await prefetchDiskNote({ scratch: "/s", cacheFolder: "/c", environment: {}, probe, cacheMegabytes: async () => 554 })).toBe("disk free: workspace+docker+scratch 0.4 of 20.0 GiB, download cache 554 MB");
    expect(await prefetchDiskNote({ scratch: "/s", cacheFolder: "/c", environment: {}, probe, cacheMegabytes: async () => undefined })).toBe("disk free: workspace+docker+scratch 0.4 of 20.0 GiB");
  });
});

const PLAN = { prefetch: [{ executable: "bash", args: ["-c", "composer install"] }], words: "PHP packages" } as unknown as DependencyPlan;

describe("containerPrefetch's failure reason carries the disk line (PH-D)", () => {
  async function ports(result: { exitCode: number; stdout: string; stderr: string; timedOut?: boolean } | Error, seen: { scratchStillThere?: boolean; cacheFolder?: string } = {}) {
    const base = await mkdtemp(join(tmpdir(), "prefetch-disk-"));
    folders.push(base);
    const side = join(base, "side");
    await mkdir(side);
    await writeFile(join(side, "composer.json"), "{}");
    const sandbox = { runCommand: async () => { if (result instanceof Error) throw result; return { timedOut: false, ...result }; }, dispose: async () => undefined } as unknown as TaskSandbox;
    return {
      sideRoot: side,
      scratch: async (prefix: string) => mkdtemp(join(base, prefix)),
      newSandbox: () => sandbox,
      storeRoot: "/store",
      // The note is made while the scratch folder still exists (before the cleanup frees it).
      diskNote: async (input: { scratch: string; cacheFolder: string; storeRoot?: string | undefined }) => {
        seen.scratchStillThere = await stat(input.scratch).then(() => true, () => false);
        seen.cacheFolder = input.cacheFolder;
        return `disk free: workspace+docker 0.3 of 20.0 GiB (store ${input.storeRoot ?? "none"})`;
      },
    };
  }

  it("a failed install adds the line after git's own error, from the scratch folder before it is removed", async () => {
    const seen: { scratchStillThere?: boolean; cacheFolder?: string } = {};
    const outcome = await containerPrefetch(await ports({ exitCode: 1, stdout: "", stderr: "fatal: cannot repack to clean up" }, seen)).run(PLAN, new AbortController().signal);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toContain("failed (exit 1): fatal: cannot repack to clean up");
    expect(outcome.reason).toContain("[disk free: workspace+docker 0.3 of 20.0 GiB (store /store)]");
    expect(seen.scratchStillThere).toBe(true);
    expect(seen.cacheFolder?.endsWith("/ws/.agentx-cache")).toBe(true);
  });

  it("a timeout and a prefetch that did not run carry it too", async () => {
    const timedOut = await containerPrefetch(await ports({ exitCode: 0, stdout: "", stderr: "", timedOut: true })).run(PLAN, new AbortController().signal);
    expect(timedOut.ok === false && timedOut.reason).toContain("timed out [disk free:");
    const broken = await containerPrefetch(await ports(new Error("docker went away"))).run(PLAN, new AbortController().signal);
    expect(broken.ok === false && broken.reason).toContain("did not run (docker went away) [disk free:");
  });

  it("a disk note that fails leaves the reason as it was", async () => {
    const made = await ports({ exitCode: 2, stdout: "", stderr: "error: nope" });
    const outcome = await containerPrefetch({ ...made, diskNote: async () => { throw new Error("statfs failed"); } }).run(PLAN, new AbortController().signal);
    expect(outcome.ok === false && outcome.reason).toBe("installing the PHP packages in a clean container failed (exit 2): error: nope");
  });
});

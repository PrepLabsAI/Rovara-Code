// PH-D: one short line of free disk space, written when a dependency prefetch or the task warm-up fails (beta 2026-12-17, HO-01: "cannot repack to clean up"; a full 20 GiB workspace volume is the leading but unproven cause, and the
// machine has no disk metric). A leaf module: the prefetch (dependency-prefetch.ts) makes the line, and the warm-up's log and the proof round's reason carry it.
// Numbers and fixed labels only: no path, no file name, nothing from the project, so there is nothing to redact.
import { execFile } from "node:child_process";
import { stat, statfs } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
/** The workspace volume's mount, as worker-scratch.ts names it (a test or a laptop sets AGENTX_WORKSPACE_ROOT). */
const DEFAULT_WORKSPACE_ROOT = "/mnt/workspace";

/** A filesystem the line reports: a fixed label and the path whose filesystem is read. */
export interface DiskTarget { label: string; path: string }

/** What a path's filesystem has: an id for its device (two paths on one volume are one entry), and free and total bytes. */
export interface DiskReading { device: number; free: number; total: number }
export type DiskProbe = (path: string) => Promise<DiskReading | undefined>;

export const probeDisk: DiskProbe = async (path) => {
  try {
    const [info, space] = await Promise.all([stat(path), statfs(path)]);
    return { device: info.dev, free: space.bavail * space.bsize, total: space.blocks * space.bsize };
  } catch { return undefined; }
};

const gib = (bytes: number): string => (bytes / GIB).toFixed(1);

/**
 * `disk free: workspace+docker 1.2 of 20.0 GiB, scratch 14.0 of 30.0 GiB`. Targets on one device are one entry (their labels joined with `+`), so "the workspace volume holds everything" reads at a glance. A target whose path cannot be read is
 * left out; with none readable the line says so. Never throws.
 */
export async function diskFreeLine(targets: readonly DiskTarget[], probe: DiskProbe = probeDisk): Promise<string> {
  const readings = await Promise.all(targets.map(async (target) => ({ label: target.label, reading: await probe(target.path).catch(() => undefined) })));
  const byDevice = new Map<number, { labels: string[]; reading: DiskReading }>();
  for (const { label, reading } of readings) {
    if (reading === undefined) continue;
    const entry = byDevice.get(reading.device);
    if (entry === undefined) byDevice.set(reading.device, { labels: [label], reading });
    else entry.labels.push(label);
  }
  if (byDevice.size === 0) return "disk free: not readable";
  return `disk free: ${[...byDevice.values()].map(({ labels, reading }) => `${labels.join("+")} ${gib(reading.free)} of ${gib(reading.total)} GiB`).join(", ")}`;
}

/** The size of a folder in MB (`du -sk`), or undefined when it cannot be read in 20 seconds. Best effort: it only helps to see what the failed download had written. */
export async function folderMegabytes(path: string): Promise<number | undefined> {
  try {
    const { stdout } = await run("du", ["-sk", path], { timeout: 20_000, maxBuffer: 1 << 16 });
    const kilobytes = Number.parseInt(stdout.split(/\s+/u)[0] ?? "", 10);
    return Number.isFinite(kilobytes) ? Math.round((kilobytes * 1024) / MIB) : undefined;
  } catch { return undefined; }
}

/** The filesystems a prefetch can fill: the workspace volume, Docker's data root (`<workspace>/.docker` on an EC2 worker; the same volume), the prefetch's own scratch, and the store. */
export function prefetchDiskTargets(input: { scratch: string; storeRoot?: string | undefined; environment?: NodeJS.ProcessEnv | undefined }): DiskTarget[] {
  const workspace = (input.environment ?? process.env)["AGENTX_WORKSPACE_ROOT"] || DEFAULT_WORKSPACE_ROOT;
  return [
    { label: "workspace", path: workspace },
    { label: "docker", path: join(workspace, ".docker") },
    { label: "scratch", path: input.scratch },
    ...(input.storeRoot === undefined ? [] : [{ label: "store", path: input.storeRoot }]),
  ];
}

/** The whole suffix a failed prefetch adds to its reason: the disk line and, when readable, the size of the cache folder the download had filled. */
export async function prefetchDiskNote(input: { scratch: string; cacheFolder: string; storeRoot?: string | undefined; environment?: NodeJS.ProcessEnv | undefined; probe?: DiskProbe | undefined; cacheMegabytes?: ((path: string) => Promise<number | undefined>) | undefined }): Promise<string> {
  const line = await diskFreeLine(prefetchDiskTargets(input), input.probe);
  const megabytes = await (input.cacheMegabytes ?? folderMegabytes)(input.cacheFolder).catch(() => undefined);
  return megabytes === undefined ? line : `${line}, download cache ${String(megabytes)} MB`;
}

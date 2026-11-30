// HOME-CACHES review S-5: the one size control of the sandbox's home caches (home-cache.ts). The cache lives as long as its workspace and shares the 20 GiB workspace volume with Docker's data root, so a
// workspace whose dependencies moved on for months could fill it. A preparation that is about to run its setup (online, so the cache refills) drops the whole folder when it is over a size or the volume
// is short of space. Pruning anything less than the whole folder would break offline rounds (uv's Pythons, `.m2` and browsers ARE the install); a cache that is only a cache is cheap to download again.
import { lstat, readdir, statfs } from "node:fs/promises";
import { join, resolve } from "node:path";
import { SANDBOX_CACHE_DIRECTORY } from "./home-cache.js";
import { removeTree } from "./registry-guard.js";

export const HOME_CACHE_MAX_BYTES = 5 * 1024 ** 3;
export const HOME_CACHE_MIN_FREE_BYTES = 4 * 1024 ** 3;

export interface HomeCachePruneOptions {
  maxBytes?: number;
  minFreeBytes?: number;
  /** Free bytes of the volume holding `path`. Default: the file system's own answer. */
  freeBytes?: (path: string) => Promise<number>;
  log?: (event: Record<string, unknown>) => void;
}

const defaultFreeBytes = async (path: string): Promise<number> => { const stats = await statfs(path); return stats.bavail * stats.bsize; };

/** The bytes of the files under `directory`, each hard-linked file once, and stopping as soon as `limit` is passed (so a huge cache is not walked to its end). Links are not followed. */
async function bytesUnder(directory: string, limit: number, seen = new Set<string>(), total = { bytes: 0 }): Promise<number> {
  for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
    if (total.bytes > limit) break;
    const path = join(directory, entry.name);
    const info = await lstat(path).catch(() => undefined);
    if (info === undefined) continue;
    if (info.isDirectory()) await bytesUnder(path, limit, seen, total);
    else if (info.isFile()) {
      if (info.nlink > 1) {
        const inode = `${String(info.dev)}:${String(info.ino)}`;
        if (seen.has(inode)) continue;
        seen.add(inode);
      }
      total.bytes += info.size;
    }
  }
  return total.bytes;
}

/** Removes `<root>/.agentx-cache` when it holds more than `maxBytes` or the volume has under `minFreeBytes` free. Returns the reason, or undefined when nothing was done. Never throws: a cache that cannot be measured is left alone. */
export async function pruneHomeCache(rootPath: string, options: HomeCachePruneOptions = {}): Promise<"size" | "disk" | undefined> {
  const cache = join(resolve(rootPath), SANDBOX_CACHE_DIRECTORY);
  try {
    const info = await lstat(cache).catch(() => undefined);
    if (info === undefined || !info.isDirectory()) return undefined;
    const maxBytes = options.maxBytes ?? HOME_CACHE_MAX_BYTES;
    const reason = (await bytesUnder(cache, maxBytes)) > maxBytes ? "size" : (await (options.freeBytes ?? defaultFreeBytes)(cache)) < (options.minFreeBytes ?? HOME_CACHE_MIN_FREE_BYTES) ? "disk" : undefined;
    if (reason === undefined) return undefined;
    await removeTree(cache);
    (options.log ?? ((event) => { console.log(JSON.stringify({ component: "worker", ...event })); }))({ event: "home-cache.pruned", reason });
    return reason;
  } catch {
    return undefined;
  }
}

// REPORTS-FOLLOWUPS round 2: when the worker cannot take a snapshot of the code a task changed, it first repairs what it can and tries once more, inside the same run, so a person is only asked about what a retry cannot fix.
//
// Per cause (the owner's table):
//   index-lock         wait a short, bounded time for the lock to go, then try once more
//   no-space           free what nothing points into (Rovara's own caches and scratch), then try once more
//   permission-denied  hand the repository's own files back to the sandbox's user, inside the workspace mount only, then try once more
//   everything else    no retry: the same workspace gives the same answer (a Git ignore rule in the way, a link beyond the workspace, a missing object, ...). The failure goes to the person at once, and the
//                      deterministic ones are also logged as an alarm, because a code path made a snapshot that can never work.
// The task page shows one fixed phrase (CANDIDATE_CAPTURE_REASONS) whatever happened here; the worker log carries these events, with fixed labels and numbers only (never Git's text, a path or a command).
import { lstat, readdir, realpath, rm, statfs } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { CANDIDATE_CAPTURE_REASONS, type CandidateCaptureCause } from "@agentx/contracts";
import { isLockHeldError } from "./candidate-fs.js";
import { causeChain, gitCauseOf } from "./git-failure-cause.js";
import { SANDBOX_CACHE_DIRECTORY } from "./home-cache.js";
import { removeTree } from "./registry-guard.js";
import { workerScratchBase } from "./worker-scratch.js";

/** What the caller of a snapshot can offer for repairs that need more than the repository's folder (a container to exec in, the workspace root). Both are optional: a missing one means that cause goes to the person. */
export interface CandidateRepair {
  /** Frees what nothing points into. `removed` is whether anything was removed, so a retry is worth it. */
  freeSpace?: () => Promise<FreeSpaceResult>;
  /** Gives the repository's files back to the sandbox's user, strictly inside the workspace mount. Whether it ran. */
  fixPermissions?: () => Promise<boolean>;
}
export interface FreeSpaceResult { removed: boolean; freeBytesBefore?: number; freeBytesAfter?: number }

/** Causes the same workspace answers the same way every time. They are never retried, and they raise an alarm line. */
export const DETERMINISTIC_CAUSES: ReadonlySet<CandidateCaptureCause> = new Set<CandidateCaptureCause>(["ignored-path", "beyond-symlink", "pathspec-no-match", "ignore-check-failed", "bad-object"]);

const ERRNO_CAUSES: Readonly<Record<string, CandidateCaptureCause>> = { ENOSPC: "no-space", EDQUOT: "no-space", EACCES: "permission-denied", EPERM: "permission-denied" };

/** The fixed label of why a snapshot failed: a held index lock, a Git failure (by its stderr), or a file system error code; `other` when none says. Nothing of the failure's text is returned. */
export function captureCauseOf(error: unknown): CandidateCaptureCause {
  const chain = causeChain(new Error("candidate snapshot", { cause: error }));
  if (chain.some((entry) => isLockHeldError(entry))) return "index-lock";
  const git = gitCauseOf(new Error("candidate snapshot", { cause: error }))?.cause;
  // Only a cause a snapshot can have: a remote's answer (a push or fetch label) is not one, and says nothing about the snapshot.
  if (git !== undefined && git !== "other" && Object.hasOwn(CANDIDATE_CAPTURE_REASONS, git)) return git as CandidateCaptureCause;
  for (const entry of chain) {
    const code = (entry as NodeJS.ErrnoException).code;
    const cause = typeof code === "string" ? ERRNO_CAUSES[code] : undefined;
    if (cause !== undefined) return cause;
  }
  return "other";
}

const lockWait = { totalMs: 3_000, pollMs: 250 };
/** For a test: how long a held index lock is waited for. Returns the undo. */
export function setLockWaitForTests(totalMs: number, pollMs: number): () => void {
  const previous = { ...lockWait };
  lockWait.totalMs = totalMs;
  lockWait.pollMs = pollMs;
  return () => { Object.assign(lockWait, previous); };
}

type Log = (event: Record<string, unknown>) => void;
let logSink: Log = (event) => { console.log(JSON.stringify({ component: "worker", ...event })); };
/** For a test: where the self-repair lines go. Returns the undo. */
export function setSelfRepairLogForTests(log: Log): () => void {
  const previous = logSink;
  logSink = log;
  return () => { logSink = previous; };
}

let lockWaitHook: (() => Promise<void>) | undefined;
/** For a test: called when the wait for a held lock has started, so a test can let the lock go at that moment. Returns the undo. */
export function setLockWaitStartedHookForTests(hook: () => Promise<void>): () => void {
  lockWaitHook = hook;
  return () => { lockWaitHook = undefined; };
}

async function waitForIndexLock(directory: string): Promise<void> {
  await lockWaitHook?.();
  const lock = join(resolve(directory), ".git", "index.lock");
  const deadline = Date.now() + lockWait.totalMs;
  do {
    await sleep(lockWait.pollMs);
    if (await lstat(lock).then(() => false, () => true)) return;
  } while (Date.now() < deadline);
}

/**
 * Repairs what `cause` allows and says whether to try once more. Never throws: a repair that fails is no repair. The cause and what was done are logged as fixed labels.
 */
export async function repairBeforeRetry(cause: CandidateCaptureCause, input: { directory: string; repair?: CandidateRepair | undefined }): Promise<{ retry: boolean; log: Record<string, unknown> }> {
  try {
    if (cause === "index-lock") { await waitForIndexLock(input.directory); return { retry: true, log: { action: "wait" } }; }
    if (cause === "no-space" && input.repair?.freeSpace !== undefined) {
      const freed = await input.repair.freeSpace();
      return { retry: freed.removed, log: { action: "free-space", ...(freed.freeBytesBefore === undefined ? {} : { freeBytesBefore: freed.freeBytesBefore }), ...(freed.freeBytesAfter === undefined ? {} : { freeBytesAfter: freed.freeBytesAfter }) } };
    }
    if (cause === "permission-denied" && input.repair?.fixPermissions !== undefined) {
      const ran = await input.repair.fixPermissions();
      return { retry: ran, log: { action: "fix-permissions" } };
    }
  } catch { /* a repair that failed is no repair */ }
  return { retry: false, log: { action: "none" } };
}

/** The lines of the worker log: `snapshot.self_repair` (a repair was tried: its action, whether the second try worked) and `snapshot.alarm` (a deterministic cause, which a retry can never fix). */
export function logSelfRepair(cause: CandidateCaptureCause, detail: Record<string, unknown>): void {
  logSink({ event: "snapshot.self_repair", cause, ...detail });
}
export function logDeterministicFailure(cause: CandidateCaptureCause): void {
  logSink({ event: "snapshot.alarm", cause, reason: "deterministic" });
}

// ---- no-space: free only what nothing points into

/**
 * Folders of the sandbox's home cache that are only caches: a tool downloads again what it needs, and nothing a task installed points into them. NOT here: `uv-python` (a `.venv` points at the Python uv put there),
 * `xdg-cache` as a whole (poetry keeps its virtual environments there), and the folders the offline rounds need as their install (`m2`, `cargo`, `gradle`, `nuget`, `yarn-berry`, `ms-playwright`; see home-cache-prune.ts).
 */
export const DROPPABLE_CACHE_FOLDERS: readonly string[] = ["npm", "uv-cache", "go-build", join("xdg-cache", "pip")];
/** A scratch folder of a snapshot's throwaway repository older than this is a crash's leftover, not a snapshot in progress (a snapshot's own Git calls end within 10 minutes). */
const STALE_SCRATCH_MS = 30 * 60_000;
const SNAPSHOT_SCRATCH_PREFIX = "agentx-candidate-git-";

const defaultFreeBytes = async (path: string): Promise<number> => { const stats = await statfs(path); return stats.bavail * stats.bsize; };

/** A real folder at `path` (itself and every parent, from `root` down, are not links): never one the agent replaced by a link to somewhere else. */
async function plainFolder(path: string): Promise<boolean> {
  const info = await lstat(path).catch(() => undefined);
  return info?.isDirectory() === true && await realpath(path).catch(() => undefined) === path;
}

/** Removes the droppable cache folders under `root`'s home cache; whether any was removed. A folder that is a link, or sits under one, is left alone. */
async function dropCacheFolders(root: string): Promise<boolean> {
  const cache = join(root, SANDBOX_CACHE_DIRECTORY);
  if (!(await plainFolder(cache))) return false;
  let removed = false;
  for (const folder of DROPPABLE_CACHE_FOLDERS) {
    const path = join(cache, folder);
    if (await plainFolder(path)) removed = await removeTree(path).then(() => true, () => false) || removed;
  }
  return removed;
}

/** Removes the stale scratch folders of earlier snapshots in the worker's scratch base; whether any was removed. */
async function dropStaleScratch(base: () => Promise<string>, now: number): Promise<boolean> {
  let removed = false;
  try {
    const directory = await base();
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith(SNAPSHOT_SCRATCH_PREFIX)) continue;
      const path = join(directory, entry.name);
      const info = await lstat(path).catch(() => undefined);
      if (info === undefined || !info.isDirectory() || now - info.mtimeMs < STALE_SCRATCH_MS) continue;
      removed = await rm(path, { recursive: true, force: true }).then(() => true, () => false) || removed;
    }
  } catch { /* no scratch folder to look in */ }
  return removed;
}

/**
 * Removes Rovara's own droppable cache folders under the workspace `root` and the stale scratch of earlier snapshots, and says how many bytes were free before and after. A folder that is a link, or sits under one, is left alone.
 * Never throws.
 */
export async function freeWorkspaceSpace(rootPath: string, options: { freeBytes?: (path: string) => Promise<number>; scratchBase?: () => Promise<string>; now?: () => number } = {}): Promise<FreeSpaceResult> {
  const freeBytes = options.freeBytes ?? defaultFreeBytes;
  const root = await realpath(resolve(rootPath)).catch(() => resolve(rootPath));
  const before = await freeBytes(root).catch(() => undefined);
  const caches = await dropCacheFolders(root);
  const scratch = await dropStaleScratch(options.scratchBase ?? workerScratchBase, options.now?.() ?? Date.now());
  const after = await freeBytes(root).catch(() => undefined);
  return { removed: caches || scratch, ...(before === undefined ? {} : { freeBytesBefore: before }), ...(after === undefined ? {} : { freeBytesAfter: after }) };
}

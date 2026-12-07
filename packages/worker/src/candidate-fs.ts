import { constants } from "node:fs";
import { lstat, mkdir, open, opendir, realpath, rename, rmdir, unlink } from "node:fs/promises";
import { join, sep } from "node:path";
import { agentXError } from "@agentx/contracts";

// The worker writes a handful of files in the agent's repository itself: refs, HEAD, the index, locks, and the objects it creates. The agent can rename or replace
// any directory of that repository at any moment, so a path checked a moment ago can lead somewhere else by the time it is written. On Linux each directory is
// opened once with O_NOFOLLOW|O_DIRECTORY, from `/` down, and every later operation names the file through that open descriptor (`/proc/self/fd/<n>/<name>`, which
// the kernel resolves to the directory that was opened, whatever its path became). Nothing the agent does to the path afterwards reaches the write. Elsewhere
// (macOS, for development) the same calls check with lstat and realpath, which narrows the window and does not close it.

const OPEN_DIRECTORY = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const NAME = /^[^/\0]+$/u;
const DESCRIPTOR_PATHS = process.platform === "linux";

/**
 * Whether Git is given the work tree as the directory it starts in, held open by descriptor (Linux), instead of as a path. `AGENTX_WORKTREE_BY_PATH=1` turns it
 * off, for tests that show what the by-path variant does under a swap.
 */
export function workTreeByDescriptor(): boolean {
  return DESCRIPTOR_PATHS && process.env.AGENTX_WORKTREE_BY_PATH !== "1";
}

/** For tests: called with the name of a step of a write, between its checks and its effect. */
let hook: ((step: string) => Promise<void>) | undefined;
export function setCandidateWriteHookForTests(next: ((step: string) => Promise<void>) | undefined): void {
  hook = next;
}
export async function candidateWriteStep(step: string): Promise<void> {
  await hook?.(step);
}

function plainName(name: string): string {
  if (!NAME.test(name) || name === "." || name === "..") throw new Error(`candidate repository path component ${JSON.stringify(name)} is not a plain name`);
  return name;
}

export interface HeldDirectory {
  /** The path the directory was opened as, for messages. */
  readonly path: string;
  /** `/proc/self/fd/<n>`: a path that names this very directory, valid while it is held (Linux only). A child started with it as its working directory starts in it. */
  readonly descriptorPath: string | undefined;
  /** A path for `name` inside this very directory (not whatever the directory's path leads to later). */
  entry(name: string): string;
  /** A held directory for the subdirectory `name` (never through a symlink), made first when `create` is set; `undefined` when it is missing and `create` is not. */
  subdirectory(name: string, create: boolean): Promise<HeldDirectory | undefined>;
  close(): Promise<void>;
}

function notPlain(path: string, cause?: unknown): Error {
  return new Error(`candidate repository has a symlink or a file where the directory ${path} should be`, cause === undefined ? undefined : { cause });
}

async function openDescriptorDirectory(parent: string, name: string, path: string): Promise<{ handle: Awaited<ReturnType<typeof open>>; path: string }> {
  try {
    return { handle: await open(`${parent}/${plainName(name)}`, OPEN_DIRECTORY), path };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP" || code === "ENOTDIR") throw notPlain(path, error);
    throw error;
  }
}

function held(handle: Awaited<ReturnType<typeof open>>, path: string): HeldDirectory {
  const base = `/proc/self/fd/${handle.fd}`;
  return {
    path,
    descriptorPath: base,
    entry: (name) => `${base}/${plainName(name)}`,
    subdirectory: async (name, create) => {
      const childPath = join(path, name);
      try {
        return held((await openDescriptorDirectory(base, name, childPath)).handle, childPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        if (!create) return undefined;
      }
      await mkdir(`${base}/${plainName(name)}`, { mode: 0o777 });
      return held((await openDescriptorDirectory(base, name, childPath)).handle, childPath);
    },
    close: () => handle.close(),
  };
}

function checked(path: string): HeldDirectory {
  return {
    path,
    descriptorPath: undefined,
    entry: (name) => join(path, plainName(name)),
    subdirectory: async (name, create) => {
      const childPath = join(path, plainName(name));
      let stat = await lstat(childPath).catch(() => undefined);
      if (stat === undefined) {
        if (!create) return undefined;
        await mkdir(childPath, { mode: 0o777 });
        stat = await lstat(childPath);
      }
      if (!stat.isDirectory() || (await realpath(childPath)) !== childPath) throw notPlain(childPath);
      return checked(childPath);
    },
    close: async () => undefined,
  };
}

/** The directory at the absolute, already real path `absolute`, held open: every component is opened without following a symlink. */
export async function openDirectory(absolute: string): Promise<HeldDirectory> {
  if (!DESCRIPTOR_PATHS) {
    const stat = await lstat(absolute).catch(() => undefined);
    if (stat === undefined || !stat.isDirectory() || (await realpath(absolute)) !== absolute) throw notPlain(absolute);
    return checked(absolute);
  }
  let current = await open("/", OPEN_DIRECTORY);
  let path = "";
  try {
    for (const name of absolute.split(sep).filter((part) => part !== "")) {
      path = `${path}/${name}`;
      const next = await openDescriptorDirectory(`/proc/self/fd/${current.fd}`, name, path);
      await current.close();
      current = next.handle;
    }
  } catch (error) {
    await current.close().catch(() => undefined);
    throw error;
  }
  return held(current, absolute);
}

/** Reads the small regular file `name` of `directory` (no symlink at its path, a size limit that holds for the bytes actually read, not only for the size seen first); `undefined` when absent. */
export async function readFileIn(directory: HeldDirectory, name: string, limit: number): Promise<Buffer | undefined> {
  let handle;
  try {
    handle = await open(directory.entry(name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    if (code === "ELOOP") throw notPlain(join(directory.path, name), error);
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > limit) throw notPlain(join(directory.path, name));
    // The read itself is capped too: a file that grows after the size was looked at (a process still running beside the worker) is refused once it passes the limit, never read whole.
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const chunk = Buffer.allocUnsafe(Math.min(1 << 20, limit + 1 - total));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > limit) throw notPlain(join(directory.path, name));
      chunks.push(chunk.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks, total);
  } finally {
    await handle.close();
  }
}

/** What `name` is in `directory` (without following a symlink): a file, a directory, something else, or `undefined` when it is absent. */
export async function kindIn(directory: HeldDirectory, name: string): Promise<"file" | "directory" | "other" | undefined> {
  const stat = await lstat(directory.entry(name)).catch(() => undefined);
  if (stat === undefined) return undefined;
  return stat.isFile() ? "file" : stat.isDirectory() ? "directory" : "other";
}

/** The errors `lockIn` raised because the lock file was already there (another Git process's, or a crash's): the snapshot's own retry (verification/candidate.ts) waits for these and tries once more. */
const heldLockErrors = new WeakSet<object>();
export function isLockHeldError(error: unknown): boolean {
  return typeof error === "object" && error !== null && heldLockErrors.has(error);
}

export type DirectoryLock = { directory: HeldDirectory; name: string; handle: Awaited<ReturnType<typeof open>>; released: boolean };

/** Creates `<name>.lock` in `directory` exclusively, as Git takes a lock; one that is already there is another Git process's, or a crash's, and is named. */
export async function lockIn(directory: HeldDirectory, name: string): Promise<DirectoryLock> {
  await candidateWriteStep(`lock ${name}`);
  try {
    return { directory, name, handle: await open(directory.entry(`${name}.lock`), "wx", 0o666), released: false };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      const held = agentXError("OPERATION_INTERRUPTED", `the repository is locked by ${join(directory.path, `${name}.lock`)}: another Git process is using it, or a crash left the file behind. Remove it if no Git process is running, then try again.`);
      heldLockErrors.add(held);
      throw held;
    }
    throw error;
  }
}

/** Writes `contents` to the lock file and renames it over its target, in the directory it was created in. */
export async function commitLock(lock: DirectoryLock, contents: string | Buffer, times?: { atime: Date; mtime: Date }): Promise<void> {
  await lock.handle.writeFile(contents);
  await lock.handle.sync();
  if (times !== undefined) await lock.handle.utimes(times.atime, times.mtime);
  await lock.handle.close();
  await candidateWriteStep(`rename ${lock.name}`);
  await rename(lock.directory.entry(`${lock.name}.lock`), lock.directory.entry(lock.name));
  lock.released = true;
}

/** Gives the lock back without changing the target (or after the caller removed the target itself). */
export async function releaseLock(lock: DirectoryLock): Promise<void> {
  if (lock.released) return;
  lock.released = true;
  await lock.handle.close().catch(() => undefined);
  await unlink(lock.directory.entry(`${lock.name}.lock`)).catch(() => undefined);
}

/** Removes the file `name` of `directory`. */
export async function removeIn(directory: HeldDirectory, name: string): Promise<void> {
  await candidateWriteStep(`remove ${name}`);
  await unlink(directory.entry(name));
}

const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT";

/** What a removal may spend: how deep it descends (each level holds one open descriptor), how many entries it deletes, and until when. Anything beyond is left in place. */
export interface RemovalBudget {
  depth: number;
  /** Entries still allowed; counted down as they are listed. */
  entries: number;
  /** `Date.now()` after which nothing more is removed. */
  deadline: number;
}
/**
 * What removing a round's check root (or a leftover one) may spend: sized for a mirror of installed dependencies (the mirror's own cap is 200,000 entries, the candidate tree 50,000 files),
 * with a depth that holds one descriptor per level. `ms` is how long it may take (a cleanup after a round: a minute); it never stalls the next round.
 */
export const cleanupBudget = (ms = 60_000): RemovalBudget => ({ depth: 256, entries: 500_000, deadline: Date.now() + ms });
/** No entry or time limit, a depth that cannot be a real tree: for a removal of one link or a small folder. */
export const unboundedRemoval = (): RemovalBudget => ({ depth: 256, entries: Number.POSITIVE_INFINITY, deadline: Number.POSITIVE_INFINITY });

/**
 * Removes `name` of `directory` with everything under it, never following a link: each folder is opened without following one (held, so its path swapping later changes
 * nothing) and emptied through that open descriptor. A link, or a file, where a folder was listed is removed itself and its target is left alone. Absent: nothing to do.
 * `rm({recursive})` walks by path, so a program that shares the folder could swap a folder for a link between its checks and its deletes and have the worker empty the link's target.
 * Bounded by `budget` (depth, entries, time): a tree deeper or larger than that is left partly in place (the folders above it stay, so a later sweep finds them) and the answer is false.
 * True when `name` is gone.
 */
export async function removeTreeIn(directory: HeldDirectory, name: string, budget: RemovalBudget = unboundedRemoval(), depth = 0): Promise<boolean> {
  await candidateWriteStep(`remove tree ${name}`);
  let child: HeldDirectory | undefined;
  try { child = await directory.subdirectory(name, false); } catch (error) {
    if (missing(error)) return true;
    // Not a plain folder: a link or a file where one should be. Only that entry goes.
    await unlink(directory.entry(name)).catch((cause: unknown) => { if (!missing(cause)) throw error; });
    return true;
  }
  if (child === undefined) return true;
  let complete = true;
  try {
    for await (const entry of await opendir(child.descriptorPath ?? child.path)) {
      if (--budget.entries < 0 || Date.now() > budget.deadline) { complete = false; break; }
      if (!entry.isDirectory()) await unlink(child.entry(entry.name)).catch((error: unknown) => { if (!missing(error)) throw error; });
      else if (depth + 1 >= budget.depth) complete = false;
      else if (!(await removeTreeIn(child, entry.name, budget, depth + 1))) complete = false;
    }
  } finally { await child.close(); }
  if (!complete) return false;
  await rmdir(directory.entry(name)).catch((error: unknown) => { if (!missing(error)) throw error; });
  return true;
}

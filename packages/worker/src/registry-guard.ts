// N9 (INTG2) fix round 1 (B2, S1): the guard that keeps a registry token out of everything the agent can read.
//
// After EVERY command of a preparation that holds a registry token (a setup step or a readiness check, whether it succeeded or failed), the workspace is searched for the token:
//   - the whole workspace root, not only the repositories: gitignored files (`.env.local`, `node_modules/.cache`), `.agentx-python`, a folder at the root: anything the agent's file
//     tools can read. Skipped: Rovara's own private folders (the config folder of this session, `.agentx`, `agent-sessions`, Docker's data root, the verifier's runtime backing) and
//     `.git/objects` (compressed);
//   - for the tokens of THIS session in every spelling a tool could write them (the same forms the scrubber knows), and for every token EVER issued for this workspace by its hashes.
//     The hashes are kept in the worker's private state for the workspace's life (`.agentx/registry-issued-tokens.json`, mode 0600, hidden from the task sandbox). A hash record holds the
//     first and last four characters, the length and the SHA-256 of the raw token and of its percent-encoded form: enough to recognise a copy, not to rebuild the token;
//   - only files whose inode changed since the session opened are read again (ctime cannot be set by `cp -p` or `tar`), except at the start, when a retry reads everything for the old tokens;
//   - PACKAGE AREAS are read according to the caller's `packageAreas` mode, because their bytes come from the registry and a big repository's node_modules alone passed the old 6 GiB limit, which made
//     every setup of it fail closed. Two narrow modes, one per kind of caller:
//       * `"hot-only"` (the registry-token scans): inside any `node_modules` folder ONLY the hot files are read, whatever their date (HOT_PACKAGE_FILES: package.json, lockfiles, `.npmrc`/`.yarnrc`/`.yarnrc.yml`,
//         yarn metadata and integrity, `.package-lock.json`, `*.log`, `.env*`): the places a package manager writes an address or a token, and where a script or a log leaves one by accident.
//       * `"secrets"` (the project-secrets scan): the same hot files, PLUS everything under a `.cache` folder inside `node_modules`, at any depth, read fully (bundler and build caches inline env values: that is
//         exactly the accidental persistence this scan exists for). `.cache` has its own limits (`cacheBytes`, `cacheFileBytes`).
//       Both: package-store content is opaque registry content and is not read or entered, but ONLY inside `node_modules` and the sandbox's cache roots (`.agentx-pkgcache`, `.agentx-cache`); a repository folder that
//       merely looks like a store (`public/v1/files`, a committed `.yarn/cache`) is ordinary workspace and is read in every mode (npm's `_cacache/content-v2` gzip blobs, the pnpm store's `files`, `.pnpm-store`, yarn 1's `.yarn-tarball.tgz`, yarn 2+'s
//       `cache` of archives; npm's `_cacache/index-v5` and `_logs` are ordinary files, read with the workspace). A package file that is not read does not count against the file or byte limits; the hot files
//       and the `.cache` files have their own limits. A file with several hard links is read and counted once PER AREA (workspace, packages, cache), so which budget it is charged to never depends on the
//       order the walk meets its paths.
//     `"full"` (the default for any other caller) reads everything, `node_modules` and the stores included, as this guard always did.
//     NO LONGER CAUGHT in `hot-only`: a lifecycle script that deliberately writes the token into a non-hot file inside node_modules (or into package-store content). Accepted: such a script already holds the
//     token and the network and could send it anywhere; the token is a read:packages token; and this scan exists to catch accidental persistence (a tool that logs or copies its config), not a hostile script.
//     NO LONGER CAUGHT in `secrets`: a value written into a non-hot file inside node_modules OUTSIDE a `.cache` folder (a package's own folder, `node_modules/.bin`), or into package-store content. Accepted for
//     the same reason: build tools persist into caches, and the cache folders are what is read; a hostile script holding the value can send it anywhere.
//     Everything outside package areas (repository working trees, rc files at any level outside node_modules, `.env` files, caches, logs) is read exactly as before.
// A hit, or a scan that cannot finish (too many files, too many bytes, too long, an unreadable folder) is a leak: the preparation stops and the workspace is TAINTED (prepare.ts), so
// no later attempt resumes it. The log names the area that hit the limit (`workspace`, `packages` or `cache`) and what the scan had covered, never a path.
// What happens NEXT changed (owner, 2026-12-06: setup never blocks a task): the safety is the same (the tainted workspace is wiped, never reused), but the preparation then goes on from a fresh clone with NO private-registry
// install, so no token is issued for that attempt (prepare.ts `prepareWithoutRegistry`), and says why in plain words (`RegistryTokenLeakError.skip` carries the fixed code and counts).
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { REGISTRY_TOKEN_MIN_LENGTH, e2eSecretSpellings, type PrivateInstallSkip } from "@agentx/contracts";
import { DOCKER_DATA_DIRECTORY, RUNTIME_BACKING_DIRECTORY } from "./devcontainer-policy.js";
import { SANDBOX_CACHE_DIRECTORY } from "./home-cache.js";
import { PACKAGE_CACHE_DIRECTORY } from "./package-cache.js";

export const ISSUED_TOKENS_PATH = ".agentx/registry-issued-tokens.json";
/** Worker-private folders of the workspace root: never scanned (the worker's own state), never wiped with a tainted workspace. */
export const PRIVATE_ROOT_FOLDERS: readonly string[] = [".agentx", "agent-sessions", DOCKER_DATA_DIRECTORY, RUNTIME_BACKING_DIRECTORY, "lost+found"];

export class RegistryTokenLeakError extends Error {
  /**
   * Set only when the preparation may GO ON without the private-registry install after the workspace is wiped and cloned again (prepare.ts `prepareWithoutRegistry`): the token check found a token or could not finish, or the
   * install changed a repository's history. Fixed codes and counts, never a path or a token. Absent (a token file or container that could not be removed, a project secret, anything unknown): the preparation stops, as it always did.
   */
  readonly skip?: PrivateInstallSkip;
  constructor(message = "A setup step left a package registry token where the agent can read it, so the preparation was stopped and the workspace will be set up again from a fresh clone", skip?: PrivateInstallSkip) {
    super(message);
    this.name = "RegistryTokenLeakError";
    if (skip !== undefined) this.skip = skip;
  }
}

/** The token check found a token (this session's, or one issued for this workspace before) where the agent can read it. */
export const tokenFoundError = (): RegistryTokenLeakError => new RegistryTokenLeakError(undefined, { reason: "token_found" });
/** A setup step or install changed a repository's history or objects, where a token could ride into a pull request. */
export const historyChangedError = (): RegistryTokenLeakError => new RegistryTokenLeakError(GIT_CHANGED_MESSAGE, { reason: "history_changed" });

/** `bytes` is the read budget outside package areas; `packageBytes`/`packageFileBytes` are the total and per-file limits of the hot files read inside `node_modules`, `cacheBytes`/`cacheFileBytes` those of the `.cache` folders read in `secrets` mode. */
export const SCAN_LIMITS = { files: 600_000, bytes: 6 * 1024 ** 3, milliseconds: 180_000, packageBytes: 1024 ** 3, packageFileBytes: 256 * 1024 ** 2, cacheBytes: 2 * 1024 ** 3, cacheFileBytes: 256 * 1024 ** 2 } as const;
/** Where a package manager writes an address or a token, or a script or log leaves one: the only files read inside `node_modules`, whatever their date. */
export const HOT_PACKAGE_FILES = /^(package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|\.package-lock\.json|\.modules\.yaml|\.yarn-metadata\.json|\.yarn-integrity|\.npmrc|\.yarnrc|\.yarnrc\.yml|\.pnpmrc|\.env.*|.*\.log)$/i;
export type ScanArea = "workspace" | "packages" | "cache";
export type PackageAreas = "hot-only" | "secrets" | "full";

/** The area a folder's entries belong to: `node_modules` starts the packages area (narrow modes only), and in `secrets` mode a `.cache` folder inside it starts the cache area, which stays below. */
export function nextArea(mode: PackageAreas, area: ScanArea, folder: string): ScanArea {
  if (mode === "full" || area === "cache") return area;
  if (area === "packages") return mode === "secrets" && folder === ".cache" ? "cache" : "packages";
  return folder === "node_modules" ? "packages" : "workspace";
}

/**
 * A folder or file that is opaque registry content (never read, never entered, never counted): npm's tarball store, a pnpm store (`.pnpm-store/v<n>/files`, `store/v<n>/files`), yarn 1's tarballs, yarn 2+'s
 * archive cache. Only ever asked inside `node_modules` and the sandbox's cache roots (see `inStoreRoot`): a repository folder that looks like one of these is ordinary workspace.
 */
export function isPackageStoreContent(parent: string, name: string): boolean {
  const parentName = basename(parent);
  const pnpmStore = name === "files" && /^v\d+$/.test(parentName) && [".pnpm-store", "store"].includes(basename(dirname(parent)));
  return (name === "content-v2" && parentName === "_cacache") || name === ".pnpm-store" || pnpmStore || name === ".yarn-tarball.tgz" || (name === "cache" && (parentName === ".yarn" || parentName === "yarn-berry"));
}

const CHUNK_BYTES = 4 * 1024 * 1024;

export interface IssuedTokenRecord { length: number; head: string; tail: string; sha256: string }
const sha = (text: string): string => createHash("sha256").update(text, "latin1").digest("hex");
const recordOf = (text: string): IssuedTokenRecord => ({ length: text.length, head: text.slice(0, 4), tail: text.slice(-4), sha256: sha(text) });
/** The records of one token: its raw form and its percent-encoded form (what a pip.conf carries). */
export const issuedRecordsOf = (token: string): IssuedTokenRecord[] => {
  const encoded = encodeURIComponent(token);
  return encoded === token ? [recordOf(token)] : [recordOf(token), recordOf(encoded)];
};

export async function readIssuedTokens(rootPath: string): Promise<IssuedTokenRecord[]> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(resolve(rootPath), ISSUED_TOKENS_PATH), "utf8"));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is IssuedTokenRecord => typeof item === "object" && item !== null && typeof (item as IssuedTokenRecord).length === "number" && typeof (item as IssuedTokenRecord).sha256 === "string"
      && typeof (item as IssuedTokenRecord).head === "string" && typeof (item as IssuedTokenRecord).tail === "string");
  } catch {
    return [];
  }
}

/** Adds the records of `tokens` to the workspace's list (kept for its life). The file is private to the worker. */
export async function recordIssuedTokens(rootPath: string, tokens: readonly string[]): Promise<void> {
  const root = resolve(rootPath);
  const known = await readIssuedTokens(root);
  const seen = new Set(known.map((record) => record.sha256));
  const next = [...known, ...tokens.flatMap(issuedRecordsOf).filter((record) => !seen.has(record.sha256))];
  const directory = join(root, ".agentx");
  await mkdir(directory, { recursive: true });
  const temporary = join(directory, `registry-issued-tokens.${process.pid}.tmp`);
  await writeFile(temporary, `${JSON.stringify(next)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, join(root, ISSUED_TOKENS_PATH));
}

/** Whether `text` holds a token recorded in `records`: a window of the record's length starting at its head and ending in its tail, with the recorded hash. */
function hasRecordedToken(text: string, records: readonly IssuedTokenRecord[]): boolean {
  for (const record of records) {
    let from = text.indexOf(record.head);
    while (from !== -1) {
      const end = from + record.length;
      if (end <= text.length && text.endsWith(record.tail, end) && sha(text.slice(from, end)) === record.sha256) return true;
      from = text.indexOf(record.head, from + 1);
    }
  }
  return false;
}

/** True the first time a file is met: a file with several hard links is the same file under every path (uv and pnpm link a cache into `.venv` and `node_modules`), and is read and counted once. */
function firstSight(info: { nlink: number; dev: number; ino: number }, seen: Set<string>): boolean {
  if (info.nlink <= 1) return true;
  const inode = `${String(info.dev)}:${String(info.ino)}`;
  if (seen.has(inode)) return false;
  seen.add(inode);
  return true;
}

export interface ScanInput {
  rootPath: string;
  /** Absolute folders not read (this session's config folder). The worker-private root folders are always skipped. */
  skip: readonly string[];
  /** The tokens of this session, as text. */
  secrets: readonly string[];
  /** The records of tokens issued for this workspace before. */
  issued: readonly IssuedTokenRecord[];
  /** Only files whose inode changed at or after this time (ms) are read; 0 reads everything. */
  changedSinceMs: number;
  /** The shortest secret looked for (default: REGISTRY_TOKEN_MIN_LENGTH). A project secret is looked for from 8 characters, the shortest the redactor can hide. */
  minLength?: number;
  /**
   * How package areas are read (see the header). `"hot-only"`: the registry-token callers. `"secrets"`: the project-secrets scan (hot files plus `node_modules/.cache`). `"full"` (the default): every file,
   * `node_modules` and the stores included.
   */
  packageAreas?: PackageAreas;
  /** Lower limits for a test; the real ones are SCAN_LIMITS. */
  limits?: Partial<Record<keyof typeof SCAN_LIMITS, number>>;
  /** Where an unfinished scan says why (a fixed code). Default: the worker's log. */
  log?: (event: Record<string, unknown>) => void;
}

/** True when a token is anywhere the agent can read; throws RegistryTokenLeakError when the search cannot finish (an unfinished search is not a clean one). */
export async function workspaceHoldsToken(input: ScanInput): Promise<boolean> {
  const root = resolve(input.rootPath);
  const forms = [...new Set(input.secrets.filter((secret) => secret.length >= (input.minLength ?? REGISTRY_TOKEN_MIN_LENGTH)).flatMap((secret) => e2eSecretSpellings(secret)).filter((form) => form.length >= 6))].map((form) => Buffer.from(form));
  if (forms.length === 0 && input.issued.length === 0) return false;
  const overlap = Math.max(1, ...forms.map((form) => form.length), ...input.issued.map((record) => record.length)) - 1;
  const skipped = new Set([...PRIVATE_ROOT_FOLDERS.map((name) => join(root, name)), ...input.skip.map((path) => resolve(path))]);
  const limits = { ...SCAN_LIMITS, ...input.limits };
  const mode: PackageAreas = input.packageAreas ?? "full";
  // The sandbox's cache roots (package cache, home caches): where package stores live outside node_modules. Anywhere else a folder that looks like a store is an ordinary one.
  const storeRoots = [PACKAGE_CACHE_DIRECTORY, SANDBOX_CACHE_DIRECTORY].map((name) => join(root, name));
  const inStoreRoot = (directory: string): boolean => storeRoots.some((cacheRoot) => directory === cacheRoot || directory.startsWith(`${cacheRoot}${sep}`));
  const started = Date.now();
  let files = 0;
  let bytes = 0;
  const used = { packages: 0, cache: 0 };
  // Hard links are met once per area, so a file linked from the workspace and from node_modules is charged to each budget whatever order the walk meets them in.
  const seenInodes: Record<ScanArea, Set<string>> = { workspace: new Set(), packages: new Set(), cache: new Set() };
  // The reason is a fixed code (never a path): it is logged so an admin can see why a very large tree keeps being cloned again.
  const unfinished = (reason: "files" | "bytes" | "file_size" | "time" | "unreadable", area: ScanArea = "workspace"): never => {
    // What the scan had covered when it stopped, and what it covers in all: counts only (never a path), for the log, the person's note and the activity record.
    const covered = { files, bytes: bytes + used.packages + used.cache, seconds: Math.max(0, Math.round((Date.now() - started) / 1_000)) };
    const limit = { limitFiles: limits.files, limitSeconds: Math.max(0, Math.round(limits.milliseconds / 1_000)) };
    (input.log ?? ((event) => { console.log(JSON.stringify({ component: "worker", ...event })); }))({ event: "registry.scan_unfinished", reason, area, ...covered, ...limit, packageAreas: mode });
    throw new RegistryTokenLeakError("Rovara could not finish checking that no package registry token was left in the workspace, so the preparation was stopped and the workspace will be set up again from a fresh clone", { reason: `scan_${reason}`, area, ...covered, ...limit });
  };

  const chunkHolds = (chunk: Buffer): boolean => forms.some((form) => chunk.includes(form)) || (input.issued.length > 0 && hasRecordedToken(chunk.toString("latin1"), input.issued));

  const fileHolds = async (path: string, size: number, area: ScanArea): Promise<boolean> => {
    if (size === 0) return false;
    // A file that cannot be opened (a mode of 000, a read error) could hold the token: an unread file is an unfinished scan. Only a file that vanished meanwhile is skipped.
    const handle = await open(path, "r").catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? undefined : unfinished("unreadable", area));
    if (handle === undefined) return false;
    try {
      let carry: Buffer = Buffer.alloc(0);
      for (let position = 0; position < size;) {
        const buffer = Buffer.alloc(Math.min(CHUNK_BYTES, size - position));
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, position).catch(() => unfinished("unreadable", area));
        if (bytesRead === 0) break;
        position += bytesRead;
        const chunk = Buffer.concat([carry, buffer.subarray(0, bytesRead)]);
        if (chunkHolds(chunk)) return true;
        carry = chunk.subarray(Math.max(0, chunk.length - overlap));
      }
      return false;
    } finally {
      await handle.close();
    }
  };

  /** Counts one workspace file and reads it when its inode changed since the session opened. */
  const fileScan = async (path: string, info: { ctimeMs: number; size: number }): Promise<boolean> => {
    files += 1;
    if (files > limits.files) unfinished("files");
    if (info.ctimeMs < input.changedSinceMs) return false;
    bytes += info.size;
    if (bytes > limits.bytes) unfinished("bytes");
    return fileHolds(path, info.size, "workspace");
  };

  /** A file of the packages area (a hot file) or the cache area (`.cache`), read under that area's own limits. Every other package file never gets here: it is not read and not counted. */
  const budgetedScan = async (area: "packages" | "cache", path: string, info: { ctimeMs: number; size: number }): Promise<boolean> => {
    if (info.ctimeMs < input.changedSinceMs) return false;
    if (info.size > (area === "cache" ? limits.cacheFileBytes : limits.packageFileBytes)) unfinished("file_size", area);
    used[area] += info.size;
    if (used[area] > (area === "cache" ? limits.cacheBytes : limits.packageBytes)) unfinished("bytes", area);
    return fileHolds(path, info.size, area);
  };

  /** One entry of a folder: a folder is walked, a file read when its inode changed. A link is not followed (what it points at is read where it lives, or is outside the workspace). */
  const visit = async (directory: string, entry: { name: string }, area: ScanArea): Promise<boolean> => {
    const path = join(directory, entry.name);
    if (skipped.has(path)) return false;
    // `.git/objects` holds compressed objects; a copy of a token appears in the working tree first.
    if (entry.name === "objects" && directory.endsWith(`${"/"}.git`)) return false;
    if (mode !== "full" && (area !== "workspace" || inStoreRoot(directory)) && isPackageStoreContent(directory, entry.name)) return false;
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? undefined : unfinished("unreadable", area));
    if (info === undefined) return false;
    if (info.isDirectory()) return walk(path, nextArea(mode, area, entry.name));
    if (!info.isFile() || (area === "packages" && !HOT_PACKAGE_FILES.test(entry.name)) || !firstSight(info, seenInodes[area])) return false;
    return area === "workspace" ? fileScan(path, info) : budgetedScan(area, path, info);
  };

  const walk = async (directory: string, area: ScanArea = "workspace"): Promise<boolean> => {
    if (Date.now() - started > limits.milliseconds) unfinished("time", area);
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      return unfinished("unreadable", area);
    }
    for (const entry of entries) if (await visit(directory, entry, area)) return true;
    return false;
  };
  return walk(root);
}

/**
 * A tainted workspace is never resumed: everything the project's code made is removed, leaving the worker's private state, and the next attempt clones again. The files are made
 * writable first (a setup step may have made a folder read-only to keep a copy alive).
 */
export async function wipeWorkspaceForTaint(rootPath: string): Promise<void> {
  const root = resolve(rootPath);
  const keep = new Set(PRIVATE_ROOT_FOLDERS);
  for (const name of await readdir(root).catch(() => [] as string[])) {
    if (keep.has(name)) continue;
    await removeTree(join(root, name));
  }
}

/** `rm -rf`, after making every folder of the tree writable and searchable; a tree that still cannot be removed throws. */
export async function removeTree(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true }).catch(() => undefined);
  if (await lstat(path).then(() => false, () => true)) return;
  const open = async (directory: string): Promise<void> => {
    await chmod(directory, 0o700).catch(() => undefined);
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      if (entry.isDirectory()) await open(join(directory, entry.name));
    }
  };
  await open(path);
  await rm(path, { recursive: true, force: true });
  if (!(await lstat(path).then(() => false, () => true))) throw new Error("a folder could not be removed");
}

// ---- .git (the objects are compressed, so a committed, stashed or hashed token is not found by the walk above)

/**
 * A digest of each `.git` folder's history and objects: HEAD, packed-refs, every file under refs/ (branches, tags, the stash), the loose object ids and the pack names. Index and worktree
 * files are not part of it (the walk reads those). A `.git` that is a file (a worktree or submodule link) is its text. Folders named `node_modules`, the worker's private ones and the sandbox's `.agentx-cache` are not entered.
 * After a setup or readiness command, any difference from the digests taken before the first command (a new commit, ref, stash or object, a new or removed repository) taints the workspace:
 * a token committed or stashed would otherwise ride into a pull request inside compressed objects. Not covered: a repository created under `node_modules`, and archives (documented).
 */
export async function gitStates(rootPath: string): Promise<Map<string, string>> {
  const root = resolve(rootPath);
  const states = new Map<string, string>();
  // The sandbox's home caches are not repositories: uv writes `sdists-v10/.git` on every run and git dependencies are checked out there (home-cache.ts). The work-tree scan above still reads their files.
  const skip = new Set([...PRIVATE_ROOT_FOLDERS, SANDBOX_CACHE_DIRECTORY].map((name) => join(root, name)));
  const digestOf = async (gitDir: string): Promise<string> => {
    const hash = createHash("sha256");
    const read = async (path: string): Promise<string> => readFile(path, "utf8").catch(() => "");
    hash.update(`HEAD\0${await read(join(gitDir, "HEAD"))}\0packed\0${await read(join(gitDir, "packed-refs"))}\0`);
    const refs: string[] = [];
    const walkRefs = async (directory: string): Promise<void> => {
      for (const entry of (await readdir(directory, { withFileTypes: true }).catch(() => [])).sort((a, b) => a.name.localeCompare(b.name))) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) await walkRefs(path);
        else if (entry.isFile()) refs.push(`${path.slice(gitDir.length)}=${await read(path)}`);
      }
    };
    await walkRefs(join(gitDir, "refs"));
    hash.update(`${refs.join("\n")}\0objects\0`);
    const objects: string[] = [];
    for (const entry of await readdir(join(gitDir, "objects"), { withFileTypes: true }).catch(() => [])) {
      if (entry.isDirectory() && /^[0-9a-f]{2}$/.test(entry.name)) objects.push(...(await readdir(join(gitDir, "objects", entry.name)).catch(() => [])).map((id) => `${entry.name}${id}`));
      else if (entry.isDirectory() && entry.name === "pack") objects.push(...(await readdir(join(gitDir, "objects", "pack")).catch(() => [])).map((name) => `pack/${name}`));
    }
    hash.update(objects.sort().join("\n"));
    return hash.digest("hex");
  };
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      const path = join(directory, entry.name);
      if (skip.has(path) || entry.name === "node_modules") continue;
      if (entry.name === ".git") {
        const relative = path.slice(root.length);
        if (entry.isDirectory()) states.set(relative, await digestOf(path));
        else if (entry.isFile()) states.set(relative, `file:${createHash("sha256").update(await readFile(path, "utf8").catch(() => "")).digest("hex")}`);
        continue;
      }
      if (entry.isDirectory()) await walk(path);
    }
  };
  await walk(root);
  return states;
}

/** True when the repositories' history or objects differ from `before`: a changed digest, a new `.git`, or a removed one. */
export function gitStatesDiffer(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): boolean {
  if (before.size !== after.size) return true;
  for (const [path, digest] of before) if (after.get(path) !== digest) return true;
  return false;
}

export const GIT_CHANGED_MESSAGE = "A setup step changed a repository's history or objects (a commit, branch, tag, stash or object), where a package registry token could ride into a pull request, so the preparation was stopped and the workspace will be set up again from a fresh clone";

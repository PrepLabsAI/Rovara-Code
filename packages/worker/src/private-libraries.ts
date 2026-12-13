// CLEAN-PROOF-2: private libraries in a clean proof round. Design: briefs one-plan-1210/CLEAN-PROOF-RUN-DESIGN-1212.md, CLEAN-PROOF-2.
//
// A clean round has no token: the broker's exchange serves the PREPARATION only (project-registries/exchange.ts), and that is not loosened. A repository whose npm lockfile names a private registry package (GitHub Packages, CodeArtifact)
// therefore cannot be fetched in the round's own prefetch. This module gives the round those packages from places Rovara can check, in this order, per package:
//   (a) THE PREPARATION'S PACKAGE CACHE (`<workspace>/.agentx-pkgcache`, the tarballs setup's install step downloaded with the company's token). The cache lives in the workspace, which the agent can write, so a tarball is used only when its
//       bytes hash to the lockfile's own integrity AND (for the candidate) that same name, version and integrity is in the BASE commit's lockfile, the one thing the agent did not write. A file that does not match is REFUSED: the round does not
//       run (never a quiet fallback after tampering). A tarball that is not there is "absent", and the next step is tried.
//   (b) THE WORST CASE, owner-approved 12-12: the package's own folder copied read-only from the agent's workspace (`<repository>/<lockfile path>`, e.g. node_modules/@scope/pkg), never the workspace itself, and made into a tarball. It cannot be
//       checked against a hash, so every result of the round says so (`libraryNoteOf`). Only a package that is in the lockfile as a private one, whose folder is a plain tree of regular files with the lockfile's name and version.
//   (c) neither: the round says "needs private packages: run Get ready so Rovara can fetch them" (a check that did not run, never a failure of the code).
// PUBLIC PACKAGES NEVER FALL BACK: only a lockfile entry whose address is a private registry host is ever handled here; every other package comes from the round's own prefetch and its own integrity check.
// How the packages get installed: the tarball is placed in the round's own `.agentx-cache/private-libraries` and the checkout's lockfile entry is pointed at it (`resolved: file:...`, the integrity of the verified bytes) for the length of the install
// (prefetch copy and offline install), then the lockfile is written back exactly as committed. npm checks the integrity again at install.
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { PACKAGE_CACHE_DIRECTORY, PACKAGE_CACHE_FOLDERS, PACKAGE_CACHE_MARKER } from "./package-cache.js";
import { SANDBOX_CACHE_DIRECTORY } from "./home-cache.js";

const run = promisify(execFile);

/** The one sentence a round gives when a private package is neither in the preparation's cache nor in the workspace. */
export const NEEDS_PRIVATE_PACKAGES_REASON = "needs private packages: run Get ready so Rovara can fetch them";
export const PRIVATE_LIBRARY_FOLDER = "private-libraries";
const TARBALL_MAX_BYTES = 256 * 1024 * 1024;
const TREE_MAX_ENTRIES = 50_000;
const TREE_MAX_BYTES = 512 * 1024 * 1024;

/** The registry hosts whose packages are private libraries: GitHub Packages and AWS CodeArtifact. (npmjs.com is the public default host for every scope, so a private scope there cannot be told apart by its address.) */
export function isPrivateLibraryHost(host: string): boolean {
  const lower = host.toLowerCase();
  return lower === "npm.pkg.github.com" || /^[a-z0-9-]+-\d{12}\.d\.codeartifact\.[a-z0-9-]+\.amazonaws\.com(?:\.cn)?$/u.test(lower);
}

export interface PrivateLibrary {
  name: string;
  version: string;
  /** The lockfile's integrity string as written (`sha512-...`, possibly several), or undefined when the lockfile names none. */
  integrity: string | undefined;
  /** The address the lockfile resolves it from (a private registry host). */
  resolved: string;
  /** Every lockfile path of this package (`node_modules/@scope/pkg`, a nested one), relative to the lockfile; empty for a v1 lockfile. */
  paths: string[];
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const hostOf = (resolved: string): string | undefined => { try { const url = new URL(resolved); return url.protocol === "https:" ? url.hostname : undefined; } catch { return undefined; } };
const nameFromPath = (path: string): string | undefined => { const at = path.lastIndexOf("node_modules/"); return at < 0 ? undefined : path.slice(at + "node_modules/".length); };

interface LockEntry { holder: Json; name: string; path: string | undefined }

/** Every package entry of an npm lockfile (v2 and v3 `packages`, v1 `dependencies`, nested too), with the object that holds its `resolved` and `integrity`. */
function lockEntries(lock: Json): LockEntry[] {
  const found: LockEntry[] = [];
  if (isObject(lock.packages)) {
    for (const [path, value] of Object.entries(lock.packages)) {
      if (path === "" || !isObject(value)) continue;
      const name = typeof value.name === "string" ? value.name : nameFromPath(path);
      if (name !== undefined) found.push({ holder: value, name, path });
    }
  } else if (isObject(lock.dependencies)) {
    const walk = (dependencies: Json): void => {
      for (const [name, value] of Object.entries(dependencies)) {
        if (!isObject(value)) continue;
        found.push({ holder: value, name, path: undefined });
        if (isObject(value.dependencies)) walk(value.dependencies);
      }
    };
    walk(lock.dependencies);
  }
  return found;
}

export type LockfileReading = { ok: true; libraries: PrivateLibrary[] } | { ok: false };

/** The private libraries an npm lockfile names (an entry whose `resolved` address is a private registry host). `ok: false` for a lockfile that is not readable JSON of a shape this module knows: the caller refuses it as before. */
export function privateLibrariesOf(lockfileText: string): LockfileReading {
  let lock: unknown;
  try { lock = JSON.parse(lockfileText); } catch { return { ok: false }; }
  if (!isObject(lock)) return { ok: false };
  const byKey = new Map<string, PrivateLibrary>();
  for (const entry of lockEntries(lock)) {
    const found = privateEntryOf(entry);
    if (found === "unreadable") return { ok: false };
    if (found === undefined) continue;
    const key = `${found.name}@${found.version}\0${found.resolved}\0${found.integrity ?? ""}`;
    const known = byKey.get(key);
    if (known === undefined) byKey.set(key, found);
    else known.paths.push(...found.paths);
  }
  return { ok: true, libraries: [...byKey.values()].sort((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`)) };
}

/** The private library one lockfile entry is, undefined when it is not one, "unreadable" when it is one the lockfile gives no version for (it cannot be matched to anything). */
function privateEntryOf(entry: LockEntry): PrivateLibrary | "unreadable" | undefined {
  const { resolved, version, integrity } = entry.holder;
  if (typeof resolved !== "string") return undefined;
  const host = hostOf(resolved);
  if (host === undefined || !isPrivateLibraryHost(host)) return undefined;
  if (typeof version !== "string") return "unreadable";
  return { name: entry.name, version, integrity: typeof integrity === "string" ? integrity : undefined, resolved, paths: entry.path === undefined ? [] : [entry.path] };
}

/** The private libraries' identities (`name@version` with the integrity) of a lockfile: the base lockfile's are the trust anchor of the candidate's. */
export function anchorOf(lockfileText: string | undefined): ReadonlySet<string> | undefined {
  if (lockfileText === undefined) return undefined;
  const read = privateLibrariesOf(lockfileText);
  return read.ok ? new Set(read.libraries.filter((library) => library.integrity !== undefined).map((library) => identityOf(library))) : undefined;
}
const identityOf = (library: Pick<PrivateLibrary, "name" | "version" | "integrity">): string => `${library.name}@${library.version}\0${library.integrity ?? ""}`;

// ---- integrity

const ALGORITHMS = ["sha512", "sha384", "sha256", "sha1"] as const;
interface Digest { algorithm: (typeof ALGORITHMS)[number]; hex: string }

/** The strongest digest of an SRI string (`sha512-<base64>`; several separated by spaces), as hex; undefined when none is a known algorithm with a well-formed digest. */
export function strongestDigest(integrity: string): Digest | undefined {
  const parsed: Digest[] = [];
  for (const part of integrity.split(/\s+/u)) {
    const match = /^(sha512|sha384|sha256|sha1)-([A-Za-z0-9+/]+={0,2})(?:\?.*)?$/u.exec(part);
    if (match === null) continue;
    const hex = Buffer.from(match[2]!, "base64").toString("hex");
    const expected = { sha512: 128, sha384: 96, sha256: 64, sha1: 40 }[match[1] as Digest["algorithm"]];
    if (hex.length === expected) parsed.push({ algorithm: match[1] as Digest["algorithm"], hex });
  }
  parsed.sort((a, b) => ALGORITHMS.indexOf(a.algorithm) - ALGORITHMS.indexOf(b.algorithm));
  return parsed[0];
}

/** Where npm's content-addressed cache keeps a blob (cacache v2): `_cacache/content-v2/<algorithm>/<hex 0-2>/<hex 2-4>/<rest>`. */
export const cacheContentPath = (cacheFolder: string, digest: Digest): string => join(cacheFolder, "_cacache", "content-v2", digest.algorithm, digest.hex.slice(0, 2), digest.hex.slice(2, 4), digest.hex.slice(4));

export type CacheLookup = { kind: "verified"; bytes: Buffer } | { kind: "absent" } | { kind: "refused"; why: string };

/**
 * The tarball of `library` from the preparation's package cache, checked: a plain file inside the real cache folder whose bytes hash to the lockfile's digest. Nothing there is "absent" (the next step is tried); a file that is there and is
 * not that package (a link, too large, another hash) is "refused".
 */
export async function tarballFromCache(workspaceRoot: string, library: Pick<PrivateLibrary, "name" | "version" | "integrity">): Promise<CacheLookup> {
  if (library.integrity === undefined) return { kind: "absent" };
  const digest = strongestDigest(library.integrity);
  if (digest === undefined) return { kind: "absent" };
  const base = join(resolve(workspaceRoot), PACKAGE_CACHE_DIRECTORY);
  const info = await lstat(base).catch(() => undefined);
  const marker = await lstat(join(base, PACKAGE_CACHE_MARKER)).catch(() => undefined);
  if (info === undefined || info.isSymbolicLink() || !info.isDirectory() || marker === undefined || !marker.isFile()) return { kind: "absent" };
  const file = cacheContentPath(join(base, PACKAGE_CACHE_FOLDERS.npm), digest);
  const found = await lstat(file).catch(() => undefined);
  if (found === undefined) return { kind: "absent" };
  const real = await realpath(file).catch(() => undefined);
  const realBase = await realpath(base).catch(() => undefined);
  if (!found.isFile() || real === undefined || realBase === undefined || !real.startsWith(`${realBase}${sep}`) || found.size > TARBALL_MAX_BYTES) return { kind: "refused", why: "a package in the task's package cache is not a plain file of the cache" };
  const bytes = await readFile(real);
  if (createHash(digest.algorithm).update(bytes).digest("hex") !== digest.hex) return { kind: "refused", why: "a private package in the task's package cache does not match the hash in the lockfile" };
  return { kind: "verified", bytes };
}

// ---- the workspace copy (the worst case)

/** Every file of a package folder is a regular file and no folder is a link; the nested `node_modules` is not part of the package. */
async function treeIsPlain(folder: string): Promise<{ ok: boolean }> {
  const budget = { entries: 0, bytes: 0 };
  const stack = [folder];
  while (stack.length > 0) if (!(await listingIsPlain(folder, stack.pop()!, stack, budget))) return { ok: false };
  return { ok: true };
}

/** One folder's entries: plain files and folders only, within the budget; the folders found are pushed on `stack`. */
async function listingIsPlain(top: string, current: string, stack: string[], budget: { entries: number; bytes: number }): Promise<boolean> {
  for (const entry of await readdir(current, { withFileTypes: true })) {
    if (current === top && entry.name === "node_modules") continue;
    budget.entries += 1;
    if (budget.entries > TREE_MAX_ENTRIES || entry.isSymbolicLink()) return false;
    const path = join(current, entry.name);
    if (entry.isDirectory()) stack.push(path);
    else if (entry.isFile()) budget.bytes += (await lstat(path)).size;
    else return false;
    if (budget.bytes > TREE_MAX_BYTES) return false;
  }
  return true;
}

/** Every folder from the repository down to `source` is a real folder (a link in node_modules, a workspace link, is not a copy of a package). */
async function viaRealFolders(root: string, source: string): Promise<boolean> {
  for (let current = source; current !== root; current = dirname(current)) {
    const info = await lstat(current).catch(() => undefined);
    if (info === undefined || info.isSymbolicLink() || !info.isDirectory()) return false;
  }
  return true;
}

/** `source` is the lockfile's package: inside the repository, real folders all the way, a `package.json` with its name and version, and a plain tree. */
async function isThePackage(root: string, source: string, library: PrivateLibrary): Promise<boolean> {
  if (relative(root, source).split(sep)[0] === ".." || !source.startsWith(`${root}${sep}`) || !(await viaRealFolders(root, source))) return false;
  let manifest: Json | undefined;
  try { const parsed: unknown = JSON.parse(await readFile(join(source, "package.json"), "utf8")); manifest = isObject(parsed) ? parsed : undefined; } catch { manifest = undefined; }
  if (manifest === undefined || manifest.name !== library.name || manifest.version !== library.version) return false;
  return (await treeIsPlain(source).catch(() => ({ ok: false }))).ok;
}

/**
 * The package's folder in the agent's workspace, copied (never mounted) into `staging/package` and checked to be that package: a plain tree, `package.json` with the lockfile's name and version. Returns the folder, or undefined
 * when the workspace does not hold this package (the caller then gives the (c) reason).
 */
export async function copyFromWorkspace(repositoryDirectory: string, library: PrivateLibrary, staging: string): Promise<string | undefined> {
  const root = await realpath(resolve(repositoryDirectory)).catch(() => undefined);
  if (root === undefined) return undefined;
  for (const path of library.paths.length === 0 ? [join("node_modules", library.name)] : library.paths) {
    const source = resolve(root, path);
    if (!(await isThePackage(root, source, library))) continue;
    const destination = join(staging, "package");
    await rm(destination, { recursive: true, force: true });
    await mkdir(staging, { recursive: true, mode: 0o755 });
    await run("cp", ["-RP", source, destination], { maxBuffer: 1 << 20 });
    await rm(join(destination, "node_modules"), { recursive: true, force: true });
    return destination;
  }
  return undefined;
}

/** A tarball of `staging/package` (npm's layout), its SRI sha512. */
async function tarballOf(staging: string, file: string): Promise<{ integrity: string }> {
  await run("tar", ["-czf", file, "-C", staging, "package"], { maxBuffer: 1 << 20, env: { ...process.env, COPYFILE_DISABLE: "1" } });
  const bytes = await readFile(file);
  await chmod(file, 0o444);
  return { integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}` };
}

// ---- the whole step for one lockfile

export interface StagedLibrary { library: PrivateLibrary; via: "cache" | "workspace"; file: string; integrity: string }

export type StageResult =
  | { ok: true; staged: StagedLibrary[]; /** The packages that came from the workspace, whose results are labelled. */ fallback: string[] }
  | { ok: false; reason: string; /** Set when a file in the cache was refused (as against merely missing): the round never falls back after that. */ refused?: true };

export interface StageInput {
  libraries: readonly PrivateLibrary[];
  /** The agent's workspace root (for the preparation's package cache) and the repository's folder in it (for the worst-case copy). */
  workspaceRoot: string;
  repositoryDirectory: string;
  /** Where the round's own copies go: `<round root>/.agentx-cache/private-libraries/<repository>`. */
  destination: string;
  /**
   * What the base commit's lockfile says (`anchorOf`): a cached tarball is trusted for the candidate only when the same name, version and hash is there. Undefined for the base side itself (its own lockfile is the anchor) and when the base lockfile could not be read
   * (nothing in the cache is trusted then).
   */
  anchor: ReadonlySet<string> | undefined;
  /** True for the side whose lockfile IS the base commit's: its own integrity needs no second witness. */
  isBase: boolean;
}

/** Puts every private library of one lockfile into `destination` as a tarball, from the cache or (labelled) the workspace, or says why not. Writes nothing outside `destination`. */
export async function stagePrivateLibraries(input: StageInput): Promise<StageResult> {
  await mkdir(input.destination, { recursive: true, mode: 0o755 });
  const staged: StagedLibrary[] = [];
  const fallback: string[] = [];
  const missing: string[] = [];
  for (const [index, library] of input.libraries.entries()) {
    const file = join(input.destination, `${String(index)}-${library.name.replace(/[^A-Za-z0-9._-]/gu, "_")}-${library.version.replace(/[^A-Za-z0-9._-]/gu, "_")}.tgz`);
    const anchored = input.isBase || (input.anchor?.has(identityOf(library)) ?? false);
    const cached = anchored ? await tarballFromCache(input.workspaceRoot, library) : { kind: "absent" as const };
    if (cached.kind === "refused") return { ok: false, reason: cached.why, refused: true };
    if (cached.kind === "verified") {
      await writeFile(file, cached.bytes, { mode: 0o444 });
      staged.push({ library, via: "cache", file, integrity: library.integrity! });
      continue;
    }
    const folder = await copyFromWorkspace(input.repositoryDirectory, library, join(input.destination, `${String(index)}-package`));
    if (folder === undefined) { missing.push(library.name); continue; }
    const made = await tarballOf(dirname(folder), file);
    // The tarball (read-only) is the copy the round keeps; the folder it was made from is not needed again.
    await rm(dirname(folder), { recursive: true, force: true });
    staged.push({ library, via: "workspace", file, integrity: made.integrity });
    fallback.push(library.name);
  }
  if (missing.length > 0) return { ok: false, reason: NEEDS_PRIVATE_PACKAGES_REASON };
  return { ok: true, staged, fallback };
}

// ---- the lockfile, pointed at the staged tarballs for the length of the install

/**
 * The lockfile's text with each staged library's entries pointed at its tarball (`resolved: file:<path relative to the lockfile's folder>`, the integrity of the staged bytes). Everything else is as it was. The caller writes the original text back
 * once the install is done.
 */
export function pointLockfileAt(lockfileText: string, lockfileFolder: string, staged: readonly StagedLibrary[]): string {
  const lock = JSON.parse(lockfileText) as unknown;
  if (!isObject(lock)) throw new Error("the lockfile is not an object");
  const byIdentity = new Map(staged.map((entry) => [identityOf(entry.library), entry]));
  for (const entry of lockEntries(lock)) {
    const resolved = entry.holder.resolved;
    const version = entry.holder.version;
    if (typeof resolved !== "string" || typeof version !== "string") continue;
    const integrity = typeof entry.holder.integrity === "string" ? entry.holder.integrity : undefined;
    const target = byIdentity.get(identityOf({ name: entry.name, version, integrity }));
    if (target === undefined) continue;
    entry.holder.resolved = `file:${relative(lockfileFolder, target.file).split(sep).join("/")}`;
    entry.holder.integrity = target.integrity;
  }
  return `${JSON.stringify(lock, null, 2)}\n`;
}

/** `${NAME}` references in an `.npmrc` (an auth line such as `_authToken=${NPM_TOKEN}`): npm refuses a config whose variable is not set, so the install is given them EMPTY (never a token: a clean round holds none). */
export function npmrcVariableNames(text: string): string[] {
  return [...new Set([...text.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/gu)].map((match) => match[1]!))].sort();
}

export const privateLibraryFolderIn = (roundRoot: string): string => join(roundRoot, SANDBOX_CACHE_DIRECTORY, PRIVATE_LIBRARY_FOLDER);

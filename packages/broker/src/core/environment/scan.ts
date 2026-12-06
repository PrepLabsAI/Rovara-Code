// The scan of ONE repository of a project, over its code host (SCAN): pins the default branch head, lists the tree (one request), reads files at that commit through the bounded reader, and runs the pure scan under
// the thread guard (packages/environment). A result that read the repository (whole, or cut the same way every time) is memoised by (project, repository address, commit, scanner version) for 7 days, so the route, the session's start and SAVE's
// check get the same answer by construction; only this file writes that row. A host that cannot answer is `unavailable`, a cut tree listing is `partial`: neither guesses a command.
import { createHash } from "node:crypto";
import { INDEX_EXPIRY_ATTRIBUTE, type CodeHost, type DocumentStore, type HostScope, type OrgId } from "@agentx/contracts";
import { boundedReader, emptyScan, scanGuarded, SCANNER_VERSION, type ThreadEntry } from "@agentx/environment";
import { environmentScanKey, environmentScanLastKey, environmentScanRecentKey } from "./store.js";
import { SCAN_WORDS, ScanRepoSchema, type ScanRepo } from "@preplabsai/rovara-code-api";

const COMMIT = /^[a-f0-9]{40,64}$/u;
export const SCAN_MEMO_SECONDS = 7 * 86_400;
/** The last good scan of a repository is kept this long (a task that cannot ask the code host falls back on it). */
export const SCAN_LAST_GOOD_SECONDS = 30 * 86_400;
/** A call that could not be remembered is answered again, unchanged, for this long: one viewer's loop cannot drain the company's code host quota. */
export const SCAN_RECENT_SECONDS = 60;
const FILE_MAX_BYTES = 256 * 1024;
const HOST_TIMEOUT_MS = 8_000;

/** What the scan needs of a repository: its name in the project, its address and default branch, and its code host (the tree listing is optional on the port: a host without it is `unavailable`). */
export interface ScanRepositoryHandle {
  name: string;
  defaultBranch: string;
  repository: { url: string };
  scope: HostScope;
  host: Pick<CodeHost, "baseBranchHead" | "fileAtRevision"> & Partial<Pick<CodeHost, "repositoryTree" | "setupFileVersions">>;
}

/** The files whose presence or content decides which install line a repository gets (a lockfile or manifest of any ecosystem the scanner reads): a new, removed or changed one means the install lines may differ. */
export const INSTALL_DECIDING_NAMES: ReadonlySet<string> = new Set([
  "package.json", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "yarn.lock", "bun.lock", "bun.lockb",
  "pyproject.toml", "poetry.lock", "uv.lock", "requirements.txt", "requirements-dev.txt", "Pipfile", "Pipfile.lock",
  "Gemfile", "Gemfile.lock", "composer.json", "composer.lock", "Cargo.toml", "Cargo.lock", "go.mod", "go.sum", "pom.xml", "build.gradle", "build.gradle.kts",
]);
/** The most install-deciding files one repository's last good read records with their content ids; a repository with more is never confirmed by them. */
export const INSTALL_FILES_MAX = 300;
const OBJECT_ID = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u;

/** One install-deciding file at a commit: its path and the host's content id (git's blob id: the same bytes give the same id, here and in a checkout). */
export interface InstallFileVersion { path: string; id: string }

/**
 * Every install-deciding file (lockfiles and manifests, at any depth) at one commit with its content id, sorted by path, from ONE tree read. Undefined when the host cannot list content ids, cannot answer, cut the list, or there
 * are more than `INSTALL_FILES_MAX`: "not known" is never an empty set.
 */
export async function installFileVersionsAt(handle: Pick<ScanRepositoryHandle, "host" | "repository" | "scope">, revision: string): Promise<InstallFileVersion[] | undefined> {
  if (handle.host.setupFileVersions === undefined) return undefined;
  try {
    const read = await handle.host.setupFileVersions(handle.repository, revision, handle.scope, { match: (path) => INSTALL_DECIDING_NAMES.has(path.split("/").at(-1) ?? ""), max: INSTALL_FILES_MAX + 1, timeoutMs: HOST_TIMEOUT_MS });
    if (!read.complete || read.files.length > INSTALL_FILES_MAX || read.files.some((file) => !OBJECT_ID.test(file.id))) return undefined;
    return read.files.map((file) => ({ path: file.path, id: file.id })).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  } catch {
    return undefined;
  }
}

/** Whether two lists of install-deciding files are the same files with the same content. */
export const sameInstallFiles = (left: readonly InstallFileVersion[], right: readonly InstallFileVersion[]): boolean => left.length === right.length && left.every((file, index) => file.path === right[index]!.path && file.id === right[index]!.id);

export interface ScanDeps {
  store: Pick<DocumentStore, "get" | "put">;
  orgId: OrgId;
  project: string;
  now: () => number;
  /** The thread entry (a test or a laptop passes one; the broker finds its own). */
  entry?: ThreadEntry | undefined;
  log?: ((entry: Record<string, unknown>) => void) | undefined;
}

const urlHashOf = (url: string): string => createHash("sha256").update(url).digest("hex").slice(0, 16);
const memoKey = (deps: Pick<ScanDeps, "orgId" | "project">, url: string, commit: string) => environmentScanKey(deps.orgId, deps.project, urlHashOf(url), commit, SCANNER_VERSION);

/** `fresh`: the call is a second try (a task's own start): the minute's guard row is not read, so a host that answered `unavailable` a moment ago is asked again. */
export async function scanRepositoryOf(deps: ScanDeps, handle: ScanRepositoryHandle, options: { fresh?: boolean } = {}): Promise<ScanRepo> {
  const recentKey = environmentScanRecentKey(deps.orgId, deps.project, handle.name);
  try {
    const recent = options.fresh === true ? undefined : await deps.store.get(recentKey);
    const until = recent?.["until"];
    if (recent !== undefined && typeof until === "number" && until > deps.now()) {
      const read = ScanRepoSchema.safeParse(recent["scan"]);
      if (read.success) return read.data;
    }
  } catch { /* an unreadable guard row is no guard */ }
  const scan = await computeScan(deps, handle);
  // What was not remembered by commit (no scan at all: the host could not answer, the thread ended) is held for a minute.
  if (scan.digest === "") {
    try {
      await deps.store.put({ item: { ...recentKey, entityType: "ENV_SCAN", orgId: deps.orgId, project: deps.project, until: deps.now() + SCAN_RECENT_SECONDS * 1000, scan: JSON.parse(JSON.stringify(scan)) as never, [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(deps.now() / 1000) + 3_600 } });
    } catch { /* only a missed guard */ }
  }
  return scan;
}

/**
 * The last scan that read this repository, with the commit it was made at (written by `computeScan` each time a scan is remembered by commit). A row made for another address, of another scanner version, expired or
 * unreadable is nothing. Read through the schema, never trusted blindly.
 */
export async function lastGoodScanOf(deps: Pick<ScanDeps, "store" | "orgId" | "project" | "now">, handle: Pick<ScanRepositoryHandle, "name" | "repository">): Promise<{ scan: ScanRepo; commit: string; installFiles?: InstallFileVersion[] } | undefined> {
  try {
    const row = await deps.store.get(environmentScanLastKey(deps.orgId, deps.project, handle.name));
    const expires = row?.[INDEX_EXPIRY_ATTRIBUTE];
    if (row === undefined || typeof expires !== "number" || expires * 1000 <= deps.now() || row["urlHash"] !== urlHashOf(handle.repository.url)) return undefined;
    const read = ScanRepoSchema.safeParse(row["scan"]);
    const commit = row["commit"];
    if (!(read.success && read.data.digest !== "" && read.data.state !== "unavailable" && read.data.scannerVersion === SCANNER_VERSION && typeof commit === "string" && COMMIT.test(commit))) return undefined;
    const installFiles = installFilesOfRow(row["installFiles"]);
    return { scan: { ...read.data, repo: handle.name }, commit, ...(installFiles === undefined ? {} : { installFiles }) };
  } catch {
    return undefined;
  }
}

/** The install-deciding files a last-good row recorded, read strictly (anything else is "not recorded"). */
function installFilesOfRow(value: unknown): InstallFileVersion[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > INSTALL_FILES_MAX) return undefined;
  const files = value.map((entry) => (typeof entry === "object" && entry !== null ? entry as Record<string, unknown> : {}));
  return files.every((file) => typeof file["path"] === "string" && file["path"] !== "" && typeof file["id"] === "string" && OBJECT_ID.test(file["id"])) ? files.map((file) => ({ path: file["path"] as string, id: file["id"] as string })) : undefined;
}

/** The remembered scan of this repository at this commit, if there is a live one of this scanner version (read through the schema; the name is the project's own, so a repository renamed since reads under its new name). */
async function memoOf(deps: ScanDeps, key: ReturnType<typeof memoKey>, name: string): Promise<ScanRepo | undefined> {
  try {
    const memo = await deps.store.get(key);
    const expires = memo?.[INDEX_EXPIRY_ATTRIBUTE];
    if (memo === undefined || typeof expires !== "number" || expires * 1000 <= deps.now()) return undefined;
    const read = ScanRepoSchema.safeParse(memo["scan"]);
    return read.success && read.data.digest !== "" && read.data.scannerVersion === SCANNER_VERSION ? { ...read.data, repo: name } : undefined;
  } catch {
    return undefined; // an unreadable memo is a miss
  }
}

/**
 * What the code host the dispatcher holds says to every call: it has no GitHub App and reads no repository (aws/worker-machines/dispatcher-core.ts: `refusingCodeHost`). A read that fails with this was never made: the answer is the
 * same on every try, so it is told apart from a host that was asked and could not answer (beta 2026-12-06: every repository read of a task's preparation, which runs on the dispatcher, ended here).
 */
export const CODE_HOST_NOT_REACHED_HERE = "the code host is not reached from the dispatcher";
/** An `AgentXError`'s message is `CODE: sentence`, so the sentence is the end of it. */
export const hostNotReachedHere = (error: unknown): boolean => error instanceof Error && (error.message === CODE_HOST_NOT_REACHED_HERE || error.message.endsWith(`: ${CODE_HOST_NOT_REACHED_HERE}`));

/** What a failed read of the code host says about itself, in fixed words: the error's class and code, never its message (a message can name the repository); and whether the read was never made (`notReachedHere`). */
export function hostFailureOf(error: unknown): { errorClass: string; errorCode?: string; notReachedHere?: true } {
  const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : undefined;
  return { errorClass: error instanceof Error ? error.name : "unknown", ...(code === undefined ? {} : { errorCode: code.slice(0, 60) }), ...(hostNotReachedHere(error) ? { notReachedHere: true as const } : {}) };
}

async function computeScan(deps: ScanDeps, handle: ScanRepositoryHandle): Promise<ScanRepo> {
  const input = { repo: handle.name, commit: "" };
  let commit: string;
  try {
    commit = await handle.host.baseBranchHead(handle.repository, handle.defaultBranch, handle.scope);
  } catch (error) {
    // The scan answers "unavailable" for any cause. Beta 2026-12-06 could not tell a host that was down from one that was never asked: the cause is now logged (class and code only).
    deps.log?.({ event: "environment_scan.head_unavailable", repository: handle.name, ...hostFailureOf(error) });
    return emptyScan(input, "unavailable", SCAN_WORDS.unavailable);
  }
  if (!COMMIT.test(commit)) return emptyScan(input, "unavailable", SCAN_WORDS.unavailable);
  const key = memoKey(deps, handle.repository.url, commit);
  const remembered = await memoOf(deps, key, handle.name);
  if (remembered !== undefined) {
    // A memo made before the last-good row existed (or for an older commit) still becomes the fallback, once.
    if ((await lastGoodScanOf(deps, handle))?.commit !== commit) await keepLastGood(deps, handle, commit, remembered);
    return remembered;
  }
  if (handle.host.repositoryTree === undefined) return emptyScan({ ...input, commit }, "unavailable", SCAN_WORDS.unavailable);
  let tree;
  try {
    tree = await handle.host.repositoryTree(handle.repository, commit, handle.scope, { timeoutMs: HOST_TIMEOUT_MS });
  } catch (error) {
    deps.log?.({ event: "environment_scan.tree_unavailable", repository: handle.name, ...hostFailureOf(error) });
    return emptyScan({ ...input, commit }, "unavailable", SCAN_WORDS.unavailable);
  }
  // Files only: a symbolic link or a submodule is never read.
  const paths = tree.entries.filter((entry) => entry.kind === "file").map((entry) => entry.path);
  const bounded = boundedReader(paths, (path) => handle.host.fileAtRevision(handle.repository, path, commit, handle.scope, { maxBytes: FILE_MAX_BYTES, timeoutMs: HOST_TIMEOUT_MS }));
  const reader = tree.complete ? bounded.reader : { ...bounded.reader, truncated: true };
  const scan = await scanGuarded(reader, { repo: handle.name, commit }, deps.entry === undefined ? {} : { entry: deps.entry });
  // The host answered (the commit and the files were read) but the guard could not run the scan: not an outage of the code host. `scan-thread.js` must ship beside every Lambda that scans (infra `packagedFunction` builtFiles).
  if (scan.state === "unavailable") deps.log?.({ event: "environment_scan.guard_unavailable", repository: handle.name, words: scan.words });
  // A whole or a deterministically cut scan (a cut tree, a cap) is the same answer next time; one that was ended by the clock or the guard has no digest and is not.
  if (scan.digest !== "") {
    try {
      await deps.store.put({ item: { ...key, entityType: "ENV_SCAN", orgId: deps.orgId, project: deps.project, scan: JSON.parse(JSON.stringify(scan)) as never, [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(deps.now() / 1000) + SCAN_MEMO_SECONDS } });
    } catch { /* a memo that cannot be written is only a miss next time */ }
    await keepLastGood(deps, handle, commit, scan);
  }
  return scan;
}

/**
 * Remembers this scan as the repository's last good one (a fallback for a task that cannot ask the code host later), with the install-deciding files at that commit and their content ids when the host can list them (one cached
 * tree read; a task that cannot even name the base commit later checks its own checkout against them before it installs). Only a scan that read the repository; a row that cannot be written changes nothing.
 */
async function keepLastGood(deps: ScanDeps, handle: ScanRepositoryHandle, commit: string, scan: ScanRepo): Promise<void> {
  if (scan.digest === "" || scan.state === "unavailable") return;
  try {
    const installFiles = await installFileVersionsAt(handle, commit);
    await deps.store.put({ item: {
      ...environmentScanLastKey(deps.orgId, deps.project, handle.name), entityType: "ENV_SCAN", orgId: deps.orgId, project: deps.project, urlHash: urlHashOf(handle.repository.url), commit, scan: JSON.parse(JSON.stringify(scan)) as never,
      ...(installFiles === undefined || installFiles.length === 0 ? {} : { installFiles: installFiles as never }), [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(deps.now() / 1000) + SCAN_LAST_GOOD_SECONDS,
    } });
  } catch { /* only a missed fallback */ }
}

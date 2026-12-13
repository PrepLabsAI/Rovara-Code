// TOOL-STORE, Go: the exact Go release a go.mod names, for a go.mod that asks for a newer Go than the image's (beta trial 4: `go 1.27.5` against the image's 1.26.12; a sealed round has no network, so `go` cannot fetch a toolchain itself).
// Design: the same trusted-store discipline as tool-store.ts (a folder of the machine, outside every workspace, written only by this worker process, mounted read-only into every sandbox, finished by a marker), with one difference
// from a manifest line: any release a go.mod can name is installable, so there is no pinned line. What stands in for it is Go's own published release list:
//   - the list is `https://go.dev/dl/?mode=json&include=all`, fetched by the worker over https; the release must be in it, as a stable linux-amd64 archive named exactly `go<version>.linux-amd64.tar.gz`, with a SHA-256 and a size;
//   - the archive is downloaded from `https://go.dev/dl/<that name>` (go.dev answers with a 302 to dl.google.com; both names are on the default allow list), by this worker and never by a sandbox, and kept only when its size and
//     SHA-256 are the list's. Nothing in the URL, the name or the version comes from the list's text or from a repository: the version must match a strict pattern, the URL is built here.
// A go.mod that names `go 1.27` (a language version) is served by release 1.27.0, the first that satisfies it. The install is never "latest"; a repository's own words choose the release, nothing else does.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { consoleInstallLog, downloadFailureWords, firstLine, REAL_IO, STORE_MARKER, ToolArchiveMismatchError, type InstallLog, type StoreIo, type StoreView } from "./tool-store.js";

const run = promisify(execFile);

export const GO_RELEASE_LIST_URL = "https://go.dev/dl/?mode=json&include=all";
const GO_DOWNLOAD_BASE = "https://go.dev/dl/";
/** The release list is about 2.3 MB today (every release since 1.0, with every file). */
const LIST_LIMIT = 16 << 20;
/** The most bytes a Go archive may have (the biggest today is about 80 MB). */
const ARCHIVE_LIMIT = 400 << 20;
const SPEC = /^(\d{1,2})\.(\d{1,3})(?:\.(\d{1,3}))?$/u;
const HEX64 = /^[0-9a-f]{64}$/u;

/** The release list has no stable linux-amd64 archive for the version: go.dev has never published it (or not for this platform). Nothing was installed. */
export class GoReleaseUnknownError extends Error {
  constructor(readonly version: string) {
    super(`go.dev/dl does not list Go ${version} for linux-amd64`);
    this.name = "GoReleaseUnknownError";
  }
}

/** The exact release a go.mod version means (`1.27.5` is itself; `1.27` is `1.27.0`), or undefined when it is not a plain version. */
export function exactGoVersion(spec: string): string | undefined {
  const parts = SPEC.exec(spec.trim());
  return parts === null ? undefined : `${parts[1]!}.${parts[2]!}.${parts[3] ?? "0"}`;
}

/** The URL of a release's archive. A pure function of the version (never of text from the list or from a repository). */
export const goArchiveName = (version: string): string => `go${version}.linux-amd64.tar.gz`;
export const goArchiveUrl = (version: string): string => `${GO_DOWNLOAD_BASE}${goArchiveName(version)}`;

/** What the release list publishes for one release's archive. */
export interface GoRelease { version: string; sha256: string; bytes: number }

/** The published archive of `version` in the release list's text, or undefined when the list does not have it as a stable linux-amd64 archive with a full SHA-256 and a plausible size. */
export function goReleaseIn(listText: string, version: string): GoRelease | undefined {
  let list: unknown;
  try { list = JSON.parse(listText); } catch { throw new Error("the release list is not JSON"); }
  if (!Array.isArray(list)) throw new Error("the release list is not a list");
  for (const release of list as Array<Record<string, unknown>>) {
    if (release?.["version"] !== `go${version}` || release["stable"] !== true || !Array.isArray(release["files"])) continue;
    for (const file of release["files"] as Array<Record<string, unknown>>) {
      const found = publishedArchive(file, version);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

/** One file of a release: the linux-amd64 archive of `version` with a full SHA-256 and a plausible size, or undefined. */
function publishedArchive(file: Record<string, unknown> | undefined, version: string): GoRelease | undefined {
  if (file?.["os"] !== "linux" || file["arch"] !== "amd64" || file["kind"] !== "archive" || file["filename"] !== goArchiveName(version)) return undefined;
  const { sha256, size } = file;
  if (typeof sha256 !== "string" || !HEX64.test(sha256) || typeof size !== "number" || !Number.isInteger(size) || size < 1 || size > ARCHIVE_LIMIT) return undefined;
  return { version, sha256, bytes: size };
}

/** `<store>/go/<version>`. */
export const goFolder = (root: string, version: string): string => join(root, "go", version);

/** The folder of an installed release (a real directory with `bin/go`, whose marker names this release's URL and a full SHA-256), or undefined. Synchronous, like installedRoot. */
export function installedGo(root: string, version: string): string | undefined {
  const folder = goFolder(root, version);
  try {
    if (!lstatSync(folder).isDirectory() || !lstatSync(join(folder, "bin", "go")).isFile()) return undefined;
    const marker = JSON.parse(readFileSync(join(folder, STORE_MARKER), "utf8")) as { tool?: unknown; version?: unknown; url?: unknown; sha256?: unknown };
    return marker.tool === "go" && marker.version === version && marker.url === goArchiveUrl(version) && typeof marker.sha256 === "string" && HEX64.test(marker.sha256) ? folder : undefined;
  } catch { return undefined; }
}

const INFLIGHT = new Map<string, Promise<string>>();

/**
 * Installs Go `version` into the store and returns its folder (already installed: at once). Throws `GoReleaseUnknownError` (not in go.dev's list), `ToolArchiveMismatchError` (the download is not the list's size or SHA-256; nothing is kept)
 * or the download's own error (`ToolDownloadError`: which host did not answer). One install of a release at a time in this process.
 */
export function installGo(root: string, version: string, io: StoreIo = REAL_IO): Promise<string> {
  const done = installedGo(root, version);
  if (done !== undefined) return Promise.resolve(done);
  const folder = goFolder(root, version);
  const running = INFLIGHT.get(folder);
  if (running !== undefined) return running;
  const job = installNow(root, version, folder, io).finally(() => INFLIGHT.delete(folder));
  INFLIGHT.set(folder, job);
  return job;
}

async function installNow(root: string, version: string, folder: string, io: StoreIo): Promise<string> {
  if (io.text === undefined) throw new Error("this store cannot read go.dev's release list");
  const work = join(root, ".tmp", randomUUID());
  try {
    const release = goReleaseIn(await io.text(GO_RELEASE_LIST_URL, LIST_LIMIT), version);
    if (release === undefined) throw new GoReleaseUnknownError(version);
    await mkdir(work, { recursive: true, mode: 0o755 });
    const archive = join(work, "archive");
    const measured = await io.download(goArchiveUrl(version), archive, release.bytes);
    if (measured.bytes !== release.bytes) throw new ToolArchiveMismatchError({ tool: "go", version }, "size");
    if (measured.sha256 !== release.sha256) throw new ToolArchiveMismatchError({ tool: "go", version }, "checksum");
    const unpacked = join(work, "unpacked");
    await io.extract(archive, unpacked, 1);
    if (!lstatSync(join(unpacked, "bin", "go")).isFile()) throw new Error("the archive holds no bin/go");
    await writeFile(join(unpacked, STORE_MARKER), `${JSON.stringify({ tool: "go", version, release: `go${version}`, url: goArchiveUrl(version), sha256: release.sha256 })}\n`);
    await run("chmod", ["-R", "go-w", unpacked]);
    await mkdir(join(root, "go"), { recursive: true, mode: 0o755 });
    // A folder that is there without a matching marker is a failed or older install: it is replaced, never read.
    await rm(folder, { recursive: true, force: true });
    await rename(unpacked, folder);
    return folder;
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** The words after `needs Go 1.27.5; ` for an install that did not finish. The real reason where the worker knows it (a host that did not answer, a list without the release, a download that did not match); one fixed sentence otherwise. */
export function goFailureWords(error: unknown): string {
  if (error instanceof GoReleaseUnknownError) return "go.dev's release list does not have it";
  if (error instanceof ToolArchiveMismatchError) return "its download did not match the checksum go.dev publishes";
  return downloadFailureWords(error) ?? "Rovara could not install it into its tool store";
}

/** The Go part of a store view: `goToolchain(spec)` installs the release a go.mod names (once) and answers its folder, or why it could not be had. Never throws; a failure is also written to the worker's log with the real error. */
export function goStoreView(root: string, io: StoreIo = REAL_IO, log: InstallLog = consoleInstallLog): Pick<StoreView, "goToolchain"> {
  return {
    async goToolchain(spec) {
      const version = exactGoVersion(spec);
      if (version === undefined) return { failed: "Rovara cannot read that version" };
      try { return { root: await installGo(root, version, io), version }; }
      catch (error) {
        const failed = goFailureWords(error);
        try { log({ event: "tool-store.install_failed", tool: "go", version, reason: failed, error: firstLine(error) }); } catch { /* the log is best effort */ }
        return { failed };
      }
    },
  };
}

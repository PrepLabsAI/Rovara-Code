// TOOL-STORE: the trusted, read-only toolchain store. Design: briefs one-plan-1210/TOOL-STORE-DESIGN-1212.md.
//
// A task's agent can write the whole workspace, `.agentx-cache` included (home-cache.ts), so a compiler, a test runner or a tool's config that a proof round finds there proves nothing. The store is the one place a proof round finds
// tools that are not in the image:
//   - a directory of the MACHINE, outside every workspace (`AGENTX_TOOL_STORE`; boot.sh makes it on an EC2 worker), written only by this worker process and mounted READ-ONLY into every sandbox (task-sandbox.ts, check-sandbox.ts);
//   - filled only by `installTool`, from the pinned manifest (tool-manifest.ts): one official archive per entry, downloaded by the worker (never by a sandbox), accepted only when its size and SHA-256 are the manifest's, unpacked
//     into a folder of its own and marked with the checksum it was installed from. A marker that does not match the manifest line (or no marker) means the folder is not installed;
//   - read by the selector (runtime-select.ts), which puts a store folder on PATH only for a version that a repository's own files ask for and that this file says is installed.
// Nothing here reads a repository, a task or the workspace. Without a store (a laptop that did not set it) nothing is offered from it and the image's tools are all there is.
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { createWriteStream, readFileSync, lstatSync } from "node:fs";
import { mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, normalize } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { agentXError } from "@agentx/contracts";
import { TOOL_MANIFEST, entriesOf, type StoreTool, type ToolEntry } from "./tool-manifest.js";

const run = promisify(execFile);

/** The machine's tool store folder. Set by boot.sh on an EC2 worker and by `rovara up` on a laptop; absent: no store. */
export const TOOL_STORE_ENVIRONMENT = "AGENTX_TOOL_STORE";
const PLAIN_PATH = /^\/[A-Za-z0-9_./-]{1,200}$/u;
/** The file that says a folder is a finished install, and of which manifest line. */
export const STORE_MARKER = ".rovara-tool.json";
const DOWNLOAD_TIMEOUT_MS = 20 * 60_000;

/** The store folder named by the environment, or undefined when it is not set. A value that is not a plain absolute path (a space, `..`, a relative path) is refused, so it can never become a mount option or a PATH entry by accident. */
export function toolStoreRoot(environment: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = environment[TOOL_STORE_ENVIRONMENT];
  if (value === undefined || value === "") return undefined;
  const path = value.replace(/\/+$/u, "");
  if (!isAbsolute(path) || !PLAIN_PATH.test(path) || normalize(path) !== path || path.split("/").includes("..")) throw agentXError("CONFIG_INVALID", `${TOOL_STORE_ENVIRONMENT} is not a plain absolute path`);
  return path;
}

/** Where an entry is installed: `<store>/<tool>/<version>`. A pure function of the manifest line, never of text from elsewhere. */
export const storeFolder = (root: string, entry: Pick<ToolEntry, "tool" | "version">): string => join(root, entry.tool, entry.version);

/** The folder when `entry` is installed there (a real directory whose marker holds this manifest line's checksum), else undefined. Synchronous: the selector asks it for every command. */
export function installedRoot(root: string, entry: ToolEntry): string | undefined {
  const folder = storeFolder(root, entry);
  try {
    if (!lstatSync(folder).isDirectory()) return undefined;
    const marker = JSON.parse(readFileSync(join(folder, STORE_MARKER), "utf8")) as { sha256?: unknown; release?: unknown };
    return marker.sha256 === entry.sha256 && marker.release === entry.release ? folder : undefined;
  } catch { return undefined; }
}

/** A download that was not what the manifest names. Nothing was installed. */
export class ToolArchiveMismatchError extends Error {
  constructor(entry: { tool: string; version: string }, readonly reason: "size" | "checksum") {
    super(`the ${entry.tool} ${entry.version} archive does not match its pinned ${reason}; nothing was installed`);
    this.name = "ToolArchiveMismatchError";
  }
}

/** The effects of an install, so a test can serve its own archive. Production uses `REAL_IO`. */
export interface StoreIo {
  /** Writes the archive at `url` to `to` and returns what it measured: byte count, SHA-256 and (the real one) SHA-512. Never writes more than `limit + 1` bytes. */
  download(url: string, to: string, limit: number): Promise<{ bytes: number; sha256: string; sha512?: string }>;
  /** The text of a vendor's published checksum file (a few hundred bytes at most). Only the distributions (Gradle, Maven) use it. */
  checksum?(url: string): Promise<string>;
  /** The text of a vendor's published list (at most `limit` bytes; more is an error). Only the Go release list (go.dev/dl) uses it. */
  text?(url: string, limit: number): Promise<string>;
  /** Unpacks a zip into the new folder `into`. Only the Maven distribution uses it. */
  unzip?(archive: string, into: string): Promise<void>;
  /** Unpacks an archive (tar, gzip or xz) into the new folder `into`, dropping `strip` leading path parts. */
  extract(archive: string, into: string, strip: number): Promise<void>;
  /** Runs Rust's `install.sh` from the unpacked folder into `prefix`. Fixed arguments. */
  rustInstall(unpacked: string, prefix: string): Promise<void>;
}

/** A download that did not arrive, with the host that did not answer (a redirect's target is named, not the first URL) and how it failed. Nothing was installed. */
export class ToolDownloadError extends Error {
  constructor(readonly host: string, readonly kind: "blocked" | "timed_out" | "status" | "other", readonly status?: number) {
    super(`the download from ${host} ${kind === "status" ? `answered ${String(status)}` : kind === "timed_out" ? "timed out" : kind === "blocked" ? "was blocked or refused" : "failed"}`);
    this.name = "ToolDownloadError";
  }
}

const MAX_REDIRECTS = 5;
const HOST_WORDS = /^[a-z0-9.-]{1,60}$/u;
const hostOf = (url: string): string => { const host = new URL(url).hostname.toLowerCase(); return HOST_WORDS.test(host) ? host : "an address Rovara cannot name"; };
/** A fetch that fails before an answer: a timeout, or a name or connection that was refused (the DNS firewall answers NXDOMAIN for a host that is not allowed: `ENOTFOUND`). */
const failureKind = (error: unknown): "blocked" | "timed_out" | "other" => {
  const name = error instanceof Error ? error.name : "";
  if (name === "TimeoutError" || name === "AbortError") return "timed_out";
  return error instanceof TypeError ? "blocked" : "other";
};

/**
 * `fetch`, following redirects ONE HOP AT A TIME (https only, at most five) so a failure names the host it happened at: `services.gradle.org` answers with a 301 to `downloads.gradle.org`, and a firewall that blocks the second name
 * must say that name, not the first. Throws `ToolDownloadError`; returns a response that is ok and has a body.
 */
export async function fetchFollowing(url: string, timeoutMs: number, fetcher: typeof fetch = fetch): Promise<Response> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const host = hostOf(current);
    let response: Response;
    try { response = await fetcher(current, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs) }); }
    catch (error) { throw new ToolDownloadError(host, failureKind(error)); }
    if (response.status >= 300 && response.status < 400) { current = await redirectTarget(response, current, host); continue; }
    if (!response.ok || response.body === null) { await response.body?.cancel().catch(() => undefined); throw new ToolDownloadError(host, "status", response.status); }
    return response;
  }
  throw new ToolDownloadError(hostOf(current), "other");
}

/** Where a redirect leads (https only); a redirect with no usable place is an answer that failed. */
async function redirectTarget(response: Response, from: string, host: string): Promise<string> {
  await response.body?.cancel().catch(() => undefined);
  const location = response.headers.get("location");
  let next: URL | undefined;
  try { next = location === null ? undefined : new URL(location, from); } catch { next = undefined; }
  if (next === undefined || next.protocol !== "https:") throw new ToolDownloadError(host, "status", response.status);
  return next.toString();
}

/** The words after `needs Gradle 8.14.9; ` for a download that did not arrive (at most 140 characters, no text of a response), or undefined for any other error. */
export function downloadFailureWords(error: unknown): string | undefined {
  if (!(error instanceof ToolDownloadError)) return undefined;
  switch (error.kind) {
    case "blocked": return `the download from ${error.host} was blocked`;
    case "timed_out": return `the download from ${error.host} timed out`;
    case "status": return `the download from ${error.host} answered ${String(error.status)}`;
    default: return `the download from ${error.host} failed`;
  }
}

export const REAL_IO: StoreIo = {
  async download(url, to, limit) {
    const response = await fetchFollowing(url, DOWNLOAD_TIMEOUT_MS);
    const hash = createHash("sha256");
    const hash512 = createHash("sha512");
    let bytes = 0;
    const measure = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        bytes += chunk.length;
        if (bytes > limit) { done(new Error("the download is larger than the manifest says")); return; }
        hash.update(chunk);
        hash512.update(chunk);
        done(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body as never), measure, createWriteStream(to, { flags: "wx", mode: 0o600 }));
    return { bytes, sha256: hash.digest("hex"), sha512: hash512.digest("hex") };
  },
  async checksum(url) {
    const response = await fetchFollowing(url, 60_000);
    return (await response.text()).slice(0, 4_096);
  },
  async text(url, limit) {
    const response = await fetchFollowing(url, 120_000);
    const decoder = new TextDecoder();
    let text = "";
    let bytes = 0;
    for await (const chunk of Readable.fromWeb(response.body as never) as AsyncIterable<Uint8Array>) {
      bytes += chunk.length;
      if (bytes > limit) throw new Error("the list is larger than expected");
      text += decoder.decode(chunk, { stream: true });
    }
    return text + decoder.decode();
  },
  async unzip(archive, into) {
    await mkdir(into, { recursive: true });
    await run("unzip", ["-q", archive, "-d", into], { maxBuffer: 1 << 20 });
  },
  async extract(archive, into, strip) {
    await mkdir(into, { recursive: true });
    await run("tar", ["-xf", archive, "-C", into, `--strip-components=${String(strip)}`, "--no-same-owner"], { maxBuffer: 1 << 20 });
  },
  async rustInstall(unpacked, prefix) {
    await run("sh", ["./install.sh", `--prefix=${prefix}`, "--components=rustc,cargo,rust-std-x86_64-unknown-linux-gnu", "--disable-ldconfig"], { cwd: unpacked, maxBuffer: 1 << 20, env: { PATH: "/usr/bin:/bin" } });
  },
};

const INFLIGHT = new Map<string, Promise<string>>();

/**
 * Installs one manifest entry into the store and returns its folder (already installed: returns it at once). The archive goes to a folder of its own under `<store>/.tmp`, is measured while it is written, and is unpacked
 * only when its size and SHA-256 equal the manifest's; otherwise it is deleted and `ToolArchiveMismatchError` is thrown with nothing left in the store. The finished folder is renamed into place whole, so a reader never sees half a tool.
 * Runs in the worker, never in a sandbox. One install of a folder at a time in this process.
 */
export function installTool(root: string, entry: ToolEntry, io: StoreIo = REAL_IO): Promise<string> {
  const folder = storeFolder(root, entry);
  const done = installedRoot(root, entry);
  if (done !== undefined) return Promise.resolve(done);
  const running = INFLIGHT.get(folder);
  if (running !== undefined) return running;
  const job = install(root, entry, folder, io).finally(() => INFLIGHT.delete(folder));
  INFLIGHT.set(folder, job);
  return job;
}

async function install(root: string, entry: ToolEntry, folder: string, io: StoreIo): Promise<string> {
  const work = join(root, ".tmp", randomUUID());
  try {
    await mkdir(work, { recursive: true, mode: 0o755 });
    const archive = join(work, "archive");
    const measured = await io.download(entry.url, archive, entry.bytes);
    if (measured.bytes !== entry.bytes) throw new ToolArchiveMismatchError(entry, "size");
    if (measured.sha256 !== entry.sha256) throw new ToolArchiveMismatchError(entry, "checksum");
    const unpacked = join(work, "unpacked");
    await io.extract(archive, unpacked, entry.strip);
    let finished = unpacked;
    if (entry.install === "rust-install-sh") {
      finished = join(work, "installed");
      await io.rustInstall(unpacked, finished);
    }
    await writeFile(join(finished, STORE_MARKER), `${JSON.stringify({ tool: entry.tool, version: entry.version, release: entry.release, sha256: entry.sha256 })}\n`);
    await run("chmod", ["-R", "go-w", finished]);
    await mkdir(join(root, entry.tool), { recursive: true, mode: 0o755 });
    // A folder that is there without a matching marker is a failed or older install: it is replaced, never read.
    await rm(folder, { recursive: true, force: true });
    await rename(finished, folder);
    return folder;
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}

// ---- Build tool distributions (Gradle, Maven): what a project's wrapper (`./gradlew`, `./mvnw`) runs. A proof command's homes are clean, so the wrapper finds no distribution of its own and a sealed round
// cannot download one (proof-wrappers.ts). There is one per version a repository can name, so they are not lines of the manifest: the version picks the vendor's own URL, and the vendor's own published checksum (Gradle's
// `.sha256` beside each distribution, Maven Central's `.sha512`) is fetched by the worker over https and must equal the bytes. Nothing of the repository chooses the URL; it supplies only a version that matches a strict pattern.

/** A Gradle distribution is keyed `<version>-bin` or `<version>-all`; a Maven one by its version. */
export type DistributionTool = "gradle" | "maven";
export interface DistributionSpec {
  tool: DistributionTool;
  key: string;
  url: string;
  checksumUrl: string;
  algorithm: "sha256" | "sha512";
  /** The archive's file name, as the wrapper names it (`gradle-8.14-bin.zip`, `apache-maven-3.9.9-bin.zip`). */
  archiveName: string;
  /** The most bytes the archive may have. */
  limit: number;
  /** Maven: also unpacked into `home` (the only-script `mvnw` runs an unpacked distribution; Gradle's wrapper unpacks the zip itself). */
  unpack: boolean;
}

const GRADLE_KEY = /^(\d{1,2}\.\d{1,3}(?:\.\d{1,3})?(?:-(?:rc|milestone)-\d{1,2})?)-(bin|all)$/u;
const MAVEN_KEY = /^\d{1,2}\.\d{1,3}\.\d{1,3}(?:-(?:alpha|beta|rc)-\d{1,2})?$/u;

/** The vendor's distribution for a key, or undefined when the key is not one of the patterns. */
export function distributionSpec(tool: DistributionTool, key: string): DistributionSpec | undefined {
  if (tool === "gradle") {
    if (!GRADLE_KEY.test(key)) return undefined;
    const url = `https://services.gradle.org/distributions/gradle-${key}.zip`;
    return { tool, key, url, checksumUrl: `${url}.sha256`, algorithm: "sha256", archiveName: `gradle-${key}.zip`, limit: 400 << 20, unpack: false };
  }
  if (!MAVEN_KEY.test(key)) return undefined;
  const url = `https://repo.maven.apache.org/maven2/org/apache/maven/apache-maven/${key}/apache-maven-${key}-bin.zip`;
  return { tool, key, url, checksumUrl: `${url}.sha512`, algorithm: "sha512", archiveName: `apache-maven-${key}-bin.zip`, limit: 64 << 20, unpack: true };
}

/** An installed distribution: its archive, its unpacked home (Maven) and the archive's SHA-256 (what a repository's `distributionSha256Sum` is compared with). */
export interface InstalledDistribution { folder: string; archive: string; home?: string; sha256: string }

/** The installed distribution, or undefined (no folder, or no marker for this URL: a failed or older install). Synchronous, like installedRoot. */
export function installedDistribution(root: string, spec: DistributionSpec): InstalledDistribution | undefined {
  const folder = join(root, spec.tool, spec.key);
  try {
    if (!lstatSync(folder).isDirectory()) return undefined;
    const marker = JSON.parse(readFileSync(join(folder, STORE_MARKER), "utf8")) as { url?: unknown; sha256?: unknown };
    if (marker.url !== spec.url || typeof marker.sha256 !== "string" || !/^[0-9a-f]{64}$/u.test(marker.sha256)) return undefined;
    return { folder, archive: join(folder, spec.archiveName), ...(spec.unpack ? { home: join(folder, "home") } : {}), sha256: marker.sha256 };
  } catch { return undefined; }
}

/** Installs a distribution (already installed: returns it at once): the published checksum first, then the archive, kept only when its hash is that checksum. Same folder discipline as installTool. */
export async function installDistribution(root: string, spec: DistributionSpec, io: StoreIo = REAL_IO): Promise<InstalledDistribution> {
  const done = installedDistribution(root, spec);
  if (done !== undefined) return done;
  const folder = join(root, spec.tool, spec.key);
  const running = INFLIGHT.get(folder);
  if (running !== undefined) { await running; const again = installedDistribution(root, spec); if (again !== undefined) return again; throw new Error("the install did not finish"); }
  const job = installDistributionNow(root, spec, folder, io).finally(() => INFLIGHT.delete(folder));
  INFLIGHT.set(folder, job);
  await job;
  const installed = installedDistribution(root, spec);
  if (installed === undefined) throw new Error("the install did not finish");
  return installed;
}

async function installDistributionNow(root: string, spec: DistributionSpec, folder: string, io: StoreIo): Promise<string> {
  if (io.checksum === undefined || (spec.unpack && io.unzip === undefined)) throw new Error("this store cannot fetch checksums");
  const work = join(root, ".tmp", randomUUID());
  try {
    const published = new RegExp(`^([0-9a-f]{${spec.algorithm === "sha256" ? "64" : "128"}})(?:\\s|$)`, "iu").exec((await io.checksum(spec.checksumUrl)).trim())?.[1]?.toLowerCase();
    if (published === undefined) throw new ToolArchiveMismatchError({ tool: spec.tool, version: spec.key }, "checksum");
    const finished = join(work, "finished");
    await mkdir(finished, { recursive: true, mode: 0o755 });
    const archive = join(finished, spec.archiveName);
    const measured = await io.download(spec.url, archive, spec.limit);
    if (measured.bytes > spec.limit) throw new ToolArchiveMismatchError({ tool: spec.tool, version: spec.key }, "size");
    if ((spec.algorithm === "sha256" ? measured.sha256 : measured.sha512) !== published) throw new ToolArchiveMismatchError({ tool: spec.tool, version: spec.key }, "checksum");
    if (spec.unpack) {
      // The zip holds one folder (`apache-maven-3.9.9/`); it becomes `home`.
      const unpacked = join(work, "unpacked");
      await io.unzip!(archive, unpacked);
      const tops = await readdir(unpacked);
      if (tops.length !== 1) throw new Error("the distribution is not one folder");
      await rename(join(unpacked, tops[0]!), join(finished, "home"));
    }
    await writeFile(join(finished, STORE_MARKER), `${JSON.stringify({ tool: spec.tool, version: spec.key, url: spec.url, sha256: measured.sha256, [spec.algorithm]: published })}\n`);
    await run("chmod", ["-R", "go-w", finished]);
    await mkdir(join(root, spec.tool), { recursive: true, mode: 0o755 });
    await rm(folder, { recursive: true, force: true });
    await rename(finished, folder);
    return folder;
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** What the selector asks of the store: what it can offer, what is installed, and an install. `install` never throws: a tool that could not be installed is simply not available, with one fixed sentence. */
export interface StoreView {
  /** The versions of `tool` the manifest can put in the store (installed or not), in manifest order. */
  offered(tool: StoreTool): string[];
  /** The folder of an installed `tool` `version`, or undefined. */
  root(tool: StoreTool, version: string): string | undefined;
  /** Installs `tool` `version` from the manifest (outside every sandbox); resolves to its folder, or to why it could not be (the words that follow `needs Java 8; `). */
  install(tool: StoreTool, version: string): Promise<{ root: string } | { failed: string }>;
  /**
   * A Gradle or Maven distribution (installed on first need, outside every sandbox), or why it could not be had. Optional: a view without it offers none. `detail`: the REAL reason, in words that follow `needs Gradle 8.14.9; `
   * ("the download from downloads.gradle.org was blocked"), set when the worker knows it (a download that did not arrive, a checksum that did not match); absent for any other failure, which reads the fixed sentence.
   */
  distribution?(tool: DistributionTool, key: string): Promise<InstalledDistribution | { failed: string; detail?: string }>;
  /**
   * The Go release a go.mod names (tool-store-go.ts): installed on first need, outside every sandbox, from go.dev's own release list with its SHA-256, or why it could not be had (the words that follow `needs Go 1.27.5; `).
   * `version` is the exact release that was installed (`go 1.27` is release 1.27.0). Optional: a view without it offers no Go beyond the image's.
   */
  goToolchain?(spec: string): Promise<{ root: string; version: string } | { failed: string }>;
}

/** Where an install that failed is said, for the worker's log: one JSON line a person can read in CloudWatch. `reason` is the worker's own words; `error` the first line of what was thrown (never a response body). */
export type InstallLog = (event: { event: "tool-store.install_failed"; tool: string; version: string; reason: string; error: string }) => void;
export const consoleInstallLog: InstallLog = (event) => { console.log(JSON.stringify({ component: "worker", ...event })); };
export const firstLine = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 200);

export function createStoreView(root: string, manifest: readonly ToolEntry[] = TOOL_MANIFEST, io: StoreIo = REAL_IO, log: InstallLog = consoleInstallLog): StoreView {
  const find = (tool: StoreTool, version: string): ToolEntry | undefined => entriesOf(tool, manifest).find((entry) => entry.version === version);
  return {
    offered: (tool) => entriesOf(tool, manifest).map((entry) => entry.version),
    root: (tool, version) => { const entry = find(tool, version); return entry === undefined ? undefined : installedRoot(root, entry); },
    async install(tool, version) {
      const entry = find(tool, version);
      if (entry === undefined) return { failed: "Rovara's tool list does not have it" };
      try { return { root: await installTool(root, entry, io) }; }
      catch (error) {
        const failed = error instanceof ToolArchiveMismatchError ? "its download did not match the checksum Rovara pins" : downloadFailureWords(error) ?? "Rovara could not install it into its tool store";
        safely(() => log({ event: "tool-store.install_failed", tool, version, reason: failed, error: firstLine(error) }));
        return { failed };
      }
    },
    async distribution(tool, key) {
      const spec = distributionSpec(tool, key);
      if (spec === undefined) return { failed: "Rovara cannot read that version" };
      try { return await installDistribution(root, spec, io); }
      catch (error) {
        const detail = error instanceof ToolArchiveMismatchError ? "its download did not match the vendor's published checksum" : downloadFailureWords(error);
        const failed = detail ?? "Rovara could not install it into its tool store";
        // The real reason goes to the worker's log, whatever the check later says.
        safely(() => log({ event: "tool-store.install_failed", tool, version: key, reason: failed, error: firstLine(error) }));
        return { failed, ...(detail === undefined ? {} : { detail }) };
      }
    },
  };
}

/** A log that throws must never turn a failed install into a thrown one. */
function safely(work: () => void): void { try { work(); } catch { /* the log is best effort */ } }

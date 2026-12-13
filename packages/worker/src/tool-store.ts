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
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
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
  constructor(entry: Pick<ToolEntry, "tool" | "version">, readonly reason: "size" | "checksum") {
    super(`the ${entry.tool} ${entry.version} archive does not match its pinned ${reason}; nothing was installed`);
    this.name = "ToolArchiveMismatchError";
  }
}

/** The effects of an install, so a test can serve its own archive. Production uses `REAL_IO`. */
export interface StoreIo {
  /** Writes the archive at `url` to `to` and returns what it measured: byte count and SHA-256. Never writes more than `limit + 1` bytes. */
  download(url: string, to: string, limit: number): Promise<{ bytes: number; sha256: string }>;
  /** Unpacks an archive (tar, gzip or xz) into the new folder `into`, dropping `strip` leading path parts. */
  extract(archive: string, into: string, strip: number): Promise<void>;
  /** Runs Rust's `install.sh` from the unpacked folder into `prefix`. Fixed arguments. */
  rustInstall(unpacked: string, prefix: string): Promise<void>;
}

export const REAL_IO: StoreIo = {
  async download(url, to, limit) {
    const response = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (!response.ok || response.body === null || !response.url.startsWith("https://")) throw new Error(`the download answered ${String(response.status)}`);
    const hash = createHash("sha256");
    let bytes = 0;
    const measure = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        bytes += chunk.length;
        if (bytes > limit) { done(new Error("the download is larger than the manifest says")); return; }
        hash.update(chunk);
        done(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body as never), measure, createWriteStream(to, { flags: "wx", mode: 0o600 }));
    return { bytes, sha256: hash.digest("hex") };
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

/** What the selector asks of the store: what it can offer, what is installed, and an install. `install` never throws: a tool that could not be installed is simply not available, with one fixed sentence. */
export interface StoreView {
  /** The versions of `tool` the manifest can put in the store (installed or not), in manifest order. */
  offered(tool: StoreTool): string[];
  /** The folder of an installed `tool` `version`, or undefined. */
  root(tool: StoreTool, version: string): string | undefined;
  /** Installs `tool` `version` from the manifest (outside every sandbox); resolves to its folder, or to why it could not be (the words that follow `needs Java 8; `). */
  install(tool: StoreTool, version: string): Promise<{ root: string } | { failed: string }>;
}

export function createStoreView(root: string, manifest: readonly ToolEntry[] = TOOL_MANIFEST, io: StoreIo = REAL_IO): StoreView {
  const find = (tool: StoreTool, version: string): ToolEntry | undefined => entriesOf(tool, manifest).find((entry) => entry.version === version);
  return {
    offered: (tool) => entriesOf(tool, manifest).map((entry) => entry.version),
    root: (tool, version) => { const entry = find(tool, version); return entry === undefined ? undefined : installedRoot(root, entry); },
    async install(tool, version) {
      const entry = find(tool, version);
      if (entry === undefined) return { failed: "Rovara's tool list does not have it" };
      try { return { root: await installTool(root, entry, io) }; }
      catch (error) { return { failed: error instanceof ToolArchiveMismatchError ? "its download did not match the checksum Rovara pins" : "Rovara could not install it into its tool store" }; }
    },
  };
}

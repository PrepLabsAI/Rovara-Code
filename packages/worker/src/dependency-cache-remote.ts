// PC2 (shared package cache, S3 per project): the trusted dependency store (dependency-store.ts) gains a way for a FRESH machine to fill it. The local store stays the only thing a round or a preparation reads; this only puts an entry
// into `<store>/deps/<key>` before the store is read, and, after Get ready made an entry, sends it up.
//   - WHO WRITES: Get ready alone (the broker refuses any other operation), and only an entry the store marks SHAREABLE (dependency-store.ts `shareable`: npm, yarn1, pip, composer, go, cargo, maven, with no per-commit or per-round scope
//     and no `auth.json` in the key). Tasks and proof rounds only READ, and only on a local miss.
//   - NO AWS CREDENTIAL ON THE MACHINE: the broker answers a signed address for one object of the operation's own company and project (core/package-cache/callback.ts); the worker process does the transfer, the agent's sandbox never sees an
//     address. An upload address signs the length and the SHA-256, so S3 refuses other bytes; the broker reads the object back before it counts.
//   - CHECKED ON THE WAY IN: the download must hash to the SHA-256 the broker recorded for that project; the archive may hold only plain files and folders (no symbolic or hard link, no device, no absolute path, no `..`), checked in its
//     listing before anything is unpacked and again on the unpacked tree; it is unpacked into a temporary folder, its marker must name the planned key and stack, and only then is it renamed into the store.
//   - ANY FAILURE IS A MISS: no answer, a refusal, a network error, a wrong hash, an archive with anything but files: the caller goes on exactly as without the cache (the local prefetch, or the project's own install).
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, readFile, readdir, rename, stat } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { dirname, isAbsolute, join } from "node:path";
import { createGunzip } from "node:zlib";
import { PACKAGE_CACHE_DOWNLOAD_MAX_KEYS, PACKAGE_CACHE_ENTRY_MAX_BYTES, PackageCacheDownloadAnswerSchema, PackageCacheFinalizeAnswerSchema, PackageCacheUploadAnswerSchema, isShareablePackageEcosystem } from "@agentx/contracts";
import { DEPENDENCY_MARKER, DEPENDENCY_STORE_CAP_BYTES, DEPENDENCY_STORE_DIRECTORY, dependencyStoreFolder, forceRemove, storedDependencies, type DependencyPlan } from "./dependency-store.js";

/** The worker's `package-cache` callback (callback-client.ts): the body in, the broker's answer out, unparsed. */
export type PackageCacheCallback = (body: unknown) => Promise<unknown>;

/** How the bytes move. Default: HTTPS from the worker process. A test gives its own. */
export interface PackageCacheTransport {
  /** Writes the object at `url` to `destination`; refuses more than `maxBytes`. `missing` when the store answered that there is no such object. */
  download(url: string, destination: string, maxBytes: number, signal: AbortSignal): Promise<"ok" | "missing">;
  /** Sends the file with exactly these headers; true when the store kept it. */
  upload(url: string, headers: Readonly<Record<string, string>>, file: string, signal: AbortSignal): Promise<boolean>;
}

/** The store's remote tier, as dependency-store.ts `ensureDependencies` and Get ready's fill use it. */
export interface RemoteDependencyTier {
  /** On a local miss: puts the project's saved copy of `plan` into the store. True only when the store now holds it. Never throws. */
  fetch(root: string, plan: DependencyPlan, signal: AbortSignal): Promise<boolean>;
  /** Get ready: the keys of `plans` the project's package cache already holds fresh (the broker answers Get ready only entries it need not renew), so they are not downloaded again. Never throws (an empty set). */
  saved(plans: readonly DependencyPlan[]): Promise<ReadonlySet<string>>;
  /** Get ready: sends the store's entry of `plan` up. `present`: the project already holds a fresh copy. Never throws. */
  upload(root: string, plan: DependencyPlan, signal: AbortSignal): Promise<{ outcome: "saved" | "present" | "skipped" | "failed"; bytes?: number }>;
}

const WALK_MAX_ENTRIES = 2_000_000;

export function remoteDependencyTier(input: { callback: PackageCacheCallback; log: (message: string) => void; transport?: PackageCacheTransport }): RemoteDependencyTier {
  const transport = input.transport ?? httpsTransport;
  // One "not served" is enough: an install without the bucket answers every call the same way.
  let served = true;
  const ask = async (body: unknown): Promise<unknown> => {
    if (!served) return undefined;
    try { return await input.callback(body); } catch (error) {
      if (error instanceof Error && /HTTP (404|403)\b/u.test(error.message)) served = false;
      return undefined;
    }
  };
  return {
    async fetch(root, plan, signal) {
      if (!plan.shareable || !isShareablePackageEcosystem(plan.ecosystem)) return false;
      const answer = PackageCacheDownloadAnswerSchema.safeParse(await ask({ stage: "download-urls", entries: [{ ecosystem: plan.ecosystem, key: plan.key }] }));
      const entry = answer.success ? answer.data.entries.find((candidate) => candidate.key === plan.key && candidate.ecosystem === plan.ecosystem) : undefined;
      if (entry === undefined) return false;
      const work = join(root, DEPENDENCY_STORE_DIRECTORY, ".tmp", `remote-${randomUUID()}`);
      try {
        await mkdir(work, { recursive: true, mode: 0o700 });
        const archive = join(work, "entry.tar.gz");
        if (await transport.download(entry.url, archive, entry.bytes, signal) === "missing") {
          await ask({ stage: "missing", ecosystem: plan.ecosystem, key: plan.key });
          return false;
        }
        const digest = await fileSha256(archive);
        if (digest !== entry.sha256) { input.log(`the saved ${plan.words} did not match their checksum; they were not used`); return false; }
        await unpackEntry(archive, join(work, "entry"), plan);
        const final = dependencyStoreFolder(root, plan.key);
        // Another fill of the same key won: its entry stands.
        if (await storedDependencies(root, plan) !== undefined) return true;
        await mkdir(dirname(final), { recursive: true });
        await forceRemove(final);
        await rename(join(work, "entry"), final);
        return await storedDependencies(root, plan) !== undefined;
      } catch (error) {
        input.log(`the saved ${plan.words} could not be used (${error instanceof Error ? error.message.slice(0, 160) : "unknown error"}); they are installed as before`);
        return false;
      } finally {
        await forceRemove(work).catch(() => undefined);
      }
    },
    async saved(plans) {
      const entries = plans.filter((plan) => plan.shareable && isShareablePackageEcosystem(plan.ecosystem)).slice(0, PACKAGE_CACHE_DOWNLOAD_MAX_KEYS).map((plan) => ({ ecosystem: plan.ecosystem, key: plan.key }));
      if (entries.length === 0) return new Set();
      const answer = PackageCacheDownloadAnswerSchema.safeParse(await ask({ stage: "download-urls", entries }));
      return new Set(answer.success ? answer.data.entries.map((entry) => entry.key) : []);
    },
    async upload(root, plan, signal) {
      if (!plan.shareable || !isShareablePackageEcosystem(plan.ecosystem)) return { outcome: "skipped" };
      const folder = await storedDependencies(root, plan);
      if (folder === undefined) return { outcome: "skipped" };
      const work = join(root, DEPENDENCY_STORE_DIRECTORY, ".tmp", `upload-${randomUUID()}`);
      try {
        // Only plain files and folders go up (the same rule a download is held to on the way in).
        await plainTreeBytes(folder);
        await mkdir(work, { recursive: true, mode: 0o700 });
        const archive = join(work, "entry.tar.gz");
        await runTool("tar", ["-czf", archive, "-C", folder, "."], signal);
        const bytes = (await stat(archive)).size;
        if (bytes > PACKAGE_CACHE_ENTRY_MAX_BYTES) return { outcome: "skipped" };
        const sha256 = await fileSha256(archive);
        const answer = PackageCacheUploadAnswerSchema.safeParse(await ask({ stage: "upload-url", ecosystem: plan.ecosystem, key: plan.key, bytes, sha256 }));
        if (!answer.success) return { outcome: "failed" };
        if (answer.data.present) return { outcome: "present" };
        if (!(await transport.upload(answer.data.url, answer.data.headers, archive, signal))) return { outcome: "failed" };
        const kept = PackageCacheFinalizeAnswerSchema.safeParse(await ask({ stage: "finalize", ecosystem: plan.ecosystem, key: plan.key }));
        return kept.success && kept.data.kept ? { outcome: "saved", bytes } : { outcome: "failed" };
      } catch (error) {
        input.log(`the ${plan.words} could not be saved for later tasks (${error instanceof Error ? error.message.slice(0, 160) : "unknown error"})`);
        return { outcome: "failed" };
      } finally {
        await forceRemove(work).catch(() => undefined);
      }
    },
  };
}

async function fileSha256(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** Runs a tool and returns its standard output; throws on a non-zero exit, and (`quiet`) on any word on its standard error (GNU tar only WARNS when it strips a leading `/` or `../` from a member name). */
function runTool(command: string, args: readonly string[], signal?: AbortSignal, quiet = false, maxBytes = 512 * 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], ...(signal === undefined ? {} : { signal }) });
    const out: Buffer[] = [];
    let size = 0;
    let complained = false;
    child.stdout.on("data", (chunk: Buffer) => { size += chunk.length; if (size <= maxBytes) out.push(chunk); else child.kill("SIGKILL"); });
    child.stderr.on("data", (chunk: Buffer) => { if (chunk.toString("utf8").trim() !== "") complained = true; });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 && size <= maxBytes && !(quiet && complained) ? resolve(Buffer.concat(out).toString("utf8")) : reject(new Error(`${command} could not read the archive`))));
  });
}

/**
 * Refuses an archive that holds anything but plain files and folders, BEFORE a byte is unpacked: each member's type (the first letter of the verbose listing, `-` or `d` for GNU tar and bsdtar alike; a hard link is `h`, or ` link to ` in
 * bsdtar's listing) and each name (no absolute path, no `..` part, no control character).
 */
export async function assertPlainArchive(archive: string): Promise<void> {
  const verbose = (await runTool("tar", ["-tvzf", archive], undefined, true)).split("\n").filter((line) => line !== "");
  const names = (await runTool("tar", ["-tzf", archive], undefined, true)).split("\n").filter((line) => line !== "");
  if (names.length === 0 || names.length > WALK_MAX_ENTRIES || verbose.length !== names.length) throw new Error("the archive's listing does not read");
  for (const line of verbose) if ((line[0] !== "-" && line[0] !== "d") || line.includes(" link to ") || line.includes(" -> ")) throw new Error("the archive holds a link or a special file");
  // eslint-disable-next-line no-control-regex -- a control character in a member name is exactly what this refuses
  for (const name of names) if (isAbsolute(name) || name.split("/").includes("..") || /[\u0000-\u001f\u007f]/u.test(name)) throw new Error("the archive names a path outside its folder");
}

/**
 * PC2 review: refuses an archive whose UNPACKED size passes `maxBytes`, by counting what gunzip makes (never writing it), before tar writes a byte. The compressed size is capped by the record (2 GiB), but gzip packs up to ~1000:1, so without this
 * one entry could fill the machine's disk before the walk after unpacking saw it.
 */
export function assertUnpackedSizeAtMost(archive: string, maxBytes: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const source = createReadStream(archive);
    const gunzip = createGunzip();
    const fail = (error: Error): void => { source.destroy(); gunzip.destroy(); reject(error); };
    source.on("error", fail);
    gunzip.on("error", () => fail(new Error("the archive does not unpack")));
    gunzip.on("data", (chunk: Buffer) => { size += chunk.length; if (size > maxBytes) fail(new Error("the archive unpacks larger than the store keeps")); });
    gunzip.on("end", () => resolve());
    source.pipe(gunzip);
  });
}

/** Unpacks a checked archive into `destination` (a folder that does not exist), checks the tree again and the marker against the plan. Throws on any refusal. */
export async function unpackEntry(archive: string, destination: string, plan: Pick<DependencyPlan, "key" | "ecosystem">, maxUnpackedBytes: number = DEPENDENCY_STORE_CAP_BYTES): Promise<void> {
  await assertUnpackedSizeAtMost(archive, maxUnpackedBytes);
  await assertPlainArchive(archive);
  await mkdir(destination, { recursive: false, mode: 0o755 });
  await runTool("tar", ["-xzf", archive, "-C", destination, "--no-same-owner"]);
  // The archive's own modes are not trusted: every folder readable and searchable by the worker (so the walk below, and a removal, can reach everything), nothing writable by group or others, no set-id bit (as the store keeps its own entries).
  await runTool("chmod", ["-R", "u+rwX,go-w,ug-s", destination]);
  await plainTreeBytes(destination);
  const marker = JSON.parse(await readFile(join(destination, DEPENDENCY_MARKER), "utf8")) as { key?: unknown; ecosystem?: unknown };
  if (marker.key !== plan.key || marker.ecosystem !== plan.ecosystem) throw new Error("the archive is not the planned entry");
}

/** Walks a folder (never following a link) and returns its files' bytes; throws on anything but a plain file (one link) or folder, or past the entry limit. */
export async function plainTreeBytes(folder: string): Promise<number> {
  let bytes = 0;
  let seen = 0;
  const stack = [folder];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const entry of await readdir(current, { withFileTypes: true })) {
      seen += 1;
      if (seen > WALK_MAX_ENTRIES) throw new Error("the dependency data has too many files");
      const path = join(current, entry.name);
      if (entry.isDirectory()) { stack.push(path); continue; }
      if (!entry.isFile()) throw new Error("the dependency data holds a link or a special file");
      const info = await lstat(path);
      if (info.nlink > 1) throw new Error("the dependency data holds a hard link");
      bytes += info.size;
    }
  }
  return bytes;
}

/** HTTPS from the worker process (the store's own addresses; no proxy, no redirect followed). */
const httpsTransport: PackageCacheTransport = {
  download(url, destination, maxBytes, signal) {
    return new Promise((resolve, reject) => {
      const request = httpsRequest(url, { method: "GET", signal }, (response) => {
        const status = response.statusCode ?? 0;
        if (status === 404 || status === 403) { response.resume(); resolve("missing"); return; }
        if (status !== 200) { response.resume(); reject(new Error(`the download answered HTTP ${String(status)}`)); return; }
        let size = 0;
        const file = createWriteStream(destination, { mode: 0o600 });
        response.on("data", (chunk: Buffer) => { size += chunk.length; if (size > maxBytes) { response.destroy(new Error("the download is larger than its record")); } });
        response.on("error", (error) => { file.destroy(); reject(error); });
        file.on("error", reject);
        file.on("finish", () => (size === maxBytes ? resolve("ok") : reject(new Error("the download is not the size of its record"))));
        response.pipe(file);
      });
      request.on("error", reject);
      request.end();
    });
  },
  upload(url, headers, file, signal) {
    return new Promise((resolve) => {
      const request = httpsRequest(url, { method: "PUT", headers: { ...headers }, signal }, (response) => { response.resume(); resolve(response.statusCode === 200); });
      request.on("error", () => resolve(false));
      const source = createReadStream(file);
      source.on("error", () => { request.destroy(); resolve(false); });
      source.pipe(request);
    });
  },
};

import { createHash } from "node:crypto";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { RUNTIME_INSTALL_MANIFEST_MAX_BYTES, RUNTIME_INSTALL_MANIFEST_MAX_ENTRIES, canonicalJson } from "@agentx/contracts";
import { containedRuntimeProfileForHost } from "./container-envelope.js";

export type InstalledRuntimeManifest = Readonly<{
  schemaVersion: "installed-runtime-manifest/v1";
  entries: readonly Readonly<{ path: string; sha256: string }>[];
  sha256: string;
}>;

/** The bounds of one inventory. The defaults are the contract's (`RUNTIME_INSTALL_MANIFEST_MAX_*`, which say why they are what they are); the parameter is a test seam. */
export type InstalledRuntimeManifestLimits = Readonly<{ maxEntries: number; maxBytes: number }>;
const DEFAULT_LIMITS: InstalledRuntimeManifestLimits = { maxEntries: RUNTIME_INSTALL_MANIFEST_MAX_ENTRIES, maxBytes: RUNTIME_INSTALL_MANIFEST_MAX_BYTES };

/** Hashes the packaged verifier, worker, contracts, runner, and immutable probe fixtures. The only
 * roots are fixed by the code-pinned host profile; no caller-selected path enters this inventory. The inventory is bounded by the byte budget the proposal can carry it in
 * (see `RUNTIME_INSTALL_MANIFEST_MAX_BYTES`); a tree over a bound is refused with a message that names the bound and the fixed tree it was reading (never a path). */
export async function observeInstalledRuntimeManifestForHost(platform: string, arch: string, limits: InstalledRuntimeManifestLimits = DEFAULT_LIMITS): Promise<InstalledRuntimeManifest> {
  const profile = containedRuntimeProfileForHost(platform, arch);
  if (!profile) throw new Error("installed runtime manifest is unavailable on this host");
  const root = profile.installedRuntimeRoot;
  if (!isAbsolute(root) || await realpath(root) !== root) throw new Error("installed runtime root is not canonical");
  const entries: Array<{ path: string; sha256: string }> = [];
  // The bytes the entries take as canonical JSON, counted as they are added: the budget is the proposal's, so it is what is counted. The array is `[` + entries joined by `,` + `]`,
  // so it is each entry plus one byte, plus one more: starting at 1 makes the count exactly `Buffer.byteLength(canonicalJson(entries))`, the measure the contract's schema refuses by.
  let entryBytes = 1;
  let reading = "package-lock.json";
  const addFile = async (path: string): Promise<void> => {
    if (entries.length >= limits.maxEntries) throw new Error(`installed runtime manifest exceeds its limit of ${limits.maxEntries} files while reading ${reading}`);
    const absolute = join(root, path);
    const info = await lstat(absolute);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error("installed runtime manifest contains a non-regular file");
    const bytes = await readFile(absolute);
    const entry = { path: relative(root, absolute).split(sep).join("/"), sha256: createHash("sha256").update(bytes).digest("hex") };
    entryBytes += Buffer.byteLength(canonicalJson(entry)) + 1;
    if (entryBytes > limits.maxBytes) throw new Error(`installed runtime manifest exceeds its limit of ${limits.maxBytes} bytes while reading ${reading}`);
    entries.push(entry);
  };
  const addTree = async (path: string): Promise<void> => {
    // The fixed tree's name with spaces, so the message keeps it where a redacted failure detail drops anything with a slash or a dot.
    reading = path.replaceAll("/", " ");
    const absolute = join(root, path);
    const info = await lstat(absolute);
    if (!info.isDirectory() || info.isSymbolicLink() || await realpath(absolute) !== absolute) throw new Error("installed runtime manifest tree is not a canonical directory");
    const walk = async (directory: string): Promise<void> => {
      const children = await readdir(directory, { withFileTypes: true });
      children.sort((left, right) => left.name.localeCompare(right.name));
      for (const child of children) {
        const childPath = join(directory, child.name);
        if (child.isSymbolicLink()) throw new Error("installed runtime manifest refuses symbolic links");
        if (child.isDirectory()) await walk(childPath);
        else if (child.isFile()) await addFile(relative(root, childPath));
        else throw new Error("installed runtime manifest refuses special files");
      }
    };
    await walk(absolute);
  };

  await addFile("package-lock.json");
  await addTree("packages/code-api/dist");
  await addTree("packages/contracts/dist");
  await addTree("packages/verifier/dist");
  await addTree("packages/verifier/assets");
  await addTree("packages/worker/dist");
  await addTree("node_modules/e2e");
  entries.sort((left, right) => left.path.localeCompare(right.path));
  const body = { schemaVersion: "installed-runtime-manifest/v1" as const, entries };
  return Object.freeze({ ...body, entries: Object.freeze(entries.map((entry) => Object.freeze(entry))), sha256: createHash("sha256").update(canonicalJson(body)).digest("hex") });
}

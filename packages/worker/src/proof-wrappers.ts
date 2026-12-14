// TOOL-STORE: the Gradle and Maven wrappers (`./gradlew`, `./mvnw`) in a PROOF command. Design: briefs one-plan-1210/TOOL-STORE-DESIGN-1212.md.
//
// A proof command's GRADLE_USER_HOME and MAVEN_USER_HOME are clean folders made new before each command (proof-tools.ts), so the wrapper finds no distribution there and would download one, which a sealed round (no way out)
// cannot do: the check failed on the network, and read like a failed test. This puts the distribution the repository's wrapper names exactly where that wrapper looks for it, before the command starts:
//   - from the TOOL STORE (tool-store.ts `distribution`): the vendor's archive for that version, installed on first need by the worker and checked against the vendor's published checksum;
//   - Gradle only, when the repository pins `distributionSha256Sum` and the store cannot supply bytes with that hash: the zip the agent's own cache holds, when its SHA-256 is the pin (the wrapper checks the pin again itself).
// Gradle (and the jar-based Maven wrappers) find `<home>/wrapper/dists/<name>/<hash>/<archive>` and unpack it themselves, fresh, into that clean folder; the script-only `mvnw` finds `<home>/wrapper/dists/<name>/<hash>` already
// unpacked and runs it (a link to the store's read-only copy). The two hashes are the wrappers' own (Gradle's and the Maven jar's: MD5 of the URL in base 36; the script-only mvnw: a 31-multiplier hash in hex).
// Anything else (an unreadable properties file, a distribution kept in the project, a mirror whose bytes cannot be checked, a pin the official bytes do not meet, a missing Maven wrapper jar) refuses the wrapper's commands
// with `needs Gradle 8.14; Rovara could not provide it`: couldn't-run, never a download that fails inside the round. Nothing here runs a process; a version only reaches a URL through a strict pattern (tool-store.ts).
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, open, readdir, symlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { SANDBOX_CACHE_DIRECTORY } from "./home-cache.js";
import type { DistributionTool, StoreView } from "./tool-store.js";

const GRADLE_PROPERTIES = join("gradle", "wrapper", "gradle-wrapper.properties");
const MAVEN_PROPERTIES = join(".mvn", "wrapper", "maven-wrapper.properties");
const MAVEN_JAR = join(".mvn", "wrapper", "maven-wrapper.jar");
const DISTS = join("wrapper", "dists");
const PROPERTIES_MAX_BYTES = 16 * 1024;
/** Hosts whose distribution is the vendor's own: the store's bytes stand in for them without a pin. */
export const OFFICIAL_HOSTS: Readonly<Record<DistributionTool, readonly string[]>> = { gradle: ["services.gradle.org", "downloads.gradle.org"], maven: ["repo.maven.apache.org", "repo1.maven.org"] };
/** A URL the wrappers hash as written: https, a plain host, a path of plain characters, no user, query or escapes (an escape would hash differently in Gradle's wrapper). */
const PLAIN_URL = /^https:\/\/([a-z0-9.-]{1,253})(?::\d{1,5})?\/[A-Za-z0-9._~/+-]{1,512}$/u;
const GRADLE_ARCHIVE = /^gradle-(\d{1,2}\.\d{1,3}(?:\.\d{1,3})?(?:-(?:rc|milestone)-\d{1,2})?-(?:bin|all))\.zip$/u;
const MAVEN_ARCHIVE = /^apache-maven-(\d{1,2}\.\d{1,3}\.\d{1,3}(?:-(?:alpha|beta|rc)-\d{1,2})?)-bin\.zip$/u;

/** `java.util.Properties` text, for the keys a wrapper file has: `key=value`, `key: value` or `key value`, `#` and `!` comments, the `\:` `\=` `\\` escapes. A continued line (a trailing `\`) is unreadable: undefined. */
export function readWrapperProperties(text: string): Record<string, string> | undefined {
  const found: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/u)) {
    const line = raw.replace(/^[ \t\f]+/u, "");
    if (line === "" || line.startsWith("#") || line.startsWith("!")) continue;
    if (/(?:^|[^\\])(?:\\\\)*\\$/u.test(line)) return undefined;
    const split = /^((?:[^=:\s\\]|\\.)+)[ \t\f]*[=:\s][ \t\f]*(.*)$/u.exec(line) ?? /^((?:[^=:\s\\]|\\.)+)$/u.exec(line);
    if (split === null) return undefined;
    const unescape = (value: string): string => value.replace(/\\(.)/gu, (_all, char: string) => char);
    found[unescape(split[1]!)] = unescape((split[2] ?? "").trimEnd());
  }
  return found;
}

/** Gradle's wrapper (and the Maven wrapper's jar) name a distribution's folder by the MD5 of its URL, as a base-36 number. */
export const md5Base36 = (url: string): string => BigInt(`0x${createHash("md5").update(url, "utf8").digest("hex")}`).toString(36);
/** The script-only `mvnw` names it by `h = (h * 31 + byte) mod 2^32` over the URL's bytes, in hex. */
export function mvnwHash(url: string): string {
  let hash = 0;
  for (const byte of Buffer.from(url, "utf8")) hash = (hash * 31 + byte) % 4294967296;
  return hash.toString(16);
}

/** What one wrapper of the command's folder needs, read from its properties file. */
export interface WrapperNeed {
  tool: DistributionTool;
  /** For the words: `8.14` (Gradle), `3.9.9` (Maven), or undefined when it cannot be read. */
  version?: string;
  /** Why it cannot be provided, decided from the files alone; else undefined. */
  problem?: true;
  key?: string;
  url?: string;
  archiveName?: string;
  pin?: string;
  official?: boolean;
  /** Maven: the script-only `mvnw` (it needs no wrapper jar). */
  onlyScript?: boolean;
}

/** The distribution and zip folders are the wrapper's defaults (its user home, `wrapper/dists`): a distribution kept in the project, or anywhere else, is not placed. */
function placedAtDefaults(tool: DistributionTool, properties: Readonly<Record<string, string>>): boolean {
  const base = tool === "gradle" ? "GRADLE_USER_HOME" : "MAVEN_USER_HOME";
  const defaults: ReadonlyArray<readonly [string, string]> = [["distributionBase", base], ["zipStoreBase", base], ["distributionPath", "wrapper/dists"], ["zipStorePath", "wrapper/dists"]];
  return defaults.every(([name, value]) => (properties[name] ?? value) === value);
}

/** The version and store key an archive name gives (`gradle-8.14-bin.zip`: 8.14 and 8.14-bin), or undefined. */
function archiveVersion(tool: DistributionTool, archiveName: string): { version: string; key: string } | undefined {
  const key = (tool === "gradle" ? GRADLE_ARCHIVE : MAVEN_ARCHIVE).exec(archiveName)?.[1];
  if (key === undefined) return undefined;
  return { key, version: tool === "gradle" ? key.replace(/-(?:bin|all)$/u, "") : key };
}

/** Reads one wrapper's needs from its properties text (and, for Maven, whether its jar is there). Pure. */
export function wrapperNeed(tool: DistributionTool, text: string, jarPresent = false): WrapperNeed {
  const properties = readWrapperProperties(text);
  const url = properties?.["distributionUrl"]?.trim() ?? "";
  const match = PLAIN_URL.exec(url);
  const archiveName = url.split("/").pop() ?? "";
  const named = archiveVersion(tool, archiveName);
  const pin = properties?.["distributionSha256Sum"]?.trim().toLowerCase();
  const onlyScript = tool === "maven" && properties?.["distributionType"]?.trim() === "only-script";
  // The script-only mvnw hashes the URL as the file writes it, escapes and all; the jar and Gradle hash it unescaped. Only a URL written without escapes hashes the same for every wrapper.
  const escaped = tool === "maven" && /^[ \t\f]*distributionUrl[ \t\f]*[=:].*\\/mu.test(text);
  const readable = properties !== undefined && !escaped && match !== null && named !== undefined && placedAtDefaults(tool, properties);
  const ok = readable && (pin === undefined || /^[0-9a-f]{64}$/u.test(pin)) && (tool === "gradle" || onlyScript || jarPresent);
  if (!ok) return { tool, ...(named === undefined ? {} : { version: named.version }), problem: true };
  return { tool, version: named.version, key: named.key, url, archiveName, ...(pin === undefined ? {} : { pin }), official: OFFICIAL_HOSTS[tool].includes(match[1]!), ...(tool === "maven" ? { onlyScript } : {}) };
}

/** A regular file of at most `max` bytes, read without following a link; undefined when there is none. */
async function readSmall(path: string, max: number): Promise<string | undefined> {
  const found = await lstat(path).catch(() => undefined);
  if (found === undefined || !found.isFile() || found.size > max) return undefined;
  const handle = await open(path, "r");
  try { return (await handle.readFile()).toString("utf8"); } finally { await handle.close(); }
}

/** The nearest folder from `cwd` up to `root` (both real) holding `file`. */
async function nearest(root: string, cwd: string, file: string): Promise<string | undefined> {
  for (let directory = cwd; ; directory = dirname(directory)) {
    if (await lstat(join(directory, file)).catch(() => undefined) !== undefined) return directory;
    if (directory === root || dirname(directory) === directory) return undefined;
  }
}

const sha256Of = async (path: string): Promise<string> => {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
};

/** The program names a refused wrapper stops. */
const WRAPPER_PROGRAMS: Readonly<Record<DistributionTool, readonly string[]>> = { gradle: ["gradlew"], maven: ["mvnw"] };
const WORDS: Readonly<Record<DistributionTool, string>> = { gradle: "Gradle", maven: "Maven" };
export interface WrapperRefusal { runs: (program: string) => boolean; sentence: string }
/** The fixed ending when the worker has no better reason. */
const COULD_NOT_PROVIDE = "Rovara could not provide it";
/** `detail`: the real reason the worker knows ("the download from downloads.gradle.org was blocked"), in the words that follow `needs Gradle 8.14.9; `; one line, at most 140 characters. */
export const refusal = (need: Pick<WrapperNeed, "tool" | "version">, detail?: string): WrapperRefusal => ({
  runs: (program) => WRAPPER_PROGRAMS[need.tool].includes(program),
  sentence: `needs ${WORDS[need.tool]} ${need.version ?? "in a wrapper file Rovara cannot read"}; ${detail === undefined || !/^[^\n;]{1,140}$/u.test(detail) ? COULD_NOT_PROVIDE : detail}`,
});

/**
 * Puts the distributions the wrappers of `cwd` need into the clean homes (`homes`: made new for this command), and returns a refusal for each wrapper it could not serve. `root` and `cwd` are real paths, `cwd` under `root`
 * (the workspace root, whose `.agentx-cache` is the agent's cache). `store`: the machine's tool store, or undefined. Throws when the files cannot be looked at or a home cannot be written.
 */
export async function provideWrappers(root: string, cwd: string, store: StoreView | undefined, homes: { gradle: string; maven: string }): Promise<WrapperRefusal[]> {
  const refusals: WrapperRefusal[] = [];
  for (const tool of ["gradle", "maven"] as const) {
    const at = await nearest(root, cwd, tool === "gradle" ? GRADLE_PROPERTIES : MAVEN_PROPERTIES);
    if (at === undefined) continue;
    const text = await readSmall(join(at, tool === "gradle" ? GRADLE_PROPERTIES : MAVEN_PROPERTIES), PROPERTIES_MAX_BYTES);
    const jarPresent = tool === "maven" && (await lstat(join(at, MAVEN_JAR)).catch(() => undefined))?.isFile() === true;
    const need = text === undefined ? { tool, problem: true as const } : wrapperNeed(tool, text, jarPresent);
    if (need.problem === true) { refusals.push(refusal(need)); continue; }
    const served = await serve(root, need, store, homes[tool]);
    if (served !== true) refusals.push(refusal(need, served.detail));
  }
  return refusals;
}

/** Places one wrapper's distribution; true, or why not (`detail`: the store's real reason when it has one) when it could not be had from anywhere that can be checked. */
async function serve(rootPath: string, need: WrapperNeed, store: StoreView | undefined, home: string): Promise<true | { detail?: string }> {
  const url = need.url!;
  const archiveName = need.archiveName!;
  const zipFolder = join(home, DISTS, archiveName.replace(/\.zip$/u, ""), md5Base36(url));
  const got = store?.distribution === undefined ? undefined : await store.distribution(need.tool, need.key!);
  const installed = got === undefined || "failed" in got ? undefined : got;
  const detail = got !== undefined && "failed" in got ? got.detail : undefined;
  // The store's bytes stand in for the repository's URL when that URL is the vendor's own, or when the repository pins exactly those bytes.
  const fromStore = installed !== undefined && (need.pin === undefined ? need.official === true : need.pin === installed.sha256) ? installed : undefined;
  if (fromStore !== undefined) {
    await linkInto(zipFolder, archiveName, fromStore.archive);
    if (need.tool === "maven" && fromStore.home !== undefined) {
      const name = archiveName.replace(/\.zip$/u, "").replace(/-bin$/u, "");
      await mkdir(join(home, DISTS, name), { recursive: true });
      await symlink(fromStore.home, join(home, DISTS, name, mvnwHash(url)));
    }
    return true;
  }
  if (await servedFromCache(rootPath, need, zipFolder)) return true;
  return detail === undefined ? {} : { detail };
}

/** Gradle with a pin: the zip the agent's cache holds, only when its bytes are the pin. Its wrapper checks the pin again before it unpacks. True when it was placed. */
async function servedFromCache(rootPath: string, need: WrapperNeed, zipFolder: string): Promise<boolean> {
  if (need.tool !== "gradle" || need.pin === undefined) return false;
  const archiveName = need.archiveName!;
  const cached = join(resolve(rootPath), SANDBOX_CACHE_DIRECTORY, "gradle", DISTS, archiveName.replace(/\.zip$/u, ""), md5Base36(need.url!), archiveName);
  const found = await lstat(cached).catch(() => undefined);
  if (found?.isFile() !== true || await sha256Of(cached) !== need.pin) return false;
  await linkInto(zipFolder, archiveName, cached);
  return true;
}

async function linkInto(folder: string, name: string, target: string): Promise<void> {
  await mkdir(folder, { recursive: true });
  await symlink(target, join(folder, name));
}

const WRAPPER_SEARCH_DEPTH = 3;
const WRAPPER_FOLDERS_MAX = 6;
const WRAPPER_SEARCH_SKIP: ReadonlySet<string> = new Set([".git", "node_modules", "build", ".gradle", ".agentx-cache", "target"]);

/**
 * The folders of `root` (a real path, searched at most three levels down, at most six found) that hold a Gradle or a Maven wrapper's properties file: where a check would run a wrapper. Get ready asks the same question of each as a proof command
 * does (`provideWrappers`), so a distribution that cannot be had shows at Get ready and not only when the checks run. Never follows a link.
 */
export async function wrapperFoldersIn(root: string): Promise<string[]> {
  const found: string[] = [];
  const queue: Array<{ folder: string; depth: number }> = [{ folder: root, depth: 0 }];
  for (let at = 0; at < queue.length && found.length < WRAPPER_FOLDERS_MAX; at += 1) {
    const { folder, depth } = queue[at]!;
    const has = async (file: string): Promise<boolean> => (await lstat(join(folder, file)).catch(() => undefined))?.isFile() === true;
    if (await has(GRADLE_PROPERTIES) || await has(MAVEN_PROPERTIES)) found.push(folder);
    if (depth >= WRAPPER_SEARCH_DEPTH) continue;
    for (const entry of (await readdir(folder, { withFileTypes: true }).catch(() => [])).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isDirectory() && !WRAPPER_SEARCH_SKIP.has(entry.name)) queue.push({ folder: join(folder, entry.name), depth: depth + 1 });
    }
  }
  return found;
}

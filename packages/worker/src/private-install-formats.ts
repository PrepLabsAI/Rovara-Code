// PRIVATE-REGISTRIES (owner 2026-12-12): what the install step decides, renders and checks for a company's MAVEN and PYTHON registries. The npm half is private-install-plan.ts; the run itself (the token folder, the walled container,
// the scrub and the workspace scan) is private-install.ts for all of them. Pure functions and bounded file reads; nothing here starts a container or touches a secret.
//
// What the company set (broker: company-registry-store.ts): a registry's https address, the scopes it serves (Maven groupId prefixes, Python package names) and one token (with a user name where the registry takes one).
//   - Maven: `mvn dependency:go-offline` (the image's Maven, a pinned plugin) with a settings.xml in the token folder. Its repository id is Rovara's own (`rovara-<hash>`), never one a pom names, so the token reaches the
//     company's address only. The groupId prefixes are CHECKED AFTER the run against the local repository's own record of where each artifact came from (`_remote.repositories`): a scoped group that came from anywhere but the
//     company's repository, or a group outside the scope that came from it, ends the install and the cache is dropped (`refused_index_mismatch`).
//   - uv: `uv sync --frozen --no-build` from `uv.lock`, with `NETRC` naming a file for the registry's host alone. A lock file names the registry of every package: the scoped names must name the company's address and nothing else may (checked
//     BEFORE the token is fetched). `--frozen` never resolves, so no name is looked up on another index at install time; `--no-build` never runs a package's build code while the token is in the container.
//   - pip: `requirements.txt` only when every line is `name==version`, the scoped ones with hashes. The scoped names are downloaded from the company's index ALONE and every other name from pypi.org ALONE, as two commands, so a name is never
//     searched on both (dependency confusion needs both). Wheels only. The project's own later `pip install -r requirements.txt` finds the private wheels in the cache (`PIP_FIND_LINKS`) and, as the scoped lines carry hashes, takes no file that does not match.
// Nothing here is written into a repository. The files below are written to the tmpfs token folder by private-install.ts and removed with it.
import { createHash, createHmac } from "node:crypto";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { mavenGroupServes, normalizePypiName, type PrepareRegistry } from "@agentx/contracts";
import { INSTALL_MOUNT_PATH, nameableKey } from "./private-install-plan.js";

export type FormatManager = "maven" | "uv" | "pip";
export const FORMAT_MANAGERS: readonly FormatManager[] = ["maven", "uv", "pip"];
export const isFormatManager = (manager: string): manager is FormatManager => (FORMAT_MANAGERS as readonly string[]).includes(manager);

/** One Maven or Python registry the company holds a token for: its holding id (`maven:host`), the address and every scope set for it. `name` is the registry name its token is asked for by. */
export interface FormatHolding { id: string; format: "maven" | "pypi"; host: string; url: string; scopes: string[]; name: string }
export const formatHoldingId = (format: string, host: string): string => `${format}:${host}`;

/** The Maven and Python registries of a prepare payload, one holding per (format, host), its scopes joined. A registry whose address is not a valid https address is left out (the broker never sends one). */
export function formatHoldingsOf(registries: readonly PrepareRegistry[]): FormatHolding[] {
  const byId = new Map<string, FormatHolding>();
  for (const registry of registries) {
    if (registry.kind === "codeartifact" || (registry.format !== "maven" && registry.format !== "pypi")) continue;
    let host: string;
    try { const parsed = new URL(registry.url); if (parsed.protocol !== "https:") continue; host = parsed.hostname.toLowerCase(); } catch { continue; }
    const id = formatHoldingId(registry.format, host);
    const holding = byId.get(id) ?? { id, format: registry.format, host, url: registry.url.replace(/\/+$/u, ""), scopes: [], name: registry.name };
    if (registry.scope !== undefined && !holding.scopes.includes(registry.scope)) holding.scopes.push(registry.scope);
    byId.set(id, holding);
  }
  return [...byId.values()].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}

/** A credential as the worker holds it for one run: the token and the user name the registry takes (none for a Maven registry that takes a bearer token). */
export interface FormatAccess { holding: FormatHolding; token: string; username: string | undefined }

// ---- the repository

const FILE_BYTES_MAX = 16 * 1024 * 1024;
const POM_FILES_MAX = 60;
const POM_DEPTH = 4;
const SKIPPED_FOLDERS = new Set(["node_modules", "target", "build", "dist", "venv", ".venv", "__pycache__"]);

const lstatOrUndefined = (path: string) => lstat(path).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined; throw error; });

/** A regular file's text (bounded), or "absent", or "other" (a link, a folder, too large). */
async function readText(path: string): Promise<{ kind: "absent" } | { kind: "other" } | { kind: "file"; text: string }> {
  const info = await lstatOrUndefined(path);
  if (info === undefined) return { kind: "absent" };
  if (!info.isFile() || info.size > FILE_BYTES_MAX) return { kind: "other" };
  const handle = await open(path, "r");
  try { return { kind: "file", text: (await handle.readFile()).toString("utf8") }; } finally { await handle.close(); }
}

/** One folder's `pom.xml` (into `found`) and the folders to look in next (dot folders and build output skipped). */
async function readPomFolder(folder: string, found: string[], next: string[]): Promise<void> {
  for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
    if (entry.isFile() && entry.name === "pom.xml") found.push(join(folder, entry.name));
    else if (entry.isDirectory() && !entry.name.startsWith(".") && !SKIPPED_FOLDERS.has(entry.name)) next.push(join(folder, entry.name));
  }
}

async function pomFiles(directory: string): Promise<string[] | undefined> {
  const found: string[] = [];
  let level = [directory];
  for (let depth = 0; depth <= POM_DEPTH && level.length > 0; depth += 1) {
    const next: string[] = [];
    for (const folder of level) await readPomFolder(folder, found, next);
    if (found.length > POM_FILES_MAX) return undefined;
    level = next;
  }
  return found;
}

// ---- Maven

/** Files that make Maven load code or options of the repository's before it reads a pom (extensions, JVM options, command-line options). A token is never in the same JVM as these. */
const MAVEN_CODE_FILES = ["extensions.xml", "jvm.config", "maven.config"] as const;
/** A build extension in any form Maven loads: a `<build><extensions><extension>` entry, or a plugin's `<extensions>` that is not literally `false` (`true`, or a `${property}` Maven interpolates to true). */
const POM_EXTENSIONS = /<extension[\s>]|<extensions\s*>(?!\s*false\s*<\/extensions\s*>)/iu;
const POM_GROUP = /<groupId>\s*([A-Za-z0-9_.-]+)\s*<\/groupId>/gu;

export type MavenInspection = { kind: "none" } | { kind: "refused"; detail: string } | { kind: "job"; groupsNamed: string[] };

/**
 * The repository's poms (the root one and its modules, bounded). A repository is for the registry when a pom names a groupId one of its scopes serves, or names the registry's host. Refused, whatever it names, when it could make Maven run
 * the repository's code in the install container: a build extension, or `.mvn/extensions.xml`, `.mvn/jvm.config`, `.mvn/maven.config`.
 */
export async function inspectMaven(directory: string, holding: FormatHolding): Promise<MavenInspection> {
  const root = await readText(join(directory, "pom.xml"));
  if (root.kind === "absent") return { kind: "none" };
  if (root.kind === "other") return { kind: "refused", detail: "(pom.xml is not a regular file)" };
  const poms = await pomFiles(directory);
  if (poms === undefined) return { kind: "refused", detail: "(too many pom.xml files)" };
  const scanned = await scanPoms(poms, holding);
  if ("detail" in scanned) return { kind: "refused", detail: scanned.detail };
  if (!scanned.named) return { kind: "none" };
  for (const name of MAVEN_CODE_FILES) {
    if ((await lstatOrUndefined(join(directory, ".mvn", name))) !== undefined) return { kind: "refused", detail: `(.mvn/${name})` };
  }
  return { kind: "job", groupsNamed: [...scanned.groups].sort() };
}

/** Whether the poms name the registry (its host, or a groupId its scopes serve), which groups they name, or the reason one makes Maven run the repository's code. */
async function scanPoms(poms: readonly string[], holding: FormatHolding): Promise<{ named: boolean; groups: Set<string> } | { detail: string }> {
  let named = false;
  const groups = new Set<string>();
  for (const path of poms) {
    const pom = await readText(path);
    if (pom.kind !== "file") return { detail: "(a pom.xml could not be read)" };
    if (POM_EXTENSIONS.test(pom.text)) return { detail: "(a pom.xml declares a build extension)" };
    if (pom.text.includes(holding.host)) named = true;
    for (const match of pom.text.matchAll(POM_GROUP)) if (mavenGroupServes(holding.scopes, match[1]!)) { named = true; groups.add(match[1]!); }
  }
  return { named, groups };
}

/**
 * Rovara's own repository id for a registry. Maven sends a server's credentials to ANY repository of the same id, whatever its address, and a pom (the repository's, or a dependency's) may declare repositories: so the id is keyed with the
 * token (an HMAC of the address), which no one without the token can name. It is stable while the token is, so the cache's records stay valid; a new token makes a new id and the cache check drops the old records.
 */
export const mavenRepositoryId = (access: Pick<FormatAccess, "holding" | "token">): string => `rovara-${createHmac("sha256", access.token).update(access.holding.url).digest("hex").slice(0, 16)}`;

const xml = (value: string): string => value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;").replace(/'/gu, "&apos;");

/**
 * The settings.xml: ONE server (the registry's id, with the user name and token, or the token as a bearer header when the registry has no user name), the repository and plugin repository at the company's address under that id, active.
 * No mirror, no proxy, no other server; the local repository is the cache folder (`-Dmaven.repo.local`, set in the container's environment).
 */
export function renderMavenSettings(access: FormatAccess): string {
  const id = mavenRepositoryId(access);
  const auth = access.username === undefined
    ? `<configuration><httpHeaders><property><name>Authorization</name><value>Bearer ${xml(access.token)}</value></property></httpHeaders></configuration>`
    : `<username>${xml(access.username)}</username><password>${xml(access.token)}</password>`;
  const repository = (tag: string): string => `<${tag}><id>${id}</id><url>${xml(access.holding.url)}</url><releases><enabled>true</enabled></releases><snapshots><enabled>true</enabled></snapshots></${tag}>`;
  return `<settings>\n  <servers><server><id>${id}</id>${auth}</server></servers>\n  <profiles><profile><id>rovara-private</id>\n    <repositories>${repository("repository")}</repositories>\n    <pluginRepositories>${repository("pluginRepository")}</pluginRepositories>\n  </profile></profiles>\n  <activeProfiles><activeProfile>rovara-private</activeProfile></activeProfiles>\n</settings>\n`;
}

/** The pinned plugin the install runs (resolves the project's dependencies and plugins into the local repository; runs nothing of the repository's). */
export const MAVEN_DEPENDENCY_PLUGIN = "org.apache.maven.plugins:maven-dependency-plugin:3.8.1:go-offline";

/** One Maven registry as the cache check sees it: the groupId prefixes it serves and its repository id this run (undefined when its token is not in this run: then nothing it serves may have come from any remote repository). */
export interface MavenCacheRegistry { scopes: readonly string[]; id: string | undefined }

/**
 * Before and after a run: for every artifact folder of the local repository, its `_remote.repositories` says which repository id each file came from. A folder under a group a registry serves must name that registry's id and no other; a folder
 * outside every scope must not name any registry's id. EVERY Maven registry of the company is checked, not only the job's, so a scoped group pulled from Maven Central by another job's run (a transitive dependency) is caught too.
 * Returns the first mismatch's group path (never a token), or undefined when the cache is as the scopes say.
 */
export async function mavenCacheMismatch(cacheDirectory: string, registries: readonly MavenCacheRegistry[]): Promise<string | undefined> {
  const prefixes = registries.map((registry) => ({ id: registry.id, paths: registry.scopes.map((scope) => scope.replace(/\./gu, "/")) }));
  const ours = new Set(registries.flatMap((registry) => (registry.id === undefined ? [] : [registry.id])));
  const serving = (relative: string) => prefixes.filter((entry) => entry.paths.some((prefix) => relative === prefix || relative.startsWith(`${prefix}/`)));
  /** Whether this folder's own record names a repository it should not (a served group from another, or a group nobody scoped from ours). */
  const recordMismatch = async (folder: string, relative: string): Promise<boolean> => {
    const record = await readText(join(folder, "_remote.repositories"));
    if (record.kind === "absent") return false;
    const ids = record.kind === "file" ? [...record.text.matchAll(/^[^#\n]+?>([^=\n]*)=/gmu)].map((match) => match[1]!) : ["(unreadable)"];
    const servedBy = serving(relative);
    if (servedBy.length === 0) return ids.some((from) => ours.has(from));
    return ids.some((from) => from !== "" && !servedBy.some((entry) => entry.id === from));
  };
  const walk = async (folder: string, relative: string): Promise<string | undefined> => {
    if (await recordMismatch(folder, relative)) return relative;
    for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const bad = await walk(join(folder, entry.name), relative === "" ? entry.name : `${relative}/${entry.name}`);
      if (bad !== undefined) return bad;
    }
    return undefined;
  };
  return walk(cacheDirectory, "");
}

// ---- Python

export type PythonLock = { kind: "uv"; packages: Array<{ name: string; registry: string | undefined }> } | { kind: "pip"; lines: Array<{ name: string; text: string; hashed: boolean }> };

/** The package blocks of a `uv.lock`: each `[[package]]`'s name and its source's registry address (undefined for a local, git or URL source). The format uv writes; anything it cannot read yields no packages. */
export function parseUvLock(text: string): Array<{ name: string; registry: string | undefined }> {
  const packages: Array<{ name: string; registry: string | undefined }> = [];
  for (const block of text.split(/^\[\[package\]\]\s*$/mu).slice(1)) {
    const name = /^name\s*=\s*"([^"]+)"/mu.exec(block)?.[1];
    if (name === undefined) continue;
    packages.push({ name: normalizePypiName(name), registry: /^source\s*=\s*\{\s*registry\s*=\s*"([^"]+)"/mu.exec(block)?.[1] });
  }
  return packages;
}

const trimSlash = (value: string): string => value.replace(/\/+$/u, "");

/** The registry-address rule for a uv lock: a scoped package names the company's address; nothing else names it. Returns the first offending package name, or undefined. */
export function uvIndexMismatch(packages: ReadonlyArray<{ name: string; registry: string | undefined }>, holding: FormatHolding): string | undefined {
  for (const entry of packages) {
    const ours = entry.registry !== undefined && trimSlash(entry.registry) === holding.url;
    const scoped = holding.scopes.includes(entry.name);
    if (scoped !== ours) return entry.name;
  }
  return undefined;
}

export type RequirementsReading = { ok: true; lines: Array<{ name: string; text: string; hashed: boolean }> } | { ok: false; key: string };
const REQUIREMENT = /^([A-Za-z0-9][A-Za-z0-9._-]*)(\[[A-Za-z0-9._,-]+\])?==([A-Za-z0-9][A-Za-z0-9._!+-]*)(?:\s*;\s*[^#\\]+?)?((?:\s+--hash=sha256:[0-9a-f]{64})*)\s*$/u;

/**
 * `requirements.txt` against an ALLOW-list: only `name==version` lines (an `;` marker and `--hash=sha256:` options allowed, a trailing `\` joins the next line), comments and blank lines. Every other line (`-r`, `-e`, `--index-url`, `--extra-index-url`,
 * `--find-links`, an address, a range) is refused and its first word named.
 */
export function parseRequirements(text: string): RequirementsReading {
  const lines: Array<{ name: string; text: string; hashed: boolean }> = [];
  const joined = text.replace(/\\\r?\n/gu, " ").split(/\r?\n/u);
  for (const raw of joined) {
    const line = raw.replace(/(^|\s)#.*$/u, "").replace(/\s+/gu, " ").trim();
    if (line === "") continue;
    const match = REQUIREMENT.exec(line);
    if (match === null) return { ok: false, key: nameableKey(line.split(/[\s=<>!~;[]/u)[0] ?? "", true) };
    lines.push({ name: normalizePypiName(match[1]!), text: line, hashed: (match[4] ?? "").trim() !== "" });
  }
  return { ok: true, lines };
}

export type PythonInspection = { kind: "none" } | { kind: "refused"; outcome: "refused_index_mismatch" | "refused_requirements" | "refused_manager_not_in_image"; detail?: string } | { kind: "job"; manager: "uv" | "pip"; lock: PythonLock; lockfileSha256: string };

const OTHER_LOCKS = ["poetry.lock", "Pipfile.lock", "pdm.lock"] as const;

async function inspectUv(text: string, holding: FormatHolding): Promise<PythonInspection> {
  const packages = parseUvLock(text);
  if (!packages.some((entry) => holding.scopes.includes(entry.name)) && !text.includes(holding.host)) return { kind: "none" };
  const bad = uvIndexMismatch(packages, holding);
  return bad === undefined
    ? { kind: "job", manager: "uv", lock: { kind: "uv", packages }, lockfileSha256: createHash("sha256").update(text).digest("hex") }
    : { kind: "refused", outcome: "refused_index_mismatch", detail: nameableKey(bad, true) };
}

function inspectPip(text: string, holding: FormatHolding): PythonInspection {
  const reading = parseRequirements(text);
  if (!reading.ok) return text.includes(holding.host) || holding.scopes.some((scope) => text.toLowerCase().includes(scope)) ? { kind: "refused", outcome: "refused_requirements", detail: reading.key } : { kind: "none" };
  const scoped = reading.lines.filter((line) => holding.scopes.includes(line.name));
  if (scoped.length === 0) return { kind: "none" };
  const unhashed = scoped.find((line) => !line.hashed);
  return unhashed === undefined
    ? { kind: "job", manager: "pip", lock: { kind: "pip", lines: reading.lines }, lockfileSha256: createHash("sha256").update(text).digest("hex") }
    : { kind: "refused", outcome: "refused_requirements", detail: `(${unhashed.name} has no --hash)` };
}

/** Which Python manager the repository uses for the registry, and the refusals that need no token: an unsupported manager that names the host, a uv lock that does not match the scopes, requirements that are not fully pinned or are unhashed for a scoped name. */
export async function inspectPython(directory: string, holding: FormatHolding): Promise<PythonInspection> {
  const uv = await readText(join(directory, "uv.lock"));
  if (uv.kind === "file") return inspectUv(uv.text, holding);
  const requirements = await readText(join(directory, "requirements.txt"));
  if (requirements.kind === "file") return inspectPip(requirements.text, holding);
  for (const name of OTHER_LOCKS) {
    const other = await readText(join(directory, name));
    if (other.kind === "file" && (other.text.includes(holding.host) || holding.scopes.some((scope) => other.text.toLowerCase().includes(`"${scope}"`)))) return { kind: "refused", outcome: "refused_manager_not_in_image" };
  }
  return { kind: "none" };
}

/** The public index the unscoped names are downloaded from (pip). */
export const PUBLIC_PYPI_INDEX = "https://pypi.org/simple";

/** The user name a Python registry's token is sent with: the one saved, else `__token__` (the name PyPI-style tokens use). */
export const pythonUsername = (access: FormatAccess): string => access.username ?? "__token__";

/** A netrc for the registry's host ALONE: a client that reads it sends the token to that host and no other. */
export const renderNetrc = (access: FormatAccess): string => `machine ${access.holding.host}\nlogin ${pythonUsername(access)}\npassword ${access.token}\n`;

/** The two requirement files pip downloads from: the scoped lines (private index only) and every other line (pypi.org only). */
export function pipRequirementFiles(lines: ReadonlyArray<{ name: string; text: string }>, holding: FormatHolding): { privateText: string; publicText: string } {
  const scoped = (line: { name: string }): boolean => holding.scopes.includes(line.name);
  const text = (picked: ReadonlyArray<{ text: string }>): string => (picked.length === 0 ? "" : `${picked.map((line) => line.text).join("\n")}\n`);
  return { privateText: text(lines.filter(scoped)), publicText: text(lines.filter((line) => !scoped(line))) };
}

// ---- the container's commands and what it is given

export const FORMAT_FILES = {
  settings: (key: string): string => `${key}.settings.xml`,
  netrc: (key: string): string => `${key}.netrc`,
  privateRequirements: (key: string): string => `${key}.private.txt`,
  publicRequirements: (key: string): string => `${key}.public.txt`,
};

/** The commands of one install, in order (each runs in its own container). `cache` is the manager's cache folder; `indexUrl` the company's index (pip). */
export function formatInstallCommands(input: { manager: FormatManager; key: string; cache: string; indexUrl?: string | undefined; hasPublic?: boolean | undefined }): string[][] {
  if (input.manager === "maven") return [["/usr/local/bin/mvn", "-B", "-ntp", "-q", "--settings", `${INSTALL_MOUNT_PATH}/${FORMAT_FILES.settings(input.key)}`, MAVEN_DEPENDENCY_PLUGIN]];
  if (input.manager === "uv") return [["/usr/local/bin/uv", "sync", "--frozen", "--no-build", "--no-install-project", "--all-extras", "--all-groups", "--no-progress"]];
  const pip = (index: string, file: string): string[] => ["/usr/local/bin/python3.12", "-m", "pip", "download", "--no-deps", "--only-binary=:all:", "--no-input", "--disable-pip-version-check", "--index-url", index, "-r", `${INSTALL_MOUNT_PATH}/${file}`, "-d", input.cache];
  return [pip(input.indexUrl ?? "", FORMAT_FILES.privateRequirements(input.key)), ...(input.hasPublic === true ? [pip(PUBLIC_PYPI_INDEX, FORMAT_FILES.publicRequirements(input.key))] : [])];
}

/** The fixed, non-secret environment of a format's container. Paths and switches only: the token is in the mounted files. */
export function formatInstallEnvironment(input: { manager: FormatManager; key: string; cache: string; home: string }): string[] {
  const mount = INSTALL_MOUNT_PATH;
  if (input.manager === "maven") return [`HOME=${input.home}`, `MAVEN_USER_HOME=${input.home}/.m2`, `MAVEN_OPTS=-Dmaven.repo.local=${input.cache}`, "MAVEN_ARGS=", "MAVEN_CONFIG=", "JAVA_TOOL_OPTIONS=", "_JAVA_OPTIONS=", "JDK_JAVA_OPTIONS="];
  if (input.manager === "uv") return [`HOME=${input.home}`, `NETRC=${mount}/${FORMAT_FILES.netrc(input.key)}`, `UV_CACHE_DIR=${input.cache}`, "UV_PROJECT_ENVIRONMENT=/tmp/rovara-venv", "UV_PYTHON_INSTALL_DIR=/tmp/rovara-uv-python", "UV_NO_CONFIG=1", "UV_NO_PROGRESS=1"];
  return [`HOME=${input.home}`, `NETRC=${mount}/${FORMAT_FILES.netrc(input.key)}`, "PIP_CONFIG_FILE=/dev/null", "PIP_CACHE_DIR=/tmp/rovara-pip-cache", "PIP_NO_INPUT=1", "PIP_DISABLE_PIP_VERSION_CHECK=1", "PYTHONDONTWRITEBYTECODE=1"];
}

/** The cache variables a sandbox command gets after the install (no token, no network to the registry needed): see package-cache.ts. */
export const MAVEN_LEGACY_LOCAL_REPOSITORY = "-Dmaven.legacyLocalRepo=true";

// ---- the result of one run

const FORMAT_REFUSED = /status code: 40[134]|reason phrase: (?:Unauthorized|Forbidden)|\b40[134] (?:Client Error|Unauthorized|Forbidden|Not Found)|HTTP status client error \(40[134]|Authentication (?:failed|required)/iu;
const FORMAT_UNRESOLVED = /UnknownHostException|Name or service not known|Temporary failure in name resolution|dns error|failed to lookup address|nodename nor servname|NameResolutionError/iu;
const FORMAT_NETWORK = /ETIMEDOUT|Connection (?:timed out|reset|refused)|ConnectTimeout|Read timed out|ReadTimeoutError|Connection reset by peer|\b50[0234]\b[^\n]*(?:Bad Gateway|Service Unavailable|Gateway Time-?out|Internal Server Error)|timed out/iu;

/** The fixed outcome of one format run from its SCRUBBED output. `hosts` are the registry hosts the run used; a refusal status or an unresolvable name is read only when the output names one of them. */
export function classifyFormatOutput(result: { exitCode: number | null; stdout: string; stderr: string; timedOut?: boolean | undefined }, hosts: readonly string[]): "installed" | "failed_timeout" | "registry_not_allowed" | "untested_refused" | "failed_network" | "failed_public_registry" | "failed_unknown" {
  const text = `${result.stderr}\n${result.stdout}`;
  if (result.exitCode === 0 && result.timedOut !== true) return "installed";
  if (result.timedOut === true) return "failed_timeout";
  const names = hosts.some((host) => text.toLowerCase().includes(host));
  if (FORMAT_UNRESOLVED.test(text) && names) return "registry_not_allowed";
  if (FORMAT_REFUSED.test(text)) return names ? "untested_refused" : "failed_public_registry";
  if (FORMAT_NETWORK.test(text)) return "failed_network";
  return "failed_unknown";
}

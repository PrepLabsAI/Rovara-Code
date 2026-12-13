// Private packages P2a: what the install step decides BEFORE any token is fetched, and how it reads the result. Pure functions and bounded file reads; nothing here starts a container or touches a secret.
//   - `inspectRepository`: which package manager a repository uses (from its lockfile; never the repo's own pin), whether it names a supported private host, and its `.npmrc`;
//   - `parseNpmrc`: the repository's `.npmrc` checked against an ALLOW-list (never a deny-list), and the lines that are kept for the derived copy;
//   - `renderDerivedNpmrc`, `renderUserNpmrc`, `renderYarnrc`: the token files (the token is an argument, never stored here);
//   - `classifyInstallOutput`: the scrubbed output of one run, reduced to a fixed outcome code. Nothing of the output leaves this module.
import { createHash } from "node:crypto";
import { lstat, open, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { PRIVATE_REGISTRY_HOSTS, redactText, type PrivateRegistryHost } from "@agentx/contracts";

export const GITHUB_PACKAGES_HOST = "npm.pkg.github.com";
/** npmjs.com's registry: private (scoped) packages with an npm access token. It stays a PUBLIC host for every scope the company does not hold (`PUBLIC_REGISTRY_HOSTS`). */
export const NPMJS_HOST = "registry.npmjs.org";
/** yarn 1 lockfiles name npm's registry by this alias (`resolved "https://registry.yarnpkg.com/@scope/..."`). */
const YARN_ALIAS_HOST = "registry.yarnpkg.com";
const PRIVATE_HOSTS = Object.keys(PRIVATE_REGISTRY_HOSTS) as PrivateRegistryHost[];
/** The scopes the company holds a token for, by host (the npm scopes whose packages come from that host). */
export type HeldScopes = Readonly<Partial<Record<PrivateRegistryHost, readonly string[]>>>;
/** The scopes a repository's `.npmrc` routes to a host Rovara holds a token for, by host. */
export type RoutedScopes = Partial<Record<PrivateRegistryHost, string[]>>;
/** What one install writes for one host: the scopes routed to it and the token that is sent to that host alone. */
export interface HostAccess { host: PrivateRegistryHost; scopes: readonly string[]; token: string }
/** Where the install container reads its token files (the host folder is mounted read-only at this fixed path). */
export const INSTALL_MOUNT_PATH = "/run/rovara-install";
/** The package managers the worker image ships (official node image: npm 10 and yarn 1.22). pnpm and Yarn Berry are refused until an image lane pins them. */
export type InstallManager = "npm" | "yarn1" | "maven" | "uv" | "pip";
export type LockfileKind = "npm" | "yarn1" | "pnpm" | "berry";

export const PRIVATE_INSTALL_OUTCOMES = [
  "installed", "untested_missing", "untested_withheld", "untested_refused", "registry_unreachable",
  "refused_manager_not_in_image", "refused_ambiguous_lockfile", "refused_no_lockfile", "refused_npmrc_key", "refused_devcontainer", "refused_not_ec2", "refused_no_secure_tmpfs", "refused_unsafe_token",
  "refused_index_mismatch", "refused_maven_config", "refused_requirements", "registry_not_allowed",
  "failed_token_unavailable", "failed_network", "failed_public_registry", "failed_engine", "failed_timeout", "failed_changed_files", "failed_unknown",
] as const;
export type PrivateInstallOutcome = (typeof PRIVATE_INSTALL_OUTCOMES)[number];

/** One line per outcome, in fixed words (what the diagnostic and the person see). Never a package-manager line. */
export const PRIVATE_INSTALL_SENTENCES: Readonly<Record<Exclude<PrivateInstallOutcome, "installed">, string>> = {
  untested_missing: "the company has no package token for this registry",
  untested_withheld: "Rovara could not read the company's package token settings for this run, so private packages were not installed",
  untested_refused: "the package token was not accepted by the registry",
  registry_unreachable: "Rovara staff must turn on GitHub Packages for this install",
  refused_manager_not_in_image: "this repository's package manager is not in Rovara's image yet (npm, yarn 1, Maven, uv and pip only)",
  refused_ambiguous_lockfile: "this repository has more than one lockfile, so Rovara cannot tell which package manager to use",
  refused_no_lockfile: "this repository has no lockfile, so Rovara cannot install private packages safely",
  refused_npmrc_key: "this repository's .npmrc sets something Rovara does not allow for a private install",
  refused_devcontainer: "a project with a devcontainer cannot use private package registries yet",
  refused_not_ec2: "private package installs run on Rovara's hosted workers only",
  refused_no_secure_tmpfs: "this machine has no private memory-only folder for the package token",
  refused_index_mismatch: "a package the company's registry serves comes from another registry in this repository's lock file, or a package that is not the registry's comes from it",
  refused_maven_config: "this repository's Maven setup (a build extension, or an .mvn file that sets options) could run its code while the package token is present",
  refused_requirements: "this repository's requirements.txt has a line Rovara does not allow for a private install (only name==version lines, with hashes for the private packages)",
  registry_not_allowed: "the registry's address is not on this install's list of reachable sites; ask whoever runs this Rovara install to allow it",
  refused_unsafe_token: "Rovara cannot use the company's package token",
  failed_token_unavailable: "Rovara could not get the company's package token for this run",
  failed_network: "the registry could not be reached",
  failed_public_registry: "a public registry refused the install",
  failed_engine: "the repository needs a Node version the image does not have",
  failed_timeout: "the install took too long",
  failed_changed_files: "the install changed the repository's tracked files",
  failed_unknown: "the install failed",
};

// ---- the repository's .npmrc: an allow-list

const SIMPLE_KEYS: ReadonlySet<string> = new Set(["engine-strict", "legacy-peer-deps", "strict-peer-deps", "auto-install-peers", "save-exact", "save-prefix", "package-lock", "fund", "audit", "loglevel", "progress"]);
const SIMPLE_VALUE = /^[A-Za-z0-9._~^-]{0,32}$/u;
const SCOPE_KEY = /^(@[a-z0-9][a-z0-9._-]{0,63}):registry$/u;
const PUBLIC_REGISTRY_HOSTS: ReadonlySet<string> = new Set([NPMJS_HOST, YARN_ALIAS_HOST]);
const authKeyOf = (host: string): string => `//${host}/:_authToken`;
/** The token lines a repository's `.npmrc` may carry for a host Rovara holds a token for: dropped whatever their value (`${NPM_TOKEN}` included), never used. */
const AUTH_KEYS: ReadonlySet<string> = new Set(PRIVATE_HOSTS.map(authKeyOf));

/** The refused key as it may be named: a short, plain name, never a value and never a line that has no `=` (such a line could itself be a pasted secret). */
export function nameableKey(key: string, hadEquals: boolean): string {
  if (!hadEquals || !/^[A-Za-z0-9@_:/.-]{1,80}$/u.test(key) || redactText(key) !== key) return "(a line without a name)";
  return key;
}

export type NpmrcReading = { ok: true; kept: string[]; routed: RoutedScopes; droppedAuth: boolean } | { ok: false; key: string };

const unquote = (value: string): string => (/^(["']).*\1$/u.test(value) && value.length >= 2 ? value.slice(1, -1) : value);
const hostOf = (url: string): string | undefined => { try { const parsed = new URL(url); return parsed.protocol === "https:" ? parsed.hostname.toLowerCase() : undefined; } catch { return undefined; } };

type LineResult = { kind: "keep"; line: string } | { kind: "scope"; scope: string; host: PrivateRegistryHost } | { kind: "drop" } | { kind: "refuse" };

/** The host the company holds `scope` at, if any. */
const holderOf = (held: HeldScopes, scope: string): PrivateRegistryHost | undefined => PRIVATE_HOSTS.find((host) => held[host]?.includes(scope));

/**
 * One `@scope:registry` line: GitHub Packages (the scope is ours to route), npmjs.com for a scope the company holds there (ours to route; for a scope it holds nowhere the line is the public default and is kept),
 * another public registry for a scope the company holds nowhere (kept), or refused. A scope the company holds at one host is never routed to another.
 */
function readScopeLine(scope: string, key: string, value: string, held: HeldScopes): LineResult {
  const host = hostOf(value);
  if (host === undefined) return { kind: "refuse" };
  const holder = holderOf(held, scope);
  if (host === GITHUB_PACKAGES_HOST) return holder === undefined || holder === host ? { kind: "scope", scope, host } : { kind: "refuse" };
  if (holder === host && host === NPMJS_HOST) return { kind: "scope", scope, host };
  return PUBLIC_REGISTRY_HOSTS.has(host) && holder === undefined ? { kind: "keep", line: `${key}=${value}` } : { kind: "refuse" };
}

/** One line against the allow-list. */
function readLine(key: string, value: string, hasValue: boolean, held: HeldScopes): LineResult {
  if (AUTH_KEYS.has(key)) return { kind: "drop" };
  const scope = SCOPE_KEY.exec(key)?.[1];
  if (scope !== undefined) return readScopeLine(scope, key, value, held);
  if (key === "registry") {
    const host = hostOf(value);
    return host !== undefined && PUBLIC_REGISTRY_HOSTS.has(host) ? { kind: "keep", line: `${key}=${value}` } : { kind: "refuse" };
  }
  if (SIMPLE_KEYS.has(key) && SIMPLE_VALUE.test(value)) return { kind: "keep", line: hasValue ? `${key}=${value}` : key };
  return { kind: "refuse" };
}

/**
 * Reads a repository's `.npmrc` (text) against the allow-list. Every key must be one of: `@<scope>:registry` (to GitHub Packages, to npmjs.com for a scope the company holds there, or to a public registry for a scope the company holds nowhere), `registry` (a public registry only), the
 * `_authToken` line of GitHub Packages or npmjs.com (dropped whatever its value, `${NPM_TOKEN}` included), or one of a few harmless switches. `companyScopes` is the scopes held at GitHub Packages (the first host), or the scopes held by host. Anything else is refused and its KEY is named: `script-shell`, `node-options`, `globalconfig`, `userconfig`, `prefix`,
 * `cache`, `proxy`, `https-proxy`, `ca`, `cafile`, `always-auth`, `_auth`, any other host's token or password, any `${...}` outside the dropped auth line, an INI section.
 */
export function parseNpmrc(text: string, companyScopes: readonly string[] | HeldScopes): NpmrcReading {
  const held: HeldScopes = Array.isArray(companyScopes) ? { [GITHUB_PACKAGES_HOST]: companyScopes as readonly string[] } : (companyScopes as HeldScopes);
  const kept: string[] = [];
  const routed: Record<string, Set<string>> = {};
  let droppedAuth = false;
  for (const raw of text.split(/\r?\n/u)) {
    const line = raw.trim();
    if (line === "" || line.startsWith(";") || line.startsWith("#")) continue;
    const at = line.indexOf("=");
    const key = (at < 0 ? line : line.slice(0, at)).trim();
    const read = readLine(key, at < 0 ? "" : unquote(line.slice(at + 1).trim()), at >= 0, held);
    if (read.kind === "refuse") return { ok: false, key: nameableKey(key, at >= 0) };
    if (read.kind === "keep") kept.push(read.line);
    else if (read.kind === "scope") (routed[read.host] ??= new Set()).add(read.scope);
    else droppedAuth = true;
  }
  return { ok: true, kept, routed: Object.fromEntries(Object.entries(routed).map(([host, scopes]) => [host, [...scopes]])), droppedAuth };
}

// ---- the token files (the token is an argument; these functions store nothing)

const registryUrl = (host: string): string => `https://${host}/`;
const byHost = (access: readonly HostAccess[]): HostAccess[] => [...access].sort((left, right) => (left.host < right.host ? -1 : left.host > right.host ? 1 : 0));
const routeLines = (access: readonly HostAccess[]): string[] => byHost(access).flatMap((entry) => [...new Set(entry.scopes)].sort().map((scope) => `${scope}:registry=${registryUrl(entry.host)}`));
const authLines = (access: readonly HostAccess[]): string[] => byHost(access).map((entry) => `${authKeyOf(entry.host)}=${entry.token}`);

/** The npm userconfig: scope routing and ONE host-keyed token line per host (each token goes to its own host alone). Never an unscoped `_authToken`, `_auth` or `always-auth`. */
export const renderUserNpmrcFor = (access: readonly HostAccess[]): string => `${[...routeLines(access), ...authLines(access)].join("\n")}\n`;

/** The copy mounted over the repository's `.npmrc` inside the container only: the kept lines, our routing, and the one token line per host. */
export function renderDerivedNpmrcFor(kept: readonly string[], access: readonly HostAccess[]): string {
  return `${[...new Set([...kept, ...routeLines(access)]), ...authLines(access)].join("\n")}\n`;
}

/**
 * The yarn 1 rc (`--use-yarnrc`): the same routing and token, in yarn's own quoting. Yarn 1 reads an extra rc file ONLY into its own "yarn" registry; the "npm" registry, which downloads every tarball and decides whether
 * the token is sent, reads only `npm_config_*` variables and `.npmrc` files (proven on a fake registry: with `--no-default-rc` yarn 1.22 sent no token at all). So the token reaches yarn through the npm userconfig (mounted, token
 * line host-keyed) and the repository's own `.npmrc` / `.yarnrc` are replaced inside the container (`derivedNpmrc`, `blankYarnrc` of the container arguments), never read from the repository.
 */
export function renderYarnrcFor(access: readonly HostAccess[]): string {
  const lines = byHost(access).flatMap((entry) => [...new Set(entry.scopes)].sort().map((scope) => `"${scope}:registry" "${registryUrl(entry.host)}"`));
  return `${[...lines, ...byHost(access).map((entry) => `"${authKeyOf(entry.host)}" "${entry.token}"`)].join("\n")}\n`;
}

const githubAccess = (scopes: readonly string[], token: string): HostAccess[] => [{ host: GITHUB_PACKAGES_HOST, scopes, token }];
/** The GitHub Packages-only forms of the three renderers above (one host, one token). */
export const renderUserNpmrc = (scopes: readonly string[], token: string): string => renderUserNpmrcFor(githubAccess(scopes, token));
export const renderDerivedNpmrc = (kept: readonly string[], scopes: readonly string[], token: string): string => renderDerivedNpmrcFor(kept, githubAccess(scopes, token));
export const renderYarnrc = (scopes: readonly string[], token: string): string => renderYarnrcFor(githubAccess(scopes, token));


// ---- the repository

export interface RepositoryInspection {
  /** Whether the repository names a supported host anywhere that decides where packages come from: its `.npmrc`, a yarn rc, or a lockfile's `resolved` addresses. */
  namesHost: boolean;
  /** Which hosts it names (GitHub Packages by its address; npmjs.com only through a scope the company holds there, since every npm repository names npmjs.com). */
  hosts: PrivateRegistryHost[];
  /** The package managers its lockfiles belong to (distinct). */
  lockfiles: LockfileKind[];
  /** SHA-256 of the lockfile of the one manager (or of all, in order, when there are several), for the resume rule. */
  lockfileSha256?: string;
  /** The `.npmrc`: absent, a regular file with its text, or something else (a link, a folder). */
  npmrc: { kind: "absent" } | { kind: "file"; text: string } | { kind: "other" };
  /** The `.yarnrc` (yarn 1 reads it from the project folder): the same three cases. It is never read by the install; a regular file is covered by an empty one inside the container. */
  yarnrc: { kind: "absent" } | { kind: "file"; text: string } | { kind: "other" };
}

const LOCKFILE_BYTES_MAX = 64 * 1024 * 1024;
const RC_BYTES_MAX = 64 * 1024;
const LOCKFILES = [["package-lock.json", "npm"], ["npm-shrinkwrap.json", "npm"], ["yarn.lock", "yarn1"], ["pnpm-lock.yaml", "pnpm"]] as const;

const lstatOrUndefined = (path: string) => lstat(path).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw error; });

async function readSmallFile(path: string): Promise<{ kind: "absent" } | { kind: "file"; text: string } | { kind: "other" }> {
  const info = await lstatOrUndefined(path);
  if (info === undefined) return { kind: "absent" };
  if (!info.isFile() || info.size > RC_BYTES_MAX) return { kind: "other" };
  return { kind: "file", text: await readFile(path, "utf8") };
}

async function readBounded(path: string): Promise<Buffer | undefined> {
  const info = await lstatOrUndefined(path);
  if (info === undefined || !info.isFile() || info.size > LOCKFILE_BYTES_MAX) return undefined;
  const handle = await open(path, "r");
  try { return await handle.readFile(); } finally { await handle.close(); }
}

/**
 * The supported hosts a file names. GitHub Packages: its address anywhere. npmjs.com: a package of a scope the company holds there, in a lockfile's `resolved` address (npm's or yarn 1's alias for it), or the scope routed
 * in an rc file. An npm repository with no such scope names npmjs.com only as the public default, which is no reason to run the private install.
 */
function hostsNamed(text: { includes(value: string): boolean }, held: HeldScopes, rc: boolean): PrivateRegistryHost[] {
  const hosts: PrivateRegistryHost[] = [];
  if (text.includes(GITHUB_PACKAGES_HOST)) hosts.push(GITHUB_PACKAGES_HOST);
  if ((held[NPMJS_HOST] ?? []).some((scope) => [NPMJS_HOST, YARN_ALIAS_HOST].some((host) => text.includes(`${host}/${scope}/`)) || (rc && text.includes(`${scope}:registry`)))) hosts.push(NPMJS_HOST);
  return hosts;
}

/** Reads the repository's files at `directory` (at the recorded commit, before any install): lockfiles, rc files and the `.npmrc`. A bounded, read-only look; no repository code runs. `held` is the scopes the company holds, by host. */
export async function inspectRepository(directory: string, held: HeldScopes = {}): Promise<RepositoryInspection> {
  const kinds = new Set<LockfileKind>();
  const hash = createHash("sha256");
  const named = new Set<PrivateRegistryHost>();
  for (const [name, kind] of LOCKFILES) {
    const bytes = await readBounded(join(directory, name));
    if (bytes === undefined) continue;
    // A Yarn Berry lockfile starts with its `__metadata` block; a yarn 1 lockfile has none.
    kinds.add(kind === "yarn1" && bytes.subarray(0, 4_096).includes("__metadata") ? "berry" : kind);
    hash.update(`${name}\0`).update(bytes);
    for (const host of hostsNamed(bytes, held, false)) named.add(host);
  }
  const npmrc = await readSmallFile(join(directory, ".npmrc"));
  const yarnrc = await readSmallFile(join(directory, ".yarnrc"));
  const berryrc = await readSmallFile(join(directory, ".yarnrc.yml"));
  for (const rc of [yarnrc, berryrc, npmrc]) if (rc.kind === "file") for (const host of hostsNamed(rc.text, held, true)) named.add(host);
  const hosts = PRIVATE_HOSTS.filter((host) => named.has(host));
  return { namesHost: hosts.length > 0, hosts, lockfiles: [...kinds], ...(kinds.size === 0 ? {} : { lockfileSha256: hash.digest("hex") }), npmrc, yarnrc };
}

// ---- yarn 1 and the npmjs.com token
//
// yarn 1.22's npm registry (`isRequestToRegistry`) sends the token of a request whose registry is registry.npmjs.org to any host that is a SUBSTRING of "https://registry.yarnpkg.com"
// (`YARN_REGISTRY.indexOf(request.host) !== -1`), not only to the alias itself: `pkg.com`, `npkg.com`, `arnpkg.com` and the like. A yarn.lock `resolved` address, or a package.json dependency given as an
// address (resolved before `--frozen-lockfile` is checked), at such a host would carry the npmjs.com token there for any scoped package. npm itself keys the token by the exact host (nerf-dart), so npm is not affected.
// So a yarn 1 repository is refused while the company holds an npmjs.com token if its yarn.lock or any package.json names such a host. `registry.yarnpkg.com` itself is yarn's designed alias for npm's registry.
const YARN_REGISTRY_URL = "https://registry.yarnpkg.com";
const AUTHORITY = /(?:[a-z][a-z0-9+.-]*:)?\/\/([^\s"'<>\\/?#]+)/giu;
const PACKAGE_JSON_DEPTH = 6;
const PACKAGE_JSON_DIRECTORIES_MAX = 5_000;
const unescaped = (text: string): string => text.replace(/\\u([0-9a-fA-F]{4})/gu, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))).replace(/\\(.)/gu, "$1");

/** The hosts in `text` (a yarn.lock or a package.json) that yarn 1 would send the npmjs.com token to besides registry.npmjs.org and its alias registry.yarnpkg.com. */
export function yarnTokenTrapHosts(text: string): string[] {
  const found = new Set<string>();
  for (const match of unescaped(text).matchAll(AUTHORITY)) {
    let host: string;
    try { host = new URL(`https://${match[1]!}/`).hostname; } catch { continue; }
    for (const candidate of [host, host.replace(/^www\./u, "")]) {
      if (candidate !== "" && candidate !== YARN_ALIAS_HOST && YARN_REGISTRY_URL.includes(candidate)) found.add(candidate);
    }
  }
  return [...found].sort();
}

/** One folder's package.json (into `files`) and the folders to look in next (node_modules and dot folders skipped; a link is neither a file nor a folder here, so it is never followed). */
async function readFolder(folder: string, files: string[], next: string[]): Promise<void> {
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    if (entry.isFile() && entry.name === "package.json") files.push(join(folder, entry.name));
    else if (entry.isDirectory() && entry.name !== "node_modules" && !entry.name.startsWith(".")) next.push(join(folder, entry.name));
  }
}

/** The package.json files under `directory`, to a fixed depth; undefined when there are too many folders to look at. */
async function packageJsonFiles(directory: string): Promise<string[] | undefined> {
  const files: string[] = [];
  let level = [directory], seen = 0;
  for (let depth = 0; depth <= PACKAGE_JSON_DEPTH && level.length > 0; depth += 1) {
    seen += level.length;
    if (seen > PACKAGE_JSON_DIRECTORIES_MAX) return undefined;
    const next: string[] = [];
    for (const folder of level) await readFolder(folder, files, next);
    level = next;
  }
  return files;
}

/** Whether a yarn 1 repository at `directory` names a host yarn 1 would send the npmjs.com token to (see above). A file that cannot be read whole, or too large a tree, counts as naming one. */
export async function yarnTokenTrap(directory: string): Promise<boolean> {
  const packageJsons = await packageJsonFiles(directory);
  if (packageJsons === undefined) return true;
  for (const path of [join(directory, "yarn.lock"), ...packageJsons]) {
    const bytes = await readBounded(path);
    if (bytes === undefined || yarnTokenTrapHosts(bytes.toString("utf8")).length > 0) return true;
  }
  return false;
}

/** The manager of a repository, or the plain refusal: no lockfile, several managers, or one the image does not ship. */
export function selectManager(lockfiles: readonly LockfileKind[]): { ok: true; manager: InstallManager } | { ok: false; outcome: "refused_no_lockfile" | "refused_ambiguous_lockfile" | "refused_manager_not_in_image" } {
  if (lockfiles.length === 0) return { ok: false, outcome: "refused_no_lockfile" };
  if (lockfiles.length > 1) return { ok: false, outcome: "refused_ambiguous_lockfile" };
  const kind = lockfiles[0]!;
  return kind === "npm" || kind === "yarn1" ? { ok: true, manager: kind } : { ok: false, outcome: "refused_manager_not_in_image" };
}

/** The fixed command of a manager (the image's own, scripts off, repository code not loaded). The argument list is asserted exactly by the container's args check. */
/**
 * The token files of ONE repository's install, named by its repository key (private-install-container.ts `installRepositoryKey`): its npm userconfig and its yarn rc, each carrying only the tokens of the hosts THAT repository
 * needs, so a repository that names only GitHub Packages never has npmjs.com's token in any config it reads (and the reverse).
 */
export const userconfigFileOf = (key: string): string => `${key}.userrc`;
export const yarnrcFileOf = (key: string): string => `${key}.yarnrc`;

export function installCommand(manager: InstallManager, key: string): string[] {
  if (manager === "npm") return ["/usr/local/bin/npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=warn", "--include=dev"];
  return ["/usr/local/bin/yarn", "install", "--frozen-lockfile", "--ignore-scripts", "--non-interactive", "--no-progress", "--use-yarnrc", `${INSTALL_MOUNT_PATH}/${yarnrcFileOf(key)}`, "--production=false"];
}

// ---- the result of one run

export interface InstallRunResult { exitCode: number | null; stdout: string; stderr: string; timedOut?: boolean | undefined }

const hostPattern = (hosts: readonly string[]): string => hosts.map((host) => host.replace(/\./gu, "\\.")).join("|");
const REFUSED_STATUS = /E40[134]\b|\b40[134] (?:Unauthorized|Forbidden|Not Found)|Request failed "40[134]|Incorrect or missing password|authentication token/iu;
const NETWORK = /ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ESOCKETTIMEDOUT|socket hang up|network (?:timeout|error)|\b5\d\d\b[^\n]*(?:Bad Gateway|Service Unavailable|Gateway Time-?out|Internal Server Error)|E5\d\d/iu;

/**
 * The fixed outcome of one run, from its SCRUBBED output (the caller scrubs the token first). Reads classes of failure only; no text of the output is returned.
 * A 401, 403 or 404 that names the supported host is the registry saying no to a token that was used. The same code from a public host is not the package token's fault.
 */
export function classifyInstallOutput(result: InstallRunResult, hosts: readonly PrivateRegistryHost[] = [GITHUB_PACKAGES_HOST]): PrivateInstallOutcome {
  const text = `${result.stderr}\n${result.stdout}`;
  if (result.exitCode === 0 && result.timedOut !== true) return "installed";
  if (result.timedOut === true) return "failed_timeout";
  // "Rovara staff must turn on GitHub Packages" is GitHub Packages' sentence: npmjs.com is on the default allow list, so its unreachable is an ordinary network fault.
  const GITHUB = hostPattern(hosts.filter((host) => host === GITHUB_PACKAGES_HOST));
  if (GITHUB !== "" && new RegExp(`ENOTFOUND[^\\n]*(?:${GITHUB})|(?:${GITHUB})[^\\n]*ENOTFOUND|NXDOMAIN[^\\n]*(?:${GITHUB})`, "iu").test(text)) return "registry_unreachable";
  const namesHost = hosts.length > 0 && new RegExp(hostPattern(hosts), "iu").test(text);
  if (REFUSED_STATUS.test(text) && namesHost) return "untested_refused";
  if (/EBADENGINE|The engine "[^"]+" is incompatible/u.test(text)) return "failed_engine";
  if (NETWORK.test(text) || (hosts.includes(NPMJS_HOST) && /ENOTFOUND/u.test(text) && text.includes(NPMJS_HOST))) return "failed_network";
  if (REFUSED_STATUS.test(text)) return "failed_public_registry";
  return "failed_unknown";
}

/** True for the outcomes that are a network fault worth one retry. */
export const isRetryable = (outcome: PrivateInstallOutcome): boolean => outcome === "failed_network";

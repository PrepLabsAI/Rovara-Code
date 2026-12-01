// Lane P5a (DEC 435 delta D4.1): the file side of the static package-key check. It reads the few config files that say where a repository's packages come from, from the repository's working copy
// at the recorded commit, and hands their text to the pure detector in @agentx/contracts. Nothing here runs a command, installs, reads Secrets Manager or returns a token: a token value written in
// a committed file is reported by the detector as file, line and host only.
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import { packageKeyWords, packageRegistryName } from "@preplabsai/rovara-code-api";
import { classifyInstallFailure, detectStaticPackageKeys, redactText, type HasCompanyToken, type PackageKeyFile, type PackageKeyUntested, type StaticPackageKeyResult } from "@agentx/contracts";

/** Repository-root files the detector reads. A file that is not there, is a link, or is not a regular file is skipped (a link could point outside the repository). */
export const PACKAGE_KEY_FILE_NAMES = [".npmrc", ".yarnrc.yml", ".yarnrc", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml"] as const;
/** A config file is small; a lockfile may be large. A file over its bound is skipped, never read in part. */
export const PACKAGE_KEY_FILE_MAX_BYTES = { config: 64 * 1024, lockfile: 24 * 1024 * 1024 } as const;
const isLockfile = (name: string): boolean => name.endsWith(".lock") || name.endsWith(".json") || name === "pnpm-lock.yaml";

async function readOne(repositoryRoot: string, name: string): Promise<PackageKeyFile | undefined> {
  const path = join(repositoryRoot, name);
  const info = await lstat(path).catch(() => undefined);
  if (info === undefined || !info.isFile()) return undefined;
  if (info.size > (isLockfile(name) ? PACKAGE_KEY_FILE_MAX_BYTES.lockfile : PACKAGE_KEY_FILE_MAX_BYTES.config)) return undefined;
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => undefined);
  if (handle === undefined) return undefined;
  try {
    return { path: name, text: await handle.readFile({ encoding: "utf8" }) };
  } finally {
    await handle.close();
  }
}

export async function readPackageKeyFiles(repositoryRoot: string): Promise<PackageKeyFile[]> {
  const files = await Promise.all(PACKAGE_KEY_FILE_NAMES.map((name) => readOne(repositoryRoot, name)));
  return files.filter((file): file is PackageKeyFile => file !== undefined);
}

/**
 * The wiring point for the setup run: call it for each repository BEFORE any install. When the result carries `untested`, the repository is `untested: needs_package_key` and no install command may be
 * run for it. `hasCompanyToken` answers only set / not set.
 */
export async function detectRepositoryPackageKeys(input: { repositoryRoot: string; repo: string; hasCompanyToken: HasCompanyToken }): Promise<StaticPackageKeyResult> {
  return detectStaticPackageKeys({ repo: input.repo, files: await readPackageKeyFiles(input.repositoryRoot), hasCompanyToken: input.hasCompanyToken });
}

/** What the clone-only preparation's private install step recorded for one repository (`privateInstall`), or nothing. */
export type RecordedInstall = { outcome?: string | undefined } | undefined;

/** What the preparation's private install step did with the company's package token for one repository: it was offered none (`none`), it was TRIED (`used`: installed, or the registry refused it), or one is stored but was never tried here (`unused`: the step refused or failed for another reason, e.g. a manager that is not in the image). */
export type TokenState = "none" | "used" | "unused";
const TOKEN_USED: ReadonlySet<string> = new Set(["installed", "untested_refused"]);
export function tokenStateOf(recorded: RecordedInstall): TokenState {
  if (recorded === undefined || recorded.outcome === "untested_missing") return "none";
  return recorded.outcome !== undefined && TOKEN_USED.has(recorded.outcome) ? "used" : "unused";
}
/** A token exists for the company (whether or not it was tried). */
const hasStoredToken = (recorded: RecordedInstall): boolean => tokenStateOf(recorded) !== "none";

/** What the run knows about one repository's private registries before any command: the registries its files name, and `untested` when it cannot be installed for want of a token (zero installs). */
export interface RepositoryPackageKeys { registries: Array<{ host: string; scopes: string[] }>; untested?: PackageKeyUntested | undefined }

/** The word of an untested repository: `missing` and `refused` are the registry's answers; `unused` says a stored token was never tried here, so the person is never told a good token was refused. */
export type PackageKeyWordsDetail = PackageKeyUntested["detail"] | "unused";
export interface PackageKeyRow { host: string; scopes: string[]; detail: PackageKeyWordsDetail }

/**
 * The wiring of the static check into the Get ready run (PACKAGE-KEY-WIRING): read the repository's own config and lockfiles BEFORE the first command. A repository the preparation already installed
 * (`installed`) is never untested; one whose token the registry refused is untested with `refused`; one with no token offered is untested with `missing`. Only a LOCKFILE that resolves from GitHub Packages
 * decides before an install (a `.npmrc` that only publishes there installs normally). Unreadable files: nothing is claimed.
 */
export async function packageKeysBeforeInstall(input: { repositoryRoot: string; repo: string; recorded: RecordedInstall }): Promise<RepositoryPackageKeys> {
  const refused = input.recorded?.outcome === "untested_refused";
  const found = await detectRepositoryPackageKeys({ repositoryRoot: input.repositoryRoot, repo: input.repo, hasCompanyToken: () => !refused && hasStoredToken(input.recorded) }).catch(() => undefined);
  if (found === undefined) return { registries: [] };
  const registries = found.registries.map((registry) => ({ host: registry.host, scopes: registry.scopes }));
  if (found.untested === undefined || input.recorded?.outcome === "installed") return { registries };
  return { registries, untested: refused ? { ...found.untested, detail: "refused" } : found.untested };
}

/**
 * After an install line failed: is it a package key matter (401 / 403 / a private 404 on a private host the repository names)? Undefined: it is not, and the AI may try. The registry's `refused` answer only counts
 * as a refused TOKEN when the token was really tried (`used`); a stored token that was never tried here (`unused`, e.g. pnpm) says so instead of blaming it.
 */
export function packageKeyOfFailure(input: { repo: string; output: string; exitCode: number | null; keys: RepositoryPackageKeys | undefined; recorded: RecordedInstall }): PackageKeyRow | undefined {
  const verdict = classifyInstallFailure({ output: input.output, exitCode: input.exitCode, repos: [{ repo: input.repo, registries: input.keys?.registries ?? [] }], hasCompanyToken: () => hasStoredToken(input.recorded) });
  const found = verdict.outcome === "needs_package_key" ? verdict.repos.find((entry) => entry.repo === input.repo)?.untested : undefined;
  if (found === undefined) return undefined;
  return { host: found.registryHost, scopes: found.scopes, detail: tokenStateOf(input.recorded) === "unused" ? "unused" : found.detail };
}

/** The ask a repository that waits for a package token carries (and its words). A scope or host the redactor would change reads like a value, so it is left out (never named and never sent); the words are at most 300 characters and, if the redactor would still change them, a fixed generic sentence replaces them. A row built from this is never refused by a broker, old or new. */
export function packageKeyAsk(row: PackageKeyRow): { kind: "token"; host?: string; scopes: string[]; detail: PackageKeyWordsDetail; why: string } {
  const plain = (text: string): boolean => redactText(text) === text;
  const scopes = row.scopes.filter(plain);
  const host = plain(row.host) ? row.host : undefined;
  const words = (named: string[], registry: string | undefined): string => packageKeyWords(row.detail, packageRegistryName(registry), named);
  const why = [words(scopes, host), words([], host), words([], undefined)].find(plain) ?? words([], undefined);
  return { kind: "token", ...(host === undefined ? {} : { host }), scopes, detail: row.detail, why };
}

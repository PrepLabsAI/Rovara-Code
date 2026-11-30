// Lane P5a (DEC 435 delta D4.1): the file side of the static package-key check. It reads the few config files that say where a repository's packages come from, from the repository's working copy
// at the recorded commit, and hands their text to the pure detector in @agentx/contracts. Nothing here runs a command, installs, reads Secrets Manager or returns a token: a token value written in
// a committed file is reported by the detector as file, line and host only.
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import { classifyInstallFailure, detectStaticPackageKeys, type HasCompanyToken, type PackageKeyFile, type PackageKeyUntested, type StaticPackageKeyResult } from "@agentx/contracts";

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

/** The company has stored a package token when the step ran with one: it recorded the repository with any outcome but `untested_missing` (no token offered). No record at all: no token was offered either. */
const hasStoredToken = (recorded: RecordedInstall): boolean => recorded !== undefined && recorded.outcome !== "untested_missing";

/** What the run knows about one repository's private registries before any command: the registries its files name, and `untested` when it cannot be installed for want of a token (zero installs). */
export interface RepositoryPackageKeys { registries: Array<{ host: string; scopes: string[] }>; untested?: PackageKeyUntested | undefined }

/**
 * The wiring of the static check into the Get ready run (PACKAGE-KEY-WIRING): read the repository's own config and lockfiles BEFORE the first command. A repository the preparation already installed
 * (`installed`) is never untested; one whose token the registry refused is untested with `refused`; one with no token offered is untested with `missing`. Unreadable files: nothing is claimed.
 */
export async function packageKeysBeforeInstall(input: { repositoryRoot: string; repo: string; recorded: RecordedInstall }): Promise<RepositoryPackageKeys> {
  const refused = input.recorded?.outcome === "untested_refused";
  const found = await detectRepositoryPackageKeys({ repositoryRoot: input.repositoryRoot, repo: input.repo, hasCompanyToken: () => !refused && hasStoredToken(input.recorded) }).catch(() => undefined);
  if (found === undefined) return { registries: [] };
  const registries = found.registries.map((registry) => ({ host: registry.host, scopes: registry.scopes }));
  if (found.untested === undefined || input.recorded?.outcome === "installed") return { registries };
  return { registries, untested: refused ? { ...found.untested, detail: "refused" } : found.untested };
}

/** After an install line failed: is it a package key matter (401 / 403 / a private 404 on a private host the repository names)? Undefined: it is not, and the AI may try. */
export function packageKeyOfFailure(input: { repo: string; output: string; exitCode: number | null; keys: RepositoryPackageKeys | undefined; recorded: RecordedInstall }): PackageKeyUntested | undefined {
  const verdict = classifyInstallFailure({ output: input.output, exitCode: input.exitCode, repos: [{ repo: input.repo, registries: input.keys?.registries ?? [] }], hasCompanyToken: () => hasStoredToken(input.recorded) });
  return verdict.outcome === "needs_package_key" ? verdict.repos.find((entry) => entry.repo === input.repo)?.untested : undefined;
}

// Private packages P2a: the package cache of a workspace, and what the sandbox's commands are told about it.
//
// The Rovara install container (private-install.ts) downloads a repository's private packages with the company's token and leaves the tarballs in `<workspace>/.agentx-pkgcache/<manager>/` (a folder of the workspace root, outside every
// repository, with a `.gitignore` of `*`; NO authentication is in it). Once the token is gone, the repository's own install command (`npm ci`, `yarn install --frozen-lockfile`) runs in the sandbox as always, and these variables make it
// reinstall FROM THE CACHE, offline: the private packages are already there, the scripts run normally, and no request goes to the private registry.
//
// PRIVATE-REGISTRIES (owner 2026-12-12): the same folder holds a company's Maven and Python packages, one folder per manager, written ONLY by the install step and holding NO credential:
//   maven/  a Maven local repository (`-Dmaven.repo.local`): `<group path>/<artifact>/<version>/` with the jar, pom and `.sha1` files, and `_remote.repositories`, which the install step read to check each scoped group came from the company's repository.
//   uv/     uv's cache (`UV_CACHE_DIR`): the wheels of the lock file's packages, by the lock's own hashes.
//   pip/    the wheels pip downloaded (`PIP_FIND_LINKS`), by the requirements' own hashes.
// A later reader that must not hold a token (the clean proof round's prefetch) seeds from these folders and checks them against the lock file's own hashes (Maven's `.sha1` beside each file, uv.lock's and requirements.txt's hashes); it never asks the broker for a
// token, which only a running preparation is given (project-registries/exchange.ts).
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { MAVEN_LEGACY_LOCAL_REPOSITORY } from "./private-install-formats.js";

export type CacheManager = "npm" | "yarn1" | "maven" | "uv" | "pip";
export const PACKAGE_CACHE_DIRECTORY = ".agentx-pkgcache";
export const PACKAGE_CACHE_FOLDERS: Readonly<Record<CacheManager, string>> = { npm: "npm", yarn1: "yarn1", maven: "maven", uv: "uv", pip: "pip" };
/** Written by the install step after a repository was installed AND the workspace scanned clean: until it exists, sandbox commands see no cache variables (a workspace with no private install is unchanged). */
export const PACKAGE_CACHE_MARKER = ".rovara-installed";

/** The variables every sandbox command of the workspace starts with once the install step left a cache. Paths and switches only; nothing secret. */
export function packageCacheEnvironment(rootPath: string): Record<string, string> {
  const base = join(resolve(rootPath), PACKAGE_CACHE_DIRECTORY);
  if (!existsSync(join(base, PACKAGE_CACHE_MARKER))) return {};
  return {
    npm_config_cache: join(base, PACKAGE_CACHE_FOLDERS.npm), npm_config_prefer_offline: "true", YARN_CACHE_FOLDER: join(base, PACKAGE_CACHE_FOLDERS.yarn1),
    // PRIVATE-REGISTRIES: only for a manager the install step really filled (its folder exists), so a workspace with an npm-only install keeps the sandbox's own Maven and uv caches.
    ...(existsSync(join(base, PACKAGE_CACHE_FOLDERS.maven)) ? { MAVEN_OPTS: `-Dmaven.repo.local=${join(base, PACKAGE_CACHE_FOLDERS.maven)} ${MAVEN_LEGACY_LOCAL_REPOSITORY}` } : {}),
    ...(existsSync(join(base, PACKAGE_CACHE_FOLDERS.uv)) ? { UV_CACHE_DIR: join(base, PACKAGE_CACHE_FOLDERS.uv) } : {}),
    ...(existsSync(join(base, PACKAGE_CACHE_FOLDERS.pip)) ? { PIP_FIND_LINKS: join(base, PACKAGE_CACHE_FOLDERS.pip) } : {}),
  };
}

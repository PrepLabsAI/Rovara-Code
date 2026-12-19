// The clean round's install recipes (today table 1: `worker/src/dependency-store.ts` `RECIPES`), copied as data. tests/unit/stacks-install.test.ts plans real checkouts with `planDependencies` and compares the plan's commands,
// data folders and lockfiles with these.
import type { Step } from "./types.js";

/** The sandbox's cache folder (`worker/src/home-cache.ts` `SANDBOX_CACHE_DIRECTORY`). A test asserts they are equal. */
export const SANDBOX_CACHE_FOLDER = ".agentx-cache";
/** The program a saved shell line is stored under, and the options in front of the line (`contracts/src/project-commands.ts`). A test asserts they are equal. */
export const SHELL_PROGRAM_NAME = "bash";
export const SHELL_OPTIONS: readonly string[] = ["-e", "-o", "pipefail", "-c"];

export const cacheFolder = (name: string): string => `${SANDBOX_CACHE_FOLDER}/${name}`;
const step = (executable: string, ...args: string[]): Step => ({ executable, args });

/**
 * The init script of a Gradle prefetch, as lines with no single quote (they go through `printf '%s\n' '<line>' ...` of one shell line): a task on every project that resolves every resolvable configuration. A test asserts the
 * script below equals `GRADLE_PREFETCH_SCRIPT`.
 */
export const GRADLE_RESOLVE_INIT_LINES: readonly string[] = [
  "allprojects { p ->",
  "  p.tasks.register(\"rovaraResolveAll\") {",
  "    doLast {",
  "      p.configurations.each { c ->",
  "        if (c.canBeResolved) {",
  "          try { c.resolve() } catch (Exception e) { println \"rovara: skipped ${c.name}: ${String.valueOf(e.message).readLines()[0]}\" }",
  "        }",
  "      }",
  "    }",
  "  }",
  "}",
];
export const GRADLE_PREFETCH_LINE = [
  `init=$(mktemp) && printf '%s\\n' ${GRADLE_RESOLVE_INIT_LINES.map((line) => `'${line}'`).join(" ")} > "$init" && g=gradle && { [ ! -f ./gradlew ] || g='sh ./gradlew'; } && $g --no-daemon --console=plain --init-script "$init" rovaraResolveAll;`,
  `status=$?; if [ $status -eq 0 ]; then $g --no-daemon --console=plain --init-script "$init" testClasses || true; fi; rm -f "$init"; [ $status -eq 0 ]`,
].join(" ");

export const npmPrefetch = (pinned: boolean): readonly Step[] => [step("npm", pinned ? "ci" : "install", "--ignore-scripts", "--no-audit", "--no-fund")];
// `npm ci` refuses a repository with no lockfile (EUSAGE), so an unpinned round installs from the manifest and the prefetched cache with `npm install --offline`, writing no lockfile into the clean checkout
// (W5 and W6, 14 Dec: every check, page check and picture of a manifest-only project read "did not run"). Lifecycle scripts: the same policy as the lockfile's `npm ci` line, which runs them, so neither path adds --ignore-scripts.
export const npmOffline = (pinned: boolean): readonly Step[] => [pinned ? step("npm", "ci", "--offline", "--no-audit", "--no-fund") : step("npm", "install", "--offline", "--no-package-lock", "--no-audit", "--no-fund")];
export const yarn1Prefetch = (): readonly Step[] => [step("yarn", "install", "--frozen-lockfile", "--ignore-scripts", "--non-interactive", "--cache-folder", cacheFolder("yarn1"))];
export const yarn1Offline = (): readonly Step[] => [step("yarn", "install", "--frozen-lockfile", "--offline", "--non-interactive", "--cache-folder", cacheFolder("yarn1"))];
export const PNPM_PREFETCH_LINE = [
  `c="\${UV_CACHE_DIR%/*}"; export COREPACK_HOME="$c/corepack" COREPACK_ENABLE_AUTO_PIN=0 COREPACK_ENABLE_DOWNLOAD_PROMPT=0;`,
  `corepack pnpm fetch --store-dir "$c/pnpm-store" --cache-dir "$c/pnpm-cache" && rm -rf "$c"/pnpm-store/v*/projects`,
].join(" ");
export const PNPM_INSTALL_LINE = [
  `c="\${UV_CACHE_DIR%/*}"; export COREPACK_HOME="$c/corepack" COREPACK_ENABLE_AUTO_PIN=0 COREPACK_ENABLE_NETWORK=0;`,
  `corepack pnpm install --offline --frozen-lockfile --store-dir "$c/pnpm-store" --cache-dir "$c/pnpm-cache"`,
].join(" ");
// pnpm (dependency-store.ts RECIPES): through corepack (the image has no `pnpm`), with the pinned pnpm, pnpm's registry metadata and the store all in the entry. A test asserts the two lines equal `PNPM_PREFETCH_SCRIPT` and `PNPM_INSTALL_SCRIPT`.
export const pnpmPrefetch = (): readonly Step[] => [step(SHELL_PROGRAM_NAME, ...SHELL_OPTIONS, PNPM_PREFETCH_LINE)];
export const pnpmOffline = (): readonly Step[] => [step(SHELL_PROGRAM_NAME, ...SHELL_OPTIONS, PNPM_INSTALL_LINE)];
export const pipPrefetch = (): readonly Step[] => [step("python3", "-m", "pip", "download", "--disable-pip-version-check", "-r", "requirements.txt", "-d", cacheFolder("wheels"))];
export const pipOffline = (): readonly Step[] => [step("python3", "-m", "venv", ".venv"), step(".venv/bin/pip", "install", "--disable-pip-version-check", "--no-index", "--find-links", cacheFolder("wheels"), "-r", "requirements.txt")];
// Python project environments (dependency-store.ts RECIPES: uv, poetry, pyproject). A test asserts the Poetry lines below equal `POETRY_PREFETCH_SCRIPT` and `POETRY_INSTALL_SCRIPT`.
export const POETRY_PREFETCH_LINE = [
  `export POETRY_VIRTUALENVS_IN_PROJECT=true PYTHON_KEYRING_BACKEND=keyring.backends.null.Keyring UV_PYTHON_DOWNLOADS=never; d="\${UV_CACHE_DIR%/*}/poetry-frozen";`,
  `v="$(sed -n '1s/^\\([0-9][0-9]*\\.[0-9][0-9]*\\).*/\\1/p' .python-version 2>/dev/null || true)"; if [ -n "$v" ] && p="$(command -v "python$v")"; then poetry env use "$p" || true; fi;`,
  `poetry install --no-interaction --no-root && mkdir -p "$d" && uv pip freeze --python .venv/bin/python > "$d/requirements.txt"`,
  `&& .venv/bin/python -c "import sys; print('%d.%d' % sys.version_info[:2])" > "$d/python-version"`,
  `&& .venv/bin/python -c "import sys; print(sys._base_executable)" > "$d/python-path"`,
  `&& i="$(cat "$d/python-path")" && { [ -x "$i" ] || i="$(cat "$d/python-version")"; }`,
  `&& uv venv --python "$i" .venv-fill && uv pip install --python .venv-fill/bin/python -r "$d/requirements.txt"`,
  `&& { uv pip install --python .venv-fill/bin/python --no-deps -e . || true; }`,
].join(" ");
export const POETRY_INSTALL_LINE = [
  `export UV_PYTHON_DOWNLOADS=never; d="\${UV_CACHE_DIR%/*}/poetry-frozen"; i="$(cat "$d/python-path" 2>/dev/null || true)"; { [ -x "$i" ] || i="$(cat "$d/python-version")"; };`,
  `uv venv --python "$i" .venv && uv pip install --offline --python .venv/bin/python -r "$d/requirements.txt"`,
  `&& { uv pip install --offline --python .venv/bin/python --no-deps -e . || true; }`,
].join(" ");
// Composer and Bundler (P4; dependency-store.ts RECIPES). A test asserts the lines below equal `COMPOSER_PREFETCH_SCRIPT`, `COMPOSER_INSTALL_SCRIPT`, `BUNDLER_PREFETCH_SCRIPT` and `BUNDLER_INSTALL_SCRIPT`. Composer installs from the package's git repository
// (`--prefer-source`: the `dist` addresses of Packagist are `api.github.com` zipballs, a host the default list keeps closed) and keeps its cache folder; Bundler downloads the .gem files with `bundle cache --no-install` and installs from them with `--local`.
// PH-F: the prefetch's `git` wrapper (clone --mirror becomes clone --bare, heads and tags only: no GitHub `refs/pull/*` in a mirror) and the pass that drops any `refs/pull` after a successful install. The text is dependency-store.ts's (a test compares).
const GIT_MIRROR_WRAPPER_LINES: readonly string[] = [
  "#!/bin/sh",
  "m=0; c=0; last=",
  "for a in \"$@\"; do case \"$a\" in clone) c=1;; --mirror) m=1;; esac; last=\"$a\"; done",
  "[ \"$c$m\" = 11 ] || exec \"$REAL\" \"$@\"",
  "n=$#; while [ \"$n\" -gt 0 ]; do a=\"$1\"; shift; [ \"$a\" = --mirror ] && a=--bare; set -- \"$@\" \"$a\"; n=$((n-1)); done",
  "\"$REAL\" \"$@\" || exit $?",
  "\"$REAL\" -C \"$last\" config --replace-all remote.origin.fetch \"+refs/heads/*:refs/heads/*\" && \"$REAL\" -C \"$last\" config --add remote.origin.fetch \"+refs/tags/*:refs/tags/*\"",
];
const GIT_MIRROR_WRAPPER_SETUP = [
  `w="$c/composer-home/git-wrap"; rm -rf "$w" && mkdir -p "$w" && { printf 'REAL=%s\\n' "$(command -v git)"; printf '%s\\n' ${GIT_MIRROR_WRAPPER_LINES.map((line) => `'${line}'`).join(" ")}; } > "$w/git" && chmod +x "$w/git" && export PATH="$w:$PATH";`,
].join(" ");
const PULL_REF_SWEEP = [
  `for d in "$COMPOSER_CACHE_DIR"/vcs/*/; do [ -d "$d/refs" ] || continue;`,
  `git -C "$d" config --replace-all remote.origin.fetch "+refs/heads/*:refs/heads/*"; git -C "$d" config --add remote.origin.fetch "+refs/tags/*:refs/tags/*";`,
  `if [ -n "$(git -C "$d" for-each-ref --count=1 refs/pull)" ]; then git -C "$d" for-each-ref --format="delete %(refname)" refs/pull | git -C "$d" update-ref --stdin && git -C "$d" gc --prune=now --quiet; fi; done`,
].join(" ");
export const COMPOSER_PREFETCH_LINE = [
  `c="\${UV_CACHE_DIR%/*}"; export COMPOSER_CACHE_DIR="$c/composer" COMPOSER_HOME="$c/composer-home" COMPOSER_NO_INTERACTION=1;`,
  GIT_MIRROR_WRAPPER_SETUP,
  `composer install --prefer-source --no-scripts --no-plugins --no-progress && { ${PULL_REF_SWEEP} || true; }`,
].join(" ");
export const COMPOSER_INSTALL_LINE = [
  `c="\${UV_CACHE_DIR%/*}"; export COMPOSER_CACHE_DIR="$c/composer" COMPOSER_HOME="$c/composer-home" COMPOSER_NO_INTERACTION=1 COMPOSER_DISABLE_NETWORK=1;`,
  `composer install --prefer-source --no-scripts --no-plugins --no-progress`,
].join(" ");
export const BUNDLER_PREFETCH_LINE = [
  `c="\${UV_CACHE_DIR%/*}"; export BUNDLE_USER_HOME="$c/bundle-home" BUNDLE_CACHE_PATH="$c/bundler-gems" BUNDLE_VERSION=system;`,
  `bundle cache --no-install`,
].join(" ");
export const BUNDLER_INSTALL_LINE = [
  `c="\${UV_CACHE_DIR%/*}"; export BUNDLE_USER_HOME="$c/bundle-home" BUNDLE_CACHE_PATH="$c/bundler-gems" BUNDLE_VERSION=system;`,
  `bundle config set --local path vendor/bundle && bundle install --local`,
].join(" ");
export const composerPrefetch = (): readonly Step[] => [step(SHELL_PROGRAM_NAME, ...SHELL_OPTIONS, COMPOSER_PREFETCH_LINE)];
export const composerOffline = (): readonly Step[] => [step(SHELL_PROGRAM_NAME, ...SHELL_OPTIONS, COMPOSER_INSTALL_LINE)];
export const bundlerPrefetch = (): readonly Step[] => [step(SHELL_PROGRAM_NAME, ...SHELL_OPTIONS, BUNDLER_PREFETCH_LINE)];
export const bundlerOffline = (): readonly Step[] => [step(SHELL_PROGRAM_NAME, ...SHELL_OPTIONS, BUNDLER_INSTALL_LINE)];
export const uvPrefetch = (): readonly Step[] => [step("uv", "sync", "--frozen")];
export const uvOffline = (): readonly Step[] => [step("uv", "sync", "--frozen", "--offline")];
export const poetryPrefetch = (): readonly Step[] => [step(SHELL_PROGRAM_NAME, ...SHELL_OPTIONS, POETRY_PREFETCH_LINE)];
export const poetryOffline = (): readonly Step[] => [step(SHELL_PROGRAM_NAME, ...SHELL_OPTIONS, POETRY_INSTALL_LINE)];
export const pyprojectPrefetch = (): readonly Step[] => [step("uv", "sync")];
export const pyprojectOffline = (): readonly Step[] => [step("uv", "sync", "--offline")];
export const goPrefetch = (): readonly Step[] => [step("go", "mod", "download")];
export const cargoPrefetch = (pinned: boolean): readonly Step[] => [step("cargo", ...(pinned ? ["fetch", "--locked"] : ["fetch"]))];
export const mavenPrefetch = (): readonly Step[] => [step("mvn", "-B", "-q", "dependency:go-offline")];
export const gradlePrefetch = (): readonly Step[] => [step(SHELL_PROGRAM_NAME, ...SHELL_OPTIONS, GRADLE_PREFETCH_LINE)];
/** The project's own commands read the data directly (Go, cargo, Maven, Gradle): nothing is installed from the store. */
export const readsDataDirectly = (): readonly Step[] => [];

/** Files that name a tool version for a repository, hashed into the key (`dependency-store.ts` `PIN_FILES`). A test asserts the union of the rows' `pinKeyFiles` is this list. */
export const PIN_KEY_FILES: readonly string[] = [".nvmrc", ".node-version", ".python-version", ".tool-versions", "rust-toolchain", "rust-toolchain.toml", ".sdkmanrc", ".java-version", "runtime.txt", ".ruby-version", ".php-version"];

/** Lockfiles of stacks the clean round has no recipe for, in the order it looks (`dependency-store.ts` `UNSUPPORTED_LOCKS`). */
export const REFUSED_LOCKFILES: readonly string[] = ["Pipfile.lock", "bun.lockb", "bun.lock"];

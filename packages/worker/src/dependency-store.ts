// CLEAN-PROOF: the trusted dependency store. Design: briefs one-plan-1210/CLEAN-PROOF-RUN-DESIGN-1212.md.
//
// A proof round must not install or run anything from dependencies the agent could have changed (`node_modules`, a virtualenv, `~/.m2`, Gradle's `modules-2`, Go's module cache, cargo's registry). So the dependencies come from here:
//   - PREFETCH: for the lockfile at the exact commit, Rovara installs the project's dependencies in a fresh, network-allowed container whose only files are a clean checkout of that commit (never the workspace), and keeps the DOWNLOADED
//     PACKAGE DATA (npm's cache, pip wheels, the Go module cache, cargo's registry, Maven's local repository, pnpm's and yarn's stores) in `<store>/deps/<key>`. The installed tree (node_modules, a virtualenv) is never stored: it carries absolute
//     paths and is rebuilt in every round from the data, offline, by Rovara's own install line (below). A package's own integrity hash in the lockfile is checked again by the package manager at that install.
//   - KEY: SHA-256 of the sandbox image, the ecosystem, the bytes of the lockfile, the manifests and the version-pin files at that commit (`.nvmrc`, `.python-version`, `rust-toolchain`, `.tool-versions`, `go.mod`...). The same lockfile with another
//     manifest, another pinned tool version or another image is another entry.
//   - USE: the data is COPIED into the round's fresh `.agentx-cache` (where homeCacheEnvironment already points every tool), and the round runs the install line OFFLINE from it before any check. Nothing is read from the workspace cache.
//   - HONESTY: an entry says whether a lockfile pinned it (`pinned: false` = installed from the manifest, named so in the round's notes); an ecosystem Rovara does not prefetch yet is named in the notes and nothing is installed for it.
// This file starts a command only through the `PrefetchRun` seam (a sandbox container in production); it downloads nothing itself.
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { lstat, mkdir, readFile, readdir, readlink, realpath, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { promisify } from "node:util";
import { SHELL_ARGS_PREFIX, SHELL_PROGRAM, isShareablePackageEcosystem, type ProjectCommand } from "@agentx/contracts";
import type { RemoteDependencyTier } from "./dependency-cache-remote.js";
import { SANDBOX_CACHE_DIRECTORY } from "./home-cache.js";
import { sharedRequirementsText, testToolsOf, type TestTools, type TestToolsInfo } from "./dependency-test-tools.js";
import { inspectRepository } from "./private-install-plan.js";
import { npmrcVariableNames, privateLibrariesOf, type PrivateLibrary } from "./private-libraries.js";

const run = promisify(execFile);

export const DEPENDENCY_STORE_DIRECTORY = "deps";
export const DEPENDENCY_MARKER = ".rovara-deps.json";
/** An entry not used for this long is the first to go when the store is over its size cap. */
export const DEPENDENCY_STORE_CAP_BYTES = 20 * 1024 ** 3;
const PREFETCH_SECONDS = 15 * 60;
const INSTALL_SECONDS = 15 * 60;
const KEY_FILE_MAX_BYTES = 8 * 1024 * 1024;
const WALK_MAX_ENTRIES = 2_000_000;

export type Ecosystem = "npm" | "yarn1" | "pnpm" | "pip" | "uv" | "poetry" | "pyproject" | "go" | "cargo" | "maven" | "gradle" | "composer" | "bundler";

/** Files that name a tool version for a repository (the selector reads them: runtime-select.ts). They are part of the key: another pin is another entry. */
const PIN_FILES: readonly string[] = [".nvmrc", ".node-version", ".python-version", ".tool-versions", "rust-toolchain", "rust-toolchain.toml", ".sdkmanrc", ".java-version", "runtime.txt", ".ruby-version", ".php-version"];

interface Recipe {
  ecosystem: Ecosystem;
  /** Lockfiles: the first one found pins the entry. */
  lockfiles: readonly string[];
  /** The manifest the install falls back to when there is no lockfile (`pinned: false`), and which is hashed into the key either way. */
  manifests: readonly string[];
  /** The folders of `.agentx-cache` the store keeps and the round gets back. */
  data: readonly string[];
  words: string;
  /**
   * Agent-written files besides the lockfile and manifests that steer what the prefetch fetches or RUNS (an rc file, a build backend, a Maven extension, a cargo config). They are in the key, so two commits share an entry only
   * when the prefetch would have done the same thing for both: code the candidate's prefetch ran can never fill the entry the original code's side reads.
   */
  steering?: readonly string[];
  /** The recipe is planned only for a repository that has one of its lockfiles (uv and Poetry: a project file alone does not say which tool installs it). */
  requiresLock?: true;
  /** `tools`: the test tools the repository declares (Python recipes only: dependency-test-tools.ts), whose soft steps come after the recipe's own. */
  prefetch(pinned: boolean, tools?: TestTools): ReadonlyArray<{ executable: string; args: readonly string[] }>;
  /** The install line of a round, offline from the data. Empty when the project's own commands read the data directly (Go, cargo, Maven). */
  install(pinned: boolean, tools?: TestTools): ReadonlyArray<{ executable: string; args: readonly string[] }>;
}

const cacheFolder = (name: string): string => join(SANDBOX_CACHE_DIRECTORY, name);

/**
 * The init script of a Gradle prefetch, as lines with no single quote (they go through `printf '%s\n' '<line>' ...` of one shell line): a task on every project that resolves every resolvable configuration (compile and runtime classpaths,
 * the compiler plugins' and the test runtime's), so the cache holds what a check will need. A configuration that cannot be resolved is named and skipped.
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
/**
 * The prefetch's one shell line (a bash runs it; no `exit`, no `trap`, so it is the same in a session): the project's wrapper when it has one, else the image's gradle; the init script resolves everything (the line fails when it does not), then
 * the test classes are compiled as a warm-up of the compiler's and the plugins' own classpaths (best effort: a build that does not compile is the change's to fix, not a reason to refuse the side). No daemon (every container is new).
 */
export const GRADLE_PREFETCH_SCRIPT = [
  `init=$(mktemp) && printf '%s\\n' ${GRADLE_RESOLVE_INIT_LINES.map((line) => `'${line}'`).join(" ")} > "$init" && g=gradle && { [ ! -f ./gradlew ] || g='sh ./gradlew'; } && $g --no-daemon --console=plain --init-script "$init" rovaraResolveAll;`,
  `status=$?; if [ $status -eq 0 ]; then $g --no-daemon --console=plain --init-script "$init" testClasses || true; fi; rm -f "$init"; [ $status -eq 0 ]`,
].join(" ");

/**
 * pnpm (clean round): the image has NO `pnpm` command (the Dockerfile links python, go, java, mvn, gradle, bun, poetry, cargo and dotnet into /usr/local/bin, not pnpm), so both lines run it through corepack, which reads the project's
 * `packageManager` (or its last known good pnpm) and runs that one. Three things travel with the store entry, so the OFFLINE line needs no network at all:
 *   - `corepack` (COREPACK_HOME): the pinned pnpm itself, downloaded by the prefetch; the offline line sets COREPACK_ENABLE_NETWORK=0, so a pnpm that is not in the entry fails at once instead of reaching for the registry;
 *   - `pnpm-cache` (`--cache-dir`): pnpm's registry metadata, which pnpm 12's supply-chain policy check reads even from a frozen lockfile (without it: ERR_PNPM_NO_OFFLINE_META);
 *   - `pnpm-store`: the packages. The prefetch removes the store's `projects` folder (pnpm registers the project there as an absolute symbolic link to the checkout, which the entry's own symbolic-link check refuses and which nothing offline reads).
 * `COREPACK_ENABLE_AUTO_PIN=0`: corepack never writes `packageManager` into the clean checkout's package.json. `${UV_CACHE_DIR%/*}` is the workspace cache folder every sandbox command is given (home-cache.ts). A test asserts
 * `packages/stacks/src/clean-round.ts` holds the same text.
 */
export const PNPM_PREFETCH_SCRIPT = [
  `c="\${UV_CACHE_DIR%/*}"; export COREPACK_HOME="$c/corepack" COREPACK_ENABLE_AUTO_PIN=0 COREPACK_ENABLE_DOWNLOAD_PROMPT=0;`,
  `corepack pnpm fetch --store-dir "$c/pnpm-store" --cache-dir "$c/pnpm-cache" && rm -rf "$c"/pnpm-store/v*/projects`,
].join(" ");
export const PNPM_INSTALL_SCRIPT = [
  `c="\${UV_CACHE_DIR%/*}"; export COREPACK_HOME="$c/corepack" COREPACK_ENABLE_AUTO_PIN=0 COREPACK_ENABLE_NETWORK=0;`,
  `corepack pnpm install --offline --frozen-lockfile --store-dir "$c/pnpm-store" --cache-dir "$c/pnpm-cache"`,
].join(" ");

/**
 * Poetry (clean round): `poetry install` needs the network at its own install, so the prefetch lets Poetry make its environment (the dependencies from poetry.lock, never the project itself), writes what it installed (`uv pip freeze`) and the
 * interpreter it used (its version AND its real path) into `.agentx-cache/poetry-frozen`, and installs the same files into a second environment with `uv`, which fills uv's cache; the round then makes `.venv` from that file and cache with
 * `uv --offline`, from that same interpreter. The project itself is installed editable last, best effort (a project with `package-mode = false` has nothing to install). `${UV_CACHE_DIR%/*}` is the workspace cache folder every sandbox command
 * is given (home-cache.ts). A test asserts `packages/stacks/src/clean-round.ts` holds the same text.
 *   - The image's `python3` is Debian's 3.11 and Python 3.12 is a separate `python3.12`, so when `.python-version` names a minor version the image has (`python3.<minor>`), Poetry is told to make its environment from that one (best effort: when it
 *     cannot, Poetry chooses as before, and says so in its own words).
 *   - PYTHON_KEYRING_BACKEND is the null keyring: a fresh container has no keyring service, and Poetry's keyring lookup must never wait on or fail for one.
 *   - UV_PYTHON_DOWNLOADS=never in both lines: uv uses the image's interpreter (by the recorded path, else by version) and never fetches another one (the round has no network, and the prefetch must not use an interpreter the round cannot find).
 */
export const POETRY_PREFETCH_SCRIPT = [
  `export POETRY_VIRTUALENVS_IN_PROJECT=true PYTHON_KEYRING_BACKEND=keyring.backends.null.Keyring UV_PYTHON_DOWNLOADS=never; d="\${UV_CACHE_DIR%/*}/poetry-frozen";`,
  `v="$(sed -n '1s/^\\([0-9][0-9]*\\.[0-9][0-9]*\\).*/\\1/p' .python-version 2>/dev/null || true)"; if [ -n "$v" ] && p="$(command -v "python$v")"; then poetry env use "$p" || true; fi;`,
  `poetry install --no-interaction --no-root && mkdir -p "$d" && uv pip freeze --python .venv/bin/python > "$d/requirements.txt"`,
  `&& .venv/bin/python -c "import sys; print('%d.%d' % sys.version_info[:2])" > "$d/python-version"`,
  `&& .venv/bin/python -c "import sys; print(sys._base_executable)" > "$d/python-path"`,
  `&& i="$(cat "$d/python-path")" && { [ -x "$i" ] || i="$(cat "$d/python-version")"; }`,
  `&& uv venv --python "$i" .venv-fill && uv pip install --python .venv-fill/bin/python -r "$d/requirements.txt"`,
  `&& { uv pip install --python .venv-fill/bin/python --no-deps -e . || true; }`,
].join(" ");
export const POETRY_INSTALL_SCRIPT = [
  `export UV_PYTHON_DOWNLOADS=never; d="\${UV_CACHE_DIR%/*}/poetry-frozen"; i="$(cat "$d/python-path" 2>/dev/null || true)"; { [ -x "$i" ] || i="$(cat "$d/python-version")"; };`,
  `uv venv --python "$i" .venv && uv pip install --offline --python .venv/bin/python -r "$d/requirements.txt"`,
  `&& { uv pip install --offline --python .venv/bin/python --no-deps -e . || true; }`,
].join(" ");

/**
 * PH-F (beta 2026-12-17, HO-01): Composer keeps each package's repository as `git clone --mirror`, and a mirror also fetches GitHub's `refs/pull/*` (every pull request's head): the phpunit mirror was about 554 MB, and the install's
 * `git clone --dissociate` of it died with "cannot repack to clean up". Nothing Composer reads is in `refs/pull` (it resolves branches and tags), so the prefetch gives Composer a `git` first on PATH that turns `clone --mirror` into
 * `clone --bare` (branches and tags only, HEAD kept) and sets the fetch refspecs of `remote.origin` to heads and tags, which is what Composer's own `git remote update --prune origin` then fetches. Everything else passes straight to the real git.
 * The wrapper is made in Composer's HOME (`composer-home`), which the store does not keep, and every line has no single quote so each is one `printf` argument. Its folder is removed and made new first: it is under the copied checkout, so a
 * committed `.agentx-cache/composer-home/git-wrap/` would otherwise put the project's own `composer` or `php` first on PATH and run it despite `--no-scripts --no-plugins`. A pass after a successful install (`PULL_REF_SWEEP`) narrows the
 * refspecs of every mirror and deletes and prunes any `refs/pull` a mirror still holds (a mirror made some other way), so an entry never keeps them. Tests: tests/unit/worker-composer-mirror.test.ts runs these lines with a real git.
 */
export const GIT_MIRROR_WRAPPER_LINES: readonly string[] = [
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

/**
 * Composer (clean round, P4): the install goes through `--prefer-source`, because a Packagist package's `dist` address is almost always `https://api.github.com/repos/<owner>/<name>/zipball/<ref>`, a host the default allow list keeps closed on purpose
 * (it is GitHub's API and upload host), and Composer does NOT fall back to the source when a dist cannot be fetched without a TTY (measured: `curl error 7 ... api.github.com`, exit 1). `github.com` itself is on the list, so the git clone of the
 * package's repository works; Composer keeps the clones as bare mirrors in its cache (`cache/vcs`), and the round installs from them with the network disabled (`COMPOSER_DISABLE_NETWORK`, measured). `--no-scripts --no-plugins`: no code of the
 * project or of a dependency runs while the network is on (the same rule as npm's `--ignore-scripts`); the round runs the same words, so the tree is the same. The cache folder is the entry's whole data (`composer`); Composer's home (its
 * config) is not kept. `${UV_CACHE_DIR%/*}` is the workspace cache folder every sandbox command is given (home-cache.ts). A test asserts `packages/stacks/src/clean-round.ts` holds the same text.
 */
export const COMPOSER_PREFETCH_SCRIPT = [
  `c="\${UV_CACHE_DIR%/*}"; export COMPOSER_CACHE_DIR="$c/composer" COMPOSER_HOME="$c/composer-home" COMPOSER_NO_INTERACTION=1;`,
  GIT_MIRROR_WRAPPER_SETUP,
  `composer install --prefer-source --no-scripts --no-plugins --no-progress && { ${PULL_REF_SWEEP} || true; }`,
].join(" ");
export const COMPOSER_INSTALL_SCRIPT = [
  `c="\${UV_CACHE_DIR%/*}"; export COMPOSER_CACHE_DIR="$c/composer" COMPOSER_HOME="$c/composer-home" COMPOSER_NO_INTERACTION=1 COMPOSER_DISABLE_NETWORK=1;`,
  `composer install --prefer-source --no-scripts --no-plugins --no-progress`,
].join(" ");

/**
 * Bundler (clean round, P4): `bundle cache --no-install` downloads every gem of the lock (the .gem files, never an installed tree) into a folder of the entry, and the round installs from it with `bundle install --local`, into the checkout's own
 * `vendor/bundle` (the image's gem folder is read-only for the user a task runs as; `bundle config set --local path` records it in `.bundle/config`, which `bundle exec` in every later check reads). `BUNDLE_VERSION=system` keeps Bundler (2.3 and
 * later) from reinstalling itself at the lock's BUNDLED WITH before it runs: that is a download the sealed round cannot make. The Gemfile is Ruby: it runs in the prefetch with the network, so an entry is ONE COMMIT's alone (`entryScope`).
 * A test asserts `packages/stacks/src/clean-round.ts` holds the same text.
 */
export const BUNDLER_PREFETCH_SCRIPT = [
  `c="\${UV_CACHE_DIR%/*}"; export BUNDLE_USER_HOME="$c/bundle-home" BUNDLE_CACHE_PATH="$c/bundler-gems" BUNDLE_VERSION=system;`,
  `bundle cache --no-install`,
].join(" ");
export const BUNDLER_INSTALL_SCRIPT = [
  `c="\${UV_CACHE_DIR%/*}"; export BUNDLE_USER_HOME="$c/bundle-home" BUNDLE_CACHE_PATH="$c/bundler-gems" BUNDLE_VERSION=system;`,
  `bundle config set --local path vendor/bundle && bundle install --local`,
].join(" ");

const RECIPES: readonly Recipe[] = [
  { ecosystem: "npm", lockfiles: ["package-lock.json", "npm-shrinkwrap.json"], manifests: ["package.json"], data: ["npm"], words: "npm packages", steering: [".npmrc"],
    prefetch: (pinned) => [{ executable: "npm", args: [pinned ? "ci" : "install", "--ignore-scripts", "--no-audit", "--no-fund"] }],
    // `npm ci` refuses a repository with no lockfile (EUSAGE), so an unpinned round installs from the manifest and the prefetched cache with `npm install --offline`, writing no lockfile into the clean checkout
    // (W5 and W6, 14 Dec: every check, page check and picture of a manifest-only project read "did not run"). Lifecycle scripts: the same policy as the lockfile's `npm ci` line, which runs them, so neither path adds --ignore-scripts.
    install: (pinned) => [{ executable: "npm", args: pinned ? ["ci", "--offline", "--no-audit", "--no-fund"] : ["install", "--offline", "--no-package-lock", "--no-audit", "--no-fund"] }] },
  { ecosystem: "yarn1", lockfiles: ["yarn.lock"], manifests: ["package.json"], data: ["yarn1"], words: "yarn packages", steering: [".npmrc", ".yarnrc"],
    prefetch: () => [{ executable: "yarn", args: ["install", "--frozen-lockfile", "--ignore-scripts", "--non-interactive", "--cache-folder", cacheFolder("yarn1")] }],
    install: () => [{ executable: "yarn", args: ["install", "--frozen-lockfile", "--offline", "--non-interactive", "--cache-folder", cacheFolder("yarn1")] }] },
  { ecosystem: "pnpm", lockfiles: ["pnpm-lock.yaml"], manifests: ["package.json"], data: ["pnpm-store", "pnpm-cache", "corepack"], words: "pnpm packages", steering: [".npmrc", ".pnpmfile.cjs", "pnpm-workspace.yaml"],
    prefetch: () => [{ executable: SHELL_PROGRAM, args: [...SHELL_ARGS_PREFIX, PNPM_PREFETCH_SCRIPT] }],
    install: () => [{ executable: SHELL_PROGRAM, args: [...SHELL_ARGS_PREFIX, PNPM_INSTALL_SCRIPT] }] },
  { ecosystem: "pip", lockfiles: ["requirements.txt"], manifests: ["requirements.txt"], data: ["wheels"], words: "Python packages", steering: ["setup.py", "setup.cfg", "pyproject.toml"],
    prefetch: (_pinned, tools) => [{ executable: "python3", args: ["-m", "pip", "download", "--disable-pip-version-check", "-r", "requirements.txt", "-d", cacheFolder("wheels")] }, ...(tools?.prefetch ?? [])],
    install: (_pinned, tools) => [{ executable: "python3", args: ["-m", "venv", ".venv"] }, { executable: ".venv/bin/pip", args: ["install", "--disable-pip-version-check", "--no-index", "--find-links", cacheFolder("wheels"), "-r", "requirements.txt"] }, ...(tools?.install ?? [])] },
  // PYTHON PROJECT ENVIRONMENTS (fix 5, 14 Dec retest: "pytest isn't installed", R2/R4/S4/W3): a project's own virtual environment `.venv` in the clean round, for uv, Poetry and pyproject-only projects, from the same store. ONE Python recipe per repository
  // (`chosenPythonOf`: uv.lock, poetry.lock, requirements.txt, then a `[project]` table), as Get ready chooses. All three install with `uv` (the image has it), which keeps what it downloaded in `UV_CACHE_DIR` (`.agentx-cache/uv-cache`, home-cache.ts)
  // and installs again from there with `--offline`; the project's own build backend runs in the prefetch, so an entry is ONE COMMIT's alone (`entryScope`).
  { ecosystem: "uv", lockfiles: ["uv.lock"], manifests: ["pyproject.toml"], requiresLock: true, data: ["uv-cache"], words: "Python packages (uv)", steering: ["uv.toml", "setup.py", "setup.cfg"],
    prefetch: (_pinned, tools) => [{ executable: "uv", args: ["sync", "--frozen"] }, ...(tools?.prefetch ?? [])],
    install: (_pinned, tools) => [{ executable: "uv", args: ["sync", "--frozen", "--offline"] }, ...(tools?.install ?? [])] },
  { ecosystem: "poetry", lockfiles: ["poetry.lock"], manifests: ["pyproject.toml"], requiresLock: true, data: ["uv-cache", "poetry-frozen"], words: "Python packages (Poetry)", steering: ["poetry.toml", "setup.py", "setup.cfg"],
    prefetch: () => [{ executable: SHELL_PROGRAM, args: [...SHELL_ARGS_PREFIX, POETRY_PREFETCH_SCRIPT] }],
    install: () => [{ executable: SHELL_PROGRAM, args: [...SHELL_ARGS_PREFIX, POETRY_INSTALL_SCRIPT] }] },
  { ecosystem: "pyproject", lockfiles: [], manifests: ["pyproject.toml"], data: ["uv-cache"], words: "Python packages (pyproject)", steering: ["uv.toml", "setup.py", "setup.cfg"],
    prefetch: (_pinned, tools) => [{ executable: "uv", args: ["sync"] }, ...(tools?.prefetch ?? [])],
    install: (_pinned, tools) => [{ executable: "uv", args: ["sync", "--offline"] }, ...(tools?.install ?? [])] },
  { ecosystem: "composer", lockfiles: ["composer.lock"], manifests: ["composer.json"], data: ["composer"], words: "PHP packages", steering: ["auth.json"],
    prefetch: () => [{ executable: SHELL_PROGRAM, args: [...SHELL_ARGS_PREFIX, COMPOSER_PREFETCH_SCRIPT] }],
    install: () => [{ executable: SHELL_PROGRAM, args: [...SHELL_ARGS_PREFIX, COMPOSER_INSTALL_SCRIPT] }] },
  { ecosystem: "bundler", lockfiles: ["Gemfile.lock"], manifests: ["Gemfile"], data: ["bundler-gems"], words: "Ruby gems", steering: [".bundle/config"],
    prefetch: () => [{ executable: SHELL_PROGRAM, args: [...SHELL_ARGS_PREFIX, BUNDLER_PREFETCH_SCRIPT] }],
    install: () => [{ executable: SHELL_PROGRAM, args: [...SHELL_ARGS_PREFIX, BUNDLER_INSTALL_SCRIPT] }] },
  { ecosystem: "go", lockfiles: ["go.sum"], manifests: ["go.mod"], data: [join("go", "pkg", "mod")], words: "Go modules",
    prefetch: () => [{ executable: "go", args: ["mod", "download"] }], install: () => [] },
  { ecosystem: "cargo", lockfiles: ["Cargo.lock"], manifests: ["Cargo.toml"], data: [join("cargo", "registry", "index"), join("cargo", "registry", "cache"), join("cargo", "git", "db")], words: "Rust crates", steering: [join(".cargo", "config.toml"), join(".cargo", "config")],
    prefetch: (pinned) => [{ executable: "cargo", args: pinned ? ["fetch", "--locked"] : ["fetch"] }], install: () => [] },
  { ecosystem: "maven", lockfiles: [], manifests: ["pom.xml"], data: [join("m2", "repository")], words: "Maven artifacts", steering: [join(".mvn", "extensions.xml"), join(".mvn", "maven.config"), join(".mvn", "jvm.config"), join(".mvn", "wrapper", "maven-wrapper.properties")],
    prefetch: () => [{ executable: "mvn", args: ["-B", "-q", "dependency:go-offline"] }], install: () => [] },
  // Gradle (beta trial 4): the prefetch resolves every resolvable configuration of every project (the init script below) with the network, into `GRADLE_USER_HOME/caches/modules-2`, which is all of Gradle's home the round keeps (DEPENDENCY_DATA in
  // proof-tools.ts links it into the clean proof home); the check then runs offline (`org.gradle.offline`, proof-tools.ts) from that copy. The project's own wrapper runs the prefetch when it has one (`gradlew` from the checkout of THIS side's
  // commit, so the base side uses the base tree's wrapper and the same Gradle the check will be given), else the image's `gradle`. `gradle.lockfile` (dependency locking) pins the entry when there is one.
  { ecosystem: "gradle", lockfiles: ["gradle.lockfile"], manifests: ["build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts", "gradle.properties"], data: [join("gradle", "caches", "modules-2")], words: "Gradle dependencies",
    steering: ["gradlew", join("gradle", "wrapper", "gradle-wrapper.properties"), join("gradle", "wrapper", "gradle-wrapper.jar"), join("gradle", "libs.versions.toml"), join("gradle", "verification-metadata.xml")],
    prefetch: () => [{ executable: SHELL_PROGRAM, args: [...SHELL_ARGS_PREFIX, GRADLE_PREFETCH_SCRIPT] }], install: () => [] },
];

/** One repository's dependency plan: what to prefetch, what the key is, and what a round installs from it. */
export interface DependencyPlan {
  ecosystem: Ecosystem;
  /** The repository's folder in the workspace (`.` when it is the workspace). */
  repoPath: string;
  key: string;
  /** False: no lockfile, so the install came from the manifest and nothing pinned it. */
  pinned: boolean;
  /** Every file hashed into the key, with its digest (recorded in the entry). */
  files: ReadonlyArray<{ path: string; sha256: string }>;
  prefetch: ProjectCommand[];
  install: ProjectCommand[];
  data: readonly string[];
  words: string;
  /** The lockfile the key was made from (relative to the repository), when there is one. */
  lockfile?: string;
  /**
   * CLEAN-PROOF-2: the npm lockfile's private-registry packages (GitHub Packages, CodeArtifact). Rovara fetches none of them in the round (no token): `private-libraries.ts` stages each from the preparation's package cache (hash-checked) or, labelled,
   * from the workspace, and the install reads them from there. A plan with any is EPHEMERAL: its entry holds their data, so it is made for this round alone, never found by another task's lockfile, and removed once placed.
   */
  privateLibraries?: PrivateLibrary[];
  /**
   * PC2: the entry may be shared beyond this round, so Get ready may save it to the project's package cache (dependency-cache-remote.ts): a stack whose key is content alone (`entryScope` gives it no scope: npm, yarn1, pip with no local
   * line, composer, go, cargo, maven) and no `auth.json` among its key files (Composer's credentials file: whatever it let the prefetch fetch stays on this machine).
   */
  shareable: boolean;
  /** Deep check 1227: the command that lists what the plan's install left installed (the folder it ran in, then the packages as JSON: `installed-names.ts`), run after the install steps. Absent: the plan installs no Python packages. */
  freeze?: ProjectCommand;
  /** Deep check 1227: the test tools the plan's steps put in (names only, for the round's note and for the comparison of its two sides). Absent: the project declares none. */
  tools?: TestToolsInfo;
}

export interface DependencyPlanResult {
  plans: DependencyPlan[];
  /** Plain words about what was and was not prefetched (shown with the round's notes). */
  notes: string[];
  /** Set when the repository's dependencies cannot be fetched in a clean container at all (a private registry Rovara holds no token for here): the side is not made, and this is the reason. */
  refused?: string;
}

/** A proof round's prefetch holds no company package token (the broker's exchange serves a preparation only), so a repository that installs from a private registry cannot get a clean copy of its dependencies. */
export const PRIVATE_REGISTRY_REFUSAL = "needs a private registry Rovara has no token for in a clean proof round";

const POM_WALK_MAX_FOLDERS = 5_000;

/** Every `pom.xml` below `folder` (a multi-module build's modules can add build extensions), relative paths in a fixed order. Never follows a link; skips `.git`. */
async function modulePoms(folder: string): Promise<string[]> {
  const found: string[] = [];
  const stack = [""];
  let seen = 0;
  while (stack.length > 0) {
    const at = stack.pop()!;
    if ((seen += 1) > POM_WALK_MAX_FOLDERS) throw new Error("the repository has too many folders to key its Maven modules");
    for (const entry of await readdir(join(folder, at), { withFileTypes: true }).catch(() => [])) {
      const path = at === "" ? entry.name : join(at, entry.name);
      if (entry.isDirectory() && entry.name !== ".git") stack.push(path);
      else if (entry.isFile() && entry.name === "pom.xml" && at !== "") found.push(path);
    }
  }
  return found.sort();
}

/** Every Gradle script and version catalog below `folder` (`build.gradle`, a script plugin, a convention plugin's `*.gradle.kts`, `libs.versions.toml`, in the root, sub-projects, `buildSrc` and included builds), relative paths in a fixed order: they steer what the prefetch resolves and runs. Never follows a link; skips `.git`, `build`, `.gradle` and `node_modules`. */
async function gradleScripts(folder: string): Promise<string[]> {
  const found: string[] = [];
  const stack = [""];
  let seen = 0;
  while (stack.length > 0) {
    const at = stack.pop()!;
    if ((seen += 1) > POM_WALK_MAX_FOLDERS) throw new Error("the repository has too many folders to key its Gradle projects");
    for (const entry of await readdir(join(folder, at), { withFileTypes: true }).catch(() => [])) {
      const path = at === "" ? entry.name : join(at, entry.name);
      if (entry.isDirectory() && !GRADLE_WALK_SKIP.has(entry.name)) stack.push(path);
      else if (entry.isFile() && GRADLE_SCRIPT.test(entry.name)) found.push(path);
    }
  }
  return found.sort();
}
const GRADLE_WALK_SKIP: ReadonlySet<string> = new Set([".git", "build", ".gradle", "node_modules"]);
const GRADLE_SCRIPT = /\.gradle(?:\.kts)?$|\.versions\.toml$/u;

async function readKeyFile(path: string): Promise<Buffer | undefined> {
  const found = await lstat(path).catch(() => undefined);
  // A link or a file that is not a regular one is not read: the checkout is Rovara's, but the rule is the same as everywhere a file's bytes name something.
  if (found === undefined || !found.isFile() || found.size > KEY_FILE_MAX_BYTES) return undefined;
  return readFile(path).catch(() => undefined);
}

/** The list of what a Python plan's environment holds (run in the plan's folder, after the install). The folder first, so the project's own editable install can be told from any other. */
const UV_LIST = "pwd -P; uv pip list --python .venv/bin/python --offline --format json";
const PIP_LIST = "pwd -P; .venv/bin/pip list --disable-pip-version-check --format json";
const FREEZE_SCRIPTS: Partial<Record<Ecosystem, string>> = { uv: UV_LIST, pyproject: UV_LIST, poetry: UV_LIST, pip: PIP_LIST };
const FREEZE_SECONDS = 2 * 60;

const commandOf = (repoPath: string, step: { executable: string; args: readonly string[] }, seconds: number, env?: Record<string, string>): ProjectCommand => ({
  cwd: repoPath, executable: step.executable, args: [...step.args], timeoutSeconds: seconds, ...(env === undefined ? {} : { env }),
});

/**
 * What makes a store entry this round's alone: a plan with private libraries (its entry holds their data), or a pip requirements file that points at the repository's own files or a URL (the prefetch can run that code), which is this commit's alone.
 * Undefined: the entry is shared by every lockfile with the same files.
 */
function entryScope(ecosystem: Ecosystem, hasPrivateLibraries: boolean, lockBytes: Buffer | undefined, commit: string | undefined, testToolsLocal = false): string | undefined {
  if (hasPrivateLibraries) return randomUUID();
  // Gradle's prefetch RUNS the project's build logic with the network (its scripts, but also buildSrc's and an included build's Java/Kotlin sources, an in-project annotation processor, the test sources testClasses compiles), and that code
  // can write anything into modules-2. No file list can key all of it, so an entry is ONE COMMIT's alone: the candidate's build logic never fills the entry the original code's side (or another task) reads, whatever files it left alone.
  if (ecosystem === "gradle") return commit ?? randomUUID();
  // A Gemfile is Ruby: `bundle cache` evaluates it with the network on, so the same holds for Bundler.
  if (ecosystem === "bundler") return commit ?? randomUUID();
  // The same for uv, Poetry and a pyproject-only project: the prefetch installs the project itself (its build backend, a `setup.py`, a build hook) with the network, which can write anything into the cache.
  if (ecosystem === "uv" || ecosystem === "poetry" || ecosystem === "pyproject") return commit ?? randomUUID();
  // pnpm too: `pnpm fetch` loads the project's pnpmfile hooks (`.pnpmfile.cjs`, or the file `.npmrc`/pnpm-workspace.yaml names), which can require any of the checkout's files, and the entry now carries the pnpm that the offline line RUNS
  // (`corepack`). A candidate's hooks must never fill the entry the original code's side, or another task, runs.
  if (ecosystem === "pnpm") return commit ?? randomUUID();
  const local = ecosystem === "pip" && ((lockBytes !== undefined && !sharedRequirementsText(lockBytes.toString("utf8"))) || testToolsLocal);
  return local ? commit ?? randomUUID() : undefined;
}

/**
 * The same look the company install step takes (private-install-plan.ts): a lockfile or rc file that names a private registry host. No token reaches a proof round. An npm lockfile's private packages are staged from the preparation's cache or the
 * workspace (private-libraries.ts); a repository whose private packages Rovara cannot stage (yarn, pnpm, a lockfile it cannot read) is refused with the reason, never fetched without a token. `emptyVariables`: the `${NAME}` variables the repository's
 * `.npmrc` names, set EMPTY for the prefetch and the install (npm refuses a config whose variable is unset; a clean round holds no token).
 */
async function privateLibrariesFor(folder: string, chosenNode: Ecosystem | undefined, npmLock: { bytes: Buffer } | undefined): Promise<{ libraries: PrivateLibrary[]; emptyVariables: Record<string, string>; refused?: string }> {
  if (chosenNode === undefined) return { libraries: [], emptyVariables: {} };
  const inspected = await inspectRepository(folder).catch(() => undefined);
  const lock = chosenNode === "npm" ? npmLock : undefined;
  const read = lock === undefined ? undefined : privateLibrariesOf(lock.bytes.toString("utf8"));
  const refused = inspected === undefined || (inspected.namesHost && lock === undefined) || read?.ok === false;
  if (refused) return { libraries: [], emptyVariables: {}, refused: `${PRIVATE_REGISTRY_REFUSAL}${inspected === undefined ? "" : ` (${inspected.hosts.join(", ")})`}` };
  const libraries = read?.ok === true ? read.libraries : [];
  const npmrc = libraries.length > 0 ? await readKeyFile(join(folder, ".npmrc")) : undefined;
  return { libraries, emptyVariables: Object.fromEntries((npmrc === undefined ? [] : npmrcVariableNames(npmrc.toString("utf8"))).map((name) => [name, ""])) };
}

type KeyFile = { name: string; bytes: Buffer };
const NODE: ReadonlySet<Ecosystem> = new Set<Ecosystem>(["npm", "yarn1", "pnpm"]);
/** The files of a stack the clean round has no install recipe for (Bun's lockfiles too: package.json alone would be installed with npm, unpinned, which is not the project's install). */
const UNSUPPORTED_LOCKS = ["Pipfile.lock", "bun.lockb", "bun.lock"];

/** The words of a repository whose stack the clean round cannot install: its checks do not run there (couldn't run), never run without their dependencies and read as failing code. */
export const unsupportedStackRefusal = (file: string): string => `uses ${file}, which Rovara cannot install in a clean proof round yet, so its checks were not run on a clean copy`;

/**
 * Corepack: a package.json `packageManager` that names a manager the chosen recipe is not (Bun, Yarn 2 or later, or pnpm/Yarn without their own lockfile, which the npm recipe would install instead), as the words of the refusal; undefined
 * for npm, for the recipe's own manager, and for no field.
 */
async function corepackManagerOf(folder: string, chosenNode: Ecosystem | undefined): Promise<string | undefined> {
  let field: unknown;
  try { field = (JSON.parse((await readKeyFile(join(folder, "package.json")))?.toString("utf8") ?? "{}") as { packageManager?: unknown }).packageManager; } catch { return undefined; }
  if (typeof field !== "string") return undefined;
  const match = /^(npm|yarn|pnpm|bun)@(\d+)/u.exec(field);
  if (match === null) return `a packageManager Rovara does not know (${field.slice(0, 40)})`;
  const [, name, major] = match;
  const recipe = name === "yarn" ? (Number(major) >= 2 ? undefined : "yarn1") : name === "npm" ? "npm" : name === "pnpm" ? "pnpm" : undefined;
  return recipe !== undefined && (recipe === chosenNode || recipe === "npm") ? undefined : `packageManager ${name}@${major}`;
}

const PYTHON: ReadonlySet<Ecosystem> = new Set<Ecosystem>(["pip", "uv", "poetry", "pyproject"]);
/** A pyproject.toml with a PEP 621 `[project]` table: what `uv sync` installs without a lockfile. (Only `[tool.poetry]` is not: that is Poetry's, and needs poetry.lock.) */
const PROJECT_TABLE = /^\[project\]/mu;

/** One Python recipe per repository, in the order Get ready chooses (uv.lock, poetry.lock, requirements.txt), then a pyproject-only project with a `[project]` table; undefined when there is none. */
async function chosenPythonOf(folder: string): Promise<Ecosystem | undefined> {
  for (const ecosystem of ["uv", "poetry", "pip"] as const) {
    if (await lockIn(folder, RECIPES.find((recipe) => recipe.ecosystem === ecosystem)!) !== undefined) return ecosystem;
  }
  const pyproject = await readKeyFile(join(folder, "pyproject.toml"));
  return pyproject !== undefined && PROJECT_TABLE.test(pyproject.toString("utf8")) ? "pyproject" : undefined;
}

/** The first file of a stack with no clean-round recipe (`UNSUPPORTED_LOCKS`, or a Yarn 2+ lockfile, which the Yarn 1 recipe cannot read), or undefined. */
async function unsupportedStackOf(folder: string, chosenNode: Ecosystem | undefined): Promise<string | undefined> {
  for (const name of UNSUPPORTED_LOCKS) if (await lstat(join(folder, name)).then(() => true, () => false)) return name;
  const manager = await corepackManagerOf(folder, chosenNode);
  if (manager !== undefined) return manager;
  if (chosenNode !== "yarn1") return undefined;
  const yarnLock = (await readKeyFile(join(folder, "yarn.lock")))?.toString("utf8") ?? "";
  return /^__metadata:/mu.test(yarnLock) || await lstat(join(folder, ".yarnrc.yml")).then(() => true, () => false) ? "a Yarn 2 or later yarn.lock" : undefined;
}

/** The first of `recipe`'s lockfiles the folder has. */
async function lockIn(folder: string, recipe: Recipe): Promise<KeyFile | undefined> {
  for (const name of recipe.lockfiles) {
    const bytes = await readKeyFile(join(folder, name));
    if (bytes !== undefined) return { name, bytes };
  }
  return undefined;
}

/** The files of `names` the folder has, in that order. */
async function keyFilesIn(folder: string, names: readonly string[]): Promise<Array<{ path: string; bytes: Buffer }>> {
  const found: Array<{ path: string; bytes: Buffer }> = [];
  for (const name of names) {
    const bytes = await readKeyFile(join(folder, name));
    if (bytes !== undefined) found.push({ path: name, bytes });
  }
  return found;
}

/** One Node package manager per repository: the first lockfile in the table's order decides, the others are named; with none, package.json alone is installed with npm, unpinned. */
async function chosenNodeOf(folder: string, where: string, notes: string[]): Promise<Ecosystem | undefined> {
  const nodeLocks: Array<{ recipe: Recipe; lock: KeyFile }> = [];
  for (const recipe of RECIPES.filter((entry) => NODE.has(entry.ecosystem))) { const lock = await lockIn(folder, recipe); if (lock !== undefined) nodeLocks.push({ recipe, lock }); }
  if (nodeLocks.length > 1) notes.push(`${where} has more than one Node lockfile (${nodeLocks.map((entry) => entry.lock.name).join(", ")}); Rovara installed from ${nodeLocks[0]!.lock.name} only`);
  return nodeLocks[0]?.recipe.ecosystem ?? (await readKeyFile(join(folder, "package.json")) !== undefined ? "npm" : undefined);
}

/** The manifests (and the files that steer the install) one recipe keys on; undefined when the folder has neither its lockfile nor a manifest. */
async function recipeManifests(folder: string, recipe: Recipe, lock: KeyFile | undefined): Promise<Array<{ path: string; bytes: Buffer }> | undefined> {
  const manifests = await keyFilesIn(folder, recipe.manifests);
  if (lock === undefined && (manifests.length === 0 || recipe.requiresLock === true)) return undefined;
  manifests.push(...await keyFilesIn(folder, recipe.steering ?? []));
  if (recipe.ecosystem === "maven") manifests.push(...await keyFilesIn(folder, await modulePoms(folder)));
  if (recipe.ecosystem === "gradle") manifests.push(...await keyFilesIn(folder, await gradleScripts(folder)));
  return manifests;
}

interface PlanInput { input: { repoPath: string; image: string; commit?: string; pythonScope?: string; prefetchSeconds?: number }; recipe: Recipe; lock: KeyFile | undefined; manifests: Array<{ path: string; bytes: Buffer }>; pins: ReadonlyArray<{ path: string; bytes: Buffer }>; privates: { libraries: PrivateLibrary[]; emptyVariables: Record<string, string> }; tools?: TestTools | undefined }

/** One recipe's plan: its key over every file it reads, the prefetch and the install. */
function planOf({ input, recipe, lock, manifests, pins, privates, tools }: PlanInput): DependencyPlan {
  // A requirements line that points at the repository's own files (or a URL) can run that code in the prefetch: the entry is then this commit's alone.
  const ownLibraries = recipe.ecosystem === "npm" ? privates.libraries : [];
  const libraryEnv = ownLibraries.length > 0 ? privates.emptyVariables : undefined;
  // The guard run (old code plus the change's build files) names its own scope for the Python stacks: a requirements file that includes another, or dependencies the project reads from a file its pyproject does not hold, are not in the key, so the original commit's entry would stand for it.
  const commit = PYTHON.has(recipe.ecosystem) && input.pythonScope !== undefined ? input.pythonScope : input.commit;
  const scope = entryScope(recipe.ecosystem, ownLibraries.length > 0, lock?.bytes, commit, tools?.localLines === true);
  // Pinned only by a lockfile (pip's `requirements.txt` counts: it is the one file pip reads). Maven has none: what the pom does not pin (plugins, ranges) floats, and the notes say so.
  const pinned = lock !== undefined;
  const files = [...(lock === undefined ? [] : [{ path: lock.name, bytes: lock.bytes }]), ...manifests, ...(tools?.keyFiles ?? []), ...pins]
    .filter((file, index, all) => all.findIndex((other) => other.path === file.path) === index)
    .map((file) => ({ path: file.path, sha256: createHash("sha256").update(file.bytes).digest("hex") }))
    .sort((a, b) => a.path.localeCompare(b.path));
  // The test tools' own steps are in the key, so an entry made before they existed (or by other steps) is never read as holding them; a plan with no tools keeps its key.
  const toolSteps = tools === undefined ? undefined : [...tools.prefetch, ...tools.install].map((step) => [step.executable, ...step.args]);
  const key = createHash("sha256").update(JSON.stringify({ v: 1, image: input.image, ecosystem: recipe.ecosystem, pinned, files, ...(scope === undefined ? {} : { scope }), ...(toolSteps === undefined ? {} : { toolSteps }) })).digest("hex").slice(0, 32);
  const shareable = scope === undefined && isShareablePackageEcosystem(recipe.ecosystem) && !files.some((file) => basename(file.path) === "auth.json");
  return {
    ecosystem: recipe.ecosystem, repoPath: input.repoPath, key, pinned, files, shareable,
    prefetch: recipe.prefetch(pinned, tools).map((step) => commandOf(input.repoPath, step, input.prefetchSeconds ?? PREFETCH_SECONDS, libraryEnv)),
    install: recipe.install(pinned, tools).map((step) => commandOf(input.repoPath, step, INSTALL_SECONDS, libraryEnv)),
    data: recipe.data, words: recipe.words,
    ...(FREEZE_SCRIPTS[recipe.ecosystem] === undefined ? {} : { freeze: commandOf(input.repoPath, { executable: SHELL_PROGRAM, args: [...SHELL_ARGS_PREFIX, FREEZE_SCRIPTS[recipe.ecosystem]!] }, FREEZE_SECONDS) }),
    ...(lock === undefined ? {} : { lockfile: lock.name }),
    ...(ownLibraries.length === 0 ? {} : { privateLibraries: ownLibraries }),
    ...(tools === undefined ? {} : { tools: { where: tools.where, units: tools.units } }),
  };
}

/** The declared test tools of a Python recipe (none for any other ecosystem). The note that says which were installed is written by the round, after the steps ran (`testToolsNote`). */
async function declaredToolsFor(folder: string, ecosystem: Ecosystem): Promise<TestTools | undefined> {
  return ecosystem === "uv" || ecosystem === "pyproject" || ecosystem === "pip" ? testToolsOf(folder, ecosystem) : undefined;
}

/**
 * What to prefetch and install for the repository checked out at `<checkoutRoot>/<repoPath>`: one plan per ecosystem the repository's files name. Reads the checkout only (the fresh one), never the workspace.
 * A stack with no recipe here (`unsupportedStackOf`) is REFUSED with the reason: the side is not made and its checks read couldn't run, never run without their dependencies.
 */
export async function planDependencies(input: { checkoutRoot: string; repoPath: string; image: string; commit?: string; pythonScope?: string; prefetchSeconds?: number }): Promise<DependencyPlanResult> {
  const folder = join(input.checkoutRoot, input.repoPath);
  const plans: DependencyPlan[] = [];
  const notes: string[] = [];
  const pins = await keyFilesIn(folder, PIN_FILES);
  const where = input.repoPath === "." ? "this repository" : input.repoPath;
  const chosenNode = await chosenNodeOf(folder, where, notes);
  const privates = await privateLibrariesFor(folder, chosenNode, await lockIn(folder, RECIPES.find((recipe) => recipe.ecosystem === "npm")!));
  if (privates.refused !== undefined) return { plans: [], notes, refused: `${where} ${privates.refused}` };
  const unsupported = await unsupportedStackOf(folder, chosenNode);
  if (unsupported !== undefined) return { plans: [], notes, refused: `${where} ${unsupportedStackRefusal(unsupported)}` };
  const chosenPython = await chosenPythonOf(folder);
  for (const recipe of RECIPES) {
    if (NODE.has(recipe.ecosystem) && recipe.ecosystem !== chosenNode) continue;
    if (PYTHON.has(recipe.ecosystem) && recipe.ecosystem !== chosenPython) continue;
    const lock = await lockIn(folder, recipe);
    const manifests = await recipeManifests(folder, recipe, lock);
    if (manifests === undefined) continue;
    // The test tools the project declares (tox.ini, a test extra or group, a test requirements file) go into the clean copy too, from the reader Get ready uses; a tool declared nowhere is never guessed.
    const tools = await declaredToolsFor(folder, recipe.ecosystem);
    plans.push(planOf({ input, recipe, lock, manifests, pins, privates, tools }));
    if (lock === undefined) notes.push(`the ${recipe.words} for ${where} came from its manifest, not a lockfile, so nothing pins their versions`);
  }
  return { plans, notes };
}

/** Deep check 1227: removes a plan's entry when it is a flagged one (its prefetch could not install a declared test tool), so the next prefetch fetches it again; a whole entry stays. Returns whether one was removed. Never throws. */
export async function discardFlaggedDependencies(root: string, plan: Pick<DependencyPlan, "key">): Promise<boolean> {
  const found = await storedEntry(root, plan);
  if (found === undefined || (found.marker.toolFailures?.length ?? 0) === 0) return false;
  await forceRemove(found.folder).catch(() => undefined);
  return true;
}

/** Removes a plan's entry from the store (an ephemeral one, once the round has its copy). Never throws. */
export async function discardDependencies(root: string, plan: Pick<DependencyPlan, "key">): Promise<void> {
  await forceRemove(dependencyStoreFolder(root, plan.key)).catch(() => undefined);
}

/** The store's folder for dependencies. */
export const dependencyStoreFolder = (root: string, key: string): string => join(root, DEPENDENCY_STORE_DIRECTORY, key);

interface DependencyMarker { key: string; ecosystem: Ecosystem; pinned: boolean; files: ReadonlyArray<{ path: string; sha256: string }>; image: string; createdAt: string; bytes: number; /** Deep check 1227: a test tool the prefetch could not install (its marked lines). An entry that has any is never a hit again: it belongs to the round that made it. */ toolFailures?: string[] }

/** How long an entry whose prefetch could not install a declared test tool stays a LOCAL hit (its stored failures are told to every round that asks): a tool that is gone from the index is not downloaded for again on every round. */
export const FLAGGED_ENTRY_LOCAL_MS = 60 * 60 * 1000;

/** The entry's folder and marker when `plan` is in the store (a real directory whose marker holds this key), whatever its tool failures; undefined otherwise. */
async function storedEntry(root: string, plan: Pick<DependencyPlan, "key">): Promise<{ folder: string; marker: Partial<DependencyMarker> } | undefined> {
  const folder = dependencyStoreFolder(root, plan.key);
  try {
    if (!(await lstat(folder)).isDirectory()) return undefined;
    const marker = JSON.parse(await readFile(join(folder, DEPENDENCY_MARKER), "utf8")) as Partial<DependencyMarker>;
    return marker.key === plan.key ? { folder, marker } : undefined;
  } catch { return undefined; }
}

/**
 * The entry's folder when `plan` is in the store, else undefined. An entry whose prefetch could not install a declared test tool (`toolFailures`) is not "in the store" for the readers that share it (the project's saved copy, the cache
 * fill): never uploaded, and `ensureDependencies` reuses it only locally and only for `FLAGGED_ENTRY_LOCAL_MS` (`withToolFailures`: the round that places it).
 */
export async function storedDependencies(root: string, plan: Pick<DependencyPlan, "key">, options: { withToolFailures?: boolean } = {}): Promise<string | undefined> {
  const found = await storedEntry(root, plan);
  if (found === undefined) return undefined;
  return (found.marker.toolFailures?.length ?? 0) > 0 && options.withToolFailures !== true ? undefined : found.folder;
}

/** The local hit for `plan`: a whole entry, or a flagged one younger than `FLAGGED_ENTRY_LOCAL_MS` (with the failures it was stored with). */
async function localHit(root: string, plan: Pick<DependencyPlan, "key">, now: Date): Promise<{ folder: string; toolFailures?: string[] } | undefined> {
  const found = await storedEntry(root, plan);
  if (found === undefined) return undefined;
  const failures = found.marker.toolFailures ?? [];
  if (failures.length === 0) return { folder: found.folder };
  const made = Date.parse(found.marker.createdAt ?? "");
  return Number.isFinite(made) && now.getTime() - made >= 0 && now.getTime() - made < FLAGGED_ENTRY_LOCAL_MS ? { folder: found.folder, toolFailures: failures } : undefined;
}

/**
 * Whether the symbolic link at `path` is one a package manager's own cache makes: a RELATIVE link whose target stays inside `root` (uv's cache links each `wheels-v7/pypi/<name>/<version>` entry to `archive-v0/<id>`; every uv, Poetry and pyproject
 * entry holds them, and refusing them refused every such entry: "the dependency data holds a symbolic link"). An absolute link, a link out of the folder (also through other links: the target's real path must be inside) or a link whose
 * target does not stay inside is refused. A link whose target does not exist (or that loops) is refused too: judging it by its text alone is not where the kernel would take it (`up -> ..` then `x -> up/../gone` reads `<folder>/gone` but
 * resolves to `<folder>/../gone`), and once copied into a round it would point wherever that path lands there.
 */
async function isInternalLink(path: string, root: string): Promise<boolean> {
  if (isAbsolute(await readlink(path))) return false;
  const real = await realpath(path).catch(() => undefined);
  return real !== undefined && (real === root || real.startsWith(`${root}${sep}`));
}

/**
 * Walks `folder` (not following links) and returns the bytes of its files; throws on a symbolic link that is not one of the package manager's own (`isInternalLink`: relative, inside the folder) or past the entry limit. Package data holds
 * no other link: one pointing outside the folder would read (and later copy) whatever it names.
 */
async function treeBytes(folder: string): Promise<number> {
  let bytes = 0;
  let seen = 0;
  const root = await realpath(folder);
  const stack = [folder];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const entry of await readdir(current, { withFileTypes: true })) {
      seen += 1;
      if (seen > WALK_MAX_ENTRIES) throw new Error("the dependency data has too many files");
      const path = join(current, entry.name);
      if (entry.isSymbolicLink()) {
        if (!(await isInternalLink(path, root))) throw new Error("the dependency data holds a symbolic link");
      } else if (entry.isDirectory()) stack.push(path);
      else if (entry.isFile()) bytes += (await lstat(path)).size;
    }
  }
  return bytes;
}

/** Deletes a folder that may hold read-only files and folders (Go's module cache is written read-only). Never follows a link. */
export async function forceRemove(path: string): Promise<void> {
  await run("chmod", ["-R", "u+w", path], { maxBuffer: 1 << 20 }).catch(() => undefined);
  await rm(path, { recursive: true, force: true });
}

/** Copies `from` to `to` exactly (no link followed), the new folder writable by its owner. A copy of a store entry is the round's own. */
async function copyTree(from: string, to: string): Promise<void> {
  await mkdir(dirname(to), { recursive: true });
  await run("cp", ["-RP", from, to], { maxBuffer: 1 << 20 });
  await run("chmod", ["-R", "u+w", to], { maxBuffer: 1 << 20 });
}

/** What a prefetch needs from outside: a way to run the commands in a fresh container with a network, over a root that holds a clean checkout. */
export interface PrefetchRun {
  /**
   * Makes a root holding a clean checkout of the repository (the caller gives it the checkout it already made), starts a container over it, runs the commands in order and returns `ok` only when every one exited 0.
   * `root` holds the data under `.agentx-cache` afterwards; the caller copies it out and calls `cleanup`.
   */
  run(plan: DependencyPlan, signal: AbortSignal): Promise<{ ok: true; root: string; cleanup(): Promise<void>; /** The marked lines of the test tools that could not be installed (`label: why`), when any. */ toolFailures?: string[] } | { ok: false; reason: string }>;
}

/** The prefetch's data folders copied into `<work>/data`; how many bytes, and whether there was any. */
async function copyPrefetchedData(prefetchedRoot: string, plan: DependencyPlan, work: string): Promise<{ bytes: number; any: boolean }> {
  let bytes = 0;
  let any = false;
  for (const relative of plan.data) {
    const from = join(prefetchedRoot, SANDBOX_CACHE_DIRECTORY, relative);
    // lstat: a link the prefetch left in place of a data folder is never followed into the worker's files.
    const info = await lstat(from).catch(() => undefined);
    if (info === undefined || info.isSymbolicLink() || !info.isDirectory()) continue;
    // Checked twice: the prefetch's folder first (a quick refusal before a large copy), then the COPY, which is what is kept. The prefetch's container may still be running when this reads its folder, so a link
    // it swaps in after the first walk would otherwise be kept unchecked; the copy is out of its reach.
    await treeBytes(from);
    const kept = join(work, "data", relative);
    await copyTree(from, kept);
    bytes += await treeBytes(kept);
    any = true;
  }
  return { bytes, any };
}

const INFLIGHT = new Map<string, Promise<EnsureResult>>();

/**
 * Makes sure `plan` is in the store: a hit is touched (so it is the last to be pruned) and returned; a miss is prefetched through `prefetch`, its data checked (no link in it), written into `<store>/deps/<key>` whole with a marker
 * (rename, read-only to group and others), and the store pruned to its size cap. One prefetch of a key at a time in this process. `progress` says in words that an install is under way, and, once the entry is kept, that later rounds reuse it.
 */
export interface EnsureOptions {
  signal: AbortSignal;
  image: string;
  progress?: ((message: string) => void) | undefined;
  now?: () => Date;
  capBytes?: number;
  /** PC2: on a local miss, the project's saved copy (dependency-cache-remote.ts) is tried before the prefetch. Absent: the prefetch, as before. */
  remote?: Pick<RemoteDependencyTier, "fetch"> | undefined;
  /** PC2: on a miss of both, answer the miss instead of prefetching (a task's warm-up of a stack whose own install is fast). */
  noPrefetch?: true | undefined;
}

export type EnsureResult = { ok: true; hit: boolean; restored?: true; /** The test tools the prefetch could not install (`label: why`): the entry was kept for this round only. */ toolFailures?: string[] } | { ok: false; reason: string };
/** The reason `ensureDependencies` answers for a miss it was told not to prefetch. */
export const NOT_SAVED_REASON = "no saved copy";

/** PC2: the project's saved copy put into the store (and the store pruned to its cap). False on any miss or failure. */
async function restoredFromRemote(root: string, plan: DependencyPlan, options: EnsureOptions): Promise<boolean> {
  if (options.remote === undefined || !(await options.remote.fetch(root, plan, options.signal).catch(() => false)) || await storedDependencies(root, plan) === undefined) return false;
  await pruneDependencyStore(root, options.capBytes ?? DEPENDENCY_STORE_CAP_BYTES, plan.key).catch(() => undefined);
  return true;
}

/** The prefetched data kept as the store's entry for `plan` (made in a work folder and renamed in), and the result the round gets. The prefetch's folder is always cleaned up. */
async function keepPrefetched(root: string, plan: DependencyPlan, prefetched: Extract<Awaited<ReturnType<PrefetchRun["run"]>>, { ok: true }>, options: EnsureOptions, where: string): Promise<EnsureResult> {
  const work = join(root, DEPENDENCY_STORE_DIRECTORY, ".tmp", randomUUID());
  try {
    await mkdir(join(work, "data"), { recursive: true, mode: 0o755 });
    const { bytes, any } = await copyPrefetchedData(prefetched.root, plan, work);
    // A project with nothing to download (no dependencies) is a finished entry too, but a prefetch that left no data and installs through Rovara's own line is not an install: say so.
    if (!any && plan.install.length > 0) return { ok: false, reason: `the ${plan.words} install left no data to keep` };
    const toolFailures = prefetched.toolFailures ?? [];
    const marker: DependencyMarker = { key: plan.key, ecosystem: plan.ecosystem, pinned: plan.pinned, files: plan.files, image: options.image, createdAt: (options.now?.() ?? new Date()).toISOString(), bytes, ...(toolFailures.length === 0 ? {} : { toolFailures: toolFailures.slice(0, 10) }) };
    await writeFile(join(work, DEPENDENCY_MARKER), `${JSON.stringify(marker)}\n`);
    await run("chmod", ["-R", "go-w", work], { maxBuffer: 1 << 20 });
    const final = dependencyStoreFolder(root, plan.key);
    await mkdir(dirname(final), { recursive: true });
    await forceRemove(final);
    await rename(work, final);
    await pruneDependencyStore(root, options.capBytes ?? DEPENDENCY_STORE_CAP_BYTES, plan.key).catch(() => undefined);
    // Said only now that the entry is in the store (an entry with a test tool that could not be installed is this round's alone, and not said to be reused).
    if (toolFailures.length === 0) options.progress?.(`Rovara kept the ${plan.words} for ${where}, so later rounds reuse them.`);
    return { ok: true, hit: false, ...(toolFailures.length === 0 ? {} : { toolFailures: toolFailures.slice(0, 10) }) };
  } catch (error) {
    return { ok: false, reason: `Rovara could not keep the ${plan.words} it installed (${error instanceof Error ? error.message.slice(0, 160) : "unknown error"})` };
  } finally {
    await forceRemove(work).catch(() => undefined);
    await prefetched.cleanup().catch(() => undefined);
  }
}

export function ensureDependencies(root: string, plan: DependencyPlan, prefetch: PrefetchRun, options: EnsureOptions): Promise<EnsureResult> {
  const running = INFLIGHT.get(plan.key);
  if (running !== undefined) return running.then((result) => (result.ok ? { ok: true as const, hit: false, ...(result.toolFailures === undefined ? {} : { toolFailures: result.toolFailures }) } : result));
  const job = (async (): Promise<EnsureResult> => {
    const found = await localHit(root, plan, options.now?.() ?? new Date());
    if (found !== undefined) {
      const now = new Date();
      await utimes(join(found.folder, DEPENDENCY_MARKER), now, now).catch(() => undefined);
      return { ok: true, hit: true, ...(found.toolFailures === undefined ? {} : { toolFailures: found.toolFailures }) };
    }
    const where = plan.repoPath === "." ? "this project" : plan.repoPath;
    // PC2: a fresh machine fills the entry from the project's saved copy (checked and unpacked by the remote tier) instead of downloading it again; any failure there is a plain miss.
    if (await restoredFromRemote(root, plan, options)) return { ok: true, hit: true, restored: true };
    if (options.noPrefetch === true) return { ok: false, reason: NOT_SAVED_REASON };
    // No "first install" and no "later rounds reuse it" here: on a machine with no entry this says nothing about an earlier try, and nothing is kept yet (the line that says so comes after the entry is made).
    options.progress?.(`Rovara is installing the ${plan.words} for ${where} now from ${plan.pinned ? plan.lockfile ?? "the lockfile" : "the manifest"} in a clean container. This can take several minutes.`);
    const prefetched = await prefetch.run(plan, options.signal);
    if (!prefetched.ok) return prefetched;
    return keepPrefetched(root, plan, prefetched, options, where);
  })();
  INFLIGHT.set(plan.key, job);
  return job.finally(() => INFLIGHT.delete(plan.key));
}

/**
 * Copies the entry's data into the round's fresh `.agentx-cache` (the paths homeCacheEnvironment already names), writable by the round. Throws when the entry is not there, or when its data no longer passes the check it was stored with
 * (`treeBytes`: no symbolic link but the package manager's own, inside the folder): the round reads the entry as it is now, not as it was when stored.
 */
export async function placeDependencies(root: string, plan: DependencyPlan, roundRoot: string): Promise<void> {
  const entry = await storedDependencies(root, plan, { withToolFailures: true });
  if (entry === undefined) throw new Error("the dependency data is not in the store");
  for (const relative of plan.data) {
    const from = join(entry, "data", relative);
    if (!(await lstat(from).then((info) => info.isDirectory() && !info.isSymbolicLink(), () => false))) continue;
    await treeBytes(from);
    await copyTree(from, join(roundRoot, SANDBOX_CACHE_DIRECTORY, relative));
  }
}

/**
 * PC (Composer package cache): the stacks whose stored entry a TASK'S PREPARATION also places in its workspace before the project's own setup runs (dependency-warm.ts), not only a proof round. Composer only: its install is from git source (`--prefer-source`,
 * the closed download host forbids the zip route), a cold install clones every package's whole history and has outrun the setup's time budget, while the other stacks download small archives in seconds.
 */
export const TASK_RESTORED_ECOSYSTEMS: ReadonlySet<Ecosystem> = new Set<Ecosystem>(["composer", "npm", "yarn1"]);
/**
 * PC2: of those, the stacks the warm-up still PREFETCHES on a miss (its own five minutes). npm and yarn download small archives in seconds, so for them the warm-up only restores a copy the store already holds or the project's package cache
 * saved at Get ready, and otherwise leaves the install to the project's own setup line, as before.
 */
export const TASK_PREFETCHED_ECOSYSTEMS: ReadonlySet<Ecosystem> = new Set<Ecosystem>(["composer"]);

/**
 * PC: copies the entry's data into the workspace's own `.agentx-cache` (the paths homeCacheEnvironment names), MERGING into what is there (a second repository's entry, or the half-finished cache of an earlier try): the files are the entry's, copied
 * (never linked), so nothing the workspace writes afterwards reaches the entry, and the entry is checked as it is NOW (`treeBytes`: no link but the package manager's own) before a byte of it is read. A cache folder that is a link is refused.
 * Returns the bytes restored. Throws when the entry is not in the store or no longer passes the check; the caller goes on without a cache, as before.
 */
export async function restoreDependencies(root: string, plan: DependencyPlan, workspaceRoot: string): Promise<number> {
  const entry = await storedDependencies(root, plan);
  if (entry === undefined) throw new Error("the dependency data is not in the store");
  const cache = join(workspaceRoot, SANDBOX_CACHE_DIRECTORY);
  const isLink = async (path: string): Promise<boolean> => (await lstat(path).catch(() => undefined))?.isSymbolicLink() === true;
  if (await isLink(cache)) throw new Error("the workspace's cache folder is a link");
  let bytes = 0;
  for (const relative of plan.data) {
    const from = join(entry, "data", relative);
    if (!(await lstat(from).then((info) => info.isDirectory() && !info.isSymbolicLink(), () => false))) continue;
    bytes += await treeBytes(from);
    const to = join(cache, relative);
    if (await isLink(to)) throw new Error("the workspace's cache folder is a link");
    // The folder is the sandbox's: a link anywhere in what is already there (an earlier try, or a reading step, put `vcs/x.git/HEAD -> <elsewhere>`) would have the worker's `cp` write the entry's files through it (GNU cp opens an existing
    // destination file without removing it first). Composer's own cache holds no link, so any link is refused, not judged.
    if (await holdsLink(to)) throw new Error("the workspace's cache folder holds a link");
    await mkdir(to, { recursive: true });
    await run("cp", ["-RP", `${from}/.`, to], { maxBuffer: 1 << 20 });
    await run("chmod", ["-R", "u+w", to], { maxBuffer: 1 << 20 });
  }
  return bytes;
}

/** Whether the folder (when there is one) holds a symbolic link at any depth; links are never followed. Past the walk limit it counts as holding one. */
async function holdsLink(folder: string): Promise<boolean> {
  if ((await lstat(folder).catch(() => undefined))?.isDirectory() !== true) return false;
  let seen = 0;
  const stack = [folder];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const entry of await readdir(current, { withFileTypes: true })) {
      seen += 1;
      if (seen > WALK_MAX_ENTRIES || entry.isSymbolicLink()) return true;
      if (entry.isDirectory()) stack.push(join(current, entry.name));
    }
  }
  return false;
}

/** Removes the entries least recently used (marker time) until the store is under `capBytes`; `keep` is never removed. */
export async function pruneDependencyStore(root: string, capBytes: number, keep?: string): Promise<string[]> {
  const base = join(root, DEPENDENCY_STORE_DIRECTORY);
  const entries: Array<{ key: string; bytes: number; used: number }> = [];
  for (const name of await readdir(base).catch(() => [] as string[])) {
    if (name.startsWith(".")) continue;
    try {
      const marker = JSON.parse(await readFile(join(base, name, DEPENDENCY_MARKER), "utf8")) as Partial<DependencyMarker>;
      entries.push({ key: name, bytes: typeof marker.bytes === "number" ? marker.bytes : 0, used: (await stat(join(base, name, DEPENDENCY_MARKER))).mtimeMs });
    } catch { /* a folder without a marker is not an entry: it is not counted and not removed here */ }
  }
  let total = entries.reduce((sum, entry) => sum + entry.bytes, 0);
  const removed: string[] = [];
  for (const entry of entries.sort((a, b) => a.used - b.used)) {
    if (total <= capBytes) break;
    if (entry.key === keep) continue;
    await forceRemove(join(base, entry.key));
    total -= entry.bytes;
    removed.push(entry.key);
  }
  return removed;
}

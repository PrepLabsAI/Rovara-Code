// HOME-CACHES: the download caches of a workspace, and what the sandbox's commands are told about them (the twin of package-cache.ts).
//
// A sandbox mounts only the workspace volume and runs as `node`, with HOME in the container's own layer, and every operation (prepare, the agent, a check round, a send-back) gets a new container.
// What a tool keeps in $HOME (uv's Pythons, `~/.m2`, `~/.cargo`, `~/go`, `~/.nuget`, the Yarn 4 cache, browsers) is gone with the container, so each step downloaded again, a `.venv/bin/python` that
// pointed at a uv-downloaded Python dangled, and a sealed check round (no internet at all) could not run `mvn -o`, `cargo --offline` or `dotnet --no-restore`. These variables put every such cache in
// `<workspace root>/.agentx-cache`, the way `PYTHONUSERBASE` does for `pip --user` (task-sandbox.ts). The folder is the sandbox's (a real directory with a `.gitignore` of `*`), never committed
// (`.agentx-*` is in ROVARA_NEVER_COMMIT), token-scanned and wiped with a tainted workspace, and never shared across workspaces or seeded into the clean-copy proof.
//
// Lifetime and trust: the cache lives as long as its workspace, which serves the same owner's later tasks of the project (like `node_modules`, `.venv` and `.agentx-python`), so what one task's agent
// plants there reaches that owner's later tasks. It never crosses owners, projects or hosts, and no trusted step reads it. It also holds CONFIG and BINARIES a tool reads back on its own: cargo's
// `config.toml` (a `[target] runner`), rustup's toolchains for a pinned Rust (runtime-select.ts sets RUSTUP_HOME here), Gradle's `init.d` and `gradle.properties`, Maven wrapper distributions, corepack's package-manager binaries. That is the power the agent already has over `node_modules`
// and `build.gradle`; the rule that keeps it so is that registry configuration for Gradle or cargo stays in `.agentx-registry-*` and never in GRADLE_USER_HOME or CARGO_HOME. A cache over ~5 GiB (or a
// volume with under ~4 GiB free) is dropped whole before a preparation's setup (home-cache-prune.ts).
//
// That is the AGENT's cache. A PROOF command (a check, a sealed round) never takes its tools, configuration or installed programs from here: they come from the image and the read-only tool store, with clean homes made new before each
// command and only dependency data linked in (proof-tools.ts, tool-store.ts; design TOOL-STORE-DESIGN-1212.md).
//
// HOME and XDG_CONFIG_HOME are never set here: config files (`.npmrc`, `pip.conf`, `~/.m2/settings.xml`, git config) stay per container, so a planted config cannot redirect a later registry session.
import { join, resolve } from "node:path";

export const SANDBOX_CACHE_DIRECTORY = ".agentx-cache";

/** The variables every sandbox command of the workspace `rootPath` starts with. Pure (no file system access); paths and switches only, nothing secret. A project command's own `env` and the private package cache win over them. */
export function homeCacheEnvironment(rootPath: string): Record<string, string> {
  const base = join(resolve(rootPath), SANDBOX_CACHE_DIRECTORY);
  const at = (name: string): string => join(base, name);
  return {
    // The long tail: pip, poetry, go-build, corepack, Playwright, coursier and deno follow XDG_CACHE_HOME (Composer has its own folder below); uv tools, the pnpm store, NuGet's http-cache and mise follow XDG_DATA_HOME.
    XDG_CACHE_HOME: at("xdg-cache"),
    XDG_DATA_HOME: at("xdg-data"),
    UV_CACHE_DIR: at("uv-cache"),
    UV_PYTHON_INSTALL_DIR: at("uv-python"),
    UV_PYTHON_BIN_DIR: at("uv-bin"),
    GOPATH: at("go"),
    GOCACHE: at("go-build"),
    // rustc stays in the image: CARGO_HOME holds registry downloads and installed binaries only.
    CARGO_HOME: at("cargo"),
    // MAVEN_OPTS, not MAVEN_ARGS: the registry session already uses MAVEN_ARGS for `-s settings.xml` (registry-config.ts).
    MAVEN_OPTS: `-Dmaven.repo.local=${at(join("m2", "repository"))}`,
    MAVEN_USER_HOME: at("m2"),
    GRADLE_USER_HOME: at("gradle"),
    // Every operation is a new container, so a daemon is never reused: it only keeps a registry of stopped and "incompatible" daemons in GRADLE_USER_HOME and forks a second JVM that a sandbox's limits can kill (beta trial 4: a Gradle check
    // stopped with only "Starting a Gradle Daemon, 1 incompatible and 2 stopped Daemons could not be reused" printed). One JVM, no daemon, in every sandbox command.
    GRADLE_OPTS: "-Dorg.gradle.daemon=false",
    NUGET_PACKAGES: at("nuget"),
    YARN_GLOBAL_FOLDER: at("yarn-berry"),
    npm_config_cache: at("npm"),
    // PC2: yarn 1's cache, in the folder the dependency store's yarn entry holds (dependency-store.ts `data: ["yarn1"]`), so a restored entry warms the project's own `yarn install` (dependency-warm.ts).
    YARN_CACHE_FOLDER: at("yarn1"),
    // PC: Composer's package cache (the git mirrors of `--prefer-source` and the downloaded files), in the folder the dependency store's Composer entry holds (dependency-store.ts `data: ["composer"]`), so a preparation can place a
    // stored entry here (dependency-warm.ts) and the project's own `composer install` resumes from it. Composer's HOME (its config and `auth.json`) is still never set: that stays per container.
    COMPOSER_CACHE_DIR: at("composer"),
    WORKON_HOME: at("virtualenvs"),
    PLAYWRIGHT_BROWSERS_PATH: at("ms-playwright"),
    PUPPETEER_CACHE_DIR: at("puppeteer"),
    CYPRESS_CACHE_FOLDER: at("cypress"),
  };
}

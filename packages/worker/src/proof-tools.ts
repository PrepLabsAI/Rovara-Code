// TOOL-STORE: what a PROOF command (a check, a sealed round, a base or candidate proof run) may take from the workspace cache, and what it may not. Design: briefs one-plan-1210/TOOL-STORE-DESIGN-1212.md.
//
// The coding agent writes `<workspace>/.agentx-cache` (home-cache.ts), and a hidden write there can change which program a proof run executes: cargo's `config.toml` (`build.rustc`, `target.<triple>.runner`), a rustup toolchain,
// a uv-managed Python, a Go toolchain a module cache holds, Gradle's `init.d`, `gradle.properties`, wrapper distributions and JDKs, Maven's wrapper distributions. A proof run therefore starts with:
//   - its tools from the IMAGE and the read-only TOOL STORE only (tool-store.ts; the selector, runtime-select.ts, with `proof: true`): RUSTUP_HOME is the store's (empty, read-only) and RUSTUP_AUTO_INSTALL is 0, uv's Python folder is
//     the store's and uv never downloads, GOTOOLCHAIN is `local` so `go` never switches to a toolchain in a cache;
//   - a CLEAN HOME for every tool whose home holds config or binaries: CARGO_HOME, GRADLE_USER_HOME, MAVEN_USER_HOME, GOCACHE and uv's bin folder are folders under `<cache>/proof-home` that this worker deletes and makes again before EACH
//     command (so nothing a check or a test wrote reaches the next one), holding no config.toml, no init.d, no properties, no wrapper distribution and no installed program;
//   - the dependency DATA the build needs offline, linked in from the workspace cache by name and nothing else: cargo's registry index and crate archives and git db (cargo unpacks the archives again itself), Gradle's `modules-2`.
// What stays workspace-trusted, by decision, is listed in the design (the libraries a lockfile names: node_modules, .venv, Maven's local repository, Go's module cache, uv's wheel cache, NuGet packages): the same trust a proof run
// already gives `node_modules`. This file never starts a process and downloads nothing.
import { existsSync } from "node:fs";
import { lstat, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { CommandRuntime } from "./devcontainer.js";
import { SANDBOX_CACHE_DIRECTORY, homeCacheEnvironment } from "./home-cache.js";
import { machineCatalogue, runtimeFor, type Catalogue } from "./runtime-select.js";
import { toolStoreRoot } from "./tool-store.js";

/** The clean homes of proof commands: `<workspace>/.agentx-cache/proof-home`. Inside the sandbox's own cache folder so it is ignored, never committed, token-scanned and pruned like it (home-cache.ts). */
export const PROOF_HOME_DIRECTORY = "proof-home";
const proofHome = (rootPath: string): string => join(resolve(rootPath), SANDBOX_CACHE_DIRECTORY, PROOF_HOME_DIRECTORY);

/** Folders of the workspace cache that hold dependency data only, linked into a clean home: [path in the cache, path in the home]. A folder that is not a real directory is not linked. */
const DEPENDENCY_DATA: ReadonlyArray<readonly [string, string]> = [
  [join("cargo", "registry", "index"), join("cargo", "registry", "index")],
  [join("cargo", "registry", "cache"), join("cargo", "registry", "cache")],
  [join("cargo", "git", "db"), join("cargo", "git", "db")],
  [join("gradle", "caches", "modules-2"), join("gradle", "caches", "modules-2")],
];
/** Folders that must exist (empty) for the tool to start. */
const CLEAN_FOLDERS: readonly string[] = ["cargo", "gradle", "m2", "go-build", "uv-bin", "uv-python", "rustup", "home", "home/.config", "browsers", "browsers/playwright", "browsers/cypress", "browsers/puppeteer"];

/**
 * CLEAN-PROOF: names a proof command never inherits, whoever set them (the image's ENV, a layer, a file the checkout carries): flags and hooks that change what a JVM, Python, Node, Rust or the dynamic loader runs. A project's own `env`
 * (profile config, not agent-writable) may still set one, as it wins over every default (the unset skips a name the command sets). The proof environment is therefore an allow-list in effect: the image's fixed ENV, the variables
 * of `proofEnvironment`, the project's own `env`, and nothing else.
 */
export const PROOF_UNSET_ENVIRONMENT: readonly string[] = [
  "JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS", "JDK_JAVA_OPTIONS", "MAVEN_ARGS", "CLASSPATH",
  "PYTHONSTARTUP", "PYTHONPATH", "PYTHONHOME", "PYTHONINSPECT", "PYTHONWARNINGS",
  "NODE_OPTIONS", "NODE_PATH", "NODE_EXTRA_CA_CERTS",
  "RUSTFLAGS", "RUSTDOCFLAGS", "CARGO_ENCODED_RUSTFLAGS", "CARGO_BUILD_RUSTFLAGS", "CARGO_BUILD_TARGET_DIR", "CARGO_TARGET_DIR", "RUSTC_WRAPPER", "RUSTC_WORKSPACE_WRAPPER", "RUSTUP_TOOLCHAIN",
  "GOENV", "GOROOT", "GOWORK",
  "LD_PRELOAD", "LD_LIBRARY_PATH", "BASH_ENV", "ENV", "PERL5OPT", "RUBYOPT",
];

/** A proof command's browsers: the image's Chromium when it has one, the store's read-only folders otherwise; never a folder of the workspace. */
const IMAGE_CHROMIUM_PATHS: readonly string[] = ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"];

/**
 * The variables of a proof command that replace the home cache's (homeCacheEnvironment). `store`: the tool store's folder, or undefined on a machine without one (the Python and Rust folders are then empty folders of the clean home:
 * nothing is found there).
 */
export function proofEnvironment(rootPath: string, store: string | undefined, exists: (path: string) => boolean = existsSync): Record<string, string> {
  const home = proofHome(rootPath);
  const at = (name: string): string => join(home, name);
  // Playwright, Cypress and Puppeteer take their browsers from the store (read-only; filled only from the manifest) or from an empty folder of the clean home, never from `.agentx-cache` or `~/.cache`; nothing is downloaded.
  const browsers = (name: string): string => (store === undefined ? at(join("browsers", name)) : join(store, name));
  const imageChromium = IMAGE_CHROMIUM_PATHS.find((path) => exists(path));
  return {
    // A clean HOME and config folder: no `~/.npmrc`, `pip.conf`, `~/.gitconfig`, `~/.m2/settings.xml` or shell startup file of an earlier command. The proof home is deleted and made again before every command.
    HOME: at("home"),
    XDG_CONFIG_HOME: at(join("home", ".config")),
    PIP_CONFIG_FILE: "/dev/null",
    NPM_CONFIG_USERCONFIG: "/dev/null",
    NPM_CONFIG_GLOBALCONFIG: "/dev/null",
    // Build and test caches off: Gradle neither reuses a build cache nor keeps a daemon (and `init.d/rovara-proof.gradle`, written by prepareProofHome, forces `--rerun-tasks`), pytest keeps no `.pytest_cache`, Go does not answer from its test cache, Maven's build-cache extension is off.
    GRADLE_OPTS: "-Dorg.gradle.daemon=false -Dorg.gradle.caching=false -Dorg.gradle.vfs.watch=false",
    PYTEST_ADDOPTS: "-p no:cacheprovider",
    GOFLAGS: "-count=1",
    MAVEN_OPTS: `${homeCacheEnvironment(rootPath).MAVEN_OPTS ?? ""} -Dmaven.build.cache.enabled=false`.trim(),
    PLAYWRIGHT_BROWSERS_PATH: browsers("playwright"),
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
    CYPRESS_CACHE_FOLDER: browsers("cypress"),
    CYPRESS_INSTALL_BINARY: "0",
    PUPPETEER_CACHE_DIR: browsers("puppeteer"),
    PUPPETEER_SKIP_DOWNLOAD: "1",
    ...(imageChromium === undefined ? {} : { PUPPETEER_EXECUTABLE_PATH: imageChromium }),
    CARGO_HOME: at("cargo"),
    RUSTUP_HOME: store === undefined ? at("rustup") : join(store, "rustup"),
    RUSTUP_AUTO_INSTALL: "0",
    UV_PYTHON_INSTALL_DIR: store === undefined ? at("uv-python") : join(store, "uv-python"),
    UV_PYTHON_BIN_DIR: at("uv-bin"),
    UV_PYTHON_DOWNLOADS: "never",
    GOTOOLCHAIN: "local",
    GOCACHE: at("go-build"),
    GRADLE_USER_HOME: at("gradle"),
    MAVEN_USER_HOME: at("m2"),
  };
}

/** Deletes and makes again the clean homes of `rootPath`, with the dependency data linked in. Throws when it cannot: a proof command whose homes were not made does not start (proofRuntimeFor). */
export async function prepareProofHome(rootPath: string): Promise<void> {
  const cache = join(resolve(rootPath), SANDBOX_CACHE_DIRECTORY);
  const home = proofHome(rootPath);
  // A link at the name is removed as a link (rm never follows it); the folder is then made new, so a name someone raced into place makes `mkdir` fail instead of being used.
  await rm(home, { recursive: true, force: true });
  await mkdir(cache, { recursive: true });
  await mkdir(home);
  for (const folder of CLEAN_FOLDERS) await mkdir(join(home, folder));
  // The one file in Gradle's home is Rovara's own: tasks always run (never UP-TO-DATE or FROM-CACHE from earlier output) and the build cache is off, whatever the project's gradle.properties says.
  await mkdir(join(home, "gradle", "init.d"));
  await writeFile(join(home, "gradle", "init.d", GRADLE_INIT_FILE), GRADLE_INIT_SCRIPT, { flag: "wx", mode: 0o644 });
  for (const [from, to] of DEPENDENCY_DATA) {
    const found = await lstat(join(cache, from)).catch(() => undefined);
    if (found === undefined || !found.isDirectory()) continue;
    await mkdir(dirname(join(home, to)), { recursive: true });
    await symlink(join(cache, from), join(home, to));
  }
}

const GRADLE_INIT_FILE = "rovara-proof.gradle";
/** Groovy; applied to every build in this Gradle home. `setRerunTasks` is `--rerun-tasks`, `setBuildCacheEnabled(false)` is `--no-build-cache`. */
export const GRADLE_INIT_SCRIPT = "gradle.startParameter.setRerunTasks(true)\ngradle.startParameter.setBuildCacheEnabled(false)\n";

const NO_HOME_SENTENCE = "Rovara could not make this round's clean tool folders";

/** The repository folder holding `cwd`: the nearest folder from `cwd` up to `rootPath` that has a `.git`, or `cwd` itself when none does. */
function repositoryTop(rootPath: string, cwd: string): string {
  const root = resolve(rootPath);
  for (let folder = resolve(cwd); ; folder = dirname(folder)) {
    if (existsSync(join(folder, ".git"))) return folder;
    if (folder === root || dirname(folder) === folder || !folder.startsWith(root + sep)) return resolve(cwd);
  }
}

/**
 * R4: cargo reads a `.cargo/config.toml` (or `config`) in EVERY folder above the one it runs in, whatever CARGO_HOME is. A repository's own `.cargo/config.toml` is part of its commit and is allowed (it shows in the diff); one in a folder
 * ABOVE the repository, inside the workspace the agent writes, is not. Returns those files (paths relative to the workspace root). Empty when the repository is the workspace, or the round runs on a fresh checkout.
 */
export function cargoConfigsAboveRepository(rootPath: string, cwd: string): string[] {
  const root = resolve(rootPath);
  const found: string[] = [];
  for (let folder = dirname(repositoryTop(rootPath, cwd)); folder === root || folder.startsWith(root + sep); folder = dirname(folder)) {
    for (const name of ["config.toml", "config"]) if (existsSync(join(folder, ".cargo", name))) found.push(relative(root, join(folder, ".cargo", name)));
    if (folder === root) break;
  }
  return found;
}

const CARGO_LINE = /(^|[\s;&|(])(cargo|rustc|rustdoc|cargo-[a-z-]+)(\s|$)/u;

/** The runtime of a proof command in `cwd`: the clean homes made new, then the selector with the proof catalogue (image and store only). A home that cannot be made refuses the command; it never runs on the old one. A cargo command with a config above its repository in the workspace is refused too (R4). */
export async function proofRuntimeFor(rootPath: string, cwd: string, catalogue: Catalogue = machineCatalogue(true)): Promise<CommandRuntime> {
  try { await prepareProofHome(rootPath); } catch { return { pathPrefix: [], env: {}, refuse: () => NO_HOME_SENTENCE }; }
  const runtime = await runtimeFor(rootPath, cwd, catalogue);
  const stray = cargoConfigsAboveRepository(rootPath, cwd);
  if (stray.length === 0) return runtime;
  return { ...runtime, refuse: (line) => runtime.refuse?.(line) ?? (CARGO_LINE.test(line) ? `Rovara would not run cargo here: ${stray[0]!} sits above the repository and cargo would read it` : undefined) };
}

/** The tool store of this machine's environment for a proof command, or undefined (none set, or not a plain path). */
export function proofStoreRoot(environment: NodeJS.ProcessEnv = process.env): string | undefined {
  try { return toolStoreRoot(environment); } catch { return undefined; }
}

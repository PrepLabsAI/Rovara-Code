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
import { lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { CommandRuntime } from "./devcontainer.js";
import { SANDBOX_CACHE_DIRECTORY, homeCacheEnvironment } from "./home-cache.js";
import { machineCatalogue, programsOf, runtimeFor, type Catalogue } from "./runtime-select.js";
import { provideWrappers, refusal as wrapperRefusal, wrapperFoldersIn, type WrapperRefusal } from "./proof-wrappers.js";
import { toolStoreRoot } from "./tool-store.js";

/** The clean homes of proof commands: `<workspace>/.agentx-cache/proof-home`. Inside the sandbox's own cache folder so it is ignored, never committed, token-scanned and pruned like it (home-cache.ts). */
export const PROOF_HOME_DIRECTORY = "proof-home";
const proofHome = (rootPath: string): string => join(resolve(rootPath), SANDBOX_CACHE_DIRECTORY, PROOF_HOME_DIRECTORY);

/** The empty npm config files of the proof home (made by prepareProofHome): the user config and the global config are two files, never one name twice. */
export const NPM_USER_CONFIG_FILE = ".npmrc-user";
export const NPM_GLOBAL_CONFIG_FILE = ".npmrc-global";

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
    // Two DIFFERENT empty files: npm stops with `double-loading config ... as "global", previously loaded as "user"` before it reads package.json when both names point at one file (`/dev/null` for both did: npm 10.9.9 of Node 22.24.0 shown).
    NPM_CONFIG_USERCONFIG: at(NPM_USER_CONFIG_FILE),
    NPM_CONFIG_GLOBALCONFIG: at(NPM_GLOBAL_CONFIG_FILE),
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
  // The cache must be the workspace's own folder: a link the task put at `.agentx-cache` (to `/tmp`, say) would be followed by the worker here and by the sandbox there, to different folders, and the sandbox's is the task's.
  await mkdir(cache, { recursive: true });
  const found = await lstat(cache);
  if (found.isSymbolicLink() || !found.isDirectory() || await realpath(cache) !== join(await realpath(resolve(rootPath)), SANDBOX_CACHE_DIRECTORY)) throw new Error("the cache folder is not the workspace's own");
  // A link at the name is removed as a link (rm never follows it); the folder is then made new, so a name someone raced into place makes `mkdir` fail instead of being used.
  await rm(home, { recursive: true, force: true });
  await mkdir(home);
  for (const folder of CLEAN_FOLDERS) await mkdir(join(home, folder));
  // The one file in Gradle's home is Rovara's own: tasks always run (never UP-TO-DATE or FROM-CACHE from earlier output) and the build cache is off, whatever the project's gradle.properties says.
  await mkdir(join(home, "gradle", "init.d"));
  await writeFile(join(home, "gradle", "init.d", GRADLE_INIT_FILE), GRADLE_INIT_SCRIPT, { flag: "wx", mode: 0o644 });
  // And the one properties file: offline from the trusted data, no daemon (a daemon in a proof round is a second JVM and a registry of stopped ones; beta trial 4 stopped twice with only "Starting a Gradle Daemon" printed), whatever the project's own gradle.properties
  // says (the user home's file wins over the project's), alongside the GRADLE_OPTS that says the same for the client.
  await writeFile(join(home, "gradle", GRADLE_PROPERTIES_FILE), GRADLE_PROPERTIES, { flag: "wx", mode: 0o644 });
  // npm's user and global config: two empty, read-only files of the clean home, so no `.npmrc` of the image, the home or the workspace cache reaches a proof command, and npm still starts.
  for (const name of [NPM_USER_CONFIG_FILE, NPM_GLOBAL_CONFIG_FILE]) await writeFile(join(home, name), "", { flag: "wx", mode: 0o444 });
  for (const [from, to] of DEPENDENCY_DATA) {
    const found = await lstat(join(cache, from)).catch(() => undefined);
    if (found === undefined || !found.isDirectory()) continue;
    await mkdir(dirname(join(home, to)), { recursive: true });
    await symlink(join(cache, from), join(home, to));
  }
}

const GRADLE_INIT_FILE = "rovara-proof.gradle";
const GRADLE_PROPERTIES_FILE = "gradle.properties";
/**
 * `org.gradle.offline=true`: a check resolves from the trusted dependency data only (`modules-2`, prefetched with the network in a clean container: dependency-store.ts); a dependency that is not there fails at once with Gradle's "No cached version
 * available for offline mode" instead of waiting on a network the round does not have. The wrapper's own distribution is placed before the command starts (proof-wrappers.ts) and does not depend on it.
 */
export const GRADLE_PROPERTIES = "org.gradle.daemon=false\norg.gradle.vfs.watch=false\norg.gradle.caching=false\norg.gradle.offline=true\n";
/** Groovy; applied to every build in this Gradle home. `setRerunTasks` is `--rerun-tasks`, `setBuildCacheEnabled(false)` is `--no-build-cache`. */
export const GRADLE_INIT_SCRIPT = "gradle.startParameter.setRerunTasks(true)\ngradle.startParameter.setBuildCacheEnabled(false)\n";

const NO_HOME_SENTENCE = "Rovara could not make this round's clean tool folders";

/**
 * Files a build or test tool looks for in EVERY folder above where it runs (not only in the repository): cargo's config, go.work, pytest's ini files and conftest.py, Maven's `.mvn` (jvm.config, extensions), a Gradle settings
 * file, Yarn's rc file, a `node_modules`. One in a folder above the repository is outside the repository's change but can still swap the compiler, the test runner or what runs at all.
 */
const ABOVE_REPOSITORY_CONFIG: readonly string[] = [join(".cargo", "config.toml"), join(".cargo", "config"), "go.work", "pytest.ini", ".pytest.ini", "pyproject.toml", "tox.ini", "setup.cfg", "conftest.py", ".mvn", "settings.gradle", "settings.gradle.kts", ".yarnrc.yml", "node_modules"];

/**
 * The first of ABOVE_REPOSITORY_CONFIG found in a folder above the repository of `cwd` (the nearest folder with `.git`), up to and including the workspace root, or undefined. The repository's own files are in its diff and
 * stay. A name from the fixed table, never text of the workspace. Throws when it cannot look.
 */
export async function configAboveRepository(rootPath: string, cwd: string): Promise<string | undefined> {
  const root = await realpath(resolve(rootPath));
  let directory = await realpath(resolve(cwd));
  const from = relative(root, directory);
  if (isAbsolute(from) || from === ".." || from.startsWith("../")) return undefined;
  const chain: string[] = [directory];
  while (directory !== root) { directory = dirname(directory); chain.push(directory); }
  const exists = async (path: string): Promise<boolean> => (await lstat(path).catch((error: unknown) => { if ((error as { code?: unknown }).code === "ENOENT" || (error as { code?: unknown }).code === "ENOTDIR") return undefined; throw error; })) !== undefined;
  let repository = -1;
  for (let at = 0; at < chain.length && repository === -1; at += 1) if (await exists(join(chain[at]!, ".git"))) repository = at;
  for (const folder of repository === -1 ? [] : chain.slice(repository + 1)) {
    for (const name of ABOVE_REPOSITORY_CONFIG) if (await exists(join(folder, name))) return name;
  }
  return undefined;
}

/** The runtime of a proof command in `cwd`: the clean homes made new, then the selector with the proof catalogue (image and store only). A home that cannot be made refuses the command; it never runs on the old one. */
export async function proofRuntimeFor(rootPath: string, cwd: string, catalogue: Catalogue = machineCatalogue(true)): Promise<CommandRuntime> {
  try { await prepareProofHome(rootPath); } catch { return { pathPrefix: [], env: {}, refuse: () => NO_HOME_SENTENCE }; }
  // Every command, not only the tool's own: a `make test` runs cargo or pytest too.
  let above: string | undefined;
  try { above = await configAboveRepository(rootPath, cwd); } catch { return { pathPrefix: [], env: {}, refuse: () => NO_HOME_SENTENCE }; }
  if (above !== undefined) { const sentence = `Rovara found ${above} above the repository, outside its change, and does not prove with it`; return { pathPrefix: [], env: {}, refuse: () => sentence }; }
  const runtime = await runtimeFor(rootPath, cwd, catalogue);
  // The Gradle and Maven wrappers: their distribution placed in the clean homes, or their commands refused in words (proof-wrappers.ts).
  let wrappers: WrapperRefusal[];
  try {
    const env = proofEnvironment(rootPath, undefined);
    wrappers = await provideWrappers(await realpath(resolve(rootPath)), await realpath(resolve(cwd)), catalogue.store, { gradle: env.GRADLE_USER_HOME!, maven: env.MAVEN_USER_HOME! });
  } catch { wrappers = [wrapperRefusal({ tool: "gradle" }), wrapperRefusal({ tool: "maven" })]; }
  if (wrappers.length === 0) return runtime;
  return { ...runtime, refuse: (text) => runtime.refuse?.(text) ?? wrappers.find((wrapper) => programsOf(text).some((program) => wrapper.runs(program)))?.sentence };
}

/**
 * GET READY: what a check's `./gradlew` or `./mvnw` could not be given for this repository, in words (`needs Gradle 8.14.9; the download from downloads.gradle.org was blocked`). It does what a proof command does before it starts: for each wrapper
 * folder it provides the distribution the wrapper names (installing it into the tool store, which is also what makes the first check fast), into a clean home that is deleted again. A read that fails says nothing (best effort).
 */
export async function wrapperRefusalsIn(directory: string, catalogue: Catalogue = machineCatalogue(true)): Promise<string[]> {
  const sentences = new Set<string>();
  const scratch = await mkdtemp(join(tmpdir(), "rovara-wrappers-"));
  try {
    const root = await realpath(resolve(directory));
    let at = 0;
    for (const folder of await wrapperFoldersIn(root)) {
      at += 1;
      const homes = { gradle: join(scratch, `gradle-${String(at)}`), maven: join(scratch, `maven-${String(at)}`) };
      for (const refusal of await provideWrappers(root, folder, catalogue.store, homes).catch(() => [])) sentences.add(refusal.sentence);
    }
  } catch { /* nothing readable: nothing to say */ } finally { await rm(scratch, { recursive: true, force: true }).catch(() => undefined); }
  return [...sentences];
}

/** The tool store of this machine's environment for a proof command, or undefined (none set, or not a plain path). */
export function proofStoreRoot(environment: NodeJS.ProcessEnv = process.env): string | undefined {
  try { return toolStoreRoot(environment); } catch { return undefined; }
}

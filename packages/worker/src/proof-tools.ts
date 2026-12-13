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
import { lstat, mkdir, realpath, rm, symlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { CommandRuntime } from "./devcontainer.js";
import { SANDBOX_CACHE_DIRECTORY } from "./home-cache.js";
import { machineCatalogue, programsOf, runtimeFor, type Catalogue } from "./runtime-select.js";
import { provideWrappers, refusal as wrapperRefusal, type WrapperRefusal } from "./proof-wrappers.js";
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
const CLEAN_FOLDERS: readonly string[] = ["cargo", "gradle", "m2", "go-build", "uv-bin", "uv-python", "rustup", "home"];

/**
 * The variables of a proof command that replace the home cache's (homeCacheEnvironment). `store`: the tool store's folder, or undefined on a machine without one (the Python and Rust folders are then empty folders of the clean home:
 * nothing is found there).
 */
export function proofEnvironment(rootPath: string, store: string | undefined): Record<string, string> {
  const home = proofHome(rootPath);
  const at = (name: string): string => join(home, name);
  return {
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
    // The container's own HOME is the agent's in its working sandbox: `~/.npmrc` (script-shell), `~/.mavenrc` (sourced by mvn and mvnw), `~/.config/go/env` (GOFLAGS=-exec), pip.conf, git config. A proof command gets an empty one.
    HOME: at("home"),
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
  for (const [from, to] of DEPENDENCY_DATA) {
    const found = await lstat(join(cache, from)).catch(() => undefined);
    if (found === undefined || !found.isDirectory()) continue;
    await mkdir(dirname(join(home, to)), { recursive: true });
    await symlink(join(cache, from), join(home, to));
  }
}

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

/** The tool store of this machine's environment for a proof command, or undefined (none set, or not a plain path). */
export function proofStoreRoot(environment: NodeJS.ProcessEnv = process.env): string | undefined {
  try { return toolStoreRoot(environment); } catch { return undefined; }
}

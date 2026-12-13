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
import { lstat, mkdir, rm, symlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { CommandRuntime } from "./devcontainer.js";
import { SANDBOX_CACHE_DIRECTORY } from "./home-cache.js";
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
const CLEAN_FOLDERS: readonly string[] = ["cargo", "gradle", "m2", "go-build", "uv-bin", "uv-python", "rustup"];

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
  for (const [from, to] of DEPENDENCY_DATA) {
    const found = await lstat(join(cache, from)).catch(() => undefined);
    if (found === undefined || !found.isDirectory()) continue;
    await mkdir(dirname(join(home, to)), { recursive: true });
    await symlink(join(cache, from), join(home, to));
  }
}

const NO_HOME_SENTENCE = "Rovara could not make this round's clean tool folders";

/** The runtime of a proof command in `cwd`: the clean homes made new, then the selector with the proof catalogue (image and store only). A home that cannot be made refuses the command; it never runs on the old one. */
export async function proofRuntimeFor(rootPath: string, cwd: string, catalogue: Catalogue = machineCatalogue(true)): Promise<CommandRuntime> {
  try { await prepareProofHome(rootPath); } catch { return { pathPrefix: [], env: {}, refuse: () => NO_HOME_SENTENCE }; }
  return runtimeFor(rootPath, cwd, catalogue);
}

/** The tool store of this machine's environment for a proof command, or undefined (none set, or not a plain path). */
export function proofStoreRoot(environment: NodeJS.ProcessEnv = process.env): string | undefined {
  try { return toolStoreRoot(environment); } catch { return undefined; }
}

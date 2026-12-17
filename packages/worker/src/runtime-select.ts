// PR-5, the version picker: which tool versions a command in the task sandbox starts with. One selector for every command (the working sandbox, the Get ready run, the checks, the agent's shell, the executor and the
// sealed proof rounds all take `sandboxCommandOptions`, which holds `runtimeFor` from here). It generalises node-runtime.ts (Lane E, Node 24 per repo): from the command's cwd up to the workspace root, the NEAREST
// directory that has a hint for a tool decides that tool (a package in a monorepo may have its own). The files are read where the command runs (the workspace, or a sealed round's copy of the recorded commit) by
// `readVersions`, the scan's own reader (packages/environment/src/scan/versions.ts), except Node, whose range logic stays in env-detect/node-version.ts.
// Safety, unchanged: reads are small and bounded and never follow a link; nothing here runs or downloads anything; every PATH folder and every environment value comes from a fixed table below, never from repository
// text; no agent-writable folder is ever put on PATH. A file the task wrote can only choose between versions the image carries and the TOOL STORE holds (tool-store.ts: pinned, hash-checked, installed by the worker, mounted read-only).
// Two kinds of command (`Catalogue.proof`): the agent's own shell, setup and readiness, where a pinned Rust still comes from rustup into the workspace cache (agent-plantable; home-cache.ts), and a PROOF command (the checks and
// the sealed rounds, proof-tools.ts), which finds its tools only in the image and the store: a version in neither is refused in words, never replaced by something found in the workspace.
import { existsSync, readdirSync } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { CommandRuntime } from "./devcontainer.js";
import { readVersions } from "@agentx/environment";
import { SANDBOX_CACHE_DIRECTORY } from "./home-cache.js";
import { DEFAULT_NODE_MAJOR, detectNodeMajor } from "./env-detect/node-version.js";
import { chooseJava, DEFAULT_JAVA_MAJOR, JAVA_PROGRAMS } from "./runtime-java.js";
import { choosePython, IMAGE_PYTHON, isPythonProgram, OFFERED_PYTHON } from "./runtime-python.js";
import { chooseGo, DEFAULT_GO, isGoProgram } from "./runtime-go.js";
import { choosePhp, DEFAULT_PHP, PHP_PROGRAMS } from "./runtime-php.js";
import { bundlerOf, chooseRuby, DEFAULT_RUBY, RUBY_PROGRAMS } from "./runtime-ruby.js";
import { chooseDotnet, DEFAULT_DOTNET_MAJOR, DOTNET_PROGRAMS } from "./runtime-dotnet.js";
import { chooseRust, chooseStoredRust, isRustProgram, RUSTUP_BIN } from "./runtime-rust.js";
import { createStoreView, toolStoreRoot, type StoreView } from "./tool-store.js";
import { goStoreView } from "./tool-store-go.js";

/** Where the image keeps the Nodes that are not the default (environments/base/Dockerfile). Node 22 is the image's own and has no folder. */
export const NODE_24_BIN = "/opt/rovara/node/24/bin";
export const NODE_20_BIN = "/opt/rovara/node/20/bin";
const NODE_BINS: Readonly<Record<number, string>> = { 20: NODE_20_BIN, 24: NODE_24_BIN };

/** What the image carries, as paths. A test gives its own. */
export interface Catalogue {
  /** The PATH folder of a Node major that is not the default, or undefined (the default, or one this image does not carry). */
  nodeBin(major: number): string | undefined;
  /** The JDKs the machine carries: major -> JAVA_HOME. Only folders that hold a `bin/java` count, so a JDK the image does not have yet is simply not offered. */
  jdks(): Readonly<Record<number, string>>;
  /** The folder with rustup and its proxies, or undefined when the image has none. */
  rustupBin(): string | undefined;
  /** The PHP releases the image carries (P4): full version -> folder (`8.3.37` -> `/opt/mise/installs/php/8.3.37`), where the folder holds `bin/php`. Absent: none. */
  phps?(): Readonly<Record<string, string>>;
  /** The Ruby releases the image carries (P4): full version -> folder, where the folder holds `bin/ruby`. Absent: none. */
  rubies?(): Readonly<Record<string, string>>;
  /** The .NET SDK majors the image carries (P4): major -> folder (`10` -> `/opt/rovara/dotnet`), where the folder holds `dotnet`. Absent: none. */
  dotnets?(): Readonly<Record<number, string>>;
  /** The tool store (tool-store.ts), or undefined on a machine without one. */
  store?: StoreView | undefined;
  /** True for a proof command (the checks, the sealed rounds): tools only from the image and the store, nothing fetched into the workspace. */
  proof?: boolean;
}

/** The image's JDKs: Temurin 21 at /opt/rovara/java (the default; `JAVA_HOME` already names it), and 8, 11 and 17 at /opt/rovara/jdk/<major> when an image carries them (see the design: they are not baked while the image is at its size budget). */
const JDK_MAJORS = [8, 11, 17, 21] as const;
function imageJdks(): Readonly<Record<number, string>> {
  const found: Record<number, string> = {};
  for (const major of JDK_MAJORS) {
    const root = major === DEFAULT_JAVA_MAJOR ? "/opt/rovara/java" : `/opt/rovara/jdk/${String(major)}`;
    if (existsSync(`${root}/bin/java`)) found[major] = root;
  }
  return found;
}
/** The releases of one mise-layout tool the image carries: `<root>/<version>/<probe>` exists. A folder name that is not a plain version is not a release. */
function imageReleases(root: string, probe: string): Readonly<Record<string, string>> {
  const found: Record<string, string> = {};
  try {
    for (const name of readdirSync(root)) if (/^\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(name) && existsSync(`${root}/${name}/${probe}`)) found[name] = `${root}/${name}`;
  } catch { /* no such folder: the image does not carry the tool */ }
  return found;
}
/** Where the image keeps the .NET SDK it carries (environments/base/Dockerfile): the default major only. */
const IMAGE_DOTNET = "/opt/rovara/dotnet";
/** The store this machine's environment names, or undefined (none set, or not a plain path: then there is no store, and nothing is offered from it). */
function machineStore(): StoreView | undefined {
  try { const root = toolStoreRoot(); return root === undefined ? undefined : { ...createStoreView(root), ...goStoreView(root) }; } catch { return undefined; }
}
/** The catalogue of this machine: the image's tools, and the tool store when there is one. `proof`: for a check or a sealed round. */
export function machineCatalogue(proof = false): Catalogue {
  return {
    nodeBin: (major) => NODE_BINS[major], jdks: imageJdks, rustupBin: () => (existsSync(`${RUSTUP_BIN}/rustup`) ? RUSTUP_BIN : undefined), store: machineStore(), proof,
    phps: () => imageReleases("/opt/mise/installs/php", "bin/php"), rubies: () => imageReleases("/opt/mise/installs/ruby", "bin/ruby"),
    dotnets: () => (existsSync(`${IMAGE_DOTNET}/dotnet`) ? { [DEFAULT_DOTNET_MAJOR]: IMAGE_DOTNET } : {}),
  };
}

/** What a proof command ends with when its tool versions cannot be worked out: it is not started, rather than started with whatever is on the machine. */
const PROOF_UNKNOWN: { refuse: NonNullable<Decision["refuse"]> } = { refuse: { runs: () => true, sentence: "Rovara could not work out which tool versions this command needs" } };

/** The runtime a command gets, and what the run records as `toolchainUsed` (a tool with no hint in the repository is not listed: the default is not a claim). */
export interface SelectedRuntime extends CommandRuntime {
  used: Readonly<Record<string, string>>;
  /** The sentences of the refusals (`needs Go 1.27.5; Rovara offers Go 1.26.12`), for a reader that wants the words and not a command to judge. */
  refusals?: readonly string[];
}
const NOTHING: SelectedRuntime = { pathPrefix: [], env: {}, used: {} };

/** The first program of each simple command in a line (`cd x && ./mvnw -B test` gives `cd` and `mvnw`): after leading `NAME=value` words and `env`, `time`, `exec`, `nohup`, `sudo`. */
export function programsOf(text: string): string[] {
  const programs: string[] = [];
  for (const segment of text.split(/&&|\|\||[;|\n(){}`]/u)) {
    const words = segment.trim().split(/\s+/u).filter((word) => word !== "");
    let at = 0;
    while (at < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[at]!) || ["env", "time", "exec", "nohup", "sudo", "command"].includes(words[at]!))) at += 1;
    const first = words[at];
    if (first === undefined) continue;
    const program = first.replace(/^["']|["']$/gu, "").split("/").pop()!;
    programs.push(program);
    // `bash -c 'mvn test'`: the line inside is a command too.
    if (["sh", "bash", "zsh", "dash"].includes(program) && /^-[a-z]*c$/u.test(words[at + 1] ?? "")) programs.push(...programsOf(words.slice(at + 2).join(" ").replace(/^["']|["']$/gu, "")));
  }
  return programs;
}

/** One tool's decision for one directory: undefined when the directory has no hint for the tool (the walk goes on up). */
interface Decision {
  pathPrefix?: readonly string[];
  env?: Readonly<Record<string, string>>;
  used?: Readonly<Record<string, string>>;
  /** The tool's version cannot run here: a command that starts with one of these programs ends with this sentence instead of running (never a silent fallback to another version). */
  refuse?: { runs: (program: string) => boolean; sentence: string };
}
interface Chooser {
  tool: string;
  /** The files (relative to the directory) this tool reads. */
  files: readonly string[];
  /** File names that are not fixed (a .NET project file) and that this tool also reads; at most `PATTERN_FILES_MAX` of a directory are taken. */
  matches?: (name: string) => boolean;
  choose(reader: DirectoryReader, catalogue: Catalogue, workspaceRoot: string): Promise<Decision | undefined>;
}
/** The files of one directory that exist as regular files, read with limits. `readVersions` and `detectNodeMajor` take it as their reader. */
type DirectoryReader = { paths: readonly string[]; read: (path: string) => Promise<string | undefined> };

const HINT_MAX_BYTES = 256 * 1_024;
/** The most directories walked up from a command's cwd. */
const WALK_MAX = 64;
/** The most project files of one pattern read from one directory, and the most directory entries looked at to find them. */
const PATTERN_FILES_MAX = 8;
const DIRECTORY_ENTRIES_MAX = 2_000;

/** A regular file's text (never through a link), or undefined. */
async function readRegular(path: string): Promise<string | undefined> {
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size > HINT_MAX_BYTES) return undefined;
    const handle = await open(path, "r");
    try { return await handle.readFile("utf8"); } finally { await handle.close(); }
  } catch { return undefined; }
}

/** A regular file whose whole path is real (no link in any part of it, so a linked folder cannot lead a read out of the workspace). */
async function isRegular(path: string): Promise<boolean> {
  try { return (await lstat(path)).isFile() && (await realpath(path)) === path; } catch { return false; }
}

// ---- Node

const NODE_FILES = [".nvmrc", ".node-version", ".tool-versions", "package.json"] as const;
const nodeChooser: Chooser = {
  tool: "node",
  files: NODE_FILES,
  async choose(reader, catalogue) {
    const choice = await detectNodeMajor(reader);
    if (!choice.hinted) return undefined;
    const bin = choice.major === DEFAULT_NODE_MAJOR ? undefined : catalogue.nodeBin(choice.major);
    return { ...(bin === undefined ? {} : { pathPrefix: [bin] }), used: { node: String(choice.major) } };
  },
};

// ---- Java

const JAVA_FILES = [".java-version", ".sdkmanrc", ".tool-versions", "mise.toml", ".mise.toml", "pom.xml", "build.gradle", "build.gradle.kts", "gradle/wrapper/gradle-wrapper.properties"] as const;
const javaChooser: Chooser = {
  tool: "java",
  files: JAVA_FILES,
  async choose(reader, catalogue) {
    const jdks = catalogue.jdks();
    const store = catalogue.store;
    // What the machine can run: the image's JDKs and the tool store's (installed or installable from the manifest).
    const offered = [...new Set([...Object.keys(jdks).map(Number), ...(store?.offered("jdk").map(Number) ?? [])])].sort((a, b) => a - b);
    const choice = chooseJava(await readVersions({ ...reader, truncated: false }, "."), offered);
    if (choice === undefined) return undefined;
    const used = choice.used === undefined ? {} : { used: { java: choice.used } };
    if (choice.refusal !== undefined) return { ...used, refuse: { runs: (program) => JAVA_PROGRAMS.has(program), sentence: choice.refusal } };
    if (choice.major === undefined || choice.major === DEFAULT_JAVA_MAJOR) return used;
    let root = jdks[choice.major];
    if (root === undefined && store !== undefined) {
      // A store JDK: installed before the command starts, by this worker, from the pinned manifest; one that cannot be installed is refused, never replaced by another.
      const major = String(choice.major);
      const got = store.root("jdk", major) !== undefined ? { root: store.root("jdk", major)! } : await store.install("jdk", major);
      if ("failed" in got) return { used: { java: `needs ${major}` }, refuse: { runs: (program) => JAVA_PROGRAMS.has(program), sentence: `needs Java ${major}; ${got.failed}` } };
      root = got.root;
    }
    return { ...used, ...(root === undefined ? {} : { pathPrefix: [`${root}/bin`], env: { JAVA_HOME: root } }) };
  },
};

// ---- Python

const pythonChooser: Chooser = {
  tool: "python",
  files: [".python-version", ".tool-versions", "mise.toml", ".mise.toml"],
  async choose(reader, catalogue) {
    const store = catalogue.store;
    // A work command: uv fetches the build it needs into the workspace cache. A proof command: the image's Pythons and the tool store's only (uv is told never to download: proof-tools.ts).
    const offered = catalogue.proof === true ? [...new Set([...IMAGE_PYTHON, ...(store?.offered("python") ?? [])])].sort((a, b) => Number(a.split(".")[1]) - Number(b.split(".")[1])) : OFFERED_PYTHON;
    const choice = choosePython(await readVersions({ ...reader, truncated: false }, "."), offered);
    if (choice === undefined) return undefined;
    if (choice.refusal !== undefined) return { used: { python: choice.used }, refuse: { runs: isPythonProgram, sentence: choice.refusal } };
    if (catalogue.proof !== true || store === undefined || IMAGE_PYTHON.includes(choice.minor!)) return { used: { python: choice.used }, env: { UV_PYTHON: choice.minor! } };
    const got = store.root("python", choice.minor!) !== undefined ? { root: store.root("python", choice.minor!)! } : await store.install("python", choice.minor!);
    if ("failed" in got) return { used: { python: `needs ${choice.minor!}` }, refuse: { runs: isPythonProgram, sentence: `needs Python ${choice.minor!}; ${got.failed}` } };
    // The store's folder is first on PATH, so plain `python3` is the pinned Python here (not Debian's).
    return { used: { python: choice.minor! }, pathPrefix: [`${got.root}/bin`], env: { UV_PYTHON: choice.minor! } };
  },
};

// ---- Rust

const rustChooser: Chooser = {
  tool: "rust",
  files: ["rust-toolchain.toml", "rust-toolchain"],
  async choose(reader, catalogue, workspaceRoot) {
    if (catalogue.proof === true) return proofRust(await readVersions({ ...reader, truncated: false }, "."), catalogue);
    const rustup = catalogue.rustupBin();
    const choice = chooseRust(await readVersions({ ...reader, truncated: false }, "."), rustup !== undefined);
    if (choice === undefined) return undefined;
    if (choice.refusal !== undefined) return { used: { rust: choice.used }, refuse: { runs: isRustProgram, sentence: choice.refusal } };
    if (choice.image || rustup === undefined) return { used: { rust: choice.used } };
    // rustup keeps its toolchains in the workspace cache (the one place the sandbox may write; agent-plantable, see the header); only its own folder, which is the image's, is on PATH.
    return { used: { rust: choice.used }, pathPrefix: [rustup], env: { RUSTUP_HOME: join(workspaceRoot, SANDBOX_CACHE_DIRECTORY, "rustup") } };
  },
};

/** A proof command's Rust: the image's, or an installed (or installable) store version whose folder is first on PATH. No rustup, no RUSTUP_HOME of the workspace. */
async function proofRust(versions: Parameters<typeof chooseStoredRust>[0], catalogue: Catalogue): Promise<Decision | undefined> {
  const store = catalogue.store;
  const choice = chooseStoredRust(versions, store?.offered("rust") ?? []);
  if (choice === undefined) return undefined;
  const refuse = { runs: isRustProgram, sentence: choice.refusal ?? "" };
  if (choice.refusal !== undefined) return { used: { rust: choice.used }, refuse };
  if (choice.stored === undefined || store === undefined) return { used: { rust: choice.used } };
  const got = store.root("rust", choice.stored) !== undefined ? { root: store.root("rust", choice.stored)! } : await store.install("rust", choice.stored);
  if ("failed" in got) return { used: { rust: `needs ${choice.stored}` }, refuse: { ...refuse, sentence: `needs Rust ${choice.stored}; ${got.failed}` } };
  return { used: { rust: choice.used }, pathPrefix: [`${got.root}/bin`] };
}

// ---- Go

const goChooser: Chooser = {
  tool: "go",
  files: ["go.mod"],
  async choose(reader, catalogue) {
    const asked = chooseGo(await readVersions({ ...reader, truncated: false }, "."));
    if (asked === undefined) return undefined;
    const proof = catalogue.proof === true;
    // The image's Go satisfies go.mod (the `go` command is never asked to switch, so GOTOOLCHAIN is not touched).
    if (asked.used === DEFAULT_GO) return { used: { go: DEFAULT_GO } };
    // A Go newer than the image's. A proof command never lets `go` switch itself (GOTOOLCHAIN=local, proof-tools.ts): it gets the store's Go or a refusal in words. A work command (the agent's shell, setup, Get ready) on a machine without a
    // store, or whose install failed, is left as before: the `go` command fetches the toolchain itself when the command has the network, and the run records which Go that is.
    const got = await catalogue.store?.goToolchain?.(asked.used);
    if (got !== undefined && !("failed" in got)) return { used: { go: got.version }, pathPrefix: [`${got.root}/bin`], env: { GOTOOLCHAIN: "local" } };
    if (!proof) return { used: { go: asked.used } };
    const why = got === undefined ? `Rovara offers Go ${DEFAULT_GO}` : got.failed;
    return { used: { go: got === undefined ? asked.used : `needs ${asked.used}` }, refuse: { runs: isGoProgram, sentence: `needs Go ${asked.used}; ${why}` } };
  },
};

// ---- PHP, Ruby and .NET (P4). The image carries one of each (and the tool store more of Ruby and .NET); a release is chosen from the repository's own files (runtime-php.ts, runtime-ruby.ts, runtime-dotnet.ts), never from text a task wrote
// into a folder a proof command can reach: a PATH folder is the image's, or an installed store folder (hash-checked, read-only).

/** A store release of `tool` (`ruby` `3.3.14`, `dotnet` `8`): its folder when installed, else installed now by this worker from the pinned manifest, or why it could not be (the words after `needs Ruby 3.3; `). */
async function storeRoot(store: StoreView, tool: "ruby" | "dotnet", version: string): Promise<{ root: string } | { failed: string }> {
  const have = store.root(tool, version);
  return have !== undefined ? { root: have } : store.install(tool, version);
}

const PHP_FILES = [".php-version", ".tool-versions", "mise.toml", ".mise.toml", "composer.json"] as const;
const phpChooser: Chooser = {
  tool: "php",
  files: PHP_FILES,
  async choose(reader, catalogue) {
    const roots = catalogue.phps?.() ?? {};
    const choice = choosePhp(await readVersions({ ...reader, truncated: false }, "."), Object.keys(roots));
    if (choice === undefined) return undefined;
    if (choice.refusal !== undefined) return { used: { php: choice.used }, refuse: { runs: (program) => PHP_PROGRAMS.has(program), sentence: choice.refusal } };
    const root = roots[choice.version!];
    // The image's default PHP is on the ordinary PATH already; another carried release goes first.
    return choice.version === DEFAULT_PHP || root === undefined ? { used: { php: choice.used } } : { used: { php: choice.used }, pathPrefix: [`${root}/bin`] };
  },
};

const RUBY_FILES = [".ruby-version", ".tool-versions", "mise.toml", ".mise.toml", "Gemfile", "Gemfile.lock"] as const;
const rubyChooser: Chooser = {
  tool: "ruby",
  files: RUBY_FILES,
  async choose(reader, catalogue) {
    const store = catalogue.store;
    const image = catalogue.rubies?.() ?? {};
    const offered = [...new Set([...Object.keys(image), ...(store?.offered("ruby") ?? [])])];
    const versions = await readVersions({ ...reader, truncated: false }, ".");
    const choice = chooseRuby(versions, offered);
    if (choice === undefined) return undefined;
    if (choice.refusal !== undefined) return { used: { ruby: choice.used }, refuse: { runs: (program) => RUBY_PROGRAMS.has(program), sentence: choice.refusal } };
    // Bundler 2.3 and later reinstalls itself at the version a Gemfile.lock's BUNDLED WITH names before it runs anything; in a sealed round that is a download that cannot happen, and in the sandbox a write the image's read-only gem folder refuses. The
    // image's Bundler reads the lock as it is (the line is only a note), so the run is told to stay on it.
    const env = bundlerOf(versions) === undefined ? {} : { BUNDLE_VERSION: "system" };
    let root = image[choice.version!];
    if (root === undefined && store !== undefined) {
      const got = await storeRoot(store, "ruby", choice.version!);
      if ("failed" in got) return { used: { ruby: `needs ${choice.used}` }, refuse: { runs: (program) => RUBY_PROGRAMS.has(program), sentence: `needs Ruby ${choice.used}; ${got.failed}` } };
      root = got.root;
    }
    return { used: { ruby: choice.used }, ...(Object.keys(env).length === 0 ? {} : { env }), ...(choice.version === DEFAULT_RUBY || root === undefined ? {} : { pathPrefix: [`${root}/bin`] }) };
  },
};

const DOTNET_FILES = ["global.json", ".tool-versions", "mise.toml", ".mise.toml"] as const;
/** The project files of a folder's top that name a target framework (read by `readVersions`; at most 8). */
const DOTNET_PROJECT = /\.(?:cs|fs|vb)proj$/u;
const dotnetChooser: Chooser = {
  tool: "dotnet",
  files: DOTNET_FILES,
  matches: (name) => DOTNET_PROJECT.test(name),
  async choose(reader, catalogue) {
    const store = catalogue.store;
    const image = catalogue.dotnets?.() ?? {};
    const offered = [...new Set([...Object.keys(image).map(Number), ...(store?.offered("dotnet").map(Number) ?? [])])].sort((a, b) => a - b);
    const choice = chooseDotnet(await readVersions({ ...reader, truncated: false }, "."), offered);
    if (choice === undefined) return undefined;
    if (choice.refusal !== undefined) return { used: { dotnet: choice.used }, refuse: { runs: (program) => DOTNET_PROGRAMS.has(program), sentence: choice.refusal } };
    let root = image[choice.major!];
    if (root === undefined && store !== undefined) {
      const got = await storeRoot(store, "dotnet", String(choice.major));
      if ("failed" in got) return { used: { dotnet: `needs ${String(choice.major)}` }, refuse: { runs: (program) => DOTNET_PROGRAMS.has(program), sentence: `needs .NET ${String(choice.major)}; ${got.failed}` } };
      root = got.root;
    }
    const roll = choice.rollForward === true ? { DOTNET_ROLL_FORWARD: "Major" } : {};
    // The SDK's own folder is the PATH folder (the `dotnet` host sits at its top) and DOTNET_ROOT; the image's default needs neither (its link is on PATH and DOTNET_ROOT is the image's).
    if (choice.major === DEFAULT_DOTNET_MAJOR || root === undefined) return { used: { dotnet: choice.used }, ...(choice.rollForward === true ? { env: roll } : {}) };
    return { used: { dotnet: choice.used }, pathPrefix: [root], env: { DOTNET_ROOT: root, DOTNET_MULTILEVEL_LOOKUP: "0", ...roll } };
  },
};

const CHOOSERS: readonly Chooser[] = [nodeChooser, javaChooser, pythonChooser, rustChooser, goChooser, phpChooser, rubyChooser, dotnetChooser];

/** The files of one directory the undecided tools read: their named files, then (bounded, never through a link: `isRegular`) the directory's own entries a tool names by pattern (a .NET project's `*.csproj`). */
async function presentFilesOf(directory: string, undecided: readonly Chooser[]): Promise<string[]> {
  const present: string[] = [];
  for (const name of new Set(undecided.flatMap((chooser) => chooser.files))) if (await isRegular(join(directory, name))) present.push(name);
  const patterned = undecided.filter((chooser) => chooser.matches !== undefined);
  if (patterned.length === 0) return present;
  const names = (await readdir(directory).catch(() => [] as string[])).filter((name) => !present.includes(name)).sort().slice(0, DIRECTORY_ENTRIES_MAX);
  for (const chooser of patterned) present.push(...await patternFilesOf(directory, names, chooser));
  return present;
}

/** The entries one pattern names, at most `PATTERN_FILES_MAX`, regular files only. */
async function patternFilesOf(directory: string, names: readonly string[], chooser: Chooser): Promise<string[]> {
  const taken: string[] = [];
  for (const name of names) {
    if (taken.length >= PATTERN_FILES_MAX) break;
    if (chooser.matches!(name) && await isRegular(join(directory, name))) taken.push(name);
  }
  return taken;
}

/** The decisions of one directory, for the tools not yet decided. */
async function decideIn(directory: string, undecided: readonly Chooser[], catalogue: Catalogue, workspaceRoot: string): Promise<Map<Chooser, Decision>> {
  const present = await presentFilesOf(directory, undecided);
  const decided = new Map<Chooser, Decision>();
  if (present.length === 0) return decided;
  for (const chooser of undecided) {
    // Each tool sees only its own files: a `rust` line in .tool-versions must not stand in for the rust-toolchain file rustup actually reads.
    const own = present.filter((file) => chooser.files.includes(file) || chooser.matches?.(file) === true);
    if (own.length === 0) continue;
    const reader: DirectoryReader = { paths: own, read: (path) => (own.includes(path) ? readRegular(join(directory, path)) : Promise.resolve(undefined)) };
    const decision = await chooser.choose(reader, catalogue, workspaceRoot).catch(() => (catalogue.proof === true ? PROOF_UNKNOWN : undefined));
    if (decision !== undefined) decided.set(chooser, decision);
  }
  return decided;
}

/**
 * The runtime for a command run in `cwd` (absolute, under `rootPath`): the PATH folders to put FIRST and the environment variables to set, for the tools whose files ask for something other than the image's default.
 * Never throws: a command is never held up by this.
 */
export async function runtimeFor(rootPath: string, cwd: string, catalogue: Catalogue = machineCatalogue()): Promise<SelectedRuntime> {
  try {
    // Both through realpath: the sealed round hands the canonical root, the working sandbox the path as configured.
    const root = await realpath(resolve(rootPath));
    let directory = await realpath(resolve(cwd));
    const from = relative(root, directory);
    if (isAbsolute(from) || from === ".." || from.startsWith(`..${sep}`)) return NOTHING;
    let undecided: readonly Chooser[] = CHOOSERS;
    const pathPrefix: string[] = [];
    const env: Record<string, string> = {};
    const used: Record<string, string> = {};
    const refusals: Array<NonNullable<Decision["refuse"]>> = [];
    for (let step = 0; step < WALK_MAX && undecided.length > 0; step += 1) {
      const decided = await decideIn(directory, undecided, catalogue, resolve(rootPath));
      for (const [, decision] of decided) {
        pathPrefix.push(...(decision.pathPrefix ?? []));
        Object.assign(env, decision.env);
        Object.assign(used, decision.used);
        if (decision.refuse !== undefined) refusals.push(decision.refuse);
      }
      undecided = undecided.filter((chooser) => !decided.has(chooser));
      if (directory === root) break;
      directory = dirname(directory);
    }
    const refuse = (text: string): string | undefined => {
      const programs = programsOf(text);
      return refusals.find((refusal) => programs.some((program) => refusal.runs(program)))?.sentence;
    };
    return { pathPrefix, env, used, ...(refusals.length === 0 ? {} : { refuse, refusals: [...new Set(refusals.map((entry) => entry.sentence))] }) };
  } catch { /* a work command is never held up by this; a proof command that cannot be placed does not run */ }
  return catalogue.proof === true ? { ...NOTHING, refuse: () => PROOF_UNKNOWN.refuse.sentence } : NOTHING;
}

/** The tool versions the repository's top folder asks for (what the Get ready row records as `toolchainUsed`). Reads the same files the same way the commands do. */
export async function toolchainUsedIn(directory: string, catalogue: Catalogue = machineCatalogue()): Promise<Record<string, string>> {
  return { ...(await runtimeFor(directory, directory, catalogue)).used };
}

/**
 * What a PROOF command could not be given for this folder, in words (`needs Go 1.27.5; Rovara offers Go 1.26.12`): the same decision a check makes (the image's tools and the tool store only; GOTOOLCHAIN is `local`), asked of the folder without
 * starting anything. Get ready reads it so a repository whose checks could never run offline is never "ready" (beta trial 4: go.mod asked for Go 1.27.5, the image has 1.26.12, Get ready said READY and the proof round could not run a test). A JDK, Python or
 * Rust the store offers (and could install) is not a refusal and is not installed here; a Go release IS provided here (installed into the store, as a check would have it), so a Go that cannot be had reads with the real reason
 * (`needs Go 1.27.5; the download from go.dev was blocked`) and one that can be had reads as nothing to say.
 */
export async function toolchainRefusalsIn(directory: string, catalogue: Catalogue = machineCatalogue(true)): Promise<string[]> {
  return [...((await lookOnlyRuntime(directory, catalogue)).refusals ?? [])];
}

/**
 * `toolchainRefusalsIn` and, with it, the same decision asked of one command line at a time (`refuse`: the sentence that says why a proof check with this text could never run here, or undefined when it could). One look, so a Go that has to be
 * downloaded is asked for once. Get ready uses `refuse` to tell which of its checks passed only because the setup run had what a proof check does not (beta 2026-12-13: `go test` passed while go.mod needed a Go the checks cannot have).
 */
export async function toolchainLookIn(directory: string, catalogue: Catalogue = machineCatalogue(true)): Promise<{ refusals: string[]; refuse: (commandText: string) => string | undefined }> {
  const { refusals, refuse } = await lookOnlyRuntime(directory, catalogue);
  return { refusals: [...(refusals ?? [])], refuse: (commandText) => refuse?.(commandText) };
}

async function lookOnlyRuntime(directory: string, catalogue: Catalogue): Promise<SelectedRuntime> {
  const store = catalogue.store;
  const lookOnly: Catalogue = { ...catalogue, proof: true, ...(store === undefined ? {} : { store: { ...store, install: async () => ({ root: directory }) } }) };
  return runtimeFor(directory, directory, lookOnly);
}

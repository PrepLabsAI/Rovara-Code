// PR-5, the version picker: which tool versions a command in the task sandbox starts with. One selector for every command (the working sandbox, the Get ready run, the checks, the agent's shell, the executor and the
// sealed proof rounds all take `sandboxCommandOptions`, which holds `runtimeFor` from here). It generalises node-runtime.ts (Lane E, Node 24 per repo): from the command's cwd up to the workspace root, the NEAREST
// directory that has a hint for a tool decides that tool (a package in a monorepo may have its own). The files are read where the command runs (the workspace, or a sealed round's copy of the recorded commit) by
// `readVersions`, the scan's own reader (packages/environment/src/scan/versions.ts), except Node, whose range logic stays in env-detect/node-version.ts.
// Safety, unchanged: reads are small and bounded and never follow a link; nothing here runs or downloads anything; every PATH folder and every environment value comes from a fixed table below, never from repository
// text; no agent-writable folder is ever put on PATH. Node, Java and the image's own Rust: a file the task wrote can only choose between versions the image carries. A pinned Rust is the one exception in substance: rustup
// (an image folder) runs the toolchain it finds in RUSTUP_HOME, which is in the workspace cache, so that toolchain has the cache's trust (home-cache.ts: agent-plantable, like CARGO_HOME's config.toml, which can already
// replace rustc or the test runner for every Rust repository), not the image's. A trusted read-only toolchain store would lift it (design section 9).
import { existsSync } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { CommandRuntime } from "./devcontainer.js";
import { readVersions } from "@agentx/environment";
import { SANDBOX_CACHE_DIRECTORY } from "./home-cache.js";
import { DEFAULT_NODE_MAJOR, detectNodeMajor } from "./env-detect/node-version.js";
import { chooseJava, DEFAULT_JAVA_MAJOR, JAVA_PROGRAMS } from "./runtime-java.js";
import { choosePython, isPythonProgram } from "./runtime-python.js";
import { chooseGo } from "./runtime-go.js";
import { chooseRust, isRustProgram, RUSTUP_BIN } from "./runtime-rust.js";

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
export const IMAGE_CATALOGUE: Catalogue = { nodeBin: (major) => NODE_BINS[major], jdks: imageJdks, rustupBin: () => (existsSync(`${RUSTUP_BIN}/rustup`) ? RUSTUP_BIN : undefined) };

/** The runtime a command gets, and what the run records as `toolchainUsed` (a tool with no hint in the repository is not listed: the default is not a claim). */
export interface SelectedRuntime extends CommandRuntime {
  used: Readonly<Record<string, string>>;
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
  choose(reader: DirectoryReader, catalogue: Catalogue, workspaceRoot: string): Promise<Decision | undefined>;
}
/** The files of one directory that exist as regular files, read with limits. `readVersions` and `detectNodeMajor` take it as their reader. */
type DirectoryReader = { paths: readonly string[]; read: (path: string) => Promise<string | undefined> };

const HINT_MAX_BYTES = 256 * 1_024;
/** The most directories walked up from a command's cwd. */
const WALK_MAX = 64;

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
    const choice = chooseJava(await readVersions({ ...reader, truncated: false }, "."), Object.keys(jdks).map(Number).sort((a, b) => a - b));
    if (choice === undefined) return undefined;
    const used = choice.used === undefined ? {} : { used: { java: choice.used } };
    if (choice.refusal !== undefined) return { ...used, refuse: { runs: (program) => JAVA_PROGRAMS.has(program), sentence: choice.refusal } };
    const root = choice.major === undefined || choice.major === DEFAULT_JAVA_MAJOR ? undefined : jdks[choice.major];
    return { ...used, ...(root === undefined ? {} : { pathPrefix: [`${root}/bin`], env: { JAVA_HOME: root } }) };
  },
};

// ---- Python

const pythonChooser: Chooser = {
  tool: "python",
  files: [".python-version", ".tool-versions", "mise.toml", ".mise.toml"],
  async choose(reader) {
    const choice = choosePython(await readVersions({ ...reader, truncated: false }, "."));
    if (choice === undefined) return undefined;
    if (choice.refusal !== undefined) return { used: { python: choice.used }, refuse: { runs: isPythonProgram, sentence: choice.refusal } };
    return { used: { python: choice.used }, env: { UV_PYTHON: choice.minor! } };
  },
};

// ---- Rust

const rustChooser: Chooser = {
  tool: "rust",
  files: ["rust-toolchain.toml", "rust-toolchain"],
  async choose(reader, catalogue, workspaceRoot) {
    const rustup = catalogue.rustupBin();
    const choice = chooseRust(await readVersions({ ...reader, truncated: false }, "."), rustup !== undefined);
    if (choice === undefined) return undefined;
    if (choice.refusal !== undefined) return { used: { rust: choice.used }, refuse: { runs: isRustProgram, sentence: choice.refusal } };
    if (choice.image || rustup === undefined) return { used: { rust: choice.used } };
    // rustup keeps its toolchains in the workspace cache (the one place the sandbox may write; agent-plantable, see the header); only its own folder, which is the image's, is on PATH.
    return { used: { rust: choice.used }, pathPrefix: [rustup], env: { RUSTUP_HOME: join(workspaceRoot, SANDBOX_CACHE_DIRECTORY, "rustup") } };
  },
};

// ---- Go (nothing to select: the `go` command switches toolchains itself; this records which Go that is)

const goChooser: Chooser = {
  tool: "go",
  files: ["go.mod"],
  async choose(reader) {
    const choice = chooseGo(await readVersions({ ...reader, truncated: false }, "."));
    return choice === undefined ? undefined : { used: { go: choice.used } };
  },
};

const CHOOSERS: readonly Chooser[] = [nodeChooser, javaChooser, pythonChooser, rustChooser, goChooser];

/** The decisions of one directory, for the tools not yet decided. */
async function decideIn(directory: string, undecided: readonly Chooser[], catalogue: Catalogue, workspaceRoot: string): Promise<Map<Chooser, Decision>> {
  const wanted = [...new Set(undecided.flatMap((chooser) => chooser.files))];
  const present: string[] = [];
  for (const name of wanted) if (await isRegular(join(directory, name))) present.push(name);
  const decided = new Map<Chooser, Decision>();
  if (present.length === 0) return decided;
  for (const chooser of undecided) {
    // Each tool sees only its own files: a `rust` line in .tool-versions must not stand in for the rust-toolchain file rustup actually reads.
    const own = present.filter((file) => chooser.files.includes(file));
    if (own.length === 0) continue;
    const reader: DirectoryReader = { paths: own, read: (path) => (own.includes(path) ? readRegular(join(directory, path)) : Promise.resolve(undefined)) };
    const decision = await chooser.choose(reader, catalogue, workspaceRoot).catch(() => undefined);
    if (decision !== undefined) decided.set(chooser, decision);
  }
  return decided;
}

/**
 * The runtime for a command run in `cwd` (absolute, under `rootPath`): the PATH folders to put FIRST and the environment variables to set, for the tools whose files ask for something other than the image's default.
 * Never throws: a command is never held up by this.
 */
export async function runtimeFor(rootPath: string, cwd: string, catalogue: Catalogue = IMAGE_CATALOGUE): Promise<SelectedRuntime> {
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
    return { pathPrefix, env, used, ...(refusals.length === 0 ? {} : { refuse }) };
  } catch { /* a command is never held up by this */ }
  return NOTHING;
}

/** The tool versions the repository's top folder asks for (what the Get ready row records as `toolchainUsed`). Reads the same files the same way the commands do. */
export async function toolchainUsedIn(directory: string, catalogue: Catalogue = IMAGE_CATALOGUE): Promise<Record<string, string>> {
  return { ...(await runtimeFor(directory, directory, catalogue)).used };
}

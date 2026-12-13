// PR-5, the version picker: which tool versions a command in the task sandbox starts with. One selector for every command (the working sandbox, the Get ready run, the checks, the agent's shell, the executor and the
// sealed proof rounds all take `sandboxCommandOptions`, which holds `runtimeFor` from here). It generalises node-runtime.ts (Lane E, Node 24 per repo): from the command's cwd up to the workspace root, the NEAREST
// directory that has a hint for a tool decides that tool (a package in a monorepo may have its own). The files are read where the command runs (the workspace, or a sealed round's copy of the recorded commit) by
// `readVersions`, the scan's own reader (packages/environment/src/scan/versions.ts), except Node, whose range logic stays in env-detect/node-version.ts.
// Safety, unchanged: reads are small and bounded and never follow a link; nothing here runs or downloads anything; every PATH folder and every environment value comes from a fixed table below, never from repository
// text; no agent-writable folder is ever put on PATH (so a file the task wrote can only choose between versions the image carries).
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { CommandRuntime } from "./devcontainer.js";
import { DEFAULT_NODE_MAJOR, detectNodeMajor } from "./env-detect/node-version.js";

/** Where the image keeps the Nodes that are not the default (environments/base/Dockerfile). Node 22 is the image's own and has no folder. */
export const NODE_24_BIN = "/opt/rovara/node/24/bin";
export const NODE_20_BIN = "/opt/rovara/node/20/bin";
const NODE_BINS: Readonly<Record<number, string>> = { 20: NODE_20_BIN, 24: NODE_24_BIN };

/** What the image carries, as paths. A test gives its own. */
export interface Catalogue {
  /** The PATH folder of a Node major that is not the default, or undefined (the default, or one this image does not carry). */
  nodeBin(major: number): string | undefined;
}
export const IMAGE_CATALOGUE: Catalogue = { nodeBin: (major) => NODE_BINS[major] };

/** The runtime a command gets, and what the run records as `toolchainUsed` (a tool with no hint in the repository is not listed: the default is not a claim). */
export interface SelectedRuntime extends CommandRuntime {
  used: Readonly<Record<string, string>>;
}
const NOTHING: SelectedRuntime = { pathPrefix: [], env: {}, used: {} };

/** One tool's decision for one directory: undefined when the directory has no hint for the tool (the walk goes on up). */
interface Decision { pathPrefix?: readonly string[]; env?: Readonly<Record<string, string>>; used?: Readonly<Record<string, string>> }
interface Chooser {
  tool: string;
  /** The files (relative to the directory) this tool reads. */
  files: readonly string[];
  choose(reader: DirectoryReader, catalogue: Catalogue): Promise<Decision | undefined>;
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

async function isRegular(path: string): Promise<boolean> {
  try { return (await lstat(path)).isFile(); } catch { return false; }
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

const CHOOSERS: readonly Chooser[] = [nodeChooser];

/** The decisions of one directory, for the tools not yet decided. */
async function decideIn(directory: string, undecided: readonly Chooser[], catalogue: Catalogue): Promise<Map<Chooser, Decision>> {
  const wanted = [...new Set(undecided.flatMap((chooser) => chooser.files))];
  const present: string[] = [];
  for (const name of wanted) if (await isRegular(join(directory, name))) present.push(name);
  const decided = new Map<Chooser, Decision>();
  if (present.length === 0) return decided;
  const reader: DirectoryReader = { paths: present, read: (path) => (present.includes(path) ? readRegular(join(directory, path)) : Promise.resolve(undefined)) };
  for (const chooser of undecided) {
    if (!chooser.files.some((file) => present.includes(file))) continue;
    const decision = await chooser.choose(reader, catalogue).catch(() => undefined);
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
    for (let step = 0; step < WALK_MAX && undecided.length > 0; step += 1) {
      const decided = await decideIn(directory, undecided, catalogue);
      for (const [, decision] of decided) {
        pathPrefix.push(...(decision.pathPrefix ?? []));
        Object.assign(env, decision.env);
        Object.assign(used, decision.used);
      }
      undecided = undecided.filter((chooser) => !decided.has(chooser));
      if (directory === root) break;
      directory = dirname(directory);
    }
    return { pathPrefix, env, used };
  } catch { /* a command is never held up by this */ }
  return NOTHING;
}

/** The tool versions the repository's top folder asks for (what the Get ready row records as `toolchainUsed`). Reads the same files the same way the commands do. */
export async function toolchainUsedIn(directory: string, catalogue: Catalogue = IMAGE_CATALOGUE): Promise<Record<string, string>> {
  return { ...(await runtimeFor(directory, directory, catalogue)).used };
}

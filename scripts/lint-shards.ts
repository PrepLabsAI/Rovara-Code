// Lints the whole repository in shards, with the same eslint.config.js and so the same rules and the same files as `eslint .`.
//
// Why: with the type-aware rules, one eslint process over the whole repository builds a single TypeScript program over every file
// of tsconfig.lint.json and keeps it, plus the lint state of every file, in one heap. That needed more than 6 GB. Here each shard is
// its own eslint process over one group of directories, and gets its own, smaller TypeScript program: a tsconfig generated next to
// the others in node_modules/.cache/lint-shards/ that extends tsconfig.lint.json (so every compiler option is the same) and includes
// only that group's files. The program still follows imports out of the group for type information; it just does not hold the rest.
// eslint.config.js reads the program's path from the LINT_SHARD_PROJECT environment variable and, when it is not set (an editor, a
// plain `npx eslint file`), falls back to tsconfig.lint.json as before.
//
// The last shard is a catch-all: eslint's own ignore patterns leave out the directories the other shards name and it lints everything
// else, so a new directory is linted by it instead of being missed. tests/contract/lint-shards.test.ts proves, with eslint's own file
// enumeration, that the shards together lint exactly the files `eslint .` lints, each once, and that every shard's program contains them.
//
// Node runs this file directly, so only erasable syntax. Usage, from the repository root, after `tsc -b` (the packages import each other
// through their built declarations):
//   node scripts/lint-shards.ts [--list] [--only <shard>[,<shard>...] | --group <i>/<n>] [--jobs <n>] [--heap <MB>] [--timeout <seconds>]
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { availableParallelism, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The environment variable eslint.config.js reads the shard's TypeScript program from. */
export const PROJECT_ENV = "LINT_SHARD_PROJECT";
/** The heap cap of one shard's eslint process. The biggest shards peak at about 3.5 GB of memory in all; see docs/development.md. */
export const DEFAULT_HEAP_MB = 4096;
/** How long one shard's eslint may run before the command stops it and fails; the slowest shard takes under 30 seconds. */
export const DEFAULT_TIMEOUT_SECONDS = 600;
/** The name of the last shard, which lints everything the other shards do not name. */
export const REST = "rest";
/** Where the generated tsconfig files go: ignored by git, and inside the repository so TypeScript finds node_modules/@types from there. */
export const PROGRAM_DIRECTORY = "node_modules/.cache/lint-shards";

/**
 * The shards before the catch-all. A shard is a group of paths linted together, and a path is a directory ("packages/broker") or, to
 * split a big directory, a glob over the files directly in it ("tests/contract/a*.ts"; only `*` and `?`, which eslint, the ignore
 * patterns and a tsconfig `include` all read the same way). tests/contract and tests/unit are split by the first letter of the file name: the
 * biggest shard bounds the memory of the whole run, and one process over all of tests/contract peaked at 4.5 GB (all of tests/unit passed the 4 GB cap
 * of one shard). Anything in no group (a file in tests/contract or tests/unit that starts with a digit, a file in a folder of tests/unit that no shard names (the three there now are in tests-unit-folders; a big new one gets a shard of its own), a new directory, files
 * at the root) is linted by the last shard.
 */
export const SHARD_DIRECTORIES: readonly { name: string; directories: readonly string[]; heapMb?: number }[] = [
  { name: "tests-contract-a-d", directories: ["tests/contract/a*.ts", "tests/contract/b*.ts", "tests/contract/c*.ts", "tests/contract/d*.ts"], heapMb: 6144 },
  { name: "tests-contract-e-j", directories: ["tests/contract/e*.ts", "tests/contract/f*.ts", "tests/contract/fixtures", "tests/contract/g*.ts", "tests/contract/golden", "tests/contract/h*.ts", "tests/contract/i*.ts", "tests/contract/j*.ts"], heapMb: 6144 },
  { name: "tests-contract-l-p", directories: ["tests/contract/l*.ts", "tests/contract/m*.ts", "tests/contract/n*.ts", "tests/contract/o*.ts", "tests/contract/p*.ts"] },
  { name: "tests-contract-r-s", directories: ["tests/contract/r*.ts", "tests/contract/s*.ts"], heapMb: 6144 },
  // 2026-12-13 (eslint 10.17, typescript-eslint 8.75): tests-contract-t-z peaked past the 4 GB default, so it gets a bigger heap like the unit shards below.
  { name: "tests-contract-t-z", directories: ["tests/contract/t*.ts", "tests/contract/u*.ts", "tests/contract/v*.ts", "tests/contract/w*.ts"], heapMb: 6144 },
  // Batch 13: a-d-f outgrew the 4 GB heap on CI (the batch's new core-host, citation and wiki test files), so it is split in two.
  // Combined 1219: a-b-d-f ran out of the 4 GB heap on CI again. No one file is the cause (measured: a-b-d-f passed on mainline eb150af0d at 4 GB but not at 3.5 GB, and the batch's four new b* test files are 3% of its lines; the rest is the packages' own growth in the type graph every file pulls in). a and b each pass at 3.5 GB, and d-f at 3.5 GB, so the shard is split three ways, still by letter.
  { name: "tests-unit-a", directories: ["tests/unit/a*.ts"] },
  { name: "tests-unit-b", directories: ["tests/unit/b*.ts"] },
  { name: "tests-unit-d-f", directories: ["tests/unit/d*.ts", "tests/unit/f*.ts"] },
  // Code train 6: the browser-round core-* tests took tests-unit-c past the 4 GB default; one letter stays one shard (the alphabet rule), so it gets a bigger heap.
  { name: "tests-unit-c", directories: ["tests/unit/c*.ts"], heapMb: 6144 },
  { name: "tests-unit-e", directories: ["tests/unit/e*.ts"] },
  // #1478: the model gateway's ~140 tests/unit/model-gateway-* files took tests-unit-g-q past the 4 GB heap on CI, so m (232 files) is a shard of its own with a bigger heap.
  { name: "tests-unit-g-l", directories: ["tests/unit/g*.ts", "tests/unit/h*.ts", "tests/unit/i*.ts", "tests/unit/j*.ts", "tests/unit/k*.ts", "tests/unit/l*.ts"] },
  { name: "tests-unit-m", directories: ["tests/unit/m*.ts"], heapMb: 6144 },
  // Combined 1214c: the proof-rule, proven-rate and plan tests took tests-unit-n-q past the 4 GB heap on CI twice, so it gets a bigger heap like c, m, r-v and w-z.
  { name: "tests-unit-n-q", directories: ["tests/unit/n*.ts", "tests/unit/o*.ts", "tests/unit/p*.ts", "tests/unit/q*.ts"], heapMb: 6144 },
  { name: "tests-unit-r-v", directories: ["tests/unit/r*.ts", "tests/unit/s*.ts", "tests/unit/t*.ts", "tests/unit/u*.ts", "tests/unit/v*.ts"], heapMb: 6144 },
  // #1900: tests-unit-w-z ran out of the 4 GB heap on CI twice (the type graph behind the workflow-* tests grew), so it gets a bigger heap like c and m.
  { name: "tests-unit-w-z", directories: ["tests/unit/w*.ts", "tests/unit/x*.ts", "tests/unit/y*.ts", "tests/unit/z*.ts"], heapMb: 6144 },
  { name: "tests-unit-folders", directories: ["tests/unit/context-sources", "tests/unit/contracts", "tests/unit/cx-a", "tests/unit/intake", "tests/unit/knowledge", "tests/unit/knowledge-wiring", "tests/unit/lessons", "tests/unit/lessons-by-area", "tests/unit/proof", "tests/unit/support", "tests/unit/task-log"] },
  { name: "tests-integration", directories: ["tests/integration"] },
  { name: "tests-support", directories: ["tests/support"] },
  // 2026-12-30: broker ran out of the 4 GB heap on CI at its present size (it had passed the day before with the same sources), so it gets a bigger heap like the shards above.
  { name: "broker", directories: ["packages/broker"], heapMb: 6144 },
  { name: "cli", directories: ["packages/cli"] },
  { name: "worker", directories: ["packages/worker"] },
  { name: "verifier", directories: ["packages/verifier"] },
  { name: "contracts", directories: ["packages/contracts"] },
  { name: "small-packages", directories: ["packages/code-api", "packages/environment", "packages/gateway", "packages/gateway-client", "packages/mcp", "packages/model-gateway", "packages/model-runtime", "packages/orchestrator", "packages/slack-service", "packages/stacks", "packages/testing"] },
  { name: "infra-scripts", directories: ["infra", "scripts"] },
];

/**
 * About how long each shard's eslint takes on a CI runner with two at a time (seconds, run 51507369871, 2026-12-24). Only the balance of `--group` reads it: a shard
 * that is not here (a new one) counts as DEFAULT_SHARD_SECONDS and still gets a group, so an old number makes a group slower and never leaves a shard out.
 */
export const SHARD_SECONDS: Readonly<Record<string, number>> = {
  "tests-contract-a-d": 74, "tests-contract-e-j": 65, "tests-contract-l-p": 70, "tests-contract-r-s": 74, "tests-contract-t-z": 68,
  "tests-unit-a": 48, "tests-unit-b": 48, "tests-unit-c": 101, "tests-unit-d-f": 48, "tests-unit-e": 60, "tests-unit-g-l": 72, "tests-unit-m": 86,
  "tests-unit-n-q": 77, "tests-unit-r-v": 107, "tests-unit-w-z": 86, "tests-unit-folders": 58, "tests-integration": 65, "tests-support": 78,
  broker: 191, cli: 28, worker: 55, verifier: 33, contracts: 53, "small-packages": 48, "infra-scripts": 52, [REST]: 51,
};
export const DEFAULT_SHARD_SECONDS = 70;

export interface Shard {
  name: string;
  /** What eslint is given on the command line: the group's paths, or "." for the last shard. */
  targets: readonly string[];
  /** eslint ignore patterns (the last shard only): the directories the other shards lint. */
  ignore: readonly string[];
  /** The TypeScript program's include patterns, relative to the repository root. */
  include: readonly string[];
  /** The TypeScript program's exclude patterns, relative to the repository root, besides the ones tsconfig.lint.json has. */
  exclude: readonly string[];
  /** A larger heap for this shard than the run's --heap (never smaller): see shardHeapMb. */
  heapMb?: number;
}

const isGlob = (path: string): boolean => path.endsWith(".ts");
/** A path as a TypeScript `include`/`exclude` pattern and as an eslint ignore pattern: a directory means everything under it. */
const everything = (path: string): string => (isGlob(path) ? path : `${path}/**`);
const programPattern = (path: string): string => (isGlob(path) ? path : `${path}/**/*.ts`);

/** The shards, in the order they are started: the groups, then the catch-all. */
export function planShards(): Shard[] {
  const named = SHARD_DIRECTORIES.flatMap((group) => group.directories);
  return [
    ...SHARD_DIRECTORIES.map((group): Shard => ({
      name: group.name,
      targets: group.directories,
      ignore: [],
      include: group.directories.map(programPattern),
      exclude: [],
      ...(group.heapMb === undefined ? {} : { heapMb: group.heapMb }),
    })),
    { name: REST, targets: ["."], ignore: named.map(everything), include: ["**/*.ts"], exclude: named.map(everything) },
  ];
}

const shardSeconds = (shard: Shard): number => SHARD_SECONDS[shard.name] ?? DEFAULT_SHARD_SECONDS;

/**
 * The shards split into `count` groups of about the same run time, for CI jobs that lint side by side (`--group i/count`). Longest first, each shard goes to the group with
 * the least time so far, so every shard is in exactly one group whatever the list holds, and every run of the same checkout makes the same groups.
 */
export function groupShards(all: readonly Shard[], count: number): Shard[][] {
  const groups = Array.from({ length: count }, () => ({ seconds: 0, shards: [] as Shard[] }));
  for (const shard of [...all].sort((a, b) => shardSeconds(b) - shardSeconds(a))) {
    const lightest = groups.reduce((least, group) => (group.seconds < least.seconds ? group : least));
    lightest.shards.push(shard);
    lightest.seconds += shardSeconds(shard);
  }
  return groups.map((group) => group.shards);
}

/** `--group`'s value: "2/3" is the second of three groups. Undefined when it is not a group that exists. */
export function parseGroup(value: string | undefined): { index: number; count: number } | undefined {
  const match = /^([1-9]\d?)\/([1-9]\d?)$/.exec(value ?? "");
  if (match === null) return undefined;
  const [index, count] = [Number(match[1]), Number(match[2])];
  return index <= count && count <= planShards().length ? { index, count } : undefined;
}

/** A shard directory entry as a test: a directory means everything under it; a glob over the files directly in a folder ("tests/contract/a*.ts") takes `*` and `?`. */
function entryMatches(entry: string, file: string): boolean {
  if (!isGlob(entry)) return file.startsWith(`${entry}/`);
  const pattern = entry.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]");
  return new RegExp(`^${pattern}$`).test(file);
}

/**
 * The shards that hold these files (repository-relative, forward slashes), each aimed at only those files: the shard's own TypeScript program and rules, but eslint
 * is given the files, not the whole group. A file no named shard holds goes to the catch-all, as it does in a whole run. Used by `--files` for a pull request's lint.
 */
export function shardsForFiles(files: readonly string[]): Shard[] {
  const all = planShards();
  const named = all.filter((shard) => shard.name !== REST);
  const rest = all.find((shard) => shard.name === REST)!;
  const taken = new Set<string>();
  const selected: Shard[] = [];
  for (const shard of named) {
    const mine = files.filter((file) => shard.targets.some((entry) => entryMatches(entry, file)));
    mine.forEach((file) => taken.add(file));
    if (mine.length > 0) selected.push({ ...shard, targets: mine });
  }
  const others = files.filter((file) => !taken.has(file));
  if (others.length > 0) selected.push({ ...rest, targets: others });
  return selected;
}

/** The tsconfig of a shard's program. It extends tsconfig.lint.json and changes nothing but which files are in it. */
export function shardTsconfig(shard: Shard, root: string): object {
  const base = JSON.parse(readFileSync(join(root, "tsconfig.lint.json"), "utf8")) as { exclude?: string[] };
  // The paths of an `extends`-ed file's `include`/`exclude` are relative to that file, but ours are written elsewhere: make them absolute.
  const absolute = (pattern: string): string => `${root.replaceAll("\\", "/")}/${pattern}`;
  return {
    extends: resolve(root, "tsconfig.lint.json"),
    include: shard.include.map(absolute),
    exclude: [...(base.exclude ?? []), ...shard.exclude].map(absolute),
  };
}

/** Writes the shard's tsconfig and returns its path. */
export function writeShardTsconfig(shard: Shard, root: string): string {
  const directory = join(root, PROGRAM_DIRECTORY);
  mkdirSync(directory, { recursive: true });
  const file = join(directory, `${shard.name}.json`);
  // Written under a name of its own and renamed into place, so a second run in the same checkout never reads half a file.
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(shardTsconfig(shard, root), null, 2)}\n`);
  renameSync(temporary, file);
  return file;
}

/**
 * Node's arguments for one shard's eslint run. Only the heap cap, the ignore patterns and the targets differ between shards.
 * A glob that matches no file (every file of a letter was renamed) lints nothing instead of failing eslint with "No files matching
 * the pattern"; that cannot hide a file, because tests/contract/lint-shards.test.ts compares the shards' files with `eslint .`.
 */
/** The heap one shard's eslint gets: the run's --heap, or the shard's own larger heap. */
export function shardHeapMb(shard: Shard, heapMb: number): number {
  return Math.max(heapMb, shard.heapMb ?? 0);
}

export function eslintArguments(eslintBin: string, shard: Shard, heapMb: number): string[] {
  return [`--max-old-space-size=${shardHeapMb(shard, heapMb)}`, eslintBin, "--no-error-on-unmatched-pattern", ...shard.ignore.flatMap((pattern) => ["--ignore-pattern", pattern]), ...shard.targets];
}

/**
 * How many shards to run at once. A shard peaks near 3.5 GB, so two at a time fit a 16 GB runner (which has 4 cores) with room to spare,
 * and anything smaller runs them one at a time. More would only help on a machine that has nothing else to do, and a busy one can say
 * `--jobs 1`.
 */
export function defaultJobs(totalMemoryBytes: number, cores: number): number {
  return totalMemoryBytes >= 14 * 1024 ** 3 && cores >= 4 ? 2 : 1;
}

export interface Options { list: boolean; heapMb: number; timeoutSeconds?: number; jobs?: number; only?: ReadonlySet<string>; group?: { index: number; count: number }; eslintBin?: string; filesList?: string }

/** The options that take a whole number, and what each says when it gets anything else. */
const NUMBER_OPTIONS = {
  "--heap": { key: "heapMb", min: 512, max: Infinity, needs: "--heap needs a number of megabytes, at least 512" },
  "--jobs": { key: "jobs", min: 1, max: 8, needs: "--jobs needs a whole number from 1 to 8" },
  "--timeout": { key: "timeoutSeconds", min: 1, max: Infinity, needs: "--timeout needs a number of seconds, at least 1" },
} as const;

export function parseOptions(argv: readonly string[]): Options | string {
  const options: Options = { list: false, heapMb: DEFAULT_HEAP_MB };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "--list") options.list = true;
    else if (Object.hasOwn(NUMBER_OPTIONS, arg)) {
      const { key, min, max, needs } = NUMBER_OPTIONS[arg as keyof typeof NUMBER_OPTIONS];
      const value = Number(argv[++index]);
      if (!Number.isInteger(value) || value < min || value > max) return needs;
      options[key] = value;
    } else if (arg === "--only") {
      const value = argv[++index];
      if (value === undefined || value === "") return "--only needs a comma-separated list of shard names";
      options.only = new Set(value.split(","));
    } else if (arg === "--group") {
      const group = parseGroup(argv[++index]);
      if (group === undefined) return "--group needs <i>/<n>, the i-th of n groups of shards (1/3, 2/3, 3/3)";
      options.group = group;
    } else if (arg === "--files") {
      const value = argv[++index];
      if (value === undefined || value === "") return "--files needs the path of a file listing the changed paths, one per line";
      options.filesList = value;
    } else if (arg === "--eslint-bin") {
      const value = argv[++index];
      if (value === undefined || value === "") return "--eslint-bin needs a path";
      options.eslintBin = value;
    } else return `Unknown option ${arg}. Usage: node scripts/lint-shards.ts [--list] [--only <shard>[,<shard>...]] [--group <i>/<n>] [--jobs <n>] [--heap <MB>] [--timeout <seconds>] [--files <changed-paths list>]`;
  }
  if (options.group !== undefined && (options.only !== undefined || options.filesList !== undefined)) return "--group splits the whole lint: it does not go with --only or --files";
  return options;
}

export interface ShardResult {
  shard: Shard;
  /** The exit status; null when the process did not exit by itself (see `signal`, `error`). */
  status: number | null;
  signal?: NodeJS.Signals | null;
  error?: string;
  seconds: number;
  /** Everything the process printed, in order. */
  output: string;
}

/** The command's exit code: 0 only if at least one shard ran and every shard that ran exited 0. A crash or a missing result is a failure. */
export function exitCodeFor(results: readonly ShardResult[]): 0 | 1 {
  return results.length > 0 && results.every((result) => result.status === 0 && result.error === undefined) ? 0 : 1;
}

/**
 * Runs every shard, at most `jobs` at a time, and returns the results in the order of `shards`. A failing shard does not stop the
 * others: one run reports every problem. `report` is called as each shard finishes.
 */
export async function runShards(shards: readonly Shard[], jobs: number, run: (shard: Shard) => Promise<ShardResult>, report: (result: ShardResult) => void = () => undefined): Promise<ShardResult[]> {
  const results: ShardResult[] = new Array<ShardResult>(shards.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < shards.length) {
      const index = next++;
      const result = await run(shards[index]!);
      results[index] = result;
      report(result);
    }
  };
  await Promise.all(Array.from({ length: Math.min(jobs, shards.length) }, worker));
  return results;
}

function runEslint(root: string, eslintBin: string, heapMb: number, timeoutSeconds: number, shard: Shard): Promise<ShardResult> {
  const started = Date.now();
  const finish = (partial: Pick<ShardResult, "status" | "output"> & Partial<ShardResult>): ShardResult => ({ shard, seconds: (Date.now() - started) / 1000, ...partial });
  return new Promise((done) => {
    let output = "";
    let project: string;
    try { project = writeShardTsconfig(shard, root); } catch (error) { done(finish({ status: null, output, error: `could not write the shard's tsconfig: ${String(error)}` })); return; }
    // Only this variable differs between shards; eslint.config.js reads it. NODE_OPTIONS (a caller may set a larger heap) never loosens
    // the cap: Node takes the command-line flag over it.
    const child = spawn(process.execPath, eslintArguments(eslintBin, shard, heapMb), { cwd: root, env: { ...process.env, [PROJECT_ENV]: project }, stdio: ["ignore", "pipe", "pipe"] });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutSeconds * 1000);
    child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { output += chunk.toString(); });
    child.on("error", (error) => { clearTimeout(timer); done(finish({ status: null, output, error: String(error) })); });
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      done(finish(timedOut ? { status, signal, output, error: `timed out: eslint was stopped after ${timeoutSeconds} seconds (--timeout)` } : { status, signal, output }));
    });
  });
}

function describeResult(result: ShardResult): string {
  const ok = result.status === 0 && result.error === undefined;
  const lines = [`${ok ? "ok  " : "FAIL"} ${result.shard.name} (${result.seconds.toFixed(0)}s)`];
  if (result.output.trim() !== "") lines.push(result.output.trimEnd());
  if (result.signal !== undefined && result.signal !== null) {
    const hint = result.signal === "SIGABRT"
      ? " Node aborts when its heap is full: the cap is --max-old-space-size in eslintArguments (scripts/lint-shards.ts). If one shard needs more, split its directories in SHARD_DIRECTORIES."
      : result.signal === "SIGKILL" && result.error === undefined
        ? " The operating system may have run out of memory and killed it: try --jobs 1, or split the shard's directories in SHARD_DIRECTORIES."
        : "";
    lines.push(`eslint was stopped by ${result.signal}.${hint}`);
  }
  if (result.error !== undefined) lines.push(result.error);
  return lines.join("\n");
}

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2));
  if (typeof options === "string") { console.error(options); process.exitCode = 2; return; }
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const all = planShards();
  const unknown = [...(options.only ?? [])].filter((name) => !all.some((shard) => shard.name === name));
  if (unknown.length > 0) { console.error(`No such shard: ${unknown.join(", ")}. Shards: ${all.map((shard) => shard.name).join(", ")}`); process.exitCode = 2; return; }
  let selected = options.group === undefined ? all.filter((shard) => options.only === undefined || options.only.has(shard.name)) : groupShards(all, options.group.count)[options.group.index - 1]!;
  if (options.filesList !== undefined) {
    // A pull request's lint: only the changed TypeScript files that still exist, each in its own shard's program (see shardsForFiles).
    const listed = readFileSync(options.filesList, "utf8").split("\n").map((line) => line.trim()).filter((line) => /\.ts$/.test(line) && existsSync(join(root, line)));
    selected = shardsForFiles(listed).filter((shard) => options.only === undefined || options.only.has(shard.name));
    if (selected.length === 0) { console.log("No changed TypeScript file to lint."); return; }
  }
  if (options.list) { console.log(selected.map((shard) => `${shard.name}: ${shard.targets.join(" ")}${shard.ignore.length > 0 ? ` (leaving out ${shard.ignore.length} directories the other shards lint)` : ""}`).join("\n")); return; }

  const jobs = options.jobs ?? defaultJobs(totalmem(), availableParallelism());
  const eslintBin = options.eslintBin ?? join(root, "node_modules/eslint/bin/eslint.js");
  const started = Date.now();
  const results = await runShards(selected, jobs, (shard) => runEslint(root, eslintBin, options.heapMb, options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS, shard), (result) => { console.log(describeResult(result)); });
  const failed = results.filter((result) => result.status !== 0 || result.error !== undefined);
  console.log(`${results.length - failed.length} of ${results.length} lint shards passed in ${((Date.now() - started) / 1000).toFixed(0)}s (${jobs} at a time).`);
  if (failed.length > 0) console.error(`Failed: ${failed.map((result) => result.shard.name).join(", ")}`);
  process.exitCode = exitCodeFor(results);
}

// Usage: node scripts/lint-shards.ts [options], from the repository root, after tsc -b
if (process.argv[1]?.endsWith("lint-shards.ts")) await main();

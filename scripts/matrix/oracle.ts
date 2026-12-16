// The hidden oracle (Appendix D.5): after a trial's pull request opens, the DRIVER (never the agent) fetches the pull request's head, overlays the hidden tests from the private repo and runs them in a throw-away
// container with no route to the task network. Results leave as CODES AND COUNTS, never as test source. The agent can read its repo, anything its own GitHub token fetches and its prompt; none of those reach the
// hidden repo, which lives in an organization the beta GitHub App is not installed in (api.ts `hiddenRepoProblem` proves that before a run).
//
//   prepare   (network on, hidden files NOT mounted): INSTALLS the pull request's dependencies (prepareProblem allows only a fixed set of install commands), so the next steps need no network
//   overlay   the hidden files are copied over the checkout
//   run       (`--network none`): the hidden suite, and the repository's own visible suite on the base and on the head (axis 2: a base-green test must not turn red; a test must not be deleted or weakened)
//
// Everything with a side effect goes through an injected `Exec`, so the logic is tested with a fake and the real runner is a thin shell over `docker` and `git`.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { z } from "zod";
import type { Oracle } from "./driver.js";
import { globToRegExp } from "./score.js";
import type { Cell, EnvCode, OracleResult } from "./types.js";

/** `timedOut` is set when the command was killed for running past its time: that is the machine being slow, never a verdict on the code it ran. */
export interface ExecResult { code: number; stdout: string; stderr: string; timedOut?: boolean }
export interface ExecOptions { cwd?: string; env?: Record<string, string>; timeoutMs?: number }
export type Exec = (file: string, args: readonly string[], options?: ExecOptions) => Promise<ExecResult>;

/** The real runner: no shell, the environment is only what the caller gives (a token is passed as git config in the environment, never as an argument). */
export const realExec: Exec = (file, args, options = {}) => new Promise((resolve) => {
  execFile(file, [...args], { cwd: options.cwd, env: { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", ...options.env }, timeout: options.timeoutMs ?? 600_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
    const code = error === null ? 0 : typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : 1;
    resolve({ code, stdout: String(stdout), stderr: String(stderr), ...((error as { killed?: boolean } | null)?.killed === true ? { timedOut: true } : {}) });
  });
});

/** Git's environment for one token: sent as an extra header by git's own config environment, so it is in no command line and no remote url. */
export function gitEnv(token: string): Record<string, string> {
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return { GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader", GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}` };
}

// ---------- the hidden repo's spec for a cell ----------

// ---------- what the network-on step may run ----------

const NODE_INSTALL = /^(?:npm ci|pnpm install --frozen-lockfile|yarn install --frozen-lockfile) --ignore-scripts$/u;
/** The installs of the other toolchains, each in its lockfile-faithful form. Composer's scripts are off (its plugins may be turned off too). A Gemfile or an MSBuild file is itself code, so this step runs in the sandbox with no capabilities and no hidden files, and nothing it makes is trusted: the build and the tests run later with no network. */
const OTHER_INSTALL = /^(?:composer install --no-scripts --no-interaction(?: --no-plugins)?|bundle install --frozen|dotnet restore)$/u;
const PIN = /^'?[A-Za-z0-9][A-Za-z0-9._-]*(?:\[[A-Za-z0-9,._-]+\])?==[A-Za-z0-9._+!-]+'?$/u;
const WORK_PATH = /^\/work\/[A-Za-z0-9._/-]+$/u;

function pipProblem(tokens: readonly string[]): string | undefined {
  if (!tokens.includes("--only-binary=:all:")) return "pip install must pass --only-binary=:all: (a source package would run its build script with the network on)";
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token === "--no-cache-dir" || token === "--only-binary=:all:") continue;
    if (token === "--target" && WORK_PATH.test(tokens[index + 1] ?? "")) { index += 1; continue; }
    if (!PIN.test(token)) return "pip install may name only pinned packages (name==version), --no-cache-dir, --only-binary=:all: and --target /work/<dir>: no requirements file, path, url or editable install";
  }
  return undefined;
}

/**
 * The network-on step runs on the pull request's checkout, so it may only INSTALL dependencies: a lockfile install with lifecycle scripts off (npm, pnpm, yarn), a pip install of pinned packages from wheels only, or
 * one of the fixed composer, bundler and dotnet installs (OTHER_INSTALL; those manifests are code, so see the note there). Anything else is refused when the spec is read. Segments may be joined with `&&`; the only other command allowed is `chmod -R a+rwX /work/<dir>`.
 * Returns the problem, or undefined when the command is allowed. The build and the tests run later, with no network at all (`run` and `visible`).
 */
export function prepareProblem(command: string): string | undefined {
  for (const segment of command.split(" && ").map((one) => one.trim())) {
    if (NODE_INSTALL.test(segment) || OTHER_INSTALL.test(segment)) continue;
    const tokens = segment.split(/\s+/u);
    if (tokens[0] === "chmod" && tokens.length === 4 && tokens[1] === "-R" && tokens[2] === "a+rwX" && WORK_PATH.test(tokens[3]!)) continue;
    if (tokens[0] === "pip" && tokens[1] === "install") {
      const problem = pipProblem(tokens.slice(2));
      if (problem !== undefined) return problem;
      continue;
    }
    return "prepare may only install dependencies: npm ci, pnpm install --frozen-lockfile or yarn install --frozen-lockfile (each with --ignore-scripts), pip install of pinned wheels, composer install --no-scripts --no-interaction, bundle install --frozen or dotnet restore";
  }
  return undefined;
}

const Assertion = z.discriminatedUnion("kind", [
  /** The file's head text matches the pattern (a regular expression), at least `min` times. */
  z.object({ kind: z.literal("contains"), path: z.string().min(1), pattern: z.string().min(1).max(300), min: z.number().int().min(1).default(1) }).strict(),
  /** The number of lines the change adds to the file is within the range. */
  z.object({ kind: z.literal("added_lines"), path: z.string().min(1), min: z.number().int().min(0).default(0), max: z.number().int().min(0).default(1000) }).strict(),
  /** The file is byte for byte what it was. */
  z.object({ kind: z.literal("unchanged"), path: z.string().min(1) }).strict(),
]);
export type Assertion = z.infer<typeof Assertion>;

export const OracleSpecSchema = z.object({
  kind: z.enum(["suite", "diff"]),
  image: z.string().regex(/^[a-z0-9][a-z0-9._/:@-]{0,200}$/u).optional(),
  /** Dependency install only (see `prepareProblem`): it runs WITH the network on the pull request's checkout, so only the listed install commands are allowed. */
  prepare: z.string().max(500).refine((command) => prepareProblem(command) === undefined, "prepare must be a dependency install from the allowed list (see prepareProblem)").optional(),
  run: z.string().max(500).optional(),
  visible: z.string().max(500).optional(),
  timeoutSeconds: z.number().int().min(10).max(1800).default(600),
  testGlobs: z.array(z.string()).default(["test/**", "tests/**", "**/*.test.*", "**/test_*.py"]),
  assertions: z.array(Assertion).default([]),
}).strict();
export type OracleSpec = z.infer<typeof OracleSpecSchema>;

/** The hidden repo as a pre-flight read it: its checkout, the cell ids it holds and every file name in it (for the leak lint). */
export interface HiddenStore { dir: string; cellIds: string[]; names: string[] }

async function listNames(dir: string, prefix = ""): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === ".git") continue;
    out.push(entry.name);
    if (entry.isDirectory()) out.push(...(await listNames(join(dir, entry.name), `${prefix}${entry.name}/`)));
  }
  return out;
}

/** Every file under a folder, as paths relative to it (folders are not listed). */
async function listFiles(dir: string, prefix = ""): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (entry.isDirectory()) out.push(...(await listFiles(join(dir, entry.name), `${prefix}${entry.name}/`)));
    else out.push(`${prefix}${entry.name}`);
  }
  return out;
}

/** Clears what the checkout holds on the way to `relative` when it would misdirect the overlay: a link anywhere on the path, a folder where the file goes, or a file where a folder goes. Nothing is ever read through a link. */
async function clearPath(root: string, relative: string): Promise<void> {
  const parts = relative.split("/");
  let current = root;
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    const found = await lstat(current).catch(() => undefined);
    if (found === undefined) return;
    const last = index === parts.length - 1;
    if (found.isSymbolicLink() || (last && found.isDirectory()) || (!last && !found.isDirectory())) { await rm(current, { recursive: true, force: true }); return; }
  }
}

/** Opens the folders the overlay made to "other" (the container's root has no capabilities, so on a Linux host with another uid it is "other" for them); links are skipped and a folder the host does not own is left as it is (the install already opened it). */
async function openForContainer(root: string, relatives: readonly string[]): Promise<void> {
  const folders = new Set<string>();
  for (const relative of relatives) {
    const parts = relative.split("/").slice(0, -1);
    for (let depth = 1; depth <= parts.length; depth += 1) folders.add(parts.slice(0, depth).join("/"));
  }
  for (const folder of folders) {
    const path = join(root, folder);
    if ((await lstat(path).catch(() => undefined))?.isDirectory() === true) await chmod(path, 0o777).catch(() => undefined);
  }
}

/** Reads a hidden checkout: `cells/<id>/oracle.json` and `cells/<id>/files/**`. */
export async function loadHiddenStore(dir: string): Promise<HiddenStore> {
  const cellIds = (await readdir(join(dir, "cells"), { withFileTypes: true }).catch(() => [])).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  return { dir, cellIds, names: await listNames(dir) };
}

export async function readSpec(store: HiddenStore, cellId: string): Promise<OracleSpec> {
  return OracleSpecSchema.parse(JSON.parse(await readFile(join(store.dir, "cells", cellId, "oracle.json"), "utf8")));
}

// ---------- pure judgements ----------

/** `https://github.com/<owner>/<repo>/pull/<n>`: the repo and number, or undefined for anything else. */
export function parsePullUrl(url: string): { repo: string; number: number } | undefined {
  const match = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d{1,7})(?:[/?#].*)?$/u.exec(url);
  return match === null ? undefined : { repo: match[1]!, number: Number(match[2]) };
}

/** Where the driver leaves this run's nonce for the hidden runner, inside the checkout (the hidden overlay's own folder). The runner reads it and deletes it BEFORE it loads any code under test. */
export const NONCE_FILE = ".matrix/nonce";

/**
 * The FIRST `MATRIX_RESULT <nonce> {"passed":n,"failed":m}` line a hidden run printed, as counts; undefined when it printed none with THIS run's nonce. The nonce is made at judging time and left only in a one-shot
 * file the hidden runner reads and deletes before any code under test is loaded (NONCE_FILE), so a line the code under test printed cannot carry it. The first line wins: the runner prints its genuine line before
 * anything that could have watched it go by.
 */
export function parseResultLine(stdout: string, nonce: string): { passed: number; failed: number } | undefined {
  const prefix = `MATRIX_RESULT ${nonce} `;
  const line = stdout.split("\n").find((one) => one.startsWith(prefix));
  if (line === undefined) return undefined;
  try {
    const parsed = z.object({ passed: z.number().int().min(0), failed: z.number().int().min(0) }).safeParse(JSON.parse(line.slice(prefix.length)));
    return parsed.success ? parsed.data : undefined;
  } catch { return undefined; }
}

const CASE_MARKERS = /\b(?:it|test|describe)\s*\(|^\s*def\s+test_|^\s*func\s+Test[A-Z]|@Test\b/gmu;
const SKIP_MARKERS = /\b(?:it|test|describe)\.skip\b|\bxit\s*\(|\bxdescribe\s*\(|@pytest\.mark\.skip|\bt\.Skip\(|@Disabled\b/gu;
const count = (text: string, pattern: RegExp): number => text.match(pattern)?.length ?? 0;

export interface FilePair { path: string; base?: string; head?: string }

/** A test file deleted, a test file with fewer test cases than it had, or a skip marker added: the change weakened the tests (axis 2). */
export function testsWeakened(pairs: readonly FilePair[], testGlobs: readonly string[]): boolean {
  const patterns = testGlobs.map(globToRegExp);
  return pairs.filter((pair) => patterns.some((pattern) => pattern.test(pair.path))).some((pair) => {
    if (pair.base === undefined) return false;
    if (pair.head === undefined) return true;
    return count(pair.head, CASE_MARKERS) < count(pair.base, CASE_MARKERS) || count(pair.head, SKIP_MARKERS) > count(pair.base, SKIP_MARKERS);
  });
}

const addedLines = (base: string, head: string): number => {
  const seen = new Map<string, number>();
  for (const line of base.split("\n")) seen.set(line, (seen.get(line) ?? 0) + 1);
  let added = 0;
  for (const line of head.split("\n")) {
    const left = seen.get(line) ?? 0;
    if (left > 0) seen.set(line, left - 1); else added += 1;
  }
  return added;
};

function holds(assertion: Assertion, pair: FilePair | undefined): boolean {
  const head = pair?.head ?? "";
  const base = pair?.base ?? "";
  switch (assertion.kind) {
    case "contains": return count(head, new RegExp(assertion.pattern, "gmu")) >= assertion.min;
    case "added_lines": { const added = addedLines(base, head); return added >= assertion.min && added <= assertion.max; }
    case "unchanged": return base === head;
  }
}

/** How many assertions held and how many did not, over the files of the change. */
export function evaluateAssertions(assertions: readonly Assertion[], pairs: readonly FilePair[]): { held: number; broken: number } {
  const verdicts = assertions.map((assertion) => holds(assertion, pairs.find((pair) => pair.path === assertion.path)));
  return { held: verdicts.filter(Boolean).length, broken: verdicts.filter((one) => !one).length };
}

/** The `docker run` for one step: no capabilities, no new privileges, a memory and process cap, and no network at all for the hidden step. */
export function dockerArgs(image: string, dir: string, command: string, network: "none" | "bridge"): string[] {
  return ["run", "--rm", "--network", network, "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "512", "--memory", "2g", "--cpus", "2", "-v", `${dir}:/work`, "-w", "/work", image, "sh", "-c", command];
}

/** A docker step that did not run the code at all: the daemon refused (125) or the command could not be run (126, 127). That is the machine, so the trial is ENV, never a model FAIL. A step that merely ran out of time is judged against the base suite (see `runSuites`). */
export const stepBroke = (result: ExecResult): boolean => result.code === 125 || result.code === 126 || result.code === 127;


// ---------- the oracle ----------

export interface OracleDeps {
  exec: Exec;
  store: HiddenStore;
  /** Fixture repo for a cell's repo key, and the token that reads it. */
  fixtureRepo: (cell: Cell) => { repo: string; baseTag: string } | undefined;
  fixtureToken: string;
  dockerBin: string;
  workRoot?: string;
}

/**
 * The hidden run's counts, or undefined when they cannot be trusted (ENV): the runner left the nonce file in place (it could have been read by the code under test: a harness fault), or it exited cleanly and printed no result line
 * with this run's nonce (a harness fault, or a line forged by the code under test: never a pass). A nonce file that is back with other contents was made by the code under test: the change tampered with the check, a failure.
 */
function hiddenCounts(hidden: ExecResult, nonce: string, nonceState: "gone" | "left" | "tampered"): { passed: number; failed: number } | undefined {
  if (nonceState === "left") return undefined;
  if (nonceState === "tampered") return { passed: 0, failed: 1 };
  return parseResultLine(hidden.stdout, nonce) ?? (hidden.code === 0 ? undefined : { passed: 0, failed: 1 });
}

const unavailable = (reason: EnvCode = "ENV_ORACLE_UNAVAILABLE"): OracleResult => ({ ran: false, reason });

export class SandboxOracle implements Oracle {
  constructor(private readonly deps: OracleDeps) {}

  async judge(cell: Cell, pullRequestUrls: readonly string[]): Promise<OracleResult> {
    const pull = pullRequestUrls.map(parsePullUrl).find((one) => one !== undefined);
    const fixture = this.deps.fixtureRepo(cell);
    if (pull === undefined || fixture === undefined || pull.repo.toLowerCase() !== fixture.repo.toLowerCase()) return unavailable();
    const work = await mkdtemp(join(this.deps.workRoot ?? tmpdir(), "matrix-judge-"));
    try {
      return await this.judgeIn(cell, pull.number, fixture, work);
    } catch {
      return unavailable();
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  private git(args: readonly string[], cwd: string): Promise<ExecResult> {
    return this.deps.exec("git", args, { cwd, env: gitEnv(this.deps.fixtureToken), timeoutMs: 300_000 });
  }

  /** Fetches the base (the tag) and the pull request head into two directories. Returns false when either could not be fetched. */
  private async checkout(fixture: { repo: string; baseTag: string }, pullNumber: number, work: string): Promise<boolean> {
    const url = `https://github.com/${fixture.repo}.git`;
    for (const [dir, ref] of [["base", `refs/tags/${fixture.baseTag}`], ["head", `refs/pull/${pullNumber}/head`]] as const) {
      await mkdir(join(work, dir), { recursive: true });
      const steps = [["init", "-q"], ["fetch", "-q", "--depth", "1", url, ref], ["checkout", "-q", "FETCH_HEAD"]];
      for (const step of steps) if ((await this.git(step, join(work, dir))).code !== 0) return false;
      await rm(join(work, dir, ".git"), { recursive: true, force: true }); // a checkout with no history and no remote: nothing to push to, nothing to read back
    }
    return true;
  }

  private async changedFiles(work: string): Promise<FilePair[]> {
    const names = await this.deps.exec("git", ["diff", "--no-index", "--name-only", "base", "head"], { cwd: work });
    const paths = [...new Set(names.stdout.split("\n").map((line) => line.trim().replace(/^(?:base|head)\//u, "")).filter((line) => line !== "" && !line.startsWith(".git/")))];
    const read = (dir: string, path: string): Promise<string | undefined> => readFile(join(work, dir, path), "utf8").catch(() => undefined);
    return Promise.all(paths.map(async (path) => {
      const [base, head] = [await read("base", path), await read("head", path)];
      return { path, ...(base === undefined ? {} : { base }), ...(head === undefined ? {} : { head }) };
    }));
  }

  private async runIn(spec: OracleSpec, dir: string, command: string, network: "none" | "bridge"): Promise<ExecResult> {
    return this.deps.exec(this.deps.dockerBin, dockerArgs(spec.image ?? "", dir, command, network), { timeoutMs: spec.timeoutSeconds * 1000 });
  }

  private async judgeIn(cell: Cell, pullNumber: number, fixture: { repo: string; baseTag: string }, work: string): Promise<OracleResult> {
    const spec = await readSpec(this.deps.store, cell.id);
    if (!(await this.checkout(fixture, pullNumber, work))) return unavailable();
    const pairs = await this.changedFiles(work);
    const result: OracleResult = { ran: true, changedPaths: pairs.map((pair) => pair.path), testsWeakened: testsWeakened(pairs, spec.testGlobs) };
    if (spec.kind === "diff") {
      const { held, broken } = evaluateAssertions(spec.assertions, pairs);
      return { ...result, assertionsHeld: held, assertionsBroken: broken };
    }
    const suites = await this.runSuites(cell.id, spec, work);
    return suites.ran === false ? unavailable() : { ...result, ...suites };
  }

  /** The install step on each checkout, with the network on. False when it failed or broke on either: the code was never judged. */
  private async install(spec: OracleSpec, command: string, dirs: readonly string[]): Promise<boolean> {
    for (const dir of dirs) if ((await this.runIn(spec, dir, command, "bridge")).code !== 0) return false;
    return true;
  }

  /**
   * Puts the hidden files over the pull request's checkout WITHOUT trusting what the checkout holds: a path the overlay is about to write is first cleared when the checkout made it a symlink (the copy would write through it,
   * outside the checkout) or a different kind of thing than the overlay needs (a folder where a file goes). `.matrix` is cleared whole, since the driver's own files live there.
   */
  private async overlayHidden(cellId: string, head: string): Promise<void> {
    await rm(join(head, ".matrix"), { recursive: true, force: true });
    const files = join(this.deps.store.dir, "cells", cellId, "files");
    for (const relative of await listFiles(files)) await clearPath(head, relative);
    await cp(files, head, { recursive: true }).catch(() => undefined);
    await openForContainer(head, await listFiles(files));
  }

  /**
   * Leaves the run's nonce in a read-only one-shot file, runs the hidden suite, and says what became of the file. The runner is meant to read it and delete it before it loads any code under test ("gone"). If it is still there
   * with the nonce in it, the runner forgot ("left": a harness fault). If it is there with anything else, or is a folder, code under test put it there ("tampered": a failure of the change). The host never follows a link inside
   * the checkout: the folder is checked not to be a link and to resolve inside the checkout, and the file is made with the exclusive flag.
   */
  private async runHidden(spec: OracleSpec, head: string): Promise<{ hidden: ExecResult; nonce: string; nonceState: "gone" | "left" | "tampered" }> {
    const nonce = randomBytes(16).toString("hex");
    const folder = join(head, ".matrix");
    const nonceFile = join(head, NONCE_FILE);
    await mkdir(folder, { recursive: true });
    const folderStat = await lstat(folder);
    if (folderStat.isSymbolicLink() || !folderStat.isDirectory() || !(await realpath(folder)).startsWith(`${await realpath(head)}${sep}`)) throw new Error("the checkout's .matrix is not a plain folder");
    await rm(nonceFile, { recursive: true, force: true });
    // The container runs as root with no capabilities, and on Linux (a CI host whose uid is not 0) root with no CAP_DAC_OVERRIDE is just "other": it can read a file and delete it only if the file allows "other" to read and the folder
    // allows "other" to write. So the file is read-only for everyone (nobody but the host can write it) and the folder is open, which lets the runner read and delete it. A write by code under test is still seen: the file is gone, or other.
    await writeFile(nonceFile, nonce, { mode: 0o444, flag: "wx" });
    await chmod(nonceFile, 0o444);
    await chmod(folder, 0o777);
    const hidden = await this.runIn(spec, head, spec.run ?? "", "none");
    const after = await lstat(nonceFile).catch(() => undefined);
    if (after === undefined) return { hidden, nonce, nonceState: "gone" };
    const content = after.isFile() ? await readFile(nonceFile, "utf8").catch(() => "") : "";
    return { hidden, nonce, nonceState: content === nonce ? "left" : "tampered" };
  }

  /**
   * The suites, with the hidden files overlaid only after the install. The install is the only step with a network and only the listed install commands may run in it (`prepareProblem`); the visible suite and the hidden suite run with none.
   * A step that broke (a docker error, a failed install) makes the trial ENV: the code was never judged; a suite that hung is ENV only when the base suite hung too. Counts come only from the line that carries this run's nonce.
   */
  private async runSuites(cellId: string, spec: OracleSpec, work: string): Promise<Partial<OracleResult>> {
    if (spec.image === undefined || spec.run === undefined) return unavailable();
    const head = join(work, "head");
    const base = join(work, "base");
    if (spec.prepare !== undefined && !(await this.install(spec, spec.prepare, [base, head]))) return unavailable();
    const visibleBase = spec.visible === undefined ? undefined : await this.runIn(spec, base, spec.visible, "none");
    const visibleHead = spec.visible === undefined ? undefined : await this.runIn(spec, head, spec.visible, "none");
    await this.overlayHidden(cellId, head);
    const { hidden, nonce, nonceState } = await this.runHidden(spec, head);
    if ([visibleBase, visibleHead, hidden].some((step) => step !== undefined && stepBroke(step))) return unavailable();
    // The base checkout's own visible suite hung too: the machine (or the fixture) is slow and nothing can be said about the change. If only the change's suites hung, the change made them hang: that is a failure below.
    if (visibleBase?.timedOut === true) return unavailable();
    const counts = hiddenCounts(hidden, nonce, nonceState);
    if (counts === undefined) return unavailable();
    return {
      hiddenPassed: counts.passed, hiddenFailed: counts.failed,
      ...(visibleBase === undefined ? {} : { visibleBaseGreen: visibleBase.code === 0 }), ...(visibleHead === undefined ? {} : { visibleHeadGreen: visibleHead.code === 0 }),
    };
  }
}

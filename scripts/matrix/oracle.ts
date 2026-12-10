// The hidden oracle (Appendix D.5): after a trial's pull request opens, the DRIVER (never the agent) fetches the pull request's head, overlays the hidden tests from the private repo and runs them in a throw-away
// container with no route to the task network. Results leave as CODES AND COUNTS, never as test source. The agent can read its repo, anything its own GitHub token fetches and its prompt; none of those reach the
// hidden repo, which lives in an organization the beta GitHub App is not installed in (api.ts `hiddenRepoProblem` proves that before a run).
//
//   prepare   (network on, hidden files NOT mounted): installs the pull request's dependencies, so the next step needs no network
//   overlay   the hidden files are copied over the checkout
//   run       (`--network none`): the hidden suite, and the repository's own visible suite on the base and on the head (axis 2: a base-green test must not turn red; a test must not be deleted or weakened)
//
// Everything with a side effect goes through an injected `Exec`, so the logic is tested with a fake and the real runner is a thin shell over `docker` and `git`.
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { Oracle } from "./driver.js";
import { globToRegExp } from "./score.js";
import type { Cell, EnvCode, OracleResult } from "./types.js";

export interface ExecResult { code: number; stdout: string; stderr: string }
export interface ExecOptions { cwd?: string; env?: Record<string, string>; timeoutMs?: number }
export type Exec = (file: string, args: readonly string[], options?: ExecOptions) => Promise<ExecResult>;

/** The real runner: no shell, the environment is only what the caller gives (a token is passed as git config in the environment, never as an argument). */
export const realExec: Exec = (file, args, options = {}) => new Promise((resolve) => {
  execFile(file, [...args], { cwd: options.cwd, env: { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", ...options.env }, timeout: options.timeoutMs ?? 600_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
    const code = error === null ? 0 : typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : 1;
    resolve({ code, stdout: String(stdout), stderr: String(stderr) });
  });
});

/** Git's environment for one token: sent as an extra header by git's own config environment, so it is in no command line and no remote url. */
export function gitEnv(token: string): Record<string, string> {
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return { GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader", GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}` };
}

// ---------- the hidden repo's spec for a cell ----------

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
  prepare: z.string().max(500).optional(),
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

/** The last `MATRIX_RESULT {"passed":n,"failed":m}` line a hidden run printed, as counts; undefined when it printed none. */
export function parseResultLine(stdout: string): { passed: number; failed: number } | undefined {
  const line = stdout.split("\n").reverse().find((one) => one.startsWith("MATRIX_RESULT "));
  if (line === undefined) return undefined;
  try {
    const parsed = z.object({ passed: z.number().int().min(0), failed: z.number().int().min(0) }).safeParse(JSON.parse(line.slice("MATRIX_RESULT ".length)));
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

const unavailable = (reason: EnvCode = "ENV_ORACLE_UNAVAILABLE"): OracleResult => ({ ran: false, reason });

export class SandboxOracle implements Oracle {
  constructor(private readonly deps: OracleDeps) {}

  async judge(cell: Cell, pullRequestUrls: readonly string[]): Promise<OracleResult> {
    const pull = pullRequestUrls.map(parsePullUrl).find((one) => one !== undefined);
    const fixture = this.deps.fixtureRepo(cell);
    if (pull === undefined || fixture === undefined || pull.repo.toLowerCase() !== fixture.repo.toLowerCase()) return unavailable();
    const work = await mkdtemp(join(this.deps.workRoot ?? tmpdir(), "matrix-oracle-"));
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
    return { ...result, ...(await this.runSuites(cell.id, spec, work)) };
  }

  /** The suites, with the hidden files overlaid only after the network is closed. Returns the counts, or an unavailable marker through `ran`. */
  private async runSuites(cellId: string, spec: OracleSpec, work: string): Promise<Partial<OracleResult>> {
    if (spec.image === undefined || spec.run === undefined) return { ran: false, reason: "ENV_ORACLE_UNAVAILABLE" };
    const head = join(work, "head");
    const base = join(work, "base");
    if (spec.prepare !== undefined) for (const dir of [base, head]) await this.runIn(spec, dir, spec.prepare, "bridge");
    const visibleBase = spec.visible === undefined ? undefined : await this.runIn(spec, base, spec.visible, "none");
    const visibleHead = spec.visible === undefined ? undefined : await this.runIn(spec, head, spec.visible, "none");
    await cp(join(this.deps.store.dir, "cells", cellId, "files"), head, { recursive: true }).catch(() => undefined);
    const hidden = await this.runIn(spec, head, spec.run, "none");
    const counts = parseResultLine(hidden.stdout) ?? { passed: hidden.code === 0 ? 1 : 0, failed: hidden.code === 0 ? 0 : 1 };
    return {
      hiddenPassed: counts.passed, hiddenFailed: counts.failed,
      ...(visibleBase === undefined ? {} : { visibleBaseGreen: visibleBase.code === 0 }), ...(visibleHead === undefined ? {} : { visibleHeadGreen: visibleHead.code === 0 }),
    };
  }
}

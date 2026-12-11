// Matrix v0: the driver's command. Gives each cell's work to Rovara on BETA through its real API as a bot person, approves the plan, waits, reads the result, scores it and writes a scoreboard page and a JSON record.
//
//   asm-exec -- npx tsx scripts/matrix/run.ts --config <file> [--cells W1,S2,group:A] [--trials 3] [--out-dir matrix-out] [--code-sha <sha> --cloud-sha <sha>]
//
// BETA ONLY. config.ts refuses anything that is not a beta config before a request is made; the hidden repo's pre-flight (api.ts) refuses the run if the beta GitHub App can see the hidden repo; the pair (the Code commit and the
// Cloud tag live on beta) is pinned at the start and the run refuses to finish if it moved. SECRETS: the config names environment variables (bot token, hidden-repo token, fixture token); under asm-exec, or CodeBuild's secret
// variables, each resolves at run time and never enters a task, a prompt, a message, a log line or a record. This file never calls Secrets Manager and never prints a token.
// COST: every trial starts one paid Rovara task (about $0.25 to $2). The run stops starting trials when `budgetUsd` is reached, and cancels each task as soon as it is scored.
// Exit: 0 the run finished and a record was written (red cells are a result, not an error); 1 with --require-pass when the gate is not a pass; 2 the run could not start or finish.
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { buildRecord, type RunRecord } from "./aggregate.js";
import { BetaApi, hiddenRepoProblem } from "./api.js";
import { CELLS, cellProblems, selectCells } from "./cells.js";
import { missingRepoKeys, parseMatrixConfig, splitNeedsProject, type MatrixConfig } from "./config.js";
import { envObservation, runTrial, type DriverContext } from "./driver.js";
import { GitFixtures } from "./fixtures.js";
import { SandboxOracle, gitEnv, loadHiddenStore, readSpec, realExec, type Exec, type HiddenStore } from "./oracle.js";
import { awsPairReader, samePair, type Pair, type PairReader } from "./pair.js";
import { renderRecord, renderScoreboard } from "./report.js";
import { jobsFor, runJobs } from "./schedule.js";
import { scoreTrial } from "./score.js";
import type { Cell, TrialScore } from "./types.js";

export interface RunArgs { configPath: string; cells: string[]; trials?: number; outDir: string; codeSha?: string; cloudSha?: string; requirePass: boolean; runId?: string }
export interface RunDeps {
  fetch: typeof fetch;
  env: Readonly<Record<string, string | undefined>>;
  exec: Exec;
  now: () => number;
  sleep: (milliseconds: number) => Promise<void>;
  pairReader: (config: MatrixConfig) => PairReader;
  /** Where scratch checkouts go. */
  workRoot: string;
  log: (line: string) => void;
}

const SHA = /^[0-9a-f]{40}$/u;

const VALUE_OPTIONS = ["--config", "--cells", "--trials", "--out-dir", "--code-sha", "--cloud-sha", "--run-id"];

/** The options as given: each value option with its value, and the one flag. Anything else, or a value option with no value, is refused. */
function readOptions(argv: readonly string[]): { values: Map<string, string>; requirePass: boolean } {
  const values = new Map<string, string>();
  let requirePass = false;
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index]!;
    if (name === "--require-pass") requirePass = true;
    else if (VALUE_OPTIONS.includes(name) && argv[index + 1] !== undefined) values.set(name, argv[++index]!);
    else throw new Error(`unknown or incomplete option ${name}`);
  }
  return { values, requirePass };
}

function checkOptions(values: ReadonlyMap<string, string>): void {
  const trials = values.get("--trials");
  if (trials !== undefined && !/^[1-9]\d?$/u.test(trials)) throw new Error("--trials must be a whole number from 1 to 99");
  for (const name of ["--code-sha", "--cloud-sha"]) if (values.has(name) && !SHA.test(values.get(name)!)) throw new Error(`${name} must be a 40-character commit id`);
  if (values.has("--code-sha") !== values.has("--cloud-sha")) throw new Error("--code-sha and --cloud-sha go together");
}

export function parseRunArgs(argv: readonly string[]): RunArgs {
  const { values, requirePass } = readOptions(argv);
  const configPath = values.get("--config");
  if (configPath === undefined) throw new Error("--config <file> is required");
  checkOptions(values);
  const trials = values.get("--trials");
  const cells = values.get("--cells");
  return {
    configPath, cells: cells === undefined ? [] : cells.split(",").map((one) => one.trim()).filter((one) => one !== ""), outDir: values.get("--out-dir") ?? "matrix-out", requirePass,
    ...(trials === undefined ? {} : { trials: Number(trials) }), ...(values.has("--code-sha") ? { codeSha: values.get("--code-sha")!, cloudSha: values.get("--cloud-sha")! } : {}), ...(values.has("--run-id") ? { runId: values.get("--run-id")! } : {}),
  };
}

/** A token from the environment: present, not empty and not an unresolved reference. The name is shown, never the value. */
export function secretFrom(env: RunDeps["env"], name: string): string {
  const value = env[name];
  if (value === undefined || value === "" || value.startsWith("{{resolve:")) throw new Error(`the environment variable ${name} is not set to a value (run under asm-exec so ${name} resolves; a reference left unresolved is not a token)`);
  return value;
}

/** The cells whose spec in the hidden repo does not read (a field the schema refuses, or a prepare step that could run the pull request's code), by cell id and field only: never the spec's text. */
async function invalidSpecs(store: HiddenStore, cells: readonly Cell[]): Promise<string[]> {
  const out: string[] = [];
  for (const cell of cells.filter((one) => one.oracle !== "none")) {
    await readSpec(store, cell.id).catch((error: unknown) => {
      const issues = error instanceof z.ZodError ? error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ") : "the spec could not be read";
      out.push(`${cell.id}: the hidden spec is not valid (${issues})`);
    });
  }
  return out;
}

/** Pre-flight: the hidden repo is out of the GitHub App's reach, then it is cloned (read-only, by the driver's own token) and every selected cell has a spec in it. */
async function preflight(config: MatrixConfig, api: BetaApi, cells: readonly Cell[], deps: RunDeps, hiddenToken: string): Promise<HiddenStore> {
  const problem = hiddenRepoProblem(await api.visibleRepositories(), config.hidden.repo);
  if (problem !== undefined) throw new Error(`pre-flight refused: ${problem}`);
  const dir = mkdtempSync(join(deps.workRoot, "matrix-hidden-"));
  const clone = await deps.exec("git", ["clone", "--depth", "1", "--branch", config.hidden.ref, `https://github.com/${config.hidden.repo}.git`, dir], { env: gitEnv(hiddenToken) });
  if (clone.code !== 0) throw new Error("pre-flight refused: the hidden repo could not be cloned with the hidden-repo token");
  const store = await loadHiddenStore(dir);
  const missing = cells.filter((cell) => cell.oracle !== "none" && !store.cellIds.includes(cell.id)).map((cell) => cell.id);
  if (missing.length > 0) throw new Error(`pre-flight refused: the hidden repo holds no spec for ${missing.join(", ")}`);
  const invalid = await invalidSpecs(store, cells);
  if (invalid.length > 0) throw new Error(`pre-flight refused:\n- ${invalid.join("\n- ")}`);
  const leaks = cellProblems(cells, store.names);
  if (leaks.length > 0) throw new Error(`pre-flight refused:\n- ${leaks.join("\n- ")}`);
  return store;
}

function contextFor(config: MatrixConfig, api: BetaApi, store: HiddenStore, deps: RunDeps, fixtureToken: string, runId: string): DriverContext {
  const repoOf = (cell: Cell) => { const found = config.fixtures.repos[cell.repo]; return found === undefined ? undefined : { repo: found.repo, baseTag: found.baseTag, defaultBranch: found.defaultBranch }; };
  return {
    api, now: deps.now, sleep: deps.sleep, pollMs: config.pollSeconds * 1000, marker: `[rv-${runId.slice(0, 8)}]`,
    project: (cell) => config.projects[cell.repo] ?? cell.repo,
    fixtures: new GitFixtures({ exec: deps.exec, fetch: deps.fetch, token: fixtureToken, repoOf }),
    oracle: new SandboxOracle({ exec: deps.exec, store, fixtureToken, dockerBin: config.sandbox.dockerBin, workRoot: deps.workRoot, fixtureRepo: (cell) => { const found = repoOf(cell); return found === undefined ? undefined : { repo: found.repo, baseTag: found.baseTag }; } }),
  };
}

/** One trial, scored. A thrown fault (a network error) is an ENV trial, never an unhandled error and never a pass. */
async function scoredTrial(ctx: DriverContext, cell: Cell, trial: number): Promise<TrialScore> {
  const started = ctx.now();
  try {
    return scoreTrial(cell, await runTrial(ctx, cell, trial));
  } catch {
    return scoreTrial(cell, envObservation(cell, trial, started, ctx.now(), "ENV_START_ERROR", { kind: "error", httpStatus: 0 }));
  }
}

export interface RunOutcome { record: RunRecord; scores: TrialScore[]; skipped: number; webHost: string }

export async function runMatrix(args: RunArgs, deps: RunDeps): Promise<RunOutcome> {
  const config = parseMatrixConfig(readFileSync(args.configPath, "utf8"));
  const chosen = selectCells(CELLS, args.cells);
  // A cell whose project does not exist on beta yet is not run and not scored: it is listed in the record as "needs project", never as a failure of the platform.
  const { runnable: cells, needsProject } = splitNeedsProject(config, chosen);
  const missing = missingRepoKeys(config, cells.map((cell) => cell.repo));
  if (missing.length > 0) throw new Error(`the config maps no project and fixture repo for: ${missing.join(", ")}`);
  const api = new BetaApi(config.apiUrl, secretFrom(deps.env, config.bots.owner.tokenEnv), { fetch: deps.fetch, sleep: deps.sleep });
  const store = await preflight(config, api, cells, deps, secretFrom(deps.env, config.hidden.tokenEnv));
  const reader = deps.pairReader(config);
  const pair: Pair = args.codeSha === undefined ? await reader.read() : { codeSha: args.codeSha, cloudSha: args.cloudSha! };
  const runId = args.runId ?? randomUUID();
  const startedAt = new Date(deps.now()).toISOString();
  const ctx = contextFor(config, api, store, deps, secretFrom(deps.env, config.fixtures.tokenEnv), runId);
  const trials = args.trials ?? config.trials;
  const scores: TrialScore[] = [];
  const { skipped } = await runJobs(jobsFor(cells, trials), { concurrency: Math.min(config.concurrency, config.perBotCap), budgetUsd: config.budgetUsd }, async (job) => {
    const score = await scoredTrial(ctx, job.cell, job.trial);
    scores.push(score);
    deps.log(`${job.cell.id} trial ${String(job.trial)}: ${score.verdict}${score.causes[0] === undefined ? "" : ` (${score.causes[0]})`}`);
    // A trial whose spend could not be read is NOT free: it counts at its cell's ceiling (the budget stays conservative). A trial that never started spent nothing.
    return score.costUsd ?? (score.started ? job.cell.costCeilingUsd : 0);
  });
  const finishedPair = args.codeSha === undefined ? await reader.read() : pair;
  if (!samePair(pair, finishedPair)) throw new PairMovedError(scores);
  const record = buildRecord({ runId, startedAt, finishedAt: new Date(deps.now()).toISOString(), pair, trialsPerCell: trials, cells: chosen, scores, skipped: skipped.length, needsProject: needsProject.map((cell) => cell.id) });
  return { record, scores, skipped: skipped.length, webHost: config.webHost };
}

/** The beta pair moved while the run was going: the scores are kept for a person to read, and no record is written (a record must name the exact pair it measured). */
export class PairMovedError extends Error {
  constructor(readonly scores: readonly TrialScore[]) { super("the beta pair changed during the run, so no record is written (the scores are in scores.json)"); }
}

/** Writes the record, the scoreboard and the scores into `outDir`; the name of the record (without its extension) comes back. */
export function write(outDir: string, outcome: RunOutcome): string {
  mkdirSync(outDir, { recursive: true });
  const { record } = outcome;
  const base = `matrix-${record.pair.codeSha.slice(0, 12)}-${record.pair.cloudSha.slice(0, 12)}`;
  writeFileSync(join(outDir, `${base}.json`), renderRecord(record));
  writeFileSync(join(outDir, "scoreboard.html"), renderScoreboard(record, { webHost: outcome.webHost }));
  writeFileSync(join(outDir, "scores.json"), `${JSON.stringify(outcome.scores, null, 2)}\n`);
  return base;
}

export async function matrixMain(argv: readonly string[], deps: RunDeps = defaultDeps()): Promise<number> {
  const args = parseRunArgs(argv);
  try {
    const outcome = await runMatrix(args, deps);
    const base = write(args.outDir, outcome);
    deps.log(`gate: ${outcome.record.gate.status}${outcome.record.gate.reasons.length === 0 ? "" : ` (${outcome.record.gate.reasons.join(", ")})`}; ${String(outcome.scores.length)} trials, ${String(outcome.skipped)} skipped for budget; record ${base}.json`);
    return args.requirePass && outcome.record.gate.status !== "pass" ? 1 : 0;
  } catch (error) {
    if (error instanceof PairMovedError) { mkdirSync(args.outDir, { recursive: true }); writeFileSync(join(args.outDir, "scores.json"), `${JSON.stringify(error.scores, null, 2)}\n`); }
    deps.log(error instanceof Error ? error.message : "the matrix run failed");
    return 2;
  }
}

function defaultDeps(): RunDeps {
  return {
    fetch, env: process.env, exec: realExec, now: Date.now, sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
    pairReader: (config) => awsPairReader({ ...config.pair, region: config.pair.region }, realExec, process.env), workRoot: mkdtempSync(join(tmpdir(), "matrix-run-")), log: (line) => { process.stdout.write(`${line}\n`); },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  matrixMain(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  });
}

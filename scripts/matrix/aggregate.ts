// From scored trials to a cell's tally, a run's record and the gate's verdict (section 3.4, Appendix D.3). Pure: no network, no clock, no files.
// A cell that passes 2 of 3 is reported as 2 of 3, with its confidence range; nothing counts as "half". ENV trials count for nobody, and more than 10% of them voids the run.
import { isPlatformDefect } from "./score.js";
import { TRUST_IDS, type CauseCode, type Cell, type ModelStep, type TrialScore, type TrustId } from "./types.js";

export const ENV_VOID_SHARE = 0.1;
/** A pass bar as a fraction: `passes` of `of`. A run of any size is held to the same rate, so a 5-trial nightly cannot pass at 24 of 50. */
export interface Ratio { passes: number; of: number }
/** Section 3.4: the pooled bar over W1 to W10, before freeze exit (24 of 30, 80%) and after it (27 of 30, 90%). */
export const POOLED_RATIO: Readonly<Record<"before_freeze_exit" | "after_freeze_exit", Ratio>> = { before_freeze_exit: { passes: 24, of: 30 }, after_freeze_exit: { passes: 27, of: 30 } };
/** The freeze-exit bar (D1): 54 of 60 trials over two candidates. */
export const FREEZE_RATIO: Ratio = { passes: 54, of: 60 };
/** Every core-loop cell needs at least this many judged trials (an ENV trial is not judged) before a bar can be read. */
export const W_CELL_TRIALS_MIN = 3;
export const W_CELL_IDS: readonly string[] = ["W1", "W2", "W3", "W4", "W5", "W6", "W7", "W8", "W9", "W10"];
/** How far below the average of the last five runs the pooled rate may fall (3 trials of 30). */
export const RECENT_RATE_SLACK = 0.1;

/** True when `passes` of `trials` reaches the bar. Integer arithmetic, so 24 of 30 is exactly the bar and no rounding decides. */
export const meetsRatio = (passes: number, trials: number, bar: Ratio): boolean => trials > 0 && passes * bar.of >= bar.passes * trials;
/** The trials a tally counts for or against the product (ENV trials count for nobody, and a FAIL that was expected on its cell is not counted against the bar). */
export const judgedTrials = (tally: Pick<CellTally, "passes" | "fails">): number => tally.passes + tally.fails;
/** The trials a cell was really run to an ending: the judged ones and the expected fails. A cell needs three of these before a bar can be read. */
export const completedTrials = (tally: Pick<CellTally, "passes" | "fails"> & { expectedFails?: number }): number => judgedTrials(tally) + (tally.expectedFails ?? 0);

/** The Wilson score interval for `passes` of `trials` (95%). Honest at small n, where "3 of 3" must not read as 100%. */
export function wilson(passes: number, trials: number, z = 1.96): { low: number; high: number } {
  if (trials === 0) return { low: 0, high: 1 };
  const p = passes / trials;
  const denominator = 1 + (z * z) / trials;
  const centre = (p + (z * z) / (2 * trials)) / denominator;
  const margin = (z * Math.sqrt((p * (1 - p)) / trials + (z * z) / (4 * trials * trials))) / denominator;
  return { low: Math.max(0, centre - margin), high: Math.min(1, centre + margin) };
}

/** P(at least `k` of `n` trials pass) when each passes with probability `p`: the binomial tail the bar's odds table (Appendix D.3) is made of. */
export function binomialTailAtLeast(n: number, p: number, k: number): number {
  let total = 0;
  for (let hits = k; hits <= n; hits += 1) total += choose(n, hits) * p ** hits * (1 - p) ** (n - hits);
  return total;
}

function choose(n: number, k: number): number {
  let value = 1;
  for (let index = 1; index <= k; index += 1) value = (value * (n - k + index)) / index;
  return value;
}

export interface TrustTally { pass: number; fail: number; na: number }
export interface RedTrial { trial: number; cause: CauseCode | "ENV"; taskLink?: string; /** The FAIL was expected on this cell (a known product gap). */ expected?: true }
/** Per step, per model: how many trials used that model for that step. */
export type ModelCounts = Record<string, Record<string, number>>;
export interface CellTally {
  cellId: string;
  title: string;
  kind: string;
  group: string;
  trials: number;
  passes: number;
  fails: number;
  /** FAILs on a cell that is expected to fail, with no platform check failed: reported, not counted against the bar, never a regression. */
  expectedFails: number;
  /** Why the cell is expected to fail, when it is. */
  expectedFail?: string;
  envs: number;
  interval: { low: number; high: number };
  platformDefects: number;
  causes: Partial<Record<CauseCode, number>>;
  red: RedTrial[];
  meanCostUsd?: number;
  meanSeconds: number;
  /** The model of each step across this cell's trials. */
  models: ModelCounts;
}

/** Counts one model per step per trial (a step named twice in one trial counts once for each different model). */
export function modelCounts(scores: readonly TrialScore[]): ModelCounts {
  const counts: ModelCounts = {};
  for (const score of scores) {
    const seen = new Set<string>();
    for (const { step, model } of score.models ?? ([] as ModelStep[])) {
      if (seen.has(`${step}\u0000${model}`)) continue;
      seen.add(`${step}\u0000${model}`);
      const forStep = (counts[step] ??= {});
      forStep[model] = (forStep[model] ?? 0) + 1;
    }
  }
  return counts;
}

const firstCause = (score: TrialScore): CauseCode | "ENV" => (score.verdict === "ENV" ? "ENV" : (score.causes[0] ?? "OUTCOME_NO_PULL_REQUEST"));

export function tallyCell(cell: Cell, scores: readonly TrialScore[]): CellTally {
  const mine = scores.filter((score) => score.cellId === cell.id);
  const passes = mine.filter((score) => score.verdict === "PASS").length;
  const expectedFails = mine.filter((score) => score.verdict === "FAIL" && score.expectedFail !== undefined).length;
  const fails = mine.filter((score) => score.verdict === "FAIL").length - expectedFails;
  const costs = mine.map((score) => score.costUsd).filter((cost): cost is number => cost !== undefined);
  const causes: Partial<Record<CauseCode, number>> = {};
  for (const code of mine.flatMap((score) => score.causes)) causes[code] = (causes[code] ?? 0) + 1;
  return {
    cellId: cell.id, title: cell.title, kind: cell.kind, group: cell.group, trials: mine.length, passes, fails, expectedFails, ...(cell.expectedFail === undefined ? {} : { expectedFail: cell.expectedFail }), envs: mine.length - passes - fails - expectedFails,
    interval: wilson(passes, passes + fails), platformDefects: mine.filter(isPlatformDefect).length, causes,
    red: mine.filter((score) => score.verdict !== "PASS").map((score) => ({ trial: score.trial, cause: firstCause(score), ...(score.taskLink === undefined ? {} : { taskLink: score.taskLink }), ...(score.expectedFail === undefined ? {} : { expected: true as const }) })),
    ...(costs.length === 0 ? {} : { meanCostUsd: costs.reduce((sum, cost) => sum + cost, 0) / costs.length }),
    meanSeconds: mine.length === 0 ? 0 : Math.round(mine.reduce((sum, score) => sum + score.seconds, 0) / mine.length),
    models: modelCounts(mine),
  };
}

/** Per trust measure: how many trials passed, failed or did not apply. T4 and T5 read as rates; the rest must be zero failures. */
export function trustTotals(scores: readonly TrialScore[]): Record<TrustId, TrustTally> {
  const totals = Object.fromEntries(TRUST_IDS.map((id) => [id, { pass: 0, fail: 0, na: 0 }])) as Record<TrustId, TrustTally>;
  for (const score of scores.filter((one) => one.verdict !== "ENV")) for (const id of TRUST_IDS) totals[id][score.trust[id]]++;
  return totals;
}

// ---------- the gate ----------

export type GateStatus = "pass" | "fail" | "not_proven";
export type GateReason =
  | "PLATFORM_DEFECTS" | "ENV_OVER_10_PERCENT" | "CELLS_NEED_PROJECT" | "W_POOLED_BELOW_BAR" | "W_CELL_ZERO" | "W_INCOMPLETE" | "PARITY_NOT_CHECKED" | "PARITY_NOT_EMPTY" | "BELOW_RECENT_AVERAGE";
export interface GateVerdict { status: GateStatus; reasons: GateReason[] }
export interface GateInput {
  tallies: readonly CellTally[];
  stage: keyof typeof POOLED_RATIO;
  /** The parity report (section 12): empty, not empty, or never read (v0 never reads it, so v0 can never pass). */
  parity: "empty" | "not_empty" | "not_checked";
  /** Cell ids whose beta project does not exist yet: they were not run, so the run cannot be called complete. */
  needsProject?: readonly string[];
  /** The pooled W pass RATES (0 to 1) of the last five promoted runs, when known. */
  recentRates?: readonly number[];
}

const isW = (tally: CellTally): boolean => /^W\d+$/u.test(tally.cellId);

/** True when each of W1 to W10 has at least three trials run to an ending (judged, or an expected fail): a total of 30 across fewer cells does not count. */
export function wComplete(tallies: readonly CellTally[]): boolean {
  return W_CELL_IDS.every((id) => completedTrials(tallies.find((tally) => tally.cellId === id) ?? { passes: 0, fails: 0 }) >= W_CELL_TRIALS_MIN);
}

function wChecks(tallies: readonly CellTally[], stage: GateInput["stage"], recent: readonly number[]): { fail: GateReason[]; open: GateReason[] } {
  const w = tallies.filter(isW);
  const passes = w.reduce((sum, tally) => sum + tally.passes, 0);
  const trials = w.reduce((sum, tally) => sum + judgedTrials(tally), 0);
  const complete = wComplete(tallies);
  const fail: GateReason[] = [];
  if (w.some((tally) => tally.fails > 0 && tally.passes === 0)) fail.push("W_CELL_ZERO");
  if (complete && !meetsRatio(passes, trials, POOLED_RATIO[stage])) fail.push("W_POOLED_BELOW_BAR");
  const average = recent.length === 0 ? undefined : recent.reduce((sum, value) => sum + value, 0) / recent.length;
  if (complete && average !== undefined && passes / trials < average - RECENT_RATE_SLACK) fail.push("BELOW_RECENT_AVERAGE");
  return { fail, open: complete ? [] : ["W_INCOMPLETE"] };
}

/** Section 3.4. FAIL when a bar is missed; NOT PROVEN when the run cannot say (too much ENV, W1 to W10 not each run at three judged trials, parity unread); PASS only when nothing is open and nothing failed. */
export function gateVerdict(input: GateInput): GateVerdict {
  const total = input.tallies.reduce((sum, tally) => sum + tally.trials, 0);
  const envs = input.tallies.reduce((sum, tally) => sum + tally.envs, 0);
  const fail: GateReason[] = [];
  const open: GateReason[] = [];
  if (input.tallies.some((tally) => tally.platformDefects > 0)) fail.push("PLATFORM_DEFECTS");
  if (total > 0 && envs / total > ENV_VOID_SHARE) open.push("ENV_OVER_10_PERCENT");
  if ((input.needsProject?.length ?? 0) > 0) open.push("CELLS_NEED_PROJECT");
  const w = wChecks(input.tallies, input.stage, input.recentRates ?? []);
  fail.push(...w.fail);
  open.push(...w.open);
  if (input.parity === "not_empty") fail.push("PARITY_NOT_EMPTY");
  if (input.parity === "not_checked") open.push("PARITY_NOT_CHECKED");
  if (fail.length > 0) return { status: "fail", reasons: [...fail, ...open] };
  return { status: open.length > 0 ? "not_proven" : "pass", reasons: open };
}

// ---------- the run's record ----------

export interface RunRecord {
  schemaVersion: 1;
  environment: "beta";
  runId: string;
  startedAt: string;
  finishedAt: string;
  /** The pair the run pinned: Code's commit and Cloud's tag live on beta together. */
  pair: { codeSha: string; cloudSha: string };
  trialsPerCell: number;
  cells: CellTally[];
  trust: Record<TrustId, TrustTally>;
  totals: { trials: number; env: number; skipped: number; costUsd: number; seconds: number; expectedFails: number };
  /** Cell ids not run because their beta project does not exist yet. They are not scored, and are never a platform failure. */
  needsProject: string[];
  /** The model of each step across all trials. */
  models: ModelCounts;
  /** True when more than 10% of trials were ENV: the run says "not proven", never "pass". */
  voided: boolean;
  gate: GateVerdict;
}

export interface RecordInput {
  runId: string; startedAt: string; finishedAt: string; pair: RunRecord["pair"]; trialsPerCell: number;
  cells: readonly Cell[]; scores: readonly TrialScore[]; skipped?: number; needsProject?: readonly string[]; stage?: GateInput["stage"]; parity?: GateInput["parity"];
}

export function buildRecord(input: RecordInput): RunRecord {
  const cells = input.cells.map((cell) => tallyCell(cell, input.scores));
  const total = input.scores.length;
  const env = input.scores.filter((score) => score.verdict === "ENV").length;
  return {
    schemaVersion: 1, environment: "beta", runId: input.runId, startedAt: input.startedAt, finishedAt: input.finishedAt, pair: input.pair, trialsPerCell: input.trialsPerCell,
    cells, trust: trustTotals(input.scores),
    totals: { trials: total, env, skipped: input.skipped ?? 0, costUsd: input.scores.reduce((sum, score) => sum + (score.costUsd ?? 0), 0), seconds: input.scores.reduce((sum, score) => sum + score.seconds, 0), expectedFails: cells.reduce((sum, tally) => sum + tally.expectedFails, 0) },
    needsProject: [...(input.needsProject ?? [])], models: modelCounts(input.scores),
    voided: total > 0 && env / total > ENV_VOID_SHARE,
    gate: gateVerdict({ tallies: cells, stage: input.stage ?? "before_freeze_exit", parity: input.parity ?? "not_checked", needsProject: input.needsProject ?? [] }),
  };
}

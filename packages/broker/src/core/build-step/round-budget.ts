// The money gates of one more automatic round (an autofix send back or retry, or the builder's one test-strengthening round, `test-strengthening.ts`): the dollar cap it is held to, what it is estimated at, the whole
// task's spend so far and the company's day room. One set of figures and one reading of them, so a round of any kind is held to the same limits. Moved out of `autofix.ts` unchanged.
import { TASK_CEILING_BOOTSTRAP_USD } from "@agentx/contracts";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import type { TaskRecord } from "../task-flow/records.js";

/** One more automatic round: a coding run, the checks and two reviews. A deliberately high figure; the cap is checked against spend plus this. It is the most a round is ever estimated at: see `fitRoundEstimateUsd`. */
export const AUTOFIX_ROUND_ESTIMATE_USD = 3;
/** L4-TA6b: the least room under the cap for which one more automatic round is tried at all (a round that cannot do a coding run, the checks and the reviews in less is asked about instead). */
export const AUTOFIX_MIN_ROUND_USD = 0.25;

/**
 * L4-TA6: the dollar cap one more automatic round is held to. Where the install holds a per-task limit (`deps.taskCapUsd`: the value Admission and the run stop enforce, read now) it is that limit, lowered to the
 * install's own automatic-fixing cap when one is set, never above it; a task with a $1 limit is never held to a larger default. A limit that cannot be read (a throw, nothing, or not a finite non-negative number)
 * is NaN, which the policy reads as missing money inputs and asks the owner about (fail closed, like an unknown spend). No `taskCapUsd`: the install holds no per-task limit, and the cap is the configured one (default: the task ceiling's bootstrap).
 */
export async function autofixCapUsd(deps: TaskFlowDeps, task: TaskRecord, configured: number | undefined): Promise<number> {
  if (deps.taskCapUsd === undefined) return configured ?? TASK_CEILING_BOOTSTRAP_USD;
  let live: number | undefined;
  try { live = await deps.taskCapUsd(task); } catch { return Number.NaN; }
  if (typeof live !== "number" || !Number.isFinite(live) || live < 0) return Number.NaN;
  return configured === undefined ? live : Math.min(live, configured);
}

/**
 * L4-TA6b (owner DEC 254zzz89): what one more round is estimated at, fitted to the room left under the cap: `min(estimate, what is left)`, rounded DOWN to a whole micro-dollar so `spent + estimate` never reads over the cap
 * through floating-point error. With less than `AUTOFIX_MIN_ROUND_USD` left (or nothing), the estimate is kept at least that much, which is more than is left, so the policy refuses with its own words ("another automatic round
 * would go over the per-task cap") and the owner is asked. A spend or cap that is not a finite non-negative number leaves the estimate as it is (the policy then asks `inputs-missing`: unknown is never fitted).
 * What this is, plainly: the estimate is the GATE (the policy and the two transition guards read the same figure, so no send back or retry is made unless spent plus this fits the cap). It holds nothing itself:
 * no hold or limit is taken from it (a coding run's admission, `run.start`, holds nothing). The round's real spend is bounded by the cap's own enforcement, which does not depend on this figure: the laptop's model proxy is
 * given only what is left of the limit, and a hosted run is stopped by the per-run money stop (and Admission refuses a run at the cap).
 */
export function fitRoundEstimateUsd(estimateUsd: number, spentUsd: number, capUsd: number): number {
  if (![estimateUsd, spentUsd, capUsd].every((value) => Number.isFinite(value) && value >= 0)) return estimateUsd;
  // Whole micro-dollars, so the floor and the fit are exact: the cap is rounded to the nearest micro, the spend (a ledger's micros / 1e6, or a laptop float) is cleaned of float noise at the nano and rounded UP to a micro.
  const capMicros = Math.round(capUsd * 1e6);
  const spentMicros = Math.ceil(Math.round(spentUsd * 1e9) / 1e3);
  const leftMicros = capMicros - spentMicros;
  const floorMicros = Math.round(AUTOFIX_MIN_ROUND_USD * 1e6);
  if (leftMicros < floorMicros) return Math.max(estimateUsd, AUTOFIX_MIN_ROUND_USD);
  let fittedMicros = Math.min(Math.floor(estimateUsd * 1e6), leftMicros);
  // The policy and both guards add the two as floats: step down until that sum reads at most the cap (at most a micro or two).
  while (fittedMicros > 0 && spentUsd + fittedMicros / 1e6 > capUsd) fittedMicros -= 1;
  return fittedMicros / 1e6;
}

export type DayRoom = "room" | "full" | "unreadable";

/** A reader failure never authorizes a round: it is "unreadable", which the policy sees as no room and the owner is told apart from a full day. Laptop installs have no company-day allowance. */
export async function autofixDayRoom(deps: TaskFlowDeps, task: TaskRecord, estimateUsd: number): Promise<DayRoom> {
  if (deps.autofixDayBudgetHasRoom === undefined) return "room";
  try { return (await deps.autofixDayBudgetHasRoom(task, estimateUsd)) === true ? "room" : "full"; } catch { return "unreadable"; }
}

/** The refusal reason of a spend read that is only "not booked yet": a run that has just ended has not reported its usage (company-task-spend.ts `TaskSpendUnknownError.reason`; read by name, core does not import the host). */
export const SPEND_NOT_YET_REPORTED = "run_unreported";

/** The whole task's spend, when it can be told; nothing priced counts as nothing spent, and the count limits alone then bound the rounds. A refused read is `spent: undefined`; `notYet` says it is only the just-ended run's usage not being booked yet. */
export async function readSpend(deps: TaskFlowDeps, taskId: string): Promise<{ spent: number | undefined; notYet: boolean }> {
  try { return { spent: deps.taskSpendUsd === undefined ? 0 : (await deps.taskSpendUsd(taskId)) ?? 0, notYet: false }; } catch (error) { return { spent: undefined, notYet: (error as { reason?: unknown } | null)?.reason === SPEND_NOT_YET_REPORTED }; }
}

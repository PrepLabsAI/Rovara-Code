// Runs trials in parallel without ever running two trials of one fixture repo at once (they would reset each other's base), inside a concurrency cap and a spending budget.
// Pure with respect to Rovara: the work, the clock and the money are all passed in.
import type { Cell } from "./types.js";

export interface Job { cell: Cell; trial: number }
export interface ScheduleOptions {
  concurrency: number;
  /** The most that may be spent; no trial starts once this is reached. */
  budgetUsd: number;
}
export interface ScheduleResult { skipped: Job[] }

/** The jobs for `trials` trials of each cell, in group order and cell order: trial 1 of every cell first, so a stopped run still covers every cell once. */
export function jobsFor(cells: readonly Cell[], trials: number): Job[] {
  const jobs: Job[] = [];
  for (let trial = 1; trial <= trials; trial += 1) for (const cell of [...cells].sort((a, b) => a.group.localeCompare(b.group))) jobs.push({ cell, trial });
  return jobs;
}

/**
 * Starts jobs while there is room, a job's repo is not already running and the budget holds; waits for one to finish otherwise. `run` returns what the job cost, so the budget is the sum of finished costs
 * plus the ceilings of the jobs still running (a trial in flight is counted at its cell's ceiling, so a wave cannot overspend the budget by starting too many at once).
 */
export async function runJobs(jobs: readonly Job[], options: ScheduleOptions, run: (job: Job) => Promise<number>): Promise<ScheduleResult> {
  const pending = [...jobs];
  const running = new Map<Promise<void>, Job>();
  const skipped: Job[] = [];
  let spent = 0;
  const committed = (): number => [...running.values()].reduce((sum, job) => sum + job.cell.costCeilingUsd, 0);
  while (pending.length > 0 || running.size > 0) {
    const busy = new Set([...running.values()].map((job) => job.cell.repo));
    const index = pending.findIndex((job) => !busy.has(job.cell.repo));
    const room = running.size < options.concurrency;
    const next = index >= 0 ? pending[index] : undefined;
    if (next !== undefined && spent + next.cell.costCeilingUsd > options.budgetUsd) {
      skipped.push(...pending.splice(0)); // what has been spent already leaves no room for this trial: stop starting
      continue;
    }
    if (next !== undefined && room && spent + committed() + next.cell.costCeilingUsd <= options.budgetUsd) {
      pending.splice(index, 1);
      const task: Promise<void> = run(next).then((cost) => { spent += cost; }).finally(() => { running.delete(task); });
      running.set(task, next);
      continue;
    }
    await Promise.race(running.keys());
  }
  return { skipped };
}

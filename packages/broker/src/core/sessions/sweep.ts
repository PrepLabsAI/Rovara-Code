// The session sweep (lane L6b, inventory B6): refreshes every open session on a timer, so a change nothing told the projector about (a worker that died, a clock) still shows, and then lets the notification
// delivery run. The caller's timer calls it (the broker's scheduler is not a port yet); it stops starting new work at its deadline and the next call goes on.
import { OrgIdSchema, openAgentSessionKey } from "@agentx/contracts";
import { refreshSessionSummary, type SummaryDependencies } from "./summary.js";

export const SESSION_SWEEP_PAGE = 100;
export const SESSION_SWEEP_BUDGET_MS = 20_000;

export interface SweepResult { visited: number; updated: number; failed: number; complete: boolean }

/**
 * What a pass's bounded store throws when the pass has used its allowance of time, operations, items or bytes (`aws/core-job-pass.ts`). The sweep stops at once and the next pass goes on at the session it stopped at: it is
 * not a failure of that session, and the sessions after it are not "failed" either (they were never looked at).
 */
export class PassBudgetExhausted extends Error {
  constructor() {
    super("the pass has used its allowance");
    this.name = "PassBudgetExhausted";
  }
}

/**
 * Where the sweep goes on. `cursor` is the store's cursor of the page the last pass stopped in, and `resume` the list key (`sk`) of the first session of that page the pass had not refreshed yet: the next pass reads that page again and
 * starts at `resume`. Without it a pass that ran out of allowance started at the top of the list again, so the sessions at the end of a long list were never refreshed (nothing then told their thread that a person was needed).
 */
export interface SweepScan { cursor: string | undefined; resume?: string | undefined }

interface SweepOptions { budgetMs?: number; pageSize?: number; companyId?: string; maxItems?: number; scan?: SweepScan; hasRoom?: () => boolean }
interface SweepRun {
  deps: SummaryDependencies; options: SweepOptions; now: () => Date; deadline: number; maxItems: number; scanned: number; result: SweepResult;
  log: (entry: Record<string, unknown>) => void;
}
type Item = { sk?: unknown; orgId?: unknown; sessionId?: unknown };

/** No further session may be started: out of time, out of items, or the pass's own allowance is nearly spent (`hasRoom`). */
const outOfRoom = (run: SweepRun): boolean => run.now().getTime() >= run.deadline || run.scanned >= run.maxItems || run.options.hasRoom?.() === false;

/**
 * Refreshes one listed session. `"here"` when the pass ran out of allowance in it (it was not refreshed: the next pass starts at it). `"after"` when it was the first session of the pass and still ran out: it alone
 * costs more than a whole pass, so starting the next pass at it again would wedge the sweep on it for good. It counts as failed and the next pass starts after it (the next round of the list tries it again).
 */
async function refreshListed(run: SweepRun, item: Item): Promise<false | "here" | "after"> {
  run.scanned += 1;
  const { orgId, sessionId } = item;
  if (run.options.companyId !== undefined && orgId !== run.options.companyId) return false;
  if (typeof orgId !== "string" || typeof sessionId !== "string") return false;
  run.result.visited += 1;
  try { if (await refreshSessionSummary(run.deps, orgId, sessionId) === "updated") run.result.updated += 1; } catch (error) {
    const exhausted = error instanceof PassBudgetExhausted;
    if (exhausted && run.result.visited > 1) { run.result.visited -= 1; return "here"; }
    run.result.failed += 1;
    run.log({ event: "agent_session.sweep_refresh_failed", sessionId, error: exhausted ? "too_large" : error instanceof Error ? error.name : "unknown" });
    if (exhausted) return "after";
  }
  return false;
}

/** One page of the list, from the session `resume` names on. Returns where it stopped (the list key of the first session not refreshed) when it did not finish the page. */
async function sweepPage(run: SweepRun, items: readonly Item[], resume: string | undefined): Promise<{ stopped: false } | { stopped: true; at: string | undefined }> {
  for (const item of items) {
    const key = typeof item.sk === "string" ? item.sk : undefined;
    if (resume !== undefined && key !== undefined && key < resume) continue;
    // A session started with no allowance left could be cut off after its summary was written but before its moments were (and those are told only on a change).
    if (outOfRoom(run)) return { stopped: true, at: key };
    const cut = await refreshListed(run, item);
    // "\u0000" sorts right after `key` and before every later key: the next pass begins with the session after this one.
    if (cut !== false) return { stopped: true, at: cut === "here" || key === undefined ? key : `${key}\u0000` };
  }
  return { stopped: false };
}

/**
 * `scan` is where the sweep goes on: the store's cursor of the page the last pass stopped in, and `resume`, the list key of the first session of that page it had not refreshed yet. Without `resume` a pass that ran out
 * of allowance (the deployed pass has a fixed one) began at the top of the page again, so the sessions at the end of a long list were never refreshed, and nothing then told their thread that a person was needed.
 */
export async function sweepOpenSessions(deps: SummaryDependencies & { afterSweep?: (deadlineMs: number) => Promise<void> }, options: SweepOptions = {}): Promise<SweepResult> {
  const now = deps.now ?? (() => new Date());
  const deadline = now().getTime() + (options.budgetMs ?? SESSION_SWEEP_BUDGET_MS);
  const pk = openAgentSessionKey("org_00000000000000000000", "x").pk;
  const log = deps.log ?? ((entry: Record<string, unknown>) => console.log(JSON.stringify({ component: "broker", ...entry })));
  const run: SweepRun = { deps, options, now, deadline, maxItems: options.maxItems ?? Number.POSITIVE_INFINITY, scanned: 0, result: { visited: 0, updated: 0, failed: 0, complete: true }, log };
  if (options.companyId !== undefined && !OrgIdSchema.safeParse(options.companyId).success) throw new Error("the session sweep company is invalid");
  let cursor: string | undefined = options.scan?.cursor;
  let resume: string | undefined = options.scan?.resume;
  do {
    if (now().getTime() >= deadline || run.scanned >= run.maxItems) { run.result.complete = false; break; }
    const page = await deps.store.query({ pk, ...(options.companyId === undefined ? {} : { sk: { op: "beginsWith" as const, prefix: `${options.companyId}#` } }), limit: Math.min(options.pageSize ?? SESSION_SWEEP_PAGE, run.maxItems - run.scanned), ...(cursor === undefined ? {} : { cursor }) });
    const done = await sweepPage(run, page.items, resume);
    resume = undefined;
    if (done.stopped) {
      run.result.complete = false;
      // Stopped inside this page: the next pass reads it again and goes on at the first session this pass did not do.
      if (options.scan !== undefined && done.at !== undefined) { options.scan.cursor = cursor; options.scan.resume = done.at; }
      break;
    }
    cursor = page.cursor;
    if (options.scan !== undefined) { options.scan.cursor = cursor; options.scan.resume = undefined; }
  } while (cursor !== undefined);
  // Delivery runs even when the refreshes ran out of time: a person waiting for a notice should not wait for the slowest session.
  try { await deps.afterSweep?.(deadline); } catch (error) { log({ event: "agent_session.after_sweep_failed", error: error instanceof Error ? error.name : "unknown" }); }
  return run.result;
}

// The session sweep (lane L6b, inventory B6): refreshes every open session on a timer, so a change nothing told the projector about (a worker that died, a clock) still shows, and then lets the notification
// delivery run. The caller's timer calls it (the broker's scheduler is not a port yet); it stops starting new work at its deadline and the next call goes on.
import { OrgIdSchema, change, openAgentSessionKey, when, type OrgId, type SessionId } from "@agentx/contracts";
import { refreshSessionSummary, type SummaryDependencies } from "./summary.js";

export const SESSION_SWEEP_PAGE = 100;
export const SESSION_SWEEP_BUDGET_MS = 20_000;

/** `open` is how many open sessions the pass read, `deferred` how many it did not get to (the next pass starts with them), `neverSwept` how many of the open ones no pass had yet refreshed. */
export interface SweepResult { visited: number; updated: number; failed: number; complete: boolean; open: number; deferred: number; neverSwept: number; resumedFrom: string }

/** The most open sessions one pass reads to put in order (a company with more waits for the oldest-first order to reach the rest). */
export const SESSION_SWEEP_READ_MAX = 500;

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

interface SweepOptions { budgetMs?: number; pageSize?: number; companyId?: string; maxItems?: number; hasRoom?: () => boolean }
interface SweepRun { deps: SummaryDependencies; options: SweepOptions; now: () => Date; deadline: number; maxItems: number; scanned: number; result: SweepResult; log: (entry: Record<string, unknown>) => void }
type Row = { pk?: unknown; sk?: unknown; orgId?: unknown; sessionId?: unknown; sweptAt?: unknown };

/** No further session may be started: out of time, out of items, or the pass's own allowance is nearly spent (`hasRoom`). */
const outOfRoom = (run: SweepRun): boolean => run.now().getTime() >= run.deadline || run.scanned >= run.maxItems || run.options.hasRoom?.() === false;

/** When the pass last refreshed this row's session: "" for a session no pass has reached yet, which sorts first. */
const sweptAtOf = (row: Row): string => (typeof row.sweptAt === "string" ? row.sweptAt : "");

/** Reads the open sessions, in the order the sweep takes them: the ones refreshed longest ago (or never) first, so no session waits behind the others however many there are. */
async function readOpenRows(run: SweepRun, pk: string): Promise<Row[]> {
  const rows: Row[] = [];
  let cursor: string | undefined;
  do {
    if (run.now().getTime() >= run.deadline) { run.result.complete = false; break; }
    const page = await run.deps.store.query({ pk, ...(run.options.companyId === undefined ? {} : { sk: { op: "beginsWith" as const, prefix: `${run.options.companyId}#` } }), limit: run.options.pageSize ?? SESSION_SWEEP_PAGE, ...(cursor === undefined ? {} : { cursor }) });
    rows.push(...page.items);
    cursor = page.cursor;
  } while (cursor !== undefined && rows.length < SESSION_SWEEP_READ_MAX);
  return rows.sort((a, b) => sweptAtOf(a).localeCompare(sweptAtOf(b)) || String(a.sk).localeCompare(String(b.sk)));
}

/** Notes on the row that the session was looked at now, so the next pass starts with the ones looked at longest ago. A row that was just taken off the list stays off it. */
async function stampSwept(run: SweepRun, orgId: OrgId, sessionId: SessionId): Promise<void> {
  try { await run.deps.store.update({ key: openAgentSessionKey(orgId, sessionId), ops: [change.set("sweptAt", run.now().toISOString())], condition: when.present() }); } catch (error) {
    if (error instanceof PassBudgetExhausted) return;
    run.log({ event: "agent_session.sweep_stamp_failed", error: error instanceof Error ? error.name : "unknown" });
  }
}

/**
 * Refreshes one listed session. True when the pass has no allowance left for it or the sessions after it (this session was not refreshed). The FIRST session of a pass is moved back before it is refreshed: when it alone costs more
 * than a whole pass, the pass's store refuses every write after it, so a stamp written afterwards would never land and every later pass would start at it again and refresh nothing else. It then counts as failed.
 */
async function refreshListed(run: SweepRun, row: Row): Promise<boolean> {
  run.scanned += 1;
  const { orgId, sessionId } = row;
  if (run.options.companyId !== undefined && orgId !== run.options.companyId) return false;
  if (typeof orgId !== "string" || typeof sessionId !== "string") return false;
  const first = run.result.visited === 0;
  if (first) await stampSwept(run, orgId, sessionId);
  run.result.visited += 1;
  try { if (await refreshSessionSummary(run.deps, orgId, sessionId) === "updated") run.result.updated += 1; } catch (error) {
    const exhausted = error instanceof PassBudgetExhausted;
    if (exhausted && !first) { run.result.visited -= 1; return true; }
    run.result.failed += 1;
    run.log({ event: "agent_session.sweep_refresh_failed", sessionId, error: exhausted ? "too_large" : error instanceof Error ? error.name : "unknown" });
    if (exhausted) return true;
  }
  await stampSwept(run, orgId, sessionId);
  return false;
}

/**
 * Refreshes the open sessions, the one refreshed longest ago first. A pass has a fixed allowance (operations, items, bytes, time) and a company can have more open sessions than one pass can refresh, so the order is kept
 * on the list rows themselves (`sweptAt`), in the store, where every pass (a different function instance each time) sees it: the sessions a pass did not reach are the first of the next. Before, the list was taken from
 * the top each time, so the sessions at its end were never refreshed, and nothing told their chat thread that a person was needed.
 */
export async function sweepOpenSessions(deps: SummaryDependencies & { afterSweep?: (deadlineMs: number) => Promise<void> }, options: SweepOptions = {}): Promise<SweepResult> {
  const now = deps.now ?? (() => new Date());
  const deadline = now().getTime() + (options.budgetMs ?? SESSION_SWEEP_BUDGET_MS);
  const pk = openAgentSessionKey("org_00000000000000000000", "x").pk;
  const log = deps.log ?? ((entry: Record<string, unknown>) => console.log(JSON.stringify({ component: "broker", ...entry })));
  const result: SweepResult = { visited: 0, updated: 0, failed: 0, complete: true, open: 0, deferred: 0, neverSwept: 0, resumedFrom: "never" };
  const run: SweepRun = { deps, options, now, deadline, maxItems: options.maxItems ?? Number.POSITIVE_INFINITY, scanned: 0, result, log };
  if (options.companyId !== undefined && !OrgIdSchema.safeParse(options.companyId).success) throw new Error("the session sweep company is invalid");
  const rows = await readOpenRows(run, pk);
  result.open = rows.length;
  result.neverSwept = rows.filter((row) => sweptAtOf(row) === "").length;
  if (rows[0] !== undefined && sweptAtOf(rows[0]) !== "") result.resumedFrom = sweptAtOf(rows[0]);
  let done = 0;
  for (const row of rows) {
    if (outOfRoom(run) || await refreshListed(run, row)) { result.complete = false; break; }
    done += 1;
  }
  result.deferred = rows.length - done;
  // Delivery runs even when the refreshes ran out of time: a person waiting for a notice should not wait for the slowest session.
  try { await deps.afterSweep?.(deadline); } catch (error) { log({ event: "agent_session.after_sweep_failed", error: error instanceof Error ? error.name : "unknown" }); }
  return result;
}

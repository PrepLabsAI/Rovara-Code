// The session sweep (lane L6b, inventory B6): refreshes the open sessions on a timer, so a change nothing told the projector about (a worker that died, a clock) still shows, and then lets the notification
// delivery run. The caller's timer calls it (the broker's scheduler is not a port yet); it stops starting new work at its deadline and the next call goes on.
//
// Each pass is a different function instance, so everything the sweep goes on from is on the open-list rows, in the store:
//   - `sweptAt`: when a pass last looked at the session (refreshed it, or tried to). The pass reads the rows and takes them never-swept first, then the one looked at longest ago.
//   - `stamp`, `taskId`, `fullAt`: the stamp of the task's own record and the time of the last full refresh that finished (`summary.ts`).
// A full refresh of a session reads the task's facts, its cost and its steers (about a dozen store operations), and the pass has 512 of them. So a session is refreshed in full only when something says it should be:
//   - CHANGED: the stamp of the task's own record is not the one on the row, or the row keeps none (a new session, a refresh that did not finish). Refreshed first, in the order above.
//   - DUE: nothing changed, but its last full refresh is older than `SESSION_FULL_REFRESH_MS`. What only other records say (a run's events, the cost, a steer waiting to settle, and the review, check and pull request rows the
//     task's standing reads) is not in the stamp, so the age limit bounds how stale that can be. Refreshed after every changed one, with what the pass has left: the active pace first, then the idle tiers, each in the order above, with a share
//     of the places kept for the longest waiting of all (`SESSION_IDLE_SHARE`), so an active task is not behind the idle ones and an idle one is not behind the active ones for ever.
//   - Otherwise it is skipped: its cost is its share of the list read and of one batch read of the task records (100 sessions each), not a refresh.
// The stamp is only ever a reason to SKIP. A source that keeps none, a probe that fails or a row without a stamp is a full refresh.
import { OrgIdSchema, change, openAgentSessionKey, when, type OrgId, type SessionId } from "@agentx/contracts";
import { refreshSessionSummary, type SummaryDependencies } from "./summary.js";

export const SESSION_SWEEP_PAGE = 100;
export const SESSION_SWEEP_BUDGET_MS = 20_000;
/** How long a session whose task's record did not change goes without a full refresh: what the stamp cannot see (the run's events, the cost, a steer to settle, the review and check rows) is at most this old. */
export const SESSION_FULL_REFRESH_MS = 3 * 60_000;
/**
 * Idle sessions are looked at less often (beta 2026-12-14: 178 open sessions, nearly all of them old test work, every one "due" every three minutes, a pass of 8 refreshes and a cycle of 25 minutes, so the few sessions that
 * had something new waited 30 to 63 minutes). A session that has not been active (its task's record changed, or a refresh wrote a new summary: `activeAt` on its open-list row) for `idleMs` is judged only once its last full refresh
 * is `everyMs` old, and is not even probed before that. It is never missed meanwhile: a change of the task's record or of its tracking item refreshes the session at once (`session-refresh`, the projector), and the sweep remains the
 * backstop at this slower pace. A row with no `activeAt` (written before this) is active.
 */
export const SESSION_IDLE_TIERS: ReadonlyArray<{ idleMs: number; everyMs: number }> = [{ idleMs: 6 * 3_600_000, everyMs: 60 * 60_000 }, { idleMs: 30 * 60_000, everyMs: 15 * 60_000 }];
/** How long a session's last full refresh may be before it is due: `SESSION_FULL_REFRESH_MS` while it is active, longer once idle (`SESSION_IDLE_TIERS`). */
export function sessionDueAgeMs(row: { activeAt?: unknown }, nowMs: number): number {
  const activeAt = typeof row.activeAt === "string" ? Date.parse(row.activeAt) : NaN;
  if (!Number.isFinite(activeAt) || activeAt > nowMs) return SESSION_FULL_REFRESH_MS;
  const idle = nowMs - activeAt;
  return SESSION_IDLE_TIERS.find((tier) => idle >= tier.idleMs)?.everyMs ?? SESSION_FULL_REFRESH_MS;
}

/**
 * `open` is how many open sessions the pass read, `deferred` how many it did not get to (the next pass starts with them), `neverSwept` how many of the open ones no pass had yet refreshed. `visited`: sessions refreshed in full.
 * `skipped`: sessions the stamp showed unchanged and recent (no refresh). `due`: sessions past the age limit this pass had no room to refresh.
 */
export interface SweepResult { visited: number; updated: number; failed: number; complete: boolean; open: number; deferred: number; neverSwept: number; resumedFrom: string; skipped: number; due: number }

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
type Row = { pk?: unknown; sk?: unknown; orgId?: unknown; sessionId?: unknown; sweptAt?: unknown; taskId?: unknown; stamp?: unknown; fullAt?: unknown; activeAt?: unknown; mergeAt?: unknown; inputsAt?: unknown };

/** How far apart two functions' clocks may be when the sweep compares a standing's write (`mergeAt`) with when a refresh began to read (`inputsAt`): a write that close is taken as newer (one more refresh, never a missed one). */
export const SESSION_MERGE_SKEW_MS = 1_000;

/**
 * Review SW-2296: a merge standing of the session's task was written (`mergeAt`, put on the open-list row by the merge job's store, aws/core-job-services.ts) after its last refresh began to read (`inputsAt`), or no refresh has read
 * since. The standing is in no stamp and its write changes no task record, so without this a demoted standing that no change-triggered refresh followed (a job that ended late, a commit that failed after it) would leave
 * "Ready to merge" on the row until its idle tier came round. Such a row is CHANGED: refreshed first, at the active pace, whatever its tier, with no probe.
 */
export function standingNewer(row: Pick<Row, "mergeAt" | "inputsAt">): boolean {
  const merged = typeof row.mergeAt === "string" ? Date.parse(row.mergeAt) : NaN;
  if (!Number.isFinite(merged)) return false;
  const read = typeof row.inputsAt === "string" ? Date.parse(row.inputsAt) : NaN;
  return !Number.isFinite(read) || merged >= read - SESSION_MERGE_SKEW_MS;
}

/** No further session may be looked at: out of time, out of items, or the pass's own allowance is nearly spent (`hasRoom`). */
const outOfRoom = (run: SweepRun): boolean => run.now().getTime() >= run.deadline || run.scanned >= run.maxItems || run.options.hasRoom?.() === false;
/** No further session may be refreshed (it was counted when it was looked at): out of time, or the pass's own allowance is nearly spent. */
const noRoomToRefresh = (run: SweepRun): boolean => run.now().getTime() >= run.deadline || run.options.hasRoom?.() === false;

/** When the pass last refreshed this row's session: "" for a session no pass has reached yet, which sorts first. */
const sweptAtOf = (row: Row): string => (typeof row.sweptAt === "string" ? row.sweptAt : "");
/** Only the pass's own company's rows are looked at (the list is read by the company's prefix; a store that answers more is not trusted). */
const ownRow = (run: SweepRun, row: Row): boolean => run.options.companyId === undefined || row.orgId === run.options.companyId;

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
 * Refreshes one listed session (already counted as looked at). True when the pass has no allowance left for it or the sessions after it (this session was not refreshed). The FIRST changed and the FIRST due session of a pass
 * (`first`) are moved back before they are refreshed: when one alone costs more than the pass has, the pass's store refuses every write after it, so a stamp written afterwards would never land and every later pass would start
 * at it again and refresh nothing of its kind after it. It then counts as failed.
 */
async function refreshListed(run: SweepRun, row: Row, first: boolean, active: boolean): Promise<boolean> {
  const { orgId, sessionId } = row;
  if (!ownRow(run, row)) return false;
  if (typeof orgId !== "string" || typeof sessionId !== "string") return false;
  if (first) await stampSwept(run, orgId, sessionId);
  run.result.visited += 1;
  try { if (await refreshSessionSummary(run.deps, orgId, sessionId, { recordStamp: true, markActive: active }) === "updated") run.result.updated += 1; } catch (error) {
    const exhausted = error instanceof PassBudgetExhausted;
    if (exhausted && !first) { run.result.visited -= 1; return true; }
    run.result.failed += 1;
    run.log({ event: "agent_session.sweep_refresh_failed", sessionId, error: exhausted ? "too_large" : error instanceof Error ? error.name : "unknown" });
    if (exhausted) return true;
  }
  await stampSwept(run, orgId, sessionId);
  return false;
}

/** What the stamp says of one listed session. */
type Verdict = "changed" | "due" | "fresh";

/**
 * The verdicts of up to a page of sessions: ONE read of the task records (`facts.stamps`) for the sessions whose row keeps a stamp, the task and the time of its last full refresh. A session whose row keeps no stamp, a source
 * that keeps no stamps and a probe that fails are all `changed`: a full refresh. A pass that ran out of allowance in the probe is `undefined`: the sessions are looked at again by the next pass.
 */
async function verdictsOf(run: SweepRun, rows: readonly Row[]): Promise<Map<Row, Verdict> | undefined> {
  const verdicts = new Map<Row, Verdict>();
  const stamps = run.deps.facts.stamps?.bind(run.deps.facts);
  const nowMs = run.now().getTime();
  const byOrg = new Map<string, { row: Row; taskId: string }[]>();
  for (const row of rows) {
    verdicts.set(row, "changed");
    const { orgId, taskId, stamp, fullAt } = row;
    if (stamps === undefined || typeof orgId !== "string" || typeof taskId !== "string" || typeof stamp !== "string" || typeof fullAt !== "string") continue;
    byOrg.set(orgId, [...(byOrg.get(orgId) ?? []), { row, taskId }]);
  }
  if (stamps === undefined) return verdicts;
  for (const [orgId, group] of byOrg) {
    let current: readonly (string | undefined)[];
    try { current = await stamps(orgId, group.map((entry) => entry.taskId)); } catch (error) {
      if (error instanceof PassBudgetExhausted) return undefined;
      // The probe failed: every one of these sessions is refreshed in full (a failed stamp is a reason to look, never to skip).
      run.log({ event: "agent_session.sweep_probe_failed", error: error instanceof Error ? error.name : "unknown" });
      continue;
    }
    group.forEach((entry, index) => {
      const same = current.length === group.length && current[index] !== undefined && current[index] === entry.row.stamp;
      if (!same) return;
      const age = nowMs - Date.parse(entry.row.fullAt as string);
      verdicts.set(entry.row, Number.isFinite(age) && age < sessionDueAgeMs(entry.row, nowMs) ? "fresh" : "due");
    });
  }
  return verdicts;
}

/** A row the probe can judge: it names its task and keeps the stamp and the time of its last full refresh, and the fact source gives stamps. Every other row is changed (a full refresh) without a probe. */
const probeable = (run: SweepRun, row: Row): boolean => run.deps.facts.stamps !== undefined && typeof row.taskId === "string" && typeof row.stamp === "string" && typeof row.fullAt === "string";

/** An idle session (`SESSION_IDLE_TIERS`) whose last full refresh is younger than its tier's pace: there is nothing to look at yet. */
function resting(row: Row, nowMs: number): boolean {
  const since = Date.parse(row.fullAt as string);
  const pace = sessionDueAgeMs(row, nowMs);
  return Number.isFinite(since) && nowMs >= since && pace > SESSION_FULL_REFRESH_MS && nowMs - since < pace;
}

/** The minute a pass runs in: the probe window moves on by one window each minute (the job runs every minute), with no state kept between passes. */
const PROBE_WINDOW_MS = 60_000;

/** A session on the active pace (`SESSION_FULL_REFRESH_MS`): its task changed in the last 30 minutes. The idle tiers are the rest. */
const onActivePace = (row: Row, nowMs: number): boolean => sessionDueAgeMs(row, nowMs) <= SESSION_FULL_REFRESH_MS;

/**
 * Every `SESSION_IDLE_SHARE`-th place of a pass's work, and of its probe window, is kept for the session looked at longest ago, whatever its pace. Active sessions go first (a beta company with 290 open sessions refreshed
 * about 5 a minute, so an active task's row waited behind about 150 older idle ones, 2026-12-19), and this share is what keeps the idle ones from waiting for ever behind a busy company: with room for three sessions or more, a
 * pass always refreshes one of the longest waiting, and each one it refreshes is moved back (`sweptAt`), so every session is reached.
 */
export const SESSION_IDLE_SHARE = 3;

/**
 * Puts rows (given in the sweep's order: never looked at, then looked at longest ago) in the order a pass takes them: the faster paces first (active, then the 15 minute tier, then the 60 minute one), the longest ago looked
 * at first within a pace, except that every `SESSION_IDLE_SHARE`-th place goes to the longest ago looked at of all the rows left, whatever their pace.
 */
function byPace(rows: readonly Row[], nowMs: number): Row[] {
  const paced = [...rows].sort((a, b) => sessionDueAgeMs(a, nowMs) - sessionDueAgeMs(b, nowMs));
  const placed = new Set<Row>(), ordered: Row[] = [];
  let fast = 0, oldest = 0;
  while (ordered.length < rows.length) {
    const fromOldest = (ordered.length + 1) % SESSION_IDLE_SHARE === 0;
    const list = fromOldest ? rows : paced;
    let at = fromOldest ? oldest : fast;
    while (placed.has(list[at]!)) at += 1;
    const row = list[at]!;
    placed.add(row); ordered.push(row);
    if (fromOldest) oldest = at + 1; else fast = at + 1;
  }
  return ordered;
}

/** The rows of a pass's probe window: all of them while they fit, else `take` of them from a window that moves on by one each minute, so every row comes up within ceil(N / take) minutes. */
function windowOf(rows: readonly Row[], take: number, nowMs: number): Row[] {
  if (take >= rows.length) return [...rows];
  if (take <= 0) return [];
  const offset = (Math.floor(nowMs / PROBE_WINDOW_MS) * take) % rows.length;
  return [...rows.slice(offset), ...rows.slice(0, offset)].slice(0, take);
}

/**
 * Looks at the rows as far as the pass's cap (`maxItems`) and allowance go. First the rows the probe cannot judge (never swept, no stamp, or a standing written since the last refresh read, `standingNewer`: changed, no read needed), in the sweep's order. Then the rows with a stamp, in list order,
 * from a window that moves on each minute, a page (one batch read of the task records) at a time: with more stamped rows than the cap, every one is still probed within ceil(N / cap) minutes, whatever order the refreshes left
 * the rows in. A page starts only with room for it.
 */
async function classify(run: SweepRun, rows: readonly Row[]): Promise<{ changed: Set<Row>; due: Set<Row>; looked: number }> {
  const changed = new Set<Row>(), due = new Set<Row>();
  let looked = 0;
  // An idle session whose last full refresh is younger than its tier's pace is not probed (no read of its task's record): it is skipped, and looked at once that age has passed.
  const nowMs = run.now().getTime();
  const probed = rows.filter((row) => probeable(run, row) && !standingNewer(row));
  const stamped = probed.filter((row) => !resting(row, nowMs)).sort((a, b) => String(a.sk).localeCompare(String(b.sk)));
  const restingCount = probed.length - stamped.length;
  looked += restingCount;
  run.result.skipped += restingCount;
  for (const row of rows) {
    if (probeable(run, row) && !standingNewer(row)) continue;
    if (outOfRoom(run)) return { changed, due, looked };
    run.scanned += 1; looked += 1; changed.add(row);
  }
  // The active sessions are probed first, the idle ones after them with at least a share of the room (a company whose active sessions alone fill it still looks at its idle ones, `SESSION_IDLE_SHARE`). With room for all
  // of them, all are probed. Each group has its own window that moves on each minute, so none waits for ever.
  const room = Math.max(0, run.maxItems - run.scanned);
  const active = stamped.filter((row) => onActivePace(row, nowMs)), idle = stamped.filter((row) => !onActivePace(row, nowMs));
  const idleReserve = Math.min(idle.length, Math.floor(room / SESSION_IDLE_SHARE));
  const activeTake = Math.min(active.length, room - idleReserve);
  const idleTake = Math.min(idle.length, room - activeTake);
  const order = [...windowOf(active, activeTake, nowMs), ...windowOf(idle, idleTake, nowMs)];
  const pageSize = run.options.pageSize ?? SESSION_SWEEP_PAGE;
  let at = 0;
  while (at < order.length && !outOfRoom(run)) {
    const page = order.slice(at, at + Math.min(pageSize, run.maxItems - run.scanned));
    const verdicts = await verdictsOf(run, page);
    if (verdicts === undefined) break;
    for (const row of page) {
      run.scanned += 1; looked += 1;
      const verdict = verdicts.get(row)!;
      if (verdict === "changed") changed.add(row); else if (verdict === "due") due.add(row); else run.result.skipped += 1;
    }
    at += page.length;
  }
  return { changed, due, looked };
}

/**
 * Refreshes the open sessions: every changed one first, then the due ones, each in the order the rows give (never looked at, then looked at longest ago). A pass has a fixed allowance (operations, items, bytes, time) and a
 * company can have more open sessions than one pass can refresh, so the order is kept on the list rows themselves (`sweptAt`), in the store, where every pass (a different function instance each time) sees it: the sessions a
 * pass did not reach are the first of the next.
 */
export async function sweepOpenSessions(deps: SummaryDependencies & { afterSweep?: (deadlineMs: number) => Promise<void> }, options: SweepOptions = {}): Promise<SweepResult> {
  const now = deps.now ?? (() => new Date());
  const deadline = now().getTime() + (options.budgetMs ?? SESSION_SWEEP_BUDGET_MS);
  const pk = openAgentSessionKey("org_00000000000000000000", "x").pk;
  const log = deps.log ?? ((entry: Record<string, unknown>) => console.log(JSON.stringify({ component: "broker", ...entry })));
  const result: SweepResult = { visited: 0, updated: 0, failed: 0, complete: true, open: 0, deferred: 0, neverSwept: 0, resumedFrom: "never", skipped: 0, due: 0 };
  const run: SweepRun = { deps, options, now, deadline, maxItems: options.maxItems ?? Number.POSITIVE_INFINITY, scanned: 0, result, log };
  if (options.companyId !== undefined && !OrgIdSchema.safeParse(options.companyId).success) throw new Error("the session sweep company is invalid");
  const rows = (await readOpenRows(run, pk)).filter((row) => ownRow(run, row));
  result.open = rows.length;
  result.neverSwept = rows.filter((row) => sweptAtOf(row) === "").length;
  if (rows[0] !== undefined && sweptAtOf(rows[0]) !== "") result.resumedFrom = sweptAtOf(rows[0]);
  const { changed, due, looked } = await classify(run, rows);
  // The changed ones in the sweep's order (never looked at, then looked at longest ago), the due ones by pace first (`byPace`). The first of each is moved back before its refresh (`refreshListed`): one that alone runs the pass out cannot stand in front of its kind for good.
  const work = [...rows.filter((row) => changed.has(row)), ...byPace(rows.filter((row) => due.has(row)), now().getTime())];
  let reached = 0;
  for (const row of work) {
    if (noRoomToRefresh(run) || await refreshListed(run, row, reached === 0 || reached === changed.size, changed.has(row))) break;
    reached += 1;
  }
  result.due = Math.min(due.size, work.length - reached);
  result.deferred = rows.length - looked + (work.length - reached);
  if (result.deferred > 0) result.complete = false;
  // Delivery runs even when the refreshes ran out of time: a person waiting for a notice should not wait for the slowest session.
  try { await deps.afterSweep?.(deadline); } catch (error) { log({ event: "agent_session.after_sweep_failed", error: error instanceof Error ? error.name : "unknown" }); }
  return result;
}

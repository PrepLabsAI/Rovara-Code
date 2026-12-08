// The session sweep (lane L6b, inventory B6): refreshes the open sessions on a timer, so a change nothing told the projector about (a worker that died, a clock) still shows, and then lets the notification
// delivery run. The caller's timer calls it (the broker's scheduler is not a port yet); it stops starting new work at its deadline and the next call goes on.
//
// A full refresh of a session reads the task's facts, its cost and its steers (about a dozen store operations), and the pass has 512 of them. So a session is refreshed in full only when something says it should be:
//   - CHANGED: the stamp of the task's own record (kept on the session's open-list row by its last full refresh) is not the task's stamp now, or the row keeps none (a new session, a refresh that did not finish). Refreshed at once,
//     in the order of the list, ahead of every session that is only due.
//   - DUE: nothing changed, but its last full refresh is older than `SESSION_FULL_REFRESH_MS`. What only other records say (a run's events, the cost, a steer waiting to settle, and the review, check and pull request rows the task's standing reads) is not in
//     the stamp, so the age limit bounds how stale that can be. Refreshed only after the list part of the pass, with what the pass has left, the oldest first.
//   - Otherwise it is skipped: its cost is its share of one list read and one batch read of the task records (100 sessions each), not a refresh.
// The stamp is only ever a reason to SKIP. A source that keeps none, a probe that fails or a row without a stamp is a full refresh, as before the stamp existed.
import { OrgIdSchema, openAgentSessionKey } from "@agentx/contracts";
import { refreshSessionSummary, type SummaryDependencies } from "./summary.js";

export const SESSION_SWEEP_PAGE = 100;
export const SESSION_SWEEP_BUDGET_MS = 20_000;
/** How long a session whose task's record did not change goes without a full refresh: what the stamp cannot see (the run's events, the cost, a steer to settle, the review and check rows) is at most this old. */
export const SESSION_FULL_REFRESH_MS = 3 * 60_000;

/** `visited`: sessions refreshed in full. `skipped`: sessions the stamp showed unchanged and recent (no refresh). `due`: sessions past the age limit this pass had no room to refresh. */
export interface SweepResult { visited: number; updated: number; failed: number; complete: boolean; skipped: number; due: number }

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
export interface SweepScan {
  cursor: string | undefined; resume?: string | undefined;
  /** Sessions that were due and ran a pass out of allowance (or failed) when refreshed: they wait behind every other due session, so one cannot stand in front of the rest for good. */
  passedOver?: Set<string> | undefined;
}

interface SweepOptions { budgetMs?: number; pageSize?: number; companyId?: string; maxItems?: number; scan?: SweepScan; hasRoom?: () => boolean }
interface SweepRun {
  deps: SummaryDependencies; options: SweepOptions; now: () => Date; deadline: number; maxItems: number; scanned: number; result: SweepResult;
  log: (entry: Record<string, unknown>) => void;
  /** The sessions of the part of the list this pass walked that are past the age limit, to refresh after it. */
  due: Item[];
}
type Item = { sk?: unknown; orgId?: unknown; sessionId?: unknown; taskId?: unknown; stamp?: unknown; fullAt?: unknown };

/** No further session may be started: out of time, out of items, or the pass's own allowance is nearly spent (`hasRoom`). */
const outOfRoom = (run: SweepRun): boolean => run.now().getTime() >= run.deadline || run.scanned >= run.maxItems || run.options.hasRoom?.() === false;
/** The same for a session already counted as scanned (the due ones, after the walk): only time and the pass's allowance. */
const outOfRoomDue = (run: SweepRun): boolean => run.now().getTime() >= run.deadline || run.options.hasRoom?.() === false;

const sessionKeyOf = (item: Item): string | undefined => (typeof item.orgId === "string" && typeof item.sessionId === "string" ? `${item.orgId}#${item.sessionId}` : undefined);

/**
 * Refreshes one listed session. `"here"` when the pass ran out of allowance in it (it was not refreshed: the next pass starts at it). `"after"` when it was the first session of the pass and still ran out: it alone
 * costs more than a whole pass, so starting the next pass at it again would wedge the sweep on it for good. It counts as failed and the next pass starts after it (the next round of the list tries it again). `"failed"` when it
 * failed some other way (counted, the sweep goes on).
 */
async function refreshListed(run: SweepRun, item: Item, counted = false): Promise<false | "here" | "after" | "failed"> {
  if (!counted) run.scanned += 1;
  const { orgId, sessionId } = item;
  if (run.options.companyId !== undefined && orgId !== run.options.companyId) return false;
  if (typeof orgId !== "string" || typeof sessionId !== "string") return false;
  run.result.visited += 1;
  try { if (await refreshSessionSummary(run.deps, orgId, sessionId, { recordStamp: true }) === "updated") run.result.updated += 1; } catch (error) {
    const exhausted = error instanceof PassBudgetExhausted;
    if (exhausted && run.result.visited > 1) { run.result.visited -= 1; return "here"; }
    run.result.failed += 1;
    run.log({ event: "agent_session.sweep_refresh_failed", sessionId, error: exhausted ? "too_large" : error instanceof Error ? error.name : "unknown" });
    return exhausted ? "after" : "failed";
  }
  return false;
}

/** What the stamp says of one listed session. */
type Verdict = "changed" | "due" | "fresh";

/**
 * The verdicts of a page's sessions: ONE read of the task records (`facts.stamps`, 100 at a time) for the sessions whose row keeps a stamp, the task and the time of its last full refresh. A session whose row keeps no stamp, a source
 * that keeps no stamps and a probe that fails are all `changed`: a full refresh, as before. A pass that ran out of allowance in the probe is `undefined`: the page is read again by the next pass.
 */
async function verdictsOf(run: SweepRun, items: readonly Item[]): Promise<Map<Item, Verdict> | undefined> {
  const verdicts = new Map<Item, Verdict>();
  const stamps = run.deps.facts.stamps?.bind(run.deps.facts);
  const nowMs = run.now().getTime();
  const byOrg = new Map<string, { item: Item; taskId: string }[]>();
  for (const item of items) {
    verdicts.set(item, "changed");
    const { orgId, taskId, stamp, fullAt } = item;
    if (stamps === undefined || typeof orgId !== "string" || typeof taskId !== "string" || typeof stamp !== "string" || typeof fullAt !== "string") continue;
    if (run.options.companyId !== undefined && orgId !== run.options.companyId) continue;
    byOrg.set(orgId, [...(byOrg.get(orgId) ?? []), { item, taskId }]);
  }
  if (stamps === undefined) return verdicts;
  for (const [orgId, group] of byOrg) {
    let now: readonly (string | undefined)[];
    try { now = await stamps(orgId, group.map((entry) => entry.taskId)); } catch (error) {
      if (error instanceof PassBudgetExhausted) return undefined;
      // The probe failed: every one of these sessions is refreshed in full (a failed stamp is a reason to look, never to skip).
      run.log({ event: "agent_session.sweep_probe_failed", error: error instanceof Error ? error.name : "unknown" });
      continue;
    }
    group.forEach((entry, index) => {
      const same = now.length === group.length && now[index] !== undefined && now[index] === entry.item.stamp;
      if (!same) return;
      const age = nowMs - Date.parse(entry.item.fullAt as string);
      verdicts.set(entry.item, Number.isFinite(age) && age < SESSION_FULL_REFRESH_MS ? "fresh" : "due");
    });
  }
  return verdicts;
}

/** One page of the list, from the session `resume` names on. Returns where it stopped (the list key of the first session not refreshed) when it did not finish the page. */
async function sweepPage(run: SweepRun, items: readonly Item[], resume: string | undefined): Promise<{ stopped: false } | { stopped: true; at: string | undefined }> {
  const keyOf = (item: Item) => (typeof item.sk === "string" ? item.sk : undefined);
  const todo = items.filter((item) => { const key = keyOf(item); return !(resume !== undefined && key !== undefined && key < resume); });
  if (todo.length === 0) return { stopped: false };
  // The probe is the pass's own work (two store operations a page): it starts only with room for them.
  if (outOfRoom(run)) return { stopped: true, at: keyOf(todo[0]!) };
  const verdicts = await verdictsOf(run, todo);
  if (verdicts === undefined) return { stopped: true, at: keyOf(todo[0]!) };
  for (const item of todo) {
    const key = keyOf(item);
    const verdict = verdicts.get(item)!;
    if (verdict !== "changed") {
      // Unchanged: no refresh. It counts as scanned (the pass's cap is on what it looked at) and, when past the age limit, waits for the end of the pass.
      run.scanned += 1;
      if (verdict === "fresh") run.result.skipped += 1; else run.due.push(item);
      continue;
    }
    // A session started with no allowance left could be cut off after its summary was written but before its moments were (and those are told only on a change).
    if (outOfRoom(run)) return { stopped: true, at: key };
    const cut = await refreshListed(run, item);
    // "\u0000" sorts right after `key` and before every later key: the next pass begins with the session after this one.
    if (cut === "here" || cut === "after") return { stopped: true, at: cut === "here" || key === undefined ? key : `${key}\u0000` };
  }
  return { stopped: false };
}

/**
 * The sessions past the age limit the walk found, oldest full refresh first, with what the pass has left. A session that ran the pass out (or failed) goes behind the others (`passedOver`) until every other due session has had its turn,
 * so one that fails every time does not stand in front of the rest.
 */
async function refreshDue(run: SweepRun): Promise<void> {
  const passedOver = run.options.scan === undefined ? new Set<string>() : (run.options.scan.passedOver ??= new Set<string>());
  const oldestFirst = [...run.due].sort((a, b) => String(a.fullAt).localeCompare(String(b.fullAt)));
  let queue = oldestFirst.filter((item) => !passedOver.has(sessionKeyOf(item) ?? ""));
  if (queue.length === 0) { passedOver.clear(); queue = oldestFirst; }
  for (let at = 0; at < queue.length; at += 1) {
    const item = queue[at]!;
    if (outOfRoomDue(run)) { run.result.due += queue.length - at; return; }
    const cut = await refreshListed(run, item, true);
    if (cut === false) continue;
    const key = sessionKeyOf(item);
    if (key !== undefined) passedOver.add(key);
    // The allowance is spent (the store refuses everything now): the rest wait for the next pass.
    if (cut === "here" || cut === "after") { run.result.due += queue.length - at - 1 + (cut === "here" ? 1 : 0); return; }
  }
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
  const run: SweepRun = { deps, options, now, deadline, maxItems: options.maxItems ?? Number.POSITIVE_INFINITY, scanned: 0, result: { visited: 0, updated: 0, failed: 0, complete: true, skipped: 0, due: 0 }, log, due: [] };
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
  // The sessions that only aged are refreshed last, with what the pass has left: a session whose task changed never waits behind them.
  await refreshDue(run);
  // Delivery runs even when the refreshes ran out of time: a person waiting for a notice should not wait for the slowest session.
  try { await deps.afterSweep?.(deadline); } catch (error) { log({ event: "agent_session.after_sweep_failed", error: error instanceof Error ? error.name : "unknown" }); }
  return run.result;
}

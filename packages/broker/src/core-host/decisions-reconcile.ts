// The reconcile (run in the pass of the existing `notify-deliver` job, every 5 minutes: `withDecisionsReconcile`): the safety net under the "waiting on you" index (`core/decisions/waiting-index.ts`), and its backfill.
//
// The index is written in the transaction of each change that makes a task wait on a person, so a pending decision cannot exist without its row. This job proves that, and covers what was waiting before the index existed.
// Each pass takes the company's members in id order, from where the last pass stopped (the place is a row in the store: a deployed schedule is served by a cold instance almost every time), and for each runs the OLD full scan of
// the person's tasks (`reconcilePerson`: the same live judgement a listing makes of a card). A task that should be nominated and has no row is a MISS: its row is written, and the pass logs `decisions.index_miss` with COUNTS
// ONLY (never a task, a title or a name) and emits the `DecisionsIndexMiss` metric an alarm watches. After a first complete cycle (the backfill) a miss means some writer of a task's wait did not keep the index: that is a bug to find.
// During the backfill (before the first complete cycle) misses are the tasks that were already waiting when the index was introduced: they are logged as `decisions.index_backfill` and counted in `DecisionsIndexBackfilled`, which no alarm reads.
//
// A pass is bounded: a person's scan is the old listing's (up to 500 tasks and the tasks they were added to), so a pass does a few people only (`PERSONS_PER_PASS`), and stops before the budget could end inside one person.
// The first cycle takes as many people as the budget allows, so a company with few members is backfilled by its first pass.
import { type DocumentStore, type OrgId, type Principal } from "@agentx/contracts";
import { developerIdOf } from "../core/sessions/create.js";
import { reconcileCursorKey } from "../core/decisions/waiting-index.js";
import type { CoreService, CoreServiceName } from "./core-runtime.js";
import type { DeployedDecisionCaller } from "./dev-routes.js";
import type { ReconcileCounts } from "./deployed-decisions.js";

/** The people a normal pass reconciles (each is a scan of up to 500 tasks). The first cycle is bound by the pass's budget alone. */
export const PERSONS_PER_PASS = 10;
/** The metric a miss after the backfill adds to, and the one the backfill's own finds add to. */
export const INDEX_MISS_METRIC = "DecisionsIndexMiss";
export const INDEX_BACKFILL_METRIC = "DecisionsIndexBackfilled";

export { reconcileCursorKey };

export interface DecisionsReconcileOptions {
  companyId: OrgId;
  store: Pick<DocumentStore, "get" | "put">;
  now: () => number;
  /** The company's members now (not revoked), by person id. A list that cannot be read throws and the pass fails (it is tried again). */
  members(): Promise<readonly string[]>;
  /** The person as the company's identity knows them (undefined: not a member now). */
  principalOf(personId: string): Promise<Principal | undefined>;
  reconcilePerson(caller: DeployedDecisionCaller): Promise<ReconcileCounts | undefined>;
  log(entry: Record<string, unknown>): void;
  /** Counts a metric (the broker's embedded-metric line). Absent: only the log. */
  metric?: ((name: string, count: number) => void) | undefined;
  /** Most people one normal pass reconciles. Default `PERSONS_PER_PASS`. */
  perPass?: number | undefined;
}

/** `failed`: how many people of the current cycle could not be reconciled (a backfill is complete only when nobody of its cycle failed). */
interface Cursor { after?: string; cycles: number; backfilledAt?: string; failed?: number }

async function readCursor(store: Pick<DocumentStore, "get">, companyId: string): Promise<Cursor> {
  const row = await store.get(reconcileCursorKey(companyId));
  const after = row?.["after"], cycles = row?.["cycles"], backfilledAt = row?.["backfilledAt"], failed = row?.["failed"];
  return {
    ...(typeof after === "string" ? { after } : {}), cycles: typeof cycles === "number" && Number.isSafeInteger(cycles) ? cycles : 0, ...(typeof backfilledAt === "string" ? { backfilledAt } : {}),
    ...(typeof failed === "number" && Number.isSafeInteger(failed) && failed > 0 ? { failed } : {}),
  };
}

async function writeCursor(store: Pick<DocumentStore, "put">, companyId: string, cursor: Cursor, nowMs: number): Promise<void> {
  await store.put({ item: { ...reconcileCursorKey(companyId), entityType: "WAITING_RECONCILE_CURSOR", companyId, ...cursor, updatedAt: new Date(nowMs).toISOString() } });
}

/**
 * One CloudWatch embedded-metric entry (the shape `aws/connector-metrics.ts` writes): a dimensionless count, for the broker's own log sink to print as one JSON line (`log({...})`), so this file has no console call.
 */
export function indexMetricEntry(name: string, count: number, namespace: string): Record<string, unknown> {
  return { _aws: { Timestamp: Date.now(), CloudWatchMetrics: [{ Namespace: namespace, Dimensions: [[]], Metrics: [{ Name: name, Unit: "Count" }] }] }, component: "broker", event: "metric", ...Object.fromEntries([[name, count]]) };
}

const noCounts = (): ReconcileCounts => ({ scanned: 0, nominated: 0, cards: 0, missing: 0, missingCards: 0, repaired: 0, renewed: 0 });

/** One person's reconcile, counted into `totals`. False: it failed (logged, never a name or an id). */
async function reconcileOne(options: DecisionsReconcileOptions, personId: string, totals: ReconcileCounts): Promise<boolean> {
  try {
    const principal = await options.principalOf(personId);
    if (principal === undefined) return true;
    const counts = await options.reconcilePerson({ orgId: options.companyId, developerId: developerIdOf(principal), principal });
    if (counts !== undefined) for (const key of Object.keys(totals) as Array<keyof ReconcileCounts>) totals[key] += counts[key];
    return true;
  } catch (error) {
    options.log({ event: "decisions.reconcile_person_failed", companyId: options.companyId, error: error instanceof Error ? error.name : "unknown" });
    return false;
  }
}

/**
 * Where the next pass starts. A cycle is complete when a pass reached the last member. The first complete cycle in which every person was reconciled is the backfill: until it ends, listings read the old way
 * (`waitingIndexBackfilled`), so a person whose scan failed is never left without the rows of tasks that were waiting before the index (the next cycle tries everyone again).
 */
function nextCursor(cursor: Cursor, pass: { finished: boolean; last: string | undefined; failed: number; nowIso: string }): Cursor {
  const cycleFailed = (cursor.failed ?? 0) + pass.failed;
  const backfilledAt = cursor.backfilledAt ?? (pass.finished && cycleFailed === 0 ? pass.nowIso : undefined);
  const kept = backfilledAt === undefined ? {} : { backfilledAt };
  if (pass.finished) return { cycles: cursor.cycles + 1, ...kept };
  return { ...(pass.last === undefined ? {} : { after: pass.last }), cycles: cursor.cycles, ...kept, ...(cycleFailed === 0 ? {} : { failed: cycleFailed }) };
}

/** The pass's missing rows, counts only: during the backfill they are the tasks that waited before the index (no alarm); after it, a writer that did not keep the index (the miss metric). */
function reportMisses(options: DecisionsReconcileOptions, totals: ReconcileCounts, backfilling: boolean, persons: number): void {
  if (totals.missing === 0) return;
  options.log({ event: backfilling ? "decisions.index_backfill" : "decisions.index_miss", companyId: options.companyId, missing: totals.missing, missingCards: totals.missingCards, repaired: totals.repaired, nominated: totals.nominated, scanned: totals.scanned, persons });
  options.metric?.(backfilling ? INDEX_BACKFILL_METRIC : INDEX_MISS_METRIC, totals.missing);
}

export function createDecisionsReconcileService(options: DecisionsReconcileOptions): CoreService {
  const { companyId } = options;
  return {
    async pass({ budgetMs }) {
      const startedAt = options.now();
      const deadline = startedAt + budgetMs;
      const cursor = await readCursor(options.store, companyId);
      const backfilling = cursor.backfilledAt === undefined;
      const cap = backfilling ? Number.POSITIVE_INFINITY : options.perPass ?? PERSONS_PER_PASS;
      const everyone = [...new Set(await options.members())].sort();
      const todo = everyone.filter((personId) => cursor.after === undefined || personId > cursor.after);
      const totals = noCounts();
      let reached = 0, failed = 0, last: string | undefined;
      for (const personId of todo) {
        // Stop before a person's scan could outlast the pass: the mean of what this pass has spent on each, with room.
        const spent = options.now() - startedAt;
        if (reached >= cap || (reached > 0 && options.now() + (spent / reached) * 1.5 > deadline) || options.now() >= deadline) break;
        last = personId;
        reached += 1;
        if (!(await reconcileOne(options, personId, totals))) failed += 1;
      }
      const finished = last === undefined ? todo.length === 0 : last === todo.at(-1);
      await writeCursor(options.store, companyId, nextCursor(cursor, { finished, last, failed, nowIso: new Date(options.now()).toISOString() }), options.now());
      reportMisses(options, totals, backfilling, reached);
      const report = { persons: reached, failed, cycleComplete: finished, backfilling, ...totals };
      options.log({ event: "decisions.reconcile_pass", companyId, ...report });
      return report;
    },
  };
}

/**
 * The reconcile starts only with at least this much of the pass left (a person's scan is a few hundred reads): the most it takes (`DECISIONS_RECONCILE_MAX_MS`), so a pass that starts it has the room the scan assumes.
 * The deployed `notify-deliver` pass is 20 s (30 s function, 10 s exit margin), after the notices and the task-end reconcile: it was 15 s here, and was never reached when the pass was 10 s.
 */
export const DECISIONS_RECONCILE_MIN_MS = 8_000;
/**
 * The most of a pass the reconcile takes. A scheduled run gives each company's job what is LEFT of the run's budget (`handleScheduledJob`), so a reconcile that took all of it would leave nothing for the notices of the companies
 * after this one in the run. Listings read the old way until the backfill has ended (`waitingIndexBackfilled`), so a slower backfill is never a missing card.
 */
export const DECISIONS_RECONCILE_MAX_MS = 8_000;

/**
 * The services with the reconcile run in the pass of the always-wired `notify-deliver` job (every 5 minutes), AFTER the notices, with what is left of the pass up to `DECISIONS_RECONCILE_MAX_MS`: it needs no schedule of its own (so no
 * new rule in the deployed template), and neither this company's notices nor the next companies' in the same run are starved by it. A failure of the reconcile is logged and never fails the notices.
 */
export function withDecisionsReconcile(
  services: Partial<Record<CoreServiceName, CoreService>>,
  input: { reconcile: CoreService | undefined; companyId: string; now: () => number; log: (entry: Record<string, unknown>) => void },
): Partial<Record<CoreServiceName, CoreService>> {
  const { reconcile } = input;
  if (reconcile === undefined) return services;
  const notices = services["notify-deliver"];
  return {
    ...services,
    "notify-deliver": {
      async pass(options) {
        const started = input.now();
        const report = notices === undefined ? { skipped: "no_notification_transport" } : await notices.pass(options);
        const left = options.budgetMs - (input.now() - started);
        if (left < DECISIONS_RECONCILE_MIN_MS) return report;
        const reconciled = await reconcile.pass({ budgetMs: Math.min(left, DECISIONS_RECONCILE_MAX_MS) }).catch((error: unknown) => {
          input.log({ event: "decisions.reconcile_failed", companyId: input.companyId, error: error instanceof Error ? error.name : "unknown" });
          return undefined;
        });
        return { ...report, ...(reconciled === undefined ? {} : { decisionsReconcile: reconciled }) };
      },
    },
  };
}

// The reconcile (run in the pass of the existing `notify-deliver` job, every 5 minutes: `withDecisionsReconcile`): the safety net under the "waiting on you" index (`core/decisions/waiting-index.ts`), and its backfill.
//
// The index is written in the transaction of each change that makes a task wait on a person, so a pending decision cannot exist without its row. This job proves that, and covers what was waiting before the index existed.
// Each pass takes the company's members in id order, from where the last pass stopped (the place is a row in the store: a deployed schedule is served by a cold instance almost every time), and for each runs the OLD full scan of
// the person's tasks (`reconcilePerson`: the same live judgement a listing makes of a card). A task that should be nominated and has no row is a MISS: its row is written, and the pass logs `decisions.index_miss` with COUNTS
// ONLY (never a task, a title or a name) and emits the `DecisionsIndexMiss` metric an alarm watches. After a first complete cycle (the backfill) a miss means some writer of a task's wait did not keep the index: that is a bug to find.
// A miss is counted only when the scan wrote the row and then read the task again, still waiting at that revision: a card decided while the scan ran is no miss (its row went with the decision).
// The cursor row is written only over the write count the pass last saw (`Fence`): a pass that is overtaken by another at the same time stops and writes nothing more.
// During the backfill (before the first complete cycle) misses are the tasks that were already waiting when the index was introduced: they are logged as `decisions.index_backfill` and counted in `DecisionsIndexBackfilled`, which no alarm reads.
//
// A pass is bounded: a person's scan is the old listing's (up to 500 tasks and the tasks they were added to), so a pass does a few people only (`PERSONS_PER_PASS`), and stops before the budget could end inside one person.
// The first cycle takes as many people as the budget allows, so a company with few members is backfilled by its first pass.
// A person's scan is itself resumable: it runs in chunks (a page of 25 tasks, or 25 rows), and after each chunk the place in it (`scan` in the cursor row: the person, the part, the page cursor) is saved. A scan that does not
// finish in the pass's time carries on from there in the next pass, so a person with a slow scan (more than a whole pass) still advances, a chunk at a time, and never stalls the backfill (or the cycle) at them.
import { type DocumentStore, type OrgId, type Principal, when } from "@agentx/contracts";
import { developerIdOf } from "../core/sessions/create.js";
import { reconcileCursorKey } from "../core/decisions/waiting-index.js";
import type { CoreService, CoreServiceName } from "./core-runtime.js";
import type { DeployedDecisionCaller } from "./dev-routes.js";
import type { PersonScanOptions, PersonScanResume, ReconcileCounts, ReconcileResult } from "./deployed-decisions.js";

/** A person's scan goes on into another chunk only with at least this much of the pass left: a chunk (25 tasks judged, or 25 rows) takes a second or two. */
export const SCAN_CHUNK_ALLOWANCE_MS = 2_000;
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
  /** One person's reconcile, bounded by `scan` (it stops between chunks when there is no room, and says where: `resume`). */
  reconcilePerson(caller: DeployedDecisionCaller, scan?: PersonScanOptions): Promise<ReconcileResult | undefined>;
  log(entry: Record<string, unknown>): void;
  /** Counts a metric (the broker's embedded-metric line). Absent: only the log. */
  metric?: ((name: string, count: number) => void) | undefined;
  /** Most people one normal pass reconciles. Default `PERSONS_PER_PASS`. */
  perPass?: number | undefined;
}

/** The person whose scan is part done, and where it stopped (`PersonScanResume`). Counts and a page cursor only. */
type InProgress = PersonScanResume & { personId: string };

/** `failed`: how many people of the current cycle could not be reconciled (a backfill is complete only when nobody of its cycle failed). `scan`: the person after `after` whose scan stopped part way. */
interface Cursor { after?: string; cycles: number; backfilledAt?: string; failed?: number; scan?: InProgress; /** The row's write count: a write is made only over the count it was read at (see `Fence`). */ rev?: number }

const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function scanOf(value: unknown): InProgress | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const { personId, phase, cursor, read, calls } = value as Record<string, unknown>;
  if (typeof personId !== "string" || (phase !== "tasks" && phase !== "involved" && phase !== "confirm") || !count(read) || !count(calls) || (cursor !== undefined && typeof cursor !== "string")) return undefined;
  return { personId, phase, ...(typeof cursor === "string" ? { cursor } : {}), read, calls };
}

async function readCursor(store: Pick<DocumentStore, "get">, companyId: string): Promise<Cursor> {
  const row = await store.get(reconcileCursorKey(companyId));
  const after = row?.["after"], cycles = row?.["cycles"], backfilledAt = row?.["backfilledAt"], failed = row?.["failed"], scan = scanOf(row?.["scan"]), rev = row?.["rev"];
  return {
    ...(typeof rev === "number" && Number.isSafeInteger(rev) && rev >= 0 ? { rev } : {}),
    ...(typeof after === "string" ? { after } : {}), cycles: typeof cycles === "number" && Number.isSafeInteger(cycles) ? cycles : 0, ...(typeof backfilledAt === "string" ? { backfilledAt } : {}),
    ...(typeof failed === "number" && Number.isSafeInteger(failed) && failed > 0 ? { failed } : {}), ...(scan === undefined ? {} : { scan }),
  };
}

/**
 * The pass's hold on the cursor row. Two passes can run at once (an event delivered twice, a retry of a run that was only slow), and each reads the row, works, and writes it: without a check the slower one writes an old
 * place over a newer one (the place goes back, or the end of the backfill is written over and lost). Each write is made only over the write count (`rev`) the pass last saw and adds one; a pass whose write is refused
 * has been overtaken: it stops (what it did is safe to repeat: rows are written only where there is none) and writes nothing more.
 */
interface Fence { rev: number | undefined; lost: boolean }

async function writeCursor(store: Pick<DocumentStore, "put">, companyId: string, cursor: Cursor, nowMs: number, fence: Fence): Promise<void> {
  if (fence.lost) return;
  const { rev: _read, ...place } = cursor;
  void _read;
  const next = (fence.rev ?? 0) + 1;
  // A row from before the count has none: it is written over once, then it has one.
  const condition = fence.rev === undefined ? when.or(when.absent(), when.notExists("rev")) : when.eq("rev", fence.rev);
  const written = await store.put({ item: { ...reconcileCursorKey(companyId), entityType: "WAITING_RECONCILE_CURSOR", companyId, ...place, rev: next, updatedAt: new Date(nowMs).toISOString() }, condition });
  if (written.applied) fence.rev = next; else fence.lost = true;
}

/**
 * One CloudWatch embedded-metric entry (the shape `aws/connector-metrics.ts` writes): a dimensionless count, for the broker's own log sink to print as one JSON line (`log({...})`), so this file has no console call.
 */
export function indexMetricEntry(name: string, count: number, namespace: string): Record<string, unknown> {
  return { _aws: { Timestamp: Date.now(), CloudWatchMetrics: [{ Namespace: namespace, Dimensions: [[]], Metrics: [{ Name: name, Unit: "Count" }] }] }, component: "broker", event: "metric", ...Object.fromEntries([[name, count]]) };
}

const noCounts = (): ReconcileCounts => ({ scanned: 0, nominated: 0, cards: 0, missing: 0, missingCards: 0, repaired: 0, renewed: 0 });

/**
 * One person's reconcile (or the next chunk of it, `scan.resume`), counted into `totals`. `ok` false: it failed (logged, never a name or an id). `resume`: it stopped for want of room, part done, and says where.
 */
async function reconcileOne(options: DecisionsReconcileOptions, personId: string, totals: ReconcileCounts, scan: PersonScanOptions): Promise<{ ok: boolean; resume?: PersonScanResume | undefined }> {
  try {
    const principal = await options.principalOf(personId);
    if (principal === undefined) return { ok: true };
    const result = await options.reconcilePerson({ orgId: options.companyId, developerId: developerIdOf(principal), principal }, scan);
    if (result !== undefined) for (const key of Object.keys(totals) as Array<keyof ReconcileCounts>) totals[key] += result[key];
    return { ok: true, resume: result?.resume };
  } catch (error) {
    options.log({ event: "decisions.reconcile_person_failed", companyId: options.companyId, error: error instanceof Error ? error.name : "unknown" });
    return { ok: false };
  }
}

/**
 * Where the next pass starts. A cycle is complete when a pass reached the last member. The first complete cycle in which every person was reconciled is the backfill: until it ends, listings read the old way
 * (`waitingIndexBackfilled`), so a person whose scan failed is never left without the rows of tasks that were waiting before the index (the next cycle tries everyone again).
 */
function nextCursor(cursor: Cursor, pass: { finished: boolean; last: string | undefined; failed: number; nowIso: string; scan?: InProgress | undefined }): Cursor {
  const cycleFailed = (cursor.failed ?? 0) + pass.failed;
  const backfilledAt = cursor.backfilledAt ?? (pass.finished && cycleFailed === 0 ? pass.nowIso : undefined);
  const kept = backfilledAt === undefined ? {} : { backfilledAt };
  if (pass.finished) return { cycles: cursor.cycles + 1, ...kept };
  // The place is the last person reconciled, or, when this pass reconciled no one to the end, where it was (a pass that did nothing keeps its place).
  const after = pass.last ?? cursor.after;
  return { ...(after === undefined ? {} : { after }), cycles: cursor.cycles, ...kept, ...(cycleFailed === 0 ? {} : { failed: cycleFailed }), ...(pass.scan === undefined ? {} : { scan: pass.scan }) };
}

/** The pass's missing rows, counts only: during the backfill they are the tasks that waited before the index (no alarm); after it, a writer that did not keep the index (the miss metric). */
function reportMisses(options: DecisionsReconcileOptions, totals: ReconcileCounts, backfilling: boolean, persons: number): void {
  if (totals.missing === 0) return;
  options.log({ event: backfilling ? "decisions.index_backfill" : "decisions.index_miss", companyId: options.companyId, missing: totals.missing, missingCards: totals.missingCards, repaired: totals.repaired, nominated: totals.nominated, scanned: totals.scanned, persons });
  options.metric?.(backfilling ? INDEX_BACKFILL_METRIC : INDEX_MISS_METRIC, totals.missing);
}

/** What the people of a pass came to: how many were reached, how many failed, the last one reconciled to the end, and the one whose scan is part done (the pass stopped inside it). */
interface TurnResult { reached: number; failed: number; last: string | undefined; partial: InProgress | undefined }

/** The people of a pass, in id order, each reconciled (or carried on) until the pass has no room: counted into `input.totals`. */
async function reconcileInTurn(options: DecisionsReconcileOptions, input: { todo: readonly string[]; cursor: Cursor; cap: number; startedAt: number; deadline: number; totals: ReconcileCounts; fence: Fence }): Promise<TurnResult> {
  const { cursor, deadline, fence } = input;
  const turn: TurnResult = { reached: 0, failed: 0, last: undefined, partial: undefined };
  for (const personId of input.todo) {
    // Stop before a person's scan could outlast the pass: the mean of what this pass has spent on each, with room. (The first person's scan is bounded by its own chunks, below.)
    const spent = options.now() - input.startedAt;
    if (fence.lost || turn.reached >= input.cap || (turn.reached > 0 && options.now() + (spent / turn.reached) * 1.5 > deadline) || options.now() >= deadline) break;
    turn.reached += 1;
    // The person whose scan was part done carries on from there (a person who is not the next in line any more starts again).
    const resume = cursor.scan?.personId === personId ? cursor.scan : undefined;
    const outcome = await reconcileOne(options, personId, input.totals, {
      ...(resume === undefined ? {} : { resume }),
      hasRoom: () => !fence.lost && options.now() + SCAN_CHUNK_ALLOWANCE_MS <= deadline,
      // Saved after each chunk, so a pass that is cut inside this person still leaves their place.
      checkpoint: async (place) => { await writeCursor(options.store, options.companyId, nextCursor(cursor, { finished: false, last: turn.last, failed: turn.failed, nowIso: "", scan: { personId, ...place } }), options.now(), fence); },
    });
    if (outcome.resume !== undefined) { turn.partial = { personId, ...outcome.resume }; break; }
    turn.last = personId;
    if (!outcome.ok) turn.failed += 1;
  }
  return turn;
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
      const fence: Fence = { rev: cursor.rev, lost: false };
      const { reached, failed, last, partial } = await reconcileInTurn(options, { todo, cursor, cap, startedAt, deadline, totals, fence });
      const finished = partial === undefined && (last === undefined ? todo.length === 0 : last === todo.at(-1));
      // A pass that reached no one (no room at all) keeps the place it was given: the scan part done is not lost with it.
      const keptScan = partial ?? (reached === 0 ? cursor.scan : undefined);
      await writeCursor(options.store, companyId, nextCursor(cursor, { finished, last, failed, nowIso: new Date(options.now()).toISOString(), scan: keptScan }), options.now(), fence);
      if (fence.lost) options.log({ event: "decisions.reconcile_overtaken", companyId });
      reportMisses(options, totals, backfilling, reached);
      const report = { persons: reached, failed, cycleComplete: finished && !fence.lost, partial: partial !== undefined, backfilling, overtaken: fence.lost, ...totals };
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

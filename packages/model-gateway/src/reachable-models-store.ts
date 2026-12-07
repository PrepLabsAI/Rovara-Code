// The per-company reachable-models records (C-DISCOVER), kept in the gateway's company-records table under the company's own partition (`CO#[issuer, company]`): the same table, key shape and serving-role grant as the
// company's limits and AI choice, so no new table or permission. Two items per company:
//   `REACHABLE#models`  the snapshot as one JSON text (a snapshot is at most ~200 models, far under the 400 KB item limit) with its time and version. A read is strict: an item that does not parse as exactly this
//                       company's snapshot reads as none (the next refresh rewrites it), never as a partial list. A write may be conditional on the `takenAt` it was made from, so a refresh cannot overwrite a
//                       notice that landed after it read (a refused call marks its model in the stored snapshot).
//   `REACHABLE#budget`  the company's model checks of the current UTC day (`day`, `checks`, `micros`), reserved before each paid check and settled after it with a conditional update (so the cap holds across serving
//                       tasks and restarts), and the time the last refresh failed (`failedAt`, for the ten minute back-off). One item, rewritten in place: it never grows and is never deleted.
import { GATEWAY_COMPANY_KEY_PREFIX, GATEWAY_COMPANY_RECORDS } from "./deploy.js";
import type { Dynamo, Expr, Item } from "./dynamo.js";
import { COMPANY, whole } from "./model-gateway-token.js";
import { parseReachableSnapshot, REACHABLE_VERSION, type ReachableSnapshot } from "@preplabsai/rovara-gateway-client/reachable-models";

export const REACHABLE_SORT_KEY = GATEWAY_COMPANY_RECORDS.reachableModels;
export const REACHABLE_BUDGET_SORT_KEY = GATEWAY_COMPANY_RECORDS.reachableBudget;
/** What one company's model checks may cost in one UTC day: at most this many checks or this much money (micro-dollars), whichever comes first. */
export const REACHABLE_DAILY_CHECKS = 36;
export const REACHABLE_DAILY_MICROS = 2_000_000;
const partition = (iss: string, cid: string): string => `${GATEWAY_COMPANY_KEY_PREFIX}${JSON.stringify([iss, cid])}`;
const dayOf = (nowMs: number): string => new Date(nowMs).toISOString().slice(0, 10);
/** The stored text is never larger than this (DynamoDB's item limit is 400 KB; a snapshot of REACHABLE_MODELS_MAX models is about a third of that). */
const SNAPSHOT_TEXT_MAX = 300_000;

/** What a write is conditional on: the stored `takenAt` it was made from (a number), no item at all (undefined), or an item with no readable time (null). */
export type ReachableStamp = number | null | undefined;
export interface ReachableLoad { snapshot: ReachableSnapshot | undefined; stamp: ReachableStamp }
/** One check's hold on the day's budget (settled to what the check really cost). */
export interface CheckReservation { iss: string; cid: string; day: string }
export interface CheckLimits { checks: number; micros: number }
const DAILY: CheckLimits = { checks: REACHABLE_DAILY_CHECKS, micros: REACHABLE_DAILY_MICROS };

export interface ReachableStore {
  read(iss: string, cid: string, signal?: AbortSignal): Promise<ReachableSnapshot | undefined>;
  /** The snapshot and the stamp a conditional write must name. */
  load(iss: string, cid: string, signal?: AbortSignal): Promise<ReachableLoad>;
  /** Stores the snapshot. With `expect`: only when the stored item still has that stamp (false: someone wrote since, nothing was changed). Without: always. */
  write(iss: string, cid: string, snapshot: ReachableSnapshot, signal?: AbortSignal, expect?: { stamp: ReachableStamp }): Promise<boolean>;
  /** Holds one check of at most `micros` against the company's UTC day (atomically: checks and money both under the limits). Undefined: the day's budget is used up. */
  reserveCheck(iss: string, cid: string, micros: number, nowMs: number, signal?: AbortSignal, limits?: CheckLimits): Promise<CheckReservation | undefined>;
  /** Adds `delta` micro-dollars (negative: gives back) to the day the check was reserved in. Never touches another day. */
  settleCheck(reservation: CheckReservation, delta: number, signal?: AbortSignal): Promise<void>;
  /** Notes that a refresh failed at `nowMs` (the ten minute back-off reads it). */
  markFailed(iss: string, cid: string, nowMs: number, signal?: AbortSignal): Promise<void>;
  /** When the last refresh failed (undefined: never, or not readable). */
  failedAt(iss: string, cid: string, signal?: AbortSignal): Promise<number | undefined>;
}

function readItem(item: Item | undefined, pk: string, cid: string): ReachableLoad {
  if (item === undefined) return { snapshot: undefined, stamp: undefined };
  const stamp = whole(item.takenAt) ? item.takenAt : null;
  if (item.pk !== pk || item.sk !== REACHABLE_SORT_KEY || item.v !== REACHABLE_VERSION || typeof item.snapshot !== "string" || item.snapshot.length > SNAPSHOT_TEXT_MAX) return { snapshot: undefined, stamp };
  let value: unknown;
  try { value = JSON.parse(item.snapshot) as unknown; } catch { return { snapshot: undefined, stamp }; }
  const snapshot = parseReachableSnapshot(value);
  return { snapshot: snapshot !== undefined && snapshot.companyId === cid ? snapshot : undefined, stamp };
}
function textOf(cid: string, snapshot: ReachableSnapshot): string {
  if (!COMPANY.test(cid) || snapshot.companyId !== cid || !whole(snapshot.takenAt)) throw new Error("not this company's snapshot");
  const text = JSON.stringify(snapshot);
  if (text.length > SNAPSHOT_TEXT_MAX) throw new Error("snapshot too large");
  return text;
}

export class DynamoReachableStore implements ReachableStore {
  constructor(private readonly db: Dynamo, private readonly table: string) {}
  async load(iss: string, cid: string, signal?: AbortSignal): Promise<ReachableLoad> {
    if (!COMPANY.test(cid)) return { snapshot: undefined, stamp: undefined };
    const pk = partition(iss, cid);
    return readItem(await this.db.get(this.table, { pk, sk: REACHABLE_SORT_KEY }, { consistent: true, ...(signal === undefined ? {} : { signal }) }), pk, cid);
  }
  async read(iss: string, cid: string, signal?: AbortSignal): Promise<ReachableSnapshot | undefined> { return (await this.load(iss, cid, signal)).snapshot; }
  async write(iss: string, cid: string, snapshot: ReachableSnapshot, signal?: AbortSignal, expect?: { stamp: ReachableStamp }): Promise<boolean> {
    const text = textOf(cid, snapshot);
    const stamp = expect?.stamp;
    const condition: ((e: Expr) => string) | undefined = expect === undefined ? undefined
      : stamp === undefined ? (e) => `attribute_not_exists(${e.name("pk")})`
        : stamp === null ? (e) => `attribute_exists(${e.name("pk")}) AND attribute_not_exists(${e.name("takenAt")})`
          : (e) => `${e.name("takenAt")} = ${e.value(stamp)}`;
    return this.db.put(this.table, { pk: partition(iss, cid), sk: REACHABLE_SORT_KEY, v: REACHABLE_VERSION, companyId: cid, takenAt: snapshot.takenAt, snapshot: text }, condition, signal === undefined ? {} : { signal });
  }
  async reserveCheck(iss: string, cid: string, micros: number, nowMs: number, signal?: AbortSignal, limits: CheckLimits = DAILY): Promise<CheckReservation | undefined> {
    if (!COMPANY.test(cid) || !whole(micros) || micros > limits.micros || limits.checks < 1) return undefined;
    const key = { pk: partition(iss, cid), sk: REACHABLE_BUDGET_SORT_KEY };
    const day = dayOf(nowMs);
    const options = signal === undefined ? {} : { signal };
    // Two attempts: add to today's count under both limits; or start today (there is no day yet, or the stored day is an earlier one: the day only moves forward, so a task whose clock runs behind cannot reset the count). A second task may start the day between the two, so the first is tried again once.
    for (let round = 0; round < 2; round++) {
      const added = await this.db.update(this.table, key,
        (e) => `SET ${e.name("checks")} = ${e.name("checks")} + ${e.value(1)}, ${e.name("micros")} = ${e.name("micros")} + ${e.value(micros)}`,
        (e) => `${e.name("day")} = ${e.value(day)} AND ${e.name("checks")} <= ${e.value(limits.checks - 1)} AND ${e.name("micros")} <= ${e.value(limits.micros - micros)}`, options);
      if (added) return { iss, cid, day };
      const started = await this.db.update(this.table, key,
        (e) => `SET ${e.name("day")} = ${e.value(day)}, ${e.name("checks")} = ${e.value(1)}, ${e.name("micros")} = ${e.value(micros)}, ${e.name("v")} = ${e.value(1)}, ${e.name("companyId")} = ${e.value(cid)}`,
        (e) => `attribute_not_exists(${e.name("day")}) OR ${e.name("day")} < ${e.value(day)}`, options);
      if (started) return { iss, cid, day };
    }
    return undefined;
  }
  async settleCheck(reservation: CheckReservation, delta: number, signal?: AbortSignal): Promise<void> {
    if (!Number.isSafeInteger(delta) || delta === 0) return;
    await this.db.update(this.table, { pk: partition(reservation.iss, reservation.cid), sk: REACHABLE_BUDGET_SORT_KEY },
      (e) => `SET ${e.name("micros")} = ${e.name("micros")} + ${e.value(delta)}`, (e) => `${e.name("day")} = ${e.value(reservation.day)}`, signal === undefined ? {} : { signal });
  }
  async markFailed(iss: string, cid: string, nowMs: number, signal?: AbortSignal): Promise<void> {
    if (!COMPANY.test(cid)) return;
    await this.db.update(this.table, { pk: partition(iss, cid), sk: REACHABLE_BUDGET_SORT_KEY }, (e) => `SET ${e.name("failedAt")} = ${e.value(nowMs)}, ${e.name("v")} = ${e.value(1)}, ${e.name("companyId")} = ${e.value(cid)}`, undefined, signal === undefined ? {} : { signal });
  }
  async failedAt(iss: string, cid: string, signal?: AbortSignal): Promise<number | undefined> {
    if (!COMPANY.test(cid)) return undefined;
    const item = await this.db.get(this.table, { pk: partition(iss, cid), sk: REACHABLE_BUDGET_SORT_KEY }, { consistent: true, ...(signal === undefined ? {} : { signal }) });
    return item !== undefined && whole(item.failedAt) ? item.failedAt : undefined;
  }
}

/** An in-memory store (tests and a gateway with no records table). It keeps the same rules as the table: the conditional write, the day's budget and the failure time. */
export class MemoryReachableStore implements ReachableStore {
  readonly #items = new Map<string, string>();
  readonly #budget = new Map<string, { day: string; checks: number; micros: number; failedAt?: number }>();
  async load(iss: string, cid: string): Promise<ReachableLoad> {
    const text = this.#items.get(partition(iss, cid));
    if (text === undefined) return { snapshot: undefined, stamp: undefined };
    const snapshot = parseReachableSnapshot(JSON.parse(text) as unknown);
    return { snapshot, stamp: (JSON.parse(text) as { takenAt?: unknown }).takenAt as number };
  }
  async read(iss: string, cid: string): Promise<ReachableSnapshot | undefined> { return (await this.load(iss, cid)).snapshot; }
  async write(iss: string, cid: string, snapshot: ReachableSnapshot, _signal?: AbortSignal, expect?: { stamp: ReachableStamp }): Promise<boolean> {
    if (expect !== undefined && (await this.load(iss, cid)).stamp !== expect.stamp) return false;
    this.#items.set(partition(iss, cid), JSON.stringify(snapshot));
    return true;
  }
  async reserveCheck(iss: string, cid: string, micros: number, nowMs: number, _signal?: AbortSignal, limits: CheckLimits = DAILY): Promise<CheckReservation | undefined> {
    if (!whole(micros) || micros > limits.micros || limits.checks < 1) return undefined;
    const key = partition(iss, cid); const day = dayOf(nowMs);
    const row = this.#budget.get(key);
    if (row !== undefined && row.day > day) return undefined; // the day only moves forward: a clock behind the stored day cannot reset the count
    if (row === undefined || row.day !== day) { this.#budget.set(key, { ...(row?.failedAt === undefined ? {} : { failedAt: row.failedAt }), day, checks: 1, micros }); return { iss, cid, day }; }
    if (row.checks > limits.checks - 1 || row.micros > limits.micros - micros) return undefined;
    row.checks += 1; row.micros += micros;
    return { iss, cid, day };
  }
  async settleCheck(reservation: CheckReservation, delta: number): Promise<void> {
    const row = this.#budget.get(partition(reservation.iss, reservation.cid));
    if (row !== undefined && row.day === reservation.day && Number.isSafeInteger(delta)) row.micros += delta;
  }
  async markFailed(iss: string, cid: string, nowMs: number): Promise<void> {
    const key = partition(iss, cid); const row = this.#budget.get(key);
    if (row === undefined) this.#budget.set(key, { day: "", checks: 0, micros: 0, failedAt: nowMs }); else row.failedAt = nowMs;
  }
  async failedAt(iss: string, cid: string): Promise<number | undefined> { return this.#budget.get(partition(iss, cid))?.failedAt; }
  /** Today's checks and micro-dollars as held (tests). */
  spent(iss: string, cid: string): { day: string; checks: number; micros: number } | undefined { const row = this.#budget.get(partition(iss, cid)); return row === undefined ? undefined : { day: row.day, checks: row.checks, micros: row.micros }; }
}

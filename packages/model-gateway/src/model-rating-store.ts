// What the gateway knows a model is good for: ratings per model and job, each with its source and its date. Home: the prices table, one item per model, `CATALOG#RATING#<rating name>` under pk "PRICES"
// (no other item is touched). The rating name is the model's canonical name (model-rating-view.ts `ratingNameOf`), so one model offered over two routes is one item.
//
//   RatingItem { model, version, jobs: { [job]: JobRating } }
//   JobRating  { band: full | light | none, source, at, score?, evidence?, reason?, actor? }
//   source     stop-gap         the typed first guess (the ratings table of the model policy, release-model-register.ts, through the generated file in the shared client package). Never stored: the view reads it as the floor.
//              gating-test      the gating test measured it (score, and the run that did).
//              real-tasks       enough real tasks showed it (score, and the evidence window).
//              operator-removed an operator took the rating away (band none, with a reason and the operator's own identity).
//
// WHO MAY WRITE. Found facts and measured facts are written by programs; a person only takes away.
//   RatingRaiser            writeMeasured: the gating-test runner and the real-task evidence check. The only writes that can leave a band above none, and the only ones that carry a band at all. One audit row in the same transaction.
//   OperatorRatingRemover   removeRating: an operator, with a reason, one audit row in the same transaction. It takes no band: what it writes is always "none". There is no command that writes "full".
// The two are separate classes so that a caller holding one cannot do the other's work; both refuse, at run time, what their types already refuse.
import { randomUUID } from "node:crypto";
import { PRICES_PARTITION } from "./dynamo-prices.js";
import { TransactionRefused, type Dynamo, type Item, type Plain } from "./dynamo.js";
import { record, whole } from "./model-gateway-token.js";
import { OPERATOR_ARN, validReason } from "./model-catalog-store.js";

export const RATING_JOBS = ["plan_check", "code_review", "security_review", "build", "quick"] as const;
export type RatingJob = typeof RATING_JOBS[number];
export const RATING_BANDS = ["full", "light", "none"] as const;
export type RatingBand = typeof RATING_BANDS[number];
export const RATING_SOURCES = ["stop-gap", "gating-test", "real-tasks", "operator-removed"] as const;
export type RatingSource = typeof RATING_SOURCES[number];
/** The sources a stored rating can have (the stop-gap one is the seed's, never written). */
export type StoredRatingSource = Exclude<RatingSource, "stop-gap">;
/** The sources that may leave a band above none. */
export type MeasuredSource = "gating-test" | "real-tasks";

export const isRatingJob = (value: unknown): value is RatingJob => (RATING_JOBS as readonly unknown[]).includes(value);
export const isRatingBand = (value: unknown): value is RatingBand => (RATING_BANDS as readonly unknown[]).includes(value);

/** What a model scored on the gating test or in real tasks: caught of the planted, wrong blocks of the correct. The strength order comes from this. */
export interface RatingScore { caught: number; of: number; wrongBlocks: number; ofCorrect: number }
/** Facts of the measurement, as text, numbers and flags: ids, digests and counts, never case text. */
export type RatingEvidence = Readonly<Record<string, string | number | boolean>>;
export interface JobRating {
  band: RatingBand;
  source: StoredRatingSource;
  /** When it was written: an ISO time. */
  at: string;
  score?: RatingScore;
  evidence?: RatingEvidence;
  /** operator-removed only: why, and who (the operator's own AWS identity). */
  reason?: string;
  actor?: string;
}
export interface RatingItem { model: string; version: number; jobs: Partial<Record<RatingJob, JobRating>> }

const NAME = /^[a-z0-9][a-z0-9._:-]{0,127}$/u;
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u;
const EVIDENCE_KEYS_MAX = 24;
const text = (value: unknown, max: number): value is string => typeof value === "string" && value.length >= 1 && value.length <= max && ![...value].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
export const validRatingName = (value: unknown): value is string => typeof value === "string" && NAME.test(value);

function validScore(value: unknown): value is RatingScore {
  const s = record(value);
  return s !== undefined && whole(s.caught) && whole(s.of) && whole(s.wrongBlocks) && whole(s.ofCorrect) && s.caught <= s.of && s.wrongBlocks <= s.ofCorrect && s.of <= 1_000_000 && s.ofCorrect <= 1_000_000;
}
function validEvidence(value: unknown): value is RatingEvidence {
  const e = record(value);
  if (e === undefined || Object.keys(e).length > EVIDENCE_KEYS_MAX) return false;
  return Object.entries(e).every(([key, v]) => /^[A-Za-z][A-Za-z0-9]{0,31}$/u.test(key) && (typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v)) || text(v, 256)));
}
/** A stored job rating, exactly: a source with its own rules (a measurement carries a score; a removal carries its reason and actor and is band none; nothing stored is stop-gap). */
export function validJobRating(value: unknown): value is JobRating {
  const r = record(value);
  if (r === undefined || !isRatingBand(r.band) || typeof r.at !== "string" || !TIME.test(r.at)) return false;
  if (r.score !== undefined && !validScore(r.score)) return false;
  if (r.evidence !== undefined && !validEvidence(r.evidence)) return false;
  if (r.source === "operator-removed") return r.band === "none" && validReason(r.reason) && typeof r.actor === "string" && OPERATOR_ARN.test(r.actor) && r.score === undefined;
  if (r.source !== "gating-test" && r.source !== "real-tasks") return false;
  return r.reason === undefined && r.actor === undefined && r.score !== undefined;
}
export function validRatingItem(value: unknown): value is RatingItem {
  const item = record(value);
  const jobs = record(item?.jobs);
  if (item === undefined || jobs === undefined || !validRatingName(item.model) || !whole(item.version)) return false;
  return Object.entries(jobs).every(([job, rating]) => isRatingJob(job) && validJobRating(rating));
}

const ITEM_PREFIX = "CATALOG#RATING#";
const itemKey = (model: string) => ({ pk: PRICES_PARTITION, sk: `${ITEM_PREFIX}${model}` });
/** The last key of a `#`-ended prefix's range (the form the table's other readers use). */
const prefixEnd = (prefix: string): string => `${prefix.slice(0, -1)}$`;
const asItem = (item: RatingItem): Item => ({ ...itemKey(item.model), model: item.model, version: item.version, jobs: item.jobs as unknown as Plain });
function itemOf(row: Item): RatingItem | undefined {
  const found = { model: row.model, version: row.version, jobs: row.jobs };
  return validRatingItem(found) ? found : undefined;
}

const ATTEMPTS = 3;
/** One CATALOG#AUDIT row (what the operator's other commands write too): the time, a unique id, and the facts of the action. */
const auditRow = (at: number, facts: Record<string, string | number>): Item => ({ pk: PRICES_PARTITION, sk: `CATALOG#AUDIT#${String(at).padStart(13, "0")}#${randomUUID()}`, source: "rating", ...facts, at });
const runIdOf = (evidence: RatingEvidence | undefined): { runId?: string } => (typeof evidence?.["runId"] === "string" ? { runId: evidence["runId"] } : {});

export class RatingTable {
  constructor(protected readonly db: Dynamo, protected readonly table: string, protected readonly now: () => number) {}
  async get(model: string): Promise<RatingItem | undefined> {
    const row = await this.db.get(this.table, itemKey(model), { consistent: true });
    if (row === undefined) return undefined;
    const item = itemOf(row);
    if (item === undefined) throw new Error("rating unavailable");
    return item;
  }
  /** Every stored rating. A malformed item is skipped (never guessed at, never served); the seed's floor stands under it. */
  async readAll(): Promise<RatingItem[]> {
    const rows = await this.db.query(this.table, { key: (e) => `${e.name("pk")} = ${e.value(PRICES_PARTITION)} AND ${e.name("sk")} BETWEEN ${e.value(ITEM_PREFIX)} AND ${e.value(prefixEnd(ITEM_PREFIX))}`, limit: 1000, consistent: true });
    return rows.flatMap((row) => { const item = itemOf(row); return item === undefined ? [] : [item]; });
  }
  protected iso(): string { return new Date(this.now()).toISOString(); }
}

export interface MeasuredWrite {
  /** The rating name (canonical) of the model. */
  model: string;
  job: RatingJob;
  band: RatingBand;
  source: MeasuredSource;
  score: RatingScore;
  evidence?: RatingEvidence;
  /** An ISO time; absent: now. */
  at?: string;
}

/** The gating-test runner's and the real-task evidence check's writer: the only one that can write a band. */
export class RatingRaiser extends RatingTable {
  constructor(db: Dynamo, table: string, now: () => number = Date.now) { super(db, table, now); }

  /** Writes one measured job rating, replacing that job's earlier rating (a measurement replaces what it measured; the other jobs stay). Throws on a refused input; false when the item kept moving under it. */
  async writeMeasured(input: MeasuredWrite): Promise<boolean> {
    const rating: JobRating = { band: input.band, source: input.source, at: input.at ?? this.iso(), score: input.score, ...(input.evidence === undefined ? {} : { evidence: input.evidence }) };
    if (!validRatingName(input.model) || !isRatingJob(input.job) || (input.source !== "gating-test" && input.source !== "real-tasks") || !validJobRating(rating)) throw new Error("rating refused");
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      const before = await this.get(input.model);
      const next: RatingItem = { model: input.model, version: (before?.version ?? 0) + 1, jobs: { ...(before?.jobs ?? {}), [input.job]: rating } };
      try {
        // One audit row in the same transaction as the rating, as a removal writes (what was written, from which source and run; never case text).
        const audit = auditRow(this.now(), { action: "rating_write", name: input.model, job: input.job, band: input.band, ratingSource: input.source, ...runIdOf(input.evidence) });
        await this.db.transact([
          { kind: "Put", table: this.table, item: audit },
          { kind: "Put", table: this.table, item: asItem(next), condition: (e) => before === undefined ? `attribute_not_exists(${e.name("pk")})` : `${e.name("version")} = ${e.value(before.version)}` },
        ], randomUUID());
        return true;
      } catch (error) { if (!(error instanceof TransactionRefused)) throw error; }
    }
    return false;
  }
}

export interface RemovalInput { model: string; job: RatingJob; reason: string; actor: string }
/** The operator's side: take a rating away. There is no band to give it. */
export class OperatorRatingRemover extends RatingTable {
  constructor(db: Dynamo, table: string, now: () => number = Date.now) { super(db, table, now); }

  /**
   * Sets the model's rating for the job to "none", source operator-removed, with the audit row, in one transaction (compare-and-set on the item's version). True when written; false when the item moved
   * under us (read it again). Throws on a refused input (a bad name, job or reason, an identity that is not an AWS user or role).
   */
  async removeRating(input: RemovalInput): Promise<boolean> {
    if (!validRatingName(input.model) || !isRatingJob(input.job) || !validReason(input.reason) || !OPERATOR_ARN.test(input.actor)) throw new Error("rating removal refused");
    const before = await this.get(input.model);
    const at = this.iso();
    const rating: JobRating = { band: "none", source: "operator-removed", at, reason: input.reason, actor: input.actor };
    const next: RatingItem = { model: input.model, version: (before?.version ?? 0) + 1, jobs: { ...(before?.jobs ?? {}), [input.job]: rating } };
    const audit = auditRow(this.now(), { action: "rating_remove", name: input.model, job: input.job, reason: input.reason, actor: input.actor });
    try {
      await this.db.transact([
        { kind: "Put", table: this.table, item: audit },
        { kind: "Put", table: this.table, item: asItem(next), condition: (e) => before === undefined ? `attribute_not_exists(${e.name("pk")})` : `${e.name("version")} = ${e.value(before.version)}` },
      ], randomUUID());
      return true;
    } catch (error) { if (error instanceof TransactionRefused) return false; throw error; }
  }
}

/** The reading side the serving process holds (it already may read the table). */
export type RatingReader = Pick<RatingTable, "readAll" | "get">;
export function ratingReader(db: Dynamo, table: string, now: () => number = Date.now): RatingReader { return new RatingTable(db, table, now); }

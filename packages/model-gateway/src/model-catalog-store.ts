// Where the catalog lives: the prices table, under keys of its own (no other item is touched). Items, all under pk "PRICES":
//
//   CATALOG#<SOURCE>#HEAD / SLOT#s#i     one provider's catalog (CatalogSnapshot), chunked and versioned like the price snapshot (dynamo-prices.ts DynamoChunkedItem)
//   CATALOG#OVERLAY                      the operator's hide / unhide decisions, one small item, compare-and-set on its version
//   CATALOG#AUDIT#<at>#<id>              one row per operator action (hide, unhide, a discovery or probe request): who (the caller's own AWS identity), what, why, when. Written in the
//                                        SAME transaction as the change it records, never deleted (no role holds DeleteItem on this table)
//   CATALOG#SPEND#<yyyy-mm-dd>           Rovara's own probe spend for that UTC day, in micro-dollars
//   CATALOG#REQUEST#<at>#<id>            an operator's request for a discovery or a probe now; the daily job (or a run-now task) answers it and stamps `doneAt`
//
// The serving process reads the catalogs and the overlay (GetItem and Query on the table, which it already holds). The price job writes the catalogs, the spend and the request stamps. An
// operator writes the overlay, the audit and the requests with their own credentials (docs: the operator's runbook in model-catalog-operator.ts).
import { randomUUID } from "node:crypto";
import { DynamoChunkedItem, PRICES_PARTITION } from "./dynamo-prices.js";
import { TransactionRefused, type Dynamo, type Item, type Plain } from "./dynamo.js";
import { record, whole } from "./model-gateway-token.js";
import { validCatalogSnapshot, type CatalogSnapshot, type CatalogSource, type HideSource } from "./gateway-model-catalog.js";
import type { ProbeSpend } from "./model-catalog-probe.js";
import { OFFERED_MODEL_NAME } from "./offered-models.js";

/** One provider's catalog in the prices table. */
export class DynamoCatalogStore extends DynamoChunkedItem<CatalogSnapshot> {
  constructor(db: Dynamo, table: string, readonly source: CatalogSource) { super(db, table, `CATALOG#${source.toUpperCase()}#`, validCatalogSnapshot); }
}

export interface OverlayEntry { hidden: boolean; reason: string; actor: string; at: number }
export interface CatalogOverlay { version: number; entries: Readonly<Record<string, OverlayEntry>> }
export const OVERLAY_MAX_ENTRIES = 256;
export const overlayKey = (source: HideSource, name: string): string => `${source}/${name}`;
const OVERLAY_SK = "CATALOG#OVERLAY";
const REASON_MAX = 500;
/** The caller's own AWS identity as STS names it (a user or an assumed role), never a typed name. */
export const OPERATOR_ARN = /^arn:aws(?:-us-gov|-cn)?:(?:iam|sts)::[0-9]{12}:(?:user|assumed-role)\/[A-Za-z0-9+=,.@_/-]{1,256}$/u;
export const validReason = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0 && value.length <= REASON_MAX && ![...value].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);

function entryOf(value: unknown): OverlayEntry | undefined {
  const e = record(value);
  return e !== undefined && typeof e.hidden === "boolean" && validReason(e.reason) && typeof e.actor === "string" && OPERATOR_ARN.test(e.actor) && whole(e.at) ? { hidden: e.hidden, reason: e.reason, actor: e.actor, at: e.at } : undefined;
}
/** The overlay as stored; a malformed item is an error (the reader keeps what it has), never a guess. */
export function readOverlay(item: Item | undefined): CatalogOverlay {
  if (item === undefined) return { version: 0, entries: {} };
  const raw = record(item.entries);
  if (!whole(item.version) || raw === undefined || Object.keys(raw).length > OVERLAY_MAX_ENTRIES) throw new Error("catalog overlay unavailable");
  const entries: Record<string, OverlayEntry> = {};
  for (const [key, value] of Object.entries(raw)) {
    const entry = entryOf(value);
    if (entry === undefined || !/^(?:rovara|openai|anthropic|openrouter)\/\S{1,200}$/u.test(key)) throw new Error("catalog overlay unavailable");
    entries[key] = entry;
  }
  return { version: item.version, entries };
}

export interface HideInput { source: HideSource; name: string; hidden: boolean; reason: string; actor: string }
export type AuditAction = "hide" | "unhide" | "request_discover" | "request_probe" | "rating_remove" | "rating_write";
const at12 = (at: number): string => String(at).padStart(13, "0");
const absent = (e: { name(attribute: string): string }): string => `attribute_not_exists(${e.name("pk")})`;

/** The operator's overlay, audit rows, discovery and probe requests (the prices table). */
export class DynamoCatalogOperatorStore {
  constructor(private readonly db: Dynamo, private readonly table: string, private readonly now: () => number = Date.now) {}

  async overlay(): Promise<CatalogOverlay> { return readOverlay(await this.db.get(this.table, { pk: PRICES_PARTITION, sk: OVERLAY_SK }, { consistent: true })); }

  #audit(action: AuditAction, input: { source: string; name?: string; reason: string; actor: string }): Item {
    const at = this.now();
    return { pk: PRICES_PARTITION, sk: `CATALOG#AUDIT#${at12(at)}#${randomUUID()}`, action, source: input.source, ...(input.name === undefined ? {} : { name: input.name }), reason: input.reason, actor: input.actor, at };
  }

  /**
   * Hides or shows one model, with the audit row, in one transaction (compare-and-set on the overlay's version, so two operators cannot overwrite each other). False: the overlay moved
   * under us (read it again). Throws on a refused input.
   */
  async setHidden(input: HideInput): Promise<boolean> {
    if (!OFFERED_MODEL_NAME.test(input.name) || !validReason(input.reason) || !OPERATOR_ARN.test(input.actor)) throw new Error("catalog change refused");
    const current = await this.overlay();
    const key = overlayKey(input.source, input.name);
    const previous = current.entries[key];
    if (previous === undefined && Object.keys(current.entries).length >= OVERLAY_MAX_ENTRIES) throw new Error("catalog overlay full");
    const at = this.now();
    const entries: Record<string, Plain> = { ...(current.entries as unknown as Record<string, Plain>), [key]: { hidden: input.hidden, reason: input.reason, actor: input.actor, at } };
    const overlay: Item = { pk: PRICES_PARTITION, sk: OVERLAY_SK, version: current.version + 1, entries };
    try {
      await this.db.transact([
        { kind: "Put", table: this.table, item: this.#audit(input.hidden ? "hide" : "unhide", input) },
        { kind: "Put", table: this.table, item: overlay, condition: (e) => current.version === 0 ? absent(e) : `${e.name("version")} = ${e.value(current.version)}` },
      ], randomUUID());
      return true;
    } catch (error) { if (error instanceof TransactionRefused) return false; throw error; }
  }

  /** An operator's request for a discovery or a probe now (with its audit row). Returns the request's id. */
  async request(input: { kind: "discover" | "probe"; source: CatalogSource; name?: string; reason: string; actor: string }): Promise<string> {
    if (!validReason(input.reason) || !OPERATOR_ARN.test(input.actor) || (input.kind === "probe") !== (input.name !== undefined) || (input.name !== undefined && !OFFERED_MODEL_NAME.test(input.name))) throw new Error("catalog request refused");
    const at = this.now(); const id = randomUUID();
    const item: Item = { pk: PRICES_PARTITION, sk: `CATALOG#REQUEST#${at12(at)}#${id}`, kind: input.kind, source: input.source, ...(input.name === undefined ? {} : { name: input.name }), reason: input.reason, actor: input.actor, at };
    await this.db.transact([
      { kind: "Put", table: this.table, item: this.#audit(input.kind === "discover" ? "request_discover" : "request_probe", input) },
      { kind: "Put", table: this.table, item, condition: absent },
    ], randomUUID());
    return id;
  }

  /** The newest audit rows, newest first. */
  async audit(limit = 50): Promise<Item[]> { return this.#recent("CATALOG#AUDIT#", limit); }
  async #recent(prefix: string, limit: number): Promise<Item[]> {
    return this.db.query(this.table, { key: (e) => `${e.name("pk")} = ${e.value(PRICES_PARTITION)} AND ${e.name("sk")} BETWEEN ${e.value(prefix)} AND ${e.value(prefixEnd(prefix))}`, limit, descending: true, consistent: true });
  }
}

/** The last key of a `#`-ended prefix's range: every key starting with the prefix sorts below the prefix with its `#` raised to `$` (the range form the table's other readers use). */
const prefixEnd = (prefix: string): string => `${prefix.slice(0, -1)}$`;
export interface CatalogRequest { sk: string; kind: "discover" | "probe"; source: CatalogSource; name?: string }
/** The job's side of the requests: the open ones (newest 100), and the stamp that closes one. */
export class DynamoCatalogRequests {
  constructor(private readonly db: Dynamo, private readonly table: string, private readonly now: () => number = Date.now) {}
  async pending(): Promise<CatalogRequest[]> {
    const rows = await this.db.query(this.table, { key: (e) => `${e.name("pk")} = ${e.value(PRICES_PARTITION)} AND ${e.name("sk")} BETWEEN ${e.value("CATALOG#REQUEST#")} AND ${e.value(prefixEnd("CATALOG#REQUEST#"))}`, limit: 100, descending: true, consistent: true });
    const open: CatalogRequest[] = [];
    for (const row of rows) {
      if (row.doneAt !== undefined || typeof row.sk !== "string" || (row.kind !== "discover" && row.kind !== "probe") || typeof row.source !== "string" || !["rovara", "openai", "anthropic"].includes(row.source)) continue;
      open.push({ sk: row.sk, kind: row.kind, source: row.source as CatalogSource, ...(typeof row.name === "string" ? { name: row.name } : {}) });
    }
    return open;
  }
  async done(request: CatalogRequest): Promise<void> {
    await this.db.update(this.table, { pk: PRICES_PARTITION, sk: request.sk }, (e) => `SET ${e.name("doneAt")} = ${e.value(this.now())}`, (e) => `attribute_exists(${e.name("pk")})`);
  }
}

/** Rovara's own probe spend for the current UTC day: reserved before a probe at its worst case, settled to what it cost (an atomic add under the day's cap). */
export class DynamoProbeSpend implements ProbeSpend {
  constructor(private readonly db: Dynamo, private readonly table: string, private readonly now: () => number = Date.now) {}
  #key() { const day = new Date(this.now()).toISOString().slice(0, 10); return { day, key: { pk: PRICES_PARTITION, sk: `CATALOG#SPEND#${day}` } }; }
  async reserve(micros: number, capMicros: number): Promise<boolean> {
    if (!whole(micros) || !whole(capMicros) || micros > capMicros) return false;
    const { day, key } = this.#key();
    return this.db.update(this.table, key,
      (e) => `SET ${e.name("costMicros")} = if_not_exists(${e.name("costMicros")}, ${e.value(0)}) + ${e.value(micros)}, ${e.name("day")} = ${e.value(day)}`,
      (e) => `attribute_not_exists(${e.name("costMicros")}) OR ${e.name("costMicros")} <= ${e.value(capMicros - micros)}`);
  }
  async settle(delta: number): Promise<void> {
    if (!Number.isSafeInteger(delta) || delta === 0) return;
    const { key } = this.#key();
    await this.db.update(this.table, key, (e) => `SET ${e.name("costMicros")} = if_not_exists(${e.name("costMicros")}, ${e.value(0)}) + ${e.value(delta)}`);
  }
  async today(): Promise<number> {
    const row = await this.db.get(this.table, this.#key().key, { consistent: true });
    return row !== undefined && whole(row.costMicros) ? row.costMicros : 0;
  }
}

// The company's records the gateway enforces and owns (COMPANY-MOVE part A): its spending limits, AI choice and lessons switch, in the gateway's own table under the company's partition `CO#[issuer, company]` (the
// same key shape and the same serving-role grant as the meter and the product keys). Only the signed service route (company-records-route.ts, written by Code's broker) writes them; the readers (company-caps.ts,
// agent-ai.ts) read them on every call.
//
// A limit is one item per target (`LIMIT#d#<scope>#<period>` for the default of every project, person or task, `LIMIT#o#<scope>#<id>#<period>` for one project's or person's own): `{ v:1, id:"lim_"+20, scope:{kind, id?},
// period, amountMicros, version, createdAt, updatedAt, updatedBy, lastRequestId }`. A removed limit keeps its item with no amount and `removedAt`, and its version moves on, so a save made from before the removal is stale
// (and the gateway never needs to delete). Reads are tolerant of new attributes and strict about what they use: an item whose own fields disagree with its key, or whose amount is not a whole number in range, does NOT
// read, and a call that needs it is refused (never "no limit").
import { randomBytes, randomUUID } from "node:crypto";
import { GATEWAY_COMPANY_BUDGET_MAX, GATEWAY_COMPANY_KEY_PREFIX, GATEWAY_COMPANY_RECORDS } from "./deploy.js";
import type { Dynamo, Item, Plain, TransactAction } from "./dynamo.js";
import { TransactionRefused } from "./dynamo.js";
import { COMPANY, PERSON, PROJECT, record, whole } from "./model-gateway-token.js";
import { ROVARA_AI_SETTING } from "./rovara-ai-stop.js";

export const LIMIT_SCOPES = ["company", "project", "person", "each_task"] as const;
export const LIMIT_PERIODS = ["month", "task"] as const;
export type LimitScope = (typeof LIMIT_SCOPES)[number];
export type LimitPeriod = (typeof LIMIT_PERIODS)[number];
/** What a limit is about: a scope, its id when it is one project's or person's own, and its period. */
export interface LimitTarget { kind: LimitScope; id?: string; period: LimitPeriod }
/** The most own limits a company keeps of each kind (Cloud's `SPEND_LIMITS_MAX`). */
export const OWN_LIMITS_MAX = 200;
/** The most changes one save makes together. */
export const LIMITS_SAVE_MAX = 20;
const LIMIT_ID = /^lim_[a-z0-9]{20}$/u;
const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

export const recordsPartition = (iss: string, cid: string): string => `${GATEWAY_COMPANY_KEY_PREFIX}${JSON.stringify([iss, cid])}`;

/** Whether a scope, id and period name a limit that exists (the Code API's `companyLimitTargetValid`, written again here because the gateway imports nothing). */
export function validTarget(target: LimitTarget): boolean {
  switch (target.kind) {
    case "company": return target.period === "month" && target.id === undefined;
    case "each_task": return target.period === "task" && target.id === undefined;
    case "project": return target.period === "month" && (target.id === undefined || PROJECT.test(target.id));
    case "person": return target.period === "month" && (target.id === undefined || PERSON.test(target.id));
    default: return false;
  }
}
export const limitSortKey = (target: LimitTarget): string => target.id === undefined
  ? `${GATEWAY_COMPANY_RECORDS.defaultLimitPrefix}${target.kind}#${target.period}`
  : `${GATEWAY_COMPANY_RECORDS.ownLimitPrefix}${target.kind}#${target.id}#${target.period}`;
/** The target a sort key names, or undefined when it is not a limit's key. */
export function targetOfSortKey(sk: string): LimitTarget | undefined {
  const parts = sk.split("#");
  const [head, which] = parts;
  if (head !== "LIMIT" || (which !== "d" && which !== "o")) return undefined;
  const kind = parts[2] as LimitScope;
  const target: LimitTarget | undefined = which === "d" && parts.length === 4 ? { kind, period: parts[3] as LimitPeriod }
    : which === "o" && parts.length === 5 ? { kind, id: parts[3]!, period: parts[4] as LimitPeriod } : undefined;
  return target !== undefined && (LIMIT_SCOPES as readonly string[]).includes(target.kind) && (LIMIT_PERIODS as readonly string[]).includes(target.period) && validTarget(target) ? target : undefined;
}

export interface LimitRow { id: string; target: LimitTarget; amountMicros: number; version: number; createdAt: string; updatedAt: string; updatedBy: string; lastRequestId?: string }
/** One stored limit as read: a live limit, a removed one (its version still counts), or one that does not read (named by its sort key). */
export type LimitRead = { state: "live"; row: LimitRow } | { state: "removed"; id: string; target: LimitTarget; version: number; updatedAt: string; updatedBy: string; lastRequestId?: string } | { state: "unreadable"; key: string };

/** One stored item as a limit: exactly this company's partition, this target's key and a body that agrees with it. Unknown attributes are ignored. */
export function readLimitItem(item: Item, pk: string, sk: string): LimitRead {
  const bad: LimitRead = { state: "unreadable", key: sk };
  const target = targetOfSortKey(sk);
  if (target === undefined || item.pk !== pk || item.sk !== sk || item.v !== 1) return bad;
  const scope = record(item.scope);
  if (typeof item.id !== "string" || !LIMIT_ID.test(item.id) || scope === undefined || scope.kind !== target.kind || scope.id !== target.id || item.period !== target.period) return bad;
  if (!whole(item.version) || item.version < 1 || typeof item.createdAt !== "string" || typeof item.updatedAt !== "string" || typeof item.updatedBy !== "string") return bad;
  if (item.lastRequestId !== undefined && typeof item.lastRequestId !== "string") return bad;
  const last = item.lastRequestId === undefined ? {} : { lastRequestId: item.lastRequestId };
  if (item.removedAt !== undefined) return typeof item.removedAt === "string" ? { state: "removed", id: item.id, target, version: item.version, updatedAt: item.updatedAt, updatedBy: item.updatedBy, ...last } : bad;
  if (!whole(item.amountMicros) || item.amountMicros > GATEWAY_COMPANY_BUDGET_MAX) return bad;
  return { state: "live", row: { id: item.id, target, amountMicros: item.amountMicros, version: item.version, createdAt: item.createdAt, updatedAt: item.updatedAt, updatedBy: item.updatedBy, ...last } };
}

const between = (prefix: string): [string, string] => [prefix, `${prefix.slice(0, -1)}$`];
const newLimitId = (): string => `lim_${Array.from(randomBytes(20), (byte) => ALPHABET[byte % ALPHABET.length]).join("")}`;

/** What a limits save asks for: one change per target. `amountMicros` null removes the limit. */
export interface LimitChange { target: LimitTarget; amountMicros: number | null; expectedVersion: number }
export type LimitsWrite =
  | { outcome: "applied" | "replayed"; rows: LimitRead[] }
  | { outcome: "stale" }
  | { outcome: "invalid"; reason: "unreadable" | "nothing_to_remove" | "too_many_own_limits" | "not_a_limit" };

/** A versioned record that is not a limit: the AI choice and the lessons switch. Raw, as stored: the readers decide what reads. */
export type RecordWrite = { outcome: "applied" | "replayed"; item: Item } | { outcome: "stale" };

/** Why a change cannot be written over what is stored, or undefined: a removal needs a live limit, an amount must be a whole number in range. */
function changeRefusal(changes: readonly LimitChange[], current: ReadonlyArray<LimitRead | undefined>): "nothing_to_remove" | "not_a_limit" | undefined {
  for (const [index, change] of changes.entries()) {
    if (change.amountMicros === null && current[index]?.state !== "live") return "nothing_to_remove";
    if (change.amountMicros !== null && (!whole(change.amountMicros) || change.amountMicros > GATEWAY_COMPANY_BUDGET_MAX)) return "not_a_limit";
  }
  return undefined;
}

export class CompanyRecords {
  constructor(private readonly db: Dynamo, private readonly table: string, private readonly now: () => number = Date.now) {}

  /** The company's default limits, ONE strongly consistent Query (at most one per scope). An unexpected item, or too many, is `unreadable`. */
  async readDefaults(iss: string, cid: string, signal?: AbortSignal): Promise<LimitRead[]> {
    if (!COMPANY.test(cid)) throw new Error("not a company");
    const pk = recordsPartition(iss, cid);
    const [low, high] = between(GATEWAY_COMPANY_RECORDS.defaultLimitPrefix);
    const items = await this.db.query(this.table, { limit: 12, consistent: true, key: (e) => `${e.name("pk")} = ${e.value(pk)} AND ${e.name("sk")} BETWEEN ${e.value(low)} AND ${e.value(high)}` }, signal === undefined ? {} : { signal });
    if (items.length >= 12) return [{ state: "unreadable", key: GATEWAY_COMPANY_RECORDS.defaultLimitPrefix }];
    return items.map((item) => readLimitItem(item, pk, typeof item.sk === "string" ? item.sk : ""));
  }

  /** One limit by exact key, strongly consistent: undefined when there is none. */
  async readLimit(iss: string, cid: string, target: LimitTarget, signal?: AbortSignal): Promise<LimitRead | undefined> {
    if (!COMPANY.test(cid) || !validTarget(target)) return { state: "unreadable", key: limitSortKey(target) };
    const pk = recordsPartition(iss, cid);
    const sk = limitSortKey(target);
    const item = await this.db.get(this.table, { pk, sk }, { consistent: true, ...(signal === undefined ? {} : { signal }) });
    return item === undefined ? undefined : readLimitItem(item, pk, sk);
  }

  /** Every limit of the company (defaults and its own), for the company's own list. Over the bound is a failure, never a part. */
  async listLimits(iss: string, cid: string, signal?: AbortSignal): Promise<LimitRead[]> {
    const pk = recordsPartition(iss, cid);
    const bound = 2 * OWN_LIMITS_MAX + 40;
    const [low, high] = between("LIMIT#");
    const items = await this.db.query(this.table, { limit: bound, consistent: true, key: (e) => `${e.name("pk")} = ${e.value(pk)} AND ${e.name("sk")} BETWEEN ${e.value(low)} AND ${e.value(high)}` }, signal === undefined ? {} : { signal });
    if (items.length >= bound) throw new Error("too many limits to list");
    return items.map((item) => readLimitItem(item, pk, typeof item.sk === "string" ? item.sk : ""));
  }

  /** The raw AI choice or lessons-switch item (sk `AI_SOURCE` / `LEARNING_SWITCH`), strongly consistent. */
  getRecord(iss: string, cid: string, sk: string, signal?: AbortSignal): Promise<Item | undefined> {
    if (!COMPANY.test(cid)) throw new Error("not a company");
    return this.db.get(this.table, { pk: recordsPartition(iss, cid), sk }, { consistent: true, ...(signal === undefined ? {} : { signal }) });
  }

  /**
   * Saves the changes together or not at all. Every change names the version its person opened (0: nothing stored). A request id every row already carries was applied before: the answer is the same, nothing is
   * written again. A removal needs a live limit and moves its version on.
   */
  async writeLimits(input: { iss: string; cid: string; by: string; requestId: string; changes: readonly LimitChange[] }): Promise<LimitsWrite> {
    const { iss, cid, by, requestId } = input;
    const pk = recordsPartition(iss, cid);
    if (!COMPANY.test(cid) || input.changes.length === 0 || input.changes.length > LIMITS_SAVE_MAX || input.changes.some((change) => !validTarget(change.target))) return { outcome: "invalid", reason: "not_a_limit" };
    const current = await Promise.all(input.changes.map((change) => this.readLimit(iss, cid, change.target)));
    if (current.some((read) => read?.state === "unreadable")) return { outcome: "invalid", reason: "unreadable" };
    const lastOf = (read: LimitRead | undefined): string | undefined => (read === undefined || read.state === "unreadable" ? undefined : read.state === "live" ? read.row.lastRequestId : read.lastRequestId);
    const versionOf = (read: LimitRead | undefined): number => (read === undefined || read.state === "unreadable" ? 0 : read.state === "live" ? read.row.version : read.version);
    if (current.every((read) => lastOf(read) === requestId)) return { outcome: "replayed", rows: current as LimitRead[] };
    if (input.changes.some((change, index) => change.expectedVersion !== versionOf(current[index]))) return { outcome: "stale" };
    const refused = changeRefusal(input.changes, current);
    if (refused !== undefined) return { outcome: "invalid", reason: refused };
    if (await this.tooManyOwn(iss, cid, input.changes, current)) return { outcome: "invalid", reason: "too_many_own_limits" };
    const at = new Date(this.now()).toISOString();
    const items = input.changes.map((change, index): Item => {
      const before = current[index];
      const version = versionOf(before) + 1;
      const created = before?.state === "live" ? before.row.createdAt : at;
      const id = before === undefined || before.state === "unreadable" ? newLimitId() : before.state === "live" ? before.row.id : before.id;
      const scope: Item = { kind: change.target.kind, ...(change.target.id === undefined ? {} : { id: change.target.id }) };
      return {
        pk, sk: limitSortKey(change.target), v: 1, id, scope, period: change.target.period, version, createdAt: created, updatedAt: at, updatedBy: by, lastRequestId: requestId,
        ...(change.amountMicros === null ? { removedAt: at } : { amountMicros: change.amountMicros }),
      };
    });
    const actions: TransactAction[] = items.map((item, index) => ({
      kind: "Put", table: this.table, item,
      condition: (e) => (input.changes[index]!.expectedVersion === 0 ? `attribute_not_exists(${e.name("pk")})` : `${e.name("version")} = ${e.value(input.changes[index]!.expectedVersion)}`),
    }));
    try { await this.db.transact(actions, randomUUID()); } catch (error) {
      if (error instanceof TransactionRefused) return { outcome: "stale" };
      throw error;
    }
    return { outcome: "applied", rows: items.map((item) => readLimitItem(item, pk, item.sk as string)) };
  }

  /** Whether a save would take the company over its own-limit bound for a kind (counted from the stored limits; a creation over a removed item still counts as a new one). */
  private async tooManyOwn(iss: string, cid: string, changes: readonly LimitChange[], current: ReadonlyArray<LimitRead | undefined>): Promise<boolean> {
    const adding = changes.filter((change, index) => change.target.id !== undefined && change.amountMicros !== null && current[index]?.state !== "live");
    if (adding.length === 0) return false;
    const all = await this.listLimits(iss, cid);
    return LIMIT_SCOPES.some((kind) => {
      const live = all.filter((read) => read.state === "live" && read.row.target.id !== undefined && read.row.target.kind === kind).length;
      return live + adding.filter((change) => change.target.kind === kind).length > OWN_LIMITS_MAX;
    });
  }

  /**
   * A versioned record other than a limit (AI choice, lessons switch): one item, the new fields set on top of the version, applied only while the stored version is what the person opened. The same request id
   * as the stored one is a replay and writes nothing.
   */
  async writeRecord(input: { iss: string; cid: string; sk: string; by: string; requestId: string; expectedVersion: number; fields: Readonly<Record<string, Plain>> }): Promise<RecordWrite> {
    const { iss, cid, sk } = input;
    if (!COMPANY.test(cid)) throw new Error("not a company");
    const pk = recordsPartition(iss, cid);
    const before = await this.db.get(this.table, { pk, sk }, { consistent: true });
    if (before !== undefined && before.lastRequestId === input.requestId) return { outcome: "replayed", item: before };
    const stored = before === undefined ? 0 : before.version;
    if (!whole(stored) || stored !== input.expectedVersion) return { outcome: "stale" };
    const at = new Date(this.now()).toISOString();
    const item: Item = { pk, sk, companyId: cid, ...input.fields, version: stored + 1, createdAt: typeof before?.createdAt === "string" ? before.createdAt : at, updatedAt: at, updatedBy: input.by, lastRequestId: input.requestId };
    const written = await this.db.put(this.table, item, (e) => (stored === 0 ? `attribute_not_exists(${e.name("pk")})` : `${e.name("version")} = ${e.value(stored)}`));
    return written ? { outcome: "applied", item } : { outcome: "stale" };
  }

  /** The install-wide pause of Rovara's AI as stored: undefined when there is none (absent means on). Operator tools only; the gateway reads it through `InstallRovaraAi`. */
  readPause(signal?: AbortSignal): Promise<Item | undefined> {
    return this.db.get(this.table, { ...ROVARA_AI_SETTING }, { consistent: true, ...(signal === undefined ? {} : { signal }) });
  }

  /** Stops (`enabled: false`) or resumes Rovara's AI for the whole install: one item, written only while it is the version just read. Returns the version written. */
  async writePause(input: { enabled: boolean; by: string }): Promise<number> {
    const before = await this.readPause();
    const stored = before === undefined ? 0 : before.version;
    if (!whole(stored)) throw new Error("the stored pause does not read");
    const at = new Date(this.now()).toISOString();
    const item: Item = { ...ROVARA_AI_SETTING, enabled: input.enabled, version: stored + 1, updatedAt: at, updatedBy: input.by };
    if (!await this.db.put(this.table, item, (e) => (stored === 0 ? `attribute_not_exists(${e.name("pk")})` : `${e.name("version")} = ${e.value(stored)}`))) throw new Error("the pause changed while it was being written");
    return stored + 1;
  }
}

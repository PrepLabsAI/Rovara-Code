// EVENTS-2: the collector's rules, over the document store port (the Lambda in aws/event-collector.ts only reads the queue and builds the store). The collector is the only writer of the events table.
//
// Audit (one company's trail, numbered 1, 2, 3 ... with no gap): per event, one transaction of the company's head (`seq` moves from n-1 to n), the fact row (key `SEQ#<n>`), the erasable detail row (the
// changes' before and after values) and a receipt keyed by event id. The receipt makes a repeat harmless; the head's condition makes a race retry. Nothing here hashes or seals: a later lane adds `hash` to these
// head and fact rows, and until then nothing may be called chained or sealed. A fact row is written once and never changed.
//
// Usage (one charge): the latest revision wins. One conditional put of the charge row, keyed by the charge's day and id; an equal or older revision is acknowledged and changes nothing. Totals are a later lane.
import { createHash } from "node:crypto";
import { AUDIT_KEEP_DAYS, USAGE_CHARGE_KEEP_DAYS, change, companyScoped, when, type DocumentStore, type JsonValue, type StoredDocument } from "@agentx/contracts";
import { auditCanonicalV1 } from "@agentx/contracts/audit-record-v1";
import { AuditEventShapeSchema, UsageEventV1Schema, type AuditEventShape } from "@preplabsai/rovara-code-api";

export interface CollectDeps {
  store: Pick<DocumentStore, "get" | "put" | "transact">;
  now?: () => Date;
}

/** An event the collector will never store (not an event of this format, or an id reused for other facts). The message is retried a few times, then it is in the dead-letter queue. */
export class EventRejected extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EventRejected";
  }
}

const WRITE_ATTEMPTS = 5;
const DAY_SECONDS = 86_400;

export const seqKeyPart = (seq: number): string => `SEQ#${String(seq).padStart(16, "0")}`;
export const auditPartition = (company: string): string => companyScoped(company, "EVT#AUDIT");
export const auditDetailPartition = (company: string): string => companyScoped(company, "EVT#AUDIT-DETAIL");
export const headPartition = (company: string): string => companyScoped(company, "EVT#HEAD");
export const usagePartition = (company: string, day: string): string => companyScoped(company, `EVT#USAGE#${day}`);

/** A row is kept at least this long after the later of the event's time and now (a late event is not born expired). */
const expiryOf = (time: string, now: Date, days: number): number => Math.floor(Math.max(Date.parse(time), now.getTime()) / 1_000) + days * DAY_SECONDS;
/** Plain JSON: no undefined member. */
const plain = <T>(value: T): JsonValue => JSON.parse(JSON.stringify(value)) as JsonValue;

function companyKey(company: string): string {
  try { return companyScoped(company, "EVT"); } catch { throw new EventRejected("the event's company is not usable"); }
}

type Changes = AuditEventShape["changes"];
type Step = Parameters<DocumentStore["transact"]>[0][number];

/** The fact row keeps what the changes were (keys, sensitivity, fingerprints); the values they held go to the detail row. */
const factChanges = (changes: Changes): JsonValue[] | undefined => changes?.map((entry) => plain({ key: entry.key, sensitive: entry.sensitive, fingerprint: entry.fingerprint }));
const detailChanges = (changes: Changes): JsonValue[] => (changes ?? []).map((entry) => plain({ key: entry.key, before: entry.before, after: entry.after }));
const hasValues = (changes: Changes): boolean => (changes ?? []).some((entry) => entry.before !== undefined || entry.after !== undefined);

/** The steps that store one audit event as number `seq`, if the head still stands at `seq - 1`. */
function auditSteps(event: AuditEventShape, seq: number, digest: string, now: Date): Step[] {
  const expiresAt = expiryOf(event.time, now, AUDIT_KEEP_DAYS);
  const { changes, ...rest } = event;
  const sk = seqKeyPart(seq);
  const fact = { ...(plain(rest) as Record<string, JsonValue>), ...(changes === undefined ? {} : { changes: factChanges(changes) as JsonValue }) };
  const detail: Step[] = hasValues(changes)
    ? [{ kind: "put", item: { pk: auditDetailPartition(event.company), sk, entityType: "EVENT_AUDIT_DETAIL", id: event.id, seq, changes: detailChanges(changes), expiresAt }, condition: when.absent() }]
    : [];
  return [
    { kind: "update", key: { pk: headPartition(event.company), sk: "AUDIT" }, ops: [change.set("seq", seq), change.setIfAbsent("entityType", "EVENT_HEAD")], condition: seq === 1 ? when.notExists("seq") : when.eq("seq", seq - 1) },
    { kind: "put", item: { pk: auditPartition(event.company), sk, entityType: "EVENT_AUDIT", ...fact, seq, collectedAt: now.toISOString(), expiresAt }, condition: when.absent() },
    ...detail,
    { kind: "put", item: { pk: auditPartition(event.company), sk: `ID#${event.id}`, entityType: "EVENT_AUDIT_RECEIPT", seq, digest, expiresAt }, condition: when.absent() },
  ];
}

const noDisplay = <T extends { type: string; id: string }>(ref: T): Pick<T, "type" | "id"> => ({ type: ref.type, id: ref.id });
/** A display name is personal text that nothing can erase from the events table yet, so the collector keeps ids only whatever a writer sent (names are joined when the trail is read). */
function withoutDisplayNames(event: AuditEventShape): AuditEventShape {
  const { actor, onBehalfOf, approvedBy, targets, ...rest } = event;
  return {
    ...rest, actor: noDisplay(actor),
    ...(onBehalfOf === undefined ? {} : { onBehalfOf: noDisplay(onBehalfOf) }),
    ...(approvedBy === undefined ? {} : { approvedBy: approvedBy.map(noDisplay) }),
    ...(targets === undefined ? {} : { targets: targets.map(noDisplay) }),
  };
}

/** Stores one audit event. `stored`, or `duplicate` when this id is already stored with the same facts. */
export async function collectAudit(deps: CollectDeps, body: unknown): Promise<"stored" | "duplicate"> {
  const parsed = AuditEventShapeSchema.safeParse(body);
  if (!parsed.success) throw new EventRejected("not an audit event");
  const event = withoutDisplayNames(parsed.data);
  companyKey(event.company);
  const now = (deps.now ?? (() => new Date()))();
  const digest = createHash("sha256").update(auditCanonicalV1(plain(event))).digest("hex");
  const receiptKey = { pk: auditPartition(event.company), sk: `ID#${event.id}` };
  const headKey = { pk: headPartition(event.company), sk: "AUDIT" };
  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt += 1) {
    const receipt = await deps.store.get(receiptKey);
    if (receipt !== undefined) {
      if (receipt["digest"] !== digest) throw new EventRejected("the event id is already used for other facts");
      return "duplicate";
    }
    const head = await deps.store.get(headKey);
    const seq = (typeof head?.["seq"] === "number" ? head["seq"] : 0) + 1;
    // Not applied: another collector took this number (or stored this id) first. Look again.
    if ((await deps.store.transact(auditSteps(event, seq, digest, now))).applied) return "stored";
  }
  throw new Error("the company's audit head stayed busy");
}

/** Stores one revision of a charge. `stored`, or `stale` when this revision or a later one is already stored. */
export async function collectUsage(deps: CollectDeps, body: unknown): Promise<"stored" | "stale"> {
  const parsed = UsageEventV1Schema.safeParse(body);
  if (!parsed.success) throw new EventRejected("not a usage event");
  const event = parsed.data;
  companyKey(event.company);
  const now = (deps.now ?? (() => new Date()))();
  const item = { pk: usagePartition(event.company, event.time.slice(0, 10)), sk: `U#${event.id}`, entityType: "EVENT_USAGE", ...(plain(event) as Record<string, JsonValue>), collectedAt: now.toISOString(), expiresAt: expiryOf(event.time, now, USAGE_CHARGE_KEEP_DAYS) } as StoredDocument;
  const result = await deps.store.put({ item, condition: when.or(when.absent(), when.lt("revision", event.revision)) });
  return result.applied ? "stored" : "stale";
}

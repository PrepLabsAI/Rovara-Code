// EVENTS-2: how a write site records an event. The event is staged as an outbox row beside the site's own change, in the SAME `store.transact` call: the row exists only if the change commits. The core relay then hands it to the event
// queue (relay changes: ports/transactional-outbox.ts) and the collector stores it (events/collect.ts). Nothing here writes; it returns the step to add.
//
// A bad event throws here, in the write site, so the change is not made (as `AuditLogError` does for the old trail). The closed list of audit actions is enforced here and in the signed route, never in the collector.
import { AuditLogError, EVENTS_AUDIT_QUEUE, EVENTS_USAGE_QUEUE, when, type JsonValue, type TransactItem } from "@agentx/contracts";
import { AuditEventV2Schema, UsageEventV1Schema } from "@preplabsai/rovara-code-api";
import { outboxRow } from "../ports/transactional-outbox.js";
import { factsDigest } from "./digest.js";

/**
 * The outbox step of one audit event. Its id is the event's id. The row keeps the digest of the event's facts, and the step is accepted when the id is new OR the row holds the same facts: a retry of a committed
 * event is harmless (the row is rewritten as pending, the relay sends it again and the collector answers "duplicate"), while the same id with other facts refuses the caller's whole transaction. It stays a `put`: an
 * update that only set absent fields would put back the pending-index keys the relay removed from a row it had already handed over.
 */
export function stageAuditEvent(input: unknown, now: () => Date = () => new Date()): Extract<TransactItem, { kind: "put" }> {
  const parsed = AuditEventV2Schema.safeParse(input);
  if (!parsed.success) throw new AuditLogError("the audit event is not valid");
  const event = parsed.data;
  const digest = factsDigest(event);
  const row = rowOf({ id: event.id, companyId: event.company, queue: EVENTS_AUDIT_QUEUE, body: event as unknown as JsonValue, attributes: { kind: "audit" }, groupId: event.company }, now);
  return { ...row, item: { ...row.item, factsDigest: digest }, condition: when.or(when.absent(), when.eq("factsDigest", digest)) };
}

/** The outbox step of one revision of a charge. A revision has its own row: `<id>.r<revision>`. */
export function stageUsageEvent(input: unknown, now: () => Date = () => new Date()): Extract<TransactItem, { kind: "put" }> {
  const parsed = UsageEventV1Schema.safeParse(input);
  if (!parsed.success) throw new AuditLogError("the usage event is not valid");
  const event = parsed.data;
  return rowOf({ id: `${event.id}.r${String(event.revision)}`, companyId: event.company, queue: EVENTS_USAGE_QUEUE, body: event as unknown as JsonValue, attributes: { kind: "usage" } }, now);
}

function rowOf(message: Parameters<typeof outboxRow>[0], now: () => Date): Extract<TransactItem, { kind: "put" }> {
  try {
    return outboxRow(message, now().toISOString());
  } catch (error) {
    throw new AuditLogError("the event could not be staged", { cause: error });
  }
}

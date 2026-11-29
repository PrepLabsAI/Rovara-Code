// EVENTS-3: what a write site staged. An audit event waits as an outbox row beside its change; these read the rows back as the events they carry, from the document-store fake or from the raw DynamoDB fake's rows.
import { EVENTS_AUDIT_QUEUE, EVENTS_PENDING_PREFIX, OUTBOX_PENDING_INDEX, type DocumentStore } from "@agentx/contracts";
import type { AuditEventV2 } from "@preplabsai/rovara-code-api";

/** The audit events among raw rows (an outbox row for the audit queue holds its event as `body`), oldest first. */
export const eventsOfRows = (rows: ReadonlyArray<Record<string, unknown>>): AuditEventV2[] =>
  rows.filter((row) => row["entityType"] === "OUTBOX" && row["queue"] === EVENTS_AUDIT_QUEUE).map((row) => row["body"] as AuditEventV2);

/** The events a document-store fake holds as pending outbox rows for a company (a relay has not yet sent them). */
export async function pendingEvents(store: Pick<DocumentStore, "queryIndex">, company: string): Promise<AuditEventV2[]> {
  const page = await store.queryIndex({ index: OUTBOX_PENDING_INDEX.name, partition: `${EVENTS_PENDING_PREFIX}${company}` });
  return page.items.map((row) => row["body"] as AuditEventV2);
}

/** The audit events of one action among a raw DynamoDB fake's rows (what a write site staged in its transaction), in the order given. */
export const eventsOf = (db: { find(predicate: (row: Record<string, unknown>) => boolean): Array<Record<string, unknown>> }, action?: string): AuditEventV2[] =>
  eventsOfRows(db.find((row) => row["entityType"] === "OUTBOX")).filter((event) => action === undefined || event.action === action);

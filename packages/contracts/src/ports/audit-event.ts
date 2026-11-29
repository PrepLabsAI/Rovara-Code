// Port lane P6 (item L2): what every part of Code's audit trail agrees on: how an event handed to the audit sink is checked. (EVENTS-3: the sink no longer writes `AUDIT#` rows; it stages the event in the event log, and
// `storedAuditEvent` and `auditDigest` went with the old row format.)
import type { AuditEvent } from "./audit-sink.js";

/** Text a store keeps as given: no unpaired surrogate (SQLite turns one into U+FFFD) and no NUL character (it cuts the text short when read back). */
export function storableText(value: string): boolean {
  return !UNPAIRED_SURROGATE.test(value) && !value.includes("\u0000");
}
const UNPAIRED_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const ACTION = /^[a-z][a-z0-9_]*(?:[.-][a-z0-9_]+)*$/;
/** The most bytes of an event's details. A record is facts for a reader, not a document store. */
export const AUDIT_DETAILS_MAX_BYTES = 16 * 1_024;

/** The trail could not take the event (a bad event, a write that failed, or an event id reused for other facts). The change it was to record must not be made. */
export class AuditLogError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "AuditLogError";
  }
}

/** Throws `AuditLogError` for an event the trail will not hold. */
export function checkAuditEvent(event: AuditEvent): void {
  const text = (value: unknown, label: string, max: number): void => {
    if (typeof value !== "string" || value.length === 0 || value.length > max || !storableText(value)) throw new AuditLogError(`the audit event's ${label} is not usable`);
  };
  text(event.eventId, "eventId", 256);
  text(event.companyId, "companyId", 128);
  text(event.at, "time", 64);
  if (Number.isNaN(Date.parse(event.at))) throw new AuditLogError("the audit event's time is not a time");
  text(event.actor?.id, "actor", 256);
  if (event.actor.type !== "person" && event.actor.type !== "agent" && event.actor.type !== "system") throw new AuditLogError("the audit event's actor type is not known");
  text(event.action, "action", 128);
  if (!ACTION.test(event.action)) throw new AuditLogError("the audit event's action is dotted lower-case words");
  if (event.details !== undefined && Buffer.byteLength(JSON.stringify(event.details)) > AUDIT_DETAILS_MAX_BYTES) throw new AuditLogError(`the audit event's details are over ${String(AUDIT_DETAILS_MAX_BYTES)} bytes`);
}

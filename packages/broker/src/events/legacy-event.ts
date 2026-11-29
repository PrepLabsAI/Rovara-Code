// EVENTS-3: the audit sink's event (`AuditEvent`, free-form `details`) as the event log's format (`AuditEventV2`). One place, so the ~110 call lines that reach the audit sink need no edit.
//
//   id        the event id, or `x_<40 hex of its sha256>` when it breaks the log's id pattern;
//   time      the same moment, written as the log writes it;
//   outcome   success; an action ending `refused` is `denied` with the reason code the event gave, else `unspecified`;
//   targets   the subject; `scope.project` / `scope.task` from a project or task subject or `details.project` / `details.taskId`; `runId` from `details.runId`;
//   client    `details.via` (the caller's word: the audit page shows it) as `client.via`, with the kind the word implies;
//   changes   every other plain fact of `details` as `{ key, after }` (a list of plain values is joined into one text). The collector keeps these keys in the written-once fact row and the VALUES in the erasable detail row.
//             Nested objects and fractions are not carried; the caller learns which keys were left out (names only, never values).
import { createHash } from "node:crypto";
import { AUDIT_VIA_PATTERN, checkAuditEvent, type AuditEvent, type JsonValue } from "@agentx/contracts";
import { AUDIT_CHANGES_MAX, type AuditEventV2 } from "@preplabsai/rovara-code-api";

const EVENT_ID = /^[A-Za-z0-9_.:-]{1,200}$/u;
const REASON_CODE = /^[a-z][a-z0-9_]{0,63}$/u;
const KIND_NAME = /^[a-z][a-z0-9_]{0,59}$/u;
const KEY = /^[a-z][a-z0-9_]*(?:[.:-][a-z0-9_]+)*$/u;
const REFUSED = /(?:^|[._-])refused$/u;
const TEXT_MAX = 500;
const ELLIPSIS = "…";
/** The members of `details` that became a field of their own (not a change). */
const CONSUMED = new Set(["via", "project", "taskId", "runId"]);

export interface MappedAuditEvent {
  event: AuditEventV2;
  /** Keys of `details` that were not carried (nested or fractional values, a name the log cannot hold). */
  dropped: string[];
  /** Keys cut because an event holds at most `AUDIT_CHANGES_MAX` changes. */
  overflow: string[];
}

const cut = (text: string): string => (text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX - ELLIPSIS.length)}${ELLIPSIS}` : text);
const snake = (name: string): string => name.replace(/([a-z0-9])([A-Z])/gu, "$1_$2").toLowerCase().replace(/[^a-z0-9_]/gu, "_");
const kindOf = (via: string): "web" | "cli" | "slack" | "api" => (via === "cli" || via === "slack" || via === "web" ? via : "api");
const plainValue = (value: unknown): boolean => value === null || typeof value === "string" || typeof value === "boolean" || typeof value === "number";
const wholeText = (value: JsonValue): string => (typeof value === "string" ? value : JSON.stringify(value));

/** The value a change may show (text up to 500 characters, a whole number, true/false, null), or undefined when the value cannot be carried. */
function carried(value: JsonValue | undefined): string | number | boolean | null | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number") return Number.isInteger(value) ? value : undefined;
  if (typeof value === "string") return cut(value);
  if (typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value) && value.every((entry) => plainValue(entry) && entry !== null)) return cut(value.map((entry) => wholeText(entry)).join(", "));
  return undefined;
}

export function toAuditEventV2(source: AuditEvent): MappedAuditEvent {
  checkAuditEvent(source);
  const details = source.details ?? {};
  const text = (name: string): string | undefined => (typeof details[name] === "string" && details[name].length > 0 && details[name].length <= 256 ? details[name] : undefined);
  const refused = REFUSED.test(source.action);
  const via = text("via");
  const viaOk = via !== undefined && AUDIT_VIA_PATTERN.test(via);
  const reason = text("reason");
  const subject = source.subject;
  const target = subject !== undefined && KIND_NAME.test(subject.type) && subject.id.length > 0 && subject.id.length <= 256 ? { type: subject.type, id: subject.id } : undefined;
  const project = subject?.type === "project" && target !== undefined ? subject.id : text("project");
  const task = subject?.type === "task" && target !== undefined ? subject.id : text("taskId");
  const runId = text("runId");

  const dropped: string[] = [];
  const entries: Array<{ key: string; after: string | number | boolean | null }> = [];
  for (const name of Object.keys(details).sort()) {
    if (CONSUMED.has(name) && (name !== "via" || viaOk) && (typeof details[name] === "string")) continue;
    if (refused && name === "reason" && reason !== undefined) continue;
    const key = snake(name);
    const value = carried(details[name]);
    if (value === undefined || !KEY.test(key) || key.length > 128) { dropped.push(name); continue; }
    entries.push({ key, after: value });
  }
  const overflow = entries.slice(AUDIT_CHANGES_MAX).map((entry) => entry.key);

  const event: AuditEventV2 = {
    v: 2,
    id: EVENT_ID.test(source.eventId) ? source.eventId : `x_${createHash("sha256").update(source.eventId).digest("hex").slice(0, 40)}`,
    company: source.companyId,
    time: new Date(source.at).toISOString(),
    action: source.action,
    outcome: refused ? { result: "denied", reason: reason !== undefined && REASON_CODE.test(reason) ? reason : "unspecified" } : { result: "success" },
    actor: { type: source.actor.type, id: source.actor.id },
    ...(target === undefined ? {} : { targets: [target] }),
    ...(project === undefined && task === undefined ? {} : { scope: { ...(project === undefined ? {} : { project }), ...(task === undefined ? {} : { task }) } }),
    ...(runId === undefined ? {} : { runId }),
    ...(viaOk ? { client: { kind: kindOf(via), via } } : {}),
    ...(entries.length === 0 ? {} : { changes: entries.slice(0, AUDIT_CHANGES_MAX) }),
  };
  return { event, dropped, overflow };
}

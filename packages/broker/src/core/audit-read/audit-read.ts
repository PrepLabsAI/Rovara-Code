// Lane AU, rebuilt for the event log (EVENTS-3): the engine audit read. A company's audit records are the events its broker wrote in the SAME transaction as each change (`events/stage.ts`) and the collector stored, numbered 1, 2, 3 ... in the
// events table (`ORG#<company>#EVT#AUDIT`, sort `SEQ#<16 digits>`). This reads them for the company administrator of THAT company, newest first, filtered by time, project, person and action, a bounded page at a time. It is append-only from the
// API's side: the stores it takes have `query` and nothing else.
//
// Two phases, one page. First the events, newest first (the company's sequence is the total order; the partition also holds `ID#` receipts, which sort BEFORE `SEQ#` and are never read). Then the rows written before the switch (the
// `AUDIT` rows of the State table, which no writer adds to any more), in the store's key order, the way they were always read, hidden once older than the owner's keep time. The cursor says which phase it is in, so a page can end in
// either and a client paging across the deploy goes on (an old cursor is a position in the second phase).
//
// Order. The sequence is the order the collector took the events in; an event's `time` is its writer's clock, and a late event gets a later number. So the filter keeps using `time`, but the scan only stops early on `collectedAt`
// (which follows the sequence), with some slack. A page may be short (or empty) while `next` is present: ask again until it is absent.
import {
  AUDIT_KEEP_DAYS, AuditViaSchema, COMPANY_AUDIT_PAGE_DEFAULT, COMPANY_AUDIT_SCAN_MAX, CompanyAuditQuerySchema, OrgIdSchema, agentXError, companyScoped,
  type CompanyAuditQuery, type CompanyAuditResponse, type DocumentStore, type EngineAuditRecord, type StoredDocument,
} from "@agentx/contracts";
import { rowBelongsToCompany } from "../company-read-rows.js";
import { decodeCursor, encodeCursor, filterDigest } from "../company-read-cursor.js";
import { auditPartition, seqKeyPart } from "../../events/collect.js";
import { readAuditEvent, type AuditEventRead } from "@preplabsai/rovara-code-api";

export { COMPANY_AUDIT_SCAN_MAX };

/** The most rows asked of the store in one query. */
const QUERY_ROWS = 300;
const ROW_KEY_PREFIX = "EVENT#";
/** The most store queries one call makes: enough for the row cap, plus slack for pages a store ends early. Past it the call stops and says where to go on. */
const QUERIES_MAX = Math.ceil(COMPANY_AUDIT_SCAN_MAX / QUERY_ROWS) + 20;
const KEY_MAX = 400;
const text = (value: unknown, max: number): string | undefined => (typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined);

interface Shown { record: EngineAuditRecord; atMs: number; project?: string }
const SIGN_IN_ACTION = /^signin\.(?:succeeded|refused)$/u;
const SIGN_IN_METHODS = new Set(["web", "slack", "github", "cli", "invite"]);
const SIGN_IN_CAUSES = new Set(["not_invited", "member_elsewhere", "member_revoked", "person_revoked", "company_signin_mismatch", "sign_in_failed"]);

/** The record a row holds, or undefined for a row that is not a readable audit row. */
function recordOfRow(row: StoredDocument): Shown | undefined {
  if (row["entityType"] !== "AUDIT") return undefined;
  const eventId = text(row["eventId"], 256);
  const at = text(row["at"], 64);
  const action = text(row["action"], 128);
  const actor = row["actor"] as { type?: unknown; id?: unknown } | null | undefined;
  const actorId = text(actor?.id, 256);
  if (eventId === undefined || at === undefined || action === undefined || actorId === undefined) return undefined;
  const atMs = Date.parse(at);
  if (Number.isNaN(atMs)) return undefined;
  if (actor?.type !== "person" && actor?.type !== "agent" && actor?.type !== "system") return undefined;
  const subjectRow = row["subject"] as { type?: unknown; id?: unknown } | null | undefined;
  const subjectType = text(subjectRow?.type, 64);
  const subjectId = text(subjectRow?.id, 256);
  const details = row["details"] !== null && typeof row["details"] === "object" && !Array.isArray(row["details"]) ? row["details"] as Record<string, unknown> : undefined;
  const via = AuditViaSchema.safeParse(details?.["via"]);
  const detailsProject = text(details?.["project"], 128);
  const project = subjectType === "project" && subjectId !== undefined ? subjectId : detailsProject;
  const outcome = /(?:^|[._-])refused$/u.test(action) ? "refused" : "ok";
  const method = details?.["method"];
  const cause = details?.["cause"];
  const signIn = SIGN_IN_ACTION.test(action);
  if (signIn && (typeof method !== "string" || !SIGN_IN_METHODS.has(method))) return undefined;
  if (signIn && outcomeForSignIn(action) === "refused" && (typeof cause !== "string" || !SIGN_IN_CAUSES.has(cause))) return undefined;
  if (signIn && outcomeForSignIn(action) === "ok" && cause !== undefined) return undefined;
  return {
    atMs,
    ...(project === undefined ? {} : { project }),
    record: {
      eventId, at, actor: { developerId: actorId, name: actorId, type: actor.type },
      action, subject: subjectType !== undefined && subjectId !== undefined ? `${subjectType}:${subjectId}` : "", outcome,
      ...(via.success ? { via: via.data } : {}),
      ...(signIn ? { method: method as EngineAuditRecord["method"] } : {}),
      ...(signIn && cause !== undefined ? { cause: cause as EngineAuditRecord["cause"] } : {}),
    },
  };
}

function outcomeForSignIn(action: string): "ok" | "refused" { return action === "signin.refused" ? "refused" : "ok"; }

function matches(shown: Shown, query: CompanyAuditQuery, fromMs: number | undefined, toMs: number | undefined): boolean {
  const signIn = SIGN_IN_ACTION.test(shown.record.action);
  if (query.kind === "sign-in" ? !signIn : signIn) return false;
  if (fromMs !== undefined && shown.atMs < fromMs) return false;
  if (toMs !== undefined && shown.atMs > toMs) return false;
  if (query.person !== undefined && shown.record.actor.developerId !== query.person) return false;
  if (query.project !== undefined && shown.project !== query.project) return false;
  if (query.action !== undefined) {
    const wanted = query.action;
    if (wanted.endsWith(".*") ? !shown.record.action.startsWith(wanted.slice(0, -1)) : shown.record.action !== wanted) return false;
  }
  return true;
}

/** How far behind the newest number an event's own time may be and still be found by a scan that stops on collection time: events wait in the relay and the queues, up to days in the worst case, but the scan only needs the ones a person asks for. */
const COLLECTED_SLACK_MS = 15 * 60_000;
const EVENT_ENTITY = "EVENT_AUDIT";
const DAY_MS = 86_400_000;

/** What a sign-in event shows: the method (`client.via`) and, for a refusal, its cause. Undefined when the event does not say them in the words the contract allows (the row is then unreadable). */
function signInFacts(event: AuditEventRead, refused: boolean): { method: EngineAuditRecord["method"]; cause?: EngineAuditRecord["cause"] } | undefined {
  const method = event.client?.via;
  const cause = event.outcome.reason;
  if (method === undefined || !SIGN_IN_METHODS.has(method)) return undefined;
  if (refused ? cause === undefined || !SIGN_IN_CAUSES.has(cause) : cause !== undefined) return undefined;
  return { method: method as EngineAuditRecord["method"], ...(cause === undefined ? {} : { cause: cause as EngineAuditRecord["cause"] }) };
}

/** The record an events-table row holds, or undefined for a row that is not a readable audit event of THIS company. The row is checked on its own `company` (the collector's member), never on `companyId`. */
function recordOfEvent(row: StoredDocument, companyId: string): Shown | undefined {
  if (row["entityType"] !== EVENT_ENTITY || row["company"] !== companyId || !OrgIdSchema.safeParse(companyId).success) return undefined;
  const event = readAuditEvent(row);
  if (event === undefined) return undefined;
  const refused = event.outcome.result !== "success";
  const signIn = SIGN_IN_ACTION.test(event.action) ? signInFacts(event, refused) : undefined;
  if (SIGN_IN_ACTION.test(event.action) && signIn === undefined) return undefined;
  const target = event.targets?.[0];
  const via = AuditViaSchema.safeParse(event.client?.via);
  const project = event.scope?.project ?? (target?.type === "project" ? target.id : undefined);
  return {
    atMs: Date.parse(event.time),
    ...(project === undefined ? {} : { project }),
    record: {
      eventId: event.id, at: event.time, actor: { developerId: event.actor.id, name: event.actor.id, type: event.actor.type === "person" || event.actor.type === "agent" ? event.actor.type : "system" },
      action: event.action, subject: target === undefined ? "" : `${target.type}:${target.id}`, outcome: refused ? "refused" : "ok",
      ...(via.success && signIn === undefined ? { via: via.data } : {}), ...signIn,
    },
  };
}

/** Where a page resumes: the events phase after a sequence key, or the rows-before-the-switch phase (from its start, or after a row key). */
type Position = { phase: "events"; after: string } | { phase: "legacy"; after: string | undefined };
const EVENTS_PREFIX = "e:";
const LEGACY_PREFIX = "l:";

function positionOf(cursor: string | undefined, companyId: string, digest: string): Position {
  if (cursor === undefined) return { phase: "events", after: "" };
  // The cursor of this version, else the one before it (a row key of the second phase).
  let text: string;
  try {
    text = decodeCursor("a", cursor, companyId, digest, (value) => value.startsWith(EVENTS_PREFIX) || value.startsWith(LEGACY_PREFIX));
  } catch {
    return { phase: "legacy", after: decodeCursor("k", cursor, companyId, digest, (position) => position.startsWith(ROW_KEY_PREFIX)) };
  }
  if (text.startsWith(EVENTS_PREFIX)) {
    const key = text.slice(EVENTS_PREFIX.length);
    if (!/^SEQ#[0-9]{16}$/u.test(key)) throw agentXError("CONFIG_INVALID", "that cursor is not valid");
    return { phase: "events", after: key };
  }
  const key = text.slice(LEGACY_PREFIX.length);
  if (key !== "" && !key.startsWith(ROW_KEY_PREFIX)) throw agentXError("CONFIG_INVALID", "that cursor is not valid");
  return { phase: "legacy", after: key === "" ? undefined : key };
}

export interface CompanyAuditStores {
  /** Where the events are (the events table). Absent: the same store as the first argument (one store holds both, as the tests and a local install have it). */
  events?: Pick<DocumentStore, "query">;
  now?: () => number;
}

type Reader = Pick<DocumentStore, "query">;
/** One call's state: what the question is, what has been read and what the page holds so far. */
interface Scan {
  companyId: string;
  filters: CompanyAuditQuery;
  fromMs: number | undefined;
  toMs: number | undefined;
  limit: number;
  nowMs: number;
  shown: Shown[];
  older: Shown[];
  skipped: number;
  scanned: number;
  queries: number;
}
const full = (scan: Scan): boolean => scan.shown.length + scan.older.length >= scan.limit;
const capped = (scan: Scan): boolean => scan.queries >= QUERIES_MAX || scan.scanned >= COMPANY_AUDIT_SCAN_MAX;
const wantedBy = (scan: Scan, record: Shown | undefined): record is Shown => record !== undefined && matches(record, scan.filters, scan.fromMs, scan.toMs);

async function run(scan: Scan, from: Reader, request: Parameters<DocumentStore["query"]>[0]) {
  scan.queries += 1;
  try {
    return await from.query(request);
  } catch {
    throw agentXError("AUDIT_UNAVAILABLE", "the audit records could not be read");
  }
}

/** How the events phase stopped: the page is full (resume from the cursor), or the events ran out (`legacy`: whether the older rows can still hold a wanted record). */
type Stop = { resume: string } | { legacy: boolean };

/** One event row: taken onto the page, or `full` (it is wanted and the page is full: nothing is consumed), or `past` (the events behind it are all collected before `from`). */
function takeEvent(scan: Scan, row: StoredDocument): "full" | "past" | "taken" {
  const expiresAt = row["expiresAt"];
  // A row past its keep time is not shown and not counted (the table removes it within days); an unreadable one is counted.
  const expired = typeof expiresAt === "number" && expiresAt * 1000 <= scan.nowMs;
  const record = expired ? undefined : recordOfEvent(row, scan.companyId);
  const wanted = wantedBy(scan, record);
  if (wanted && full(scan)) return "full";
  scan.scanned += 1;
  if (!expired && record === undefined) scan.skipped += 1;
  if (wanted) scan.shown.push(record);
  const collectedMs = typeof row["collectedAt"] === "string" ? Date.parse(row["collectedAt"]) : NaN;
  // The events behind this one were collected even earlier: none of them can be at or after `from` (up to the slack).
  return scan.fromMs !== undefined && collectedMs < scan.fromMs - COLLECTED_SLACK_MS ? "past" : "taken";
}

async function eventsPhase(scan: Scan, events: Reader, after: string): Promise<Stop> {
  const pk = auditPartition(scan.companyId);
  const sequence = after === "" ? undefined : Number(after.slice("SEQ#".length));
  // The first page starts at the newest number; a resumed page goes strictly below the last key it showed. Both stay inside `SEQ#`: the `ID#` receipts sort before it and must never be reached.
  const range = sequence === undefined ? { op: "beginsWith" as const, prefix: "SEQ#" } : { op: "between" as const, low: seqKeyPart(0), high: seqKeyPart(sequence - 1) };
  const resumeFrom = (key: string | undefined): string => (key === undefined || key === "" ? LEGACY_PREFIX : `${EVENTS_PREFIX}${key}`);
  let lastKey = after === "" ? undefined : after;
  let storeCursor: string | undefined;
  if (sequence !== undefined && sequence <= 1) return { legacy: true };
  for (;;) {
    if (capped(scan)) return { resume: resumeFrom(lastKey) };
    const page = await run(scan, events, { pk, sk: range, descending: true, limit: Math.min(QUERY_ROWS, COMPANY_AUDIT_SCAN_MAX - scan.scanned), ...(storeCursor === undefined ? {} : { cursor: storeCursor }) });
    for (const row of page.items) {
      if (!row.sk.startsWith("SEQ#")) return { legacy: true };
      const taken = takeEvent(scan, row);
      if (taken === "full") return { resume: resumeFrom(lastKey) };
      lastKey = row.sk;
      if (taken === "past") return { legacy: false };
    }
    storeCursor = page.cursor;
    if (storeCursor === undefined) return { legacy: true };
  }
}

/** One row written before the switch: taken onto the page, or `full`. */
function takeLegacy(scan: Scan, row: StoredDocument, keepFrom: number): "full" | "taken" {
  const resumable = row.sk.startsWith(ROW_KEY_PREFIX) && row.sk.length <= KEY_MAX;
  const record = resumable && rowBelongsToCompany(row, scan.companyId) ? recordOfRow(row) : undefined;
  // Older than the keep time: not shown, not counted (the retention lane removes these rows).
  const kept = record !== undefined && record.atMs >= keepFrom ? record : undefined;
  const wanted = wantedBy(scan, kept);
  if (wanted && full(scan)) return "full";
  scan.scanned += 1;
  if (record === undefined) scan.skipped += 1;
  if (wanted) scan.older.push(kept);
  return "taken";
}

/** The rows written before the switch, in the store's key order (their event id), newest first within what one call reads. The cursor to resume from, or undefined when they ran out. */
async function legacyPhase(scan: Scan, store: Reader, after: string | undefined): Promise<string | undefined> {
  const keepFrom = scan.nowMs - AUDIT_KEEP_DAYS * DAY_MS;
  const pk = companyScoped(scan.companyId, "AUDIT");
  let lastKey = after;
  let storeCursor: string | undefined;
  for (;;) {
    if (capped(scan)) return `${LEGACY_PREFIX}${lastKey ?? ""}`;
    const page = await run(scan, store, {
      pk, limit: Math.min(QUERY_ROWS, COMPANY_AUDIT_SCAN_MAX - scan.scanned),
      ...(after === undefined ? {} : { sk: { op: "gt" as const, value: after } }),
      ...(storeCursor === undefined ? {} : { cursor: storeCursor }),
    });
    for (const row of page.items) {
      if (takeLegacy(scan, row, keepFrom) === "full") return `${LEGACY_PREFIX}${lastKey ?? ""}`;
      // A key a cursor could not carry is never a position to resume from.
      if (row.sk.startsWith(ROW_KEY_PREFIX) && row.sk.length <= KEY_MAX) lastKey = row.sk;
    }
    storeCursor = page.cursor;
    if (storeCursor === undefined) return undefined;
  }
}

/**
 * One page of a company's audit records. `query` is checked here (not only by the caller): an unknown field, a wrong type or an out-of-range value is a CONFIG_INVALID with fixed words. A store failure is
 * AUDIT_UNAVAILABLE with fixed words and no cause. `store` is where the rows written before the switch are (the State table); both stores need only `query`.
 * A page is full when it holds `limit` records; the NEXT record that would belong on it is what says there is more (so a page that ends exactly where the records end has no cursor), and the cursor names the last row passed.
 */
export async function readCompanyAudit(store: Reader, companyId: string, query: unknown, stores: CompanyAuditStores = {}): Promise<CompanyAuditResponse> {
  if (!OrgIdSchema.safeParse(companyId).success) throw agentXError("CONFIG_INVALID", "the company is not valid");
  const parsed = CompanyAuditQuerySchema.safeParse(query);
  if (!parsed.success) throw agentXError("CONFIG_INVALID", "the audit query is not valid");
  const filters = parsed.data;
  const fromMs = filters.from === undefined ? undefined : Date.parse(filters.from);
  const toMs = filters.to === undefined ? undefined : Date.parse(filters.to);
  if (fromMs !== undefined && toMs !== undefined && fromMs > toMs) throw agentXError("AUDIT_RANGE_INVALID", "the time range is not valid");
  const digest = filterDigest({ from: fromMs, to: toMs, project: filters.project, person: filters.person, action: filters.action, kind: filters.kind });
  const position = positionOf(filters.cursor, companyId, digest);
  const scan: Scan = { companyId, filters, fromMs, toMs, limit: filters.limit ?? COMPANY_AUDIT_PAGE_DEFAULT, nowMs: (stores.now ?? Date.now)(), shown: [], older: [], skipped: 0, scanned: 0, queries: 0 };
  const finish = (resume: string | undefined): CompanyAuditResponse => {
    scan.older.sort((a, b) => (a.atMs === b.atMs ? (a.record.eventId < b.record.eventId ? -1 : 1) : b.atMs - a.atMs));
    return { records: [...scan.shown, ...scan.older].map((one) => one.record), ...(resume === undefined ? {} : { next: encodeCursor("a", companyId, digest, resume) }), skipped: scan.skipped };
  };

  const legacyAfter = position.phase === "legacy" ? position.after : undefined;
  if (position.phase === "events") {
    const stop = await eventsPhase(scan, stores.events ?? store, position.after);
    if ("resume" in stop) return finish(stop.resume);
    // The old rows are read even when the events scan went past `from`: an `AUDIT#` row can be NEWER than an event (an older broker, during a rollout or after a rollback, still writes them).
  }
  return finish(await legacyPhase(scan, store, legacyAfter));
}

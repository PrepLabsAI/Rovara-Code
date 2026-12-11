// The in-app inbox (web task channel C7): what waits for one person, newest first, read from the rows the notifier's web sink keeps for them (`inbox-rows.ts`).
//
// A row is never shown on its own say-so. Each one is checked again against the session now: the person's company is the caller's (a row of another company, or one that is not theirs, is skipped), the session
// still exists and is a task, it still stands in the state the row was written for, and the person may still READ it (`access`, the session level read live). A person who lost access, a task that moved on, or a
// session that went reads as nothing: no title, no count, no hint that a row exists. What is shown is what a message would hold: the task's title, its status sentence (fixed words) and its link. No task
// content beyond that. The read marks only the caller's own rows (the key is built from the caller's company and person, never from the request).
import { SessionIdSchema, agentSessionKey, agentXError, change, hideEmailAddresses, sessionTaskStatus, taskStatusText, when, type AgentSessionRecord, type DocumentKey, type DocumentStore, type StoredDocument } from "@agentx/contracts";
import { SessionStore } from "../sessions/store.js";
import { peopleListKey } from "../task-flow/decision-index.js";
import { taskKey } from "../task-flow/keys.js";
import { isListReadBudget, readRowsInOrder } from "../ordered-reads.js";
import { rememberUnlessFailed } from "../request-memo.js";
import { attentionKindOf, oneLine } from "../notifier/web-drain.js";
import { inboxIdOf, inboxKey, inboxPartition, isInboxKind, parseInboxId, type InboxKind } from "./inbox-rows.js";
import { hiddenView, hideOptionsOf, holdingHides, readHides, type HideOptions, type InboxHide } from "./inbox-hide.js";

export const INBOX_PAGE_DEFAULT = 20;
export const INBOX_PAGE_MAX = 50;
/** The most ids one read mark takes. */
export const INBOX_READ_IDS_MAX = 50;
/** The most raw rows read for one person in one request (a person's rows are one per session and kind, kept for 14 days). Past it the newest rows could be missed, so it is far above what a person has. */
export const INBOX_ROWS_MAX = 1000;
/** The most rows checked against their sessions in one request. */
export const INBOX_CHECK_MAX = 100;
/** How many rows one request checks at the same time (the row reads of a request that primed nothing, and the first-page count): more than `ROW_READ_CONCURRENCY`, still capped. */
export const INBOX_ROW_CONCURRENCY = 16;
/** A later page primes the reads of its page and this many more rows (rows of a page that fail their checks are replaced from these); a row past them is still checked, with its own reads. */
export const INBOX_PRIME_MARGIN = 25;
const TITLE_MAX = 100;
const ROWS_PAGE = 100;

export const INBOX_BAD_CURSOR = "That page marker is not valid.";
export const INBOX_BAD_LIMIT = `The page size must be a whole number from 1 to ${String(INBOX_PAGE_MAX)}.`;
export const INBOX_BAD_READ = `Send { requestId, ids } with 1 to ${String(INBOX_READ_IDS_MAX)} inbox ids.`;

export interface InboxItem {
  id: string;
  sessionId: string;
  kind: InboxKind;
  title: string;
  status: string;
  link: string;
  /** When the change happened (an ISO time). */
  at: string;
  read: boolean;
  /** Set when the person hid this item (a dismiss, or a snooze that has not run out): what they chose, until when (a snooze), and since when. Only on the hidden list. */
  hidden?: { mode: "dismiss" | "snooze"; until?: string; since: string };
  /** Which hides this item allows (`POST /v1/app/inbox/hide`): a limit stop neither, an item waiting on the person snooze only, any other both. Optional (Code API 1.28); the client shows only these. */
  allowed?: HideOptions;
}
export interface InboxPage {
  items: InboxItem[];
  /** Present when more may follow; send it back as `cursor`. */
  nextCursor?: string;
  /** First page only: how many of the newest checked rows are unread (at most `INBOX_CHECK_MAX` rows are checked, so it never exceeds that). */
  unread?: number;
}

export interface InboxDeps {
  store: Pick<DocumentStore, "get" | "put" | "query" | "update">;
  /** Whether the person may READ the session now (their level, read live); undefined or a throw: no. */
  access: (session: AgentSessionRecord) => Promise<{ owner: boolean } | undefined>;
  /** The address of a session's page. */
  link: (sessionId: string) => string;
  now: () => number;
  /**
   * Reads the records the rows' checks will ask for (the sessions, their tasks and People lists) together, ahead of the checks (`core/request-reads.ts`). Best effort and never a check: a record that is not primed is read by
   * the row's own check as before. `access` and `store` must read through the same request map for it to help.
   */
  prime?: ((keys: readonly DocumentKey[]) => Promise<void>) | undefined;
  /** The calls made to the store so far in this request (for the timing line). */
  calls?: (() => number) | undefined;
  /** One structured line per listing (`inbox.list_timing`): counts and milliseconds only, never an id, a title or a name. */
  log?: ((entry: Record<string, unknown>) => void) | undefined;
}
/** The caller: their company is the live membership's, their id the verified person's. */
export interface InboxPerson { companyId: string; developerId: string }

interface Row { sessionId: string; kind: InboxKind; at: string; atMs: number; read: boolean; order: string }

function rowOf(item: StoredDocument, who: InboxPerson, nowSeconds: number): Row | undefined {
  const { orgId, developerId, sessionId, kind, at, atMs } = item;
  const order = item.sk;
  if (orgId !== who.companyId || developerId !== who.developerId || typeof sessionId !== "string" || !isInboxKind(kind) || typeof at !== "string" || typeof atMs !== "number" || !Number.isSafeInteger(atMs)) return undefined;
  if (!SessionIdSchema.safeParse(sessionId).success || order !== `${sessionId}#${kind}`) return undefined;
  const expires = item["expiresAtSec"];
  // Every row carries its expiry; one without it is not one this code wrote.
  if (typeof expires !== "number" || expires <= nowSeconds) return undefined;
  return { sessionId, kind, at, atMs, read: typeof item["readAt"] === "number", order };
}

/** Newest first; rows of one time by their sort key, newest-named first. */
const NEWER_FIRST = (a: Pick<Row, "atMs" | "order">, b: Pick<Row, "atMs" | "order">): number => (a.atMs !== b.atMs ? b.atMs - a.atMs : a.order < b.order ? 1 : a.order > b.order ? -1 : 0);

const encodeCursor = (row: Row): string => Buffer.from(JSON.stringify([row.atMs, row.order]), "utf8").toString("base64url");
function decodeCursor(cursor: string): { atMs: number; order: string } {
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as unknown;
    if (Array.isArray(value) && value.length === 2 && typeof value[0] === "number" && Number.isSafeInteger(value[0]) && typeof value[1] === "string" && value[1].length <= 100) return { atMs: value[0], order: value[1] };
  } catch { /* not a cursor */ }
  throw agentXError("CONFIG_INVALID", INBOX_BAD_CURSOR);
}

async function rowsOf(deps: InboxDeps, who: InboxPerson): Promise<Row[]> {
  const rows: Row[] = [];
  let cursor: string | undefined;
  let read = 0;
  const nowSeconds = Math.floor(deps.now() / 1000);
  do {
    const page = await deps.store.query({ pk: inboxPartition(who.companyId, who.developerId), limit: ROWS_PAGE, ...(cursor === undefined ? {} : { cursor }) });
    for (const item of page.items) {
      read += 1;
      const row = rowOf(item, who, nowSeconds);
      if (row !== undefined) rows.push(row);
    }
    cursor = page.cursor;
  } while (cursor !== undefined && read < INBOX_ROWS_MAX);
  return rows.sort(NEWER_FIRST);
}

/** A read that fails reads as nothing (fail closed), except the read budget running out: that says nothing about the row, so it goes up and the page ends before the row (never a row quietly left out). */
const asNothing = (error: unknown): undefined => { if (isListReadBudget(error)) throw error; return undefined; };

/** What one session proves for the person now: the session if it is a task of the caller's company and the person may read it, with their access. One per session in a listing (`proofsOf`). */
type Proof = { session: AgentSessionRecord; access: { owner: boolean } } | undefined;
type Proofs = Map<string, Promise<Proof>>;

async function proveSession(deps: InboxDeps, sessions: SessionStore, who: InboxPerson, sessionId: string): Promise<Proof> {
  const session = await sessions.get(who.companyId, sessionId).catch(asNothing);
  if (session === undefined || session.orgId !== who.companyId || session.subject.kind !== "task") return undefined;
  const access = await deps.access(session).catch(asNothing);
  return access === undefined ? undefined : { session, access };
}

/** The item for a row if it still holds against its session now; otherwise undefined (shown as nothing). A listing passes its `proofs`, so a session several rows name (two kinds of one task) is read and proved once. */
async function checked(deps: InboxDeps, sessions: SessionStore, who: InboxPerson, row: Row, proofs?: Proofs): Promise<InboxItem | undefined> {
  const proof = await (proofs === undefined ? proveSession(deps, sessions, who, row.sessionId) : rememberUnlessFailed(proofs, row.sessionId, () => proveSession(deps, sessions, who, row.sessionId)));
  if (proof === undefined) return undefined;
  const { session, access } = proof;
  const kind = attentionKindOf(session.summary);
  if (kind !== row.kind || (session.endedAt !== undefined && kind !== "done" && kind !== "failed")) return undefined;
  return {
    id: inboxIdOf(row), sessionId: row.sessionId, kind, at: row.at, read: row.read, link: deps.link(row.sessionId), allowed: { ...hideOptionsOf(kind) },
    title: oneLine(access.owner ? session.title : hideEmailAddresses(session.title), TITLE_MAX) || "A task",
    status: oneLine(taskStatusText(sessionTaskStatus(session.summary)), 200),
  };
}

/** The item one id names, if it is the person's own inbox row now, still has the time the id names, and holds against its session and the person's access (otherwise undefined). */
export async function inboxItemOf(deps: InboxDeps, who: InboxPerson, id: { sessionId: string; kind: InboxKind; atMs: number }): Promise<InboxItem | undefined> {
  const document = await deps.store.get(inboxKey(who.companyId, who.developerId, id.sessionId, id.kind));
  const row = document === undefined ? undefined : rowOf(document, who, Math.floor(deps.now() / 1000));
  return row === undefined || row.atMs !== id.atMs ? undefined : checked(deps, new SessionStore(deps.store), who, row);
}

/** The rows the view shows: the default view leaves out what the person hid (a limit stop never is: no hide of one holds); the hidden view holds only what they hid. */
function rowsFor(all: readonly Row[], holding: ReadonlyMap<string, InboxHide>, view: "inbox" | "hidden"): Row[] {
  return all.filter((row) => holding.has(`${row.sessionId}#${row.kind}`) === (view === "hidden"));
}

/**
 * How many of the person's SNOOZED rows are still unread and still hold against their session now. A snooze only hides the row for a while, it never reads it: the unread count keeps it (opening the item or
 * "mark all as read" are the only things that clear it). A dismiss is the person saying they are done with it, so it stays out of the count. At most `INBOX_CHECK_MAX` rows are checked, like the page itself, and a row is
 * proved only against its own session and access like any other (a snoozed row the person can no longer read is not counted). The rows are not on the page (the page leaves out what was hidden), so none is proved twice.
 */
async function snoozedUnreadCount(deps: InboxDeps, sessions: SessionStore, who: InboxPerson, snoozed: readonly Row[], proofs: Proofs): Promise<number> {
  let count = 0;
  await readRowsInOrder(
    snoozed,
    { alone: () => false, room: () => Number.POSITIVE_INFINITY, most: INBOX_ROW_CONCURRENCY },
    (row) => checked(deps, sessions, who, row, proofs).catch(() => undefined),
    (_row, outcome) => { if (outcome.status === "fulfilled" && outcome.value !== undefined) count += 1; },
  );
  return count;
}

/** Waits for both (neither is left running); a failure of the page's own reads is the one that answers, and a failure of the count counts as none (each row's own failure already reads as nothing). */
async function settledWith(page: Promise<void>, count: Promise<number>): Promise<number> {
  const [pageDone, countDone] = await Promise.allSettled([page, count]);
  if (pageDone.status === "rejected") throw pageDone.reason;
  return countDone.status === "fulfilled" ? countDone.value : 0;
}

/** The unread snoozed rows to count (the first page of the inbox view only): the newest `INBOX_CHECK_MAX` of them. */
const snoozedUnreadRows = (rows: readonly Row[], holding: ReadonlyMap<string, InboxHide>, wanted: boolean): Row[] => !wanted ? [] : rows.filter((row) => !row.read && holding.get(`${row.sessionId}#${row.kind}`)?.mode === "snooze").slice(0, INBOX_CHECK_MAX);

/** The records the checks of these rows will read, asked together: each row's session, then each task session's task and People list (what the access check reads besides the shares). A record that is absent or unreadable here is simply read again by its row. */
async function primeRows(deps: InboxDeps, sessions: SessionStore, who: InboxPerson, rows: readonly Row[]): Promise<void> {
  if (deps.prime === undefined || rows.length === 0) return;
  const ids = [...new Set(rows.map((row) => row.sessionId))];
  await deps.prime(ids.map((sessionId) => agentSessionKey(who.companyId, sessionId, "META")));
  const taskIds = new Set<string>();
  for (const sessionId of ids) {
    const session = await sessions.get(who.companyId, sessionId).catch(() => undefined);
    if (session !== undefined && session.orgId === who.companyId && session.subject.kind === "task") taskIds.add(session.subject.taskId);
  }
  await deps.prime([...taskIds].flatMap((taskId) => [taskKey(taskId), peopleListKey(taskId)]));
}

/** The item with what the person hid told on it (the hidden list). */
function withHide(item: InboxItem, hide: InboxHide | undefined): InboxItem {
  return hide === undefined ? item : { ...item, hidden: hiddenView(hide) };
}

/**
 * One page of the person's inbox, newest first. A page size outside 1..50 or a cursor that is not one this function made is a fixed refusal. What the person dismissed or snoozed is left out (a dismiss is out of the
 * unread count; a snoozed row that is still unread stays in it) unless `view` is `hidden`, which lists exactly those items; an item comes back by itself when anything new happens on its task (its row has a new time) or when a snooze runs out.
 */
export async function listInbox(deps: InboxDeps, who: InboxPerson, input: { limit?: number | undefined; cursor?: string | undefined; view?: "inbox" | "hidden" | undefined } = {}): Promise<InboxPage> {
  const limit = input.limit ?? INBOX_PAGE_DEFAULT;
  if (!Number.isInteger(limit) || limit < 1 || limit > INBOX_PAGE_MAX) throw agentXError("CONFIG_INVALID", INBOX_BAD_LIMIT);
  const after = input.cursor === undefined ? undefined : decodeCursor(input.cursor);
  const view = input.view ?? "inbox";
  const rows = await rowsOf(deps, who);
  const holding = holdingHides(await readHides(deps.store, who, deps.now()), rows);
  const all = rowsFor(rows, holding, view);
  let index = after === undefined ? 0 : all.findIndex((row) => NEWER_FIRST(row, after) > 0);
  if (index < 0) index = all.length;
  const sessions = new SessionStore(deps.store);
  const first = after === undefined;
  const found: Array<{ row: Row; item: InboxItem }> = [];
  let examined = 0;
  let last: Row | undefined;
  let cut: unknown;
  const proofs: Proofs = new Map();
  const started = performance.now();
  // The first page keeps checking up to the budget, so the unread count covers the newest rows; later pages stop as soon as one more than the page is found. Rows are checked a few at a time (the first one alone) and
  // applied in index order, so the page holds the same rows, in the same order, as when they were checked one after another; every row is still checked against its own session and access.
  const rest = all.slice(index, index + INBOX_CHECK_MAX);
  // The snoozed rows the count adds: not on the page, so checked once, beside the page's own rows.
  const snoozed = snoozedUnreadRows(rows, holding, first && view === "inbox");
  const toPrime = first ? [...rest, ...snoozed] : rest.slice(0, limit + INBOX_PRIME_MARGIN);
  // The records the checks read (a session, its task, its People list) are asked for together first, not row by row: a page and its count of a hundred rows is a few calls, not a few hundred. The page's rows, and
  // for a later page only its own page and a margin of rows (rows that fail their checks are replaced from the margin).
  await primeRows(deps, sessions, who, toPrime);
  const pageRows = readRowsInOrder(
    rest,
    { alone: () => examined === 0, room: () => (first ? INBOX_CHECK_MAX : limit + 1 - found.length), most: INBOX_ROW_CONCURRENCY },
    (row) => checked(deps, sessions, who, row, proofs),
    (row, outcome) => {
      if (outcome.status === "rejected") {
        // The read budget running out ends the page before this row, as long as the page has something to show (its cursor stays at the last row fully checked); a page with nothing yet, or any other failure, fails.
        if (isListReadBudget(outcome.reason) && found.length > 0) { cut = outcome.reason; return true; }
        throw outcome.reason;
      }
      index += 1;
      examined += 1;
      last = row;
      if (outcome.value !== undefined) found.push({ row, item: withHide(outcome.value, holding.get(`${row.sessionId}#${row.kind}`)) });
      return !first && found.length > limit;
    },
  );
  // The snoozed rows are counted beside the page, not after it. Both are settled before the answer (nothing keeps reading once it is given); a failure of the page's own reads is the one that answers.
  const snoozedUnread = await settledWith(pageRows, snoozedUnreadCount(deps, sessions, who, snoozed, proofs));
  const page = found.slice(0, limit);
  const more = found.length > limit;
  // A page with nothing to show never carries a cursor, so a person who can read none of their rows (lost access) sees exactly what a person with no rows sees.
  const cursorRow = more ? page[page.length - 1]!.row : (index < all.length || cut !== undefined) && found.length > 0 ? last : undefined;
  logTiming(deps, { rows_checked: examined + snoozed.length, proved: proofs.size, first, ms: performance.now() - started });
  return {
    items: page.map((entry) => entry.item),
    ...(cursorRow === undefined ? {} : { nextCursor: encodeCursor(cursorRow) }),
    ...(first && view === "inbox" ? { unread: found.filter((entry) => !entry.item.read).length + snoozedUnread } : {}),
  };
}

/** The one timing line of a listing: counts and milliseconds, no id, title or name. A fault of the log never reaches the answer. */
function logTiming(deps: InboxDeps, entry: { rows_checked: number; proved: number; first: boolean; ms: number }): void {
  try { deps.log?.({ event: "inbox.list_timing", ...entry, ms: Math.round(entry.ms), ...(deps.calls === undefined ? {} : { calls: deps.calls() }) }); } catch { /* the log never fails a read */ }
}

/**
 * Marks the person's own rows read: `ids` are rows (`inboxIdOf`), each looked up under the caller's own company and person, and only when the row still has the time the id names (a row that changed since it
 * was shown stays unread). An id that is not shaped like one refuses the whole call; an id with no row is skipped. Answers how many rows were marked.
 */
export async function markInboxRead(deps: Pick<InboxDeps, "store" | "now">, who: InboxPerson, ids: readonly unknown[]): Promise<number> {
  if (ids.length < 1 || ids.length > INBOX_READ_IDS_MAX) throw agentXError("CONFIG_INVALID", INBOX_BAD_READ);
  const parsed = ids.map((id) => parseInboxId(id));
  if (parsed.some((entry) => entry === undefined)) throw agentXError("CONFIG_INVALID", INBOX_BAD_READ);
  let marked = 0;
  for (const entry of new Map(parsed.map((one) => [`${one!.sessionId}.${one!.kind}.${String(one!.atMs)}`, one!])).values()) {
    const result = await deps.store.update({
      key: inboxKey(who.companyId, who.developerId, entry.sessionId, entry.kind), ops: [change.set("readAt", deps.now())],
      condition: when.and(when.present(), when.eq("atMs", entry.atMs), when.eq("orgId", who.companyId), when.eq("developerId", who.developerId)),
    });
    if (result.applied) marked += 1;
  }
  return marked;
}

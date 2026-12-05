// Inbox dismiss and snooze: what one person chose to hide from their OWN inbox. A hide row says "this person does not want to see this item now"; it never touches the task, its pull request, its approvals
// or anyone else's inbox, and it never merges, closes or declines anything.
//
// One row per company, person, session and kind (`ITEM#<session>#<kind>` in the person's own hide partition), naming the `atMs` of the inbox row it hid. A later event of the same kind rewrites the inbox row with a new
// `atMs`, and a change of kind is another row, so a hide only ever holds for the exact item that was hidden: anything new on the task brings it back with nothing deleted. A snooze also holds only until its time.
// Rows expire by themselves (a dismiss after 90 days, a snooze a day after its time) and the person erase removes the partition (`eraseHideRows`). A row never holds text of the task, only ids, times and the mode.
import { INDEX_EXPIRY_ATTRIBUTE, type DocumentStore, type StoredDocument } from "@agentx/contracts";

export type HideMode = "dismiss" | "snooze";
/** A dismiss is kept this long; an item still waiting after it simply shows again. */
export const HIDE_DISMISS_KEEP_SECONDS = 90 * 86_400;
/** A snooze row outlives its time by this much (the reader tests the time itself). */
export const HIDE_SNOOZE_MARGIN_SECONDS = 86_400;
/** The furthest a snooze may reach. */
export const HIDE_SNOOZE_MAX_DAYS = 30;
/** A hide or unhide request's answer is kept this long, so a repeat of the same request id gets the same answer. */
export const HIDE_REQUEST_KEEP_SECONDS = 86_400;
/** The most hide rows read for one person in one request. */
export const INBOX_HIDES_MAX = 1000;
const ITEM_PREFIX = "ITEM#";

export const inboxHidePartition = (orgId: string, developerId: string): string => `NOTIFY_INBOX_HIDE#${orgId}#${developerId}`;
export const inboxHideKey = (orgId: string, developerId: string, sessionId: string, kind: string) => ({ pk: inboxHidePartition(orgId, developerId), sk: `ITEM#${sessionId}#${kind}` });
export function inboxHideRequestKey(orgId: string, developerId: string, requestId: string) {
  const id = requestId.toLowerCase();
  return { pk: inboxHidePartition(orgId, developerId), sk: `REQ#${id}` };
}

/** The row that keeps the answer of one hide or unhide request (its `fingerprint` says what was asked), for `HIDE_REQUEST_KEEP_SECONDS`. */
export function inboxHideRequestRow(input: { orgId: string; developerId: string; requestId: string; fingerprint: string; answer: unknown; nowMs: number }): StoredDocument {
  const expiresAtSec = Math.floor(input.nowMs / 1000) + HIDE_REQUEST_KEEP_SECONDS;
  return {
    ...inboxHideRequestKey(input.orgId, input.developerId, input.requestId), entityType: "NOTIFY_INBOX_HIDE_REQUEST", orgId: input.orgId, developerId: input.developerId,
    fingerprint: input.fingerprint, answer: JSON.stringify(input.answer), expiresAtSec, [INDEX_EXPIRY_ATTRIBUTE]: expiresAtSec,
  };
}

/** One person's hide of one inbox row, as read back. */
export interface InboxHide { hiddenAtMs: number; mode: HideMode; untilMs?: number; sinceMs: number }

/** The hide row for one inbox row (`atMs` is the row's own time, the id's last part). */
export function inboxHideRow(input: { orgId: string; developerId: string; sessionId: string; kind: string; atMs: number; mode: HideMode; untilMs?: number | undefined; nowMs: number }): StoredDocument {
  const nowSeconds = Math.floor(input.nowMs / 1000);
  const expiresAtSec = input.mode === "snooze" && input.untilMs !== undefined ? Math.floor(input.untilMs / 1000) + HIDE_SNOOZE_MARGIN_SECONDS : nowSeconds + HIDE_DISMISS_KEEP_SECONDS;
  return {
    ...inboxHideKey(input.orgId, input.developerId, input.sessionId, input.kind), entityType: "NOTIFY_INBOX_HIDE", orgId: input.orgId, developerId: input.developerId, sessionId: input.sessionId, kind: input.kind,
    hiddenAtMs: input.atMs, mode: input.mode, ...(input.mode === "snooze" && input.untilMs !== undefined ? { untilMs: input.untilMs } : {}), sinceMs: input.nowMs, expiresAtSec, [INDEX_EXPIRY_ATTRIBUTE]: expiresAtSec,
  };
}

/** The hide a stored row stands for, if it is this person's, not expired and (for a snooze) not past its time; anything else is no hide. */
function hideOf(item: StoredDocument, who: { companyId: string; developerId: string }, nowMs: number): InboxHide | undefined {
  const { orgId, developerId, mode, hiddenAtMs, sinceMs, untilMs } = item;
  const expires = item["expiresAtSec"];
  if (orgId !== who.companyId || developerId !== who.developerId || (mode !== "dismiss" && mode !== "snooze") || typeof hiddenAtMs !== "number" || typeof sinceMs !== "number") return undefined;
  if (typeof expires !== "number" || expires <= Math.floor(nowMs / 1000)) return undefined;
  if (mode === "snooze" && (typeof untilMs !== "number" || untilMs <= nowMs)) return undefined;
  return { hiddenAtMs, mode, sinceMs, ...(mode === "snooze" ? { untilMs: untilMs as number } : {}) };
}

/** The person's live hides, by `<session>#<kind>`. */
export async function readHides(store: Pick<DocumentStore, "query">, who: { companyId: string; developerId: string }, nowMs: number): Promise<Map<string, InboxHide>> {
  const hides = new Map<string, InboxHide>();
  let cursor: string | undefined;
  let read = 0;
  do {
    const page = await store.query({ pk: inboxHidePartition(who.companyId, who.developerId), sk: { op: "beginsWith", prefix: ITEM_PREFIX }, limit: 100, ...(cursor === undefined ? {} : { cursor }) });
    for (const item of page.items) {
      read += 1;
      const hide = hideOf(item, who, nowMs);
      if (hide !== undefined) hides.set(item.sk.slice(ITEM_PREFIX.length), hide);
    }
    cursor = page.cursor;
  } while (cursor !== undefined && read < INBOX_HIDES_MAX);
  return hides;
}

/** Which hides an item allows, by its kind (the client reads this on every row, so it never guesses). */
export interface HideOptions { dismiss: boolean; snooze: boolean }
const NO_HIDE: HideOptions = { dismiss: false, snooze: false };
const SNOOZE_ONLY: HideOptions = { dismiss: false, snooze: true };
const ANY_HIDE: HideOptions = { dismiss: true, snooze: true };
/**
 * A limit stop (`paused`) can never be hidden: the task cannot spend until someone acts on it. An item waiting on the person (`needs_you`: a plan, design or requirements to approve, answers, a merge waiting on
 * them) can only be snoozed, so it always comes back. Everything else (`ready`, `failed`, `done`) can be dismissed or snoozed.
 */
export const hideOptionsOf = (kind: string): HideOptions => (kind === "paused" ? NO_HIDE : kind === "needs_you" ? SNOOZE_ONLY : ANY_HIDE);
export const hideAllowed = (kind: string, mode: HideMode): boolean => hideOptionsOf(kind)[mode];

/**
 * The hides that hold now, by `<session>#<kind>`, given the person's inbox rows. A hide holds only for the exact row that was hidden (same time), only when its kind allows that mode (a stored row that does not, from
 * any path, is ignored), and only while the task has posted nothing newer since the hide was made: a newer row of any kind on the same task brings it back.
 */
export function holdingHides(hides: ReadonlyMap<string, InboxHide>, rows: readonly { sessionId: string; kind: string; atMs: number }[]): Map<string, InboxHide> {
  const newest = new Map<string, number>();
  for (const row of rows) newest.set(row.sessionId, Math.max(newest.get(row.sessionId) ?? row.atMs, row.atMs));
  const holding = new Map<string, InboxHide>();
  for (const row of rows) {
    const key = `${row.sessionId}#${row.kind}`;
    const hide = hides.get(key);
    if (hide === undefined || hide.hiddenAtMs !== row.atMs || !hideAllowed(row.kind, hide.mode)) continue;
    if ((newest.get(row.sessionId) ?? row.atMs) > Math.max(row.atMs, hide.sinceMs)) continue;
    holding.set(key, hide);
  }
  return holding;
}

/** The hide as the client reads it on an item. */
export const hiddenView = (hide: InboxHide): { mode: HideMode; until?: string; since: string } => ({
  mode: hide.mode, ...(hide.untilMs === undefined ? {} : { until: new Date(hide.untilMs).toISOString() }), since: new Date(hide.sinceMs).toISOString(),
});

/** A person erase: every hide row (and kept request answer) of this person in this company; the partition is theirs alone. Answers how many rows went. */
export async function eraseHideRows(store: Pick<DocumentStore, "query" | "delete">, orgId: string, developerId: string): Promise<number> {
  let removed = 0;
  let cursor: string | undefined;
  do {
    const page = await store.query({ pk: inboxHidePartition(orgId, developerId), limit: 100, ...(cursor === undefined ? {} : { cursor }) });
    // The key is rebuilt from the person's own partition and the row's own parts (never forwarded), so only a row of this person is deleted.
    for (const item of page.items) {
      const [family, first, second] = item.sk.split("#");
      if (family === "ITEM" && first !== undefined && second !== undefined) await store.delete({ key: inboxHideKey(orgId, developerId, first, second) });
      else if (family === "REQ" && first !== undefined) await store.delete({ key: inboxHideRequestKey(orgId, developerId, first) });
      removed += 1;
    }
    cursor = page.cursor;
  } while (cursor !== undefined);
  return removed;
}

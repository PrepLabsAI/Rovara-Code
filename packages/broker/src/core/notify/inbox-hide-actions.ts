// Inbox dismiss and snooze, the two writes (`POST /v1/app/inbox/hide` and `/unhide`). Both act on the caller's own hide rows only: the partition is built from the live membership's company and the verified person,
// never from the body. A hide is accepted only for items the person can see in their inbox right now (the same checks as the list: their own row, the time the id names, the task still in that state, access read live),
// so another person's id, another company's id and an id the caller cannot read are all one refusal in fixed words that echoes nothing. A request id makes each call idempotent: its first answer is kept for a day and a
// repeat gets it back; the same request id sent for something else is refused. Nothing here changes a task, a pull request or an approval.
import { agentXError, when, type DocumentStore } from "@agentx/contracts";
import { INBOX_READ_IDS_MAX, inboxItemOf, type InboxDeps, type InboxPerson } from "./inbox.js";
import { HIDE_SNOOZE_MAX_DAYS, hideAllowed, inboxHideKey, inboxHideRequestKey, inboxHideRequestRow, inboxHideRow, type HideMode } from "./inbox-hide.js";
import { parseInboxId } from "./inbox-rows.js";

export const INBOX_BAD_HIDE = `Send { requestId, ids, mode } with 1 to ${String(INBOX_READ_IDS_MAX)} inbox ids, mode "dismiss" or "snooze", and for a snooze an "until" time in the future (no more than 30 days ahead, written like 2026-12-06T09:00:00Z).`;
export const INBOX_BAD_UNHIDE = `Send { requestId, ids } with 1 to ${String(INBOX_READ_IDS_MAX)} inbox ids.`;
export const INBOX_HIDE_NOT_FOUND = "Those items are not in your inbox as they were shown. Reload it and try again.";
export const INBOX_HIDE_NOT_ALLOWED = "A spending-limit stop cannot be hidden, and an item waiting for you can only be snoozed. Nothing was hidden.";
export const INBOX_REQUEST_REUSED = "That request id was already used for a different request. Use a new one.";

export interface HiddenAnswer { id: string; mode: HideMode; until?: string }
export interface HideAnswer { hidden: HiddenAnswer[] }
export interface UnhideAnswer { restored: string[] }
type Parsed = NonNullable<ReturnType<typeof parseInboxId>>;
type Store = Pick<DocumentStore, "get" | "put" | "update" | "query" | "delete">;
type HideDeps = Pick<InboxDeps, "access" | "link" | "now"> & { store: Store };

/** The distinct ids of a request, parsed; anything that is not 1..50 inbox ids is undefined. */
function idsOf(ids: readonly unknown[], bad: string, missing?: string): Parsed[] {
  if (ids.length < 1 || ids.length > INBOX_READ_IDS_MAX) throw agentXError("CONFIG_INVALID", bad);
  const parsed = ids.map((id) => parseInboxId(id));
  // A hide names items the person was shown: a text that is not an inbox id (the form is `<session>.<kind>.<ms>`) is no item of theirs, so it gets the same answer as an item that is not there.
  if (parsed.some((entry) => entry === undefined)) throw missing !== undefined && ids.every((id) => typeof id === "string") ? agentXError("NOT_FOUND", missing) : agentXError("CONFIG_INVALID", bad);
  return [...new Map(parsed.map((one) => [`${one!.sessionId}.${one!.kind}.${String(one!.atMs)}`, one!])).values()] as Parsed[];
}

/** The kept answer of an earlier call with this request id, when it was the same request. */
async function replay<T>(store: Pick<DocumentStore, "get">, who: InboxPerson, requestId: string, fingerprint: string, nowMs: number): Promise<T | undefined> {
  const kept = await store.get(inboxHideRequestKey(who.companyId, who.developerId, requestId));
  const expires = kept?.["expiresAtSec"];
  if (kept === undefined || kept["orgId"] !== who.companyId || kept["developerId"] !== who.developerId || typeof expires !== "number" || expires <= Math.floor(nowMs / 1000)) return undefined;
  if (kept["fingerprint"] !== fingerprint) throw agentXError("CONFIG_INVALID", INBOX_REQUEST_REUSED);
  return JSON.parse(typeof kept["answer"] === "string" ? kept["answer"] : "null") as T;
}

async function keep(store: Pick<DocumentStore, "put">, who: InboxPerson, requestId: string, fingerprint: string, answer: unknown, nowMs: number): Promise<void> {
  await store.put({ item: inboxHideRequestRow({ orgId: who.companyId, developerId: who.developerId, requestId, fingerprint, answer, nowMs }) });
}

/** A snooze time must be written as an ISO instant with its zone (`2026-12-06T09:00:00Z` or `+05:30`): a form like "1", "tomorrow" or one with no zone (read in the host's own zone) is not one. */
const ISO_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/u;

/** The snooze time of a request: an ISO instant after now and within `HIDE_SNOOZE_MAX_DAYS`; undefined for a dismiss. Code clamps it because the client computes it. */
function untilOf(mode: unknown, until: unknown, nowMs: number): number | undefined {
  if (mode === "dismiss") { if (until !== undefined) throw agentXError("CONFIG_INVALID", INBOX_BAD_HIDE); return undefined; }
  if (mode !== "snooze" || typeof until !== "string" || until.length > 40) throw agentXError("CONFIG_INVALID", INBOX_BAD_HIDE);
  const shape = ISO_INSTANT.exec(until);
  const at = shape === null ? Number.NaN : Date.parse(until);
  // An impossible day (31 February) is rolled forward by the parser; the instant read back in UTC would not name the written day only when the zone shifts it, so check the day exists.
  const day = shape === null ? undefined : new Date(Date.UTC(Number(shape[1]), Number(shape[2]) - 1, Number(shape[3])));
  const real = day !== undefined && day.getUTCMonth() === Number(shape![2]) - 1 && day.getUTCDate() === Number(shape![3]);
  if (!real || !Number.isFinite(at) || at <= nowMs || at > nowMs + HIDE_SNOOZE_MAX_DAYS * 86_400_000) throw agentXError("CONFIG_INVALID", INBOX_BAD_HIDE);
  return at;
}

/**
 * Hides the person's own items from their inbox: `dismiss` until something new happens on the task, `snooze` until `until` (or something new). Every id must be an item the person can see now, or the whole call is
 * refused and nothing is written. Every id's kind must allow the mode (`hideOptionsOf`): a limit stop (`paused`) is never hidden and an item waiting on the person (`needs_you`) is only snoozed; one that does not
 * refuses the whole call, before anything is read or replayed.
 */
export async function hideInboxItems(deps: HideDeps, who: InboxPerson, input: { requestId: string; ids: readonly unknown[]; mode: unknown; until?: unknown }): Promise<HideAnswer> {
  const nowMs = deps.now();
  const untilMs = untilOf(input.mode, input.until, nowMs);
  const mode = input.mode as HideMode;
  const ids = idsOf(input.ids, INBOX_BAD_HIDE, INBOX_HIDE_NOT_FOUND);
  if (ids.some((id) => !hideAllowed(id.kind, mode))) throw agentXError("CONFIG_INVALID", INBOX_HIDE_NOT_ALLOWED);
  const fingerprint = JSON.stringify([mode, untilMs ?? null, ids.map((id) => `${id.sessionId}.${id.kind}.${String(id.atMs)}`).sort()]);
  const again = await replay<HideAnswer>(deps.store, who, input.requestId, fingerprint, nowMs);
  if (again !== undefined) return again;
  const items = await Promise.all(ids.map((id) => inboxItemOf(deps, who, id)));
  if (items.some((item) => item === undefined)) throw agentXError("NOT_FOUND", INBOX_HIDE_NOT_FOUND);
  const hidden: HiddenAnswer[] = [];
  for (const [index, id] of ids.entries()) {
    await deps.store.put({ item: inboxHideRow({ orgId: who.companyId, developerId: who.developerId, sessionId: id.sessionId, kind: id.kind, atMs: id.atMs, mode, untilMs, nowMs }) });
    hidden.push({ id: items[index]!.id, mode, ...(untilMs === undefined ? {} : { until: new Date(untilMs).toISOString() }) });
  }
  const answer: HideAnswer = { hidden };
  await keep(deps.store, who, input.requestId, fingerprint, answer, nowMs);
  return answer;
}

/** Brings the person's own hidden items back at once. An id that names nothing hidden (never hidden, already back, another person's) restores nothing; it is not an error. */
export async function unhideInboxItems(deps: Pick<HideDeps, "store" | "now">, who: InboxPerson, input: { requestId: string; ids: readonly unknown[] }): Promise<UnhideAnswer> {
  const nowMs = deps.now();
  const ids = idsOf(input.ids, INBOX_BAD_UNHIDE);
  const fingerprint = JSON.stringify(["unhide", ids.map((id) => `${id.sessionId}.${id.kind}.${String(id.atMs)}`).sort()]);
  const again = await replay<UnhideAnswer>(deps.store, who, input.requestId, fingerprint, nowMs);
  if (again !== undefined) return again;
  const restored: string[] = [];
  for (const id of ids) {
    const result = await deps.store.delete({
      key: inboxHideKey(who.companyId, who.developerId, id.sessionId, id.kind),
      condition: when.and(when.present(), when.eq("hiddenAtMs", id.atMs), when.eq("orgId", who.companyId), when.eq("developerId", who.developerId)),
    });
    if (result.applied) restored.push(`${id.sessionId}.${id.kind}.${String(id.atMs)}`);
  }
  const answer: UnhideAnswer = { restored };
  await keep(deps.store, who, input.requestId, fingerprint, answer, nowMs);
  return answer;
}

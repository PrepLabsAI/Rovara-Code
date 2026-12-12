// ONE-PLAN 1210 (PLAN.md 5.6, C.11): the web sink of the one notifier. A `web` notice for a person is one inbox row (the Today badge and the inbox read it), one pending row (the drain in `web-drain.ts` batches it into the chat they
// chose, or their email) and a realtime hint. It decides and words nothing; the rows are keyed by person, subject and kind, so a repeat replaces itself. The notices that are not about a task's view (the admins' knowledge and model
// notices, upkeep paused, setup broken, a stale wait's reminder) come through here too, as a company telling (`CompanyTelling`, sent by `tellPeople` in `notifier.ts`): the same rows, the same drain.
import { INDEX_EXPIRY_ATTRIBUTE, SessionIdSchema, isRealtimeNotice, type AgentSessionRecord, type DocumentStore, type OrgId, type RealtimeEntry, type RealtimePublisher } from "@agentx/contracts";
import { PROJECT_NOTICE_KINDS, projectNoticeRow, putInboxRow, type ProjectNoticeKind } from "../notify/inbox-rows.js";
import { pendingRowKey, pendingStaleWaitKey } from "../notify/pending-keys.js";
import type { StaleWaitNote } from "../notify/stale-wait-words.js";
import { SessionStore } from "../sessions/store.js";
import { ADMIN_NOTICE_KINDS, attentionKindOf, type AdminNoticeKind, type AttentionKind, type PendingKind } from "./web-drain.js";
import { tellPeople, type Binding, type Sink } from "./notifier.js";
import type { WebNote } from "./web-people.js";

const NOTE_KEEP_SECONDS = 3 * 86_400;
const PENDING_KEEP_SECONDS = 3 * 86_400;
/** The most people one company telling names. */
const PEOPLE_MAX = 50;
const NOTICE_ID = /^[A-Za-z0-9_-]{1,64}$/u;

/**
 * A notice that is not the status of a task view: what the row says (`kind`), the subject its row is keyed by (`subjectId`: a session id, or the id of the notice and its project) and, for a stale wait, the wait it is about. An admin
 * notice (no session, no project) makes a pending row alone; a project notice (upkeep paused, setup broken) a pending row and a project row in the inbox; a stale wait the task's own row for the state it stands in.
 */
export interface CompanyTelling { kind: AttentionKind | AdminNoticeKind; subjectId: string; staleWait?: { note: StaleWaitNote; revision: number } | undefined }

export interface WebSinkDeps {
  store: Pick<DocumentStore, "get" | "put" | "query">;
  orgId: OrgId;
  now: () => number;
  /** Whether anything can message a person. False: only the inbox rows are kept. */
  canNotify: () => boolean;
  /** The sign-in reverse index of the owner (`core/notify/person-index.ts`), kept when they are told, so their email can be found. */
  remember?: ((session: AgentSessionRecord) => Promise<void>) | undefined;
  realtime?: (() => Pick<RealtimePublisher, "publish"> | undefined) | undefined;
  log?: ((entry: Record<string, unknown>) => void) | undefined;
}

/**
 * Tells each person's open pages that what waits for them changed, so they read again. A hint only: the notice carries the subject id and the kind, never a title, a person's words or a secret. Never throws (a push is never a
 * reason for a notice to fail).
 */
export const attentionNotice = (sessionId: string, kind: AttentionKind): { type: string; sessionId: string; kind: AttentionKind } => ({ type: "attention.changed", sessionId, kind });

export async function publishAttentionChanged(realtime: Pick<RealtimePublisher, "publish"> | undefined, companyId: string, people: readonly string[], sessionId: string, kind: AttentionKind): Promise<void> {
  if (realtime === undefined || people.length === 0) return;
  const notice = attentionNotice(sessionId, kind);
  if (!isRealtimeNotice(notice)) return;
  const entries: RealtimeEntry[] = people.map((personId) => ({ audience: { kind: "person", personId }, notice }));
  try { await realtime.publish({ companyId, entries, deadline: Date.now() + 1_000 }); } catch { /* a push never fails a notice */ }
}

const isAdminKind = (kind: PendingKind): kind is AdminNoticeKind => (ADMIN_NOTICE_KINDS as readonly string[]).includes(kind);
const isProjectKind = (kind: PendingKind): kind is ProjectNoticeKind => (PROJECT_NOTICE_KINDS as readonly string[]).includes(kind);

/** The person's inbox row for a notice of this kind: a task's row, a project notice's row, none for an admin notice. A failed write is logged in fixed words and never throws: the inbox is never a reason for a notice to fail. */
async function writeInboxRows(deps: { store: Pick<DocumentStore, "put">; log?: ((entry: Record<string, unknown>) => void) | undefined }, at: { orgId: OrgId; sessionId: string; at: string }, kind: AttentionKind | AdminNoticeKind, developerId: string, nowMs: number): Promise<void> {
  if (isAdminKind(kind)) return;
  if (!isProjectKind(kind)) return putInboxRow(deps.store, deps.log, { orgId: at.orgId, developerId, sessionId: at.sessionId, kind, at: at.at, nowMs }, INDEX_EXPIRY_ATTRIBUTE);
  try { await deps.store.put({ item: projectNoticeRow({ orgId: at.orgId, developerId, subjectId: at.sessionId, kind, at: at.at, nowMs }, INDEX_EXPIRY_ATTRIBUTE) }); } catch (error) { deps.log?.({ event: "attention.inbox_failed", sessionId: at.sessionId, error: error instanceof Error ? error.name : "unknown" }); }
}

/**
 * One pending row (what the drain empties) and, by kind, one inbox row per person. `pending: false` (a host that can message nobody) keeps only the inbox rows. A stale wait's pending row is its own (`pendingStaleWaitKey`), so it
 * never replaces the ordinary row of the same session and kind. The one writer of both rows.
 */
export async function writeQueuedRows(
  deps: { store: Pick<DocumentStore, "put">; log?: ((entry: Record<string, unknown>) => void) | undefined; pending?: boolean },
  at: { orgId: OrgId; sessionId: string; at: string },
  kind: AttentionKind | AdminNoticeKind,
  people: readonly string[],
  nowMs: number,
  staleWait?: { note: StaleWaitNote; revision: number },
): Promise<void> {
  for (const developerId of people) {
    if (deps.pending !== false) await deps.store.put({
      item: { ...(staleWait === undefined ? pendingRowKey : pendingStaleWaitKey)(at.orgId, developerId, at.sessionId, kind), entityType: "NOTIFY_PENDING", orgId: at.orgId, developerId, sessionId: at.sessionId, kind, at: at.at, ...(staleWait === undefined ? {} : { staleWait: staleWait.note, staleWaitRevision: staleWait.revision }), [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(nowMs / 1000) + PENDING_KEEP_SECONDS },
    });
    await writeInboxRows(deps, at, kind, developerId, nowMs);
  }
}

/** A company telling for one person: the rows of its kind, and a hint to the open pages (an admin notice has none). */
async function sendCompany(deps: WebSinkDeps, personId: string, { kind, subjectId, staleWait }: CompanyTelling): Promise<void> {
  const nowMs = deps.now();
  await writeQueuedRows({ store: deps.store, ...(deps.log === undefined ? {} : { log: deps.log }), pending: deps.canNotify() }, { orgId: deps.orgId, sessionId: subjectId, at: new Date(nowMs).toISOString() }, kind, [personId], nowMs, staleWait);
  if (!isAdminKind(kind)) await publishAttentionChanged(deps.realtime?.(), deps.orgId, [personId], subjectId, kind);
}

/** A note kept on the task (the asker's reminder to the admins, an admin's stop of the owner's task): one pending row, told in plain words. */
async function sendNote(deps: WebSinkDeps, binding: Extract<Binding, { kind: "web" }>, note: Pick<WebNote, "kind" | "by">): Promise<void> {
  if (!deps.canNotify()) return;
  const nowMs = deps.now();
  const by = note.kind === "plan_admin_reminder" ? { remindedBy: note.by } : { stoppedBy: note.by };
  await deps.store.put({ item: { ...pendingRowKey(deps.orgId, binding.personId, binding.sessionId, note.kind), entityType: "NOTIFY_PENDING", orgId: deps.orgId, developerId: binding.personId, sessionId: binding.sessionId, kind: note.kind, at: new Date(nowMs).toISOString(), ...by, [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(nowMs / 1000) + NOTE_KEEP_SECONDS } });
}

export function webSink(deps: WebSinkDeps): Sink {
  return {
    async send(binding, notice) {
      if (binding.kind !== "web" || notice.target !== "web") throw new Error("a web sink takes only web notices");
      if (notice.why === "company") return sendCompany(deps, binding.personId, notice.telling);
      if (notice.note !== undefined) return sendNote(deps, binding, notice.note);
      const { orgId } = deps;
      const nowMs = deps.now();
      // The kind is the session's own word for where the task stands (Needs you, Paused, Ready to merge, Failed, Merged or Closed), so the row says what the drain will check again; a session that stands in none is not told.
      const session = await new SessionStore(deps.store).get(orgId, SessionIdSchema.parse(binding.sessionId));
      const kind = session === undefined ? undefined : attentionKindOf(session.summary);
      if (session === undefined || kind === undefined) return;
      await writeQueuedRows({ store: deps.store, ...(deps.log === undefined ? {} : { log: deps.log }), pending: deps.canNotify() }, { orgId, sessionId: binding.sessionId, at: new Date(nowMs).toISOString() }, kind, [binding.personId], nowMs);
      await publishAttentionChanged(deps.realtime?.(), orgId, [binding.personId], binding.sessionId, kind);
      if (binding.role === "owner") await deps.remember?.(session).catch(() => undefined);
    },
  };
}

/** What a company telling reached: how many people were told and how many sends failed (a failed one is logged by the notifier and is owed again at the next try). */
export interface Told { told: number; failed: number }

/** The one way a notice with no task view reaches the web sink: the people named, each with a company-scoped `web` binding of their own. Never throws. */
export type Teller = (telling: CompanyTelling, people: readonly string[]) => Promise<Told>;

export function webTeller(deps: WebSinkDeps): Teller {
  const sinks = { web: webSink(deps) };
  const log = (event: string, fields: Record<string, unknown>): void => deps.log?.({ event, ...fields });
  return (telling, people) => tellPeople({ sinks, log }, telling, people.slice(0, PEOPLE_MAX));
}

/**
 * An admin notice (the audit's unusual knowledge read, a model's retirement) for the people named: fixed words, a pending row each. `noticeId` makes the row: the same notice again replaces it, so nothing piles up. Nothing is written
 * where nobody can be told. Answers how many people were told.
 */
export async function tellAdminNotice(deps: WebSinkDeps, notice: { developerIds: readonly string[]; noticeId: string; kind: AdminNoticeKind }): Promise<number> {
  if (!deps.canNotify() || !NOTICE_ID.test(notice.noticeId) || !ADMIN_NOTICE_KINDS.includes(notice.kind)) return 0;
  return (await webTeller(deps)({ kind: notice.kind, subjectId: notice.noticeId }, notice.developerIds)).told;
}

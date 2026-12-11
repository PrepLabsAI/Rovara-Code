// ONE-PLAN 1210 (PLAN.md 5.6, C.11): the web sink of the one notifier. A `web` notice for a person is one inbox row (the Today badge and the inbox read it), one pending row (the delivery in `core/notify/attention.ts` batches it into the chat
// they chose, or their email) and a realtime hint. It decides and words nothing; the rows are keyed by person, session and kind, so a repeat replaces itself.
import { INDEX_EXPIRY_ATTRIBUTE, SessionIdSchema, type AgentSessionRecord, type DocumentStore, type OrgId, type RealtimePublisher } from "@agentx/contracts";
import { attentionKindOf, publishAttentionChanged, writeQueuedRows } from "../notify/attention.js";
import { pendingRowKey } from "../notify/pending-keys.js";
import { SessionStore } from "../sessions/store.js";
import type { Sink } from "./notifier.js";

const NOTE_KEEP_SECONDS = 3 * 86_400;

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

export function webSink(deps: WebSinkDeps): Sink {
  return {
    async send(binding, notice) {
      if (binding.kind !== "web" || notice.target !== "web") throw new Error("a web sink takes only web notices");
      const { orgId, now } = deps;
      const nowMs = now();
      const at = new Date(nowMs).toISOString();
      const pending = deps.canNotify();
      if (notice.note !== undefined) {
        if (!pending) return;
        const by = notice.note.kind === "plan_admin_reminder" ? { remindedBy: notice.note.by } : { stoppedBy: notice.note.by };
        await deps.store.put({ item: { ...pendingRowKey(orgId, binding.personId, binding.sessionId, notice.note.kind), entityType: "NOTIFY_PENDING", orgId, developerId: binding.personId, sessionId: binding.sessionId, kind: notice.note.kind, at, ...by, [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(nowMs / 1000) + NOTE_KEEP_SECONDS } });
        return;
      }
      // The kind is the session's own word for where the task stands (Needs you, Paused, Ready to merge, Failed, Merged or Closed), so the row says what the delivery will check again; a session that stands in none is not told.
      const session = await new SessionStore(deps.store).get(orgId, SessionIdSchema.parse(binding.sessionId));
      const kind = session === undefined ? undefined : attentionKindOf(session.summary);
      if (session === undefined || kind === undefined) return;
      await writeQueuedRows({ store: deps.store, ...(deps.log === undefined ? {} : { log: deps.log }), pending }, { orgId, sessionId: binding.sessionId, at }, kind, [binding.personId], nowMs);
      await publishAttentionChanged(deps.realtime?.(), orgId, [binding.personId], binding.sessionId, kind);
      if (binding.role === "owner") await deps.remember?.(session).catch(() => undefined);
    },
  };
}

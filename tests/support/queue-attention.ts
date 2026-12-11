// What the delivery tests feed the queue with: the rows a session's move into a state that asks someone to act leaves for its owner. In the product the notifier's web sink writes them (`core/notifier/web-sink.ts`, tested in
// `web-notices-1211.test.ts`); the delivery tests only need rows to deliver, written the same way.
import { sessionTaskStatus, type DocumentStore, type RealtimePublisher } from "@agentx/contracts";
import { attentionKindOf, publishAttentionChanged, writeQueuedRows } from "../../packages/broker/src/core/notify/attention.js";
import type { SessionChange } from "../../packages/broker/src/core/sessions/summary.js";

export async function queueAttention(deps: { store: Pick<DocumentStore, "put">; now?: () => Date; log?: (entry: Record<string, unknown>) => void; realtime?: Pick<RealtimePublisher, "publish"> | undefined }, change: SessionChange): Promise<number> {
  const kind = attentionKindOf(change.summary);
  const before = sessionTaskStatus(change.previous), after = sessionTaskStatus(change.summary);
  if (change.session.subject.kind !== "task" || kind === undefined || (change.previous as { display?: unknown }).display === undefined || (before.state === after.state && before.reason === after.reason)) return 0;
  if (change.session.endedAt !== undefined && kind !== "done" && kind !== "failed") return 0;
  const nowMs = (deps.now ?? (() => new Date()))().getTime();
  const people = [change.session.owner.developerId];
  try { await writeQueuedRows({ store: deps.store, ...(deps.log === undefined ? {} : { log: deps.log }) }, { orgId: change.orgId, sessionId: change.sessionId, at: change.at }, kind, people, nowMs); } catch { return 0; }
  await publishAttentionChanged(deps.realtime, change.orgId, people, change.sessionId, kind);
  return people.length;
}

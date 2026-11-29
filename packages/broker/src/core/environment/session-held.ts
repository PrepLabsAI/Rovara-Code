// At the end of a Get ready run (SESSION-2): a message the run kept for the AI (it was not working when the message came) that no repository needed is NOT left saying `delivered`. The worker says how many such messages
// were left over (the last ones: the AI takes every held message at its next prompt, so the ones left are the newest); the broker marks that many `not_used` (a state of the message's own, never shown on the wire) and writes
// ONE fixed line in the session. A run that was stopped or failed sends no count, so its messages keep what they said: "kept for the next fix", which is true.
import { RUN_MESSAGE_WORDS, agentSessionKey, change, sessionEventId, when, type AgentSessionRecord, type DocumentStore, type SessionMessage } from "@agentx/contracts";
import { SessionStore, sessionEventItem } from "../sessions/store.js";
import { messageKey, messageOf } from "../sessions/steer.js";
import type { TaskRecord } from "../task-flow/records.js";

/** The delivery reasons of a message the run kept for the AI (typed with the press, or sent while the AI was not working). */
const KEPT_REASONS: ReadonlySet<string> = new Set([RUN_MESSAGE_WORDS.heldForFix, RUN_MESSAGE_WORDS.withFirstPrompt]);

/** The worker's count of left-over messages in a run's result (nothing for any other shape). */
export function heldUnusedOf(result: unknown): number {
  const summary = typeof result === "object" && result !== null ? (result as { environmentRunSummary?: { heldUnused?: unknown } }).environmentRunSummary : undefined;
  const count = summary?.heldUnused;
  return typeof count === "number" && Number.isInteger(count) && count > 0 && count <= 10 ? count : 0;
}

/** Marks the newest `unused` kept messages of the run's session `not_used` and writes the run's one line. Answers how many it marked. Never throws: a mark it cannot make is only a message that says what it said. */
export async function settleUnusedMessages(deps: { store: DocumentStore; now: () => Date }, task: Pick<TaskRecord, "companyId" | "sessionId">, unused: number): Promise<number> {
  try {
    if (unused <= 0 || typeof task.sessionId !== "string") return 0;
    const session = await new SessionStore(deps.store).get(task.companyId, task.sessionId);
    if (session === undefined) return 0;
    const kept = await keptMessagesOf(deps.store, session);
    const left = kept.sort((a, b) => a.createdAt.localeCompare(b.createdAt)).slice(-unused);
    if (left.length === 0) return 0;
    // The run's one line is written first: it is the record that this end was settled, so a repeat of the end marks nothing more.
    const at = deps.now().toISOString();
    const line = await deps.store.transact([sessionEventItem(session, { eventId: sessionEventId("run_held_unused", task.sessionId), at, type: "status", actor: { kind: "agent" }, source: "app", text: RUN_MESSAGE_WORDS.unusedLine })]);
    if (!line.applied) return 0;
    let marked = 0;
    for (const message of left) {
      const result = await deps.store.update({ key: messageKey(session, message.messageId), ops: [change.set("deliveryObservation", { state: "not_used" })], condition: when.and(when.present(), when.eq(["delivery", "state"], "delivered"), when.notExists("deliveryObservation")) });
      if (result.applied) marked += 1;
    }
    return marked;
  } catch {
    return 0;
  }
}

/** The session's messages the run kept for the AI and nobody has yet said anything more about. */
async function keptMessagesOf(store: DocumentStore, session: AgentSessionRecord): Promise<SessionMessage[]> {
  const kept: SessionMessage[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.query({ pk: agentSessionKey(session.orgId, session.sessionId, "META").pk, sk: { op: "beginsWith", prefix: "MESSAGE#msg_" }, ...(cursor === undefined ? {} : { cursor }) });
    for (const item of page.items) {
      const message = messageOf(item, session);
      if (message?.kind === "steer" && message.delivery?.state === "delivered" && KEPT_REASONS.has(message.delivery.reason ?? "") && item["deliveryObservation"] === undefined) kept.push(message);
    }
    cursor = page.cursor;
  } while (cursor !== undefined);
  return kept;
}

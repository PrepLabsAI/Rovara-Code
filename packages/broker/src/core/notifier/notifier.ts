// ONE-PLAN 1210 (PLAN.md 5.6): the ONE notifier. `notify(taskId)` reads the task's view once, and for each place that follows the task (a Slack thread, a Linear session, a person's web notices) asks `decideNotices` what it is
// owed and sends it through that place's sink. It replaces four text systems with one decision (the old ones keep running until each is moved onto this; see the lane's report).
//
// Rules this file keeps:
//   - At least once, made safe by stable keys: every notice has a key made from the task, the place and the view version, and a sink that can (Slack's message `key`, Linear's activity id) drops a repeat. A place's `Seen` is
//     written only after every notice for it went out, so a failed send is owed again at the next change.
//   - It never throws to the change that caused it, and no failure is silent: a failed send is a counted, logged `notifier.sink_failed`, and a text cut to fit is a counted `notifier.text_shortened` (P2).
//   - A task with no view (not readable now) says nothing and writes nothing.
//   - One place failing does not stop the others: a Linear outage never holds back the Slack thread.
import { channelEventId, type ChannelAdapter, type ConversationRef, type TaskView } from "@agentx/contracts";
import { createHash } from "node:crypto";
import { decideNotices, seenOf, type Notice, type Seen, type TargetKind } from "./decide.js";
import type { RenderContext } from "./render.js";
import { sendChatEvent } from "./sender.js";

/** A place that follows a task. `ref` is its stable name (the thread, the session, the person), the key its `Seen` is stored under. */
export type Binding =
  | { kind: "slack"; ref: string; conversation: ConversationRef; ctx?: RenderContext | undefined }
  | { kind: "linear"; ref: string; sessionId: string; ctx?: RenderContext | undefined }
  | { kind: "web"; ref: string; personId: string; ctx?: RenderContext | undefined };

export interface Sink {
  /** Sends one notice to one binding. `eventId` is stable for the same notice, so a sink that can drops a repeat. Throws when the send failed. */
  send(binding: Binding, notice: Notice, meta: { eventId: string }): Promise<void>;
}

export interface SeenStore {
  read(taskId: string, binding: Binding): Promise<Seen | undefined>;
  write(taskId: string, binding: Binding, seen: Seen): Promise<void>;
}

export interface NotifierPorts {
  /** The task's view for the notifier's own reader (the person-facing one: the task's owner), or undefined when it cannot be read now. */
  viewOf(taskId: string): Promise<TaskView | undefined>;
  bindings(taskId: string): Promise<Binding[]>;
  /** For a task that waits on a move needing a reason typed on the page (past the plan check, release of a hold): the one sentence a chat adds, with the page's link. Undefined: nothing to add. */
  pageWords?(taskId: string, view: TaskView): Promise<string | undefined>;
  seen: SeenStore;
  sinks: Partial<Record<TargetKind, Sink>>;
  now: () => number;
  log: (event: string, fields: Record<string, unknown>) => void;
}

export interface NotifyResult { sent: number; failed: number; skipped: number }

/** Stable for the same notice (a retry makes the same id) and different for an edit of the same message (same key, new words), so a sink that drops repeats never drops the edit. */
const eventIdOf = (taskId: string, binding: Binding, notice: Notice): string => {
  const body = notice.target === "slack" ? notice.message : notice.target === "linear" ? notice.activity : notice.line;
  return `evt_${createHash("sha256").update(JSON.stringify(["notifier", taskId, binding.kind, binding.ref, notice.key, notice.mode, body]), "utf8").digest("base64url").slice(0, 32)}`;
};

async function notifyBinding(ports: NotifierPorts, view: TaskView, binding: Binding, pageWords: string | undefined): Promise<Pick<NotifyResult, "sent" | "failed">> {
  const sink = ports.sinks[binding.kind];
  if (sink === undefined) return { sent: 0, failed: 0 };
  const prev = await ports.seen.read(view.id, binding);
  const ctx: RenderContext = { ...binding.ctx, ...(pageWords === undefined || binding.kind !== "slack" ? {} : { pageWords }) };
  const notices = decideNotices({ prev, next: view, target: binding.kind, ctx, now: ports.now() });
  let sent = 0;
  for (const notice of notices) {
    const cut = notice.target === "slack" ? notice.message.shortened : 0;
    if (cut > 0) ports.log("notifier.text_shortened", { task: view.id, target: binding.kind, count: cut });
    try {
      await sink.send(binding, notice, { eventId: eventIdOf(view.id, binding, notice) });
      sent += 1;
    } catch (error) {
      // Counted and logged; the Seen is not written, so this notice is owed again at the next change.
      ports.log("notifier.sink_failed", { task: view.id, target: binding.kind, why: notice.why, error: error instanceof Error ? error.name : "unknown" });
      return { sent, failed: 1 };
    }
  }
  if (notices.length > 0) await ports.seen.write(view.id, binding, seenOf(view, ports.now()));
  return { sent, failed: 0 };
}

export function createNotifier(ports: NotifierPorts): { notify(taskId: string): Promise<NotifyResult> } {
  return {
    async notify(taskId) {
      const total: NotifyResult = { sent: 0, failed: 0, skipped: 0 };
      let view: TaskView | undefined;
      let bindings: Binding[];
      let pageWords: string | undefined;
      try {
        view = await ports.viewOf(taskId);
        bindings = view === undefined ? [] : await ports.bindings(taskId);
        pageWords = view === undefined || bindings.length === 0 ? undefined : await ports.pageWords?.(taskId, view);
      } catch (error) {
        ports.log("notifier.read_failed", { task: taskId, error: error instanceof Error ? error.name : "unknown" });
        return { ...total, failed: 1 };
      }
      if (view === undefined) return { ...total, skipped: 1 };
      for (const binding of bindings) {
        try {
          const done = await notifyBinding(ports, view, binding, pageWords);
          total.sent += done.sent;
          total.failed += done.failed;
        } catch (error) {
          ports.log("notifier.binding_failed", { task: taskId, target: binding.kind, error: error instanceof Error ? error.name : "unknown" });
          total.failed += 1;
        }
      }
      return total;
    },
  };
}

/**
 * A chat sink over a channel adapter (`deliver(ChannelEvent)`): a `post` and an `edit` are both a `message` event; an edit reuses the status message's `key`, which the adapter replaces in place where it can. The event id is
 * the notice's own, stable across retries, so the adapter drops a repeat.
 */
export function channelMessageSink(adapter: Pick<ChannelAdapter, "deliver">, channel: string, now: () => number): Sink {
  return {
    async send(binding, notice, meta) {
      if (binding.kind !== "slack" || notice.target !== "slack") throw new Error("a chat sink takes only chat notices");
      const id = /^evt_[A-Za-z0-9_-]{16,64}$/u.test(meta.eventId) ? meta.eventId : channelEventId();
      await sendChatEvent(adapter, {
        version: 1, id, channel, conversation: binding.conversation, createdAt: new Date(now()).toISOString(), type: "message",
        data: { text: notice.message.text, key: notice.key.replace(/[^A-Za-z0-9._:-]/gu, "_").slice(0, 128), parts: notice.message.parts },
      });
    },
  };
}

// ONE-PLAN 1210 (PLAN.md 5.6): the sinks of the one notifier, over the posting clients that already exist. A sink takes a notice the notifier decided and sends it; it never decides, words or filters. It throws when the send failed, so the
// notifier counts it, logs it and leaves the place's `Seen` unwritten (the notice is owed again).
//   chat    the channel adapter's `deliver` (Slack's `chat.postMessage` / `chat.update`, by the message `key`), through the one sender (`sender.ts`)
//   linear  a Linear agent session's `agentActivityCreate`, the activity id made from the notice's stable event id, so Linear drops a repeat
import type { ChannelAdapter } from "@agentx/contracts";
import type { LinearAgentActivityInput } from "../../plugins/tracker/linear/api.js";
import { channelMessageSink, type Sink } from "./notifier.js";
import { sendLinearActivity } from "./sender.js";

/** A chat sink that finds the adapter of the binding's own channel (a company has one per chat product). A binding whose channel has no adapter here fails, so the notice is owed again. */
export function chatSink(adapterFor: (channel: string) => Pick<ChannelAdapter, "deliver"> | undefined, now: () => number): Sink {
  return {
    async send(binding, notice, meta) {
      if (binding.kind !== "slack" && binding.kind !== "chat") throw new Error("a chat sink takes only chat bindings");
      const adapter = adapterFor(binding.conversation.channel);
      if (adapter === undefined) throw new Error("the chat adapter is unavailable");
      await channelMessageSink(adapter, binding.conversation.channel, now).send(binding, notice, meta);
    },
  };
}

/** The longest a Linear call may take before it counts as failed (the notifier's caller has its own time budget). */
export const LINEAR_SEND_TIMEOUT_MS = 5_000;

/** A Linear sink over the agent-activity port. `activityIdOf` makes Linear's activity id (a UUID) from the session and the notice's stable event id. */
export function linearActivitySink(port: (input: LinearAgentActivityInput) => Promise<boolean>, activityIdOf: (sessionId: string, eventId: string) => string): Sink {
  return {
    async send(binding, notice, meta) {
      if (binding.kind !== "linear" || notice.target !== "linear") throw new Error("a Linear sink takes only Linear notices");
      const { activity } = notice;
      const base = { sessionId: binding.sessionId, activityId: activityIdOf(binding.sessionId, meta.eventId), signal: AbortSignal.timeout(LINEAR_SEND_TIMEOUT_MS) };
      await sendLinearActivity(port, activity.type === "action"
        ? { ...base, type: "action", action: activity.action, parameter: activity.parameter, ...(activity.result === undefined ? {} : { result: activity.result }) }
        : { ...base, type: activity.type, body: activity.body });
    },
  };
}

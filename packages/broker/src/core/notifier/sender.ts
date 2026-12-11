// ONE-PLAN 1210: the ONE sender. Every message the task machinery sends to a person in Slack or Linear (a thread notice, an approval card, a stop, a Linear agent activity, a ticket comment) leaves through a function of this
// file, so there is one place a task-status message is sent from, and `tests/unit/one-sender-1210.test.ts` fails when any other file posts one directly.
//
// This is a sender, not a second decision: what to say is the notifier's (`decide.ts`, `render.ts`, `words.ts`) or the caller's own moment (a milestone, an attention row), and WHETHER it was already told stays with each caller's
// own claim (a claim row per notice, a stable event id, Linear's activity id, a tracker comment `key`). The sender passes the event, its id and its key through UNCHANGED, so the thread a message goes to, the edit-in-place key and the
// repeat-drop of every path behave exactly as before. It never decides who may be told (the callers' company and member checks come first) and it never changes a permission.
//
// What is a task-status message here is every send to a conversation (`ChannelAdapter.deliver`), a Linear agent session (`agentActivity`), a ticket comment (`Tracker.comment`, `updateComment`) and the retired Slack notifier's own
// posts and edits (`SlackPost`, `SlackEdit`), and the Slack router's thread notices (`SlackThreadMessage`) and private notes. The Slack and Linear transports themselves (the adapters, the Web API clients) are what this sends THROUGH.
import type { ChannelAdapter, ChannelEvent, HostScope, Tracker, TrackerCommentOptions, TrackerCommentResult, TrackerItemRef, UntrustedText } from "@agentx/contracts";
import type { LinearAgentActivityInput } from "../../plugins/tracker/linear/api.js";

/** Sends one event to its conversation through a chat adapter (Slack, or any adapter of the channel contract). Rejects when the adapter does: the caller decides whether a failure is retried, logged or ignored. */
export async function sendChatEvent(adapter: Pick<ChannelAdapter, "deliver">, event: ChannelEvent): Promise<void> {
  await adapter.deliver(event);
}

/** The same send, answering where the message landed when the adapter says (`messageId`: Slack's message time), so a card can be edited in place later (`sendSlackEdit`). */
export async function sendChatEventAnswered(adapter: Pick<ChannelAdapter, "deliver">, event: ChannelEvent): Promise<{ messageId?: string }> {
  const delivered = await adapter.deliver(event);
  return delivered === undefined ? {} : delivered;
}

/** One activity into a Linear agent session. Answers whether Linear took it (false: it already had that activity id); rejects as the port does. */
export function sendLinearActivity(port: (input: LinearAgentActivityInput) => Promise<boolean>, input: LinearAgentActivityInput): Promise<boolean> {
  return port(input);
}

/** One new comment on a ticket (`Tracker.comment`). The options (`key`: the repeat-drop, `parentId`: the thread) are the caller's, passed unchanged. */
export function sendTicketComment(tracker: Pick<Tracker, "comment">, ref: TrackerItemRef, body: UntrustedText, scope: HostScope, options?: TrackerCommentOptions): Promise<TrackerCommentResult | void> {
  if (tracker.comment === undefined) return Promise.reject(new Error("this tracker cannot comment"));
  return tracker.comment(ref, body, scope, options);
}

/** One edit of a ticket comment Rovara wrote (`Tracker.updateComment`), in place. */
export function sendTicketCommentEdit(tracker: Pick<Tracker, "updateComment">, ref: TrackerItemRef, commentId: string, body: UntrustedText, scope: HostScope): Promise<void> {
  if (tracker.updateComment === undefined) return Promise.reject(new Error("this tracker cannot edit a comment"));
  return tracker.updateComment(ref, commentId, body, scope);
}

/** One post of the retired Slack notifier (a notice into a channel or thread), through the `post` its dependencies name (called as a method of them, as before). */
export function sendSlackPost<Input, Result>(transport: { post(input: Input): Promise<Result> }, input: Input): Promise<Result> {
  return transport.post(input);
}

/** One edit in place of a message the retired Slack notifier or a Slack card handler posted (`update`: an approval card marked decided, a status line changed), called as a method of its dependencies. */
export function sendSlackEdit<Input>(transport: { update(input: Input): Promise<void> }, input: Input): Promise<void> {
  return transport.update(input);
}

/** One message into a Slack thread through the router's transport (`postMessage`: a start notice, a queued notice, a stop notice), called as a method of it. */
export function sendSlackThreadMessage<Input, Result>(transport: { postMessage(input: Input): Promise<Result> }, input: Input): Promise<Result> {
  return transport.postMessage(input);
}

/** One private note in a thread of the retired Slack notifier (`postEphemeral`). */
export function sendSlackPrivateNote<Input>(transport: { postEphemeral(input: Input): Promise<void> }, input: Input): Promise<void> {
  return transport.postEphemeral(input);
}

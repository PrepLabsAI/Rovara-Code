// Spec 062 Phase 7b (FR-073): the built-in Slack adapter's conversations, as the channel consumer hands them over. Each
// runs as a Slack thread does (Slack's subject, format, identity, turn records and commands), and everything it says
// leaves as an event for the adapter to post, as any adapter's conversation does.
import { randomUUID } from "node:crypto";
import {
  SLACK_CONFIRMATION_ACTION_ID,
  SlackRequestMessageSchema,
  TURN_DETAILS_ACTION_ID,
  channelEventId,
  slackThreadOf,
  slackThreadSubject,
  type ChannelEvent,
  type ChannelQueueItem,
  type ConversationRef,
  type QueuedRouting,
  type SlackRequestMessage,
} from "@agentx/contracts";
import { approvalRequestData, channelTurn, type ConversationQueueItem } from "./channel-requests.js";
import type { RequestContext } from "./consumer.js";
import { processSlackRequest, type ProcessorDependencies, type ServiceLog } from "./slack-processor.js";

export interface SlackChannelDependencies {
  /** The Slack processor's dependencies, except how its words reach the thread. */
  processor: Omit<ProcessorDependencies, "post" | "postConfirmation" | "postWithBlocks" | "postDetails" | "postProgress" | "updateMessage">;
  /** Queues an event for the adapter; the event sender signs and delivers it, in order. */
  send(event: ChannelEvent): Promise<void>;
  /**
   * Phase 7c2: a message the core's router marked: a plain new request to route to an answer or a suggested task, or a
   * task's saved note to answer if it is a question. `answer` runs a request as this conversation's turn. Absent: a
   * marked message runs as any other.
   */
  routed?: (input: { message: SlackRequestMessage; routing: QueuedRouting; context: RequestContext; answer: (message: SlackRequestMessage) => Promise<void> }) => Promise<void>;
  /**
   * #1668: a request nobody routed: "Just answer" (the card's button or a typed `answer`), a `chat:` request, or a plain reply in a thread. The chat agent no longer answers these (every control-plane route
   * it used finds a project by name alone and is refused), so the answer service does, as on the Slack queue (slack-queue.ts); the thread always hears something. Absent: such a request runs as any other.
   */
  answerRequest?: (input: { message: SlackRequestMessage; context: RequestContext }) => Promise<void>;
  /**
   * The Slack adapter's commands are not configured (SLACK_ADAPTER_COMMANDS_URL is unset), so no answer service can post and the retired chat agent's turn is sure to be refused. Present: a request logs one
   * configuration error, gets one fixed line in its thread and is done; no model turn runs. Absent: requests run as any other.
   */
  adapterMissing?: { finish(subject: string): Promise<void> };
  log?: ServiceLog;
  now?: () => number;
}

/** What a thread is told when Slack's adapter is not configured. Fixed; it names nothing about the deployment. */
export const SLACK_ADAPTER_MISSING_WORDS = "Rovara can't answer here yet. An admin needs to finish the Slack setup.";

/** `adapterMissing` for a service with no Slack adapter commands; nothing for one that has them. */
export function adapterMissingWhen(adapter: unknown, finish: (subject: string) => Promise<void>): Pick<SlackChannelDependencies, "adapterMissing"> {
  return adapter === undefined ? { adapterMissing: { finish } } : {};
}

/** The channel consumer's surface for channel `slack`. */

/** A confirmation press as the typed reply it stands for, which the processor answers as it always has. */
function confirmationReply(item: Extract<ChannelQueueItem, { kind: "action" }>): ConversationQueueItem | undefined {
  const { action } = item;
  if (action.actionId !== SLACK_CONFIRMATION_ACTION_ID || action.conversation === undefined || (action.value !== "yes" && action.value !== "cancel")) return undefined;
  return {
    kind: "message", projectName: item.projectName ?? "unknown", stepUp: item.stepUp,
    message: { version: 2, channel: action.channel, eventId: action.eventId, conversation: action.conversation, actor: action.actor, text: action.value, receivedAt: action.receivedAt },
  };
}

export function slackChannelRequests(deps: SlackChannelDependencies): (item: ChannelQueueItem, context: RequestContext) => Promise<void> {
  const now = deps.now ?? Date.now;
  const handle = conversation(deps, now);
  return async (item, context) => {
    if (item.kind !== "action") return handle(item, context, false);
    const reply = confirmationReply(item);
    if (reply === undefined) {
      deps.log?.("channel.action_unhandled", { channel: item.action.channel, actionId: item.action.actionId, eventId: item.action.eventId });
      return;
    }
    // A confirmation press stands for the typed reply to a pending confirmation, which only the processor answers.
    return handle(reply, context, true);
  };
}

function conversation(deps: SlackChannelDependencies, now: () => number): (item: ConversationQueueItem, context: RequestContext, confirmation: boolean) => Promise<void> {
  return async (item, context, confirmation) => {
    const { message: turn, answer } = channelTurn(item);
    const conversation: ConversationRef = turn.thread;
    // Slack's own request: the channel API checked the signature and binding; Slack's IDs are checked again here.
    const message: SlackRequestMessage = SlackRequestMessageSchema.parse({
      version: 1, eventId: turn.eventId, thread: slackThreadOf(conversation), userId: turn.userId, text: turn.text, receivedAt: turn.receivedAt,
    });
    const queuedBehind = item.kind === "message" ? item.queuedBehind : undefined;
    const event = <T extends Exclude<ChannelEvent["type"], "direct">>(type: T, data: Extract<ChannelEvent, { type: T }>["data"]): ChannelEvent =>
      ({ version: 1, id: channelEventId(), channel: conversation.channel, conversation, createdAt: new Date(now()).toISOString(), type, data }) as ChannelEvent;
    const say = async (data: Extract<ChannelEvent, { type: "message" }>["data"]) => {
      if (data.text.trim().length > 0) await deps.send(event("message", { ...data, text: data.text.trim() }));
    };
    const run = (request: SlackRequestMessage) => processSlackRequest(request, {
      ...deps.processor,
      post: (_thread, text) => say({ text }),
      postConfirmation: async (_thread, confirmation, text) => { await deps.send(event("approval_request", approvalRequestData(confirmation, text))); },
      postDetails: (_thread, text, value) => say({ text, actions: [{ type: "button", actionId: TURN_DETAILS_ACTION_ID, value, label: "Details" }] }),
      // Issue 219: the progress note is a keyed message, which the adapter edits in place.
      postProgress: async (_thread, text) => {
        const key = `progress:${randomUUID()}`;
        await say({ text, key });
        return key;
      },
      updateMessage: (_thread, key, text) => say({ text, key }),
    }, {
      finalAttempt: context.finalAttempt,
      // What the router told the thread: how many requests this one waits behind (none said, before Phase 7c2).
      queuedBehind: queuedBehind ?? 0,
      ...(context.redelivered === true ? { redelivered: true } : {}),
      ...(context.handoff === undefined ? {} : { handoff: context.handoff }),
      ...(context.onHeartbeat === undefined ? {} : { onHeartbeat: context.onHeartbeat }),
      ...(answer === undefined ? {} : { answer }),
    });
    if (deps.adapterMissing !== undefined) {
      deps.log?.("channel.adapter_unconfigured", { eventId: message.eventId, setting: "SLACK_ADAPTER_COMMANDS_URL", error: "Slack adapter commands are not configured; no request in Slack can be answered" });
      await say({ text: SLACK_ADAPTER_MISSING_WORDS });
      await deps.adapterMissing.finish(slackThreadSubject(message.thread)).catch((error: unknown) => deps.log?.("route.finish_failed", { eventId: message.eventId, errorName: error instanceof Error ? error.name : "unknown" }));
      return;
    }
    if (item.kind === "message" && item.routing !== undefined && deps.routed !== undefined) {
      await deps.routed({ message, routing: item.routing, context, answer: run });
      return;
    }
    if (item.kind === "message" && item.routing === undefined && !confirmation && deps.answerRequest !== undefined) {
      await deps.answerRequest({ message, context });
      return;
    }
    await run(message);
  };
}

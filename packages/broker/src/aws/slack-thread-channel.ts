// L4-U5b: the hosted chat seam for Slack (`core-host/chat-threads.ts`): which company a Slack workspace (team) belongs to, and one Slack adapter per company. The adapter is the same one a laptop runs (`SlackChannel`: it renders
// an event as a Slack message and posts it), but its bot token is the COMPANY's token for the conversation's own workspace (`slackCallerToken`: the workspace must belong to the company, or no token is given), and it posts
// only in the workspace that token belongs to. So a conversation of another company's workspace cannot be reached from this company's milestones, and a workspace with no token for it posts nothing.
import { SLACK_CHANNEL, type ChannelAdapter, type ChannelEvent, type DocumentStore, type OrgId } from "@agentx/contracts";
import { channelLinkState } from "../core/channel/bindings.js";
import type { ChatThreads } from "../core-host/chat-threads.js";
import { slackWeb } from "../plugins/channel/slack/web.js";
import { SLACK_CAPABILITIES, SlackChannel } from "../plugins/channel/slack/index.js";
import { slackCallerToken, type SlackCallerWorkspaces } from "./slack-workspace-tokens.js";
import { createTaskPlanCanvas, deleteTaskPlanCanvas, reactionsAdd, SlackPostError, postMayHaveLanded } from "./slack-web.js";
import { channelMessageOfSlackBlocks, slackBlocksOf } from "@agentx/contracts";
import { chatPostMessage, chatUpdate } from "./slack-web.js";
import type { SlackPerson } from "./slack-person.js";

export interface HostedSlackThreadsOptions {
  workspaces: SlackCallerWorkspaces;
  /** HW5b: which Rovara person a Slack account is in a company (`createSlackPersonResolver`: a link or the Slack sign-in membership, a live member). Absent: a press in the thread decides nothing. */
  person?: ((input: { teamId: string; userId: string }) => Promise<SlackPerson>) | undefined;
  fetch?: typeof fetch | undefined;
  log?: ((entry: Record<string, unknown>) => void) | undefined;
  /**
   * The company's channel links (its binding rows). Where given, nothing is posted into a conversation whose channel link is paused (the channel became shared with another company after it was linked, slack-channel-link.ts):
   * the last check before Slack, for every core event to a Slack conversation. A read that fails throws, so the event is tried again.
   */
  links?: Pick<DocumentStore, "get"> | undefined;
}

export function hostedSlackThreads(options: HostedSlackThreadsOptions): ChatThreads {
  const { workspaces } = options;
  const adapters = new Map<string, ChannelAdapter>();
  const verifiedToken = async (companyId: OrgId, teamId: string) => {
    const token = await slackCallerToken(workspaces, { companyId, teamId });
    const identity = await slackWeb({ botToken: async () => token, ...(options.fetch === undefined ? {} : { fetch: options.fetch }) }).authTest();
    if (identity.teamId !== teamId) throw new Error("not this Slack workspace");
    return token;
  };
  const adapterOf = (companyId: OrgId): ChannelAdapter => {
    let found = adapters.get(companyId);
    if (found === undefined) {
      // One Slack adapter per (company, workspace), made when first used. Its token is read for every request, and only for a workspace of this company.
      const perTeam = new Map<string, SlackChannel>();
      const channelFor = (teamId: string): SlackChannel => {
        let channel = perTeam.get(teamId);
        if (channel === undefined) {
          channel = new SlackChannel({ projects: [], botToken: () => slackCallerToken(workspaces, { companyId, teamId }), ...(options.fetch === undefined ? {} : { fetch: options.fetch }), ...(options.log === undefined ? {} : { log: options.log }) });
          perTeam.set(teamId, channel);
        }
        return channel;
      };
      found = {
        // S1: the hosted adapter takes the task action registry's presses (the interactivity side is wired in company mode, the only mode with a core thread) and shows up to ten buttons on a card.
        capabilities: { ...SLACK_CAPABILITIES, documents: true, taskActions: true, buttons: 10 }, projects: [], stepUp: ["plan_approval", "admin"],
        async deliver(event: ChannelEvent): Promise<void | { messageId?: string }> {
          // A person-to-person message has no conversation here, and only a Slack conversation is ours.
          if (event.type === "direct" || event.channel !== SLACK_CHANNEL || event.conversation.channel !== SLACK_CHANNEL) throw new Error("not a Slack conversation");
          if (options.links !== undefined && await channelLinkState(options.links, companyId, { channel: SLACK_CHANNEL, tenant: event.conversation.tenant, space: event.conversation.space }) === "paused") {
            options.log?.({ event: "slack_thread.channel_paused", companyId, channelId: event.conversation.space, eventType: event.type });
            return;
          }
          if (event.type === "message") {
            const token = await verifiedToken(companyId, event.conversation.tenant);
            const posted = await chatPostMessage(token, { channel: event.conversation.space, threadTs: event.conversation.thread, text: event.data.text, blocks: slackBlocksOf(event.data) }, options.fetch);
            return { messageId: posted.ts };
          } else await channelFor(event.conversation.tenant).deliver(event);
        },
        async command(command) {
          if (command.channel !== SLACK_CHANNEL || !("tenant" in command) || command.tenant === undefined) throw new Error("not a Slack document command");
          const token = await verifiedToken(companyId, command.tenant);
          if (command.kind === "create_document") {
            const result = await createTaskPlanCanvas(token, { channel: command.space, title: command.title, taskId: command.id, version: 1, markdown: command.markdown }, options.fetch);
            return { ok: true, result: { documentId: result.canvasId, url: result.permalink } };
          }
          // UX lane I: a plan card a newer plan replaces is edited in place (Slack's chat.update, with the company's own token for this workspace).
          if (command.kind === "update_message") {
            await chatUpdate(token, { channel: command.space, ts: command.messageId, text: command.message.text, blocks: slackBlocksOf(command.message) }, options.fetch);
            return { ok: true, result: { updated: true } };
          }
          if (command.kind === "delete_document") return { ok: true, result: { deleted: await deleteTaskPlanCanvas(token, command.documentId, options.fetch) === "deleted" } };
          throw new Error("not a Slack document command");
        },
      };
      adapters.set(companyId, found);
    }
    return found;
  };
  return {
    channels: [SLACK_CHANNEL],
    messageOf: (message) => channelMessageOfSlackBlocks(message.text, message.blocks),
    documentFailure: (error) => ({ mayHaveLanded: postMayHaveLanded(error),
      unavailable: error instanceof SlackPostError && ["missing_scope", "not_allowed_token_type", "feature_not_enabled", "method_not_supported_for_channel_type", "canvas_disabled_user_team", "canvas_disabled_file_team", "canvas_globally_disabled", "free_teams_cannot_create_standalone_canvases", "team_tier_cannot_create_channel_canvases"].includes(error.slackError),
      ...(error instanceof SlackPostError ? { category: error.slackError } : {}) }),
    async createPlanCanvas(companyId, tenant, input, onCreated) {
      const token = await verifiedToken(companyId, tenant);
      return createTaskPlanCanvas(token, input, options.fetch, onCreated);
    },
    async companyOf({ channel, tenant }) {
      if (channel !== SLACK_CHANNEL) return undefined;
      try { return await workspaces.requireCompany(tenant); } catch { return undefined; }
    },
    // The Seen reaction, as the company's own token for the message's own workspace. A workspace that has not approved `reactions:write` (`missing_scope`) or a message the bot may not react to (`not_allowed`) is `unavailable`;
    // anything else (a rate limit, a lost connection, a message that is gone) throws and the receipt is told again.
    async react(companyId, message) {
      const token = await verifiedToken(companyId, message.tenant);
      try {
        await reactionsAdd(token, { channel: message.space, timestamp: message.messageId, name: message.name }, options.fetch);
        return "added";
      } catch (error) {
        if (error instanceof SlackPostError && (error.slackError === "missing_scope" || error.slackError === "not_allowed" || error.slackError === "not_allowed_token_type")) return "unavailable";
        throw error;
      }
    },
    adapterFor: (companyId, channel) => (channel === SLACK_CHANNEL ? adapterOf(companyId) : undefined),
    ...(options.person === undefined ? {} : {
      async personOf(companyId, actor) {
        if (actor.channel !== SLACK_CHANNEL) return undefined;
        try {
          // The resolver reads the workspace's company, the link and the live membership on this call; a person of another company, or an unlinked account, is nobody here.
          const found = await options.person!({ teamId: actor.tenant, userId: actor.userId });
          return found.kind === "linked" && found.companyId === companyId ? { personId: found.personId, via: found.via } : undefined;
        } catch { return undefined; }
      },
    }),
  };
}

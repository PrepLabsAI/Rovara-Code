// Shared Slack channels: Slack's `channel_shared` event (https://docs.slack.dev/reference/events/channel_shared), as the Slack ingress hands it to the broker after Slack's signature check
// (slack-channel-link.ts pauseUnconfirmedSharedLink). A channel that was linked before it became shared has not had the owner-or-admin confirm a shared channel needs, so the broker pauses
// its link until that confirm is given. Kept apart so the ingress bundle stays small. `channel_unshared` is not read: an unshared channel never re-opens a paused link by itself.
import { z } from "zod";
import { SlackChannelIdSchema, SlackTeamIdSchema } from "@agentx/contracts";
import { slackWorkspaceTeam } from "./slack-workspace-binding.js";

/** The Slack ingress hands a signature-verified `channel_shared` to the broker with this direct invoke (IAM protects the invoke). Identifiers only. */
export const SlackChannelSharedEventSchema = z.object({
  source: z.literal("agentx.slack-channel-shared"),
  teamId: SlackTeamIdSchema.refine(slackWorkspaceTeam),
  channelId: SlackChannelIdSchema,
}).strict();
export type SlackChannelSharedEvent = z.infer<typeof SlackChannelSharedEventSchema>;
export function isSlackChannelSharedEvent(event: unknown): boolean {
  return event !== null && typeof event === "object" && !Array.isArray(event) && (event as { source?: unknown }).source === "agentx.slack-channel-shared"
    && (event as { requestContext?: unknown }).requestContext === undefined;
}

/** The ingress's half: from a verified event_callback payload, the event to hand on, or undefined (not a `channel_shared`, or one that names no workspace or channel Rovara could hold). */
export function slackChannelSharedOf(payload: Record<string, unknown>): SlackChannelSharedEvent | undefined {
  const event = payload.event as { type?: unknown; channel?: unknown } | null | undefined;
  if (event === null || typeof event !== "object" || event.type !== "channel_shared") return undefined;
  const parsed = SlackChannelSharedEventSchema.safeParse({ source: "agentx.slack-channel-shared", teamId: payload.team_id, channelId: event.channel });
  return parsed.success ? parsed.data : undefined;
}

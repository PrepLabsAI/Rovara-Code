// A project's Slack channel and the channel picker, as a client reads them (guided onboarding PR 5; the linked channel's `name` and the picker's paging came with Code API 1.20).
// Readers are tolerant (unknown members pass through); there is no request body here (the link and unlink calls are not described by a schema). This package imports nothing of Code's.
import { z } from "zod";

/** One channel linked to a project. `name` is the channel's Slack name (without the #), kept when the channel was linked or read; absent when it could not be read, or when the channel is private and the reader is neither a company owner or admin nor a member of the project: show `#<channelId>`. */
export const SlackLinkedChannelSchema = z.object({
  channelId: z.string().min(1).max(32),
  name: z.string().min(1).max(80).optional().catch(undefined),
  /** True for a channel shared with people outside the company; then who confirmed it, and when, when known. */
  shared: z.boolean().optional().catch(undefined),
  confirmedAt: z.string().optional().catch(undefined),
  confirmedByName: z.string().optional().catch(undefined),
  /** True for a link paused because its channel became shared after it was linked (nothing is answered there until an owner or admin confirms it again); then why, and when. Never drop these: a paused link must not read as working. */
  paused: z.boolean().optional().catch(undefined),
  pausedReason: z.string().optional().catch(undefined),
  pausedAt: z.string().optional().catch(undefined),
});
export type SlackLinkedChannel = z.infer<typeof SlackLinkedChannelSchema>;

/** The company's connected workspace (null when there is none) and the project's linked channel(s). */
export const SlackProjectChannelViewSchema = z.object({
  workspace: z.object({ teamId: z.string() }).nullable(),
  channels: z.array(SlackLinkedChannelSchema),
});
export type SlackProjectChannelView = z.infer<typeof SlackProjectChannelViewSchema>;

/** One channel of the picker, marked with the project of this company it is linked to, if any. */
export const SlackPickerChannelSchema = z.object({
  id: z.string().min(1).max(32),
  name: z.string(),
  isPrivate: z.boolean(),
  shared: z.boolean().optional().catch(undefined),
  linked: z.boolean().optional().catch(undefined),
  linkedProject: z.string().optional().catch(undefined),
});
export type SlackPickerChannel = z.infer<typeof SlackPickerChannelSchema>;

/** The picker: about 50 channels (more when the last page Slack gave was fuller) and, while Slack's list goes on, the `cursor` that "More channels" sends back. */
export const SlackChannelPickerViewSchema = z.object({
  workspace: z.object({ teamId: z.string() }),
  channels: z.array(SlackPickerChannelSchema),
  nextCursor: z.string().optional().catch(undefined),
});
export type SlackChannelPickerView = z.infer<typeof SlackChannelPickerViewSchema>;

export const SLACK_PROJECT_CHANNEL_EXAMPLE: SlackProjectChannelView = {
  workspace: { teamId: "T0EXAMPLE" },
  channels: [{ channelId: "C0EXAMPLE", name: "builds" }],
};
export const SLACK_CHANNEL_PICKER_EXAMPLE: SlackChannelPickerView = {
  workspace: { teamId: "T0EXAMPLE" },
  channels: [{ id: "C0EXAMPLE", name: "builds", isPrivate: false, linked: true, linkedProject: "web" }, { id: "G0EXAMPLE", name: "core-team", isPrivate: true }],
  nextCursor: "dGVhbTpDMEVYQU1QTEU=",
};

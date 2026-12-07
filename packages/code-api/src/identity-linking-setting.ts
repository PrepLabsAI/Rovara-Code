// The company's "Recognise people by their work email" setting (identity linking design 1207, section 8): ONE record per company, `ORG#<company>#SETTINGS` / `IDENTITY`, for every tool (Slack, Linear, GitHub).
// A company that never saved it has no row, and no row means ON. Turning it off stops NEW email links only; links already made stay. This file holds what the record is and the words Cloud's People page shows;
// the broker reads and writes it (packages/broker/src/core/people/identity-linking-setting.ts, key `identityLinkingSettingKey`) and nothing here links anybody.
// This package imports nothing of Code's: the words below are the ones Code and Cloud's People page both say.
import { z } from "zod";

/** The row's entity type. */
export const IDENTITY_LINKING_SETTING_ENTITY = "IDENTITY_LINKING_SETTING";

/** What a company has until its owners or admins change it: people are recognised by their confirmed work email. */
export const DEFAULT_AUTO_LINK_BY_EMAIL = true;

const RequestIdSchema = z.string().min(8).max(100).regex(/^[A-Za-z0-9_.:-]+$/u);

/**
 * What `GET /v1/app/org/identity-linking` answers (a live company owner or admin only). `revision` is 0 while the company has never saved (the default shows: on); a save names the revision it opened.
 * `changedBy` and `changedAt` are absent until the first save.
 */
export const IdentityLinkingSettingViewSchema = z.object({
  autoLinkByEmail: z.boolean(),
  revision: z.number().int().min(0),
  changedBy: z.string().optional(),
  changedAt: z.string().optional(),
}).strict();
export type IdentityLinkingSettingView = z.infer<typeof IdentityLinkingSettingViewSchema>;

/** `PUT /v1/app/org/identity-linking`: the one switch. A request id seen before changes nothing twice; a different `expectedRevision` than the stored one is `CHANGE_STALE`. */
export const IdentityLinkingSettingSaveRequestSchema = z.object({
  requestId: RequestIdSchema,
  expectedRevision: z.number().int().min(0),
  autoLinkByEmail: z.boolean(),
}).strict();
export type IdentityLinkingSettingSaveRequest = z.infer<typeof IdentityLinkingSettingSaveRequestSchema>;

/** The words of the setting (design section 8) and the fixed refusals of its routes. Nothing a caller sent is echoed. */
export const IDENTITY_LINKING_SETTING_WORDS = {
  label: "Recognise people by their work email",
  help: "When someone asks Rovara for work from Slack or Linear, and their confirmed email there matches exactly one member of this company, Rovara treats them as that member. Owners and admins always confirm once. Turn this off to make everyone confirm once.",
  offNote: "This doesn't unlink anyone. Remove links below.",
  notAllowed: "Only a company owner or admin can see or change whether people are recognised by their work email.",
  invalid: "Send whether to recognise people by their work email: { \"autoLinkByEmail\": true or false }, with the revision you opened.",
  stale: "This changed since you opened it. Reload it and try again.",
  unavailable: "Rovara couldn't read or save whether people are recognised by their work email just now. Nothing was changed. Try again in a moment.",
} as const;

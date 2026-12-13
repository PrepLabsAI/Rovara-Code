// The wiki's AUTOMATIC build and upkeep, per project (batch WIKI-AUTO-SWITCH; owner decision 2026-12-13: auto-build is per project, based on the admin asking). Browser-safe: it imports only zod.
//
//   - The project's switch (`wikiAuto`, "Build and keep this project's wiki up to date automatically") is one row per company AND project. No row on a project is OFF: nothing builds or refreshes by itself.
//   - The company's default (a company setting, ON when it was never saved) is what a project created AFTER this change takes at connect time, written as that project's own explicit row.
//   - Only a live company owner or admin, or the project's administrator, changes a project's switch; only a live company owner or admin changes the company default. Every change is audited before it is made.
//   - Turning the switch ON starts the first full build through the unattended door (every cap and lock still stands in front of it). Turning it OFF stops automatic builds and refreshes (no AI spend); the wiki stays readable
//     and the free freshness check still marks pages.
import { z } from "zod";

/** The label of the switch, on a project's wiki settings and on the new-project step. */
export const WIKI_AUTO_SWITCH_LABEL = "Build and keep this project's wiki up to date automatically" as const;
/** Who may change a project's switch, as the settings show it. */
export const WIKI_AUTO_WHO_LINE = "Company owners and admins, and this project's admins, can change this." as const;
/** The question asked when a project is connected. */
export const WIKI_AUTO_CONNECT_QUESTION = "Build the wiki automatically?" as const;
/** The company's default for new projects, as the company's settings show it. */
export const WIKI_AUTO_DEFAULT_LABEL = "Build the wiki automatically for new projects" as const;

/** The company-level route (the app calls it as `/v1/app/company/wiki-auto`; Code serves the same path). A company owner or admin only. */
export const WIKI_AUTO_DEFAULT_PATH = "/v1/app/company/wiki-auto" as const;

/** The audit actions. The record is written BEFORE the change; an act whose record cannot be written is not done. */
export const WIKI_AUTO_SWITCH_AUDIT = "wiki_build.auto_switched" as const;
export const WIKI_AUTO_DEFAULT_AUDIT = "company.wiki_auto_default_set" as const;

/** `POST /v1/app/projects/{project}/wiki-build/auto`: the project's switch. */
export const WikiAutoSwitchBodySchema = z.object({ requestId: z.string().uuid(), on: z.boolean() }).strict();
export type WikiAutoSwitchBody = z.infer<typeof WikiAutoSwitchBodySchema>;
/** `PUT /v1/app/company/wiki-auto`: the company's default for new projects. */
export const WikiAutoDefaultBodySchema = z.object({ requestId: z.string().uuid(), on: z.boolean() }).strict();
export type WikiAutoDefaultBody = z.infer<typeof WikiAutoDefaultBodySchema>;

/** The project's switch as the settings and the controls show it. */
export const WikiAutoSwitchViewSchema = z.object({
  on: z.boolean(),
  label: z.literal(WIKI_AUTO_SWITCH_LABEL),
  who: z.literal(WIKI_AUTO_WHO_LINE),
}).strict();
export type WikiAutoSwitchView = z.infer<typeof WikiAutoSwitchViewSchema>;

export const WIKI_AUTO_WORDS = {
  notAllowed: "Only company owners and admins, or this project's admins, can change whether the wiki is built and kept up to date automatically.",
  companyNotAllowed: "Only company owners and admins can change whether new projects build their wiki automatically.",
  unreadable: "The automatic wiki setting could not be read. Try again.",
  auditUnavailable: "That could not be recorded, so nothing was changed. Try again.",
  off: "Automatic wiki upkeep is off for this project, so nothing is built or rewritten by itself.",
} as const satisfies Record<string, string>;

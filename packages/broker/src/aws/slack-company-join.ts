// The Slack side of joining a company (join policy 1209, C6/C11): which company a Slack workspace is connected to, whether a person is a FULL member of it (not a guest, not from another workspace),
// who among a company's admins has a Slack link to message, and the messages themselves. Kept in a slack-* module so the Slack names stay inside the Slack boundary (tests/contract/slack-boundary.test.ts);
// the routes (company-join-routes.ts) see only this interface.
//
// Everything here is read with the company's own bot token and state. A failure is `unknown` or `false` or an empty list, never a yes: a Slack that does not answer shows no company and approves no one.
import { OrgIdSchema, type DocumentStore } from "@agentx/contracts";
import { z } from "zod";
import { listChannelLinks } from "../core/channel/links.js";
import type { SlackLinkSide, SlackMemberKind, SlackMemberSide } from "./slack-link-slack.js";
import { companyInstallKey } from "./slack-company-install.js";
import type { SlackWorkspaceBindings } from "./slack-workspace-binding.js";

export type { SlackMemberKind };

/** What the routes ask of Slack. */
export interface CompanyJoinSlack {
  /** The company a Slack workspace is connected to (a named company only), or undefined. */
  companyOfTeam(teamId: string): Promise<string | undefined>;
  /** The company's own connected Slack workspace, or undefined when it has none (or it was disconnected). */
  connectedTeam(companyId: string): Promise<string | undefined>;
  /** Whether the account is a full member of the workspace; `unknown` is never a yes. */
  memberKind(companyId: string, teamId: string, userId: string): Promise<SlackMemberKind>;
  /** The Slack user ids these people linked in the company's workspace (best effort: a failed read is an empty list). */
  linkedSlackUsers(companyId: string, teamId: string, personIds: readonly string[]): Promise<string[]>;
  /** A direct message from the company's bot; false when it could not be sent. */
  directMessage(companyId: string, teamId: string, userId: string, text: string): Promise<boolean>;
}

const WorkspaceRecord = z.object({ entityType: z.literal("SLACK_COMPANY_WORKSPACE"), teamId: z.string().min(1).max(32), status: z.enum(["connected", "disconnected"]) }).passthrough();

export function companyJoinSlack(wiring: { store: DocumentStore; workspaces: Pick<SlackWorkspaceBindings, "companyOf">; member: SlackMemberSide; link: Pick<SlackLinkSide, "directMessage">; now: () => number }): CompanyJoinSlack {
  return {
    async companyOfTeam(teamId) {
      try { return await wiring.workspaces.companyOf(teamId); } catch { return undefined; }
    },
    async connectedTeam(companyId) {
      try {
        const row = WorkspaceRecord.safeParse(await wiring.store.get(companyInstallKey(OrgIdSchema.parse(companyId))));
        return row.success && row.data.status === "connected" ? row.data.teamId : undefined;
      } catch { return undefined; }
    },
    memberKind: (companyId, teamId, userId) => wiring.member.memberKind(companyId, teamId, userId),
    async linkedSlackUsers(companyId, teamId, personIds) {
      const users: string[] = [];
      for (const personId of personIds) {
        try {
          const links = await listChannelLinks({ store: wiring.store, orgId: OrgIdSchema.parse(companyId), now: wiring.now }, personId);
          for (const link of links) if (link.actor.channel === "slack" && link.actor.tenant === teamId) users.push(link.actor.userId);
        } catch { /* a person whose links do not read is not messaged */ }
      }
      return [...new Set(users)];
    },
    directMessage: (companyId, teamId, userId, text) => wiring.link.directMessage(companyId, teamId, userId, text),
  };
}

// The Slack channel-binding half of the company layout (kept apart from company-layout.ts so the Slack boundary guard's count of non-Slack modules importing Slack names
// stays at its cap). #1650: a company's channel bindings live only in its own partition (`ORG#<c>#SLACK_BINDING#<team>`); there is no binding without a NAMED company.
import { GetCommand } from "@aws-sdk/lib-dynamodb";
import {
  ChannelSpaceRefSchema, slackBindingPk, SLACK_CHANNEL, SlackChannelBindingSchema, readChannelBindingItem, slackBindingKey, slackBindingOf, type OrgId, type SlackChannelBinding,
} from "@agentx/contracts";
import { ownPartitionRow } from "./company-check.js";
import { namedCompany } from "./company-layout.js";
import { SlackWorkspaceRefused } from "./slack-workspace-binding.js";

type Client = { send(command: unknown): Promise<unknown> };
type Key = { pk: string; sk: string };

/** The company, which must be a NAMED one: anything else is refused, never a key outside a company. */
function bindingCompany(companyId: string | undefined): OrgId {
  const company = namedCompany(companyId);
  if (company === undefined) throw new SlackWorkspaceRefused();
  return company;
}

/** The partition of a Slack team's channel bindings for this company (`ORG#<c>#SLACK_BINDING#<team>`). */
export function slackChannelBindingPkFor(companyId: string, teamId: string): string {
  return slackBindingPk(bindingCompany(companyId), teamId);
}

/** One Slack channel's binding key for this company (the ref is checked as a channel space). */
export function slackChannelBindingKeyFor(companyId: string, teamId: string, channelId: string): Key {
  if (!ChannelSpaceRefSchema.safeParse({ channel: SLACK_CHANNEL, tenant: teamId, space: channelId }).success) throw new SlackWorkspaceRefused();
  return slackBindingKey(bindingCompany(companyId), teamId, channelId);
}

/** A binding as its link row reads: the company it was read for, and what the row says about sharing (`shared`: a shared channel's link; `paused`: held until an owner or admin confirms it again). */
export type SlackBindingRead = SlackChannelBinding & { companyId: OrgId; shared?: true; paused?: true };

/**
 * A Slack channel's binding for a NAMED company, from the company's own partition only: `ORG#<company>#SLACK_BINDING#<team>` / `CHANNEL#<channel>` (slackBindingKey). Absent when
 * there is no row. A row whose key is not exactly that key, that names another team or channel, that names another company, or that does not parse, is absent too (never a guess,
 * never another company's row). The result names the company it was read for, so a caller can tell a company-scoped binding from a legacy one.
 */
export async function namedCompanySlackBinding(client: Client, tableName: string, company: OrgId, teamId: string, channelId: string): Promise<SlackBindingRead | undefined> {
  if (namedCompany(company) !== company) return undefined;
  const ref = { channel: SLACK_CHANNEL, tenant: teamId, space: channelId };
  if (!ChannelSpaceRefSchema.safeParse(ref).success) return undefined;
  const key: Key = slackChannelBindingKeyFor(company, teamId, channelId);
  const response = await client.send(new GetCommand({ TableName: tableName, Key: key, ConsistentRead: true })) as { Item?: Record<string, unknown> } | undefined;
  const row = response?.Item;
  if (row === undefined || row.pk !== key.pk || row.sk !== key.sk || !ownPartitionRow(row, company)) return undefined;
  try {
    const binding = slackBindingOf(readChannelBindingItem(ref, row)!);
    // What the link row says about sharing: `shared` for a shared channel's link, `paused` for one held because its channel became shared after it was linked (any `pausedAt` text holds it).
    return SlackChannelBindingSchema.safeParse(binding).success ? { ...binding, companyId: company, ...(row.shared === true ? { shared: true as const } : {}), ...(typeof row.pausedAt === "string" ? { paused: true as const } : {}) } : undefined;
  } catch { return undefined; }
}

/** Whether a Slack channel binding row sits at its key for this company (`ORG#<company>#SLACK_BINDING#<team>` / `CHANNEL#<channel>`). No company, or an invalid ref, never matches. */
export function slackChannelBindingKeyMatches(item: { pk?: unknown; sk?: unknown }, companyId: string | undefined, teamId: string, channelId: string): boolean {
  if (namedCompany(companyId) === undefined || !ChannelSpaceRefSchema.safeParse({ channel: SLACK_CHANNEL, tenant: teamId, space: channelId }).success) return false;
  const key = slackChannelBindingKeyFor(companyId!, teamId, channelId);
  return item.pk === key.pk && item.sk === key.sk;
}

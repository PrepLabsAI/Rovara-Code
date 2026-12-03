// Guided onboarding PR 5 (designs-2026-10-30/guided-onboarding-design.md section 3c; DEC 254k, DEC 254l item 8): link a project to one Slack channel of the company's own
// workspace, from the web. The /rovara command (slack-rovara-command.ts) uses the same core.
//
//   GET    /v1/dev/company/slack/channels?project=<p>[&cursor=<c>]          the picker: about 50 public channels and the private ones the bot is in (more with `cursor`); a shared one carries `shared: true`
//   GET    /v1/dev/company/slack/projects/{project}/channel                 any member: the project's channel(s), each with its `name` when known
//   PUT    /v1/dev/company/slack/projects/{project}/channel  { channelId, confirmShared? }  link: {status:"linked"} or {status:"invite_needed"}
//   POST   /v1/dev/company/slack/projects/{project}/channel/check { channelId, confirmShared? }  the "Check" press after /invite: the same as PUT
//   DELETE /v1/dev/company/slack/projects/{project}/channel                 unlink (threads already started keep working, as the CLI's unbind)
//   PUT    /v1/dev/company/slack/projects/{project}/bindings/{team}/{channel}  #1649: `rovara channel add`'s bind of a channel it already joined (no Slack call)
//
// Rules:
//   - Company and role are the caller's LIVE membership, read at every call. Linking, unlinking and the picker need a company owner or admin, or that project's administrator.
//   - The workspace is the company's own connected one (#836's record, backed by the team's binding naming the same company); the body never names a workspace or company.
//   - The channel is checked with Slack, with the company's own bot token for its own workspace: a channel Slack does not show that token (another workspace's, or a private
//     one the bot is not in) is never linked; the answer is "invite_needed", which says nothing about any other workspace.
//   - A shared channel (Slack Connect, org-shared: people of another company can read it) is linked only with `confirmShared: true` from a company owner or admin (a project's administrator alone may not). Without the
//     confirm the answer is SLACK_CHANNEL_SHARED_CONFIRM; the link row then carries `shared`, `confirmedBy` and `confirmedAt`, and the audit event says so. Who may speak in it is decided elsewhere (the outsider rule, slack-person.ts).
//   - The link row is the company's own row (ORG#<company>#SLACK_BINDING#<team> / CHANNEL#<channel>, channelBindingAttributes, updatedBy), written conditionally: absent, or already this project's
//     (first wins; another project's link is never overwritten), in one transaction with the team-binding check and an audit row naming the person.
//   - A channel that becomes shared AFTER it was linked (Slack's channel_shared, slack-channel-shared.ts) is paused unless it was already confirmed as shared: its row gets `pausedAt` (and `shared`), nothing
//     is answered there (the binding readers hold it), an audit event `slack.channel_paused` records it, and the link read says `paused: true, pausedReason: "became_shared"`. An owner or admin's confirm
//     (the same PUT with `confirmShared`) writes the row again without the pause.
//   - Unlinking deletes only the link row (conditional on its project), exactly as the CLI's unbind: thread workspaces and records are untouched.
import { change, companyEventStep } from "../events/company-events.js";
import { GetCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import {
  routeNotServed,
  agentXError, AgentXNameSchema, channelBindingAttributes, companyLog, OrgIdSchema, SLACK_CHANNEL, SlackChannelIdSchema, SlackTeamIdSchema,
} from "@agentx/contracts";
import { projectGrant } from "./admin-actions.js";
import { Membership, membershipKey, ownPartitionRow } from "./company-check.js";
import { latestRevisionRowFor, namedCompany } from "./company-layout.js";
import { slackChannelBindingKeyFor, slackChannelBindingPkFor } from "./slack-company-layout.js";
import type { DeveloperCaller } from "./developer-routes.js";
import type { AdaptedHttpRequest } from "./lambda.js";
import { companyInstallKey } from "./slack-company-install.js";
import { SlackChannelNameSchema, SlackNoToken, type SlackChannelView } from "./slack-install-identity.js";
import { parseBinding, slackWorkspaceTeam, teamKey } from "./slack-workspace-binding.js";
import { roleMay } from "../developer/role-may.js";

export const SLACK_CHANNELS_PATH = "/v1/dev/company/slack/channels";
const PROJECT_CHANNEL = /^\/v1\/dev\/company\/slack\/projects\/([^/]+)\/channel(\/check)?$/;
const PROJECT_BINDING = /^\/v1\/dev\/company\/slack\/projects\/([^/]+)\/bindings\/([^/]+)\/([^/]+)$/;

export const CHANNEL_LINK_NOT_ALLOWED = "Only a company owner or admin, or this project's admin, can link or unlink its Slack channel.";
export const CHANNEL_NOT_CONNECTED = "Add Rovara to Slack first: this company has no Slack workspace connected.";
export const CHANNEL_NO_TOKEN = "Rovara can't reach your Slack workspace just now. A company owner or admin can add Rovara to Slack again.";
export const CHANNEL_TAKEN = "This channel is already linked to another project. Unlink it there first.";
export const CHANNEL_TEAM_NOT_COMPANY = "This Slack workspace is not connected to your company.";
export const CHANNEL_SHARED_CONFIRM = "This channel is shared with people outside your company. They can read Rovara's replies here. Confirm to link it.";
export const CHANNEL_SHARED_ADMIN_ONLY = "Only a company owner or admin can link a channel that is shared with people outside your company.";
export const CHANNEL_ARCHIVED = "This channel is archived. Pick another channel.";
export const CHANNEL_INVITE = "Type `/invite @Rovara` in the channel, then press Check.";
export const CHANNEL_UNAVAILABLE = "Slack could not be checked just now; try again.";
export const CHANNEL_NOT_LINKED = "This project has no Slack channel linked.";
export const CHANNEL_TOO_MANY = "This project has too many linked channels to change here. Unlink some with the CLI first.";
const PROJECT_NOT_FOUND = "project not found";
const SIGN_IN_AGAIN = "your AgentX sign-in has ended; run agentx login <url> again";

/** At most this many links one team's partition is read for (as #836's disconnect); more refuses before anything changes. */
const TEAM_LINKS_MAX = 500;
/** At most this many other channels of one project are replaced by one link. */
const REPLACED_MAX = 10;

/** What the link core asks of Slack: slack-install-identity.ts's channel calls, with the company's own stored token, in the sign-in Lambda. */
export interface SlackChannelSlack {
  channels(companyId: string, teamId: string, cursor?: string): Promise<{ channels: SlackChannelView[]; nextCursor?: string }>;
  channel(companyId: string, teamId: string, channelId: string): Promise<SlackChannelView | "not_found">;
  join(companyId: string, teamId: string, channelId: string): Promise<boolean>;
}

export interface SlackChannelWiring {
  slack: SlackChannelSlack;
  /** The broker's log sink; every line goes through companyLog. Event names and ids only. */
  log: (entry: Record<string, unknown>) => void;
  /** Tests only: random bytes (audit row suffixes, action tokens). */
  random?: (size: number) => Buffer;
}

export interface SlackChannelContext {
  documentClient: { send(command: unknown): Promise<unknown> };
  /** The State table (bindings, links, projects, memberships of projects, audit rows). */
  tableName: string;
  /** The sign-in table (company memberships, people). */
  signInTableName: string;
  now: () => number;
  wiring: SlackChannelWiring;
}

/** What the link rows need without Slack: the tables, the clock, and (optional) the random bytes of the wiring. */
export type SlackChannelStore = Pick<SlackChannelContext, "documentClient" | "tableName" | "signInTableName" | "now"> & { wiring?: Pick<SlackChannelWiring, "random"> };

/** The caller as the link core sees them: a live company member. */
export interface ChannelLinker { companyId: string; personId: string; role: "owner" | "admin" | "member" }

export type LinkOutcome =
  | { status: "linked"; teamId: string; channel: { id: string; name: string; isPrivate: boolean }; alreadyLinked: boolean; replaced: string[]; shared?: true }
  | { status: "invite_needed"; teamId: string; channel: { id: string } };

type Send = (command: unknown) => Promise<unknown>;
const sendOf = (ctx: SlackChannelStore): Send => (command) => ctx.documentClient.send(command);

/** Whether this module answers the path (the dispatcher sends it here before anything is read). */
export function isSlackChannelLinkPath(path: string): boolean {
  return path === SLACK_CHANNELS_PATH || PROJECT_CHANNEL.test(path);
}

/** #1649: whether the path is `rovara channel add`'s bind (routeSlackProjectBinding), which needs no Slack wiring. */
export function isSlackProjectBindingPath(path: string): boolean {
  return PROJECT_BINDING.test(path);
}

// ---- Reads ----------------------------------------------------------------------------------------------------------------------------------------------------------

const InstallRecord = z.object({ entityType: z.literal("SLACK_COMPANY_WORKSPACE"), companyId: OrgIdSchema, teamId: z.string(), status: z.enum(["connected", "disconnected"]) });

/** The company's connected workspace: its own Add to Slack record, connected, AND the team's binding naming this company. Undefined otherwise. Throws when unreadable. */
export async function companyTeam(ctx: SlackChannelContext, companyId: string): Promise<string | undefined> {
  const send = sendOf(ctx);
  const response = await send(new GetCommand({ TableName: ctx.tableName, Key: companyInstallKey(companyId), ConsistentRead: true })) as { Item?: unknown };
  if (response.Item === undefined) return undefined;
  const record = InstallRecord.parse(response.Item);
  if (record.companyId !== companyId || !slackWorkspaceTeam(record.teamId) || record.status !== "connected") return undefined;
  const binding = await send(new GetCommand({ TableName: ctx.tableName, Key: teamKey(record.teamId), ConsistentRead: true })) as { Item?: unknown };
  if (binding.Item === undefined) return undefined;
  const row = parseBinding(binding.Item);
  return row.teamId === record.teamId && row.companyId === companyId ? record.teamId : undefined;
}

/** Whether `project` is a registered project of `companyId`: its own partition's (the core's order; a row naming another company is absent). #1650: no NAMED company, no project. */
export async function projectInCompany(ctx: SlackChannelStore, companyId: string, project: string): Promise<boolean> {
  if (!AgentXNameSchema.safeParse(project).success || namedCompany(companyId) === undefined) return false;
  return await latestRevisionRowFor(ctx.documentClient, ctx.tableName, companyId, project) !== undefined;
}

/** DEC 254l item 8: a company owner or admin, or that project's administrator (its grant in this company). Live. */
export async function mayLinkProject(ctx: SlackChannelStore, linker: ChannelLinker, project: string): Promise<boolean> {
  if (roleMay(linker.role, "project.slack_channel")) return true;
  const grant = await projectGrant({ documentClient: ctx.documentClient, tableName: ctx.tableName }, project, linker.personId, linker.companyId);
  return grant !== undefined && roleMay(linker.role, "project.slack_channel", { name: project, role: grant.role });
}

interface TeamLink { channelId: string; projectName: string; channelName?: string; channelPrivate?: boolean; shared?: true; confirmedBy?: string; confirmedAt?: string; paused?: true; pausedAt?: string }

/** What a link row says about a shared channel: that it is one, who confirmed it (a person id) and when. A mark that does not read is left out (the link still reads; it just does not claim to be confirmed). */
function sharedOfRow(item: Record<string, unknown>): Pick<TeamLink, "shared" | "confirmedBy" | "confirmedAt" | "paused" | "pausedAt"> {
  if (item.shared !== true) return {};
  const confirmedBy = typeof item.confirmedBy === "string" && /^[a-f0-9]{64}$/u.test(item.confirmedBy) ? item.confirmedBy : undefined;
  const confirmedAt = typeof item.confirmedAt === "string" && z.iso.datetime().safeParse(item.confirmedAt).success ? item.confirmedAt : undefined;
  const pausedAt = typeof item.pausedAt === "string" && z.iso.datetime().safeParse(item.pausedAt).success ? item.pausedAt : undefined;
  // A pause that does not read still pauses (the binding readers hold on any `pausedAt` text); it just has no time to show.
  return { shared: true, ...(confirmedBy === undefined ? {} : { confirmedBy }), ...(confirmedAt === undefined ? {} : { confirmedAt }),
    ...(typeof item.pausedAt === "string" ? { paused: true as const } : {}), ...(pausedAt === undefined ? {} : { pausedAt }) };
}
/** The channel's name, and whether it is private, kept on the link row when it was linked; a value that does not read as a name is as good as none. */
function nameOfRow(item: Record<string, unknown>): Pick<TeamLink, "channelName" | "channelPrivate"> {
  const name = SlackChannelNameSchema.safeParse(item.channelName);
  return { ...(name.success ? { channelName: name.data } : {}), ...(typeof item.channelPrivate === "boolean" ? { channelPrivate: item.channelPrivate } : {}) };
}
/** `{ shared: true }` for a shared channel, else nothing (an old client ignores the member). */
const sharedFlag = (shared: boolean): { shared?: true } => (shared ? { shared: true } : {});
/** Every link row of one team (bounded); more than the bound, or an unreadable row, throws. */
async function teamLinks(ctx: SlackChannelContext, companyId: string, teamId: string): Promise<TeamLink[]> {
  // DEC 254zzz80 (R2-F1): a NAMED company's links live only in its own partition (ORG#<company>#SLACK_BINDING#<team>); the built-in company's are the legacy rows.
  const pk = slackChannelBindingPkFor(companyId, teamId);
  const links: TeamLink[] = [];
  let cursor: Record<string, unknown> | undefined;
  let pages = 0;
  do {
    if (++pages > 10) throw new Error("too many");
    const response = await ctx.documentClient.send(new QueryCommand({ TableName: ctx.tableName, ConsistentRead: true, Limit: 100, KeyConditionExpression: "pk = :pk AND begins_with(sk, :channel)",
      ExpressionAttributeValues: { ":pk": pk, ":channel": "CHANNEL#" }, ...(cursor === undefined ? {} : { ExclusiveStartKey: cursor }) })) as { Items?: Array<Record<string, unknown>>; LastEvaluatedKey?: Record<string, unknown> };
    for (const item of response.Items ?? []) {
      const channel = SlackChannelIdSchema.safeParse(item.channelId);
      const project = AgentXNameSchema.safeParse(item.projectName);
      if (item.pk !== pk || !channel.success || item.sk !== `CHANNEL#${channel.data}` || item.teamId !== teamId || !project.success) throw new Error("link");
      links.push({ channelId: channel.data, projectName: project.data, ...nameOfRow(item), ...sharedOfRow(item) });
      if (links.length > TEAM_LINKS_MAX) throw new Error("too many");
    }
    cursor = response.LastEvaluatedKey;
  } while (cursor !== undefined);
  return links;
}

/** One channel's link row, or undefined. An unreadable row throws (as reading a binding does today). */
async function channelLink(ctx: SlackChannelStore, companyId: string, teamId: string, channelId: string): Promise<string | undefined> {
  return (await channelLinkRow(ctx, companyId, teamId, channelId))?.project;
}

/** One channel's link row: its project, and whether it is paused (its channel became shared after it was linked). */
async function channelLinkRow(ctx: SlackChannelStore, companyId: string, teamId: string, channelId: string): Promise<{ project: string; paused: boolean } | undefined> {
  const key = slackChannelBindingKeyFor(companyId, teamId, channelId);
  const response = await ctx.documentClient.send(new GetCommand({ TableName: ctx.tableName, Key: key, ConsistentRead: true })) as { Item?: Record<string, unknown> };
  if (response.Item === undefined) return undefined;
  if (response.Item.pk !== key.pk || response.Item.sk !== key.sk || !ownPartitionRow(response.Item, companyId)) throw new Error("link");
  const project = AgentXNameSchema.safeParse(response.Item.projectName);
  if (!project.success || response.Item.teamId !== teamId || response.Item.channelId !== channelId) throw new Error("link");
  return { project: project.data, paused: typeof response.Item.pausedAt === "string" };
}

/** The project a channel of the company's workspace is linked to, when that project is this company's; undefined when unlinked (or linked outside the company). */
export async function linkedProjectOf(ctx: SlackChannelContext, companyId: string, teamId: string, channelId: string): Promise<string | undefined> {
  const project = await channelLink(ctx, companyId, teamId, channelId);
  return project !== undefined && await projectInCompany(ctx, companyId, project) ? project : undefined;
}

// ---- Writes ---------------------------------------------------------------------------------------------------------------------------------------------------------

/** The audit event of a channel link or unlink (an outbox row in this table, in the change's own transaction): who, which project and channel, and through what. */
function auditPut(ctx: SlackChannelStore, input: { companyId: string; teamId: string; channelId: string; projectName: string; action: "link" | "unlink"; actor: string; via: "web" | "slack" | "cli"; at: string; replaced?: string[]; shared?: boolean }) {
  return companyEventStep(ctx.tableName, {
    action: input.action === "link" ? "slack.channel_linked" : "slack.channel_unlinked", company: input.companyId, at: input.at, actor: input.actor, project: input.projectName,
    changes: [...change("team_id", input.teamId), ...change("channel_id", input.channelId), ...change("via", input.via), ...(input.replaced === undefined || input.replaced.length === 0 ? [] : change("replaced", input.replaced)),
      ...(input.shared === true ? [...change("shared", true), ...change("confirmed_by", input.actor)] : [])],
  });
}

const teamStillOurs = (ctx: SlackChannelStore, teamId: string, companyId: string) =>
  ({ ConditionCheck: { TableName: ctx.tableName, Key: teamKey(teamId), ConditionExpression: "companyId = :company", ExpressionAttributeValues: { ":company": companyId } } });

const isAgentXError = (error: unknown) => error instanceof Error && error.name === "AgentXError";

/** The checks every change starts with: the company's connected workspace, the project in this company, and the person's right to it. */
async function prepare(ctx: SlackChannelContext, linker: ChannelLinker, project: string, expectedTeam?: string): Promise<string> {
  let teamId: string | undefined; let inCompany: boolean;
  try {
    inCompany = await projectInCompany(ctx, linker.companyId, project);
    teamId = inCompany ? await companyTeam(ctx, linker.companyId) : undefined;
  } catch { throw agentXError("RUNTIME_UNAVAILABLE", CHANNEL_UNAVAILABLE); }
  if (!inCompany) throw agentXError("NOT_FOUND", PROJECT_NOT_FOUND);
  let allowed: boolean;
  try { allowed = await mayLinkProject(ctx, linker, project); } catch { throw agentXError("RUNTIME_UNAVAILABLE", CHANNEL_UNAVAILABLE); }
  if (!allowed) throw agentXError("FORBIDDEN", CHANNEL_LINK_NOT_ALLOWED);
  // From Slack (/rovara), the workspace the request came from must be the company's connected one (not, say, an older operator-bound one).
  if (teamId === undefined || (expectedTeam !== undefined && teamId !== expectedTeam)) throw agentXError("SLACK_NOT_CONNECTED", CHANNEL_NOT_CONNECTED);
  return teamId;
}

/** Slack's view of the channel through the company's own token; the fixed refusals for what can't be linked. */
async function checkWithSlack(ctx: SlackChannelContext, linker: ChannelLinker, teamId: string, channelId: string, confirmShared: boolean): Promise<SlackChannelView | "invite_needed"> {
  const companyId = linker.companyId;
  let channel: SlackChannelView | "not_found";
  try { channel = await ctx.wiring.slack.channel(companyId, teamId, channelId); }
  catch (error) {
    if (error instanceof SlackNoToken) throw agentXError("SLACK_NOT_CONNECTED", CHANNEL_NO_TOKEN);
    throw agentXError("RUNTIME_UNAVAILABLE", CHANNEL_UNAVAILABLE);
  }
  // Not shown to this company's bot: another workspace's channel, or a private one the bot is not in. Nothing is written; the answer names nothing.
  if (channel === "not_found") return "invite_needed";
  if (channel.id !== channelId) throw agentXError("RUNTIME_UNAVAILABLE", CHANNEL_UNAVAILABLE);
  if (channel.isArchived) throw agentXError("SLACK_CHANNEL_REFUSED", CHANNEL_ARCHIVED);
  // A shared channel has other companies' people in it: only a company owner or admin may link it, and only with the explicit confirm. Checked before anything is joined or written.
  if (channel.isShared) {
    if (!roleMay(linker.role, "project.slack_channel")) throw agentXError("FORBIDDEN", CHANNEL_SHARED_ADMIN_ONLY);
    if (!confirmShared) throw agentXError("SLACK_CHANNEL_SHARED_CONFIRM", CHANNEL_SHARED_CONFIRM);
  }
  if (channel.isMember) return channel;
  if (channel.isPrivate) return "invite_needed";
  let joined: boolean;
  try { joined = await ctx.wiring.slack.join(companyId, teamId, channelId); } catch { joined = false; }
  if (!joined) throw agentXError("RUNTIME_UNAVAILABLE", CHANNEL_UNAVAILABLE);
  return { ...channel, isMember: true };
}

/**
 * The sharing state of a channel a bind writes a link for when it has no Slack check of its own (the CLI's bind and the administrator's bind): Slack's own answer now, through the company's token.
 * Fails closed: no wiring, no token, a channel Slack does not show or an answer that does not read is a refusal and nothing is written. A shared channel is bound only with `confirmShared` from a company
 * owner or admin (`mayConfirm`), exactly as the web link; the row then says so. True when the channel is shared.
 */
export async function sharedStateForBind(slack: SlackChannelSlack | undefined, companyId: string, teamId: string, channelId: string, mayConfirm: boolean, confirmShared: boolean): Promise<boolean> {
  if (slack === undefined) throw agentXError("RUNTIME_UNAVAILABLE", CHANNEL_UNAVAILABLE);
  let channel: SlackChannelView | "not_found";
  try { channel = await slack.channel(companyId, teamId, channelId); }
  catch (error) {
    if (error instanceof SlackNoToken) throw agentXError("SLACK_NOT_CONNECTED", CHANNEL_NO_TOKEN);
    throw agentXError("RUNTIME_UNAVAILABLE", CHANNEL_UNAVAILABLE);
  }
  if (channel === "not_found" || channel.id !== channelId) throw agentXError("RUNTIME_UNAVAILABLE", CHANNEL_UNAVAILABLE);
  if (channel.isShared) {
    if (!mayConfirm) throw agentXError("FORBIDDEN", CHANNEL_SHARED_ADMIN_ONLY);
    if (!confirmShared) throw agentXError("SLACK_CHANNEL_SHARED_CONFIRM", CHANNEL_SHARED_CONFIRM);
  }
  return channel.isShared;
}

/**
 * Links `channelId` to `project` for a live member who may (DEC 254l item 8). First wins: a channel linked to another project is refused, never overwritten. The project's
 * other channels in this workspace are unlinked in the same transaction (the project has one channel; DEC 254k: changeable later).
 */
export async function linkChannel(ctx: SlackChannelContext, linker: ChannelLinker, project: string, channelIdValue: unknown, via: "web" | "slack", expectedTeam?: string, confirmShared = false): Promise<LinkOutcome> {
  const parsedChannel = SlackChannelIdSchema.safeParse(channelIdValue);
  if (!parsedChannel.success) throw agentXError("CONFIG_INVALID", "a Slack channel id (C... or G...) is required");
  const channelId = parsedChannel.data;
  const teamId = await prepare(ctx, linker, project, expectedTeam);
  let existing: string | undefined; let others: TeamLink[]; let paused: boolean;
  try {
    existing = await channelLink(ctx, linker.companyId, teamId, channelId);
    const links = await teamLinks(ctx, linker.companyId, teamId);
    others = links.filter((link) => link.projectName === project && link.channelId !== channelId);
    paused = links.some((link) => link.channelId === channelId && link.paused === true);
  } catch { throw agentXError("RUNTIME_UNAVAILABLE", CHANNEL_UNAVAILABLE); }
  if (existing !== undefined && existing !== project) throw agentXError("SLACK_CHANNEL_TAKEN", CHANNEL_TAKEN);
  if (others.length > REPLACED_MAX) throw agentXError("CONFIG_INVALID", CHANNEL_TOO_MANY);
  const checked = await checkWithSlack(ctx, linker, teamId, channelId, confirmShared);
  if (checked === "invite_needed") return { status: "invite_needed", teamId, channel: { id: channelId } };
  const channel = { id: checked.id, name: checked.name, isPrivate: checked.isPrivate };
  const shared = checked.isShared;
  // A shared channel is written again with the confirm (who confirmed it, and when, is what the row says), even when it is this project's already; so is a paused link, which the write ends.
  if (existing === project && others.length === 0 && !shared && !paused) return { status: "linked", teamId, channel, alreadyLinked: true, replaced: [] };
  const at = new Date(ctx.now()).toISOString();
  const row = { ...slackChannelBindingKeyFor(linker.companyId, teamId, channelId),
    ...channelBindingAttributes({ channel: SLACK_CHANNEL, tenant: teamId, space: channelId, projectName: project, updatedAt: at }), updatedBy: linker.personId, channelName: checked.name, channelPrivate: checked.isPrivate,
    ...(shared ? { shared: true, confirmedBy: linker.personId, confirmedAt: at } : {}) };
  const replaced = others.map((link) => link.channelId).sort();
  try {
    await ctx.documentClient.send(new TransactWriteCommand({ TransactItems: [
      teamStillOurs(ctx, teamId, linker.companyId),
      { Put: { TableName: ctx.tableName, Item: row, ConditionExpression: "attribute_not_exists(pk) OR projectName = :project", ExpressionAttributeValues: { ":project": project } } },
      ...replaced.map((old) => ({ Delete: { TableName: ctx.tableName, Key: slackChannelBindingKeyFor(linker.companyId, teamId, old),
        ConditionExpression: "projectName = :project", ExpressionAttributeValues: { ":project": project } } })),
      auditPut(ctx, { companyId: linker.companyId, teamId, channelId, projectName: project, action: "link", actor: linker.personId, via, at, replaced, shared }),
    ] }));
  } catch (error) {
    if (isAgentXError(error)) throw error;
    // Lost a race (another project took the channel, or the workspace was disconnected meanwhile): the stored rows decide; nothing was written.
    const now = await channelLink(ctx, linker.companyId, teamId, channelId).catch(() => undefined);
    if (now !== undefined && now !== project) throw agentXError("SLACK_CHANNEL_TAKEN", CHANNEL_TAKEN);
    throw agentXError("RUNTIME_UNAVAILABLE", CHANNEL_UNAVAILABLE);
  }
  companyLog(linker.companyId, ctx.wiring.log)({ event: "slack.channel_linked", teamId, channelId, replaced: replaced.length, via, actor: linker.personId, ...sharedFlag(shared) });
  return { status: "linked", teamId, channel, alreadyLinked: existing === project, replaced, ...sharedFlag(shared) };
}

/** #1649: the checks before a bind, in linkChannel's order: the project is the company's, the person may link it, and the team's binding names the company. The channel's current project, if any. */
async function bindTarget(ctx: SlackChannelStore, linker: ChannelLinker, project: string, teamId: string, channelId: string): Promise<{ project: string; paused: boolean } | undefined> {
  let inCompany: boolean; let allowed = false; let teamCompany: string | undefined; let existing: { project: string; paused: boolean } | undefined;
  try {
    inCompany = await projectInCompany(ctx, linker.companyId, project);
    if (inCompany) allowed = await mayLinkProject(ctx, linker, project);
    if (allowed) {
      const binding = await sendOf(ctx)(new GetCommand({ TableName: ctx.tableName, Key: teamKey(teamId), ConsistentRead: true })) as { Item?: unknown };
      teamCompany = binding.Item === undefined ? undefined : parseBinding(binding.Item).companyId;
      if (teamCompany === linker.companyId) existing = await channelLinkRow(ctx, linker.companyId, teamId, channelId);
    }
  } catch { throw agentXError("RUNTIME_UNAVAILABLE", CHANNEL_UNAVAILABLE); }
  if (!inCompany) throw agentXError("NOT_FOUND", PROJECT_NOT_FOUND);
  if (!allowed) throw agentXError("FORBIDDEN", CHANNEL_LINK_NOT_ALLOWED);
  if (teamCompany !== linker.companyId) throw agentXError("SLACK_NOT_CONNECTED", CHANNEL_TEAM_NOT_COMPANY);
  return existing;
}

/**
 * #1649: binds a channel `rovara channel add` already found and joined with the install's bot token, for a live member who may (as linkChannel). No Slack call is made, so
 * the workspace needs no Add to Slack record: it is the team the CLI names, and its binding must name the person's company (checked again in the write). First wins, as
 * linkChannel: a channel bound to another project is refused, never overwritten. The project's other channels are left as they are.
 */
export async function bindJoinedChannel(ctx: SlackChannelStore & { log: (entry: Record<string, unknown>) => void; slack?: SlackChannelSlack | undefined }, linker: ChannelLinker, project: string, teamId: string, channelId: string, confirmShared = false)
  : Promise<{ status: "linked"; workspace: { teamId: string }; channel: { id: string }; projectName: string; alreadyLinked: boolean; shared?: true }> {
  const existing = await bindTarget(ctx, linker, project, teamId, channelId);
  if (existing !== undefined && existing.project !== project) throw agentXError("SLACK_CHANNEL_TAKEN", CHANNEL_TAKEN);
  const answer = (alreadyLinked: boolean, shared = false) => ({ status: "linked" as const, workspace: { teamId }, channel: { id: channelId }, projectName: project, alreadyLinked, ...sharedFlag(shared) });
  // A link already this project's stays as it is, unless it is paused: that is written again below, after the same check as any other bind.
  if (existing !== undefined && !existing.paused) return answer(true);
  // The same check as the web link: Slack's own answer through the company's token, a shared channel only with an owner or admin's confirm, no answer no bind.
  const shared = await sharedStateForBind(ctx.slack, linker.companyId, teamId, channelId, roleMay(linker.role, "project.slack_channel"), confirmShared);
  const at = new Date(ctx.now()).toISOString();
  const row = { ...slackChannelBindingKeyFor(linker.companyId, teamId, channelId),
    ...channelBindingAttributes({ channel: SLACK_CHANNEL, tenant: teamId, space: channelId, projectName: project, updatedAt: at }), updatedBy: linker.personId,
    ...(shared ? { shared: true, confirmedBy: linker.personId, confirmedAt: at } : {}) };
  try {
    await ctx.documentClient.send(new TransactWriteCommand({ TransactItems: [
      teamStillOurs(ctx, teamId, linker.companyId),
      { Put: { TableName: ctx.tableName, Item: row, ConditionExpression: "attribute_not_exists(pk) OR projectName = :project", ExpressionAttributeValues: { ":project": project } } },
      auditPut(ctx, { companyId: linker.companyId, teamId, channelId, projectName: project, action: "link", actor: linker.personId, via: "cli", at, shared }),
    ] }));
  } catch {
    // Lost a race (another project took the channel, or the workspace moved meanwhile): the stored rows decide; nothing was written.
    const now = await channelLink(ctx, linker.companyId, teamId, channelId).catch(() => undefined);
    if (now !== undefined && now !== project) throw agentXError("SLACK_CHANNEL_TAKEN", CHANNEL_TAKEN);
    throw agentXError("RUNTIME_UNAVAILABLE", CHANNEL_UNAVAILABLE);
  }
  companyLog(linker.companyId, ctx.log)({ event: "slack.channel_linked", teamId, channelId, replaced: 0, via: "cli", actor: linker.personId, ...sharedFlag(shared) });
  return answer(existing !== undefined, shared);
}

/** Deletes link rows of `project` (conditional on the project), with an audit row each. Only the link rows: threads and their workspaces are untouched. */
async function unlinkRows(ctx: SlackChannelContext, linker: ChannelLinker, teamId: string, project: string, channels: string[], via: "web" | "slack"): Promise<void> {
  const at = new Date(ctx.now()).toISOString();
  try {
    await ctx.documentClient.send(new TransactWriteCommand({ TransactItems: [
      teamStillOurs(ctx, teamId, linker.companyId),
      ...channels.flatMap((channelId) => [
        { Delete: { TableName: ctx.tableName, Key: slackChannelBindingKeyFor(linker.companyId, teamId, channelId),
          ConditionExpression: "projectName = :project", ExpressionAttributeValues: { ":project": project } } },
        auditPut(ctx, { companyId: linker.companyId, teamId, channelId, projectName: project, action: "unlink", actor: linker.personId, via, at }),
      ]),
    ] }));
  } catch { throw agentXError("RUNTIME_UNAVAILABLE", CHANNEL_UNAVAILABLE); }
  for (const channelId of channels) companyLog(linker.companyId, ctx.wiring.log)({ event: "slack.channel_unlinked", teamId, channelId, via, actor: linker.personId });
}

/** Unlinks every channel of `project` in the company's workspace (the web's Remove). */
export async function unlinkProject(ctx: SlackChannelContext, linker: ChannelLinker, project: string, via: "web" | "slack"): Promise<{ status: "unlinked"; teamId: string; channels: string[] }> {
  const teamId = await prepare(ctx, linker, project);
  let channels: string[];
  try { channels = (await teamLinks(ctx, linker.companyId, teamId)).filter((link) => link.projectName === project).map((link) => link.channelId).sort(); }
  catch { throw agentXError("RUNTIME_UNAVAILABLE", CHANNEL_UNAVAILABLE); }
  if (channels.length === 0) throw agentXError("NOT_FOUND", CHANNEL_NOT_LINKED);
  if (channels.length > REPLACED_MAX) throw agentXError("CONFIG_INVALID", CHANNEL_TOO_MANY);
  await unlinkRows(ctx, linker, teamId, project, channels, via);
  return { status: "unlinked", teamId, channels };
}

/** Unlinks one channel, which must still be linked to `project` (what the person was shown and pressed for); the person needs the right to that project. */
export async function unlinkChannel(ctx: SlackChannelContext, linker: ChannelLinker, project: string, channelId: string, via: "web" | "slack", expectedTeam?: string): Promise<"unlinked" | "changed"> {
  const teamId = await prepare(ctx, linker, project, expectedTeam);
  let now: string | undefined;
  try { now = await channelLink(ctx, linker.companyId, teamId, channelId); } catch { throw agentXError("RUNTIME_UNAVAILABLE", CHANNEL_UNAVAILABLE); }
  if (now !== project) return "changed";
  await unlinkRows(ctx, linker, teamId, project, [channelId], via);
  return "unlinked";
}

// ---- A linked channel that becomes shared ---------------------------------------------------------------------------------------------------------------------------

export type SharedPauseOutcome = "paused" | "already_paused" | "confirmed" | "not_linked" | "not_ours";
/** Why a link is paused: the channel was linked first and became shared after. */
export const PAUSED_BECAME_SHARED = "became_shared";
/** How often the pause is tried again when the link row changed between its read and its write (a re-link racing the event). */
const PAUSE_ATTEMPTS = 3;
const transactionCancelled = (error: unknown) => error instanceof Error && error.name === "TransactionCanceledException";
type PauseContext = Pick<SlackChannelStore, "documentClient" | "tableName" | "now"> & { log: (entry: Record<string, unknown>) => void };

/** The company that holds a Slack team (its workspace binding), when it is a named company. */
async function companyOfTeam(ctx: PauseContext, teamId: string): Promise<string | undefined> {
  const team = await ctx.documentClient.send(new GetCommand({ TableName: ctx.tableName, Key: teamKey(teamId), ConsistentRead: true })) as { Item?: unknown };
  if (team.Item === undefined) return undefined;
  const companyId = parseBinding(team.Item).companyId;
  return namedCompany(companyId) === companyId ? companyId : undefined;
}

/** One channel's link row for the pause: what is decided from it, or an outcome that needs no write. An unreadable row throws. */
async function pauseCandidate(ctx: PauseContext, companyId: string, teamId: string, channelId: string): Promise<{ outcome: SharedPauseOutcome } | { row: Record<string, unknown> & { updatedAt: string }; project: string }> {
  const key = slackChannelBindingKeyFor(companyId, teamId, channelId);
  const row = (await ctx.documentClient.send(new GetCommand({ TableName: ctx.tableName, Key: key, ConsistentRead: true })) as { Item?: Record<string, unknown> }).Item;
  if (row === undefined) return { outcome: "not_linked" };
  const project = AgentXNameSchema.safeParse(row.projectName);
  if (row.pk !== key.pk || row.sk !== key.sk || !ownPartitionRow(row, companyId) || !project.success || row.teamId !== teamId || row.channelId !== channelId || typeof row.updatedAt !== "string") throw new Error("link");
  const marks = sharedOfRow(row);
  if (marks.confirmedBy !== undefined && marks.confirmedAt !== undefined) return { outcome: "confirmed" };
  if (typeof row.pausedAt === "string") return { outcome: "already_paused" };
  return { row: { ...row, updatedAt: row.updatedAt }, project: project.data };
}

/**
 * Slack's `channel_shared` for a channel of the company's workspace. A link that is not already confirmed as shared (its row carries `shared` with who confirmed it and when) is paused: `pausedAt` on
 * the row, in one transaction with the team check and an audit event (`slack.channel_paused`, actor Slack). The binding readers hold a paused link (no reply, no work), and the link read says so. A channel
 * that is not linked, a team no company holds, a confirmed link and an already paused one change nothing. The row is read again when it changed under the write; a failure throws (Slack retries the event).
 */
export async function pauseUnconfirmedSharedLink(ctx: PauseContext, event: { teamId: string; channelId: string }): Promise<SharedPauseOutcome> {
  const companyId = await companyOfTeam(ctx, event.teamId);
  if (companyId === undefined) return "not_ours";
  for (let attempt = 0; attempt < PAUSE_ATTEMPTS; attempt++) {
    const candidate = await pauseCandidate(ctx, companyId, event.teamId, event.channelId);
    if ("outcome" in candidate) return candidate.outcome;
    const at = new Date(ctx.now()).toISOString();
    try {
      await ctx.documentClient.send(new TransactWriteCommand({ TransactItems: [
        { ConditionCheck: { TableName: ctx.tableName, Key: teamKey(event.teamId), ConditionExpression: "companyId = :company", ExpressionAttributeValues: { ":company": companyId } } },
        { Update: { TableName: ctx.tableName, Key: slackChannelBindingKeyFor(companyId, event.teamId, event.channelId), ConditionExpression: "attribute_exists(pk) AND attribute_not_exists(pausedAt) AND updatedAt = :seen",
          UpdateExpression: "SET #shared = :shared, pausedAt = :at, pausedReason = :reason", ExpressionAttributeNames: { "#shared": "shared" }, ExpressionAttributeValues: { ":shared": true, ":at": at, ":reason": PAUSED_BECAME_SHARED, ":seen": candidate.row.updatedAt } } },
        companyEventStep(ctx.tableName, { action: "slack.channel_paused", company: companyId, at, system: "slack", project: candidate.project,
          changes: [...change("team_id", event.teamId), ...change("channel_id", event.channelId), ...change("reason", PAUSED_BECAME_SHARED)] }),
      ] }));
    } catch (error) {
      if (transactionCancelled(error) && attempt + 1 < PAUSE_ATTEMPTS) continue;
      throw error;
    }
    companyLog(companyId, ctx.log)({ event: "slack.channel_paused", teamId: event.teamId, channelId: event.channelId, reason: PAUSED_BECAME_SHARED, actor: "slack" });
    return "paused";
  }
  throw new Error("link changed");
}

// ---- The web routes -------------------------------------------------------------------------------------------------------------------------------------------------

async function liveLinker(ctx: SlackChannelStore, caller: DeveloperCaller, companyId: string): Promise<ChannelLinker> {
  try {
    const response = await ctx.documentClient.send(new GetCommand({ TableName: ctx.signInTableName, Key: membershipKey(caller.developerId), ConsistentRead: true })) as { Item?: unknown };
    const member = Membership.parse(response.Item);
    if (member.personId !== caller.developerId || member.companyId !== companyId || member.revokedAt !== undefined || !OrgIdSchema.safeParse(companyId).success) throw new Error("membership");
    return { companyId: member.companyId, personId: member.personId, role: member.role };
  } catch { throw agentXError("AUTH_REQUIRED", SIGN_IN_AGAIN); }
}

function jsonBody(request: AdaptedHttpRequest): unknown {
  if (request.body === undefined || request.body === "") return {};
  try { return JSON.parse(request.body) as unknown; } catch { return undefined; }
}
const LinkBody = z.object({ channelId: z.string().max(32), confirmShared: z.boolean().optional() }).strict();
const BindBody = z.object({ confirmShared: z.boolean().optional() }).strict();
const Cursor = z.string().min(1).max(512).regex(/^[A-Za-z0-9=+/_-]+$/);

/** The picker: about 50 channels (pages read until then), each channel marked with the project (of this company) it is linked to, if any. */
async function listChannels(ctx: SlackChannelContext, linker: ChannelLinker, url: URL): Promise<unknown> {
  const project = url.searchParams.get("project") ?? "";
  const cursorValue = url.searchParams.get("cursor");
  const cursor = cursorValue === null ? undefined : Cursor.safeParse(cursorValue);
  if (cursor !== undefined && !cursor.success) throw agentXError("CONFIG_INVALID", "the channel list's cursor is not one this list gave");
  const teamId = await prepare(ctx, linker, project);
  let page: { channels: SlackChannelView[]; nextCursor?: string }; let links: TeamLink[];
  try {
    links = await teamLinks(ctx, linker.companyId, teamId);
    page = await ctx.wiring.slack.channels(linker.companyId, teamId, cursor?.data);
  } catch (error) {
    if (error instanceof SlackNoToken) throw agentXError("SLACK_NOT_CONNECTED", CHANNEL_NO_TOKEN);
    throw agentXError("RUNTIME_UNAVAILABLE", CHANNEL_UNAVAILABLE);
  }
  const linked = new Map(links.map((link) => [link.channelId, link.projectName]));
  const projects = new Map<string, boolean>();
  const channels = [];
  for (const channel of page.channels) {
    const linkedProject = linked.get(channel.id);
    // Only a project of this company is named; a link outside it shows as "linked" without a name.
    let ours = linkedProject === undefined ? false : projects.get(linkedProject);
    if (linkedProject !== undefined && ours === undefined) {
      try { ours = await projectInCompany(ctx, linker.companyId, linkedProject); } catch { throw agentXError("RUNTIME_UNAVAILABLE", CHANNEL_UNAVAILABLE); }
      projects.set(linkedProject, ours);
    }
    channels.push({ id: channel.id, name: channel.name, isPrivate: channel.isPrivate, ...sharedFlag(channel.isShared), ...(linkedProject === undefined ? {} : { linked: true, ...(ours === true ? { linkedProject } : {}) }) });
  }
  return { workspace: { teamId }, channels, ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }) };
}

/** A person's display name (1 to 200 characters), or undefined when they have none or it cannot be read. */
async function displayNameOf(ctx: SlackChannelContext, personId: string): Promise<string | undefined> {
  try {
    const person = await ctx.documentClient.send(new GetCommand({ TableName: ctx.signInTableName, Key: { pk: `DEVELOPER#${personId}`, sk: "META" }, ConsistentRead: true })) as { Item?: { displayName?: unknown } };
    const name = person.Item?.displayName;
    return typeof name === "string" && name.length > 0 && name.length <= 200 ? name : undefined;
  } catch { return undefined; }
}

/** What a read knows of a linked channel: its name and whether it is private (each undefined when unknown). */
interface ChannelFacts { name?: string; isPrivate?: boolean }

/**
 * The linked channel's name and privacy for a read: the ones kept on the link row, else Slack's (conversations.info over the company's own token), which are then kept on the row
 * (only what the row still lacks, and only while it is still this project's). Whatever cannot be read stays unknown, nothing is thrown: the name is never worth failing the read for.
 */
async function factsOfLink(ctx: SlackChannelContext, companyId: string, teamId: string, link: TeamLink): Promise<ChannelFacts> {
  const kept: ChannelFacts = { ...(link.channelName === undefined ? {} : { name: link.channelName }), ...(link.channelPrivate === undefined ? {} : { isPrivate: link.channelPrivate }) };
  if (kept.name !== undefined && kept.isPrivate !== undefined) return kept;
  try {
    const channel = await ctx.wiring.slack.channel(companyId, teamId, link.channelId);
    if (channel === "not_found" || channel.id !== link.channelId) return kept;
    const name = SlackChannelNameSchema.safeParse(channel.name);
    if (!name.success) return kept;
    await ctx.documentClient.send(new UpdateCommand({ TableName: ctx.tableName, Key: slackChannelBindingKeyFor(companyId, teamId, link.channelId),
      UpdateExpression: "SET channelName = if_not_exists(channelName, :name), channelPrivate = if_not_exists(channelPrivate, :private)", ConditionExpression: "projectName = :project",
      ExpressionAttributeValues: { ":name": name.data, ":private": channel.isPrivate, ":project": link.projectName } })).catch(() => undefined);
    return { name: kept.name ?? name.data, isPrivate: kept.isPrivate ?? channel.isPrivate };
  } catch { return kept; }
}

/** Whether the caller may see the names of the project's private channels: a company owner or admin, or a member of the project. A grant that cannot be read is no. */
async function mayNamePrivate(ctx: SlackChannelContext, linker: ChannelLinker, project: string): Promise<boolean> {
  if (linker.role !== "member") return true;
  try { return await projectGrant({ documentClient: ctx.documentClient, tableName: ctx.tableName }, project, linker.personId, linker.companyId) !== undefined; } catch { return false; }
}

/**
 * One linked channel as a member reads it, with its name when known (a private channel's name only when `showPrivate`, and when its privacy is not known it counts as private); a
 * shared one says who confirmed it (their display name, when they have one) and when.
 */
async function linkedChannelView(ctx: SlackChannelContext, companyId: string, teamId: string, link: TeamLink, showPrivate: boolean): Promise<Record<string, unknown>> {
  const [facts, confirmer] = await Promise.all([factsOfLink(ctx, companyId, teamId, link), link.shared === true && link.confirmedBy !== undefined ? displayNameOf(ctx, link.confirmedBy) : undefined]);
  const named = facts.name === undefined || (facts.isPrivate !== false && !showPrivate) ? {} : { name: facts.name };
  if (link.shared !== true) return { channelId: link.channelId, ...named };
  // A link paused because its channel became shared after it was linked: nothing is answered there until an owner or admin confirms it again.
  const pause = link.paused === true ? { paused: true, pausedReason: "became_shared", ...(link.pausedAt === undefined ? {} : { pausedAt: link.pausedAt }) } : {};
  return { channelId: link.channelId, ...named, shared: true, ...pause, ...(link.confirmedAt === undefined ? {} : { confirmedAt: link.confirmedAt }), ...(confirmer === undefined ? {} : { confirmedByName: confirmer }) };
}

/** Any member: the project's channel(s) in the company's workspace. */
async function readProjectChannel(ctx: SlackChannelContext, linker: ChannelLinker, project: string): Promise<unknown> {
  try {
    if (!await projectInCompany(ctx, linker.companyId, project)) throw agentXError("NOT_FOUND", PROJECT_NOT_FOUND);
    const teamId = await companyTeam(ctx, linker.companyId);
    if (teamId === undefined) return { workspace: null, channels: [] };
    const links = (await teamLinks(ctx, linker.companyId, teamId)).filter((link) => link.projectName === project).sort((x, y) => x.channelId.localeCompare(y.channelId));
    const showPrivate = await mayNamePrivate(ctx, linker, project);
    return { workspace: { teamId }, channels: await Promise.all(links.map((link) => linkedChannelView(ctx, linker.companyId, teamId, link, showPrivate))) };
  } catch (error) {
    if (isAgentXError(error)) throw error;
    throw agentXError("RUNTIME_UNAVAILABLE", CHANNEL_UNAVAILABLE);
  }
}

function linkAnswer(outcome: LinkOutcome) {
  if (outcome.status === "invite_needed") return { status: "invite_needed" as const, workspace: { teamId: outcome.teamId }, channel: outcome.channel, message: CHANNEL_INVITE };
  return { status: "linked" as const, workspace: { teamId: outcome.teamId }, channel: outcome.channel, alreadyLinked: outcome.alreadyLinked, replaced: outcome.replaced, ...(outcome.shared === true ? { shared: true as const } : {}) };
}

/**
 * The routes. The caller is authenticated and its route row (`full`) applied; `companyId` is its live membership's company (resolveCompany). The membership row is read again
 * here, so a role or company that changed since is what counts.
 */
export async function routeSlackChannelLink(ctx: SlackChannelContext, caller: DeveloperCaller, companyId: string, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  const linker = await liveLinker(ctx, caller, companyId);
  if (url.pathname === SLACK_CHANNELS_PATH) {
    if (request.method !== "GET") throw routeNotServed("not found");
    return listChannels(ctx, linker, url);
  }
  const match = PROJECT_CHANNEL.exec(url.pathname);
  if (match === null) throw routeNotServed("not found");
  let project: string;
  try { project = decodeURIComponent(match[1]!); } catch { throw agentXError("NOT_FOUND", PROJECT_NOT_FOUND); }
  if (!AgentXNameSchema.safeParse(project).success) throw agentXError("NOT_FOUND", PROJECT_NOT_FOUND);
  const check = match[2] !== undefined;
  if (check ? request.method === "POST" : request.method === "PUT") {
    const body = LinkBody.safeParse(jsonBody(request));
    if (!body.success) throw agentXError("CONFIG_INVALID", "linking a Slack channel takes {\"channelId\": \"C...\", \"confirmShared\"?: true}");
    return linkAnswer(await linkChannel(ctx, linker, project, body.data.channelId, "web", undefined, body.data.confirmShared === true));
  }
  if (check) throw routeNotServed("not found");
  if (request.method === "GET") return readProjectChannel(ctx, linker, project);
  if (request.method === "DELETE") return unlinkProject(ctx, linker, project, "web");
  throw routeNotServed("not found");
}

/**
 * #1649: `rovara channel add`'s bind, PUT /v1/dev/company/slack/projects/{project}/bindings/{team}/{channel}. The caller is authenticated and `companyId` is its live
 * membership's company; the membership is read again here (liveLinker). Every value in the path is checked before anything is read.
 */
export async function routeSlackProjectBinding(ctx: SlackChannelStore & { log: (entry: Record<string, unknown>) => void; slack?: SlackChannelSlack | undefined }, caller: DeveloperCaller, companyId: string, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  const match = PROJECT_BINDING.exec(url.pathname);
  if (match === null || request.method !== "PUT") throw routeNotServed("not found");
  let project: string; let team: string; let channel: string;
  try { [project, team, channel] = [decodeURIComponent(match[1]!), decodeURIComponent(match[2]!), decodeURIComponent(match[3]!)]; } catch { throw agentXError("NOT_FOUND", PROJECT_NOT_FOUND); }
  if (!AgentXNameSchema.safeParse(project).success) throw agentXError("NOT_FOUND", PROJECT_NOT_FOUND);
  const teamId = SlackTeamIdSchema.safeParse(team); const channelId = SlackChannelIdSchema.safeParse(channel);
  if (!teamId.success || !channelId.success) throw agentXError("CONFIG_INVALID", "binding a Slack channel takes a Slack team id (T...) and channel id (C... or G...)");
  const body = BindBody.safeParse(jsonBody(request));
  if (!body.success) throw agentXError("CONFIG_INVALID", "binding a Slack channel takes no body, or {\"confirmShared\"?: true}");
  const linker = await liveLinker(ctx, caller, companyId);
  return bindJoinedChannel(ctx, linker, project, teamId.data, channelId.data, body.data.confirmShared === true);
}

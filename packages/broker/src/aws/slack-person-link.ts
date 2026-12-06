// Slack account linking, the person's and the admin's side (owner decisions 2026-12-05, deep dive 6.3 to 6.9). One place to link: Account in the web app. The routes (slack-person-link-routes.ts) call these; every
// function takes the caller's LIVE company (read by the route at that call) and never a company or person from a body.
//
// What a link is: `ORG#<company>#CHANNEL_LINK#slack/<team>` / `USER#<slack user>` -> the person (the row the Slack bot reads, slack-person.ts createSlackPersonResolver), with the person's own list row and place for that workspace
// (core/channel/links.ts linkChatAccount: ONE Slack account per person per workspace, enforced in the write). Written by the person's confirmation of a code Slack sent them, or by Connected sign-ins (the Slack sign-in finished: `afterSlackSignIn`).
//
// Refusals are DATA, not errors: the app renders a fixed sentence for each code (`SlackLinkRefusal`). Nothing here returns an address: the email hint is only `match`, `different` or `unknown`.
import { createHash } from "node:crypto";
import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { ChannelLinkSchema, OrgIdSchema, SLACK_CHANNEL, agentXError, SlackTeamIdSchema, SlackUserIdSchema, maskChannelUserId, orgScoped, queryAll, type ChannelLink, type DocumentStore } from "@agentx/contracts";
import { z } from "zod";
import { linkChatAccount, linkedPerson, listChannelLinks, previewChannelLinkCode, removeChannelLink, type ChannelLinkDeps } from "../core/channel/links.js";
import { Membership, membershipKey } from "./company-check.js";
import { companyRecordName } from "./company-details-routes.js";
import { companyInstallKey } from "./slack-company-install.js";
import { slackLinkCodeHome } from "./slack-person.js";
import type { SlackLinkSide } from "./slack-link-slack.js";
import type { SlackWorkspaceBindings } from "./slack-workspace-binding.js";
import { verifiedSignInAddress } from "./attention-email.js";

/** The refusals a pending link, and its confirmation, answer with. `already_yours` is not a failure: the account is this person's already. */
export const SLACK_LINK_REFUSALS = ["expired_or_used", "wrong_company", "no_company", "linked_to_other", "already_yours", "already_have_other", "workspace_removed", "not_set_up"] as const;
export type SlackLinkRefusal = (typeof SLACK_LINK_REFUSALS)[number];
export type EmailMatch = "match" | "different" | "unknown";

export interface SlackPersonLinkWiring {
  /** The State table (link rows, codes, the company's Slack workspace record). */
  store: DocumentStore;
  workspaces: Pick<SlackWorkspaceBindings, "requireCompany">;
  /** The two Slack calls: a profile read and the safety message. */
  slack: SlackLinkSide;
  /** The web app's origin (WEB_APP_ORIGIN), for the safety message's link. Undefined: the message says where to unlink in words. */
  webAppOrigin?: string | undefined;
  /** The install's own OIDC issuer (DEVELOPER_OIDC_ISSUER), for the person's verified address (verifiedSignInAddress). */
  ownOidcIssuer?: string | undefined;
  /**
   * The install's own Slack workspace as the sign-in provider knows it (SLACK_TEAM_ID). A Slack sign-in from that workspace names its user but no team (developer/providers.ts), so Connected sign-ins' Slack finish
   * may link it to the company's workspace only when this IS that workspace; undefined: such an identity is never linked.
   */
  signInTeamId?: string | undefined;
  log: (entry: Record<string, unknown>) => void;
}

export interface SlackPersonLinkContext {
  documentClient: { send(command: unknown): Promise<unknown> };
  /** The sign-in table (memberships, people, the company's name). */
  signInTableName: string;
  now: () => number;
  wiring: SlackPersonLinkWiring;
}

/** The company's Slack workspace record: its team, name, state and the bot scopes Slack granted. */
const WorkspaceRecord = z.object({
  entityType: z.literal("SLACK_COMPANY_WORKSPACE"), teamId: SlackTeamIdSchema, teamName: z.string().min(1).max(200).optional(),
  scopes: z.array(z.string().max(64)).max(100).optional(), status: z.enum(["connected", "disconnected"]),
}).passthrough();
export interface SlackWorkspaceFacts { teamId: string; name: string; connected: boolean; readsEmail: boolean }

const EMAIL_SCOPE = "users:read.email";
const FALLBACK_NAME = "Slack workspace";

export const linkDepsOf = (ctx: SlackPersonLinkContext, companyId: string): ChannelLinkDeps => ({ store: ctx.wiring.store, orgId: OrgIdSchema.parse(companyId), now: ctx.now });

/** The company's one Slack workspace, or undefined when it has none. */
export async function workspaceFacts(ctx: SlackPersonLinkContext, companyId: string): Promise<SlackWorkspaceFacts | undefined> {
  const stored = await ctx.wiring.store.get(companyInstallKey(companyId));
  const row = WorkspaceRecord.safeParse(stored);
  if (!row.success) return undefined;
  return { teamId: row.data.teamId, name: row.data.teamName ?? FALLBACK_NAME, connected: row.data.status === "connected", readsEmail: row.data.scopes?.includes(EMAIL_SCOPE) === true };
}

/** A person's name, only while they are a live member of the company (never the name of someone who left). */
export async function liveMemberName(ctx: SlackPersonLinkContext, companyId: string, personId: string): Promise<string | undefined> {
  const membership = await ctx.documentClient.send(new GetCommand({ TableName: ctx.signInTableName, Key: membershipKey(personId), ConsistentRead: true })) as { Item?: unknown };
  const still = Membership.safeParse(membership.Item);
  if (!still.success || still.data.personId !== personId || still.data.companyId !== companyId || still.data.revokedAt !== undefined) return undefined;
  const row = await ctx.documentClient.send(new GetCommand({ TableName: ctx.signInTableName, Key: { pk: `DEVELOPER#${personId}`, sk: "META" }, ConsistentRead: true })) as { Item?: { displayName?: unknown } };
  const display = row.Item?.displayName;
  return typeof display === "string" && display.length > 0 && display.length <= 200 ? display : undefined;
}

/** The person's own verified address (only from a sign-in source that verifies addresses), for the hint only. */
async function verifiedAddressOf(ctx: SlackPersonLinkContext, personId: string): Promise<string | undefined> {
  const response = await ctx.documentClient.send(new GetCommand({
    TableName: ctx.signInTableName, Key: { pk: `DEVELOPER#${personId}`, sk: "META" }, ConsistentRead: true,
    ProjectionExpression: "#e, #r, #p, #i, #s", ExpressionAttributeNames: { "#e": "email", "#r": "revoked", "#p": "provider", "#i": "issuer", "#s": "subject" },
  })) as { Item?: Record<string, unknown> };
  return verifiedSignInAddress(response.Item, ctx.wiring.ownOidcIssuer);
}

const sameAddress = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/** The hint: whether the Slack account's email is the person's verified one. `unknown` whenever either side cannot be read, and always without the email scope. Never the address. */
export async function emailHint(ctx: SlackPersonLinkContext, personId: string, workspace: SlackWorkspaceFacts, profile: { email?: string } | undefined): Promise<EmailMatch> {
  if (!workspace.readsEmail || profile?.email === undefined) return "unknown";
  try {
    const mine = await verifiedAddressOf(ctx, personId);
    return mine === undefined ? "unknown" : sameAddress(mine, profile.email) ? "match" : "different";
  } catch { return "unknown"; }
}

// ---- the person's own links ----

/** The opaque id of one of a person's links: the website holds it, never the Slack user id. It is a hash of the person and the account, so only Code (which lists the person's own links) can say which account it is. */
export const slackLinkId = (personId: string, teamId: string, slackUserId: string): string => createHash("sha256").update(`slack-link\0${personId}\0${teamId}\0${slackUserId}`).digest("hex").slice(0, 32);

export interface OwnLink { linkId: string; teamId: string; workspaceName: string; slackUserMasked: string; slackDisplayName?: string; linkedAt: string }

export async function listOwnLinks(ctx: SlackPersonLinkContext, companyId: string, personId: string): Promise<OwnLink[]> {
  const links = (await listChannelLinks(linkDepsOf(ctx, companyId), personId)).filter((link) => link.actor.channel === SLACK_CHANNEL);
  const workspace = await workspaceFacts(ctx, companyId);
  return Promise.all(links.map(async (link) => {
    const profile = await ctx.wiring.slack.profile(companyId, link.actor.tenant, link.actor.userId);
    return {
      linkId: slackLinkId(personId, link.actor.tenant, link.actor.userId), teamId: link.actor.tenant, workspaceName: workspace?.teamId === link.actor.tenant ? workspace.name : FALLBACK_NAME, slackUserMasked: maskChannelUserId(link.actor.userId),
      ...(profile?.displayName === undefined ? {} : { slackDisplayName: profile.displayName }), linkedAt: link.linkedAt,
    };
  }));
}

/** Unlinks one of the person's own Slack accounts, named by its workspace and the opaque `linkId` their list gave. `false`: nothing to unlink (an id that is not one of THEIR links, whoever's account it is, reads the same). */
export async function unlinkOwn(ctx: SlackPersonLinkContext, companyId: string, personId: string, teamId: string, linkId: string): Promise<boolean> {
  const own = (await listChannelLinks(linkDepsOf(ctx, companyId), personId)).filter((link) => link.actor.channel === SLACK_CHANNEL);
  const found = own.find((link) => link.actor.tenant === teamId && slackLinkId(personId, link.actor.tenant, link.actor.userId) === linkId);
  if (found === undefined) return false;
  try { await removeChannelLink(linkDepsOf(ctx, companyId), found.actor, personId, { audit: { actor: personId, by: "self" } }); } catch (error) {
    if ((error as { code?: unknown } | null)?.code === "NOT_FOUND") return false;
    throw error;
  }
  ctx.wiring.log({ event: "slack.link_removed", by: "self", company: companyId, actor: personId });
  return true;
}

// ---- a pending link (the code Slack sent) ----

export interface PendingView { workspaceName: string; slackDisplayName?: string; slackUserMasked: string; companyName: string; expiresAt: string; emailMatch: EmailMatch }
type Pending = { ok: true; view: PendingView; actor: { channel: "slack"; tenant: string; userId: string }; codeKey: { pk: string; sk: string }; workspace: SlackWorkspaceFacts; slackDisplayName: string | undefined }
  | { ok: false; error: SlackLinkRefusal };
const refuse = (error: SlackLinkRefusal): { ok: false; error: SlackLinkRefusal } => ({ ok: false, error });

/** Who holds the account, and whether the person already holds another of that workspace: the refusal that applies, or none. */
async function holdingRefusal(ctx: SlackPersonLinkContext, companyId: string, personId: string, actor: { tenant: string; userId: string }): Promise<SlackLinkRefusal | undefined> {
  const deps = linkDepsOf(ctx, companyId);
  const holder = await linkedPerson(deps, { channel: SLACK_CHANNEL, tenant: actor.tenant, userId: actor.userId });
  if (holder !== undefined) return holder === personId ? "already_yours" : "linked_to_other";
  const own = (await listChannelLinks(deps, personId)).filter((link) => link.actor.channel === SLACK_CHANNEL && link.actor.tenant === actor.tenant);
  return own.length > 0 ? "already_have_other" : undefined;
}

/**
 * The checks a preview and a confirmation share, in this order: the code is the company's (else another company's, or expired); its workspace is this company's and still connected; the account is not already held;
 * the person holds no other account of the workspace. The person is a live member of `companyId` (the route's read); a person with no company is `no_company` before this.
 */
export async function inspectPending(ctx: SlackPersonLinkContext, companyId: string | undefined, personId: string, code: string): Promise<Pending> {
  if (companyId === undefined) return refuse("no_company");
  const deps = linkDepsOf(ctx, companyId);
  const found = await previewChannelLinkCode(deps, code);
  if (found === undefined) {
    const home = await slackLinkCodeHome(ctx.wiring.store, code, Math.floor(ctx.now() / 1000));
    return refuse(home !== undefined && home !== companyId ? "wrong_company" : "expired_or_used");
  }
  if (found.channel !== SLACK_CHANNEL) return refuse("expired_or_used");
  let teamCompany: string | undefined;
  try { teamCompany = await ctx.wiring.workspaces.requireCompany(found.tenant); } catch { teamCompany = undefined; }
  const workspace = await workspaceFacts(ctx, companyId);
  if (teamCompany !== companyId || workspace === undefined || workspace.teamId !== found.tenant || !workspace.connected) return refuse(teamCompany !== undefined && teamCompany !== companyId ? "wrong_company" : "workspace_removed");
  const held = await holdingRefusal(ctx, companyId, personId, found);
  if (held !== undefined) return refuse(held);
  const profile = await ctx.wiring.slack.profile(companyId, found.tenant, found.userId);
  const companyName = (await companyRecordName(ctx, companyId).catch(() => null)) ?? "your company";
  const emailMatch = await emailHint(ctx, personId, workspace, profile);
  return { ok: true, actor: { channel: SLACK_CHANNEL, tenant: found.tenant, userId: found.userId }, codeKey: found.codeKey, workspace, slackDisplayName: profile?.displayName,
    view: { workspaceName: workspace.name, ...(profile?.displayName === undefined ? {} : { slackDisplayName: profile.displayName }), slackUserMasked: found.maskedUserId, companyName, expiresAt: new Date(found.expiresAt * 1000).toISOString(), emailMatch } };
}

/** Slack's own escaping of text that is not markup. */
const slackText = (value: string): string => value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");

/** The safety message after any successful link (owner decision 4): who it was linked to, and how to undo it. The unlink address is the web app's Account page; without the app's origin the words say where. */
export function safetyWords(name: string, webAppOrigin: string | undefined): string {
  const undo = webAppOrigin === undefined ? "Unlink it under Account in Rovara, or ask a company owner or admin to remove it." : `<${webAppOrigin}/app/account|Unlink it in Rovara>`;
  return `Your Slack account was just linked to ${slackText(name)} in Rovara. Not you? ${undo}`;
}

/** The message to the Slack user who was just linked: best effort (a failure is logged, never undoes the link). */
export async function sendSafetyMessage(ctx: SlackPersonLinkContext, companyId: string, personId: string, actor: { tenant: string; userId: string }): Promise<boolean> {
  let name: string | undefined;
  try { name = await liveMemberName(ctx, companyId, personId); } catch { name = undefined; }
  const sent = await ctx.wiring.slack.directMessage(companyId, actor.tenant, actor.userId, safetyWords(name ?? "a Rovara account", ctx.wiring.webAppOrigin));
  if (!sent) ctx.wiring.log({ event: "slack.link_safety_message_failed", company: companyId, actor: personId });
  return sent;
}

export type ConfirmOutcome = { ok: true; workspaceName: string; slackDisplayName?: string } | { ok: false; error: SlackLinkRefusal };

export async function confirmPending(ctx: SlackPersonLinkContext, companyId: string | undefined, personId: string, code: string): Promise<ConfirmOutcome> {
  const pending = await inspectPending(ctx, companyId, personId, code);
  if (!pending.ok) return pending;
  const company = companyId!;
  const outcome = await linkChatAccount(linkDepsOf(ctx, company), personId, pending.actor, { codeKey: pending.codeKey, audit: { actor: personId, by: "self" } });
  if (outcome.state === "expired") return refuse("expired_or_used");
  if (outcome.state !== "linked") return refuse(outcome.state);
  ctx.wiring.log({ event: "slack.linked", by: "self", company, actor: personId });
  await sendSafetyMessage(ctx, company, personId, pending.actor);
  return { ok: true, workspaceName: pending.workspace.name, ...(pending.slackDisplayName === undefined ? {} : { slackDisplayName: pending.slackDisplayName }) };
}

/**
 * The old API-host link page's confirmation (`/review/link/<code>`, served while the web app's origin is unset, so every notice still points there): the same checks, audit row and safety message as the app's
 * confirmation, never a bare redeem that links with neither. Undefined: no live Slack code of the person's company (expired, used, unknown, or a person in no company), so the caller may try the install's adapter codes.
 * Throws the page's own codes: `NOT_FOUND` (a code of another company, or of a workspace no longer connected: nothing else may link it), `CHANGE_STALE` (the account is another person's, or the person holds another
 * account of the workspace). Already this person's reads as linked, as before.
 */
export async function confirmForOldPage(ctx: SlackPersonLinkContext, companyId: string | undefined, personId: string, code: string): Promise<{ actor: { channel: string } } | undefined> {
  const done = await confirmPending(ctx, companyId, personId, code);
  if (done.ok || done.error === "already_yours") return { actor: { channel: SLACK_CHANNEL } };
  if (done.error === "expired_or_used" || done.error === "no_company") return undefined;
  if (done.error === "linked_to_other" || done.error === "already_have_other") throw agentXError("CHANGE_STALE", "That account is already linked.");
  throw agentXError("NOT_FOUND", "This link has expired or was already used.");
}

// ---- Connected sign-ins: the Slack sign-in finished ----

/** What Connected sign-ins' Slack finish did for the Slack side of the person: the company's channel link. */
export type SignInLinkState = "linked" | "already_yours" | "linked_to_other" | "already_have_other" | "not_company_workspace" | "unavailable";

/**
 * After Connected sign-ins' Slack finish SUCCEEDED (the sign-in write is committed; this is a second, separate write): the same Slack account becomes the person's company CHANNEL_LINK, so a Slack message from it is
 * recognised. Only when the Slack team is this company's connected workspace; idempotent; another person's link is never overridden (`linked_to_other`); the audit row says `sign_in`. A failure here never undoes the sign-in link.
 */
export async function afterSlackSignIn(ctx: SlackPersonLinkContext, companyId: string, personId: string, account: { userId: string; teamId?: string | undefined }): Promise<SignInLinkState> {
  try {
    const workspace = await workspaceFacts(ctx, companyId);
    // The team the sign-in PROVED: its own, or (an identity of the install's workspace, which names none) the install's. Never the company's workspace assumed for an identity that names no team.
    const team = account.teamId ?? ctx.wiring.signInTeamId;
    if (workspace === undefined || !workspace.connected || team === undefined || team !== workspace.teamId) return "not_company_workspace";
    if (await ctx.wiring.workspaces.requireCompany(workspace.teamId).catch(() => undefined) !== companyId) return "not_company_workspace";
    if (!SlackUserIdSchema.safeParse(account.userId).success) return "unavailable";
    const outcome = await linkChatAccount(linkDepsOf(ctx, companyId), personId, { channel: SLACK_CHANNEL, tenant: workspace.teamId, userId: account.userId }, { audit: { actor: personId, by: "sign_in" } });
    if (outcome.state === "expired") return "unavailable";
    if (outcome.state === "linked") {
      ctx.wiring.log({ event: "slack.linked", by: "sign_in", company: companyId, actor: personId });
      await sendSafetyMessage(ctx, companyId, personId, { tenant: workspace.teamId, userId: account.userId });
    }
    return outcome.state;
  } catch (error) {
    ctx.wiring.log({ event: "slack.link_after_sign_in_failed", company: companyId, actor: personId, error: error instanceof Error ? error.name : "unknown" });
    return "unavailable";
  }
}

// ---- the admin's side ----

export interface PersonLinkRow { personId: string; name: string; slackUserMasked: string; slackDisplayName?: string; linkedAt: string }
/** At most this many people get a Slack name read (one `users.info` each); the rest are listed without one. */
const NAMES_MAX = 50;
const FORMER_MEMBER = "Former member";

/** Who linked a Slack account in this company: its workspace's links (also while the workspace is disconnected, so an admin can still remove them). */
export async function listPeople(ctx: SlackPersonLinkContext, companyId: string): Promise<PersonLinkRow[]> {
  const workspace = await workspaceFacts(ctx, companyId);
  if (workspace === undefined) return [];
  const rows = await queryAll(ctx.wiring.store, { pk: orgScoped(OrgIdSchema.parse(companyId), `CHANNEL_LINK#${SLACK_CHANNEL}/${workspace.teamId}`) });
  const links: ChannelLink[] = rows.flatMap((row) => {
    const parsed = ChannelLinkSchema.safeParse(Object.fromEntries(Object.entries(row).filter(([field]) => !["pk", "sk", "entityType"].includes(field))));
    return parsed.success && parsed.data.actor.channel === SLACK_CHANNEL && parsed.data.actor.tenant === workspace.teamId ? [parsed.data] : [];
  });
  return Promise.all(links.map(async (link, index) => {
    const name = await liveMemberName(ctx, companyId, link.developerId).catch(() => undefined);
    const profile = index < NAMES_MAX ? await ctx.wiring.slack.profile(companyId, link.actor.tenant, link.actor.userId) : undefined;
    return { personId: link.developerId, name: name ?? FORMER_MEMBER, slackUserMasked: maskChannelUserId(link.actor.userId), ...(profile?.displayName === undefined ? {} : { slackDisplayName: profile.displayName }), linkedAt: link.linkedAt };
  }));
}

/** An owner's or admin's removal of one person's Slack links (audited, naming the admin). `false`: the person had none. */
export async function removePerson(ctx: SlackPersonLinkContext, companyId: string, adminId: string, personId: string): Promise<boolean> {
  const deps = linkDepsOf(ctx, companyId);
  const links = (await listChannelLinks(deps, personId)).filter((link) => link.actor.channel === SLACK_CHANNEL);
  let removed = false;
  for (const link of links) {
    try { await removeChannelLink(deps, link.actor, personId, { audit: { actor: adminId, by: "admin" } }); removed = true; } catch (error) {
      if ((error as { code?: unknown } | null)?.code !== "NOT_FOUND") throw error;
    }
  }
  if (removed) ctx.wiring.log({ event: "slack.link_removed", by: "admin", company: companyId, actor: adminId, person: personId });
  return removed;
}

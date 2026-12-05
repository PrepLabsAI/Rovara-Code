// Guided onboarding PR 4: the Slack app's side of Add to Slack, run in the sign-in Lambda (DeveloperIdentity), the one Code function that holds the Slack app's client
// secret (agentx/<env>/slack; the broker never reads it, R2). The broker's routes (slack-company-install.ts) decide everything about companies; this side only talks to
// slack.com and to the per-company token store, by one direct invoke kind, "slack-install":
//   client-id                         -> the app's client id (not a secret)
//   exchange { code, redirectUri }    -> oauth.v2.access, checked (the bot token comes back to the broker in memory, for it to store or revoke after its binding check)
//   revoke { botToken }               -> auth.revoke
//   store { companyId, teamId, botToken } / revoke-stored { companyId, teamId } / drop { companyId, teamId } -> the token store's writer
// Guided onboarding PR 5 (slack-channel-link.ts): the company's own stored bot token, for its own workspace only (the broker names the company and team from the binding):
//   channels { companyId, teamId, cursor? }    -> conversations.list: pages until about 50 channels or the list ends (at most 10 calls); public channels and the private ones the bot is in; shared channels are listed too, marked
//   channel { companyId, teamId, channelId }   -> conversations.info: found or not (a private channel the bot is not in is "not found" to a bot token)
//   join { companyId, teamId, channelId }      -> conversations.join (public channels)
// Nothing here logs an invoke's payload or Slack's answer.
import { CreateSecretCommand, GetSecretValueCommand, PutSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { z } from "zod";
import { OrgIdSchema, SlackChannelIdSchema, SlackUserIdSchema } from "@agentx/contracts";
import { slackWorkspaceTeam } from "./slack-workspace-binding.js";
import { slackWebFetch } from "./slack-web.js";

const TIMEOUT_MS = 8_000;
const TeamName = z.string().min(1).max(200);
const validToken = (value: unknown): value is string => typeof value === "string" && value.length <= 4096 && /^xoxb-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/.test(value);

/** What Slack's oauth.v2.access answered, already checked (https://docs.slack.dev/reference/methods/oauth.v2.access). */
export interface SlackInstallGrant { teamId: string; teamName?: string; botToken: string; botUserId: string; installerSlackUserId: string;
  /** The bot scopes Slack says the workspace granted (the `scope` field of the same answer; names only, never a token). Absent when Slack's answer named none. */
  scopes?: readonly string[] }
export type SlackExchange = { kind: "granted"; grant: SlackInstallGrant } | { kind: "enterprise"; botToken?: string } | { kind: "refused" };

export interface SlackInstallSecrets {
  /** Writes the company's bot token at agentx/<env>/slack-workspaces/<company>/<team> (creates it, or puts a new value). */
  putToken(companyId: string, teamId: string, botToken: string): Promise<void>;
  /** The stored bot token, or undefined (none, or dropped). A failed read throws. */
  readToken(companyId: string, teamId: string): Promise<string | undefined>;
  /** Overwrites the stored token with a value that holds none (the token store then finds none). Missing is fine. */
  dropToken(companyId: string, teamId: string): Promise<void>;
}

const SCOPES_MAX = 100;
const scopeName = (value: string): boolean => /^[a-z][a-z0-9_.:]{0,63}$/.test(value);
/** The granted scopes from oauth.v2.access's comma-separated `scope`: each a plain scope name, no repeat, at most a hundred; anything else in the field is dropped. Absent when none are named. */
export function grantedScopesOf(scope: unknown): string[] | undefined {
  if (typeof scope !== "string" || scope.length > 4096) return undefined;
  const names = [...new Set(scope.split(",").map((name) => name.trim()).filter(scopeName))].slice(0, SCOPES_MAX).sort();
  return names.length === 0 ? undefined : names;
}

/** RFC 6749 2.3.1: client id and secret form-encoded inside the Basic header (Slack recommends Basic for oauth.v2.access). */
const formEncode = (value: string): string => new URLSearchParams([["v", value]]).toString().slice(2);

/** oauth.v2.access, checked. Any shape but a bot grant for one workspace (or an Enterprise Grid org install) is "refused". Never logs or echoes the answer. */
export async function exchangeSlackInstallCode(fetchFn: typeof fetch, client: { clientId: string; clientSecret: string }, code: string, redirectUri: string): Promise<SlackExchange> {
  let answer: unknown;
  try {
    const response = await fetchFn("https://slack.com/api/oauth.v2.access", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${Buffer.from(`${formEncode(client.clientId)}:${formEncode(client.clientSecret)}`).toString("base64")}` },
      body: new URLSearchParams({ code, redirect_uri: redirectUri }).toString(),
    });
    if (!response.ok) return { kind: "refused" };
    const text = await response.text();
    if (text.length > 65_536) return { kind: "refused" };
    answer = JSON.parse(text) as unknown;
  } catch { return { kind: "refused" }; }
  if (answer === null || typeof answer !== "object" || Array.isArray(answer)) return { kind: "refused" };
  const value = answer as { ok?: unknown; token_type?: unknown; access_token?: unknown; bot_user_id?: unknown; is_enterprise_install?: unknown; team?: unknown; authed_user?: unknown; scope?: unknown };
  if (value.ok !== true) return { kind: "refused" };
  const token = validToken(value.access_token) && value.token_type === "bot" ? value.access_token : undefined;
  if (value.is_enterprise_install === true) return token === undefined ? { kind: "enterprise" } : { kind: "enterprise", botToken: token };
  if (value.is_enterprise_install !== false && value.is_enterprise_install !== undefined) return { kind: "refused" };
  const team = (value.team ?? {}) as { id?: unknown; name?: unknown };
  const installer = (value.authed_user ?? {}) as { id?: unknown };
  const botUser = SlackUserIdSchema.safeParse(value.bot_user_id);
  const installerId = SlackUserIdSchema.safeParse(installer.id);
  if (token === undefined || !botUser.success || !installerId.success) return { kind: "refused" };
  // Team ids only, as today (slackWorkspaceTeam): an Enterprise Grid org (E...) is not a workspace.
  if (!slackWorkspaceTeam(team.id)) return { kind: "enterprise", botToken: token };
  const name = typeof team.name === "string" ? TeamName.safeParse([...team.name].filter((char) => char.charCodeAt(0) > 31 && char.charCodeAt(0) !== 127).join("").trim()) : undefined;
  return { kind: "granted", grant: { teamId: team.id, ...(name?.success === true ? { teamName: name.data } : {}), botToken: token, botUserId: botUser.data, installerSlackUserId: installerId.data, ...scopesField(value.scope) } };
}

/** The grant's `scopes`, or nothing when the field names none. */
function scopesField(scope: unknown): { scopes?: string[] } {
  const scopes = grantedScopesOf(scope);
  return scopes === undefined ? {} : { scopes };
}

/** auth.revoke through the broker's Slack Web API transport (slack-web.ts). Best effort: true when Slack says it is revoked (or was already). */
export async function revokeSlackToken(fetchFn: typeof fetch, token: string): Promise<boolean> {
  try {
    const response = await slackWebFetch("auth.revoke", token, { signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "error" }, fetchFn);
    const answer = await response.json() as { ok?: unknown; revoked?: unknown; error?: unknown };
    return (answer.ok === true && answer.revoked === true) || answer.error === "token_revoked" || answer.error === "invalid_auth" || answer.error === "account_inactive";
  } catch { return false; }
}


// ---- The token store's writer (the reader is slack-workspace-tokens.ts) -----------------------------------------------------------------------------------------

/** The secret name the token store reads (slack-workspace-tokens.ts): company and team checked, never from a caller's text. */
export function slackWorkspaceSecretName(environment: string, companyId: string, teamId: string): string {
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(environment) || !OrgIdSchema.safeParse(companyId).success || !slackWorkspaceTeam(teamId)) throw new Error("secret name");
  return `agentx/${environment}/slack-workspaces/${companyId}/${teamId}`;
}
/** What a dropped token leaves behind: a value with no botToken, which the token store reads as "none". */
export const DROPPED_TOKEN_VALUE = JSON.stringify({ removed: true });

export function slackInstallSecretsFromSecretsManager(client: { send(command: unknown): Promise<unknown> }, environment: string): SlackInstallSecrets {
  const named = (error: unknown, name: string) => error instanceof Error && error.name === name;
  return {
    async putToken(companyId, teamId, botToken) {
      if (!validToken(botToken)) throw new Error("token");
      const name = slackWorkspaceSecretName(environment, companyId, teamId);
      const value = JSON.stringify({ botToken });
      try { await client.send(new CreateSecretCommand({ Name: name, SecretString: value, Description: "Rovara bot token for one company's Slack workspace (Add to Slack)" })); }
      catch (error) {
        if (!named(error, "ResourceExistsException")) throw error;
        await client.send(new PutSecretValueCommand({ SecretId: name, SecretString: value }));
      }
    },
    async readToken(companyId, teamId) {
      try {
        const answer = await client.send(new GetSecretValueCommand({ SecretId: slackWorkspaceSecretName(environment, companyId, teamId) })) as { SecretString?: unknown };
        if (typeof answer.SecretString !== "string" || answer.SecretString.length > 8192) return undefined;
        const token = (JSON.parse(answer.SecretString) as { botToken?: unknown } | null)?.botToken;
        return validToken(token) ? token : undefined;
      } catch (error) {
        if (named(error, "ResourceNotFoundException")) return undefined;
        throw error;
      }
    },
    async dropToken(companyId, teamId) {
      try { await client.send(new PutSecretValueCommand({ SecretId: slackWorkspaceSecretName(environment, companyId, teamId), SecretString: DROPPED_TOKEN_VALUE })); }
      catch (error) { if (!named(error, "ResourceNotFoundException")) throw error; }
    },
  };
}

// ---- Guided onboarding PR 5: the company's channels, with the company's own token -----------------------------------------------------------------------------------

/** One channel as the picker and the link check see it. A shared channel (Slack Connect, org-shared) has another organization's people in it: it is offered marked `isShared`, and linked only with a company owner or admin's confirm (slack-channel-link.ts). */
export interface SlackChannelView { id: string; name: string; isPrivate: boolean; isMember: boolean; isArchived: boolean; isShared: boolean }
/** A channel's name as Slack gives it (lowercase letters, digits, hyphens, underscores, periods; international letters pass), 1 to 80 characters. */
export const SlackChannelNameSchema = z.string().min(1).max(80).regex(/^[\p{L}\p{N}_.-]+$/u);
const ChannelName = SlackChannelNameSchema;
const Cursor = z.string().min(1).max(512).regex(/^[A-Za-z0-9=+/_-]+$/);
/** The most channels one picker page carries (Slack's own page limit for conversations.list is 1000; it recommends at most 200). */
export const SLACK_CHANNEL_PAGE_MAX = 200;
/** The picker asks Slack for pages until it holds at least this many channels (after the filters), or the list ends. */
export const SLACK_PICKER_TARGET = 50;
/** The most Slack calls one picker request makes (a retry after a rate limit counts as a call). */
export const SLACK_PICKER_MAX_CALLS = 10;
/** The most time one picker request spends on Slack, waits included (the sign-in Lambda's own timeout is 15 s). */
export const SLACK_PICKER_BUDGET_MS = 11_000;
/** The most channels one picker answer carries: the last page may bring a full page past the target. */
export const SLACK_PICKER_ANSWER_MAX = SLACK_PICKER_TARGET - 1 + SLACK_CHANNEL_PAGE_MAX;

/** A conversations.* channel object, checked. Undefined for anything that is not one channel of `teamId` (an IM, a group DM, an unreadable shape). */
function channelOf(value: unknown, teamId: string): SlackChannelView | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const channel = value as Record<string, unknown>;
  const id = SlackChannelIdSchema.safeParse(channel.id);
  const name = ChannelName.safeParse(channel.name);
  if (!id.success || !name.success || channel.is_im === true || channel.is_mpim === true || (channel.is_channel !== true && channel.is_group !== true && channel.is_private !== true)) return undefined;
  // A channel seen from another workspace's context is shared, whatever its flags say.
  const otherContext = channel.context_team_id !== undefined && channel.context_team_id !== teamId;
  return {
    id: id.data, name: name.data, isPrivate: channel.is_private === true, isMember: channel.is_member === true, isArchived: channel.is_archived === true,
    isShared: channel.is_ext_shared === true || channel.is_shared === true || channel.is_org_shared === true || channel.is_pending_ext_shared === true || otherContext,
  };
}

async function slackReadAnswer(fetchFn: typeof fetch, token: string, method: string, query: Record<string, string>, timeoutMs = TIMEOUT_MS): Promise<{ status: number; retryAfter: string | null; answer: Record<string, unknown> | undefined }> {
  const response = await slackWebFetch(method, token, { query, signal: AbortSignal.timeout(timeoutMs), redirect: "error" }, fetchFn);
  const retryAfter = response.headers.get("retry-after");
  // A rate limit (HTTP 429) is judged by its status and Retry-After; its body is not needed.
  if (response.status === 429) return { status: 429, retryAfter, answer: undefined };
  const text = await response.text();
  if (text.length > 2_000_000) throw new Error("too large");
  const answer = JSON.parse(text) as unknown;
  if (answer === null || typeof answer !== "object" || Array.isArray(answer)) throw new Error("shape");
  return { status: response.status, retryAfter, answer: answer as Record<string, unknown> };
}

async function slackRead(fetchFn: typeof fetch, token: string, method: string, query: Record<string, string>): Promise<Record<string, unknown>> {
  const { answer } = await slackReadAnswer(fetchFn, token, method, query);
  if (answer === undefined) throw new Error("rate limited");
  return answer;
}

/** Slack's Retry-After (whole seconds) in milliseconds; 1 s when it is missing or not a positive number. */
function retryAfterMs(value: string | null): number {
  const seconds = value !== null && /^[0-9]{1,6}$/u.test(value.trim()) ? Number(value.trim()) : 0;
  return (seconds > 0 ? seconds : 1) * 1000;
}

/** Test seams of the picker: the clock, and how it waits. */
export interface SlackListOptions { now?: () => number; sleep?: (ms: number) => Promise<void> }

/** The channels of one conversations.list answer the picker shows: of this team, not archived, and (when private) with the bot in them. Anything but a well-formed answer throws. */
function visibleChannels(answer: Record<string, unknown>, teamId: string): { channels: SlackChannelView[]; next: string | undefined } {
  if (answer.ok !== true || !Array.isArray(answer.channels) || answer.channels.length > SLACK_CHANNEL_PAGE_MAX) throw new Error("list");
  const channels = answer.channels.map((value) => channelOf(value, teamId)).filter((channel): channel is SlackChannelView => channel !== undefined)
    .filter((channel) => !channel.isArchived && (!channel.isPrivate || channel.isMember));
  const next = Cursor.safeParse((answer.response_metadata as { next_cursor?: unknown } | undefined)?.next_cursor);
  return { channels, next: next.success ? next.data : undefined };
}

interface ListRun { calls: number; deadline: number; now: () => number; sleep: (ms: number) => Promise<void> }

/** One page of conversations.list, filtered; a 429 is waited out as Retry-After says while the budget lasts. Undefined when the budget or the call cap ends first. */
async function listPage(fetchFn: typeof fetch, token: string, teamId: string, cursor: string | undefined, run: ListRun): Promise<{ channels: SlackChannelView[]; next: string | undefined } | undefined> {
  while (run.calls < SLACK_PICKER_MAX_CALLS && run.deadline > run.now()) {
    run.calls += 1;
    const query = { types: "public_channel,private_channel", exclude_archived: "true", limit: String(SLACK_CHANNEL_PAGE_MAX), ...(cursor === undefined ? {} : { cursor }) };
    const { retryAfter, answer } = await slackReadAnswer(fetchFn, token, "conversations.list", query, Math.min(TIMEOUT_MS, run.deadline - run.now()));
    if (answer !== undefined) return visibleChannels(answer, teamId);
    // Rate limited. Never wait past the budget: the caller returns what it has (or fails when it has nothing).
    const wait = retryAfterMs(retryAfter);
    if (run.now() + wait >= run.deadline) return undefined;
    await run.sleep(wait);
  }
  return undefined;
}

const withCursor = (channels: SlackChannelView[], at: string | undefined) => ({ channels, ...(at === undefined ? {} : { nextCursor: at }) });
const sleepFor = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/**
 * conversations.list for the picker (https://docs.slack.dev/reference/methods/conversations.list): the bot sees public channels and the private ones it is in. Pages are read until
 * the answer holds SLACK_PICKER_TARGET channels after the filters, or Slack's list ends. `nextCursor` is where "More channels" continues. At most SLACK_PICKER_MAX_CALLS calls and
 * SLACK_PICKER_BUDGET_MS in all; a rate limit is waited out as Retry-After says, and when that no longer fits, what was read so far is returned (an error when no page was).
 */
export async function listSlackChannels(fetchFn: typeof fetch, token: string, teamId: string, cursor: string | undefined, options: SlackListOptions = {}): Promise<{ channels: SlackChannelView[]; nextCursor?: string }> {
  const now = options.now ?? Date.now;
  const run: ListRun = { calls: 0, deadline: now() + SLACK_PICKER_BUDGET_MS, now, sleep: options.sleep ?? sleepFor };
  const channels: SlackChannelView[] = [];
  let at = cursor; let read = 0;
  for (;;) {
    const page = await listPage(fetchFn, token, teamId, at, run);
    // Out of calls or time: what is held is the answer, continuing from the page not read. Not one page read is a failure.
    if (page === undefined && read === 0) throw new Error("list");
    if (page !== undefined) { read += 1; channels.push(...page.channels); at = page.next; }
    if (page === undefined || at === undefined || channels.length >= SLACK_PICKER_TARGET) return withCursor(channels, at);
  }
}

/** conversations.info: the channel as the company's bot sees it, or "not_found" (another workspace's channel, or a private one the bot is not in). Anything else throws. */
export async function readSlackChannel(fetchFn: typeof fetch, token: string, teamId: string, channelId: string): Promise<SlackChannelView | "not_found"> {
  const answer = await slackRead(fetchFn, token, "conversations.info", { channel: channelId });
  if (answer.ok !== true) {
    if (answer.error === "channel_not_found") return "not_found";
    throw new Error("info");
  }
  const channel = channelOf(answer.channel, teamId);
  if (channel === undefined || channel.id !== channelId) throw new Error("info");
  return channel;
}

/** conversations.join (public channels only; https://docs.slack.dev/reference/methods/conversations.join). True when the bot is in the channel afterwards. */
export async function joinSlackChannel(fetchFn: typeof fetch, token: string, channelId: string): Promise<boolean> {
  try {
    const response = await slackWebFetch("conversations.join", token, { body: { channel: channelId }, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "error" }, fetchFn);
    const answer = await response.json() as { ok?: unknown };
    return answer.ok === true;
  } catch { return false; }
}

// ---- The invoke ---------------------------------------------------------------------------------------------------------------------------------------------------

const Team = z.string().max(32).refine(slackWorkspaceTeam);
const Token = z.string().refine(validToken);
export const SlackInstallRequestSchema = z.discriminatedUnion("op", [
  z.object({ kind: z.literal("slack-install"), op: z.literal("client-id") }).strict(),
  z.object({ kind: z.literal("slack-install"), op: z.literal("exchange"), code: z.string().regex(/^[A-Za-z0-9._-]{1,256}$/), redirectUri: z.string().url().max(512) }).strict(),
  z.object({ kind: z.literal("slack-install"), op: z.literal("revoke"), botToken: Token }).strict(),
  z.object({ kind: z.literal("slack-install"), op: z.literal("store"), companyId: OrgIdSchema, teamId: Team, botToken: Token }).strict(),
  z.object({ kind: z.literal("slack-install"), op: z.literal("revoke-stored"), companyId: OrgIdSchema, teamId: Team }).strict(),
  z.object({ kind: z.literal("slack-install"), op: z.literal("drop"), companyId: OrgIdSchema, teamId: Team }).strict(),
  z.object({ kind: z.literal("slack-install"), op: z.literal("channels"), companyId: OrgIdSchema, teamId: Team, cursor: Cursor.optional() }).strict(),
  z.object({ kind: z.literal("slack-install"), op: z.literal("channel"), companyId: OrgIdSchema, teamId: Team, channelId: SlackChannelIdSchema }).strict(),
  z.object({ kind: z.literal("slack-install"), op: z.literal("join"), companyId: OrgIdSchema, teamId: Team, channelId: SlackChannelIdSchema }).strict(),
]);
export type SlackInstallRequest = z.infer<typeof SlackInstallRequestSchema>;

export interface SlackInstallIdentityDependencies {
  /** The Slack app's client id and secret (the sign-in Lambda's Slack secret); undefined while they are not stored. */
  appClient(): Promise<{ clientId?: string | undefined; clientSecret?: string | undefined }>;
  secrets: SlackInstallSecrets;
  fetch: typeof fetch;
}

const clientOf = async (deps: SlackInstallIdentityDependencies) => {
  const { clientId, clientSecret } = await deps.appClient();
  return typeof clientId === "string" && /^[0-9]{1,24}\.[0-9]{1,24}$/.test(clientId) && typeof clientSecret === "string" && /^[A-Za-z0-9]{16,128}$/.test(clientSecret)
    ? { clientId, clientSecret } : undefined;
};

/** The sign-in Lambda's answer to one "slack-install" invoke. A malformed request is refused before anything is called. */
export async function handleSlackInstallRequest(deps: SlackInstallIdentityDependencies, event: unknown): Promise<Record<string, unknown>> {
  const parsed = SlackInstallRequestSchema.safeParse(event);
  if (!parsed.success) return { ok: false, error: "invalid_request" };
  const request = parsed.data;
  try {
    switch (request.op) {
      case "client-id": { const client = await clientOf(deps); return client === undefined ? { ok: false, error: "not_set_up" } : { ok: true, clientId: client.clientId }; }
      case "exchange": {
        const client = await clientOf(deps);
        if (client === undefined) return { ok: false, error: "not_set_up" };
        return { ok: true, exchange: await exchangeSlackInstallCode(deps.fetch, client, request.code, request.redirectUri) };
      }
      case "revoke": return { ok: true, revoked: await revokeSlackToken(deps.fetch, request.botToken) };
      case "store": await deps.secrets.putToken(request.companyId, request.teamId, request.botToken); return { ok: true };
      case "revoke-stored": {
        const token = await deps.secrets.readToken(request.companyId, request.teamId);
        if (token !== undefined && !await revokeSlackToken(deps.fetch, token)) return { ok: false, error: "failed" };
        await deps.secrets.dropToken(request.companyId, request.teamId);
        return { ok: true };
      }
      case "drop": await deps.secrets.dropToken(request.companyId, request.teamId); return { ok: true };
      case "channels": case "channel": case "join": {
        // Only this company's own token for this team: the name is built from both (slackWorkspaceSecretName). None stored (or dropped): nothing is asked of Slack.
        const token = await deps.secrets.readToken(request.companyId, request.teamId);
        if (token === undefined) return { ok: false, error: "no_token" };
        if (request.op === "channels") return { ok: true, ...await listSlackChannels(deps.fetch, token, request.teamId, request.cursor) };
        if (request.op === "channel") { const channel = await readSlackChannel(deps.fetch, token, request.teamId, request.channelId); return channel === "not_found" ? { ok: true, found: false } : { ok: true, found: true, channel }; }
        return { ok: true, joined: await joinSlackChannel(deps.fetch, token, request.channelId) };
      }
    }
  } catch { return { ok: false, error: "failed" }; }
}

const ChannelReply = z.object({ id: SlackChannelIdSchema, name: ChannelName, isPrivate: z.boolean(), isMember: z.boolean(), isArchived: z.boolean(), isShared: z.boolean() }).strict();
const ChannelsReply = z.object({ ok: z.literal(true), channels: z.array(ChannelReply).max(SLACK_PICKER_ANSWER_MAX), nextCursor: Cursor.optional() }).strict();
const ChannelInfoReply = z.union([z.object({ ok: z.literal(true), found: z.literal(false) }).strict(), z.object({ ok: z.literal(true), found: z.literal(true), channel: ChannelReply }).strict()]);
/** What the broker's channel calls answer when the company has no stored token (operator-bound, uninstalled, or dropped). */
export class SlackNoToken extends Error { constructor() { super("no token"); this.name = "SlackNoToken"; } }

const ExchangeReply = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("granted"), grant: z.object({ teamId: Team, teamName: TeamName.optional(), botToken: Token, botUserId: SlackUserIdSchema, installerSlackUserId: SlackUserIdSchema, scopes: z.array(z.string().refine(scopeName)).max(SCOPES_MAX).optional() }).strict() }).strict(),
  z.object({ kind: z.literal("enterprise"), botToken: Token.optional() }).strict(),
  z.object({ kind: z.literal("refused") }).strict(),
]);

/** The broker's half: the Slack side through the sign-in Lambda (the broker already invokes it). Every reply is checked again; anything else throws. */
export function slackInstallThroughLambda(invoke: (payload: Uint8Array) => Promise<{ FunctionError?: string | undefined; Payload?: Uint8Array | undefined }>) {
  const call = async (request: SlackInstallRequest): Promise<Record<string, unknown>> => {
    const response = await invoke(Buffer.from(JSON.stringify(request)));
    if (response.FunctionError !== undefined || response.Payload === undefined) throw new Error("slack install invoke failed");
    const reply = JSON.parse(Buffer.from(response.Payload).toString("utf8")) as unknown;
    if (reply === null || typeof reply !== "object" || Array.isArray(reply)) throw new Error("slack install invoke failed");
    return reply as Record<string, unknown>;
  };
  const done = async (request: SlackInstallRequest) => { if ((await call(request)).ok !== true) throw new Error("slack install failed"); };
  return {
    async clientId() { const reply = await call({ kind: "slack-install", op: "client-id" }); return reply.ok === true && typeof reply.clientId === "string" ? reply.clientId : undefined; },
    async exchange(code: string, redirectUri: string): Promise<SlackExchange | "not_set_up"> {
      const reply = await call({ kind: "slack-install", op: "exchange", code, redirectUri });
      if (reply.ok === false && reply.error === "not_set_up") return "not_set_up";
      if (reply.ok !== true) throw new Error("slack install failed");
      return ExchangeReply.parse(reply.exchange) as SlackExchange;
    },
    async revoke(botToken: string) { const reply = await call({ kind: "slack-install", op: "revoke", botToken }); return reply.ok === true && reply.revoked === true; },
    store: (companyId: string, teamId: string, botToken: string) => done({ kind: "slack-install", op: "store", companyId, teamId, botToken }),
    revokeStored: (companyId: string, teamId: string) => done({ kind: "slack-install", op: "revoke-stored", companyId, teamId }),
    drop: (companyId: string, teamId: string) => done({ kind: "slack-install", op: "drop", companyId, teamId }),
    // Guided onboarding PR 5. SlackNoToken when the company has no stored token; any other failure throws.
    async channels(companyId: string, teamId: string, cursor?: string): Promise<{ channels: SlackChannelView[]; nextCursor?: string }> {
      const reply = await call({ kind: "slack-install", op: "channels", companyId, teamId, ...(cursor === undefined ? {} : { cursor }) });
      if (reply.ok === false && reply.error === "no_token") throw new SlackNoToken();
      const { channels, nextCursor } = ChannelsReply.parse(reply);
      return { channels, ...(nextCursor === undefined ? {} : { nextCursor }) };
    },
    async channel(companyId: string, teamId: string, channelId: string): Promise<SlackChannelView | "not_found"> {
      const reply = await call({ kind: "slack-install", op: "channel", companyId, teamId, channelId });
      if (reply.ok === false && reply.error === "no_token") throw new SlackNoToken();
      const parsed = ChannelInfoReply.parse(reply);
      return parsed.found ? parsed.channel : "not_found";
    },
    async join(companyId: string, teamId: string, channelId: string): Promise<boolean> {
      const reply = await call({ kind: "slack-install", op: "join", companyId, teamId, channelId });
      if (reply.ok === false && reply.error === "no_token") throw new SlackNoToken();
      return reply.ok === true && reply.joined === true;
    },
  };
}

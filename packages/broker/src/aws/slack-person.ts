// DEC 211: one Slack account is a person only through a company-checked link or sign-in membership.
import { AsyncLocalStorage } from "node:async_hooks";
import { type SlackWorkspaceDelivery } from "./slack-workspace-tokens.js";
import { recordInCompany } from "./company-check.js";
import { namedCompany } from "./company-layout.js";
import { INDEX_EXPIRY_ATTRIBUTE, LINK_CODE_TTL_SECONDS, linkCodeHash, orgScoped, when, ChannelLinkSchema, OrgIdSchema, SlackChannelIdSchema, SlackUserIdSchema, agentXError, type DocumentStore, type OrgId } from "@agentx/contracts";
import { slackChannelBindingKeyFor } from "./slack-company-layout.js";
import { linkedPerson, issueChannelLinkCode, linkNoticeClaimKey, previewChannelLinkCode, redeemChannelLinkCode } from "../core/channel/links.js";
import { developerIdForSlackUser } from "./admin-actions.js";
import { answeredOrThrow, resolveConnectedIdentity, type AnsweredIdentity, type ConnectedIdentity, type IdentityReader } from "../core/people/connected-identity.js";
import type { CompanyMembershipReader } from "./company-check.js";
import { SlackWorkspaceRefused, slackWorkspaceTeam, type SlackWorkspaceBindings } from "./slack-workspace-binding.js";

/**
 * `outsider`: the account belongs to another Slack workspace than the company's own (a person from the other side of a shared channel). Nothing is looked up for it: not a link, not a membership, not a link code. A caller
 * that is not `linked` runs nothing; only `unlinked` is told how to link, an outsider is told nothing but the fixed "Only <company> members can start work here" (once per thread, slackOutsiderNotice).
 */
export type SlackPerson = { kind: "linked"; companyId: string; personId: string; via: "signin" | "link" } | { kind: "unlinked"; companyId: string } | { kind: "outsider"; companyId: string };
/** The one resolver's helpers, re-exported so an entry point takes them with the rest of its Slack imports (one import line). */
export { answeredOrThrow, type AnsweredIdentity };

/**
 * The one outsider rule: an account is the company's own only when Slack names ITS workspace (`user_team` of an event, `user.team_id` of a press) and that is the conversation's workspace. A workspace that is not named is not
 * the company's (fail closed), as one that differs from it is not. The channel's own team never stands in for the person's.
 */
export function isSlackOutsider(userTeamId: unknown, workspaceTeamId: unknown): boolean {
  return typeof userTeamId !== "string" || typeof workspaceTeamId !== "string" || userTeamId === "" || userTeamId !== workspaceTeamId;
}
export interface SlackPersonDependencies {
  workspaces: Pick<SlackWorkspaceBindings, "requireCompany">;
  companies?: CompanyMembershipReader | undefined;
  store: DocumentStore;
  now?: () => number;
  /** "throw": a failed read (a throttle, a dropped socket) is thrown as it is, not taken for "not linked", so a caller that can retry does. A real refusal (SlackWorkspaceRefused) is never thrown away either way. */
  readErrors?: "throw";
}

/** Who an account is when it is nobody the company knows: an outsider when Slack names another workspace as the speaker's own, else an account not linked yet. */
const nobodyOf = (companyId: string, input: { workspace: string; accountWorkspace?: string }): AnsweredIdentity =>
  ({ answer: input.accountWorkspace !== undefined && isSlackOutsider(input.accountWorkspace, input.workspace) ? "outsider" : "needs_confirm", companyId });
/** The membership reader for an account, or none: nothing is read for an outsider (no link, no membership and no code is looked up for one) nor when the host has no reader. */
const readerFor = (deps: Pick<SlackPersonDependencies, "companies">, nobody: AnsweredIdentity): CompanyMembershipReader | undefined => (nobody.answer === "outsider" ? undefined : deps.companies);

/**
 * Slack's reader of the stores for the one resolver (core/people/connected-identity.ts): the workspace's company, the link row, and the "native" person of someone who signed in with Slack. A workspace that is not
 * bound, or an id that is not Slack's, is THROWN as a `SlackWorkspaceRefused` (a final refusal, as before); a failed read is `unavailable`, never "not linked".
 */
export function slackIdentityReader(deps: SlackPersonDependencies): IdentityReader<"slack"> {
  const now = deps.now ?? Date.now;
  return async function readSlackIdentity(input): Promise<ConnectedIdentity> {
    const started = now();
    if (input === null || typeof input !== "object" || !slackWorkspaceTeam(input.workspace) || !SlackUserIdSchema.safeParse(input.account).success) throw new SlackWorkspaceRefused();
    let company: string;
    try { company = await deps.workspaces.requireCompany(input.workspace); } catch { throw new SlackWorkspaceRefused(); }
    if (!OrgIdSchema.safeParse(company).success || now() - started > 10_000) throw new SlackWorkspaceRefused();
    const nobody = nobodyOf(company, input);
    const companies = readerFor(deps, nobody);
    if (companies === undefined) return nobody;
    try {
      return await readSlackLink({ deps, companies, now, started }, company, input, nobody);
    } catch (error) { return error instanceof SlackWorkspaceRefused ? nobody : { answer: "unavailable", cause: error, companyId: company }; }
  };
}

/** The link row of an account, read once and exactly: an invalid existing link must not disappear into a sign-in fallback. Fixed-size keys; one link read. */
function checkedLinkStore(deps: SlackPersonDependencies, input: { workspace: string; account: string }): DocumentStore {
  return { ...deps.store, get: async (key) => {
    const row = await deps.store.get(key);
    if (row === undefined) return undefined;
    if (Buffer.byteLength(JSON.stringify(row)) > 65_536 || row.entityType !== "CHANNEL_LINK" || row.pk !== key.pk || row.sk !== key.sk) throw new SlackWorkspaceRefused();
    // Link rows are durable; only their key and entity tag are storage metadata.
    const parsed = ChannelLinkSchema.safeParse(Object.fromEntries(Object.entries(row).filter(([field]) => !["pk", "sk", "entityType"].includes(field))));
    if (!parsed.success || parsed.data.actor.channel !== "slack" || parsed.data.actor.tenant !== input.workspace || parsed.data.actor.userId !== input.account) throw new SlackWorkspaceRefused();
    return row;
  } };
}

/** The link, then the membership: at most one link read and two member reads, inside one 10-second budget (a read that runs past it is nobody). */
async function readSlackLink(budget: { deps: SlackPersonDependencies; companies: CompanyMembershipReader; now: () => number; started: number }, company: string, input: { workspace: string; account: string }, nobody: AnsweredIdentity): Promise<AnsweredIdentity> {
  const { deps, companies, now, started } = budget;
  const actor = { channel: "slack", tenant: input.workspace, userId: input.account };
  const link = await linkedPerson({ orgId: company, now, store: checkedLinkStore(deps, input) }, actor);
  if (now() - started > 10_000) return nobody;
  const native = developerIdForSlackUser(input.account);
  const nativeCompany = await companies.companyOf(native);
  if (now() - started > 10_000) return nobody;
  // An absent native membership is normal for someone linked from web sign-in. A present foreign/malformed membership is never silently replaced by a link.
  if (nativeCompany !== undefined && (!OrgIdSchema.safeParse(nativeCompany).success || nativeCompany !== company)) return nobody;
  if (link !== undefined) {
    if (nativeCompany !== undefined && link !== native) return nobody;
    const member = link === native ? nativeCompany : await companies.companyOf(link);
    if (!OrgIdSchema.safeParse(member).success || member !== company || now() - started > 10_000) return nobody;
    return { answer: "linked", companyId: company, personId: link, via: "link" };
  }
  return nativeCompany === company ? { answer: "linked", companyId: company, personId: native, via: "signin" } : nobody;
}

/** What each hosted Slack entry point reads before it acts: the account's answer. Nothing is cached: queued work re-resolves links and membership on execution. */
export async function slackCompanyIdentity(deps: SlackCompanyDependencies, teamId: string, userId: string, userTeamId?: string): Promise<ConnectedIdentity> {
  if (deps.workspaces === undefined) throw new SlackWorkspaceRefused();
  const read = slackIdentityReader({ workspaces: deps.workspaces, store: deps.workspaces.store, companies: deps.companies, ...(deps.now === undefined ? {} : { now: deps.now }) });
  return resolveConnectedIdentity({ slack: read }, { tool: "slack", workspace: teamId, account: userId, ...(userTeamId === undefined ? {} : { accountWorkspace: userTeamId }) });
}

/** The answer in the shape the suites and the two injected resolvers (`/rovara`, the thread channel) have always read. `not_member` is reserved and never answered by C1: it reads as an account not linked yet. */
export function slackPersonOf(identity: AnsweredIdentity): SlackPerson {
  switch (identity.answer) {
    case "linked": return { kind: "linked", companyId: identity.companyId, personId: identity.personId, via: identity.via };
    case "outsider": return { kind: "outsider", companyId: identity.companyId };
    default: return { kind: "unlinked", companyId: identity.companyId };
  }
}

export function createSlackPersonResolver(deps: SlackPersonDependencies): (input: { teamId: string; userId: string; userTeamId?: string }) => Promise<SlackPerson> {
  const read = slackIdentityReader(deps);
  return async function resolveSlackPerson(input): Promise<SlackPerson> {
    const identity = await resolveConnectedIdentity({ slack: read }, { tool: "slack", workspace: input?.teamId, account: input?.userId, ...(input?.userTeamId === undefined ? {} : { accountWorkspace: input.userTeamId }) });
    if (identity.answer !== "unavailable") return slackPersonOf(identity);
    // "throw": a failed read (a throttle, a dropped socket) is thrown as it is, not taken for "not linked", so a caller that can retry does.
    if (deps.readErrors === "throw") throw identity.cause as Error;
    return { kind: "unlinked", companyId: identity.companyId ?? "" };
  };
}

/** When the caller asked for read errors to be thrown, a read that failed is: anything but a refusal the code itself made. */
function rethrowUnreadable(deps: Pick<SlackPersonDependencies, "readErrors">, error: unknown): void {
  if (deps.readErrors === "throw" && !(error instanceof SlackWorkspaceRefused)) throw error as Error;
}

/** Core code paths are fixed: one put for issue, one get for preview, or the link's reads (the account, the person's links) and one transaction for redemption. They share one response-byte and
 * elapsed-time budget. Await each I/O; the host owns its timeout, with no detached writer. */
function slackLinkStore(deps: SlackPersonDependencies, started: number): DocumentStore {
  const now = deps.now ?? Date.now;
  let bytes = 0;
  const check = () => { if (bytes > 65_536 || now() - started > 10_000) throw new SlackWorkspaceRefused(); };
  const checked = async <T>(io: () => Promise<T>): Promise<T> => {
    check();
    const answer = await io();
    bytes += Buffer.byteLength(JSON.stringify(answer) ?? "");
    check();
    return answer;
  };
  return { ...deps.store,
    get: (key) => checked(() => deps.store.get(key)),
    put: (request) => checked(() => deps.store.put(request)),
    delete: (request) => checked(() => deps.store.delete(request)),
    query: (request) => checked(() => deps.store.query(request)),
    transact: (items) => checked(() => deps.store.transact(items)),
  };
}

/** Company-scoped core codes for the web confirmation wiring. The authenticated person,
 * never a URL/company parameter, chooses the partition; the code's workspace must agree. */
export function createSlackLinkCodes(deps: SlackPersonDependencies) {
  const now = deps.now ?? Date.now;
  const expired = () => agentXError("NOT_FOUND", "This link has expired or was already used.");
  const preview = async (personId: string, code: string) => {
    const started = now();
    try {
      if (typeof personId !== "string" || personId.length < 1 || personId.length > 200 || deps.companies === undefined) return undefined;
      const company = await deps.companies.companyOf(personId);
      if (!OrgIdSchema.safeParse(company).success || company === undefined || now() - started > 10_000) return undefined;
      const linkDeps = { store: slackLinkStore(deps, started), orgId: company, now };
      const found = await previewChannelLinkCode(linkDeps, code);
      if (found === undefined || found.channel !== "slack" || !slackWorkspaceTeam(found.tenant) || !SlackUserIdSchema.safeParse(found.userId).success || now() - started > 10_000) return undefined;
      if (await deps.workspaces.requireCompany(found.tenant) !== company || now() - started > 10_000) return undefined;
      return { found, linkDeps };
    } catch { return undefined; }
  };
  return {
    async issue(input: { teamId: string; userId: string }) {
      const started = now();
      try {
        if (input === null || typeof input !== "object" || !slackWorkspaceTeam(input.teamId) || !SlackUserIdSchema.safeParse(input.userId).success) throw new SlackWorkspaceRefused();
        const company = await deps.workspaces.requireCompany(input.teamId);
        if (!OrgIdSchema.safeParse(company).success || now() - started > 10_000) throw new SlackWorkspaceRefused();
        const linkDeps = { store: slackLinkStore(deps, started), orgId: company, now };
        const issued = await issueChannelLinkCode(linkDeps, { channel: "slack", tenant: input.teamId, userId: input.userId });
        // Which company holds this code, so the app can say "that Slack workspace is another company's" rather than "expired" (slackLinkCodeHome). Written after the code: a miss leaves the plain answer.
        await linkDeps.store.put({ item: { ...slackLinkCodeHomeKey(issued.code), entityType: "CHANNEL_LINK_CODE_HOME", companyId: company, expiresAt: issued.expiresAt, [INDEX_EXPIRY_ATTRIBUTE]: issued.expiresAt } }).catch(() => undefined);
        return issued;
      } catch { throw new SlackWorkspaceRefused(); }
    },
    async preview(personId: string, code: string) {
      const found = (await preview(personId, code))?.found;
      return found === undefined ? undefined : { channel: found.channel, tenant: found.tenant, userId: found.userId, maskedUserId: found.maskedUserId };
    },
    async redeem(personId: string, code: string) {
      const found = await preview(personId, code);
      if (found === undefined) throw expired();
      try { return await redeemChannelLinkCode(found.linkDeps, personId, code); }
      catch (error) {
        if (typeof error === "object" && error !== null && "code" in error && error.code === "CHANGE_STALE") throw agentXError("CHANGE_STALE", "That account is already linked.");
        throw expired();
      }
    },
  };
}

/** The row that names the company a pending Slack link code was issued in (an install-wide key: the code's own row is under the company, which a person of another company cannot read). Only the code's hash is in it. */
export const slackLinkCodeHomeKey = (code: string): { pk: string; sk: string } => ({ pk: `CHANNEL_LINK_CODE_HOME#${linkCodeHash(code)}`, sk: "META" });

/** The company a still-pending code was issued in, or undefined for an unknown, expired or unreadable one. */
export async function slackLinkCodeHome(store: Pick<DocumentStore, "get">, code: string, nowSeconds: number): Promise<string | undefined> {
  try {
    const row = await store.get(slackLinkCodeHomeKey(code));
    const company = OrgIdSchema.safeParse(row?.["companyId"]);
    return row !== undefined && row["entityType"] === "CHANNEL_LINK_CODE_HOME" && company.success && typeof row["expiresAt"] === "number" && row["expiresAt"] > nowSeconds ? company.data : undefined;
  } catch { return undefined; }
}

/** Hosted Slack uses the same binding, token and link store as the core. Membership is
 * deliberately a separate optional dependency: an absent reader means unlinked. */
export interface SlackWorkspaceAccess extends SlackWorkspaceDelivery {
  store: DocumentStore;
  /** The project's company record in a NAMED company's own partition (a `{ companyId }` when it holds the project), else undefined. */
  getProject(name: string, companyId: string): Promise<unknown>;
  linkUrl(code: string): string;
  /** L2-2 PR 18c: a consumer without State writes (the Slack Lambda, #126) asks the broker for the notice; the broker runs slackLinkNotice with its own store. */
  linkNotice?(teamId: string, userId: string): Promise<string | undefined>;
  /** Shared channels: the same, for the once-per-thread "Only <company> members can start work here" an outsider's mention gets (`slackOutsiderNotice`). */
  outsiderNotice?(teamId: string, channelId: string, threadTs: string): Promise<string | undefined>;
}
export interface SlackCompanyDependencies {
  workspaces?: SlackWorkspaceAccess;
  /** The Rovara company's display name, for the outsider's reply ("Only <name> members can start work here."); absent or undefined: the Slack workspace's name from its install record, else "company". */
  companyName?: (companyId: string) => Promise<string | undefined>;
  companies?: CompanyMembershipReader;
  now?: () => number;
  /** L2-2 PR 18c: told after the broker accepted a verified removal (#836), to drop this process's cached token. */
  onWorkspaceRemoved?: (teamId: string) => void;
}

/** The first sentence of every "link your account" notice and refusal. The link is a labelled Slack link to the person's Account page in the web app (slackLinkNotice). */
export const SLACK_LINK_NOTICE = "To use Rovara from Slack, link your Slack account to your Rovara account";
/** For a refusal that has no code to give (a button press, say): where to link. */
export const SLACK_LINK_ACCOUNT_WORDS = `${SLACK_LINK_NOTICE}: open Account in Rovara, or send me a message here for a link.`;
export const slackRequestWorkspace = new AsyncLocalStorage<{ teamId: string; companyId: string; token: string }>();

/** No caller identity is cached: queued work re-resolves links and membership on execution. The answer in the older shape, for the suites; a failed read is thrown as it is. Entry points call `slackCompanyIdentity`. */
export async function slackCompanyPerson(deps: SlackCompanyDependencies, teamId: string, userId: string, userTeamId?: string): Promise<SlackPerson> {
  return slackPersonOf(answeredOrThrow(await slackCompanyIdentity(deps, teamId, userId, userTeamId)));
}

/** #1650: whether the team's company holds this project. With no Slack company wiring there is no company, so no project is anyone's. */
export async function slackCompanyProject(deps: SlackCompanyDependencies, teamId: string, name: string, options: { readErrors?: "throw" } = {}): Promise<boolean> {
  if (deps.workspaces === undefined) return false;
  try {
    const company = await deps.workspaces.requireCompany(teamId);
    return OrgIdSchema.safeParse(company).success && recordInCompany(await deps.workspaces.getProject(name, company), company);
  } catch (error) { rethrowUnreadable(options, error); return false; }
}

/**
 * The NAMED company whose own partition holds this Slack team's channel bindings: the verified request's (slackRequestWorkspace) when it is for this team, else the team's
 * binding. Never a request field. #1650: no Slack company wiring, no binding, or the built-in placeholder company is a refusal (SlackWorkspaceRefused), never another layout.
 */
export async function slackBindingCompany(deps: SlackCompanyDependencies, teamId: string): Promise<OrgId> {
  const context = slackRequestWorkspace.getStore();
  const company = context !== undefined && context.teamId === teamId ? namedCompany(context.companyId)
    : deps.workspaces === undefined ? undefined : namedCompany(await deps.workspaces.requireCompany(teamId));
  if (company === undefined) throw new SlackWorkspaceRefused();
  return company;
}

/** Whether a channel binding is this team's company's: read from the company's own partition (it carries `companyId`), and naming the team's company now. */
export async function slackBindingInCompany(deps: SlackCompanyDependencies, teamId: string, binding: { projectName: string; companyId?: string }): Promise<boolean> {
  if (binding.companyId === undefined || namedCompany(binding.companyId) === undefined) return false;
  try { return await slackBindingCompany(deps, teamId) === binding.companyId; } catch { return false; }
}

/** Only the verified request establishes this context. Read it once per Web API call. #1650: with no Slack company wiring there is no token. */
export async function slackCompanyToken(deps: SlackCompanyDependencies): Promise<string> {
  if (deps.workspaces === undefined) throw new SlackWorkspaceRefused();
  const context = slackRequestWorkspace.getStore();
  if (context === undefined) throw new SlackWorkspaceRefused();
  return context.token;
}

/**
 * UX lane I (1211): how long one claim holds a "link your account" notice back. It used to hold for the life of the code (ten minutes), so a person who mentioned Rovara twice in that time met silence the second time. Now every
 * mention is answered (privately, as an ephemeral, a fresh link each time), and the claim only collapses the copies of ONE mention (Slack sends a mention as a message event and an app mention event within seconds) and bounds a
 * burst of mentions by one account to a code every few seconds.
 */
export const LINK_NOTICE_REPEAT_SECONDS = 15;

/** A bounded, company-scoped notice claim. No EVENT, queue, counter or task is written. */
export async function slackLinkNotice(deps: SlackCompanyDependencies, teamId: string, userId: string): Promise<string | undefined> {
  if (deps.workspaces === undefined || !slackWorkspaceTeam(teamId) || !SlackUserIdSchema.safeParse(userId).success) throw new SlackWorkspaceRefused();
  if (deps.workspaces.linkNotice !== undefined) return deps.workspaces.linkNotice(teamId, userId);
  const now = deps.now ?? Date.now;
  const started = now();
  const company = await deps.workspaces.requireCompany(teamId);
  const key = linkNoticeClaimKey(company, { channel: "slack", tenant: teamId, userId });
  const seconds = Math.floor(now() / 1000);
  const store = slackLinkStore({ workspaces: deps.workspaces, store: deps.workspaces.store, now }, started);
  // The claim holds only for the copies of one mention (`LINK_NOTICE_REPEAT_SECONDS`), and a link deletes it (links.ts linkChatAccount): the next mention gets its own notice and a fresh code.
  const claim = await store.put({ item: { ...key, expiresAt: seconds + LINK_NOTICE_REPEAT_SECONDS }, condition: when.or(when.absent(), when.lte("expiresAt", seconds)) });
  if (!claim.applied) return undefined;
  const codes = createSlackLinkCodes({ workspaces: deps.workspaces, store, now });
  const { code } = await codes.issue({ teamId, userId });
  return `${SLACK_LINK_NOTICE}: <${deps.workspaces.linkUrl(code)}|Link my account> (expires in ${LINK_CODE_TTL_SECONDS / 60} minutes)`;
}

/** An outsider's mention in a thread is answered once; the claim lasts this long (a thread is quiet by then). */
export const SLACK_OUTSIDER_NOTICE_SECONDS = 30 * 24 * 3_600;
/** The fixed sentence an outsider is told: the name given (escaped for Slack), else "company". Callers give the Rovara company's display name, else the Slack workspace's. */
export const slackOutsiderWords = (name: string | undefined): string => `Only ${name === undefined ? "company" : name.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;")} members can start work here.`;
const THREAD_TS = /^[0-9]{6,12}\.[0-9]{3,8}$/u;

/**
 * A bounded, company-scoped claim for the outsider's reply: the words, once per thread, only in a channel this company has linked. Nothing but this one claim row is written (no event, queue, counter or
 * task), and an unlinked channel, an unknown workspace or anything unreadable answers nothing.
 */
export async function slackOutsiderNotice(deps: SlackCompanyDependencies, teamId: string, channelId: string, threadTs: string): Promise<string | undefined> {
  if (deps.workspaces === undefined || !slackWorkspaceTeam(teamId) || !SlackChannelIdSchema.safeParse(channelId).success || !THREAD_TS.test(threadTs)) throw new SlackWorkspaceRefused();
  if (deps.workspaces.outsiderNotice !== undefined) return deps.workspaces.outsiderNotice(teamId, channelId, threadTs);
  const now = deps.now ?? Date.now;
  const company = await deps.workspaces.requireCompany(teamId);
  if (!OrgIdSchema.safeParse(company).success) throw new SlackWorkspaceRefused();
  const bindingKey = slackChannelBindingKeyFor(company, teamId, channelId);
  const binding = await deps.workspaces.store.get(bindingKey);
  if (binding === undefined || binding["teamId"] !== teamId || binding["channelId"] !== channelId) return undefined;
  const seconds = Math.floor(now() / 1000);
  const key = { pk: orgScoped(company, `CHANNEL_CLAIM#slack/OUTSIDER_NOTICE#${teamId}/${channelId}/${threadTs}`), sk: "CLAIM" };
  const claim = await deps.workspaces.store.put({ item: { ...key, expiresAt: seconds + SLACK_OUTSIDER_NOTICE_SECONDS }, condition: when.or(when.absent(), when.lte("expiresAt", seconds)) });
  if (!claim.applied) return undefined;
  // The Rovara company's own display name when the host can read it; else the Slack workspace's name from the install record; else "company".
  const companyName = await deps.companyName?.(company).catch(() => undefined);
  if (companyName !== undefined && companyName.length > 0 && companyName.length <= 80) return slackOutsiderWords(companyName);
  const install = await deps.workspaces.store.get({ pk: `ORG#${company}#SLACK_INSTALL`, sk: "WORKSPACE" }).catch(() => undefined);
  const name = install?.["teamName"];
  return slackOutsiderWords(typeof name === "string" && name.length > 0 && name.length <= 80 ? name : undefined);
}

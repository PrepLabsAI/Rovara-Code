// Slack account linking on the developer API: the person's own routes and the admin's, answered to the Rovara web app only (like GitHub's and Linear's link routes). One place to link a Slack account: Account in the app.
//
//   GET    /v1/dev/me/slack-links                                   the caller's own links: { links: [{ linkId, teamId, workspaceName, slackUserMasked, slackDisplayName?, linkedAt }] }
//   GET    /v1/dev/me/slack-links/pending/{token}                   what Slack's code would link (read only, never cached): { workspaceName, slackDisplayName?, slackUserMasked, companyName, expiresAt, emailMatch } or { error: <code> }
//   POST   /v1/dev/me/slack-links/pending/{token}/confirm   {}      link it to the caller: { linked: true, workspaceName, slackDisplayName? } or { error: <code> }
//   DELETE /v1/dev/me/slack-links/{teamId}/{linkId}                 the caller unlinks their own account (`linkId`: the opaque id their list gave; no Slack user id is ever in the address): { unlinked }
//   GET    /v1/dev/company/slack/people                             owner/admin: who linked: { people: [{ personId, name, slackUserMasked, slackDisplayName?, linkedAt }] }
//   DELETE /v1/dev/company/slack/people/{personId}                  owner/admin: remove one person's Slack links (audited): { unlinked }
//
// `<code>` is one of expired_or_used, wrong_company, no_company, linked_to_other, already_yours, already_have_other, workspace_removed, not_set_up (SLACK_LINK_REFUSALS): a refusal is an ANSWER (status 200, body `{ error }`), so the
// app draws its fixed sentence for each. A caller that is not a signed-in person of the web app, or an admin route asked by a member, is an error as for the other link routes.
//
// Rules (the shared link rules, as github-account-link-routes.ts and linear-account-link-routes.ts):
//   - The company and the person are the caller's LIVE membership (read at every call), never a body, query, header or token claim. No route links anyone else's account: an admin can only REMOVE a link.
//   - The code only ever links the Slack account it was issued to (bound to that account and workspace, in the company of the workspace); the preview reads and changes nothing; the confirmation spends it in the transaction that
//     writes the link. ONE Slack account per person per workspace: unlink first to change it (links.ts linkChatAccount).
//   - The email hint is `match`, `different` or `unknown`, never the address; `unknown` without the Slack email scope.
//   - Every refusal is fixed words. Log lines carry event names and opaque ids only; audit rows carry the person, company, workspace and the MASKED Slack id.
import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { AgentXError, LinkCodeSchema, OrgIdSchema, agentXError, routeNotServed } from "@agentx/contracts";
import { Membership, membershipKey } from "./company-check.js";
import type { DeveloperCaller } from "./developer-routes.js";
import type { AdaptedHttpRequest } from "./lambda.js";
import { roleMay } from "../developer/role-may.js";
import { confirmPending, inspectPending, listOwnLinks, listPeople, removePerson, unlinkOwn, type SlackPersonLinkContext } from "./slack-person-link.js";

export const SLACK_ME_PATH = "/v1/dev/me/slack-links";
export const SLACK_PEOPLE_PATH = "/v1/dev/company/slack/people";
const PENDING_READ = /^\/v1\/dev\/me\/slack-links\/pending\/([^/]+)$/u;
const PENDING_CONFIRM = /^\/v1\/dev\/me\/slack-links\/pending\/([^/]+)\/confirm$/u;
/** The code a pending-code route names, and whether it is the confirmation. */
function pendingOf(path: string): { token: string; confirming: boolean } | undefined {
  const confirm = PENDING_CONFIRM.exec(path);
  const found = confirm ?? PENDING_READ.exec(path);
  return found === null ? undefined : { token: found[1]!, confirming: confirm !== null };
}
const OWN_ONE = /^\/v1\/dev\/me\/slack-links\/([^/]+)\/([^/]+)$/u;
const PERSON_PATH = /^\/v1\/dev\/company\/slack\/people\/([^/]+)$/u;

export const SLACK_LINK_WEB_ONLY = "Linking your Slack account is done in the Rovara web app.";
export const SLACK_LINK_UNAVAILABLE = "Linking didn't go through and nothing changed. Try again, or send Rovara a new message in Slack.";
export const SLACK_LINK_NOT_SET_UP = "Linking Slack isn't set up on this Rovara yet. Ask the Rovara team.";
export const SLACK_PEOPLE_ADMIN_ONLY = "Only a company owner or admin can see or remove Slack links.";
export const SLACK_PEOPLE_UNAVAILABLE = "The company's Slack links could not be read just now; try again.";
const SIGN_IN_AGAIN = "your Rovara sign-in has ended; run agentx login <url> again";

const NoBody = z.object({}).strict();
const PersonId = z.string().regex(/^[a-f0-9]{64}$/u);

/** Whether this module answers the path (the dispatcher sends it here before anything is read). */
export function isSlackPersonLinkPath(path: string): boolean {
  return path === SLACK_ME_PATH || path === SLACK_PEOPLE_PATH || pendingOf(path) !== undefined || OWN_ONE.test(path) || PERSON_PATH.test(path);
}

/** Whether the path is one of the pending-code routes (their refusals are data, even where the person is in no company or the feature is not wired). */
export const isPendingPath = (path: string): boolean => pendingOf(path) !== undefined;

function body(request: AdaptedHttpRequest): unknown {
  if (request.body === undefined || request.body === "") return {};
  try { return JSON.parse(request.body) as unknown; } catch { return undefined; }
}

/** The caller's live membership in `companyId`, or 401. Any role: linking one's own account is every member's. */
async function liveMembership(ctx: SlackPersonLinkContext, caller: DeveloperCaller, companyId: string): Promise<z.infer<typeof Membership>> {
  try {
    const response = await ctx.documentClient.send(new GetCommand({ TableName: ctx.signInTableName, Key: membershipKey(caller.developerId), ConsistentRead: true })) as { Item?: unknown };
    const member = Membership.parse(response.Item);
    if (member.personId !== caller.developerId || member.companyId !== companyId || member.revokedAt !== undefined || !OrgIdSchema.safeParse(companyId).success) throw new Error("membership");
    return member;
  } catch { throw agentXError("AUTH_REQUIRED", SIGN_IN_AGAIN); }
}

/** The routes. `companyId`: the caller's live company, or undefined for a person in none (the pending routes answer `no_company`; the others refuse). */
export async function routeSlackPersonLink(ctx: SlackPersonLinkContext | undefined, caller: DeveloperCaller, companyId: string | undefined, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  // A session that is not a sign-in session (a registered service's own token has none) is never a person acting for themselves.
  if (caller.sessionId === "") throw agentXError("AUTH_REQUIRED", SIGN_IN_AGAIN);
  if (caller.webApp !== true) throw agentXError("FORBIDDEN", SLACK_LINK_WEB_ONLY);
  const pending = pendingOf(url.pathname);
  if (pending !== undefined) return ctx === undefined ? { error: "not_set_up" } : pendingRoute(ctx, caller, companyId, pending.token, pending.confirming, request);
  if (ctx === undefined) throw agentXError("NOT_FOUND", SLACK_LINK_NOT_SET_UP);
  if (companyId === undefined) throw agentXError("AUTH_REQUIRED", SIGN_IN_AGAIN);
  const member = await liveMembership(ctx, caller, companyId);
  const person = PERSON_PATH.exec(url.pathname);
  if (person !== null || url.pathname === SLACK_PEOPLE_PATH) return peopleRoute(ctx, member, caller.developerId, person?.[1], request);
  return ownRoute(ctx, member, caller, request, url);
}

async function pendingRoute(ctx: SlackPersonLinkContext, caller: DeveloperCaller, companyId: string | undefined, token: string, confirming: boolean, request: AdaptedHttpRequest): Promise<unknown> {
  if (confirming ? request.method !== "POST" : request.method !== "GET") throw routeNotServed("not found");
  if (companyId !== undefined) await liveMembership(ctx, caller, companyId);
  if (!LinkCodeSchema.safeParse(token).success) return { error: companyId === undefined ? "no_company" : "expired_or_used" };
  try {
    return confirming ? await confirmRoute(ctx, companyId, caller, token, request) : await previewRoute(ctx, companyId, caller, token);
  } catch (error) {
    if (error instanceof AgentXError) throw error;
    throw agentXError("RUNTIME_UNAVAILABLE", SLACK_LINK_UNAVAILABLE);
  }
}

async function previewRoute(ctx: SlackPersonLinkContext, companyId: string | undefined, caller: DeveloperCaller, token: string): Promise<unknown> {
  const found = await inspectPending(ctx, companyId, caller.developerId, token);
  return found.ok ? found.view : { error: found.error };
}

async function confirmRoute(ctx: SlackPersonLinkContext, companyId: string | undefined, caller: DeveloperCaller, token: string, request: AdaptedHttpRequest): Promise<unknown> {
  if (!NoBody.safeParse(body(request)).success) throw agentXError("CONFIG_INVALID", "confirming a Slack link takes no body");
  const done = await confirmPending(ctx, companyId, caller.developerId, token);
  return done.ok ? { linked: true as const, workspaceName: done.workspaceName, ...(done.slackDisplayName === undefined ? {} : { slackDisplayName: done.slackDisplayName }) } : { error: done.error };
}

async function ownRoute(ctx: SlackPersonLinkContext, member: z.infer<typeof Membership>, caller: DeveloperCaller, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  try {
    if (url.pathname === SLACK_ME_PATH && request.method === "GET") return { links: await listOwnLinks(ctx, member.companyId, caller.developerId) };
    const one = OWN_ONE.exec(url.pathname);
    if (one !== null && request.method === "DELETE") {
      if (!NoBody.safeParse(body(request)).success) throw agentXError("CONFIG_INVALID", "unlinking your Slack account takes no body");
      // An address that is not valid percent-encoding names none of the person's links: the same `unlinked: false` as any id that is not theirs.
      const named = [one[1]!, one[2]!].map((part) => { try { return decodeURIComponent(part); } catch { return undefined; } });
      return { unlinked: named[0] === undefined || named[1] === undefined ? false : await unlinkOwn(ctx, member.companyId, caller.developerId, named[0], named[1]) };
    }
  } catch (error) {
    if (error instanceof AgentXError) throw error;
    throw agentXError("RUNTIME_UNAVAILABLE", SLACK_LINK_UNAVAILABLE);
  }
  throw routeNotServed("not found");
}

/** The company's links: a live company owner or admin only. A list names who linked; a removal drops one person's links and writes audit rows naming the admin. */
async function peopleRoute(ctx: SlackPersonLinkContext, member: z.infer<typeof Membership>, adminId: string, rawPerson: string | undefined, request: AdaptedHttpRequest): Promise<unknown> {
  if (!roleMay(member.role, "company.people.account_links")) throw agentXError("FORBIDDEN", SLACK_PEOPLE_ADMIN_ONLY);
  if (rawPerson === undefined && request.method === "GET") {
    try { return { people: await listPeople(ctx, member.companyId) }; } catch { throw agentXError("RUNTIME_UNAVAILABLE", SLACK_PEOPLE_UNAVAILABLE); }
  }
  if (rawPerson !== undefined && request.method === "DELETE") {
    const person = PersonId.safeParse(rawPerson);
    // A malformed person id on a route that exists is a plain "not found", not an unserved route.
    if (!person.success) throw agentXError("NOT_FOUND", "not found");
    if (!NoBody.safeParse(body(request)).success) throw agentXError("CONFIG_INVALID", "removing a Slack link takes no body");
    try { return { unlinked: await removePerson(ctx, member.companyId, adminId, person.data) }; } catch { throw agentXError("RUNTIME_UNAVAILABLE", SLACK_LINK_UNAVAILABLE); }
  }
  throw routeNotServed("not found");
}

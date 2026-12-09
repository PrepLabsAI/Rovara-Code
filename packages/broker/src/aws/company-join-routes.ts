// Who can join a company, and asking to join, on the deployed developer API (auth and onboarding redesign 1209, item 23; design C1, C4 S3/S7/S14, C6, C7, C11). Shapes and words: @preplabsai/rovara-code-api company-join.ts.
//
//   GET    /v1/dev/join/found                                     a person with no company: the companies their own Slack sign-in lets them ask: { companies: [{ companyId, companyName, status, askAgainAt? }] }
//   GET    /v1/dev/join/requests                                  their own requests, newest first: { requests: [{ companyId, companyName, status, requestedAt, expiresAt, askAgainAt?, adminCount }] }
//   POST   /v1/dev/join                       { companyId }       ask to join (policy "request") or join as a plain member (policy "auto_join"): { outcome: "requested", request } or { outcome: "joined", companyId, companyName, role: "member" }
//   DELETE /v1/dev/join/requests/{companyId}                      take back their own request: { cancelled: true }
//   GET    /v1/dev/company/join                                   owner or admin: { policy, policyIsDefault, discoverable, slackConnected, pendingCount, requests: [...] }
//   PUT    /v1/dev/company/join/policy        { policy?, discoverable? }   owner or admin: change who can join; answers the same view
//   POST   /v1/dev/company/join/requests/{personId}/approve  {}   owner or admin: the person joins as a plain member: { decided: "approved" }
//   POST   /v1/dev/company/join/requests/{personId}/decline  {}   owner or admin: { decided: "declined" }
//
// Rules (the review reads these first):
//   - Every route is for the Rovara web app's own client (`caller.webApp`) and a signed-in person (a session). Nothing here reads a cookie: the caller is the bearer token's person, so a form posted from another site has no
//     way in (CSRF); the web app adds its own session CSRF check before it calls (Cloud). A client that is not the web app is refused before anything is read.
//   - The person is the token's, never a body, query or header. The company of an admin route is the caller's LIVE membership, read now; a company id in a path or body is only ever compared with what was proved.
//   - "Found" needs three proofs, all read now: the person's own sign-in record names a Slack workspace and user; that workspace is the connected workspace of the company; and the company's own bot token says the
//     account is a FULL member there (not a guest, not from another workspace). A typed email or a guess finds nothing. Guests, shared-channel people and other workspaces get an empty list.
//   - Every "not for you" answer is one answer ("we couldn't find that company for you"): a company that does not exist, one with no Slack, one that is invite only, one that turned discovery off, one with its own sign-in and a
//     person who is not in its workspace are not told apart.
//   - Approval is by a live owner or admin of this company, never the requester. It checks the person's Slack standing again just now. It makes a plain member and nothing else: no route here carries a role.
//   - A person who already belongs to a company (live or ended) is refused in plain words; one company per person stays (Phase 3 changes it).
//   - Every refusal is fixed words that echo nothing sent. Log lines carry event names and opaque ids only.
import { GetCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import {
  JOIN_NOTIFY_ADMINS_MAX, JOIN_WORDS, JoinBodySchema, JoinPolicySaveSchema, defaultJoinPolicy,
  type JoinAdminView, type JoinFound, type JoinOutcome, type JoinOwnRequest, type JoinOwnRequests, type JoinPolicy,
} from "@preplabsai/rovara-code-api";
import { OrgIdSchema, agentXError, companyLog, companyScoped, routeNotServed } from "@agentx/contracts";
import { membershipKey, Membership } from "./company-check.js";
import { companyRecordName } from "./company-details-routes.js";
import type { ChannelMembersInvokeResult, DeveloperCaller } from "./developer-routes.js";
import type { AdaptedHttpRequest } from "./lambda.js";
import type { CompanyJoinSlack } from "./slack-company-join.js";
import { JoinPolicyRecord, effectiveJoinStatus, isJoinPersonId, joinPolicyKey, readCompanyJoinRequests, safeJoinName, slackIdentityOf, type JoinReply, type JoinRequestRow, type JoinSignalValue } from "../developer/company-join.js";
import { companyIssuerKey } from "../developer/company-issuer.js";
import { readingMembership } from "../core/membership-read.js";
import { roleMay } from "../developer/role-may.js";

const SIGN_IN_AGAIN = "your Rovara sign-in has ended; run agentx login <url> again";
const NoBody = z.object({}).strict();
const COMPANY_PATH = /^\/v1\/dev\/join\/requests\/([^/]+)$/u;
const DECIDE_PATH = /^\/v1\/dev\/company\/join\/requests\/([^/]+)\/(approve|decline)$/u;
const ADMIN_PAGES = 5;
const ADMIN_PAGE = 200;

export function isCompanyJoinPath(path: string): boolean {
  return path === "/v1/dev/join" || path === "/v1/dev/join/found" || path === "/v1/dev/join/requests" || COMPANY_PATH.test(path)
    || path === "/v1/dev/company/join" || path === "/v1/dev/company/join/policy" || DECIDE_PATH.test(path);
}

/** What the routes send to the sign-in service, one event at a time (the sign-in service's operator holds the strict shapes). */
export type CompanyJoinForward = (event: Record<string, unknown>) => Promise<JoinReply>;
export interface CompanyJoinWiring {
  forward: CompanyJoinForward;
  /** Absent where Slack is not wired: nobody is found, and nobody is messaged. */
  slack?: CompanyJoinSlack;
  /** The web app's origin (WEB_APP_ORIGIN), for the link in an admin's Slack message. */
  webAppOrigin?: string | undefined;
  log: (entry: Record<string, unknown>) => void;
}
export interface CompanyJoinContext extends CompanyJoinWiring {
  documentClient: { send(command: unknown): Promise<unknown> };
  signInTableName: string;
  now: () => number;
}

const Reply = z.union([z.object({ ok: z.literal(true) }).passthrough(), z.object({ ok: z.literal(false), error: z.string() }).passthrough()]);
/** The sign-in service's join events, as the broker forwards them. Only the fields the routes build cross. */
export function companyJoinThroughLambda(deps: { invoke: (payload: Uint8Array) => Promise<ChannelMembersInvokeResult> }): CompanyJoinForward {
  return async (event) => {
    try {
      const answer = await deps.invoke(Buffer.from(JSON.stringify(event)));
      if (answer.FunctionError !== undefined || answer.Payload === undefined || answer.Payload.byteLength > 65_536) return { ok: false, error: "unavailable" };
      const reply = Reply.safeParse(JSON.parse(Buffer.from(answer.Payload).toString("utf8")));
      return reply.success ? reply.data as JoinReply : { ok: false, error: "unavailable" };
    } catch { return { ok: false, error: "unavailable" }; }
  };
}

const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
function bodyOf(request: AdaptedHttpRequest): unknown {
  if (request.body === undefined || request.body === "") return {};
  try { return JSON.parse(request.body) as unknown; } catch { return undefined; }
}
const unavailable = () => agentXError("RUNTIME_UNAVAILABLE", JOIN_WORDS.unavailable);
const notFound = () => agentXError("NOT_FOUND", JOIN_WORDS.notFound);

/** The routes. The caller is already authenticated (a person with or without a company). */
export async function routeCompanyJoin(ctx: CompanyJoinContext, caller: DeveloperCaller, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  // A session that is not a sign-in session (a registered service's own token has none) is never a person acting for themselves.
  if (caller.sessionId === "") throw agentXError("AUTH_REQUIRED", SIGN_IN_AGAIN);
  if (caller.webApp !== true) throw agentXError("FORBIDDEN", JOIN_WORDS.webOnly);
  const own = routeOwn(ctx, caller, request, url);
  if (own !== undefined) return own;
  return routeAdmin(ctx, caller, request, url);
}

/** A person's own rows (the caller may belong to no company yet): the found read, their requests, asking and taking a request back. Undefined for any other address. */
function routeOwn(ctx: CompanyJoinContext, caller: DeveloperCaller, request: AdaptedHttpRequest, url: URL): Promise<unknown> | undefined {
  const path = url.pathname;
  const method = request.method;
  if (path === "/v1/dev/join/found" && method === "GET") return found(ctx, caller);
  if (path === "/v1/dev/join/requests" && method === "GET") return ownRequests(ctx, caller);
  if (path === "/v1/dev/join" && method === "POST") return join(ctx, caller, request);
  const cancel = COMPANY_PATH.exec(path);
  return cancel !== null && method === "DELETE" ? cancelOwn(ctx, caller, decodeURIComponent(cancel[1]!), request) : undefined;
}

/** A company's own rows: only a live owner or admin has the company they act on, and it is that membership's, never a body, query or claim. */
async function routeAdmin(ctx: CompanyJoinContext, caller: DeveloperCaller, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  const path = url.pathname;
  const method = request.method;
  const decide = DECIDE_PATH.exec(path);
  const read = path === "/v1/dev/company/join" && method === "GET";
  const save = path === "/v1/dev/company/join/policy" && method === "PUT";
  if (!read && !save && !(decide !== null && method === "POST")) throw routeNotServed("not found");
  const admin = await adminOf(ctx, caller);
  if (decide !== null) return decideRequest(ctx, admin.companyId, caller, decide[1]!, decide[2] as "approve" | "decline", request);
  return read ? adminView(ctx, admin.companyId) : setPolicy(ctx, admin.companyId, caller, request);
}

// ---------------------------------------------------------------------------------------------------------------------------------------------- reads

async function getRow(ctx: CompanyJoinContext, key: { pk: string; sk: string }): Promise<Record<string, unknown> | undefined> {
  try {
    const answer = await readingMembership(() => ctx.documentClient.send(new GetCommand({ TableName: ctx.signInTableName, Key: key, ConsistentRead: true }))) as { Item?: Record<string, unknown> };
    if (answer.Item !== undefined && Buffer.byteLength(JSON.stringify(answer.Item)) > 409_600) throw unavailable();
    return answer.Item;
  } catch { throw unavailable(); }
}

/** "none": no membership row at all (the only person who may ask); "live": in a company; "ended": removed from one (the row stays: one company per person). An unreadable row counts as "live" (fail closed). */
async function membershipState(ctx: CompanyJoinContext, personId: string): Promise<"none" | "live" | "ended"> {
  const row = await getRow(ctx, membershipKey(personId));
  if (row === undefined) return "none";
  const parsed = Membership.safeParse(row);
  return !parsed.success || parsed.data.personId !== personId || parsed.data.revokedAt === undefined ? "live" : "ended";
}

async function policyOf(ctx: CompanyJoinContext, companyId: string): Promise<z.infer<typeof JoinPolicyRecord> | undefined> {
  const key = joinPolicyKey(companyId);
  const raw = await getRow(ctx, key);
  if (raw === undefined) return undefined;
  const { pk, sk, ...fields } = raw;
  const parsed = JoinPolicyRecord.safeParse(fields);
  if (pk !== key.pk || sk !== key.sk || !parsed.success || parsed.data.companyId !== companyId) throw unavailable();
  return parsed.data;
}

/** What is proved about one company for one person, or undefined: any missing proof is the same nothing. */
interface Offer { companyId: string; companyName: string; policy: JoinPolicy; defaultPolicy: JoinPolicy; signal: JoinSignalValue }

async function offerFor(ctx: CompanyJoinContext, personId: string): Promise<Offer | undefined> {
  const slack = ctx.slack;
  if (slack === undefined) return undefined;
  const record = await getRow(ctx, { pk: `DEVELOPER#${personId}`, sk: "META" });
  const signal = slackIdentityOf(record);
  if (record === undefined || signal === undefined || record["revoked"] !== false || record["mergedInto"] !== undefined) return undefined;
  const companyId = await slack.companyOfTeam(signal.teamId);
  if (companyId === undefined || !OrgIdSchema.safeParse(companyId).success) return undefined;
  // The workspace must be this company's CONNECTED workspace, not only a binding that was once made.
  if (await slack.connectedTeam(companyId) !== signal.teamId) return undefined;
  const name = await companyRecordName(ctx, companyId).catch(() => { throw unavailable(); });
  if (name === null) return undefined;
  // A company with a sign-in of its own has its own door: discovery sends people there, never here.
  if (await getRow(ctx, companyIssuerKey(companyId)) !== undefined) return undefined;
  const stored = await policyOf(ctx, companyId);
  const defaultPolicy = defaultJoinPolicy(true);
  const policy = stored?.policy ?? defaultPolicy;
  if (policy === "invite_only" || stored?.discoverable === false) return undefined;
  // The last proof, and the one that costs a call: the company's own bot token says this account is a full member of that workspace.
  if (await slack.memberKind(companyId, signal.teamId, signal.slackUserId) !== "full") return undefined;
  return { companyId, companyName: name, policy, defaultPolicy, signal };
}

async function ownRows(ctx: CompanyJoinContext, personId: string): Promise<Array<JoinRequestRow & { companyId: string }>> {
  const pk = `JOIN_REQUEST_BY_PERSON#${personId}`;
  const answer = await ctx.documentClient.send(new QueryCommand({ TableName: ctx.signInTableName, KeyConditionExpression: "pk = :pk", ExpressionAttributeValues: { ":pk": pk }, ConsistentRead: true, Limit: 50 })).catch(() => { throw unavailable(); }) as { Items?: unknown[] };
  if (!Array.isArray(answer.Items) || answer.Items.length > 50) throw unavailable();
  const rows: JoinRequestRow[] = [];
  for (const item of answer.Items) {
    const { pk: p, sk, entityType, ...rest } = item as Record<string, unknown>;
    const parsed = z.object({ companyId: OrgIdSchema, personId: z.literal(personId) }).passthrough().safeParse(rest);
    if (p !== pk || entityType !== "COMPANY_JOIN_REQUEST_VIEW" || !parsed.success || sk !== `COMPANY#${parsed.data.companyId}`) throw unavailable();
    // The company's own copy is the authority for the status; the person's copy is the same row written in the same transaction.
    rows.push({ ...(rest as unknown as JoinRequestRow), entityType: "COMPANY_JOIN_REQUEST" });
  }
  return rows;
}

async function found(ctx: CompanyJoinContext, caller: DeveloperCaller): Promise<JoinFound> {
  // Each look asks Slack, so each is counted (per person per hour). A person already in a company sees nothing.
  const tried = await ctx.forward({ kind: "company-join-try", personId: caller.developerId });
  if (!tried.ok) throw tried.error === "rate_limited" ? agentXError("TOO_MANY_REQUESTS", JOIN_WORDS.tooFast) : unavailable();
  if (await membershipState(ctx, caller.developerId) !== "none") return { companies: [] };
  const offer = await offerFor(ctx, caller.developerId);
  if (offer === undefined) return { companies: [] };
  const now = Math.floor(ctx.now() / 1000);
  const same = (await ownRows(ctx, caller.developerId)).find((row) => row.companyId === offer.companyId);
  const pending = same !== undefined && effectiveJoinStatus(same, now) === "pending";
  const waiting = same !== undefined && !pending && same.askAgainAt > now;
  return { companies: [{ companyId: offer.companyId, companyName: offer.companyName,
    status: pending ? "pending" : waiting ? "wait" : offer.policy === "auto_join" ? "can_join" : "can_request", ...(waiting ? { askAgainAt: iso(same.askAgainAt) } : {}) }] };
}

/** The people in a company who are owners or admins, from its member rows (the mirror), bounded. */
async function adminIds(ctx: CompanyJoinContext, companyId: string): Promise<string[]> {
  const pk = companyScoped(companyId, "MEMBERS");
  const ids: string[] = [];
  let after: Record<string, unknown> | undefined;
  for (let page = 0; page < ADMIN_PAGES; page++) {
    const answer = await ctx.documentClient.send(new QueryCommand({ TableName: ctx.signInTableName, KeyConditionExpression: "pk = :pk", ExpressionAttributeValues: { ":pk": pk }, ConsistentRead: true, Limit: ADMIN_PAGE,
      ...(after === undefined ? {} : { ExclusiveStartKey: after }) })).catch(() => { throw unavailable(); }) as { Items?: Array<Record<string, unknown>>; LastEvaluatedKey?: Record<string, unknown> };
    if (!Array.isArray(answer.Items)) throw unavailable();
    for (const row of answer.Items) {
      if (row["pk"] === pk && typeof row["personId"] === "string" && isJoinPersonId(row["personId"]) && row["revokedAt"] === undefined && (row["role"] === "owner" || row["role"] === "admin") && row["companyId"] === companyId) ids.push(row["personId"]);
    }
    if (answer.LastEvaluatedKey === undefined) return ids;
    after = answer.LastEvaluatedKey;
  }
  return ids;
}

async function viewOfRequest(ctx: CompanyJoinContext, row: JoinRequestRow, admins: number | undefined): Promise<JoinOwnRequest | undefined> {
  const name = await companyRecordName(ctx, row.companyId).catch(() => undefined);
  if (name === null || name === undefined) return undefined;
  const now = Math.floor(ctx.now() / 1000);
  const status = effectiveJoinStatus(row, now);
  return { companyId: row.companyId, companyName: name, status, requestedAt: row.requestedAt, expiresAt: iso(row.validUntil),
    ...(status === "pending" || row.askAgainAt <= now ? {} : { askAgainAt: iso(row.askAgainAt) }), adminCount: admins ?? 0 };
}

async function ownRequests(ctx: CompanyJoinContext, caller: DeveloperCaller): Promise<JoinOwnRequests> {
  const rows = (await ownRows(ctx, caller.developerId)).sort((a, b) => (a.requestedAt < b.requestedAt ? 1 : -1)).slice(0, 10);
  const requests: JoinOwnRequest[] = [];
  for (const row of rows) {
    const pending = effectiveJoinStatus(row, Math.floor(ctx.now() / 1000)) === "pending";
    const view = await viewOfRequest(ctx, row, pending ? (await adminIds(ctx, row.companyId)).length : undefined);
    if (view !== undefined) requests.push(view);
  }
  return { requests };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------- the person's writes

const REFUSALS: Record<string, () => Error> = {
  already_member: () => agentXError("ALREADY_IN_ORG", JOIN_WORDS.alreadyInCompany),
  membership_ended: () => agentXError("FORBIDDEN", JOIN_WORDS.endedMembership),
  too_many_open: () => agentXError("TOO_MANY_REQUESTS", JOIN_WORDS.tooManyOpen),
  ask_again_later: () => agentXError("TOO_MANY_REQUESTS", JOIN_WORDS.askAgainLater),
  rate_limited: () => agentXError("TOO_MANY_REQUESTS", JOIN_WORDS.tooFast),
  not_found: notFound, closed: notFound, use_join: notFound,
};
function refusalOf(reply: Extract<JoinReply, { ok: false }>): Error { return (REFUSALS[reply.error] ?? unavailable)(); }

async function join(ctx: CompanyJoinContext, caller: DeveloperCaller, request: AdaptedHttpRequest): Promise<JoinOutcome> {
  const body = JoinBodySchema.safeParse(bodyOf(request));
  if (!body.success) throw agentXError("CONFIG_INVALID", JOIN_WORDS.invalid);
  // The offer below asks Slack with the company's own bot token, so an ask is counted as a look first (the same hourly count as "found"): a wrong company id costs a look too.
  const tried = await ctx.forward({ kind: "company-join-try", personId: caller.developerId });
  if (!tried.ok) throw tried.error === "rate_limited" ? agentXError("TOO_MANY_REQUESTS", JOIN_WORDS.tooFast) : unavailable();
  const state = await membershipState(ctx, caller.developerId);
  if (state === "live") throw agentXError("ALREADY_IN_ORG", JOIN_WORDS.alreadyInCompany);
  if (state === "ended") throw agentXError("FORBIDDEN", JOIN_WORDS.endedMembership);
  // The company in the body is only ever compared with what this person's own sign-in proves; a different one is the same "not found" as any other.
  const offer = await offerFor(ctx, caller.developerId);
  if (offer === undefined || offer.companyId !== body.data.companyId) throw notFound();
  if (offer.policy === "auto_join") {
    const reply = await ctx.forward({ kind: "company-join-auto", companyId: offer.companyId, personId: caller.developerId, signal: offer.signal });
    if (!reply.ok) throw refusalOf(reply);
    companyLog(offer.companyId, ctx.log)({ event: "company.joined_auto", person: caller.developerId });
    return { outcome: "joined", companyId: offer.companyId, companyName: offer.companyName, role: "member" };
  }
  const reply = await ctx.forward({ kind: "company-join-request", companyId: offer.companyId, personId: caller.developerId, signal: offer.signal, defaultPolicy: offer.defaultPolicy });
  if (!reply.ok) throw refusalOf(reply);
  const row = (await ownRows(ctx, caller.developerId)).find((candidate) => candidate.companyId === offer.companyId);
  const view = row === undefined ? undefined : await viewOfRequest(ctx, row, (await adminIds(ctx, offer.companyId)).length);
  if (view === undefined) throw unavailable();
  if (reply.created === true) await tellAdmins(ctx, offer, row!.name);
  return { outcome: "requested", request: view };
}

async function cancelOwn(ctx: CompanyJoinContext, caller: DeveloperCaller, raw: string, request: AdaptedHttpRequest): Promise<{ cancelled: true }> {
  const companyId = OrgIdSchema.safeParse(raw);
  if (!companyId.success) throw agentXError("NOT_FOUND", JOIN_WORDS.notFoundRequest);
  if (!NoBody.safeParse(bodyOf(request)).success) throw agentXError("CONFIG_INVALID", JOIN_WORDS.invalid);
  const reply = await ctx.forward({ kind: "company-join-cancel", companyId: companyId.data, personId: caller.developerId });
  if (reply.ok) return { cancelled: true };
  throw reply.error === "not_found" ? agentXError("NOT_FOUND", JOIN_WORDS.notFoundRequest) : refusalOf(reply);
}

/** Best effort: a Slack message to each owner or admin who linked their Slack in the company's workspace. Never blocks or fails the request. */
async function tellAdmins(ctx: CompanyJoinContext, offer: Offer, personName: string): Promise<void> {
  const slack = ctx.slack;
  if (slack === undefined) return;
  try {
    const admins = (await adminIds(ctx, offer.companyId)).slice(0, 50);
    const users = (await slack.linkedSlackUsers(offer.companyId, offer.signal.teamId, admins)).slice(0, JOIN_NOTIFY_ADMINS_MAX);
    const link = ctx.webAppOrigin === undefined ? undefined : `${ctx.webAppOrigin}/app/people`;
    // Both names are made plain for Slack: a company name is free text its admins chose, and `<...>` would be a link or a mention in a Slack message.
    const text = JOIN_WORDS.adminDm(safeJoinName(personName), safeJoinName(offer.companyName), link);
    for (const user of users) await slack.directMessage(offer.companyId, offer.signal.teamId, user, text);
  } catch { try { companyLog(offer.companyId, ctx.log)({ event: "company.join_admin_notice_failed", level: "error" }); } catch { /* a log sink that fails never fails the request */ } }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------- the admin's side

/** The caller's live company, only for an owner or admin. A person in no company, a removed one and a plain member are the same refusal. */
async function adminOf(ctx: CompanyJoinContext, caller: DeveloperCaller): Promise<{ companyId: string }> {
  const row = await getRow(ctx, membershipKey(caller.developerId));
  const member = Membership.safeParse(row);
  if (!member.success || member.data.personId !== caller.developerId || member.data.revokedAt !== undefined || !roleMay(member.data.role, "company.join.manage")) throw agentXError("FORBIDDEN", JOIN_WORDS.notAllowed);
  return { companyId: member.data.companyId };
}

async function adminView(ctx: CompanyJoinContext, companyId: string): Promise<JoinAdminView> {
  const [stored, team] = await Promise.all([policyOf(ctx, companyId), ctx.slack?.connectedTeam(companyId)]);
  const slackConnected = team !== undefined;
  const now = Math.floor(ctx.now() / 1000);
  const pending = (await readCompanyJoinRequests(ctx.documentClient, ctx.signInTableName, companyId).catch(() => { throw unavailable(); }))
    .filter((row) => effectiveJoinStatus(row, now) === "pending").sort((a, b) => (a.requestedAt < b.requestedAt ? -1 : 1));
  return {
    policy: stored?.policy ?? defaultJoinPolicy(slackConnected), policyIsDefault: stored?.policy === undefined, discoverable: stored?.discoverable ?? true, slackConnected, pendingCount: pending.length,
    requests: pending.slice(0, 100).map((row) => ({ personId: row.personId, name: row.name, ...(row.email === undefined ? {} : { email: row.email }), method: "Slack" as const, signal: "In your Slack workspace" as const,
      requestedAt: row.requestedAt, expiresAt: iso(row.validUntil) })),
  };
}

async function setPolicy(ctx: CompanyJoinContext, companyId: string, caller: DeveloperCaller, request: AdaptedHttpRequest): Promise<JoinAdminView> {
  const body = JoinPolicySaveSchema.safeParse(bodyOf(request));
  if (!body.success) throw agentXError("CONFIG_INVALID", JOIN_WORDS.invalid);
  const reply = await ctx.forward({ kind: "company-join-policy-set", companyId, createdBy: caller.developerId,
    ...(body.data.policy === undefined ? {} : { policy: body.data.policy }), ...(body.data.discoverable === undefined ? {} : { discoverable: body.data.discoverable }) });
  if (!reply.ok) throw reply.error === "forbidden" ? agentXError("FORBIDDEN", JOIN_WORDS.notAllowed) : unavailable();
  companyLog(companyId, ctx.log)({ event: "company.join_policy_set", actor: caller.developerId });
  return adminView(ctx, companyId);
}

/** The pending request of this person in this company, or the refusal in plain words (not there, expired, or already answered). */
async function pendingRequestOf(ctx: CompanyJoinContext, companyId: string, personId: string): Promise<JoinRequestRow> {
  const row = (await readCompanyJoinRequests(ctx.documentClient, ctx.signInTableName, companyId).catch(() => { throw unavailable(); })).find((candidate) => candidate.personId === personId);
  if (row === undefined) throw agentXError("NOT_FOUND", JOIN_WORDS.notFoundRequest);
  const status = effectiveJoinStatus(row, Math.floor(ctx.now() / 1000));
  if (status === "expired") throw agentXError("CHANGE_STALE", JOIN_WORDS.expired);
  if (status !== "pending") throw agentXError("CHANGE_STALE", JOIN_WORDS.alreadyDecided);
  return row;
}

/** The person's Slack standing, read again just now before an approval: the workspace is still this company's, and the account is still a full member. */
async function recheckSlack(ctx: CompanyJoinContext, companyId: string, row: JoinRequestRow): Promise<void> {
  const slack = ctx.slack;
  if (slack === undefined) throw unavailable();
  if (await slack.companyOfTeam(row.signal.teamId) !== companyId || await slack.connectedTeam(companyId) !== row.signal.teamId) throw agentXError("FORBIDDEN", JOIN_WORDS.noLongerInSlack);
  const kind = await slack.memberKind(companyId, row.signal.teamId, row.signal.slackUserId);
  if (kind === "unknown") throw agentXError("RUNTIME_UNAVAILABLE", JOIN_WORDS.slackUnreachable);
  if (kind !== "full") throw agentXError("FORBIDDEN", JOIN_WORDS.noLongerInSlack);
}

/** What the sign-in service's refusal of a decision says, in the words the person at the screen reads. */
const DECIDE_REFUSALS: Readonly<Record<string, () => ReturnType<typeof agentXError>>> = {
  forbidden: () => agentXError("FORBIDDEN", JOIN_WORDS.notAllowed),
  own_request: () => agentXError("FORBIDDEN", JOIN_WORDS.ownRequest),
  already_decided: () => agentXError("CHANGE_STALE", JOIN_WORDS.alreadyDecided),
  expired: () => agentXError("CHANGE_STALE", JOIN_WORDS.expired),
  requester_gone: () => agentXError("CHANGE_STALE", JOIN_WORDS.requesterGone),
  not_found: () => agentXError("NOT_FOUND", JOIN_WORDS.notFoundRequest),
  already_member: () => agentXError("CHANGE_STALE", JOIN_WORDS.alreadyDecided),
  membership_ended: () => agentXError("CHANGE_STALE", JOIN_WORDS.alreadyDecided),
  closed: () => agentXError("FORBIDDEN", JOIN_WORDS.joinOff),
};

async function decideRequest(ctx: CompanyJoinContext, companyId: string, caller: DeveloperCaller, rawPerson: string, decision: "approve" | "decline", request: AdaptedHttpRequest): Promise<{ decided: "approved" | "declined" }> {
  if (!isJoinPersonId(rawPerson)) throw agentXError("NOT_FOUND", JOIN_WORDS.notFoundRequest);
  if (!NoBody.safeParse(bodyOf(request)).success) throw agentXError("CONFIG_INVALID", JOIN_WORDS.invalid);
  if (rawPerson === caller.developerId) throw agentXError("FORBIDDEN", JOIN_WORDS.ownRequest);
  const row = await pendingRequestOf(ctx, companyId, rawPerson);
  if (decision === "approve") await recheckSlack(ctx, companyId, row);
  const reply = await ctx.forward({ kind: "company-join-decide", companyId, personId: rawPerson, createdBy: caller.developerId, decision, ...(decision === "approve" ? { slackCheck: "full_member" } : {}) });
  if (!reply.ok) throw (DECIDE_REFUSALS[reply.error] ?? unavailable)();
  companyLog(companyId, ctx.log)({ event: decision === "approve" ? "company.join_approved" : "company.join_declined", actor: caller.developerId, person: rawPerson });
  await tellPerson(ctx, companyId, row, decision);
  return { decided: decision === "approve" ? "approved" : "declined" };
}

/** Best effort: the person hears the answer in Slack too (they also see it on their own screen). */
async function tellPerson(ctx: CompanyJoinContext, companyId: string, row: JoinRequestRow, decision: "approve" | "decline"): Promise<void> {
  const slack = ctx.slack;
  if (slack === undefined) return;
  try {
    const name = await companyRecordName(ctx, companyId);
    if (name === null) return;
    const plain = safeJoinName(name);
    await slack.directMessage(companyId, row.signal.teamId, row.signal.slackUserId, decision === "approve" ? JOIN_WORDS.approvedDm(plain) : JOIN_WORDS.declinedDm(plain));
  } catch { /* a message that cannot be sent changes nothing: the answer is on the person's own screen */ }
}

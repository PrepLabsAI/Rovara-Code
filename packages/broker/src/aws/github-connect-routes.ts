// Guided onboarding PR 1 (designs-2026-10-30/guided-onboarding-design.md section 3a; DEC 254l item 3): a company owner or admin connects the company's
// GitHub App installation, and Code binds it only after the person proved, with a GitHub user authorization, that they control that installation.
//
//   POST /v1/dev/company/github/connect   {}                                              owner/admin: a single-use state and the two GitHub addresses
//   POST /v1/dev/company/github/claim     { state, code?, installationId?, setupAction? }  owner/admin: spend the state, check GitHub, bind or list
//   POST /v1/dev/company/github/choose    { ticket, installationId }                      owner/admin: bind one installation from a claim's checked list
//   GET  /v1/dev/company/github                                                           any member: the company's bound installations (no tokens), each with its account and status; owner/admin also the installation ids
//                                                                                         and which of Rovara's permissions an installation still lacks (a stored snapshot, no GitHub call)
//   DELETE /v1/dev/company/github/{installationId}                                        owner: unbind (guided onboarding PR 3)
//
// Rules (design section 3, the common brief's shared security rules):
//   - The company and role are the caller's LIVE membership (sign-in table), read at every call; never a body, query, header or token claim.
//   - State and ticket: 32 random bytes, stored only as sha256 with company, person, session, provider and a 10-minute expiry; spent once, conditionally
//     on all of those. Cloud also binds the state to its own cookie.
//   - The installation id GitHub's redirect carries is NOT trusted: the GitHub user token from `code` must show the person controls it
//     (plugins/code-host/github/user-authorization.ts: their own User account, or an Organization where they are an active admin) and that it is this App's.
//     The user token is never stored, logged or returned.
//   - Everything before that check passes is ONE answer (403 "Start again from Rovara."), so nothing tells whether an id exists or is bound.
//     After it: 409 when the installation is another company's; idempotent 200 when it is already this company's.
//   - Binding: GithubInstallationBindings.claimPerson (conditional, first binder wins, audit row naming the person) plus a company log line.
//   - Guided onboarding PR 3 (design section 3a "Wrong org", "Uninstalled or suspended"; DEC 254l item 2): each installation's status (active, suspended, uninstalled: GitHub's
//     webhook marks it, github-lifecycle.ts); a claim of this company's uninstalled or suspended installation reconnects it. Disconnect: a LIVE owner
//     (as the member routes), refused (409, naming only this company's projects) while any of the company's projects uses a repository on it; another
//     company's installation and an unknown one are the same 404; otherwise one conditional transaction unbinds it with an audit row naming the person, and the answer carries
//     GitHub's page where the installation itself is removed.
import { createHash, randomBytes } from "node:crypto";
import { GetCommand, PutCommand, UpdateCommand, type TransactWriteCommandInput } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { routeNotServed, agentXError, companyLog, ON_THE_WEBSITE_MESSAGE, OrgIdSchema, type GithubPermissionLevel } from "@agentx/contracts";
import { githubConnectionsView } from "./github-connection-view.js";
import { failureFields } from "./failure-fields.js";
import { Membership, membershipKey } from "./company-check.js";
import { githubUninstallUrl, projectsUsingInstallation } from "./github-lifecycle.js";
import type { DeveloperCaller } from "./developer-routes.js";
import { SESSION_BINDING_PATTERN, sameSessionBinding, sessionBindingOf } from "../developer/session-binding.js";
import type { AdaptedHttpRequest } from "./lambda.js";
import type { GitHubInstallation } from "../plugins/code-host/github/client.js";
import type { ControlledInstallation } from "../plugins/code-host/github/user-authorization.js";
import type { GithubInstallationBindings, PersonClaimOutcome } from "./github-credentials.js";
import { CompanyRecord, companyKey } from "../developer/company-membership.js";
import { endedByAdmin } from "../developer/store.js";
import { directGithubSession, githubPersonId } from "../developer/github-signup.js";
import { roleMay } from "../developer/role-may.js";

export const GITHUB_CONNECT_PATH = "/v1/dev/company/github";
export const START_AGAIN = "Start again from Rovara.";
export const GITHUB_TAKEN = "This GitHub account is already connected to a different Rovara company.";
export const CONNECT_ADMIN_ONLY = "Only a company owner or admin can connect GitHub.";
export const CONNECT_NOT_SET_UP = "Connecting GitHub isn't set up on this Rovara yet. Ask the Rovara team.";
export const CONNECT_UNAVAILABLE = "GitHub could not be connected just now. Start again from Rovara.";
export const CONNECTIONS_UNAVAILABLE = "The company's GitHub connections could not be read just now; try again.";
export const DISCONNECT_OWNER_ONLY = "Only a company owner can disconnect GitHub.";
export const CONNECTION_NOT_FOUND = "That GitHub connection was not found.";
export const DISCONNECT_UNAVAILABLE = "GitHub could not be disconnected just now; try again.";
/** The 409 when projects still use the installation: their names (this company's only; project names are lowercase letters, digits and hyphens). */
export const githubInUseMessage = (projects: readonly string[]) => `Projects still use this GitHub connection: ${projects.join(", ")}. Remove its repositories from them first.`;
const SIGN_IN_AGAIN = "your Rovara sign-in has ended; run agentx login <url> again";

/** How long a state or a ticket lives. */
export const GITHUB_CONNECT_TTL_SECONDS = 600;
const STATE_PROVIDER = "github-install";
const TICKET_PROVIDER = "github-install-ticket";

export interface GithubConnectWiring {
  bindings: Pick<GithubInstallationBindings, "claimPerson" | "companyInstallations" | "ownersOf" | "disconnect" | "recordPermissions">;
  github: {
    appSlug(): Promise<string>;
    /** What the installation has been granted, as GitHub says now (the App's installation read). Absent in a wiring that cannot ask; a failure never fails a claim. */
    installation?(installationId: number): Promise<GitHubInstallation>;
    installationPermissions?(installationId: number): Promise<Record<string, GithubPermissionLevel> | undefined>;
    oauthClient(): Promise<{ clientId: string; clientSecret: string } | undefined>;
    userControlledInstallations(code: string): Promise<{ user: { id: number; login: string }; installations: ControlledInstallation[] }>;
  };
  /** The broker's log sink; every line goes through companyLog. Event names and ids only. */
  log: (entry: Record<string, unknown>) => void;
  /** Tests only: the 32 random bytes of a state or ticket. */
  random?: () => Buffer;
}

export interface GithubConnectContext {
  documentClient: { send(command: unknown): Promise<unknown> };
  /** The State table (states, tickets, bindings). */
  tableName: string;
  /** The sign-in table (memberships, people). */
  signInTableName: string;
  now: () => number;
  wiring: GithubConnectWiring;
}

const CONNECT = `${GITHUB_CONNECT_PATH}/connect`;
const CLAIM = `${GITHUB_CONNECT_PATH}/claim`;
const CHOOSE = `${GITHUB_CONNECT_PATH}/choose`;

/** One installation's path (DELETE); anything after the prefix that is not one path segment is not this module's. */
const INSTALLATION_PATH = /^\/v1\/dev\/company\/github\/([^/]+)$/;

/** Whether this module answers the path (the dispatcher sends it here before anything is read). */
export function isGithubConnectPath(path: string): boolean {
  return path === GITHUB_CONNECT_PATH || INSTALLATION_PATH.test(path);
}

const Secret = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const InstallationId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const ConnectBody = z.object({}).strict();
const ClaimBody = z.object({
  state: Secret,
  code: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),
  installationId: InstallationId.optional(),
  setupAction: z.enum(["install", "update", "request"]).optional(),
}).strict();
const ChooseBody = z.object({ ticket: Secret, installationId: InstallationId }).strict();
const Stored = z.object({
  entityType: z.literal("GITHUB_CONNECT_STATE"), provider: z.enum([STATE_PROVIDER, TICKET_PROVIDER]), status: z.literal("live"),
  companyId: OrgIdSchema, personId: z.string().regex(/^[a-f0-9]{64}$/), sessionBinding: z.string().regex(SESSION_BINDING_PATTERN),
  createdAt: z.iso.datetime(), expiresAt: z.number().int().positive(),
  githubUser: z.object({ id: InstallationId, login: z.string().min(1).max(39) }).strict().optional(),
  installations: z.array(z.object({ installationId: InstallationId, accountLogin: z.string().min(1).max(39), accountType: z.enum(["User", "Organization"]), suspended: z.boolean() }).strict()).max(100).optional(),
});

const startAgain = () => agentXError("FORBIDDEN", START_AGAIN);
const hashOf = (secret: string) => createHash("sha256").update(secret, "utf8").digest("hex");
const keyOf = (secret: string) => ({ pk: `GITHUB_CONNECT#${hashOf(secret)}`, sk: "META" });

function body(request: AdaptedHttpRequest): unknown {
  if (request.body === undefined || request.body === "") return {};
  try { return JSON.parse(request.body) as unknown; } catch { return undefined; }
}

/** The caller's live membership in `companyId`, or 401. */
async function liveMembership(ctx: GithubConnectContext, caller: DeveloperCaller, companyId: string): Promise<z.infer<typeof Membership>> {
  try {
    const response = await ctx.documentClient.send(new GetCommand({ TableName: ctx.signInTableName, Key: membershipKey(caller.developerId), ConsistentRead: true })) as { Item?: unknown };
    const member = Membership.parse(response.Item);
    if (member.personId !== caller.developerId || member.companyId !== companyId || member.revokedAt !== undefined || !OrgIdSchema.safeParse(companyId).success) throw new Error("membership");
    return member;
  } catch { throw agentXError("AUTH_REQUIRED", SIGN_IN_AGAIN); }
}

/** Mints and stores (hashed) a state or a ticket for this company, person and session. */
/** The state rows keep a digest of the caller's sign-in session, so a caller with none (a registered service's own token has no sign-in session) never mints or spends one. */
const sessionBindingOfCaller = (caller: DeveloperCaller): string => {
  if (typeof caller.sessionId !== "string" || caller.sessionId === "") throw agentXError("AUTH_REQUIRED", SIGN_IN_AGAIN);
  return sessionBindingOf(caller.sessionId);
};

async function mint(ctx: GithubConnectContext, who: { companyId: string; personId: string; sessionBinding: string }, provider: typeof STATE_PROVIDER | typeof TICKET_PROVIDER,
  extra: Record<string, unknown> = {}): Promise<{ secret: string; expiresAt: number }> {
  const bytes = ctx.wiring.random?.() ?? randomBytes(32);
  if (bytes.length !== 32) throw new Error("random");
  const secret = bytes.toString("base64url");
  const nowMs = ctx.now();
  const expiresAt = Math.floor(nowMs / 1000) + GITHUB_CONNECT_TTL_SECONDS;
  await ctx.documentClient.send(new PutCommand({ TableName: ctx.tableName, Item: { ...keyOf(secret), entityType: "GITHUB_CONNECT_STATE", provider, status: "live",
    ...who, createdAt: new Date(nowMs).toISOString(), expiresAt, ...extra }, ConditionExpression: "attribute_not_exists(pk)" }));
  return { secret, expiresAt };
}

/** Spends a live state or ticket once, only for the same company, person, session and provider, before its expiry. Undefined for anything else. */
async function spend(ctx: GithubConnectContext, secret: string, who: { companyId: string; personId: string; sessionBinding: string }, provider: typeof STATE_PROVIDER | typeof TICKET_PROVIDER): Promise<z.infer<typeof Stored> | undefined> {
  try {
    const key = keyOf(secret);
    const nowSeconds = Math.floor(ctx.now() / 1000);
    const response = await ctx.documentClient.send(new GetCommand({ TableName: ctx.tableName, Key: key, ConsistentRead: true })) as { Item?: unknown };
    const row = Stored.parse(response.Item);
    if (row.provider !== provider || row.companyId !== who.companyId || row.personId !== who.personId || !sameSessionBinding(row.sessionBinding, who.sessionBinding) || row.expiresAt <= nowSeconds) return undefined;
    await ctx.documentClient.send(new UpdateCommand({ TableName: ctx.tableName, Key: key,
      UpdateExpression: "SET #status = :used, usedAt = :at",
      ConditionExpression: "#status = :live AND #provider = :provider AND companyId = :company AND personId = :person AND sessionBinding = :session AND expiresAt > :now",
      ExpressionAttributeNames: { "#status": "status", "#provider": "provider" },
      ExpressionAttributeValues: { ":used": "used", ":live": "live", ":at": new Date(ctx.now()).toISOString(), ":provider": provider,
        ":company": who.companyId, ":person": who.personId, ":session": who.sessionBinding, ":now": nowSeconds } }));
    return row;
  } catch { return undefined; }
}

/**
 * Keeps what GitHub says the installation has been granted (the App's installation read) on its binding, for the company's "missing permissions" line. Best effort: the claim has
 * already succeeded, so a GitHub or store failure leaves the last snapshot (or none) and says nothing.
 */
async function snapshotPermissions(ctx: GithubConnectContext, installationId: number, accountLogin: string, current?: GitHubInstallation): Promise<void> {
  try {
    const permissions = current === undefined ? await ctx.wiring.github.installationPermissions?.(installationId) : current.permissions;
    if (permissions !== undefined) await ctx.wiring.bindings.recordPermissions(installationId, permissions, accountLogin);
  } catch (error) {
    // The snapshot is refreshed by the next claim, GitHub's installation webhook or the reconciler's daily refresh; the log names the error's class only (never a token or GitHub's words).
    try { ctx.wiring.log({ event: "github.permissions_snapshot_failed", installationId, ...failureFields(error) }); } catch { /* the log never fails a claim */ }
  }
}

type ClaimCheck = NonNullable<NonNullable<TransactWriteCommandInput["TransactItems"]>[number]["ConditionCheck"]>;
function requireMatchingGithubAccount(caller: DeveloperCaller, personId: string, githubUserId: number | undefined): void {
  if (caller.amr !== "github" || (githubUserId !== undefined && githubPersonId(githubUserId) !== personId)) throw startAgain();
}
/** A capped workspace's original creator must still own it. An organization installation can have a different account id.
 * Compare the human from App authorization, including on a re-claim or ticket choice. Never trust a browser-supplied login. */
async function creatorChecks(ctx: GithubConnectContext, caller: DeveloperCaller, member: z.infer<typeof Membership>, control?: { userId: number; installation?: InstallationChoice }): Promise<{ checks: ClaimCheck[]; current: GitHubInstallation | undefined }> {
  const { companyId, personId } = member;
  if (!/^org_(?:plg1|inv1)/u.test(companyId)) return { checks: [], current: undefined };
  if (member.role !== "owner" || caller.webApp !== true || caller.clientId === undefined) throw startAgain();
  const requireGithubProof = companyId.startsWith("org_plg1") || caller.amr === "github";
  if (requireGithubProof) requireMatchingGithubAccount(caller, personId, control?.userId);
  // The session can expire while GitHub answers. Read and time the identity checks after that external call.
  const current = control?.installation === undefined ? undefined : await activeInstallation(ctx, control.installation, control.userId);
  const { sessionKey, developerKey, proof, sessionsEndedAt, TableName } = await liveCreator(ctx, caller, member, requireGithubProof);
  const checks: ClaimCheck[] = [
    { TableName, Key: membershipKey(personId), ConditionExpression: "companyId = :company AND personId = :person AND #role = :owner AND attribute_not_exists(revokedAt)",
      ExpressionAttributeNames: { "#role": "role" }, ExpressionAttributeValues: { ":company": companyId, ":person": personId, ":owner": "owner" } },
    { TableName, Key: companyKey(companyId), ConditionExpression: "companyId = :company AND selfServedBy = :person AND #status = :active",
      ExpressionAttributeNames: { "#status": "status" }, ExpressionAttributeValues: { ":company": companyId, ":person": personId, ":active": "active" } },
    { TableName, Key: sessionKey, ConditionExpression: "developerId = :person AND companyId = :company AND clientId = :client AND amr = :method AND endsAt > :now AND attribute_not_exists(revokedAt)"
        + (requireGithubProof ? " AND githubPrimaryHash = :hash AND attribute_not_exists(signedInId) AND attribute_not_exists(joinedByInvite) AND attribute_not_exists(reviewExpiresAt)" : ""),
      ExpressionAttributeValues: { ":person": personId, ":company": companyId, ":client": caller.clientId, ":method": caller.amr, ":now": Math.floor(ctx.now() / 1000),
        ...(requireGithubProof ? { ":hash": proof!.session.githubPrimaryHash } : {}) } },
    { TableName, Key: developerKey, ConditionExpression: "revoked = :no AND attribute_not_exists(mergedInto)" + (requireGithubProof ? " AND #provider = :method AND issuer = :issuer AND subject = :subject AND email = :email AND attribute_not_exists(unlinkedAt) AND attribute_not_exists(unlinkedCompany) AND attribute_not_exists(unlinkedFrom)" : "")
        + (sessionsEndedAt === undefined ? " AND attribute_not_exists(sessionsEndedAt)" : " AND sessionsEndedAt = :ended"),
      ...(requireGithubProof ? { ExpressionAttributeNames: { "#provider": "provider" } } : {}),
      ExpressionAttributeValues: { ":no": false, ...(requireGithubProof ? { ":method": "github", ":issuer": proof!.person.issuer, ":subject": proof!.person.subject, ":email": proof!.person.email } : {}),
        ...(sessionsEndedAt === undefined ? {} : { ":ended": sessionsEndedAt }) } },
  ];
  return { checks, current };
}

async function liveCreator(ctx: GithubConnectContext, caller: DeveloperCaller, member: z.infer<typeof Membership>, requireGithubProof: boolean) {
  const { companyId, personId } = member;
  const TableName = ctx.signInTableName;
  const sessionKey = { pk: `SESSION#${caller.sessionId}`, sk: "META" };
  const developerKey = { pk: `DEVELOPER#${personId}`, sk: "META" };
  const read = async (Key: { pk: string; sk: string }) => ((await ctx.documentClient.send(new GetCommand({ TableName, Key, ConsistentRead: true }))) as { Item?: unknown }).Item;
  const [raw, session, developer] = await Promise.all([read(companyKey(companyId)), read(sessionKey), read(developerKey)]).catch(() => { throw agentXError("RUNTIME_UNAVAILABLE", CONNECT_UNAVAILABLE); });
  const record = CompanyRecord.safeParse(raw);
  if (!record.success || record.data.companyId !== companyId || record.data.selfServedBy !== personId) throw startAgain();
  const live = z.object({ entityType: z.literal("DEVELOPER"), sessionsEndedAt: z.iso.datetime().optional(), revoked: z.literal(false), mergedInto: z.undefined().optional() }).safeParse(developer);
  const current = z.object({ entityType: z.literal("SESSION"), developerId: z.literal(personId), sessionId: z.literal(caller.sessionId), companyId: z.literal(companyId),
    clientId: z.literal(caller.clientId), amr: z.literal(caller.amr), revokedAt: z.undefined().optional(), startedAt: z.iso.datetime(), keptAt: z.iso.datetime().optional(), endsAt: z.number().int() }).safeParse(session);
  if (!live.success || !current.success || current.data.endsAt <= Math.floor(ctx.now() / 1000)
    || endedByAdmin(current.data.keptAt ?? current.data.startedAt, live.data.sessionsEndedAt)) throw startAgain();
  const { sessionsEndedAt } = live.data;
  const proof = directGithubSession({ session, developer, personId, sessionId: caller.sessionId, now: ctx.now() });
  if (requireGithubProof && (proof?.session.companyId !== companyId || proof.session.clientId !== caller.clientId)) throw startAgain();
  return { sessionKey, developerKey, proof, sessionsEndedAt, TableName };
}

type InstallationChoice = { installationId: number; accountLogin: string; accountType: string; suspended?: boolean };
async function activeInstallation(ctx: GithubConnectContext, installation: InstallationChoice, githubUserId: number): Promise<GitHubInstallation> {
  let current: GitHubInstallation;
  // A ticket can be up to ten minutes old. Check suspension and ownership against the App now, not just at authorization.
  if (installation.suspended !== false || ctx.wiring.github.installation === undefined) throw startAgain();
  try { current = await ctx.wiring.github.installation(installation.installationId); }
  catch { throw agentXError("RUNTIME_UNAVAILABLE", CONNECT_UNAVAILABLE); }
  if (current.id !== installation.installationId || current.suspendedAt !== null || current.account.type !== installation.accountType
    || current.account.login !== installation.accountLogin || (current.account.type === "User" && current.account.id !== githubUserId)) throw startAgain();
  return current;
}

/** Binds one checked installation, as the person. The answers after the GitHub check: connected (new or already this company's) or 409 taken. */
async function bind(ctx: GithubConnectContext, caller: DeveloperCaller, member: z.infer<typeof Membership>, installation: InstallationChoice, githubUser: { id: number; login: string }) {
  const { companyId, personId } = member;
  const { checks, current } = await creatorChecks(ctx, caller, member, { userId: githubUser.id, installation });
  let outcome: PersonClaimOutcome;
  try {
    outcome = await ctx.wiring.bindings.claimPerson(companyId, { installationId: installation.installationId, accountLogin: installation.accountLogin }, personId,
      { ...(checks.length === 0 ? {} : { checks }), ...(installation.accountType === "User" || installation.accountType === "Organization" ? { accountType: installation.accountType } : {}), ...(installation.suspended === true ? { suspended: true } : {}) });
  }
  catch { throw agentXError("RUNTIME_UNAVAILABLE", CONNECT_UNAVAILABLE); }
  if (outcome === "taken") throw agentXError("GITHUB_INSTALLATION_TAKEN", GITHUB_TAKEN);
  if (outcome === "bound") companyLog(companyId, ctx.wiring.log)({ event: "github.binding_claimed", installationId: installation.installationId, actor: personId });
  if (outcome === "reconnected") companyLog(companyId, ctx.wiring.log)({ event: "github.binding_reconnected", installationId: installation.installationId, actor: personId });
  await snapshotPermissions(ctx, installation.installationId, installation.accountLogin, current);
  if (checks.length > 0) {
    // A disconnect or webhook may have won after GitHub answered. Recheck the binding before Cloud considers a grant.
    const rows = await ctx.wiring.bindings.companyInstallations(companyId).catch(() => { throw agentXError("RUNTIME_UNAVAILABLE", CONNECT_UNAVAILABLE); });
    if (!rows.some((row) => row.installationId === installation.installationId && row.state === "active" && row.boundBy === personId)) throw startAgain();
  }
  return {
    status: "connected" as const, alreadyConnected: outcome === "already_bound",
    installation: { installationId: installation.installationId, accountLogin: installation.accountLogin, accountType: installation.accountType },
    githubUser,
  };
}

/**
 * The routes. The caller is authenticated and its route row (`full`) applied; `companyId` is its live membership's company (resolveCompany). The membership
 * row is read again here, so a role or company that changed since is what counts.
 */
export async function routeGithubConnect(ctx: GithubConnectContext, caller: DeveloperCaller, companyId: string, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  const member = await liveMembership(ctx, caller, companyId);
  // Only the paths that mint or spend a state ask for this: it refuses a caller with no sign-in session before anything is written or read.
  const whoOf = () => ({ companyId: member.companyId, personId: caller.developerId, sessionBinding: sessionBindingOfCaller(caller) });

  const one = INSTALLATION_PATH.exec(url.pathname);
  if (one !== null && url.pathname !== CONNECT && url.pathname !== CLAIM && url.pathname !== CHOOSE) {
    if (request.method !== "DELETE") throw routeNotServed("not found");
    return disconnect(ctx, member, caller.developerId, one[1]!, caller.webApp === true);
  }

  if (url.pathname === GITHUB_CONNECT_PATH) {
    if (request.method !== "GET") throw routeNotServed("not found");
    return readConnections(ctx, member.companyId, roleMay(member.role, "company.connect"));
  }
  if (request.method !== "POST") throw routeNotServed("not found");

  if (url.pathname === CONNECT) {
    if (!roleMay(member.role, "company.connect")) throw agentXError("FORBIDDEN", CONNECT_ADMIN_ONLY);
    await creatorChecks(ctx, caller, member);
    if (!ConnectBody.safeParse(body(request)).success) throw agentXError("CONFIG_INVALID", "connecting GitHub takes no body");
    let slug: string; let client: { clientId: string } | undefined;
    try { [slug, client] = await Promise.all([ctx.wiring.github.appSlug(), ctx.wiring.github.oauthClient()]); }
    catch { throw agentXError("RUNTIME_UNAVAILABLE", CONNECT_NOT_SET_UP); }
    if (client === undefined || !/^[A-Za-z0-9.]{1,64}$/.test(client.clientId)) throw agentXError("RUNTIME_UNAVAILABLE", CONNECT_NOT_SET_UP);
    let minted: { secret: string; expiresAt: number };
    const startWho = whoOf();
    try { minted = await mint(ctx, startWho, STATE_PROVIDER); } catch { throw agentXError("RUNTIME_UNAVAILABLE", CONNECT_UNAVAILABLE); }
    const state = encodeURIComponent(minted.secret);
    return {
      state: minted.secret, expiresAt: new Date(minted.expiresAt * 1000).toISOString(),
      installUrl: `https://github.com/apps/${encodeURIComponent(slug)}/installations/new?state=${state}`,
      authorizeUrl: `https://github.com/login/oauth/authorize?client_id=${encodeURIComponent(client.clientId)}&state=${state}`,
    };
  }

  // Claim and choose: every refusal before the GitHub check passes is the one answer.
  if (!roleMay(member.role, "company.connect")) throw startAgain();

  if (url.pathname === CLAIM) {
    const parsed = ClaimBody.safeParse(body(request));
    if (!parsed.success) throw startAgain();
    const input = parsed.data;
    const requested = input.setupAction === "request";
    if (requested ? input.installationId !== undefined : input.code === undefined) throw startAgain();
    if (await spend(ctx, input.state, whoOf(), STATE_PROVIDER) === undefined) throw startAgain();
    // GitHub sends "request" when the person asked their GitHub admin to install: nothing is installed yet, so nothing binds.
    if (requested) return { status: "requested" as const };
    let checked: Awaited<ReturnType<GithubConnectWiring["github"]["userControlledInstallations"]>>;
    try { checked = await ctx.wiring.github.userControlledInstallations(input.code!); } catch { throw startAgain(); }
    if (input.installationId !== undefined) {
      const installation = checked.installations.find((row) => row.installationId === input.installationId);
      if (installation === undefined) throw startAgain();
      return bind(ctx, caller, member, installation, checked.user);
    }
    await creatorChecks(ctx, caller, member, { userId: checked.user.id });
    // No id (already installed, installed from GitHub directly, or approved after a request): the person's installations, bound to nothing new.
    let owners: Array<string | undefined>;
    try { owners = checked.installations.length === 0 ? [] : await ctx.wiring.bindings.ownersOf(checked.installations.map((row) => row.installationId)); }
    catch { throw agentXError("RUNTIME_UNAVAILABLE", CONNECT_UNAVAILABLE); }
    const installations = checked.installations.map((row, index) => ({ ...row,
      connection: owners[index] === member.companyId ? "this_company" as const : owners[index] === undefined ? "unbound" as const : "another_company" as const }));
    let ticket: { secret: string; expiresAt: number };
    const ticketWho = whoOf();
    try { ticket = await mint(ctx, ticketWho, TICKET_PROVIDER, { githubUser: checked.user, installations: checked.installations }); }
    catch { throw agentXError("RUNTIME_UNAVAILABLE", CONNECT_UNAVAILABLE); }
    return { status: "choose" as const, ticket: ticket.secret, expiresAt: new Date(ticket.expiresAt * 1000).toISOString(), githubUser: checked.user, installations };
  }

  if (url.pathname === CHOOSE) {
    const parsed = ChooseBody.safeParse(body(request));
    if (!parsed.success) throw startAgain();
    const ticket = await spend(ctx, parsed.data.ticket, whoOf(), TICKET_PROVIDER);
    const installation = ticket?.installations?.find((row) => row.installationId === parsed.data.installationId);
    if (ticket?.githubUser === undefined || installation === undefined) throw startAgain();
    return bind(ctx, caller, member, installation, ticket.githubUser);
  }
  throw routeNotServed("not found");
}

/**
 * Any member: the company's bound installations, who connected each and when. No tokens; names only of the company's own people. Only an owner or admin (`mayFix`) is also given the
 * installation ids, the operator records and the missing-permission fields (github-connection-view.ts). Nothing here asks GitHub: the permissions are the stored snapshot.
 */
async function readConnections(ctx: GithubConnectContext, companyId: string, mayFix: boolean): Promise<unknown> {
  try {
    const rows = await ctx.wiring.bindings.companyInstallations(companyId);
    const people = [...new Set(rows.map((row) => row.boundBy).filter((by) => /^[a-f0-9]{64}$/.test(by)))];
    const names = new Map<string, string>();
    for (const personId of people) {
      // A name only while that person is still in this company; someone who left shows as an id.
      const membership = await ctx.documentClient.send(new GetCommand({ TableName: ctx.signInTableName, Key: membershipKey(personId), ConsistentRead: true })) as { Item?: unknown };
      const row = Membership.safeParse(membership.Item);
      if (!row.success || row.data.personId !== personId || row.data.companyId !== companyId || row.data.revokedAt !== undefined) continue;
      const response = await ctx.documentClient.send(new GetCommand({ TableName: ctx.signInTableName, Key: { pk: `DEVELOPER#${personId}`, sk: "META" }, ConsistentRead: true })) as { Item?: { displayName?: unknown } };
      const name = response.Item?.displayName;
      if (typeof name === "string" && name.length > 0 && name.length <= 200) names.set(personId, name);
    }
    return githubConnectionsView(rows, names, mayFix);
  } catch { throw agentXError("RUNTIME_UNAVAILABLE", CONNECTIONS_UNAVAILABLE); }
}

/**
 * Guided onboarding PR 3: an owner disconnects one of the company's installations. In order, so nothing is read for anyone who may not do it: a live owner (403),
 * the installation is this company's (else the one 404, the same for another company's and for none), no project of this company uses it (409 naming
 * them), then the conditional unbind with its audit row. The answer: GitHub's page where the installation itself is removed.
 */
async function disconnect(ctx: GithubConnectContext, member: z.infer<typeof Membership>, personId: string, rawId: string, webApp: boolean): Promise<unknown> {
  if (!roleMay(member.role, "company.disconnect")) throw agentXError("FORBIDDEN", DISCONNECT_OWNER_ONLY);
  // Owner DEC 254zzz99: a disconnect is made only from the Rovara website's own client (never the CLI's or an AI tool's token), after the owner rule.
  if (!webApp) throw agentXError("FORBIDDEN", ON_THE_WEBSITE_MESSAGE);
  const parsed = /^[1-9][0-9]{0,15}$/.test(rawId) ? InstallationId.safeParse(Number(rawId)) : undefined;
  if (parsed?.success !== true) throw agentXError("NOT_FOUND", CONNECTION_NOT_FOUND);
  const installationId = parsed.data;
  let rows: Awaited<ReturnType<GithubConnectWiring["bindings"]["companyInstallations"]>>;
  try { rows = await ctx.wiring.bindings.companyInstallations(member.companyId); } catch { throw agentXError("RUNTIME_UNAVAILABLE", DISCONNECT_UNAVAILABLE); }
  const row = rows.find((candidate) => candidate.installationId === installationId);
  if (row === undefined) throw agentXError("NOT_FOUND", CONNECTION_NOT_FOUND);
  let using: string[];
  // Unpinned repositories of an account the company also reaches through another, active installation are that one's.
  const ownerElsewhere = rows.some((other) => other.installationId !== installationId && other.state === "active" && other.accountLogin.toLowerCase() === row.accountLogin.toLowerCase());
  try { using = await projectsUsingInstallation({ documentClient: ctx.documentClient, tableName: ctx.tableName, now: ctx.now }, member.companyId, { installationId, accountLogin: row.accountLogin, ownerElsewhere }); }
  catch { throw agentXError("RUNTIME_UNAVAILABLE", DISCONNECT_UNAVAILABLE); }
  if (using.length > 0) throw agentXError("GITHUB_IN_USE", githubInUseMessage(using));
  let outcome: Awaited<ReturnType<GithubConnectWiring["bindings"]["disconnect"]>>;
  try { outcome = await ctx.wiring.bindings.disconnect(member.companyId, installationId, personId); } catch { throw agentXError("RUNTIME_UNAVAILABLE", DISCONNECT_UNAVAILABLE); }
  if (outcome.outcome === "not_found") throw agentXError("NOT_FOUND", CONNECTION_NOT_FOUND);
  companyLog(member.companyId, ctx.wiring.log)({ event: "github.binding_disconnected", installationId, actor: personId });
  return { status: "disconnected" as const, installationId, accountLogin: outcome.accountLogin, uninstallUrl: githubUninstallUrl(installationId, outcome.accountLogin, outcome.accountType) };
}

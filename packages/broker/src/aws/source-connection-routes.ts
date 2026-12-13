// CONNECTORS (design 3.4 and 3.9): the company's Connections routes, ONE set for every source connector, generated from the manifests. Linear's and Slack's own routes stay where they are; they appear here only as cards (their status read).
//
//   GET    /v1/dev/company/sources                               any member: one card per source (the connect form, the status, the webhook address a source asks for, what this reader may do)
//   POST   /v1/dev/company/sources/jira/connect                  owner or admin: { site, email, token }. The token is checked live and sealed; the webhook address and its secret are answered ONCE
//   DELETE /v1/dev/company/sources/jira                          owner: the connection, its secrets, the site's binding, the company's Jira sources and its Jira account links
//   GET|PUT|DELETE /v1/dev/company/sources/jira/projects/{project}   owner, admin or the project's admin: which Jira project (a key) and which trigger (a label, or assignment to Rovara) start work in a Rovara project
//   GET    /v1/dev/company/sources/jira/people                   owner or admin: the Jira accounts linked to members
//   PUT|DELETE /v1/dev/company/sources/jira/people/{personId}    owner or admin: link a Jira account to a member (matched by an admin), or remove the link
//   GET    /v1/dev/company/sources/jira/link                     any member: their OWN Jira link (is there one, who made it, whether it may decide)
//   POST   /v1/dev/company/sources/jira/link/confirm             any member: confirm their OWN link that an admin made. An admin's link serves intake and attribution; approve, reject, ask for changes, answer, merge and stop from a
//                                                                ticket comment need a link the member made or confirmed (the member says it is theirs: nobody else can).
// Every answer is built by Code; a secret is never in one (the webhook secret is the one exception, once, on the connect that made it).
import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { routeNotServed, agentXError, AgentXNameSchema, OrgIdSchema, IntakeChannelRefSchema, intakeSystemOf, type DocumentStore, type OrgId } from "@agentx/contracts";
import { connectionCards, type ConnectionStatusReader } from "../core/sources/cards.js";
import type { SourceConnections } from "../core/sources/connections.js";
import { JIRA_CONNECTOR, JIRA_WORDS, connectJira } from "../core/sources/jira-source.js";
import { JIRA_PROJECT_KEY } from "../plugins/tracker/jira/index.js";
import { SOURCE_REGISTRY } from "../core/sources/registry.js";
import { listAllIntakeSources, listIntakeSources, replaceIntakeSources } from "../core/intake/sources.js";
import { confirmAccountLink, linkAccount, linkMayDecide, listAccountLinks, personAccountLink, unlinkAccount, unlinkProviderForCompany } from "../core/people/account-links.js";
import { roleMay } from "../developer/role-may.js";
import { Membership, membershipKey } from "./company-check.js";
import type { DeveloperCaller } from "./developer-routes.js";
import type { AdaptedHttpRequest } from "./lambda.js";

export const SOURCES_PATH = "/v1/dev/company/sources";
const PROJECT_PATH = /^\/v1\/dev\/company\/sources\/jira\/projects\/([^/]+)$/;
const PERSON_PATH = /^\/v1\/dev\/company\/sources\/jira\/people\/([^/]+)$/;
const OWN_LINK_PATH = "/v1/dev/company/sources/jira/link";
export const isSourceConnectionsPath = (path: string): boolean => path === SOURCES_PATH || path === `${SOURCES_PATH}/jira` || path === `${SOURCES_PATH}/jira/connect` || path === `${SOURCES_PATH}/jira/people` || path === OWN_LINK_PATH || path === `${OWN_LINK_PATH}/confirm` || PROJECT_PATH.test(path) || PERSON_PATH.test(path);

export const SOURCE_WORDS = {
  adminOnly: "Only a company owner or admin can do that.",
  ownerOnly: "Only a company owner can disconnect Jira.",
  notConnected: JIRA_WORDS.notConnected,
  unavailable: "That could not be done just now. Try again.",
  projectNotFound: "project not found",
  personNotFound: "That person is not a member of this company.",
  accountTaken: "That Jira account is already linked to another member.",
  personHasAnother: "That member is already linked to another Jira account. Remove it first.",
  noLink: "No Jira account is linked to you here. Ask a company owner or admin to link it.",
} as const;

export interface SourceRoutesWiring {
  connections: SourceConnections;
  /** The one store of the intake sources and the account links. */
  store: DocumentStore;
  fetch: typeof fetch;
  now: () => number;
  log: (entry: Record<string, unknown>) => void;
  /** The address of the bell (Jira's webhook) for a company, shown to the admin on connect and on the card. */
  webhookAddress: (companyId: string, host: string | undefined) => string;
  /** By source id: the live status of one company's connection (Linear's and Slack's rows through their own readers). */
  statusOf: Readonly<Record<string, ConnectionStatusReader | undefined>>;
}

export interface SourceRoutesContext {
  documentClient: { send(command: unknown): Promise<unknown> };
  signInTableName: string;
  wiring: SourceRoutesWiring;
  projectInCompany: (project: string, companyId: string) => Promise<boolean>;
  projectRole: (project: string, personId: string, companyId: string) => Promise<"administrator" | "developer" | undefined>;
  /** A project's first source: the host saves the new-hosted-project ticket-updates default if none is saved (best effort). */
  onFirstSource?: ((companyId: string, project: string, personId: string) => Promise<void>) | undefined;
}

const SIGN_IN_AGAIN = "your Rovara sign-in has ended; run agentx login <url> again";
const ConnectBody = z.object({ site: z.string().min(1).max(200), email: z.string().min(1).max(254), token: z.string().min(1).max(4096) }).strict();
const ProjectBody = z.object({ key: z.string().regex(JIRA_PROJECT_KEY), label: z.string().trim().min(1).max(100).optional(), assignedToRovara: z.literal(true).optional() }).strict()
  .refine((value) => value.label !== undefined || value.assignedToRovara === true, "name the label, or assignment to Rovara, that asks for work");
const PersonBody = z.object({ accountId: z.string().regex(/^[A-Za-z0-9_.:-]{1,100}$/u), display: z.string().max(100).optional() }).strict();

/** The host the request came to (the API's own address), for the address an admin pastes into Jira. A value that is not a plain host name is none. */
function hostOf(request: AdaptedHttpRequest): string | undefined {
  const host = request.headers["x-forwarded-host"] ?? request.headers["host"];
  return typeof host === "string" && /^[a-z0-9.-]{1,253}(?::[0-9]{1,5})?$/iu.test(host) ? host : undefined;
}

function body(request: AdaptedHttpRequest): unknown {
  if (request.body === undefined || request.body === "") return {};
  try { return JSON.parse(request.body) as unknown; } catch { return undefined; }
}

async function liveMembership(ctx: SourceRoutesContext, caller: DeveloperCaller, companyId: string) {
  try {
    const response = await ctx.documentClient.send(new GetCommand({ TableName: ctx.signInTableName, Key: membershipKey(caller.developerId), ConsistentRead: true })) as { Item?: unknown };
    const member = Membership.parse(response.Item);
    if (member.personId !== caller.developerId || member.companyId !== companyId || member.revokedAt !== undefined || !OrgIdSchema.safeParse(companyId).success) throw new Error("membership");
    return member;
  } catch { throw agentXError("AUTH_REQUIRED", SIGN_IN_AGAIN); }
}

/** Whether the person is a live member of this company (the sign-in table's membership row, read now). */
async function isLiveMember(ctx: SourceRoutesContext, company: string, personId: string): Promise<boolean> {
  try {
    const response = await ctx.documentClient.send(new GetCommand({ TableName: ctx.signInTableName, Key: membershipKey(personId), ConsistentRead: true })) as { Item?: unknown };
    const row = Membership.safeParse(response.Item);
    return row.success && row.data.personId === personId && row.data.companyId === company && row.data.revokedAt === undefined;
  } catch { return false; }
}

const APP_CONNECTIONS = /^\/v1\/app\/company\/connections(?:\/([a-z][a-z0-9_-]{0,31}))?$/u;
export const isSourceConnectionsAppPath = (path: string): boolean => APP_CONNECTIONS.test(path);
const FieldsBody = z.object({ fields: z.record(z.string().max(32), z.string().max(4096)) }).strict();
const NOT_SETUP_HERE = "That source is connected another way: use its own connect button.";

/**
 * The web app's Connections card (`/v1/app/company/connections`): the cards, connect with the form's fields (only a source whose manifest is a form: Jira), disconnect. The same rules and the same words as the routes above; the answers are shaped
 * for the card. A source that connects by redirect (Linear, Slack) has its own routes and is answered NOT_FOUND here.
 */
export async function routeSourceConnectionsApp(ctx: SourceRoutesContext, caller: DeveloperCaller, companyId: string, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  const member = await liveMembership(ctx, caller, companyId);
  const company = OrgIdSchema.parse(member.companyId);
  const matched = APP_CONNECTIONS.exec(url.pathname);
  if (matched === null) throw routeNotServed("not found");
  const connector = matched[1];
  if (connector === undefined) {
    if (request.method !== "GET") throw routeNotServed("not found");
    return { cards: await cardsOf(ctx, company, member.role, hostOf(request)) };
  }
  if (connector !== JIRA_CONNECTOR) throw agentXError("NOT_FOUND", NOT_SETUP_HERE);
  if (request.method === "PUT") {
    const parsed = FieldsBody.safeParse(body(request));
    if (!parsed.success) throw agentXError("CONFIG_INVALID", "connecting Jira takes { fields: { site, email, token } }");
    const result = await connectRoute(ctx, caller.developerId, company, roleMay(member.role, "company.connect"), { ...request, body: JSON.stringify(parsed.data.fields) });
    const connected = result as { reconnected: boolean; site: string; webhook: { address: string; secret: string } };
    return { outcome: connected.reconnected ? "reconnected" : "connected", site: connected.site, webhook: connected.webhook };
  }
  if (request.method === "DELETE") {
    if (member.role !== "owner") throw agentXError("FORBIDDEN", SOURCE_WORDS.ownerOnly);
    const before = await ctx.wiring.connections.connection(company, JIRA_CONNECTOR);
    await disconnect(ctx, company);
    return { disconnected: true, ...(before === undefined ? {} : { tenant: before.tenantId }) };
  }
  throw routeNotServed("not found");
}

/** The routes. The caller is authenticated and its route row applied; `companyId` is its live membership's company. The membership is read again here, so a role that changed since is what counts. */
export async function routeSourceConnections(ctx: SourceRoutesContext, caller: DeveloperCaller, companyId: string, request: AdaptedHttpRequest, url: URL): Promise<unknown> {
  const member = await liveMembership(ctx, caller, companyId);
  const company = OrgIdSchema.parse(member.companyId);
  const path = url.pathname;
  if (path === SOURCES_PATH && request.method === "GET") return { cards: await cardsOf(ctx, company, member.role, hostOf(request)) };
  const admin = roleMay(member.role, "company.connect");
  if (path === `${SOURCES_PATH}/jira/connect` && request.method === "POST") return await connectRoute(ctx, caller.developerId, company, admin, request);
  if (path === `${SOURCES_PATH}/jira` && request.method === "DELETE") {
    if (member.role !== "owner") throw agentXError("FORBIDDEN", SOURCE_WORDS.ownerOnly);
    return await disconnect(ctx, company);
  }
  const project = PROJECT_PATH.exec(path);
  if (project !== null) return await projectRoute(ctx, member, caller.developerId, project[1]!, request);
  return await peopleRoutes(ctx, { company, admin, personId: caller.developerId }, request, path);
}

/** The Jira account links: the admin's list and matching, and the member's own link and its confirm. */
async function peopleRoutes(ctx: SourceRoutesContext, who: { company: OrgId; admin: boolean; personId: string }, request: AdaptedHttpRequest, path: string): Promise<unknown> {
  if (path === `${SOURCES_PATH}/jira/people` && request.method === "GET") return await peopleList(ctx, who.company, who.admin);
  if (path === OWN_LINK_PATH && request.method === "GET") return await ownLink(ctx, who.company, who.personId);
  if (path === `${OWN_LINK_PATH}/confirm` && request.method === "POST") return await confirmOwnLink(ctx, who.company, who.personId);
  const person = PERSON_PATH.exec(path);
  if (person !== null) return await personRoute(ctx, who.company, who.admin, decodeURIComponent(person[1]!), who.personId, request);
  throw routeNotServed("not found");
}

async function connectRoute(ctx: SourceRoutesContext, personId: string, company: OrgId, admin: boolean, request: AdaptedHttpRequest): Promise<unknown> {
  if (!admin) throw agentXError("FORBIDDEN", SOURCE_WORDS.adminOnly);
  const parsed = ConnectBody.safeParse(body(request));
  if (!parsed.success) throw agentXError("CONFIG_INVALID", "connecting Jira takes { site, email, token }");
  const connected = await connectJira({ connections: ctx.wiring.connections, fetch: ctx.wiring.fetch, log: ctx.wiring.log, webhookAddress: (id) => ctx.wiring.webhookAddress(id, hostOf(request)) }, { companyId: company, personId, ...parsed.data });
  return { status: "connected", reconnected: connected.outcome === "reconnected", site: connected.site, webhook: connected.webhook };
}

async function peopleList(ctx: SourceRoutesContext, company: OrgId, admin: boolean): Promise<unknown> {
  if (!admin) throw agentXError("FORBIDDEN", SOURCE_WORDS.adminOnly);
  const links = await listAccountLinks(ctx.wiring.store, company, JIRA_CONNECTOR).catch(() => { throw agentXError("RUNTIME_UNAVAILABLE", SOURCE_WORDS.unavailable); });
  return { people: links.map((link) => ({ personId: link.personId, accountId: link.accountId, display: link.display, via: link.via, confirmed: linkMayDecide(link), linkedAt: link.linkedAt })) };
}

/** The member's own Jira link, as they may see it: whether there is one, who made it, and whether it may decide (`confirmed`: they made it or confirmed it). */
async function ownLink(ctx: SourceRoutesContext, company: OrgId, personId: string): Promise<unknown> {
  const link = await personAccountLink(ctx.wiring.store, company, personId, JIRA_CONNECTOR).catch(() => { throw agentXError("RUNTIME_UNAVAILABLE", SOURCE_WORDS.unavailable); });
  return link === undefined ? { linked: false } : { linked: true, accountId: link.accountId, display: link.display, via: link.via, confirmed: linkMayDecide(link), linkedAt: link.linkedAt };
}

/** The member confirms their OWN link (the caller's person id is the only one read: no body, no other member's). */
async function confirmOwnLink(ctx: SourceRoutesContext, company: OrgId, personId: string): Promise<unknown> {
  const at = new Date(ctx.wiring.now()).toISOString();
  const outcome = await confirmAccountLink(ctx.wiring.store, company, personId, JIRA_CONNECTOR, { at, actor: personId }).catch(() => { throw agentXError("RUNTIME_UNAVAILABLE", SOURCE_WORDS.unavailable); });
  if (outcome === "none") throw agentXError("NOT_FOUND", SOURCE_WORDS.noLink);
  return { confirmed: true, already: outcome === "already" };
}

async function cardsOf(ctx: SourceRoutesContext, company: OrgId, role: string, host: string | undefined) {
  const reader = { role: (role === "owner" || role === "admin" ? role : "member") } as const;
  const statusOf = { ...ctx.wiring.statusOf, jira: async (companyId: string) => {
    const status = await ctx.wiring.connections.status(companyId, JIRA_CONNECTOR);
    return status === undefined ? undefined : { ...status, webhook: { address: ctx.wiring.webhookAddress(companyId, host) } };
  } };
  return await connectionCards({ registry: SOURCE_REGISTRY, companyId: company, reader, statusOf, log: ctx.wiring.log });
}

async function disconnect(ctx: SourceRoutesContext, company: OrgId): Promise<unknown> {
  const { connections, store } = ctx.wiring;
  try {
    // The mappings and the account links go first, so a failure leaves the connection (and the owner's retry) rather than a mapping with nothing behind it.
    for (const record of await listAllIntakeSources({ store, now: ctx.wiring.now })) {
      if (record.orgId !== company || intakeSystemOf(record.ref) !== JIRA_CONNECTOR) continue;
      const rest = (await listIntakeSources({ store, now: ctx.wiring.now }, company, record.project)).map((source) => source.ref).filter((ref) => intakeSystemOf(ref) !== JIRA_CONNECTOR);
      await replaceIntakeSources({ store, now: ctx.wiring.now }, { orgId: company, project: record.project, refs: rest, setBy: record.setBy });
    }
    await unlinkProviderForCompany(store, company, JIRA_CONNECTOR);
    const removed = await connections.disconnect(company, JIRA_CONNECTOR);
    return { status: "disconnected", removed: removed !== undefined };
  } catch { throw agentXError("RUNTIME_UNAVAILABLE", SOURCE_WORDS.unavailable); }
}

/** The project the path names, if it is the company's and this member may map a source to it (owner, admin, or the project's admin). */
async function mappableProject(ctx: SourceRoutesContext, member: { companyId: string; role: string }, personId: string, rawProject: string): Promise<string> {
  let project: string;
  try { project = decodeURIComponent(rawProject); } catch { throw agentXError("NOT_FOUND", SOURCE_WORDS.projectNotFound); }
  if (!AgentXNameSchema.safeParse(project).success) throw agentXError("NOT_FOUND", SOURCE_WORDS.projectNotFound);
  const company = OrgIdSchema.parse(member.companyId);
  const companyMay = roleMay(member.role, "project.linear_team");
  let inCompany: boolean; let role: "administrator" | "developer" | undefined;
  try { [inCompany, role] = await Promise.all([ctx.projectInCompany(project, company), companyMay ? Promise.resolve(undefined) : ctx.projectRole(project, personId, company)]); }
  catch { throw agentXError("RUNTIME_UNAVAILABLE", SOURCE_WORDS.unavailable); }
  if (!inCompany || (!companyMay && role === undefined)) throw agentXError("NOT_FOUND", SOURCE_WORDS.projectNotFound);
  if (!companyMay && !roleMay(member.role, "project.linear_team", { name: project, role: role! })) throw agentXError("FORBIDDEN", SOURCE_WORDS.adminOnly);
  return project;
}

async function projectRoute(ctx: SourceRoutesContext, member: { companyId: string; role: string }, personId: string, rawProject: string, request: AdaptedHttpRequest): Promise<unknown> {
  if (request.method !== "GET" && request.method !== "PUT" && request.method !== "DELETE") throw routeNotServed("not found");
  const project = await mappableProject(ctx, member, personId, rawProject);
  const company = OrgIdSchema.parse(member.companyId);
  const table = { store: ctx.wiring.store, now: ctx.wiring.now };
  const all = (await listIntakeSources(table, company, project)).map((source) => source.ref);
  const jira = all.filter((ref) => intakeSystemOf(ref) === JIRA_CONNECTOR);
  const others = all.filter((ref) => intakeSystemOf(ref) !== JIRA_CONNECTOR);
  const view = (ref: (typeof all)[number]) => ({ key: ref.connection ?? null, label: ref.when.label ?? null, assignedToRovara: ref.when.assignedToRovara === true });
  if (request.method === "GET") return { project, sources: jira.map(view) };
  if (request.method === "DELETE") {
    await replaceIntakeSources(table, { orgId: company, project, refs: others, setBy: personId });
    return { project, sources: [] };
  }
  const parsed = ProjectBody.safeParse(body(request));
  if (!parsed.success) throw agentXError("CONFIG_INVALID", "choosing a Jira project takes { key, label? , assignedToRovara? }");
  const status = await ctx.wiring.connections.connection(company, JIRA_CONNECTOR);
  if (status === undefined || status.state === "disconnected") throw agentXError("CONFIG_INVALID", SOURCE_WORDS.notConnected);
  const ref = IntakeChannelRefSchema.parse({ channel: "jira", connection: parsed.data.key, when: { ...(parsed.data.label === undefined ? {} : { label: parsed.data.label }), ...(parsed.data.assignedToRovara === true ? { assignedToRovara: true } : {}) }, poll: { everyMinutes: 2 } });
  // One Jira source for one Jira project key in one Rovara project: the same key set again replaces its trigger.
  const kept = jira.filter((existing) => existing.connection !== ref.connection);
  await replaceIntakeSources(table, { orgId: company, project, refs: [...others, ...kept, ref], setBy: personId });
  if (jira.length === 0 && ctx.onFirstSource !== undefined) await ctx.onFirstSource(company, project, personId).catch(() => { ctx.wiring.log({ event: "jira.ticket_updates_default_failed", companyId: company }); });
  return { project, sources: [...kept, ref].map(view) };
}

async function personRoute(ctx: SourceRoutesContext, company: OrgId, admin: boolean, personId: string, actor: string, request: AdaptedHttpRequest): Promise<unknown> {
  if (!admin) throw agentXError("FORBIDDEN", SOURCE_WORDS.adminOnly);
  if (request.method !== "PUT" && request.method !== "DELETE") throw routeNotServed("not found");
  const { store, connections } = ctx.wiring;
  if (request.method === "DELETE") {
    const removed = await unlinkAccount(store, company, personId, JIRA_CONNECTOR, { audit: { at: new Date(ctx.wiring.now()).toISOString(), actor, by: "admin" } }).catch(() => { throw agentXError("RUNTIME_UNAVAILABLE", SOURCE_WORDS.unavailable); });
    return { personId, removed };
  }
  const parsed = PersonBody.safeParse(body(request));
  if (!parsed.success) throw agentXError("CONFIG_INVALID", "linking a Jira account takes { accountId }");
  const connection = await connections.connection(company, JIRA_CONNECTOR);
  if (connection === undefined || connection.state !== "working") throw agentXError("CONFIG_INVALID", SOURCE_WORDS.notConnected);
  if (!await isLiveMember(ctx, company, personId)) throw agentXError("NOT_FOUND", SOURCE_WORDS.personNotFound);
  const outcome = await linkAccount(store, { companyId: company, provider: JIRA_CONNECTOR, tenant: connection.tenantId, accountId: parsed.data.accountId, personId, display: parsed.data.display ?? "", linkedAt: new Date(ctx.wiring.now()).toISOString(), via: "admin", ...(actor === personId ? { confirmedAt: new Date(ctx.wiring.now()).toISOString() } : {}), audit: { at: new Date(ctx.wiring.now()).toISOString(), actor, by: "admin" } })
    .catch(() => { throw agentXError("RUNTIME_UNAVAILABLE", SOURCE_WORDS.unavailable); });
  if (outcome === "taken") throw agentXError("CONFIG_INVALID", SOURCE_WORDS.accountTaken);
  if (outcome === "person_has_another") throw agentXError("CONFIG_INVALID", SOURCE_WORDS.personHasAnother);
  return { personId, accountId: parsed.data.accountId, linked: true };
}

// CONNECTORS J1 (design 6.2, J0-JIRA-SPIKE-1213): Jira Cloud as a source connector: the connect (one form, one sign-in: an API token with scopes for the account made for Rovara), the live check, and the Tracker built over the company's own
// connection. Code decides; this file only verifies, translates and sends.
//
//   - The token is sent ONLY to `https://api.atlassian.com/ex/jira/<cloud id>` (a scoped token is refused at the site itself). The cloud id is read once, at connect, from the site's own public `/_edge/tenant_info`, checked to be the id shape
//     Atlassian uses, and kept in the connection; no value from a delivery or a person ever builds an address.
//   - The site is typed by the admin and held to `<name>.atlassian.net` (`jiraSiteOf`); nothing else is fetched. No redirect, 10 seconds, a capped answer.
//   - The connect is checked live (`/myself`) BEFORE anything is saved, so a wrong token or a token without the scopes is said at the form and nothing is stored. The token is sealed in the connection row and never logged, echoed or returned.
//   - What people see of a failure is a fixed sentence below; nothing in them comes from Atlassian or the admin.
import { OrgIdSchema, TrackerWriteRefusedError, agentXError, type HostScope, type Tracker } from "@agentx/contracts";
import { jiraGatewayBase, jiraSiteOf, jiraTracker, type JiraTracker } from "../../plugins/tracker/jira/index.js";
import type { ConnectOutcome, SourceConnections } from "./connections.js";

export const JIRA_CONNECTOR = "jira";
const TIMEOUT_MS = 10_000;
const ANSWER_MAX_BYTES = 200_000;

export const JIRA_WORDS = {
  badSite: "Enter your Jira address as your-company.atlassian.net.",
  siteNotFound: "Rovara could not find that Jira site. Check the address.",
  rejected: "Jira did not accept that email and token. Check them, and that the token has the Jira scopes listed here.",
  unavailable: "Jira could not be reached just now. Try again in a moment.",
  taken: "That Jira site is already connected to another company in Rovara.",
  otherSite: "This company is already connected to another Jira site. Disconnect it first.",
  notConnected: "Jira is not connected for this company. A company owner or admin can connect it in Company settings, Connections.",
} as const;

export interface JiraConnectDeps { connections: SourceConnections; fetch: typeof fetch; log: (entry: Record<string, unknown>) => void; webhookAddress: (companyId: string) => string }

interface Answer { status: number; body: unknown }
async function getJson(fetchImpl: typeof fetch, url: string, headers: Record<string, string>): Promise<Answer> {
  let response: Response;
  try { response = await fetchImpl(url, { method: "GET", headers: { accept: "application/json", ...headers }, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) }); } catch { throw agentXError("RUNTIME_UNAVAILABLE", JIRA_WORDS.unavailable); }
  if (response.status >= 500 || response.status === 429) throw agentXError("RUNTIME_UNAVAILABLE", JIRA_WORDS.unavailable);
  const text = await response.text().catch(() => { throw agentXError("RUNTIME_UNAVAILABLE", JIRA_WORDS.unavailable); });
  if (Buffer.byteLength(text, "utf8") > ANSWER_MAX_BYTES) throw agentXError("RUNTIME_UNAVAILABLE", JIRA_WORDS.unavailable);
  let body: unknown;
  try { body = text === "" ? undefined : JSON.parse(text); } catch { body = undefined; }
  return { status: response.status, body };
}
const rec = (value: unknown): Record<string, unknown> => (value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});
const basic = (email: string, token: string): Record<string, string> => ({ authorization: `Basic ${Buffer.from(`${email}:${token}`).toString("base64")}` });

/** The cloud id of a site from its own public tenant answer, or a fixed refusal. */
export async function jiraCloudIdOf(fetchImpl: typeof fetch, site: string): Promise<string> {
  const answer = await getJson(fetchImpl, `${site}/_edge/tenant_info`, {});
  const cloudId = answer.status === 200 && typeof rec(answer.body)["cloudId"] === "string" ? rec(answer.body)["cloudId"] as string : undefined;
  if (jiraGatewayBase(cloudId) === undefined) throw agentXError("CONFIG_INVALID", JIRA_WORDS.siteNotFound);
  return cloudId!.toLowerCase();
}

/** The live check: who the token is. `ok:false` when Jira refused it (a wrong token, a token without the scopes, an expired one); a fault that may pass throws. */
export async function jiraWhoami(fetchImpl: typeof fetch, cloudId: string, email: string, token: string): Promise<{ ok: true; self: { accountId: string; display?: string } } | { ok: false }> {
  const base = jiraGatewayBase(cloudId);
  if (base === undefined) return { ok: false };
  const answer = await getJson(fetchImpl, `${base}/rest/api/3/myself`, basic(email, token));
  if (answer.status === 401 || answer.status === 403) return { ok: false };
  const accountId = rec(answer.body)["accountId"];
  if (answer.status !== 200 || typeof accountId !== "string" || accountId === "") return { ok: false };
  const display = rec(answer.body)["displayName"];
  return { ok: true, self: { accountId, ...(typeof display === "string" && display !== "" ? { display: display.slice(0, 100) } : {}) } };
}

export type JiraConnectResult = { outcome: "connected" | "reconnected"; site: string; webhook: { address: string; secret: string } };

/**
 * The connect. The caller (the route) has already checked that the person may connect (owner or admin). Nothing is saved until the token has been shown to work. The webhook secret is returned ONCE, here, for the admin to paste into Jira;
 * only its sealed form is kept.
 */
export async function connectJira(deps: JiraConnectDeps, input: { companyId: string; personId: string; site: string; email: string; token: string }): Promise<JiraConnectResult> {
  const typed = input.site.trim().toLowerCase().replace(/^https:\/\//u, "").replace(/\/+$/u, "");
  const site = jiraSiteOf(`https://${typed}`);
  if (site === undefined) throw agentXError("CONFIG_INVALID", JIRA_WORDS.badSite);
  if (input.email.trim() === "" || input.email.length > 254 || input.token.trim() === "" || input.token.length > 4096) throw agentXError("CONFIG_INVALID", JIRA_WORDS.rejected);
  const host = new URL(site).hostname;
  const cloudId = await jiraCloudIdOf(deps.fetch, site);
  const who = await jiraWhoami(deps.fetch, cloudId, input.email.trim(), input.token);
  if (!who.ok) throw agentXError("CONFIG_INVALID", JIRA_WORDS.rejected);
  const outcome: ConnectOutcome = await deps.connections.connect({
    companyId: input.companyId, connector: JIRA_CONNECTOR, connectedBy: input.personId, tenant: { id: host, label: host }, secrets: { token: input.token },
    self: who.self, facts: { cloudId, email: input.email.trim(), site }, webhookSecret: true,
  });
  if (outcome.outcome === "taken") throw agentXError("CONFIG_INVALID", JIRA_WORDS.taken);
  if (outcome.outcome === "other_tenant") throw agentXError("CONFIG_INVALID", JIRA_WORDS.otherSite);
  deps.log({ event: "jira.connected", companyId: input.companyId, outcome: outcome.outcome });
  return { outcome: outcome.outcome, site: host, webhook: { address: deps.webhookAddress(input.companyId), secret: outcome.webhookSecret ?? "" } };
}

/** The company's own Jira Tracker (its connection's token, its gateway), or undefined when Jira is not connected or needs reconnecting. The tracker never holds the token: it asks for it each time it calls. */
export async function jiraTrackerFor(connections: SourceConnections, companyId: string, fetchImpl: typeof fetch): Promise<JiraTracker | undefined> {
  const row = await connections.connection(companyId, JIRA_CONNECTOR);
  if (row === undefined || row.state !== "working") return undefined;
  const base = jiraGatewayBase(row.facts["cloudId"]);
  const site = row.facts["site"];
  const email = row.facts["email"];
  if (base === undefined || site === undefined || email === undefined) return undefined;
  return jiraTracker({ site, email, base, selfAccountId: row.selfAccountId, ownAccountIsRovara: true, fetch: fetchImpl, apiToken: () => connections.secret(companyId, JIRA_CONNECTOR, "token") });
}

/** The host scope a company's Jira calls are made under. */
export const jiraScopeOf = (companyId: string): HostScope => ({ orgId: OrgIdSchema.parse(companyId) });

/**
 * A Jira Tracker that is built when it is first used, over the company's own connection: the notifier and the poll ask for a tracker WITHOUT waiting (`trackerFor(system)`), and the connection is read when a call is made. A connection that is
 * gone or needs reconnecting is a refusal (`not_connected`), which a ticket write treats as the ticket being unwritable, never as a fault of the task.
 */
export function lazyJiraTracker(connections: SourceConnections, companyId: string, fetchImpl: typeof fetch): JiraTracker {
  const real = async (): Promise<JiraTracker> => {
    const tracker = await jiraTrackerFor(connections, companyId, fetchImpl);
    if (tracker === undefined) throw new TrackerWriteRefusedError("not_connected");
    return tracker;
  };
  return {
    kind: "jira",
    capabilities: { startTasks: true, comment: true, status: true, link: true, events: "poll", intake: true },
    readItem: async (ref, scope) => (await real()).readItem(ref, scope),
    comment: async (ref, body, scope, options) => (await real()).comment!(ref, body, scope, options),
    updateComment: async (ref, commentId, body, scope) => (await real()).updateComment!(ref, commentId, body, scope),
    setStatusByName: async (ref, name, scope) => (await real()).setStatusByName!(ref, name, scope),
    link: async (ref, change, scope) => (await real()).link!(ref, change, scope),
    comments: async (ref, options, scope) => (await real()).comments!(ref, options, scope),
    askedFor: async (query, scope) => (await real()).askedFor!(query, scope),
    updatedKeys: async (query, scope) => (await real()).updatedKeys(query, scope),
  };
}

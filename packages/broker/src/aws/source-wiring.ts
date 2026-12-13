// CONNECTORS (mount): how the hosted broker builds the source connector pieces from its environment. Only where the token key is given (CHATGPT_CONNECTION_KEY_ARN, the same KMS key Linear's tokens are sealed under: only the broker may encrypt and
// decrypt with it; each secret is bound to its company, source, tenant and field by the encryption context, so a copied row opens as nothing).
//   connections   the one connection store (Jira first)
//   routes        the Connections routes' wiring (`source-connection-routes.ts`)
//   bell          POST /v1/sources/jira/events (`core/sources/jira-bell.ts` through the one pipeline)
//   poll          the scheduled tick: Jira sources through each company's own tracker, then the comments of tickets that have a task
//   ticketChannels, ticketAccountResolvers, ticketTrackersFor   what the core root needs so a Jira ticket's accounts, comments and write-back go through the same door, identity and notifier as every other source
import type { KMSClient } from "@aws-sdk/client-kms";
import { INDEX_EXPIRY_ATTRIBUTE, OrgIdSchema, type OrgId, type Tracker } from "@agentx/contracts";
import { accountLinkOf } from "../core/people/account-links.js";
import { createSourceIngress, type IngressAnswer } from "../core/sources/ingress.js";
import { jiraBellConnector } from "../core/sources/jira-bell.js";
import { SourceConnections } from "../core/sources/connections.js";
import { jiraAccountResolver } from "../core/sources/jira-identity.js";
import { JIRA_CONNECTOR, jiraTrackerFor, lazyJiraTracker } from "../core/sources/jira-source.js";
import { runJiraCommentsTick, type JiraCommentsReport } from "../core/sources/jira-comments.js";
import { runSourcesPollTick, type PollTickReport } from "../core/sources/poll-tick.js";
import { markIntakeSourcesDue } from "../core/intake/sources.js";
import type { TicketChannelSeam } from "../core-host/ticket-threads.js";
import type { HostedIntake, HostedIntakeDeps } from "./hosted-intake.js";
import { stateStoreFromEnvironment, type GithubLinkClients } from "./github-link-wiring.js";
import { kmsLinearSealer } from "./linear-wiring.js";
import { linearConnectionStatus, type LinearConnections } from "./linear-connections.js";
import { slackConnectionStatus } from "./slack-company-install.js";
import type { SourceRoutesWiring } from "./source-connection-routes.js";

export const JIRA_BELL_PATH = "/v1/sources/jira/events";
/** The event the scheduled rule sends the broker. It has no `requestContext` (API Gateway always sets one), so a request from outside can never take this path. */
export interface SourcesPollEvent { source: "agentx.sources-poll"; action: "tick" }
export const isSourcesPollEvent = (event: unknown): event is SourcesPollEvent => {
  if (event === null || typeof event !== "object") return false;
  const value = event as Record<string, unknown>;
  return value.source === "agentx.sources-poll" && value.action === "tick" && value.requestContext === undefined;
};

export interface SourceWiring {
  connections: SourceConnections;
  routes: SourceRoutesWiring;
  /** One bell delivery. */
  bell(input: { rawBody: string | undefined; headers: Readonly<Record<string, string | undefined>>; query: Readonly<Record<string, string | undefined>> }): Promise<IngressAnswer>;
  /** One scheduled tick: the Jira sources, then the Jira comments. Never throws for one company's fault. */
  poll(): Promise<{ sources: PollTickReport; comments: JiraCommentsReport } | undefined>;
  ticketChannels: Readonly<Record<string, TicketChannelSeam>>;
  ticketAccountResolvers: NonNullable<HostedIntakeDeps["accountResolvers"]>;
  ticketTrackersFor: (companyId: OrgId) => (system: string) => Tracker | undefined;
}

export function sourceWiring(input: {
  env: NodeJS.ProcessEnv; dynamo: GithubLinkClients["dynamo"]; tableName: string; kms: Pick<KMSClient, "send">; documentClient: { send(command: unknown): Promise<unknown> };
  linear: { connections: Pick<LinearConnections, "connection" | "companyOfWorkspace"> } | undefined; fetch?: typeof fetch; now?: () => number; log: (entry: Record<string, unknown>) => void;
  /** The core root, asked late (it is built on the first request). */
  intake: () => HostedIntake | undefined;
}): SourceWiring | undefined {
  const keyArn = input.env.CHATGPT_CONNECTION_KEY_ARN;
  if (keyArn === undefined || keyArn === "") return undefined;
  const store = stateStoreFromEnvironment({ ...input.env, STATE_TABLE_NAME: input.tableName }, input.dynamo);
  if (store === undefined) return undefined;
  const fetchImpl = input.fetch ?? fetch;
  const now = input.now ?? Date.now;
  const connections = new SourceConnections(store, kmsLinearSealer(input.kms, keyArn), now, input.log);
  const table = { store, now };
  const bellIngress = createSourceIngress({
    connectors: [jiraBellConnector({ connections })], now,
    log: (entry) => input.log(entry),
    store: {
      claim: async (_connector, delivery) => (await store.put({ item: { pk: `SOURCE_DELIVERY#jira`, sk: delivery.id, entityType: "SOURCE_DELIVERY", at: new Date(now()).toISOString(), [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(now() / 1000) + 14 * 86_400 }, condition: { op: "notExists", path: ["pk"] } })).applied,
      release: async (_connector, delivery) => { await store.delete({ key: { pk: `SOURCE_DELIVERY#jira`, sk: delivery.id } }); },
      companyOfTenant: (_connector, tenant) => connections.companyOfTenant(JIRA_CONNECTOR, tenant),
    },
    handlers: { look: async ({ context }) => { await markIntakeSourcesDue(table, OrgIdSchema.parse(context.companyId), JIRA_CONNECTOR); } },
  });
  const linearTenantCompany = async (tenant: string): Promise<OrgId | undefined> => {
    const company = await input.linear?.connections.companyOfWorkspace(tenant);
    return company === undefined ? undefined : OrgIdSchema.parse(company);
  };
  const linkedPerson = (provider: string) => async (companyId: OrgId, userId: string, tenant: string) => {
    // A Jira account counts only while the company's Jira connection works and is to THAT site (the rule `jira-identity.ts` keeps for every other Jira read).
    if (provider === JIRA_CONNECTOR) {
      const connection = await connections.connection(companyId, JIRA_CONNECTOR).catch(() => undefined);
      if (connection === undefined || connection.state !== "working" || connection.tenantId !== tenant) return undefined;
    }
    const link = await accountLinkOf(store, companyId, { provider, tenant, accountId: userId }).catch(() => undefined);
    return link === undefined ? undefined : { personId: link.personId };
  };
  const statusOf: SourceRoutesWiring["statusOf"] = {
    ...(input.linear === undefined ? {} : { linear: (companyId: string) => linearConnectionStatus(input.linear!.connections, companyId) }),
    slack: (companyId: string) => slackConnectionStatus({ documentClient: input.documentClient, tableName: input.tableName }, companyId),
  };
  const routes: SourceRoutesWiring = {
    connections, store, fetch: fetchImpl, now, log: input.log, statusOf,
    // The address is built from the request's own host by the route (`webhookAddress`): no new environment value (the broker's environment is at its size pin).
    webhookAddress: (companyId, host) => `${host === undefined ? "" : `https://${host}`}${JIRA_BELL_PATH}?c=${companyId}`,
  };
  const poll: SourceWiring["poll"] = async () => {
    const intake = input.intake();
    if (intake === undefined) return undefined;
    const sources = await runSourcesPollTick({
      table, log: (event, fields) => input.log({ component: "sources-poll", event, ...fields }),
      intakeFor: (companyId) => intake.intakeFor(companyId),
      trackerFor: async (companyId, system) => (system === JIRA_CONNECTOR ? await jiraTrackerFor(connections, companyId, fetchImpl) : undefined),
      // The owner's notice of a source that keeps failing is the poll's own log line here (the card shows the connection's state); a notice store for hosted companies is the intake's, not this tick's.
      notify: async (companyId, notice) => { input.log({ component: "sources-poll", event: "source_failing", companyId, project: notice.project, system: notice.system, minutes: notice.failingMinutes, code: notice.lastError }); },
    }, { systems: [JIRA_CONNECTOR] });
    const comments = await runJiraCommentsTick({
      table, log: (event, fields) => input.log({ component: "sources-poll", event, ...fields }),
      trackerFor: async (companyId) => await jiraTrackerFor(connections, companyId, fetchImpl),
      tenantOf: async (companyId) => (await connections.connection(companyId, JIRA_CONNECTOR))?.tenantId,
      hasTask: async (companyId, ticket) => (await intake.hasTaskForTicket(companyId, { system: JIRA_CONNECTOR, ...ticket })),
      press: async (companyId, pressInput) => await intake.pressFromComment(companyId, pressInput),
      message: async (companyId, prompt) => await intake.deliverPrompt(companyId, prompt),
    });
    return { sources, comments };
  };
  return {
    connections, routes, poll,
    bell: async (delivery) => bellIngress.handle(JIRA_CONNECTOR, delivery),
    ticketChannels: { jira: { companyOf: async (tenant) => { const company = await connections.companyOfTenant(JIRA_CONNECTOR, tenant); return company === undefined ? undefined : OrgIdSchema.parse(company); }, personOf: linkedPerson("jira") }, linear: { companyOf: linearTenantCompany, personOf: linkedPerson("linear") } },
    ticketAccountResolvers: { jira: (companyId, account, principalOf, readStore, options) => jiraAccountResolver({ store: readStore, connections, principalOf })(companyId, account, options) },
    ticketTrackersFor: (companyId) => (system) => (system === JIRA_CONNECTOR ? lazyJiraTracker(connections, companyId, fetchImpl) : undefined),
  };
}

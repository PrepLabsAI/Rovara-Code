// DEC 254o (b), L2-2 PR 18c: Slack's one factory. Every Slack consumer builds its company dependencies here, and only here, from its own environment: nothing unless the
// State table, the environment's name and the install's team are all present. #1650: without them a consumer serves Slack nothing; there is no path without a company.
// The token is read by the consumer's own role, always through the team's binding: the company's own (agentx/<env>/slack-workspaces/<company>/<team>, 18a's grants), or for
// the install's own workspace, the install's Slack app secret (agentx/<env>/slack, where `rovara init` keeps it, #1649).
import { GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { QueryCommand } from "@aws-sdk/lib-dynamodb";
import { projectPk, type DocumentStore } from "@agentx/contracts";
import { createDynamoStoreFromSettings } from "@rovara/aws-adapters/dynamodb";
import { companyMembershipFromDynamo, ownPartitionRow, type CompanyMembershipReader } from "./company-check.js";
import { namedCompany } from "./company-layout.js";
import { createSlackWorkspaceBindings, slackWorkspaceTeam } from "./slack-workspace-binding.js";
import { createSlackWorkspaceTokens, type SlackWorkspaceTokens } from "./slack-workspace-tokens.js";
import { recordObservedScopes } from "./slack-company-install.js";
import { setSlackScopesObserver } from "./slack-web.js";
import { slackLinkNotice, slackOutsiderNotice, type SlackWorkspaceAccess } from "./slack-person.js";

type Sender = { send(command: never): Promise<unknown> };
const ENVIRONMENT = /^[a-z][a-z0-9-]{0,31}$/u;
const PROJECT_NAME_MAX = 200;

export interface SlackCompanyWiring {
  workspaces: SlackWorkspaceAccess & Pick<SlackWorkspaceTokens, "tokenForCompany">;
  companies?: CompanyMembershipReader;
  /** Drop this process's cached token for a removed workspace (#836's verified removal). */
  forget(teamId: string): void;
  /** The install's own OIDC issuer (DEVELOPER_OIDC_ISSUER), for the Slack link's name check. */
  ownOidcIssuer?: string;
  /** The web app's origin (WEB_APP_ORIGIN), when it is a plain https origin. */
  webAppOrigin?: string;
  /** The install's own Slack workspace as the sign-in provider knows it (SLACK_TEAM_ID): the team of a Slack sign-in whose identity names no team (slack-person-link.ts afterSlackSignIn). */
  signInTeamId?: string;
}

export interface SlackCompanyClients {
  /** DynamoDB document client (binding, project and membership reads). */
  documentClient: Sender;
  /** Raw DynamoDB client for the document store (link rows). */
  dynamo: Sender;
  secrets: Sender;
  /** Where a link notice's code is confirmed when the web app's origin is not known: `${linkOrigin}/review/link/<code>` (the API host's own page, which redirects to the app when the broker knows it). */
  linkOrigin?: string;
  /** The web app's origin (WEB_APP_ORIGIN): a link notice's code is then confirmed in the app, `${webAppOrigin}/app/account/slack/link/<code>`. Unset or not an https origin: the API host's page, as before. */
  webAppOrigin?: string;
  /** Replaces the store's writes for a consumer with no State write (the Slack Lambda: #126): the broker issues the notice. */
  linkNotice?: (teamId: string, userId: string) => Promise<string | undefined>;
  /** The same for the outsider's reply in a shared channel. */
  outsiderNotice?: (teamId: string, channelId: string, threadTs: string) => Promise<string | undefined>;
  /** The consumer's own log sink (this module adds no console call); with none, the scopes-refresh log is dropped. */
  log?: (entry: Record<string, unknown>) => void;
}


/** The web app's page that confirms a Slack link code. */
export const SLACK_LINK_APP_PATH = "/app/account/slack/link";

/** The web app's origin from WEB_APP_ORIGIN: a plain https origin (no credentials, path, query or fragment), else undefined (unset or anything else keeps today's address). */
export function webAppOriginOf(value: string | undefined): string | undefined {
  if (value === undefined || value === "") return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.username === "" && url.password === "" && url.search === "" && url.hash === "" && (url.pathname === "/" || url.pathname === "") ? url.origin : undefined;
  } catch { return undefined; }
}

/** The install's own Slack workspace as the sign-in provider reads it (SLACK_TEAM_ID only, not the adapter's fallback), when it is a team id. */
const signInTeamOf = (env: NodeJS.ProcessEnv): { signInTeamId?: string } => (env.SLACK_TEAM_ID !== undefined && slackWorkspaceTeam(env.SLACK_TEAM_ID) ? { signInTeamId: env.SLACK_TEAM_ID } : {});

export function slackCompanyDependenciesFromEnvironment(env: NodeJS.ProcessEnv, clients: SlackCompanyClients): SlackCompanyWiring | undefined {
  const tableName = env.STATE_TABLE_NAME ?? "";
  const environment = env.AGENTX_ENV ?? "";
  const installTeamId = env.SLACK_TEAM_ID ?? env.SLACK_ADAPTER_TEAM_ID ?? "";
  // A half-configured consumer never guesses: no table, no environment name, or no install team means no Slack here.
  if (tableName === "" || !ENVIRONMENT.test(environment) || !slackWorkspaceTeam(installTeamId)) return undefined;
  const bindings = createSlackWorkspaceBindings({ client: clients.documentClient, tableName });
  const tokens = createSlackWorkspaceTokens({
    bindings, environment, installTeamId,
    // Slack's `x-oauth-scopes` header on this process's own calls keeps the install's recorded scopes current (best effort and never awaited; every role that builds this wiring is granted the one UpdateItem it needs, infra/lib/slack-company-workspaces.ts SLACK_INSTALL_RECORD_KEYS; a refused write is logged).
    onScopes: (workspace, scopes) => recordObservedScopes({ documentClient: clients.documentClient, tableName, now: Date.now }, workspace.companyId, workspace.teamId, scopes),
    ...(clients.log === undefined ? {} : { log: (entry: Record<string, unknown>) => clients.log!({ component: "slack-scopes", ...entry }) }),
    // #1649: the install's own workspace, when its company has no token of its own, uses the install's Slack app secret (a consumer without read access on it gets none).
    async installToken() {
      const answer = await clients.secrets.send(new GetSecretValueCommand({ SecretId: `agentx/${environment}/slack` }) as never) as { SecretString?: string };
      const raw = answer.SecretString;
      if (typeof raw !== "string" || Buffer.byteLength(raw) > 8192) return undefined;
      const value: unknown = JSON.parse(raw);
      const token = value !== null && typeof value === "object" && !Array.isArray(value) ? (value as { botToken?: unknown }).botToken : undefined;
      return typeof token === "string" ? token : undefined;
    },
    async readSecret(name) {
      try {
        const answer = await clients.secrets.send(new GetSecretValueCommand({ SecretId: name }) as never) as { SecretString?: string };
        return answer.SecretString;
      } catch (error) {
        if (error instanceof Error && error.name === "ResourceNotFoundException") return undefined;
        throw error;
      }
    },
  });
  setSlackScopesObserver((token, header) => tokens.observeScopes?.(token, header));
  let store: DocumentStore | undefined;
  const storeOnce = (): DocumentStore => (store ??= createDynamoStoreFromSettings({ tableName, ...(env.AWS_REGION === undefined ? {} : { region: env.AWS_REGION }) }, clients.dynamo));
  const lazyStore = new Proxy({} as DocumentStore, { get: (_target, field) => {
    const value = (storeOnce() as unknown as Record<PropertyKey, unknown>)[field];
    return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(storeOnce()) : value;
  } });
  const signInTable = env.DEVELOPER_SIGNIN_TABLE_NAME ?? "";
  let origin: string | undefined;
  try { origin = clients.linkOrigin === undefined ? undefined : new URL(clients.linkOrigin).origin; } catch { origin = undefined; }
  const appOrigin = webAppOriginOf(clients.webAppOrigin ?? env.WEB_APP_ORIGIN);
  return {
    // The install's own OIDC issuer, for the person's verified address in the safety message's name check (slack-person-link.ts).
    ...(env.DEVELOPER_OIDC_ISSUER === undefined ? {} : { ownOidcIssuer: env.DEVELOPER_OIDC_ISSUER }),
    ...(appOrigin === undefined ? {} : { webAppOrigin: appOrigin }),
    ...signInTeamOf(env),
    forget: (teamId) => tokens.forget?.(teamId),
    ...(signInTable === "" ? {} : { companies: companyMembershipFromDynamo(clients.documentClient, signInTable) }),
    workspaces: {
      requireCompany: (teamId) => bindings.requireCompany(teamId),
      tokenForEvent: (teamId) => tokens.tokenForEvent(teamId),
      tokenForCompany: (companyId, teamId) => tokens.tokenForCompany(companyId, teamId),
      store: lazyStore,
      async getProject(name, companyId) {
        if (typeof name !== "string" || name.length === 0 || name.length > PROJECT_NAME_MAX || name.includes("#")) return undefined;
        // A company's project is in its own partition; it holds the project when its newest revision that is not a candidate (a setup waiting for approval) names no
        // other company. Keys and those two fields only (COMPANY_PROJECT_REVISION_KEYS grants exactly pk, sk, companyId, candidate there). #1650: no company, no project.
        // Known gap (fails closed): the catalog pointer is not read (no grant for it), so a project whose only usable revision is an approved candidate (the pointer names it,
        // the row keeps `candidate`), or whose newest 20 revisions are all candidates, reads as "not held" here: its Slack checks refuse until a plain revision exists.
        const named = namedCompany(companyId);
        if (named === undefined) return undefined;
        const pk = projectPk(named, name);
        const own = await clients.documentClient.send(new QueryCommand({
          TableName: tableName, KeyConditionExpression: "pk = :pk AND begins_with(sk, :revision)", ExpressionAttributeValues: { ":pk": pk, ":revision": "REV#" },
          ProjectionExpression: "pk, sk, companyId, candidate", ScanIndexForward: false, Limit: 20, ConsistentRead: true,
        }) as never) as { Items?: Array<Record<string, unknown>> };
        const row = (own.Items ?? []).find((item) => item.candidate !== true);
        return row !== undefined && row.pk === pk && ownPartitionRow(row, named) ? { companyId: named } : undefined;
      },
      linkUrl(code) {
        if (appOrigin !== undefined) return `${appOrigin}${SLACK_LINK_APP_PATH}/${encodeURIComponent(code)}`;
        if (origin === undefined) throw new Error("no link origin");
        return `${origin}/review/link/${encodeURIComponent(code)}`;
      },
      ...(clients.linkNotice === undefined ? {} : { linkNotice: clients.linkNotice }),
      ...(clients.outsiderNotice === undefined ? {} : { outsiderNotice: clients.outsiderNotice }),
    },
  };
}

/** The Slack Lambda's request for one person's link notice (a direct invoke, protected by IAM). Identifiers only. */
export interface SlackLinkNoticeEvent { source: "agentx.slack-link-notice"; teamId: string; userId: string }
export function isSlackLinkNoticeEvent(event: unknown): event is SlackLinkNoticeEvent {
  return event !== null && typeof event === "object" && !Array.isArray(event) && (event as { source?: unknown }).source === "agentx.slack-link-notice"
    && (event as { requestContext?: unknown }).requestContext === undefined;
}

/** The broker's half: the notice from its own store and binding, or `{}` when none is due (or anything is wrong: one answer, no cause). */
export async function answerSlackLinkNotice(deps: { workspaces?: SlackWorkspaceAccess; companies?: CompanyMembershipReader }, event: SlackLinkNoticeEvent): Promise<{ text?: string }> {
  const keys = Object.keys(event).sort().join(",");
  if (keys !== "source,teamId,userId" || deps.workspaces === undefined || !slackWorkspaceTeam(event.teamId) || typeof event.userId !== "string" || !/^[UW][A-Z0-9]{2,31}$/u.test(event.userId)) return {};
  try {
    // The broker's own store writes the claim and the code (its State grant); its workspaces never delegate (no linkNotice there).
    const own: SlackWorkspaceAccess = { ...deps.workspaces };
    delete own.linkNotice;
    const text = await slackLinkNotice({ workspaces: own, ...(deps.companies === undefined ? {} : { companies: deps.companies }) }, event.teamId, event.userId);
    return text === undefined ? {} : { text };
  } catch { return {}; }
}

/** The Slack Lambda's request for the outsider's reply in one thread (a direct invoke, protected by IAM). Identifiers only. */
export interface SlackOutsiderNoticeEvent { source: "agentx.slack-outsider-notice"; teamId: string; channelId: string; threadTs: string }
export function isSlackOutsiderNoticeEvent(event: unknown): event is SlackOutsiderNoticeEvent {
  return event !== null && typeof event === "object" && !Array.isArray(event) && (event as { source?: unknown }).source === "agentx.slack-outsider-notice"
    && (event as { requestContext?: unknown }).requestContext === undefined;
}

/** The broker's half: the words from its own store and binding (the claim is written here), or `{}` when none is due (or anything is wrong: one answer, no cause). */
export async function answerSlackOutsiderNotice(deps: { workspaces?: SlackWorkspaceAccess; companyName?: (companyId: string) => Promise<string | undefined> }, event: SlackOutsiderNoticeEvent): Promise<{ text?: string }> {
  const keys = Object.keys(event).sort().join(",");
  if (keys !== "channelId,source,teamId,threadTs" || deps.workspaces === undefined) return {};
  try {
    const own: SlackWorkspaceAccess = { ...deps.workspaces };
    delete own.outsiderNotice;
    const text = await slackOutsiderNotice({ workspaces: own, ...(deps.companyName === undefined ? {} : { companyName: deps.companyName }) }, event.teamId, event.channelId, event.threadTs);
    return text === undefined ? {} : { text };
  } catch { return {}; }
}

/** The Lambda's side of both notices: an invoke of the broker that answers `{ text }`, or nothing. */
export function brokerNoticeInvoker(invoke: (payload: Record<string, string>) => Promise<{ FunctionError?: string | undefined; Payload?: Uint8Array | undefined }>): Pick<SlackCompanyClients, "linkNotice" | "outsiderNotice"> {
  const ask = async (payload: Record<string, string>): Promise<string | undefined> => {
    const response = await invoke(payload);
    if (response.FunctionError !== undefined || response.Payload === undefined) return undefined;
    const reply = JSON.parse(Buffer.from(response.Payload).toString("utf8")) as { statusCode?: number; body?: string };
    if (reply.statusCode !== 200) return undefined;
    const text = (JSON.parse(reply.body ?? "{}") as { text?: unknown }).text;
    return typeof text === "string" && text.length <= 2_000 ? text : undefined;
  };
  return {
    linkNotice: (teamId, userId) => ask({ source: "agentx.slack-link-notice", teamId, userId }),
    outsiderNotice: (teamId, channelId, threadTs) => ask({ source: "agentx.slack-outsider-notice", teamId, channelId, threadTs }),
  };
}

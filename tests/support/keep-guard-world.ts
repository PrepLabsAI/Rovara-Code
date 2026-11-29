// KEEP-GUARD tests: one company with every keep-list record type, in the in-memory document store the repo already uses, behind a DynamoDB client that
// can answer only GetCommand and QueryCommand (anything else, a Scan above all, throws and is recorded). Every key is built with the code's own key builder where it
// has an exported one, so a drift in a key shows here. Names and emails are made up; the sealed values are strings the tests look for in the output files.
import { GetCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { DescribeSecretCommand, ResourceNotFoundException } from "@aws-sdk/client-secrets-manager";
import {
  channelLinkKey, developerChannelLinkKey, orgChannelBindingKey, orgChannelLinkKey, orgDeveloperChannelLinkKey, orgProjectCatalogKey, orgScoped, projectMemberKey, projectMetaKey, projectPk, projectRevisionKey, projectSelectionKey, slackBindingKey,
  type OrgId, type StoredDocument,
} from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { companyKey, companyMemberKey } from "../../packages/broker/src/developer/company-membership.js";
import { INSTALL_COMPANY_KEY } from "../../packages/broker/src/developer/install-company.js";
import { membershipKey } from "../../packages/broker/src/aws/company-check.js";
import { companyInstallationKey } from "../../packages/broker/src/aws/github-credentials.js";
import { developerOrgPointerKey, installCompanyBanKey, installCompanyKey, installCompanyMemberKey } from "../../packages/broker/src/aws/install-company.js";
import { companyInstallKey } from "../../packages/broker/src/aws/slack-company-install.js";
import { companyWorkspaceKey, teamKey } from "../../packages/broker/src/aws/slack-workspace-binding.js";
import { linearConnectionKey, linearTeamKey, linearWorkspaceKey } from "../../packages/broker/src/aws/linear-connections.js";
import { accountLinkKey, accountOfKey } from "../../packages/broker/src/core/people/account-links.js";
import { githubAccountKey, githubPersonKey } from "../../packages/broker/src/core/people/github-links.js";
import { COMPANY_A_ID, COMPANY_B_ID } from "../../packages/testing/src/isolation/two-company.js";
import { dynamoReader, type Reader, type SecretDescriber } from "../../scripts/keep-guard/rows.js";
import { kmsDescriber, secretsDescriber, type CliRunner, type Connections, type Options } from "../../scripts/keep-guard/export.js";

export const A = COMPANY_A_ID as OrgId;
export const B = COMPANY_B_ID as OrgId;
export const P1 = "a".repeat(64);
export const P2 = "9".repeat(64);
export const Q1 = "d".repeat(64);
export const Q2 = "e".repeat(64);
export const P_OLD = "c".repeat(64);
export const EMAIL = "ada@example.test";
export const DISPLAY = "Ada Example";
export const SEALED_ACCESS = "SEALED-ACCESS-VALUE-1";
export const SEALED_REFRESH = "SEALED-REFRESH-VALUE-1";
export const SLACK_ACTOR = { channel: "slack", tenant: "T0123456789", userId: "U0123456789" } as const;
export const CHAT_ACTOR = { channel: "chat-bot", tenant: "tenant-1", userId: "user-9" } as const;
export const SLACK_SECRET = `agentx/beta/slack-workspaces/${A}/T0123456789`;
export const ISSUER = "https://code.example.test/v1/auth";
export const KMS_KEY = "example-kms-key-id";
export const SEALED_PRODUCT_KEY = "SEALED-PRODUCT-KEY-1";
export const FINGERPRINT = "FINGERPRINT-OF-THE-KEY-1";
export const LINEAR_SECRET = "agentx/connectors/linear-oauth-app";

const AT = "2026-11-01T10:00:00.000Z";

/** The rows the SIGN-IN table holds for one company (developer/company-membership.ts, install-company.ts, store.ts: the sign-in role is their only writer): company record, install-company setting, member view, memberships, sign-in records. */
export function signInRows(who: OrgId): StoredDocument[] {
  const co = { companyId: who };
  const mine = who === A;
  const p1 = mine ? P1 : Q1, p2 = mine ? P2 : Q2;
  return [
    { ...companyKey(who), entityType: "COMPANY", ...co, name: "Example Co", status: "active", createdAt: AT, createdBy: "operator" },
    ...(mine ? [{ ...INSTALL_COMPANY_KEY, entityType: "INSTALL_COMPANY", ...co, via: "created", setAt: AT, ownerClaimedBy: p1 }] : []),
    { ...companyMemberKey(who, p1), entityType: "COMPANY_MEMBER", ...co, role: "owner", displayName: DISPLAY, email: EMAIL },
    { ...companyMemberKey(who, p2), entityType: "COMPANY_MEMBER", ...co, role: "member", displayName: "Bo Example" },
    { ...membershipKey(p1), entityType: "COMPANY_MEMBERSHIP", personId: p1, ...co, role: "owner", joinedAt: AT },
    { ...membershipKey(p2), entityType: "COMPANY_MEMBERSHIP", personId: p2, ...co, role: "member", joinedAt: AT },
    { pk: `DEVELOPER#${p1}`, sk: "META", entityType: "DEVELOPER", provider: "github", issuer: "https://issuer.example.test", subject: "1001", displayName: DISPLAY, email: EMAIL, firstSignInAt: AT, lastSignInAt: AT, revoked: false },
    { pk: `DEVELOPER#${p2}`, sk: "META", entityType: "DEVELOPER", provider: "github", issuer: "https://issuer.example.test", subject: "1002", displayName: "Bo Example", firstSignInAt: AT, lastSignInAt: AT, revoked: false },
  ] as StoredDocument[];
}

/** Every record of one company in the State table, keyed as the code keys it. `who` is the company the rows belong to. */
export function companyRows(who: OrgId): StoredDocument[] {
  const co = { companyId: who };
  // Company B has its own people, team, installation and adapter, so the keys the whole install shares (a person's, a Slack team's, an installation's) never collide with A's.
  const mine = who === A;
  const p1 = mine ? P1 : Q1, p2 = mine ? P2 : Q2;
  const team = mine ? "T0123456789" : "T0987654321", installation = mine ? 4242 : 4343;
  const slackActor = { channel: "slack", tenant: team, userId: mine ? "U0123456789" : "U0987654321" } as const;
  const chatActor = mine ? CHAT_ACTOR : { ...CHAT_ACTOR, tenant: "tenant-2" };
  const grant = (person: string, project: string) => ({ ...projectMemberKey(who, person, project), entityType: "PROJECT_MEMBER", ...co, role: "developer", grantedAt: AT });
  return [
    // Task index rows share the DEVELOPER partition and are NOT keep-list records.
    { pk: `DEVELOPER#${p1}`, sk: `TASK#${AT}#t1`, entityType: "DEVELOPER_TASK_INDEX", taskId: "t1" },
    { ...orgProjectCatalogKey(who, "web"), entityType: "PROJECT_CATALOG", name: "web", companyId: who, firstRegisteredAt: AT, latestRevision: 3, incarnationRevision: 1 },
    { ...orgProjectCatalogKey(who, "api"), entityType: "PROJECT_CATALOG", latestRevision: 1, incarnationRevision: 1 },
    { ...projectMetaKey(who, "web"), entityType: "PROJECT_META", ...co, project: "web", incarnationRevision: 1, status: "active", description: "the web app", setupCheck: { state: "passed", workspaceId: "w1" } },
    { ...projectMetaKey(who, "api"), entityType: "PROJECT_META", ...co, project: "api", incarnationRevision: 1, status: "active" },
    { ...projectSelectionKey(who, "web"), entityType: "PROJECT_SELECTION", ...co, revision: 3 },
    ...[1, 2, 3].map((revision) => ({ ...projectRevisionKey(who, "web", revision), entityType: "PROJECT", definition: { name: "web", revision, repos: ["example/web"] } })),
    // a setup candidate waiting for approval (above the catalog's latest revision)
    { ...projectRevisionKey(who, "web", 4), entityType: "PROJECT", candidate: true, definition: { name: "web", revision: 4, repos: ["example/web"], setup: "npm ci" } },
    // rows other code keeps in the project's partition: NOT keep-list records, volatile
    { pk: projectPk(who, "web"), sk: "TESTENV#BASELINE#LATEST", entityType: "TESTENV_BASELINE", at: AT },
    { pk: projectPk(who, "web"), sk: "KNOWN_FAILING", entityType: "KNOWN_FAILING", tests: ["a"] },
    { pk: projectPk(who, "web"), sk: "SETUP_CHECK_REQUEST#r1", entityType: "SETUP_CHECK_REQUEST", expiresAt: 1_800_000_000 },
    { ...projectRevisionKey(who, "api", 1), entityType: "PROJECT", definition: { name: "api", revision: 1, repos: ["example/api"] } },
    grant(p1, "web"), grant(p1, "api"), grant(p2, "api"),
    { pk: orgScoped(who, "PROJECT_MEMBERS#web"), sk: `DEVELOPER#${p1}`, entityType: "PROJECT_MEMBER", ...co, role: "developer", grantedAt: AT },
    { pk: orgScoped(who, "PROJECT_MEMBERS#api"), sk: `DEVELOPER#${p1}`, entityType: "PROJECT_MEMBER", ...co, role: "developer", grantedAt: AT },
    { pk: orgScoped(who, "PROJECT_MEMBERS#api"), sk: `DEVELOPER#${p2}`, entityType: "PROJECT_MEMBER", ...co, role: "developer", grantedAt: AT },
    // GitHub
    { ...companyInstallationKey(who, installation), entityType: "GITHUB_COMPANY_INSTALLATION", ...co, installationId: installation, accountLogin: "example", boundAt: AT, boundBy: "operator" },
    { pk: `GITHUB_INSTALLATION#${installation}`, sk: "BINDING", entityType: "GITHUB_INSTALLATION_BINDING", ...co, installationId: installation, accountLogin: "example", boundAt: AT, boundBy: "operator", state: "active", stateAt: AT },
    { ...githubAccountKey(who, "1001"), entityType: "GITHUB_ACCOUNT_LINK", ...co, githubUserId: "1001", login: "ada", personId: p1, linkedAt: AT },
    { ...githubPersonKey(who, p1), entityType: "GITHUB_ACCOUNT_OF", ...co, githubUserId: "1001", login: "ada", personId: p1, linkedAt: AT },
    // Slack: a bound team, and a view row whose binding names another company (left out)
    { ...companyWorkspaceKey(who, team), entityType: "COMPANY_SLACK_WORKSPACE_VIEW", teamId: team, ...co, boundAt: AT, boundBy: "operator" },
    { ...teamKey(team), entityType: "SLACK_WORKSPACE_BINDING", teamId: team, ...co, boundAt: AT, boundBy: "operator" },
    ...(mine ? [
      { ...companyWorkspaceKey(who, "T0STRAYTEAM"), entityType: "COMPANY_SLACK_WORKSPACE_VIEW", teamId: "T0STRAYTEAM", ...co, boundAt: AT, boundBy: "operator" },
      { ...teamKey("T0STRAYTEAM"), entityType: "SLACK_WORKSPACE_BINDING", teamId: "T0STRAYTEAM", companyId: B, boundAt: AT, boundBy: "operator" },
    ] : []),
    // Channel links, scoped (slack) and unscoped (another adapter), each with its reverse row
    { ...orgChannelLinkKey(who, slackActor), entityType: "CHANNEL_LINK", actor: slackActor, developerId: p1, linkedAt: AT },
    { ...orgDeveloperChannelLinkKey(who, p1, slackActor), entityType: "DEVELOPER_CHANNEL_LINK", actor: slackActor, developerId: p1, linkedAt: AT },
    { ...channelLinkKey(chatActor), entityType: "CHANNEL_LINK", actor: chatActor, developerId: p2, linkedAt: AT },
    { ...developerChannelLinkKey(p2, chatActor), entityType: "DEVELOPER_CHANNEL_LINK", actor: chatActor, developerId: p2, linkedAt: AT },
    // Slack channel bindings (project to channel), another adapter's binding, the company's connected workspace and the claim of its team
    { ...slackBindingKey(who, team, "C0123456789"), entityType: "SLACK_CHANNEL_BINDING", ...co, projectName: "web", channelId: "C0123456789", updatedBy: p1 },
    { ...slackBindingKey(who, team, "C0987654321"), entityType: "SLACK_CHANNEL_BINDING", ...co, projectName: "api", channelId: "C0987654321", updatedBy: p1 },
    ...(mine ? [{ pk: `SLACK_BINDING#${team}`, sk: "CHANNEL#C0LEGACY001", entityType: "SLACK_CHANNEL_BINDING", teamId: team, channelId: "C0LEGACY001", projectName: "api" }] : []),
    { ...orgChannelBindingKey(who, { channel: "chat-bot", tenant: chatActor.tenant, space: "room-1" }), entityType: "CHANNEL_BINDING", ...co, projectName: "web" },
    { pk: orgScoped(who, "SLACK_CHANNEL_AUDIT"), sk: `${AT}#link#C0123456789#x`, entityType: "SLACK_CHANNEL_AUDIT", ...co },
    { ...companyInstallKey(who), entityType: "SLACK_COMPANY_WORKSPACE", ...co, teamId: team, teamName: "Example", botUserId: "U0BOT00001", status: "connected", connectedAt: AT, connectedBy: p1 },
    { pk: `SLACK_TEAM#${team}`, sk: "ORG", entityType: "SLACK_TEAM_ORG", orgId: who },
    // The install's old company layout: pointer, company record, member record, ban list
    { ...developerOrgPointerKey(p1), entityType: "DEVELOPER_ORG", orgId: who },
    { ...developerOrgPointerKey(p2), entityType: "DEVELOPER_ORG", orgId: who },
    { ...installCompanyKey(who), entityType: "ORG", name: "Example Co" },
    { ...installCompanyMemberKey(who, p1), entityType: "ORG_MEMBER", role: "owner" },
    { ...installCompanyBanKey(who, p2), entityType: "ORG_BAN", at: AT },
    // Linear
    { ...linearConnectionKey(who), entityType: "LINEAR_CONNECTION", ...co, organizationId: `lin-${who.slice(4, 8)}`, workspaceName: "Example Linear", urlKey: "example", status: "connected", statusAt: AT, connectedBy: p1, connectedAt: AT,
      version: 3, sealedAccess: SEALED_ACCESS, sealedRefresh: SEALED_REFRESH, accessExpiresAt: 1_800_000_000 },
    { ...linearWorkspaceKey(`lin-${who.slice(4, 8)}`), entityType: "LINEAR_WORKSPACE_BINDING", organizationId: `lin-${who.slice(4, 8)}`, ...co, boundAt: AT, boundBy: p1 },
    { ...linearTeamKey(who, "web"), entityType: "LINEAR_PROJECT_TEAM", ...co, project: "web", teamId: "team-1", teamKey: "WEB", teamName: "Web", setBy: p1, setAt: AT },
    // Account links
    { ...accountLinkKey(who, { provider: "linear", tenant: "lin-org", accountId: "acct1" }), entityType: "ACCOUNT_LINK", ...co, provider: "linear", tenant: "lin-org", accountId: "acct1", personId: p1, display: "Ada", via: "self", linkedAt: AT },
    { ...accountOfKey(who, p1, "linear"), entityType: "ACCOUNT_OF", ...co, provider: "linear", tenant: "lin-org", accountId: "acct1", personId: p1, display: "Ada", via: "self", linkedAt: AT },
    // Noise that is not keep-list: usage, a removed member's own grants
    { pk: orgScoped(who, "USAGE#2026-11-01"), sk: `${AT}#op1`, entityType: "USAGE", ...co },
    { ...projectMemberKey(who, P_OLD, "web"), entityType: "PROJECT_MEMBER", ...co, role: "developer", grantedAt: AT },
  ] as StoredDocument[];
}

/** Cloud's Companies table rows for one company, in its own key shape (`COMPANY#<c>` / `SETTINGS` ...). */
export function cloudRows(who: OrgId): Array<Record<string, unknown>> {
  const pk = `COMPANY#${who}`;
  const user = who === A ? 1001 : 2002;
  return [
    { pk, sk: "SETTINGS", companyId: who, settings: { budgets: { companyMonthlyUsdMicros: 100_000_000 }, rules: "be careful" }, version: 2, updatedAt: AT, updatedBy: "p" },
    // a row with no companyId attribute is kept when its key is the company's own partition
    { pk, sk: "PROFILE", profile: { name: "Example Co", plan: "pilot" }, version: 1 },
    { pk, sk: "AGENT_AI", companyId: who, source: "rovara", bedrock: { roleArn: ROLE_ARN }, version: 1, updatedAt: AT, updatedBy: "p" },
    { pk, sk: "TRIAL", companyId: who, githubUserId: user, unlockedAt: AT },
    { pk: `GITHUBTRIAL#${user}`, sk: "TRIAL", companyId: who, githubUserId: user, claimedAt: AT },
    { pk, sk: "SPEND_LIMIT#PROJECT#web", companyId: who, kind: "project_month", id: "web", monthlyUsdMicros: 5_000_000, version: 1 },
    { pk, sk: "SPEND_LIMIT#PERSON#a", companyId: who, kind: "person_month", id: P1, monthlyUsdMicros: 1_000_000, version: 1 },
    // not exported: an invite and a pending change
    { pk, sk: "INVITE#i1", companyId: who, invite: { email: EMAIL } },
    { pk, sk: "PENDING", companyId: who, changeId: "c1" },
  ];
}

/** The gateway's product-keys table rows of one company (`CO#[issuer, company]` / `doc#...`, `key#...`, `req#...`, `audit#...`). */
export function productKeyRows(who: OrgId): Array<Record<string, unknown>> {
  const pk = `CO#${JSON.stringify([ISSUER, who])}`;
  return [
    { pk, sk: "doc#company", v: 3, f_revision: 3, f_sources: [{ sourceId: "src1", provider: "openai", currentVersion: "v1" }, { sourceId: "src2", provider: "bedrock", currentVersion: "v1", bedrock: { roleArn: ROLE_ARN, region: "us-east-1" } }] },
    { pk, sk: "key#company#src1#v1", v: 1, f_stage: "AWSCURRENT", f_sealed: SEALED_PRODUCT_KEY, f_fingerprint: FINGERPRINT, f_createdAt: 1_700_000_000 },
    { pk, sk: "key#company#src1#v0", v: 2, f_stage: "AWSPREVIOUS", f_sealed: "SEALED-PRODUCT-KEY-0", f_fingerprint: "FINGERPRINT-0", f_createdAt: 1_690_000_000, f_purgeAfter: 1_800_000_000, expiresAt: 1_800_000_000 },
    { pk, sk: "req#company#r1", v: 1, f_requestId: "r1", expiresAt: 1_800_000_000 },
    { pk, sk: "audit#company#1", v: 1, f_revision: 1 },
    { pk: `CO#${JSON.stringify([ISSUER, "_bedrock_roles"])}`, sk: `role#${who}`, v: 1, f_cid: who },
  ];
}

export const SIGNED_IN_ACCOUNT = ["1234", "5678", "9012"].join("");

/** A CLI runner for `aws sts get-caller-identity` and nothing else. */
export const fakeStsCli: CliRunner = (args) => {
  if (args[0] !== "sts" || args[1] !== "get-caller-identity") throw new Error("the keep-guard ran a CLI call it must never run");
  return { Account: SIGNED_IN_ACCOUNT, Arn: `arn:aws:iam::${SIGNED_IN_ACCOUNT}:user/someone`, UserId: "AIDEXAMPLE" };
};

export interface Recorder { commands: string[]; reads: Array<{ consistent: boolean | undefined; limit: number | undefined }> }

/** A lib-dynamodb client over the in-memory store: GetCommand and QueryCommand (two items a page, so paging is exercised) and nothing else. */
export function fakeDocumentClient(store: MemoryDocumentStore, recorder: Recorder, pageSize = 2) {
  return {
    async send(command: unknown): Promise<unknown> {
      recorder.commands.push((command as { constructor: { name: string } }).constructor.name);
      if (command instanceof GetCommand) {
        recorder.reads.push({ consistent: command.input.ConsistentRead, limit: undefined });
        const key = command.input.Key as { pk: string; sk: string };
        return { Item: await store.get(key) };
      }
      if (command instanceof QueryCommand) {
        recorder.reads.push({ consistent: command.input.ConsistentRead, limit: command.input.Limit });
        const values = command.input.ExpressionAttributeValues as Record<string, string>;
        const prefix = values[":prefix"];
        const page = await store.query({ pk: values[":pk"]!, ...(prefix === undefined ? {} : { sk: { op: "beginsWith", prefix } }), limit: pageSize,
          ...(command.input.ExclusiveStartKey === undefined ? {} : { cursor: String(command.input.ExclusiveStartKey["cursor"]) }) });
        return { Items: page.items, ...(page.cursor === undefined ? {} : { LastEvaluatedKey: { cursor: page.cursor } }) };
      }
      throw new Error(`the keep-guard sent a command it must never send: ${(command as { constructor: { name: string } }).constructor.name}`);
    },
  };
}

export interface SecretWorld { present: Map<string, { versions: Record<string, string[]>; lastChangedDate?: Date; kmsKeyId?: string; deletedDate?: Date }>; commands: string[] }

/** A Secrets Manager client that answers DescribeSecret and nothing else (GetSecretValue throws and is recorded). */
export function fakeSecretsClient(world: SecretWorld) {
  return {
    async send(command: unknown): Promise<unknown> {
      world.commands.push((command as { constructor: { name: string } }).constructor.name);
      if (!(command instanceof DescribeSecretCommand)) throw new Error("the keep-guard sent a Secrets Manager command it must never send");
      const secret = world.present.get(command.input.SecretId as string);
      if (secret === undefined) throw new ResourceNotFoundException({ message: "not found", $metadata: {} });
      return { Name: command.input.SecretId, VersionIdsToStages: secret.versions, LastChangedDate: secret.lastChangedDate, KmsKeyId: secret.kmsKeyId, DeletedDate: secret.deletedDate, ARN: "arn:aws:secretsmanager:placeholder" };
    },
  };
}

/** The error the CLI runner raises for an AWS error: the service's error code is on `code`. */
const cliError = (code: string, operation: string): Error => Object.assign(new Error(`An error occurred (${code}) when calling the ${operation} operation`), { code });

export const ROLE_ARN = ["arn:aws:iam::", ["1234", "5678", "9012"].join(""), ":role/customer-bedrock"].join("");

export interface KmsWorld { keys: Map<string, { KeyMetadata: Record<string, unknown>; rotation?: boolean }>; calls: string[][] }

/** A CLI runner that answers `aws kms describe-key` and `aws kms get-key-rotation-status` and nothing else. */
export function fakeKmsCli(kms: KmsWorld): CliRunner {
  return (args) => {
    kms.calls.push([...args]);
    const [service, action] = args;
    const given = args[args.indexOf("--key-id") + 1] as string;
    const id = given.startsWith("arn:") ? given.slice(given.lastIndexOf("/") + 1) : given;
    if (service !== "kms" || (action !== "describe-key" && action !== "get-key-rotation-status")) throw new Error("the keep-guard ran a CLI call it must never run");
    const key = kms.keys.get(id);
    if (key === undefined) throw cliError("NotFoundException", "DescribeKey");
    if (action === "describe-key") return { KeyMetadata: key.KeyMetadata };
    if (key.rotation === undefined) throw cliError("UnsupportedOperationException", "GetKeyRotationStatus");
    return { KeyRotationEnabled: key.rotation };
  };
}

export interface World {
  state: MemoryDocumentStore; signIn: MemoryDocumentStore; cloud: MemoryDocumentStore; productKeys: MemoryDocumentStore; kms: KmsWorld; recorder: Recorder; secrets: SecretWorld; connections: Connections; options: Options;
  describer: SecretDescriber; reader: Reader; scanned: () => number;
}

export async function world(overrides: Partial<Options> = {}): Promise<World> {
  const state = new MemoryDocumentStore();
  const signIn = new MemoryDocumentStore();
  const cloud = new MemoryDocumentStore();
  const productKeys = new MemoryDocumentStore();
  for (const who of [A, B]) {
    for (const item of companyRows(who)) await state.put({ item });
    for (const item of signInRows(who)) await signIn.put({ item });
    for (const item of cloudRows(who)) await cloud.put({ item: item as StoredDocument });
    for (const item of productKeyRows(who)) await productKeys.put({ item: item as StoredDocument });
  }
  let scans = 0;
  for (const store of [state, signIn, cloud, productKeys]) { const original = store.scanPage.bind(store); store.scanPage = async (request) => { scans += 1; return original(request); }; }
  const recorder: Recorder = { commands: [], reads: [] };
  const secrets: SecretWorld = { present: new Map([
    [SLACK_SECRET, { versions: { v1: ["AWSCURRENT"] }, lastChangedDate: new Date("2026-10-01T00:00:00Z"), kmsKeyId: "key-1" }],
    [LINEAR_SECRET, { versions: { l1: ["AWSCURRENT"] }, lastChangedDate: new Date("2026-10-02T00:00:00Z"), kmsKeyId: "key-1" }],
  ]), commands: [] };
  const describer = secretsDescriber(fakeSecretsClient(secrets) as never);
  const reader = dynamoReader(fakeDocumentClient(state, recorder), "state-table");
  const signInReader = dynamoReader(fakeDocumentClient(signIn, recorder), "signin-table");
  const kms: KmsWorld = { keys: new Map([[KMS_KEY, { KeyMetadata: { KeyId: KMS_KEY, KeyState: "Enabled", Enabled: true, KeyUsage: "ENCRYPT_DECRYPT", KeySpec: "SYMMETRIC_DEFAULT", Origin: "AWS_KMS", Arn: "arn:aws:kms:placeholder", CreationDate: 1_700_000_000 }, rotation: true }]]), calls: [] };
  const options: Options = { company: A, profile: "example-profile", region: "us-east-1", force: false, env: "beta", stack: "AgentXControlPlane", connectorPrefix: "agentx/connectors/", extraSecrets: [], workspaceIds: [], kmsKeyIds: [KMS_KEY], signInTable: "signin-table", productKeysTable: "product-keys-table", productKeysIssuer: ISSUER, ...overrides };
  const connections: Connections = {
    state: reader, signIn: signInReader, companies: dynamoReader(fakeDocumentClient(cloud, recorder), "companies-table"), productKeys: dynamoReader(fakeDocumentClient(productKeys, recorder), "product-keys-table"),
    kms: kmsDescriber(fakeKmsCli(kms), options), secrets: describer,
  };
  return { state, signIn, cloud, productKeys, kms, recorder, secrets, connections, options, describer, reader, scanned: () => scans };
}

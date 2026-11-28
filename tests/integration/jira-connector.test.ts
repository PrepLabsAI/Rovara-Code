// #1650: a project is always registered in a company (the name-only `POST /v1/admin/projects` refuses), so registration here is the company's own, its repository
// checked against the company's GitHub App binding. The Slack orchestrator's workspace connector routes, and the thread setup that listed connectors, find the
// workspace's project by name alone, which no company holds, so they refuse before any credential read or Atlassian call (as for every connector type:
// tests/contract/generic-connector-routes.test.ts); #1662 deletes them.
import { randomUUID } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { connectMcp, JIRA_MCP_ENDPOINT } from "@agentx/gateway";
import { NO_COMPANY_REFUSED } from "../../packages/broker/src/aws/company-layout.js";
import { githubConnectorType, type ConnectorType } from "../../packages/broker/src/aws/connector-types.js";
import { GithubInstallationBindings } from "../../packages/broker/src/aws/github-credentials.js";
import { jiraConnectorType } from "../../packages/broker/src/aws/jira-connector-type.js";
import { ownerKeyForSubject } from "../../packages/broker/src/aws/lambda.js";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";
import { startFakeAtlassian, type FakeAtlassian } from "../support/fake-atlassian-mcp.js";
import { TEST_COMPANY, call, createBroker, issuer, loadSlackBroker, orchestratorPrincipal, seedCompanyProject, type Handler } from "../support/slack-broker.js";
import { slackCompanyFake } from "../support/slack-company-fake.js";

const team = "T0BSHLLUGBD";
const channel = "C0123456789";
const thread = `${team}/${channel}/1695500000.000001`;
const pratik = "U0123456789";
const admin = { subject: "admin-subject", admin: true };
const service = { principal: orchestratorPrincipal, thread, slackUser: pratik };
const IDENTITY = { issuer, subject: "admin-subject", ownerKey: "a".repeat(64), isAdministrator: true, claims: {} };
type Module = { registerProjectForTests: (input: unknown, identity: unknown, value: unknown, companyId: string) => Promise<Record<string, unknown>> };
let module: Module;

// A real service-account API token is about 192 characters; this string is that long too, so a
// truncation bug (the 128-character Keychain cut a real deployment can hit) would show up here.
const TOKEN = `ATATT-test-${"x".repeat(181)}`;
const CLOUD = "1437bb04-4c88-4efd-9d38-658e8febfeba";
// The description override a project can give an approved tool, as docs/connectors/jira.md's
// example does for searchJiraIssuesUsingJql (there for project PAY; here for KAN).
const SEARCH_DESCRIPTION = 'Search Jira issues in project KAN with JQL. AgentX adds the project filter itself; send only the rest of the query, for example status = "To Do" ORDER BY created DESC.';

const jiraConnectorConfig = {
  name: "jira", type: "jira", credentialRef: "jira-agentx-sa",
  scopes: [{ alias: "kan", cloudId: CLOUD, projectKey: "KAN" }],
  tools: [
    { name: "searchJiraIssuesUsingJql", access: "read", description: SEARCH_DESCRIPTION },
    { name: "getJiraIssue", access: "read" },
    { name: "createJiraIssue", access: "write" },
    { name: "addOrEditJiraIssueComment", access: "write" },
  ],
};

function projectRegistrationBody(): Record<string, unknown> {
  return {
    definition: {
      name: "payments", revision: 1,
      repositories: [{ name: "demo", url: "https://github.com/example/demo.git", path: "repo/demo", defaultBranch: "main", credentialRef: "github-app" }],
      setup: [], readiness: [], orchestratorInstructions: "Delegate work.",
      integrations: { connectors: [jiraConnectorConfig] },
    },
    runtimeBinding: {
      deploymentMode: "ec2-ebs" as const,
      launchTemplateId: "lt-0123456789abcdef0",
      subnets: [{ availabilityZone: "us-east-1a", subnetId: "subnet-0123456789abcdef0" }],
      volumeSizeGiB: 20,
      volumeType: "gp3" as const,
    },
    preflight: true,
  };
}

function registerCredential(handler: Handler) {
  return call(handler, { method: "POST", path: "/v1/admin/credentials", user: admin,
    body: { ref: "jira-agentx-sa", type: "static-secret", secretName: "agentx/connectors/jira-agentx-sa" } });
}

let currentFake: FakeAtlassian | undefined;

/** A broker serving github (unused here) and jira, backed by a fresh fake Atlassian MCP server, its GitHub App installed for the test company. */
async function setupFake(fakeOptions: { tokenAuth?: boolean } = {}) {
  const fake = await startFakeAtlassian({
    token: TOKEN, issues: { "KAN-1": "KAN-1", "OPS-1": "OPS-1" },
    ...(fakeOptions.tokenAuth === undefined ? {} : { tokenAuth: fakeOptions.tokenAuth }),
  });
  currentFake = fake;
  const connect: typeof connectMcp = (input) => {
    expect(input.endpoint.href).toBe(JIRA_MCP_ENDPOINT.href);
    return connectMcp({ ...input, endpoint: fake.url });
  };
  const jira: ConnectorType = {
    type: "jira",
    resolve: (config, project, context) => jiraConnectorType.resolve(config, project, { ...context, connect }),
  };
  const secrets = { read: vi.fn(async (name: string) => (name === "agentx/connectors/jira-agentx-sa" ? JSON.stringify({ apiKey: TOKEN }) : undefined)) };
  const db = new FakeDynamoDb();
  const githubBindings = new GithubInstallationBindings(db, "state");
  await githubBindings.backfill(async () => []);
  await githubBindings.claim(TEST_COMPANY, 77, "example", "operator");
  // #1650: the Slack team is the test company's, as every Slack workspace now reaches the product only through its company.
  const { workspaces, companies } = slackCompanyFake({ teams: [team] });
  const { handler, brokerInput } = createBroker({
    connectorTypes: { github: githubConnectorType, jira },
    connectorCredentials: { secrets, githubApp: { ref: "github-app", secretName: "agentx/connectors/github-app" } },
    extra: { documentClient: db, githubBindings, workspaces, companies,
      githubPullRequests: { reconcilePullRequest: vi.fn(), getPullRequest: vi.fn(), updatePullRequest: vi.fn(), installationIdFor: vi.fn(async () => 77) } },
  });
  const register = () => module.registerProjectForTests(brokerInput, IDENTITY, projectRegistrationBody(), TEST_COMPANY);
  return { fake, db, handler, secrets, register };
}

beforeAll(async () => {
  module = await loadSlackBroker() as unknown as Module;
});

let log: MockInstance<typeof console.log>;
beforeEach(() => { log = vi.spyOn(console, "log").mockImplementation(() => undefined); });
afterEach(async () => {
  log.mockRestore();
  await currentFake?.close();
  currentFake = undefined;
});

const logLines = () => log.mock.calls.map(([line]) => String(line));

/** An old-engine workspace of the thread, named by project name alone, beside the company's project and its channel binding (in the company's partition, #1650). */
function oldWorkspace(db: FakeDynamoDb): string {
  seedCompanyProject(db);
  const at = "2026-11-28T12:00:00.000Z";
  const workspaceId = randomUUID();
  db.set({ pk: `WORKSPACE#${workspaceId}`, sk: "META", entityType: "WORKSPACE", id: workspaceId, ownerKey: ownerKeyForSubject("slack-thread", thread), deploymentMode: "ec2-ebs",
    projectName: "payments", projectRevision: 1, rootPath: "/mnt/workspace", status: "READY", fence: 1, createdAt: at, updatedAt: at });
  return `/v1/service/workspaces/${workspaceId}/connectors/jira`;
}

describe("jira connector, end to end against a fake Atlassian MCP server", () => {
  it("refuses registration until the credential is registered, then registers with a connected preflight", async () => {
    const { fake, handler, register } = await setupFake();
    await expect(register()).rejects.toMatchObject({
      code: "CONFIG_INVALID",
      message: "CONFIG_INVALID: connector jira: credential jira-agentx-sa is not registered; run agentx admin credential register first",
    });

    expect((await registerCredential(handler)).status).toBe(201);
    const registered = await register();
    expect(registered).toMatchObject({ duplicate: false });
    expect(registered.preflight).toEqual({ connectors: [{
      name: "jira", status: "connected",
      offered: ["jira__searchJiraIssuesUsingJql", "jira__getJiraIssue", "jira__createJiraIssue", "jira__addOrEditJiraIssueComment"],
      skipped: [],
    }] });
    expect(fake.authorizations.length).toBeGreaterThan(0);
    for (const authorization of fake.authorizations) expect(authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("reports API-token authentication disabled at Atlassian as not connected, naming the connector, and still registers", async () => {
    const { handler, register } = await setupFake({ tokenAuth: false });
    expect((await registerCredential(handler)).status).toBe(201);
    const registered = await register();
    expect(registered).toMatchObject({ duplicate: false });
    const preflight = registered.preflight as { connectors: Array<{ name: string; status: string; problem?: string; offered: string[]; skipped: unknown[] }> };
    expect(preflight.connectors).toHaveLength(1);
    expect(preflight.connectors[0]).toMatchObject({ name: "jira", status: "not_connected", offered: [], skipped: [] });
    expect(preflight.connectors[0]!.problem).toContain("Jira rejected the credential twice; check the service account's API token (complete, not expired)");
    const warnings = registered.warnings as string[];
    expect(warnings.some((line) => line.startsWith("connector jira: "))).toBe(true);
  });

  it("refuses the old workspace connector routes with no company, before any credential read or Atlassian call", async () => {
    const { fake, db, handler, secrets } = await setupFake();
    expect((await registerCredential(handler)).status).toBe(201);
    secrets.read.mockClear();
    const path = oldWorkspace(db);
    for (const answer of [
      await call(handler, { method: "GET", path: `${path}/tools`, service }),
      await call(handler, { method: "POST", path: `${path}/call`, service,
        body: { requestId: randomUUID(), scope: "kan", tool: "getJiraIssue", schemaHash: "a".repeat(64), arguments: { issueIdOrKey: "KAN-1" } } }),
    ]) {
      expect(answer.status).toBe(403);
      expect(answer.body.error).toEqual({ code: "FORBIDDEN", message: NO_COMPANY_REFUSED });
    }
    expect(secrets.read).not.toHaveBeenCalled();
    expect(fake.calls).toEqual([]);
  });

  it("never reveals the token", async () => {
    const { fake, db, handler, register } = await setupFake();
    const responses: unknown[] = [];
    // Refused, then registered, with a connected preflight.
    responses.push(await register().catch((error: unknown) => (error instanceof Error ? error.message : String(error))));
    responses.push(await registerCredential(handler));
    responses.push(await register());
    // The old workspace connector routes, refused.
    const path = oldWorkspace(db);
    responses.push(await call(handler, { method: "GET", path: `${path}/tools`, service }));
    responses.push(await call(handler, { method: "POST", path: `${path}/call`, service,
      body: { requestId: randomUUID(), scope: "kan", tool: "createJiraIssue", schemaHash: "a".repeat(64), arguments: { summary: "Flaky login", issueType: "Bug" } } }));

    expect(JSON.stringify(responses)).not.toContain(TOKEN);
    expect(logLines().join("\n")).not.toContain(TOKEN);
    expect(fake.authorizations.length).toBeGreaterThan(0);
  });
});

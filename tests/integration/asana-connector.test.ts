// tests/integration/asana-connector.test.ts
// #1650: a project is always registered in a company (the name-only `POST /v1/admin/projects` refuses), so registration here is the company's own, its repository
// checked against the company's GitHub App binding. The Slack orchestrator's workspace connector routes, and the thread setup that listed connectors, find the
// workspace's project by name alone, which no company holds, so they refuse before any token refresh or vendor call (as for every connector type:
// tests/contract/generic-connector-routes.test.ts); #1662 deletes them.
import { randomUUID } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { ASANA_MCP_ENDPOINT, ASANA_TOKEN_ENDPOINT, connectMcp } from "@agentx/gateway";
import { asanaConnectorType } from "../../packages/broker/src/aws/asana-connector-type.js";
import { NO_COMPANY_REFUSED } from "../../packages/broker/src/aws/company-layout.js";
import { githubConnectorType, type ConnectorType } from "../../packages/broker/src/aws/connector-types.js";
import { GithubInstallationBindings } from "../../packages/broker/src/aws/github-credentials.js";
import { ownerKeyForSubject } from "../../packages/broker/src/aws/lambda.js";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";
import { startFakeAsana, type FakeAsana } from "../support/fake-asana.js";
import { memorySecretStore } from "../support/refresh-token-fakes.js";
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

const SECRET = "agentx/connectors/asana-bot";
const CLIENT = { clientId: "1210000000000777", clientSecret: `asana-client-secret-${"s".repeat(24)}` };
const REFRESH = `asana-refresh-original-${"r".repeat(40)}`;
const PROJECT = "1210000000000010";
const OTHER_PROJECT = "1210000000000020";
const TASKS = {
  "1210000000000101": { projects: [PROJECT] },
  "1210000000000201": { projects: [OTHER_PROJECT] },
  "1210000000000301": { projects: [], parent: "1210000000000101" },
};

const asanaConfig = {
  name: "asana", type: "asana", credentialRef: "asana-bot",
  scopes: [{ alias: "payments", projectGid: PROJECT }],
  tools: [
    { name: "search_tasks", access: "read" },
    { name: "get_task", access: "read" },
    { name: "get_tasks", access: "read" },
    { name: "create_tasks", access: "write" },
    { name: "add_comment", access: "write" },
  ],
};

function projectRegistrationBody(): Record<string, unknown> {
  return {
    definition: {
      name: "payments", revision: 1,
      repositories: [{ name: "demo", url: "https://github.com/example/demo.git", path: "repo/demo", defaultBranch: "main", credentialRef: "github-app" }],
      setup: [], readiness: [], orchestratorInstructions: "Delegate work.",
      integrations: { connectors: [asanaConfig] },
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

let currentFake: FakeAsana | undefined;

/** A broker serving asana against a fresh fake Asana (token endpoint and MCP server), its GitHub App installed for the test company. */
async function setupFake() {
  const fake = await startFakeAsana({ ...CLIENT, refreshToken: REFRESH, tasks: TASKS });
  currentFake = fake;
  const connect: typeof connectMcp = (input) => {
    expect(input.endpoint.href).toBe(ASANA_MCP_ENDPOINT.href);
    return connectMcp({ ...input, endpoint: fake.mcpUrl });
  };
  const asana: ConnectorType = { type: "asana", resolve: (config, project, context) => asanaConnectorType.resolve(config, project, { ...context, connect }) };
  // The registry's token requests go to Asana's token endpoint; here that is the fake's.
  const fetchImplementation: typeof fetch = (url, init) => {
    const href = url instanceof URL ? url.href : typeof url === "string" ? url : url.url;
    expect(href).toBe(ASANA_TOKEN_ENDPOINT.href);
    return fetch(fake.tokenUrl, init);
  };
  const secrets = memorySecretStore({ [SECRET]: JSON.stringify({ ...CLIENT, refreshToken: REFRESH }), "agentx/connectors/asana-key": JSON.stringify({ apiKey: "not-an-asana-credential" }) });
  const db = new FakeDynamoDb();
  const githubBindings = new GithubInstallationBindings(db, "state");
  await githubBindings.backfill(async () => []);
  await githubBindings.claim(TEST_COMPANY, 77, "example", "operator");
  // #1650: the Slack team is the test company's, as every Slack workspace now reaches the product only through its company.
  const { workspaces, companies } = slackCompanyFake({ teams: [team] });
  const { handler, brokerInput } = createBroker({
    connectorTypes: { github: githubConnectorType, asana },
    connectorCredentials: { secrets, githubApp: { ref: "github-app", secretName: "agentx/connectors/github-app" }, fetchImplementation },
    extra: { documentClient: db, githubBindings, workspaces, companies,
      githubPullRequests: { reconcilePullRequest: vi.fn(), getPullRequest: vi.fn(), updatePullRequest: vi.fn(), installationIdFor: vi.fn(async () => 77) } },
  });
  const register = () => module.registerProjectForTests(brokerInput, IDENTITY, projectRegistrationBody(), TEST_COMPANY);
  return { fake, db, handler, register };
}

function registerCredential(handler: Handler, type = "oauth-refresh-token", secretName = SECRET) {
  return call(handler, { method: "POST", path: "/v1/admin/credentials", user: admin, body: { ref: "asana-bot", type, secretName } });
}

beforeAll(async () => { module = await loadSlackBroker() as unknown as Module; });

let log: MockInstance<typeof console.log>;
beforeEach(() => { log = vi.spyOn(console, "log").mockImplementation(() => undefined); });
afterEach(async () => {
  log.mockRestore();
  await currentFake?.close();
  currentFake = undefined;
});

describe("asana connector, end to end against a fake Asana", () => {
  it("refuses registration until an oauth-refresh-token credential is registered, then registers with a connected preflight", async () => {
    const { fake, handler, register } = await setupFake();
    await expect(register()).rejects.toMatchObject({ code: "CONFIG_INVALID", message: "CONFIG_INVALID: connector asana: credential asana-bot is not registered; run agentx admin credential authorize first" });

    expect((await registerCredential(handler, "static-secret", "agentx/connectors/asana-key")).status).toBe(201);
    await expect(register()).rejects.toMatchObject({ code: "CONFIG_INVALID", message: "CONFIG_INVALID: connector asana: credential asana-bot is static-secret; an Asana connector needs oauth-refresh-token" });

    expect((await registerCredential(handler)).status).toBe(201);
    const registered = await register();
    expect(registered).toMatchObject({ duplicate: false });
    expect(registered.preflight).toEqual({ connectors: [{
      name: "asana", status: "connected",
      offered: ["asana__search_tasks", "asana__get_task", "asana__get_tasks", "asana__create_tasks", "asana__add_comment"],
      skipped: [],
    }] });
    expect(fake.refreshes).toEqual([REFRESH]);
    for (const authorization of fake.authorizations) expect(authorization).toMatch(/^Bearer asana-access-1-/);
  });

  it("refuses the old workspace connector routes with no company, before any token refresh or Asana call", async () => {
    const { fake, db, handler } = await setupFake();
    expect((await registerCredential(handler)).status).toBe(201);
    seedCompanyProject(db);
    const at = "2026-11-28T12:00:00.000Z";
    // An old-engine workspace of the thread, named by project name alone, beside the company's channel binding (seedCompanyProject's, in its partition: #1650).
    const workspaceId = randomUUID();
    db.set({ pk: `WORKSPACE#${workspaceId}`, sk: "META", entityType: "WORKSPACE", id: workspaceId, ownerKey: ownerKeyForSubject("slack-thread", thread), deploymentMode: "ec2-ebs",
      projectName: "payments", projectRevision: 1, rootPath: "/mnt/workspace", status: "READY", fence: 1, createdAt: at, updatedAt: at });
    const path = `/v1/service/workspaces/${workspaceId}/connectors/asana`;
    for (const answer of [
      await call(handler, { method: "GET", path: `${path}/tools`, service }),
      await call(handler, { method: "POST", path: `${path}/call`, service, body: { requestId: randomUUID(), scope: "payments", tool: "add_comment", schemaHash: "a".repeat(64), arguments: { task_id: "1210000000000101", text: "x" } } }),
    ]) {
      expect(answer.status).toBe(403);
      expect(answer.body.error).toEqual({ code: "FORBIDDEN", message: NO_COMPANY_REFUSED });
    }
    expect(fake.refreshes).toEqual([]);
    expect(fake.calls).toEqual([]);
  });
});

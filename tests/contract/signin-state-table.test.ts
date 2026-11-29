// SIGNIN-STATE-TABLE (0.5.34): the sign-in function's company audit rows go to the real State table (STATE_TABLE_NAME is never a switch). #1614: company mode is the only mode, so
// there is no "company layer off" init any more; the old switch variables, set or not, change nothing. infra/lib/developer-signin.ts sets the
// variable always; tests/contract/developer-signin-infrastructure.test.ts pins the synthesized value.
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";
import type * as DynamoModule from "@aws-sdk/lib-dynamodb";
import type * as AuditModule from "../../packages/broker/src/developer/company-signin-audit.js";
import type * as ServerModule from "../../packages/broker/src/developer/server.js";
import { createSlackWorkspaceBindings } from "../../packages/broker/src/aws/slack-workspace-binding.js";
import { slackTokens } from "../../packages/testing/src/channel/slack-world.js";

const seen = vi.hoisted<{ db: unknown; auditTables: string[]; deps: unknown }>(() => ({ db: undefined, auditTables: [], deps: undefined }));
vi.mock("@aws-sdk/lib-dynamodb", async (original) => ({ ...await original<typeof DynamoModule>(), DynamoDBDocumentClient: { from: () => seen.db } }));
vi.mock("../../packages/broker/src/developer/company-signin-audit.js", async (original) => {
  const actual = await original<typeof AuditModule>();
  return { ...actual, createCompanySignInAuditWriter: (options: Parameters<typeof actual.createCompanySignInAuditWriter>[0]) => { seen.auditTables.push(options.tableName); return actual.createCompanySignInAuditWriter(options); } };
});
vi.mock("../../packages/broker/src/developer/server.js", async (original) => {
  const actual = await original<typeof ServerModule>();
  return { ...actual, createDeveloperIdentityHandler: (deps: ServerModule.DeveloperIdentityDependencies) => { seen.deps = deps; return actual.createDeveloperIdentityHandler(deps); } };
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

const BASE = {
  AGENTX_ENV: "test", AWS_REGION: "us-east-1", DEVELOPER_TOKEN_ISSUER: "https://signin.example.test/v1/auth", DEVELOPER_SIGNIN_TABLE_NAME: "signin",
  DEVELOPER_TOKEN_KEY_ARN: "test-key", SLACK_SECRET_ARN: "test-slack", TASK_TOKEN_KEY_ARN: "", DEVELOPER_OIDC_ISSUER: "",
};

async function init(env: Record<string, string>) {
  vi.resetModules(); seen.db = new FakeDynamoDb(); seen.auditTables = [];
  for (const [key, value] of Object.entries({ ...BASE, ...env })) vi.stubEnv(key, value);
  const { createAwsDeveloperIdentityHandler, handler } = await import("../../packages/broker/src/aws/developer-identity.js");
  return { createAwsDeveloperIdentityHandler, handler };
}

describe("DeveloperIdentity's init and the State table", () => {
  it.each([["disabled"], [""]])("CompanySignIn on, SlackCompanyWorkspaces %j: init succeeds and audit writes go to the real State table", async (slack) => {
    const { handler } = await init({ COMPANY_SIGNIN: "enabled", SLACK_COMPANY_WORKSPACES: slack, STATE_TABLE_NAME: "agentx-staging-state" });
    // The handler's own init (Slack company mode stays off): a company-layer request is served.
    expect(await handler({ kind: "company-invite-create", codeHash: "a".repeat(64), expiresInHours: 24 } as never)).toMatchObject({ ok: true });
    expect(seen.auditTables).toEqual(["agentx-staging-state"]);
  });

  it("CompanySignIn on, Slack company mode on: the same real State table", async () => {
    const { createAwsDeveloperIdentityHandler } = await init({ COMPANY_SIGNIN: "enabled", SLACK_COMPANY_WORKSPACES: "enabled", STATE_TABLE_NAME: "agentx-staging-state", SLACK_TEAM_ID: "T0INSTALL1" });
    createAwsDeveloperIdentityHandler(process.env);
    expect(seen.auditTables).toEqual(["agentx-staging-state"]);
  });

  it("#1680: a named company's sign-in email lookup lists its own workspaces on the State table and asks each one's Slack", async () => {
    const { createAwsDeveloperIdentityHandler } = await init({ STATE_TABLE_NAME: "agentx-staging-state", SLACK_TEAM_ID: "T0INSTALL1" });
    const db = seen.db as FakeDynamoDb;
    const company = "org_aaaaaaaaaaaaaaaaaaaa", team = "T0ACME001";
    const bindings = createSlackWorkspaceBindings({ client: db, tableName: "agentx-staging-state" });
    await bindings.bind(company, team, "operator");
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string | URL) => {
      asked.push(new URL(url).pathname);
      return Response.json({ ok: true, user: { id: "U0FOUND01", team_id: team, deleted: false, is_bot: false } });
    });
    const send = vi.spyOn(db, "send");
    createAwsDeveloperIdentityHandler(process.env, { requireCompany: (teamId) => bindings.requireCompany(teamId), tokenForCompany: async () => slackTokens("acme").bot });
    const companyDirectory = (seen.deps as ServerModule.DeveloperIdentityDependencies).companyDirectory!;
    expect(await companyDirectory(company)!.lookupByEmail("person@example.test")).toEqual({ userId: "U0FOUND01" });
    expect(asked).toEqual(["/api/users.lookupByEmail"]);
    const query = send.mock.calls.map(([command]) => command).find((command) => command.constructor.name === "QueryCommand")!;
    expect(query.input).toMatchObject({ TableName: "agentx-staging-state", ExpressionAttributeValues: { ":pk": `ORG#${company}#SLACK_WORKSPACES` }, ProjectionExpression: "pk, sk, entityType, teamId, companyId, boundAt, boundBy" });
    // Another company, with no workspace of its own: none, and Slack is not asked.
    expect(await companyDirectory("org_bbbbbbbbbbbbbbbbbbbb")!.lookupByEmail("person@example.test")).toBe("none");
    expect(asked).toEqual(["/api/users.lookupByEmail"]);
  });

  it("company layer on without a State table is still a loud init failure (a misconfiguration, not a switch)", async () => {
    const { createAwsDeveloperIdentityHandler } = await init({ COMPANY_SIGNIN: "enabled", STATE_TABLE_NAME: "" });
    expect(() => createAwsDeveloperIdentityHandler(process.env)).toThrow(/STATE_TABLE_NAME/u);
  });
});

import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { ownerKeyForSubject } from "../../packages/broker/src/aws/lambda.js";
import { RepositoryGrantService } from "../../packages/broker/src/repository-access.js";
import { SLACK_WEB_SIGNIN_NOTICE } from "../../packages/broker/src/aws/slack-action-classes.js";

describe("thread-authenticated GitHub MCP routes", () => {
  it("refuses discovery and calls for a workspace whose project is found by name alone (#1650)", async () => {
    Object.assign(process.env, {
      AWS_REGION: "us-east-1", STATE_TABLE_NAME: "unused", ARTIFACT_BUCKET_NAME: "unused",
      OIDC_ISSUER: "https://identity.example.test",
      GITHUB_APP_PRIVATE_KEY_SECRET_ARN: "arn:aws:secretsmanager:us-east-1:111122223333:secret:test",
      GITHUB_APP_CREDENTIAL_REF: "github-app", GITHUB_APP_ACCOUNT: "example", GITHUB_APP_ID: "123", GITHUB_APP_INSTALLATION_ID: "456",
    });
    const { createAwsBrokerHandler } = await import("../../packages/broker/src/aws/broker.js");
    const issuer = "https://identity.example.test";
    const teamId = "T0123456789";
    const channelId = "C0123456789";
    const thread = `${teamId}/${channelId}/1758240000.000100`;
    const orchestratorRoleArn = "arn:aws:iam::111122223333:role/service/AgentXSlackOrchestrator-TaskRole";
    const orchestratorPrincipal = "arn:aws:sts::111122223333:assumed-role/AgentXSlackOrchestrator-TaskRole/task";
    const ownerKey = ownerKeyForSubject("slack-thread", thread);
    const workspaceId = randomUUID();
    const now = new Date().toISOString();
    const records = new Map<string, Record<string, unknown>>();
    const key = (pk: string, sk: string) => `${pk}\0${sk}`;
    records.set(key(`WORKSPACE#${workspaceId}`, "META"), {
      deploymentMode: "ec2-ebs" as const,
      id: workspaceId,
      ownerKey,
      projectName: "demo",
      projectRevision: 2,
      environmentDigest: `example.test/agentx@sha256:${"a".repeat(64)}`,
      rootPath: "/mnt/workspace",
      status: "READY",
      activeOperationId: null,
      fence: 1,
      createdAt: now,
      updatedAt: now,
    });
    const membershipKey = key(`MEMBER#${ownerKey}`, "PROJECT#demo");
    records.set(membershipKey, { ownerKey, projectName: "demo", role: "developer" });
    const repository = { name: "demo", url: "https://github.com/example/demo.git", credentialRef: "github-app" };
    const policy = { tools: [{ name: "issue_write", access: "write" }] };
    const definition = { revision: 2, repositories: [repository], integrations: { githubMcp: policy } };
    records.set(key("PROJECT#demo", "REV#000000000002"), { definition });
    const documentClient = { send: vi.fn(async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
      if (command.constructor.name === "GetCommand") {
        const itemKey = command.input.Key as { pk: string; sk: string };
        return { Item: records.get(key(itemKey.pk, itemKey.sk)) };
      }
      if (command.constructor.name === "QueryCommand") {
        const values = command.input.ExpressionAttributeValues as Record<string, string>;
        const prefix = `${values[":pk"]}\0${values[":revision"] ?? ""}`;
        const matches = [...records.entries()]
          .filter(([recordKey]) => recordKey.startsWith(prefix))
          .sort(([left], [right]) => right.localeCompare(left))
          .map(([, item]) => item);
        return { Items: matches.slice(0, (command.input.Limit as number | undefined) ?? matches.length) };
      }
      if (command.constructor.name === "PutCommand") {
        const item = command.input.Item as { pk: string; sk: string; result: { status: string } };
        const recordKey = key(item.pk, item.sk);
        if (command.input.ConditionExpression === "attribute_not_exists(pk)" && records.has(recordKey)) {
          throw Object.assign(new Error("duplicate"), { name: "ConditionalCheckFailedException" });
        }
        records.set(recordKey, structuredClone(item));
        return {};
      }
      throw new Error("MCP must not dispatch a worker or change workspace state");
    }) };
    const credentials = vi.fn(async () => ({ owner: "example", repo: "demo", token: "server-secret" }));
    const call = vi.fn(async () => ({ content: [{ type: "text", text: "created" }] }));
    const resolveCredential = vi.fn<ConstructorParameters<typeof RepositoryGrantService>[1]>(async () => {
      throw new Error("this synthetic broker route must not resolve a repository credential");
    });
    const connect = vi.fn(async () => ({
      tools: [{ name: "issue_write", description: "Create an issue", inputSchema: { type: "object", properties: {
        owner: { type: "string" }, repo: { type: "string" }, title: { type: "string" }, method: { type: "string", enum: ["create"] },
      }, required: ["owner", "repo", "method"] } }], call, close: vi.fn(async () => undefined),
    }));
    const handler = createAwsBrokerHandler({
      documentClient: documentClient as never, s3: {} as never, tableName: "state", artifactBucketName: "artifacts",
      issuer, adminClaim: "groups", adminValues: ["admins"], callbackSigningKey: "c".repeat(64),
      repositoryGrants: new RepositoryGrantService(Buffer.alloc(32, 0x5a), resolveCredential),
      githubPullRequests: {} as never, codeBuild: {} as never, githubMcp: { credentials, connect },
      slack: { orchestratorRoleArn, memberWorkspaceLimit: 3, organizationWorkspaceLimit: 20 },
    });
    const request = (method: string, requestingThread = thread, body?: unknown, repositoryName = "demo") => handler({
      version: "2.0", rawPath: `/v1/service/workspaces/${workspaceId}/github/${method === "GET" ? "tools" : "call"}`,
      rawQueryString: `repository=${repositoryName}`,
      headers: { "x-agentx-slack-thread": requestingThread, "x-agentx-slack-user": "U0123456789" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      requestContext: { requestId: randomUUID(), http: { method }, authorizer: { iam: { userArn: orchestratorPrincipal } } },
    });
    // #1650: the route found the workspace's project and grant by name alone (`PROJECT#demo`, `MEMBER#<owner>`), which no company holds; #1662 deletes the route. A Slack
    // caller is now its team's company's member or nobody, and this team has no company, so the thread caller is refused (web sign-in) before the route runs: before any
    // credential or GitHub connection. A company member meets the route's own NO_COMPANY_REFUSED (tests/contract/generic-connector-routes.test.ts).
    for (const answer of [await request("GET"), await request("POST", thread, { requestId: randomUUID(), repository: "demo", tool: "issue_write", schemaHash: "a".repeat(64), arguments: { method: "create" } })]) {
      expect(answer.statusCode).toBe(403);
      expect((JSON.parse(answer.body) as { error?: unknown }).error).toEqual({ code: "FORBIDDEN", message: SLACK_WEB_SIGNIN_NOTICE });
    }
    // The retired OIDC developer path reaches no workspace route at all.
    const throughOidc = await handler({
      version: "2.0", rawPath: `/v1/workspaces/${workspaceId}/github/tools`,
      rawQueryString: "repository=demo", headers: {},
      requestContext: { requestId: randomUUID(), http: { method: "GET" }, authorizer: { jwt: { claims: { iss: issuer, sub: "alice" } } } },
    });
    expect(throughOidc.statusCode).toBe(403);
    expect(throughOidc.body).toContain("Slack");
    expect(credentials).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
    expect(resolveCredential).not.toHaveBeenCalled();
    expect([...records.keys()].some((recordKey) => recordKey.includes("GITHUB_MCP#"))).toBe(false);
    expect(records.get(key(`WORKSPACE#${workspaceId}`, "META"))?.status).toBe("READY");
  });
});

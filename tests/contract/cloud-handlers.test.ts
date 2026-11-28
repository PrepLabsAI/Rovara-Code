import { createHash, randomUUID } from "node:crypto";
import type { WorkerInvocation } from "@agentx/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  adaptHttpApiEvent,
  identityFromJwtClaims,
  parseRuntimeBinding,
} from "../../packages/broker/src/aws/lambda.js";
import { createOutboxPublisherHandler } from "../../packages/broker/src/aws/outbox-publisher.js";
import { createDispatcherHandler } from "../../packages/broker/src/aws/dispatcher.js";
import type { Ec2Delivery } from "../../packages/broker/src/aws/ec2-delivery.js";
import type { Ec2OutboxRecord } from "../../packages/broker/src/aws/lambda.js";
import { RepositoryGrantService } from "../../packages/broker/src/repository-access.js";
import { SLACK_WEB_SIGNIN_NOTICE } from "../../packages/broker/src/aws/slack-action-classes.js";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";

describe("AWS control-plane handlers", () => {
  it("reads browser cookies from the HTTP API's cookies field, where payload 2.0 puts them", () => {
    const request = adaptHttpApiEvent({
      version: "2.0",
      rawPath: "/v1/auth/callback/slack",
      headers: { host: "api.example" },
      cookies: ["__Host-agentx_review_pkce=verifier", "other=1"],
      requestContext: { requestId: "request-1", http: { method: "GET" } },
    });
    expect(request.headers.cookie).toBe("__Host-agentx_review_pkce=verifier; other=1");
  });

  it("adapts HTTP API events and derives identity only from verified JWT claims", () => {
    const request = adaptHttpApiEvent({
      version: "2.0",
      rawPath: "/v1/projects/payments/workspace",
      rawQueryString: "revision=1",
      headers: { authorization: "Bearer opaque" },
      requestContext: {
        requestId: "request-1",
        http: { method: "GET" },
        authorizer: { jwt: { claims: { iss: "https://issuer.example", sub: "alice", groups: "[admins]" } } },
      },
    });
    expect(request.path).toBe("/v1/projects/payments/workspace?revision=1");
    expect(request.method).toBe("GET");

    const identity = identityFromJwtClaims(request.jwtClaims, {
      issuer: "https://issuer.example",
      adminClaim: "groups",
      adminValues: ["admins"],
    });
    expect(identity.ownerKey).toBe(
      createHash("sha256").update("https://issuer.example").update("\0").update("alice").digest("hex"),
    );
    expect(identity.isAdministrator).toBe(true);
  });

  it.each(["instances-ebs", "demo-microvm"])("rejects retired %s bindings", (deploymentMode) => {
    expect(() => parseRuntimeBinding({ deploymentMode })).toThrow(/CONFIG_INVALID/);
  });

  it("publishes only pending outbox stream images and marks them queued", async () => {
    const send = vi.fn(async () => undefined);
    const markQueued = vi.fn(async () => undefined);
    const handler = createOutboxPublisherHandler({ send, markQueued });
    await handler({ Records: [
      { eventName: "INSERT", dynamodb: { NewImage: { pk: { S: "OUTBOX#one" }, entityType: { S: "OUTBOX" }, status: { S: "PENDING" }, id: { S: "one" } } } },
      { eventName: "MODIFY", dynamodb: { NewImage: { pk: { S: "OUTBOX#two" }, entityType: { S: "OUTBOX" }, status: { S: "QUEUED" }, id: { S: "two" } } } },
    ] });
    expect(send).toHaveBeenCalledOnce();
    expect(markQueued).toHaveBeenCalledWith("one");
  });

  it("dispatches the stored invocation with server-owned runtime routing", async () => {
    const remainingTimeValues: number[] = [];
    const deliverEc2 = vi.fn(async (_record: Ec2OutboxRecord, _invocation: WorkerInvocation, context?: { remainingTimeMs: () => number }): Promise<Ec2Delivery> => {
      remainingTimeValues.push(context?.remainingTimeMs() ?? -1);
      return "DELIVERED" as const;
    });
    const markDispatching = vi.fn(async () => undefined);
    const markDelivered = vi.fn(async () => undefined);
    const markFailed = vi.fn(async () => undefined);
    const handler = createDispatcherHandler({ deliverEc2, markDispatching, markDelivered, markFailed });
    const operationId = randomUUID();
    const workspaceId = randomUUID();
    const invocation = {
      protocolVersion: 1,
      operationId,
      workspaceId,
      kind: "resume",
      fence: 1,
      projectRevision: 1,
      callbackCapability: "c".repeat(64),
      payload: {},
    } as const;
    const outbox = {
      deploymentMode: "ec2-ebs" as const,
      id: randomUUID(),
      entityType: "OUTBOX",
      status: "QUEUED",
      operationId,
      workspaceId,
      invocation,
    } as const;

    await handler({ Records: [{ messageId: "m1", body: JSON.stringify(outbox) }] });
    expect(deliverEc2).toHaveBeenCalledOnce();
    expect(deliverEc2.mock.calls[0]![0]).toStrictEqual(outbox);
    expect(deliverEc2.mock.calls[0]![1]).toStrictEqual(invocation);
    expect(typeof deliverEc2.mock.calls[0]![2]?.remainingTimeMs).toBe("function");
    expect(remainingTimeValues).toEqual([60_000]);
    expect(markDispatching).toHaveBeenCalledWith(outbox);
    expect(markDelivered).toHaveBeenCalledWith(outbox.id);
    expect(markFailed).not.toHaveBeenCalled();
  });

  it("forwards the Lambda remaining-time callback to stored invocation delivery", async () => {
    const remainingTimeValues: number[] = [];
    const deliverEc2 = vi.fn(async (_record: Ec2OutboxRecord, _invocation: WorkerInvocation, deliveryContext?: { remainingTimeMs: () => number }): Promise<Ec2Delivery> => {
      remainingTimeValues.push(deliveryContext?.remainingTimeMs() ?? -1);
      return "DELIVERED" as const;
    });
    const handler = createDispatcherHandler({
      deliverEc2,
      markDispatching: vi.fn(async () => undefined),
      markDelivered: vi.fn(async () => undefined),
      markFailed: vi.fn(async () => undefined),
    });
    const operationId = randomUUID();
    const workspaceId = randomUUID();
    const invocation = {
      protocolVersion: 1,
      operationId,
      workspaceId,
      kind: "resume",
      fence: 1,
      projectRevision: 1,
      callbackCapability: "c".repeat(64),
      payload: {},
    } as const;
    const outbox = {
      deploymentMode: "ec2-ebs" as const,
      id: randomUUID(),
      entityType: "OUTBOX",
      status: "QUEUED",
      operationId,
      workspaceId,
      invocation,
    } as const;
    const getRemainingTimeInMillis = vi.fn(() => 12_345);

    await handler({ Records: [{ messageId: "m1", body: JSON.stringify(outbox) }] }, { getRemainingTimeInMillis });

    expect(deliverEc2).toHaveBeenCalledOnce();
    expect(deliverEc2.mock.calls[0]![0]).toStrictEqual(outbox);
    expect(deliverEc2.mock.calls[0]![1]).toStrictEqual(invocation);
    expect(typeof deliverEc2.mock.calls[0]![2]?.remainingTimeMs).toBe("function");
    expect(remainingTimeValues).toEqual([12_345]);
    expect(getRemainingTimeInMillis).toHaveBeenCalled();
  });

  it("retries transient dispatch errors and terminally fails the final attempt", async () => {
    const deliverEc2 = vi.fn(async () => { throw new Error("worker rejected the invocation"); });
    const markDispatching = vi.fn(async () => undefined);
    const markDelivered = vi.fn(async () => undefined);
    const markFailed = vi.fn(async () => undefined);
    const log = vi.fn();
    const handler = createDispatcherHandler({
      deliverEc2,
      markDispatching,
      markDelivered,
      markFailed,
      maxAttempts: 3,
      log,
    });
    const operationId = randomUUID();
    const workspaceId = randomUUID();
    const outbox = {
      deploymentMode: "ec2-ebs" as const,
      id: randomUUID(),
      entityType: "OUTBOX",
      status: "QUEUED",
      operationId,
      workspaceId,
      invocation: {
        protocolVersion: 1,
        operationId,
        workspaceId,
        kind: "resume",
        fence: 2,
        projectRevision: 1,
        callbackCapability: "c".repeat(64),
        payload: {},
      },
    } as const;

    await expect(handler({ Records: [{
      messageId: "retry",
      body: JSON.stringify(outbox),
      attributes: { ApproximateReceiveCount: "2" },
    }] })).resolves.toEqual({ batchItemFailures: [{ itemIdentifier: "retry" }] });
    expect(markFailed).not.toHaveBeenCalled();

    await expect(handler({ Records: [{
      messageId: "terminal",
      body: JSON.stringify(outbox),
      attributes: { ApproximateReceiveCount: "3" },
    }] })).resolves.toEqual({ batchItemFailures: [] });
    expect(markFailed).toHaveBeenCalledWith(
      expect.objectContaining({ operationId, workspaceId }),
      // The reason is fixed words with a stable code; the error's own text is in the log line below, not in the stored reason.
      expect.stringMatching(/^RUNTIME_UNAVAILABLE: worker dispatch failed after 3 attempts \(WORKER_START_FAILED\): Rovara could not start this step on a worker machine\.$/u),
    );
    expect((markFailed.mock.calls[0] as unknown as [unknown, string])[1]).not.toContain("worker rejected the invocation");
    expect(markDelivered).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.objectContaining({
      event: "dispatch.attempt_failed",
      operationId,
      attempt: 3,
      maxAttempts: 3,
      terminal: true,
      errorMessage: "worker rejected the invocation",
    }));
  });

  // D1-2 (outbox gap B, arch 2026-11-25): the old-shape handler SURVIVES D1 (the oldest engine still writes old-shape outbox rows: Slack chat, workspace prepare/close/cancel, pull request actions,
  // project setup smoke), so its terminal-receive-count rule for a guard that could not decide stays, and this is its only direct test (it used to be proved only by 09-resilience).
  it("keeps a message whose task-access guard could not decide a retryable failure at the terminal receive count: no sign, no post, no terminal fail", async () => {
    const { guardTaskDispatch } = await import("../../packages/broker/src/aws/task-dispatch-access.js");
    const unreadable = { send: async () => { throw Object.assign(new Error("State unavailable"), { name: "ServiceUnavailable" }); } };
    const deliverEc2 = vi.fn(async (): Promise<Ec2Delivery> => "DELIVERED");
    const markDispatching = vi.fn(async () => undefined);
    const markDelivered = vi.fn(async () => undefined);
    const markFailed = vi.fn(async () => undefined);
    const log = vi.fn();
    const handler = createDispatcherHandler({
      guardTaskDispatch: (record) => guardTaskDispatch({ documentClient: unreadable, tableName: "state" }, record),
      deliverEc2, markDispatching, markDelivered, markFailed, maxAttempts: 3, log,
    });
    const operationId = randomUUID();
    const workspaceId = randomUUID();
    const outbox = { deploymentMode: "ec2-ebs" as const, id: randomUUID(), entityType: "OUTBOX", status: "QUEUED", operationId, workspaceId,
      invocation: { protocolVersion: 1, operationId, workspaceId, kind: "task", fence: 2, projectRevision: 1, callbackCapability: "c".repeat(64), payload: { conversationId: randomUUID(), prompt: "p", conversationStarted: false } } };
    // The terminal receive count (3 of 3): an ordinary failure would end the operation; a guard that could not decide must not.
    await expect(handler({ Records: [{ messageId: "guard", body: JSON.stringify(outbox), attributes: { ApproximateReceiveCount: "3" } }] }))
      .resolves.toEqual({ batchItemFailures: [{ itemIdentifier: "guard" }] });
    expect(markFailed).not.toHaveBeenCalled();
    expect(markDispatching).not.toHaveBeenCalled();
    expect(deliverEc2).not.toHaveBeenCalled();
    expect(markDelivered).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ event: "dispatch.attempt_failed", attempt: 3, maxAttempts: 3, terminal: false }));
  });

  it("#1650: refuses the old engine's thread workspace publication and pull-request actions, which find a project by name only", async () => {
    Object.assign(process.env, {
      AWS_REGION: "us-east-1", STATE_TABLE_NAME: "unused", ARTIFACT_BUCKET_NAME: "unused", OIDC_ISSUER: "https://identity.example.test",
      GITHUB_APP_PRIVATE_KEY_SECRET_ARN: "arn:aws:secretsmanager:us-east-1:111122223333:secret:test", GITHUB_APP_CREDENTIAL_REF: "github-app",
      GITHUB_APP_ACCOUNT: "example", GITHUB_APP_ID: "123", GITHUB_APP_INSTALLATION_ID: "456",
    });
    const { createAwsBrokerHandler } = await import("../../packages/broker/src/aws/broker.js");
    const threadSubject = "T0123456789/C0123456789/1758240000.000100";
    const ownerKey = createHash("sha256").update("slack-thread").update("\0").update(threadSubject).digest("hex");
    const orchestratorRoleArn = "arn:aws:iam::111122223333:role/service/AgentXSlackOrchestrator-TaskRole";
    const orchestratorPrincipal = "arn:aws:sts::111122223333:assumed-role/AgentXSlackOrchestrator-TaskRole/task";
    const workspaceId = randomUUID();
    const now = new Date().toISOString();
    const db = new FakeDynamoDb();
    db.set({ pk: `WORKSPACE#${workspaceId}`, sk: "META", entityType: "WORKSPACE", deploymentMode: "ec2-ebs", id: workspaceId, ownerKey, projectName: "demo", projectRevision: 1,
      environmentDigest: `example.test/agentx@sha256:${"a".repeat(64)}`, rootPath: "/mnt/workspace", status: "READY", activeOperationId: null, fence: 1, createdAt: now, updatedAt: now });
    // The old name-only project rows the route would read: it is refused before any of them is used.
    db.set({ pk: `MEMBER#${ownerKey}`, sk: "PROJECT#demo", entityType: "MEMBERSHIP", ownerKey, projectName: "demo", role: "developer" });
    db.set({ pk: "PROJECT#demo", sk: "REV#000000000001", entityType: "PROJECT", definition: { name: "demo", revision: 1, setup: [], readiness: [], orchestratorInstructions: "Delegate work.",
      repositories: [{ name: "demo", url: "https://github.com/example/demo.git", path: "repo/demo", defaultBranch: "main", credentialRef: "github-app" }] } });
    const reconcilePullRequest = vi.fn();
    const updatePullRequest = vi.fn();
    const handler = createAwsBrokerHandler({
      documentClient: db as never, s3: { send: vi.fn() } as never, tableName: "state", artifactBucketName: "artifacts", issuer: "https://identity.example.test",
      adminClaim: "groups", adminValues: ["admins"], callbackSigningKey: "c".repeat(64), repositoryGrants: new RepositoryGrantService(Buffer.alloc(32, 4), async () => ({ token: "unused" })),
      githubPullRequests: { reconcilePullRequest, getPullRequest: vi.fn(), updatePullRequest, verifyWebhookRepository: async () => true },
      codeBuild: { start: vi.fn(), status: vi.fn() },
      slack: { orchestratorRoleArn, memberWorkspaceLimit: 3, organizationWorkspaceLimit: 20 },
    });
    const thread = (path: string, body: Record<string, unknown>) => handler({
      version: "2.0", rawPath: `/v1/service/workspaces/${workspaceId}/${path}`,
      headers: { "x-agentx-slack-thread": threadSubject, "x-agentx-slack-user": "U0123456789" },
      body: JSON.stringify({ requestId: randomUUID(), repository: "demo", ...body }),
      requestContext: { requestId: "gateway-request", http: { method: "POST" }, authorizer: { iam: { userArn: orchestratorPrincipal } } },
    });
    // #1650: a Slack caller is its team's company's member or nobody; this handler has no Slack company wiring, so the thread caller is refused (web sign-in) before the
    // route runs. A company member meets the route's own NO_COMPANY_REFUSED (tests/contract/pull-request-checks.test.ts).
    for (const response of [await thread("pull-requests", { title: "Publish demo" }), await thread("pull-request-actions", { pullRequestNumber: 3, action: "edit", title: "Updated" })]) {
      expect(response.statusCode).toBe(403);
      expect(JSON.parse(response.body)).toMatchObject({ error: { code: "FORBIDDEN", message: SLACK_WEB_SIGNIN_NOTICE } });
    }
    expect(db.find((item) => item.entityType === "OUTBOX")).toEqual([]);
    expect(reconcilePullRequest).not.toHaveBeenCalled();
    expect(updatePullRequest).not.toHaveBeenCalled();
  });
});

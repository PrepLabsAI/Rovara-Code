// #1650: the old engine's thread workspaces (and so their running tasks) can no longer be made, and the name-only admin cancel of such a workspace refuses: the
// workspace names its project by name alone, which no company holds. #1662 deletes these routes. A core task's stop is tested with the core.
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { NO_COMPANY_REFUSED } from "../../packages/broker/src/aws/company-layout.js";
import { SLACK_CHANNEL, SLACK_TEAM, call, createBroker, loadSlackBroker, seedCompanyProject } from "../support/slack-broker.js";

const bob = "U0456789012";
const slackThread = { teamId: SLACK_TEAM, channelId: SLACK_CHANNEL, threadTs: "1695500000.000001" };
const at = "2026-11-28T12:00:00.000Z";

beforeAll(async () => {
  await loadSlackBroker();
});

/** A company's project, and an old-engine workspace row of it (named by project name alone) running one task. */
function oldWorkspaceRunningTask() {
  const broker = createBroker();
  seedCompanyProject(broker.db);
  const workspaceId = randomUUID();
  const taskOperationId = randomUUID();
  broker.db.set({ pk: `WORKSPACE#${workspaceId}`, sk: "META", entityType: "WORKSPACE", id: workspaceId, ownerKey: "o".repeat(64), projectName: "payments", projectRevision: 1,
    deploymentMode: "ec2-ebs", rootPath: "/mnt/workspace", status: "BUSY", activeOperationId: taskOperationId, fence: 1, createdAt: at, updatedAt: at });
  broker.db.set({ pk: `WORKSPACE#${workspaceId}`, sk: `OPERATION#${taskOperationId}`, entityType: "OPERATION", id: taskOperationId, workspaceId, kind: "task", status: "RUNNING", fence: 1, createdAt: at, updatedAt: at });
  return { ...broker, workspaceId, taskOperationId };
}

async function stopEvent(handler: ReturnType<typeof createBroker>["handler"], userId = bob, threadValue: unknown = slackThread) {
  const response = await (handler)({
    source: "agentx.slack-ingress", action: "stop-task", thread: threadValue, userId,
  });
  return { status: response.statusCode, body: JSON.parse(response.body) as Record<string, unknown> };
}

describe("the Slack stop command, in the broker (#126)", () => {

  it("refuses a thread in an unbound channel", async () => {
    const { handler } = oldWorkspaceRunningTask();
    const refused = await stopEvent(handler, bob, { ...slackThread, channelId: "C0999999999" });
    expect(refused).toMatchObject({ status: 403, body: { error: { code: "FORBIDDEN" } } });
  });

  it("never takes the internal path for a request that came through API Gateway", async () => {
    const { db, handler, workspaceId, taskOperationId } = oldWorkspaceRunningTask();
    const response = await (handler as unknown as (event: unknown) => Promise<{ statusCode: number }>)({
      source: "agentx.slack-ingress", action: "stop-task", thread: slackThread, userId: bob,
      version: "2.0", rawPath: "/v1/anything", headers: {}, requestContext: { requestId: "r", http: { method: "POST" } },
    });
    expect(response.statusCode).not.toBe(200);
    expect(db.get(`WORKSPACE#${workspaceId}`, `OPERATION#${taskOperationId}`)).toMatchObject({ status: "RUNNING" });
  });
});

describe("an administrator cancelling an old-engine workspace's task (#126, #1650)", () => {
  it("still refuses a non-administrator, and refuses the administrator with no company, cancelling nothing", async () => {
    const { db, handler, workspaceId, taskOperationId } = oldWorkspaceRunningTask();
    const path = `/v1/admin/workspaces/${workspaceId}/cancel`;
    const denied = await call(handler, { method: "POST", path, user: { subject: "not-an-admin" } });
    expect(denied.status).toBe(403);
    const refused = await call(handler, { method: "POST", path, user: { subject: "admin-subject", admin: true } });
    expect(refused).toMatchObject({ status: 403, body: { error: { code: "FORBIDDEN", message: NO_COMPANY_REFUSED } } });
    expect(db.get(`WORKSPACE#${workspaceId}`, `OPERATION#${taskOperationId}`)).toMatchObject({ status: "RUNNING" });
    expect(db.find((item) => item.entityType === "OPERATION" && item.kind === "cancel")).toHaveLength(0);
    expect(db.find((item) => item.entityType === "OUTBOX")).toHaveLength(0);
  });
});

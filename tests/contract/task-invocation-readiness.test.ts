// Spec 051 Task 3 (P-1, Review Focus 5): the task invocation carries the project's current readiness commands, so the
// worker can rerun them, and a payload from an older broker, without them, still parses.
// #1650: the old engine's thread workspace task route finds the project by name alone, which no company holds, so it refuses and queues no invocation (and the
// thread routes no longer make such a workspace: tests/contract/slack-lazy-workspace.test.ts); #1662 deletes it.
import { randomUUID } from "node:crypto";
import { SLACK_THREAD_OWNER_ISSUER, WorkerInvocationSchema } from "@agentx/contracts";
import { beforeAll, describe, expect, it } from "vitest";
import { NO_COMPANY_REFUSED } from "../../packages/broker/src/aws/company-layout.js";
import { ownerKeyForSubject } from "../../packages/broker/src/aws/lambda.js";
import { createBroker, loadSlackBroker, seedCompanyProject, serviceCall, SLACK_CHANNEL, SLACK_TEAM } from "../support/slack-broker.js";
import { slackCompanyFake } from "../support/slack-company-fake.js";

const thread = `${SLACK_TEAM}/${SLACK_CHANNEL}/1695500000.000001`;
const user = "U0123456789";
const at = "2026-11-28T12:00:00.000Z";
const check = (args: string[]) => ({ cwd: "repo/demo", executable: "npm", args, timeoutSeconds: 300 });

beforeAll(loadSlackBroker);

describe("the task invocation's readiness (spec 051)", () => {
  it("is never queued by the old engine's task route, which refuses with no company (#1650)", async () => {
    // #1650: the team is its company's, so the thread caller passes the Slack company check and the refusal is the route's own project lookup (a team with no company is
    // refused earlier, with the web sign-in notice). The company's channel binding is seedCompanyProject's; an old-engine workspace of the thread names its project alone.
    const { workspaces, companies } = slackCompanyFake({ teams: [SLACK_TEAM] });
    const { handler, db } = createBroker({ extra: { workspaces, companies } });
    seedCompanyProject(db, { readiness: [check(["test"])] });
    const workspaceId = randomUUID();
    db.set({ pk: `WORKSPACE#${workspaceId}`, sk: "META", entityType: "WORKSPACE", id: workspaceId, ownerKey: ownerKeyForSubject(SLACK_THREAD_OWNER_ISSUER, thread),
      projectName: "payments", projectRevision: 1, deploymentMode: "ec2-ebs", rootPath: "/mnt/workspace", status: "READY", fence: 1, createdAt: at, updatedAt: at });
    const task = await serviceCall(handler, thread, user, "POST", `/v1/service/workspaces/${workspaceId}/tasks`, { requestId: randomUUID(), conversationId: randomUUID(), prompt: "test it" });
    expect(task.status).toBe(403);
    expect(task.body.error).toEqual({ code: "FORBIDDEN", message: NO_COMPANY_REFUSED });
    expect(db.find((item) => item.entityType === "OUTBOX" || item.entityType === "OPERATION")).toHaveLength(0);
  });

  it("refuses a readiness entry that is not a project command", () => {
    const base = {
      protocolVersion: 1, kind: "task", operationId: randomUUID(), workspaceId: randomUUID(), fence: 1, projectRevision: 1,
      callbackCapability: "c".repeat(64), payload: { conversationId: randomUUID(), prompt: "x" },
    };
    expect(WorkerInvocationSchema.safeParse({ ...base, payload: { ...base.payload, readiness: [check(["test"])] } }).success).toBe(true);
    expect(WorkerInvocationSchema.safeParse({ ...base, payload: { ...base.payload, readiness: [{ cwd: "../x", executable: "npm", args: [], timeoutSeconds: 1 }] } }).success).toBe(false);
    expect(WorkerInvocationSchema.safeParse({ ...base, payload: { ...base.payload, readiness: Array.from({ length: 65 }, () => check(["test"])) } }).success).toBe(false);
  });
});

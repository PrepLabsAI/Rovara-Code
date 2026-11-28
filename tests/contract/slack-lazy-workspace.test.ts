// #1650: the old engine's Slack thread workspace routes find the channel's project by name alone, which no company holds, so they refuse (eager and lazy) and write nothing.
// #1662 deletes these routes.
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { NO_COMPANY_REFUSED } from "../../packages/broker/src/aws/company-layout.js";
import type { FakeDynamoDb } from "../support/fake-dynamodb.js";
import { SLACK_CHANNEL, SLACK_TEAM, account, call, createBroker, ensureWorkspace, lazyEnsureWorkspace, loadSlackBroker, seedCompanyProject } from "../support/slack-broker.js";

const thread = `${SLACK_TEAM}/${SLACK_CHANNEL}/1695500000.000001`;
const pratik = "U0123456789";

beforeAll(async () => {
  await loadSlackBroker();
});

/** A company's project, plus the install's unscoped channel binding the old thread routes read, so the refusal is the project lookup's. */
function brokerWithBoundChannel() {
  const broker = createBroker();
  seedCompanyProject(broker.db);
  broker.db.set({ pk: `SLACK_BINDING#${SLACK_TEAM}`, sk: `CHANNEL#${SLACK_CHANNEL}`, entityType: "SLACK_BINDING", channelId: SLACK_CHANNEL, teamId: SLACK_TEAM,
    projectName: "payments", updatedBy: "operator", updatedAt: "2026-11-28T12:00:00.000Z" });
  return broker;
}

function wroteNothing(db: FakeDynamoDb): void {
  expect(db.find((item) => ["WORKSPACE", "SLACK_THREAD", "OPERATION", "SLACK_LIMIT"].includes(String(item.entityType)))).toHaveLength(0);
}

describe("old-engine Slack thread workspaces (#1650)", () => {
  it.each([["eager", ensureWorkspace], ["lazy", lazyEnsureWorkspace]] as const)("refuses a %s thread workspace request with no company", async (_kind, ensure) => {
    const { db, handler } = brokerWithBoundChannel();
    const answer = await ensure(handler, thread, pratik);
    expect(answer.status).toBe(403);
    expect(answer.body.error).toEqual({ code: "FORBIDDEN", message: NO_COMPANY_REFUSED });
    wroteNothing(db);
  });

  it("refuses a caller that is not the Slack orchestrator", async () => {
    const { db, handler } = brokerWithBoundChannel();
    const refused = await call(handler, {
      method: "POST",
      path: "/v1/service/threads/workspace/prepare",
      service: { principal: `arn:aws:sts::${account}:assumed-role/OtherRole/session`, thread, slackUser: pratik },
      body: { requestId: randomUUID() },
    });
    expect(refused.status).toBe(403);
    wroteNothing(db);
  });
});

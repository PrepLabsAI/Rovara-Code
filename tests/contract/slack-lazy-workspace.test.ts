// #1650: the old engine's Slack thread workspace routes find the channel's project by name alone, which no company holds, so they refuse (eager and lazy) and write nothing.
// #1662 deletes these routes.
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { NO_COMPANY_REFUSED } from "../../packages/broker/src/aws/company-layout.js";
import { SLACK_WEB_SIGNIN_NOTICE } from "../../packages/broker/src/aws/slack-action-classes.js";
import type { FakeDynamoDb } from "../support/fake-dynamodb.js";
import { SLACK_CHANNEL, SLACK_TEAM, account, call, createBroker, ensureWorkspace, lazyEnsureWorkspace, loadSlackBroker, seedCompanyProject } from "../support/slack-broker.js";
import { slackCompanyFake } from "../support/slack-company-fake.js";

const thread = `${SLACK_TEAM}/${SLACK_CHANNEL}/1695500000.000001`;
const pratik = "U0123456789";

beforeAll(async () => {
  await loadSlackBroker();
});

/**
 * A company's project and its channel binding (in the company's partition), with the team bound to that company, so the Slack caller passes the company check and the
 * refusal is the route's own project lookup. #1650: `teams: []` binds the team to no company, and its caller is refused before the route.
 */
function brokerWithBoundChannel(teams: readonly string[] = [SLACK_TEAM]) {
  const { workspaces, companies } = slackCompanyFake({ teams });
  const broker = createBroker({ extra: { workspaces, companies } });
  seedCompanyProject(broker.db);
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

  // #1650: every Slack workspace reaches the product only through its company; a caller whose team has none gets the web sign-in notice, and nothing is written.
  it.each([["eager", ensureWorkspace], ["lazy", lazyEnsureWorkspace]] as const)("refuses a %s request from a team with no company before the route", async (_kind, ensure) => {
    const { db, handler } = brokerWithBoundChannel([]);
    const answer = await ensure(handler, thread, pratik);
    expect(answer.status).toBe(403);
    expect(answer.body.error).toEqual({ code: "FORBIDDEN", message: SLACK_WEB_SIGNIN_NOTICE });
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

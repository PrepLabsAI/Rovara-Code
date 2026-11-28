// #1650: the old engine's thread routes the Slack service's thread client calls (thread workspaces, preparation, closure, project models) find the channel's project
// by name alone, which no company holds, so they refuse; #1662 deletes them. What stays here: the client's request bodies and how it reports a refusal.
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { NO_COMPANY_REFUSED } from "../../packages/broker/src/aws/company-layout.js";
import { parseSlackThreadSubject } from "../../packages/contracts/src/slack.js";
import { createSignedServiceFetch } from "../../packages/slack-service/src/signing-fetch.js";
import { createThreadApi } from "../../packages/slack-service/src/thread-api.js";
import { brokerFetch } from "../support/broker-fetch.js";
import { SLACK_CHANNEL, SLACK_TEAM, createBroker, loadSlackBroker, seedCompanyProject, type Handler } from "../support/slack-broker.js";

const thread = `${SLACK_TEAM}/${SLACK_CHANNEL}/1695500000.000001`;
const pratik = "U0123456789";

beforeAll(async () => {
  await loadSlackBroker();
});

function threadApi(handler: Handler, sent: unknown[] = []) {
  const toBroker = brokerFetch(handler);
  const baseFetch: typeof fetch = async (input, init) => {
    if (typeof init?.body === "string") sent.push(JSON.parse(init.body));
    return toBroker(input, init);
  };
  const signedFetch = createSignedServiceFetch({
    region: "us-east-1", credentials: { accessKeyId: "test-key", secretAccessKey: "test-secret" },
    thread: parseSlackThreadSubject(thread), userId: pratik, baseFetch,
  });
  return createThreadApi({ controlPlaneUrl: "https://agentx.example.test", signedFetch });
}

/** A company's project, plus the install's unscoped channel binding the old thread routes read, so the refusal is the project lookup's. */
function brokerWithBoundChannel() {
  const broker = createBroker();
  seedCompanyProject(broker.db);
  broker.db.set({ pk: `SLACK_BINDING#${SLACK_TEAM}`, sk: `CHANNEL#${SLACK_CHANNEL}`, entityType: "SLACK_BINDING", channelId: SLACK_CHANNEL, teamId: SLACK_TEAM,
    projectName: "payments", updatedBy: "operator", updatedAt: "2026-11-28T12:00:00.000Z" });
  return broker;
}

describe("the Slack service's thread client", () => {
  it("sends explicit discard authorization only when requested", async () => {
    const { handler } = brokerWithBoundChannel();
    const sent: unknown[] = [];
    const requestId = randomUUID();
    await threadApi(handler, sent).startClose(requestId, true).catch(() => undefined);
    await threadApi(handler, sent).startClose(requestId).catch(() => undefined);
    expect(sent).toEqual([{ requestId, includeSharedTask: true, discard_unpublished: true }, { requestId, includeSharedTask: true }]);
  });

  it("reports the old thread routes' no-company refusal with the broker's code and message, and finds no workspace to prepare or close", async () => {
    const { handler } = brokerWithBoundChannel();
    const api = threadApi(handler);
    const refused = (failure: string) => `${failure}: FORBIDDEN ${NO_COMPANY_REFUSED}`;
    await expect(api.ensureWorkspace(randomUUID())).rejects.toThrow(refused("thread workspace request failed"));
    // No thread workspace could be made, so there is none to prepare or close.
    await expect(api.prepareWorkspace!(randomUUID())).rejects.toThrow(/^thread workspace preparation failed: NOT_FOUND /);
    await expect(api.startClose(randomUUID())).resolves.toEqual({ outcome: "NOT_FOUND" });
    await expect(api.listProjectModels!()).rejects.toThrow(refused("project model list failed"));
    await expect(api.selectProjectModel!({ provider: "amazon-bedrock", modelId: "fast" })).rejects.toThrow(refused("project model selection failed"));
  });
});

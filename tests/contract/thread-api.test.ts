// #1650: the old engine's thread routes the Slack service's thread client calls (thread workspaces, preparation, closure, project models) find the channel's project
// by name alone, which no company holds, so they refuse; #1662 deletes them. What stays here: the client's request bodies and how it reports a refusal.
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { NO_COMPANY_REFUSED } from "../../packages/broker/src/aws/company-layout.js";
import { parseSlackThreadSubject } from "../../packages/contracts/src/slack.js";
import { createSignedServiceFetch } from "../../packages/slack-service/src/signing-fetch.js";
import { isPermanentRefusal } from "../../packages/slack-service/src/error-fields.js";
import { createThreadApi } from "../../packages/slack-service/src/thread-api.js";
import { brokerFetch } from "../support/broker-fetch.js";
import { SLACK_WEB_SIGNIN_NOTICE } from "../../packages/broker/src/aws/slack-action-classes.js";
import { SLACK_CHANNEL, SLACK_TEAM, createBroker, loadSlackBroker, seedCompanyProject, type Handler } from "../support/slack-broker.js";
import { slackCompanyFake } from "../support/slack-company-fake.js";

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

/**
 * A company's project and its channel binding (in the company's partition), with the team bound to that company: #1650 makes every Slack caller its team's company's
 * member or nobody (a team with no company is refused before any thread route, with the web sign-in notice), so the refusal here is the route's own project lookup.
 */
function brokerWithBoundChannel() {
  const { workspaces, companies } = slackCompanyFake({ teams: [SLACK_TEAM] });
  const broker = createBroker({ extra: { workspaces, companies } });
  seedCompanyProject(broker.db);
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
    // The refusal is final (isPermanentRefusal), and carries the broker's own sentence for the member's reply.
    const error = await api.ensureWorkspace(randomUUID()).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ status: 403, code: "FORBIDDEN", detail: NO_COMPANY_REFUSED });
    expect(isPermanentRefusal(error)).toBe(true);
    // No thread workspace could be made, so there is none to prepare or close.
    await expect(api.prepareWorkspace!(randomUUID())).rejects.toThrow(/^thread workspace preparation failed: NOT_FOUND /);
    await expect(api.startClose(randomUUID())).resolves.toEqual({ outcome: "NOT_FOUND" });
    await expect(api.listProjectModels!()).rejects.toThrow(refused("project model list failed"));
    // #1650: a company's project model is chosen on the website; a selection from Slack is refused outright.
    await expect(api.selectProjectModel!({ provider: "amazon-bedrock", modelId: "fast" })).rejects.toThrow(`project model selection failed: FORBIDDEN ${SLACK_WEB_SIGNIN_NOTICE}`);
  });
});

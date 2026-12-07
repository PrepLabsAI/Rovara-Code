// tests/integration/hosted-lazy-workspace.test.ts
// The Slack processor and its real control-plane client against the real broker.
// #1650: the old engine's thread workspace routes the hosted processor's lazy workspaces were made through find the channel's project by name alone, which no company
// holds, so they refuse: a message in such a channel makes no workspace and calls no connector. #1662 deletes these routes.
import { beforeAll, describe, expect, it } from "vitest";
import type { SlackRequestMessage } from "../../packages/contracts/src/index.js";
import { processSlackRequest, type ThreadState, type ThreadStore } from "../../packages/slack-service/src/slack-processor.js";
import { NO_PROJECT_TEXT } from "../../packages/slack-service/src/error-fields.js";
import { createSignedServiceFetch } from "../../packages/slack-service/src/signing-fetch.js";
import { createThreadApi } from "../../packages/slack-service/src/thread-api.js";
import { brokerFetch } from "../support/broker-fetch.js";
import { SLACK_CHANNEL, SLACK_TEAM, createBroker, fakeGitHubMcp, loadSlackBroker, seedCompanyProject } from "../support/slack-broker.js";
import { slackCompanyFake } from "../support/slack-company-fake.js";

const CONTROL_PLANE = "https://agentx.example.test";
const pratik = "U0123456789";

beforeAll(async () => {
  await loadSlackBroker();
});

function memoryThreads(): ThreadStore {
  const states = new Map<string, ThreadState>();
  return {
    load: async (key) => ({ ...(states.get(key) ?? {}) }),
    saveConversation: async (key, state) => { states.set(key, { ...states.get(key), ...state }); },
    saveSettingsRevision: async (key, revision) => { states.set(key, { ...states.get(key), settingsRevision: revision }); },
    close: async (key, state) => { states.set(key, { workspaceId: state.workspaceId, closedAt: state.closedAt }); },
    finish: async () => undefined,
  };
}

describe("workspace only when needed, end to end (#1650)", () => {
  it("makes no workspace, runs no turn and calls no connector for a message whose channel's project is found by name alone", async () => {
    const { githubMcp, invoke } = fakeGitHubMcp();
    // #1650: the team is its company's and the channel's binding is in the company's partition (seedCompanyProject), so the thread caller passes the Slack company check
    // and the refusal is the route's own project lookup (a team with no company is refused earlier, with the web sign-in notice).
    const { workspaces, companies } = slackCompanyFake({ teams: [SLACK_TEAM] });
    const { db, handler } = createBroker({ githubMcp, extra: { workspaces, companies } });
    seedCompanyProject(db);
    const message: SlackRequestMessage = {
      version: 1, eventId: "EvLAZY000001", receivedAt: new Date().toISOString(), userId: pratik,
      thread: { teamId: SLACK_TEAM, channelId: SLACK_CHANNEL, threadTs: "1695500000.000001" }, text: "what's open in GitHub issues?",
    };
    const signedFetch = createSignedServiceFetch({
      region: "us-east-1", credentials: { accessKeyId: "test-key", secretAccessKey: "test-secret" },
      thread: message.thread, userId: message.userId, baseFetch: brokerFetch(handler),
    });
    const posts: string[] = [];
    let turns = 0;
    // The refusal is final, so the member is told on this first delivery (no rejection for SQS to redeliver an hour of times).
    await processSlackRequest(message, {
      api: () => createThreadApi({ controlPlaneUrl: CONTROL_PLANE, signedFetch }),
      threads: memoryThreads(),
      runTurn: async () => { turns += 1; return "unreachable"; },
      post: async (_thread, posted) => { posts.push(posted); },
    }, { finalAttempt: false });
    expect(turns).toBe(0);
    // The broker still refuses with NO_COMPANY_REFUSED (company-layout.ts); the member is told the plain words for it (error-fields.ts NO_PROJECT_TEXT), never the broker's.
    expect(posts).toEqual([`Rovara could not process this request: ${NO_PROJECT_TEXT}`]);
    expect(invoke).not.toHaveBeenCalled();
    expect(db.find((item) => ["WORKSPACE", "SLACK_THREAD", "OPERATION", "SLACK_LIMIT"].includes(String(item.entityType)))).toHaveLength(0);
  });
});

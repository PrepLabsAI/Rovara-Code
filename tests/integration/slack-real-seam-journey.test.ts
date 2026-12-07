// H-HARNESS item 2 (FABLE-FIX-DESIGN-1207 section 6): a journey from the Slack service's processor to the REAL broker handler, with no stub of the thread client between them.
// The 12-06 legacy failure: the channel path queued a chat request, said "Got it, I'm on it", and the processor's call for a workspace was refused by the broker's retired chat route. The tests that
// covered the processor stubbed `ensureWorkspace` with a success; `thread-api.test.ts` proved the broker refuses; nothing joined the two. This does. What it pins is the invariant, not a wording: when the
// real broker refuses the thread's workspace, the person is never told the work started and no model turn runs.
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import type { SlackRequestMessage } from "../../packages/contracts/src/index.js";
import { processSlackRequest, type ProcessorDependencies, type TurnInput } from "../../packages/slack-service/src/slack-processor.js";
import { SEAM_THREAD, SEAM_USER, brokerWithBoundChannel, realThreadApi } from "../support/real-seam.js";
import { SLACK_CHANNEL, SLACK_TEAM, loadSlackBroker } from "../support/slack-broker.js";

const WORKING = /working on it|on it|got it/iu;

beforeAll(async () => {
  await loadSlackBroker();
});

function request(): SlackRequestMessage {
  return { version: 1, eventId: `Ev${randomUUID().slice(0, 8)}`, thread: { teamId: SLACK_TEAM, channelId: SLACK_CHANNEL, threadTs: SEAM_THREAD.split("/")[2]! }, userId: SEAM_USER, text: "fix the navigation bug", receivedAt: "2026-12-07T10:00:00.000Z" };
}

describe("the Slack processor against the real broker", () => {
  it("never says the work started, and runs no turn, when the real broker refuses the thread's workspace", async () => {
    const { handler } = brokerWithBoundChannel();
    const posts: string[] = [];
    const turns: TurnInput[] = [];
    const dependencies: ProcessorDependencies = {
      api: () => realThreadApi(handler),
      threads: { load: async () => ({}), saveConversation: async () => undefined, saveSettingsRevision: async () => undefined, close: async () => undefined, finish: async () => undefined },
      runTurn: async (input) => { turns.push(input); return "a model answer"; },
      post: async (_thread, text) => { posts.push(text); },
    };
    const outcome = await processSlackRequest(request(), dependencies, { finalAttempt: false }).then(() => "returned", (error: unknown) => (error instanceof Error ? error.message : String(error)));
    // Either the processor reports the refusal to the person, or it fails so the queue can say so; it never goes on as if a workspace existed.
    expect(turns, `the outcome was: ${outcome}`).toEqual([]);
    expect(posts.filter((text) => WORKING.test(text)), `the person was told: ${JSON.stringify(posts)}`).toEqual([]);
    expect(outcome === "returned" ? posts.length : outcome.length, "a silent success: nothing said and nothing thrown").toBeGreaterThan(0);
  });
});

// tests/contract/slack-limit-tasks.test.ts
// Spec 025 C16 (25b owner decision 10): a member whose AI-tool tasks fill the limit is told so.
// #1650: the old engine's thread workspace route that counted the member's threads refuses with no company now (tests/contract/slack-lazy-workspace.test.ts), and
// #1662 deletes it, so only the refusal's words are pinned here.
import { SLACK_FORMAT } from "../../packages/slack-service/src/slack-format.js";
import { describe, expect, it } from "vitest";
import { limitMessage } from "../../packages/slack-service/src/messages.js";
import { SLACK_CHANNEL, SLACK_TEAM } from "../support/slack-broker.js";

const thread = { teamId: SLACK_TEAM, channelId: SLACK_CHANNEL, threadTs: "1695500000.000001" };
const TODAY = "You already have 3 Rovara workspaces, the most one person can have, so I can't start a new one. Continue in one of your existing threads instead:";

describe("limitMessage (C16)", () => {

  it("names the AI-tool tasks beside the threads, and says how to close one", () => {
    const text = limitMessage({ limit: "MEMBER", maximum: 3, starterThreads: [thread], openTaskCount: 2 }, SLACK_FORMAT);
    expect(text.split("\n")[0]).toBe(TODAY);
    expect(text.split("\n").at(-1)).toBe("You also have 2 tasks started from an AI tool; closing one there with agentx_close_task frees a workspace.");
  });

  it("says so plainly when the tasks are all there is", () => {
    expect(limitMessage({ limit: "MEMBER", maximum: 3, starterThreads: [], openTaskCount: 3 }, SLACK_FORMAT)).toBe(
      "You already have 3 Rovara workspaces, the most one person can have, so I can't start a new one. 3 of them are tasks started from an AI tool; close one there with agentx_close_task to free a workspace.",
    );
    expect(limitMessage({ limit: "MEMBER", maximum: 3, starterThreads: [], openTaskCount: 1 }, SLACK_FORMAT)).toContain("One of them is a task started from an AI tool");
  });

});

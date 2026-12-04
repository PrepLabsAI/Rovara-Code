// Issue #213, part one: the Slack thread's notice when its workspace's preparation failed. #1650: the old engine's Slack thread workspace routes that prepared, released
// and closed those workspaces refuse now (they find the project by name alone; tests/contract/slack-lazy-workspace.test.ts), so only the notice's words are pinned here.
import { describe, expect, it } from "vitest";
import { SLACK_FORMAT } from "../../packages/slack-service/src/slack-format.js";
import { preparationFailedMessage } from "../../packages/slack-service/src/messages.js";

describe("the thread's notice for a failed setup (#213)", () => {
  it("says plainly that the workspace was released and that a new message starts fresh", () => {
    expect(preparationFailedMessage("FAILED", undefined, SLACK_FORMAT)).toBe(
      "Rovara could not set up this thread's workspace (FAILED). The workspace was released, so it no longer counts toward the workspace limit. Mention me again in this thread to start fresh.",
    );
    expect(preparationFailedMessage("FAILED", "setup step 1 (npm ci) exited 1", SLACK_FORMAT)).toBe(
      "Rovara could not set up this thread's workspace (FAILED). The workspace was released, so it no longer counts toward the workspace limit. Ask an administrator to fix the project's setup commands, then mention me again in this thread to start fresh.\nReason: setup step 1 (npm ci) exited 1",
    );
  });
});

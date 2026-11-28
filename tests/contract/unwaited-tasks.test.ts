// Issue 173 (owner decisions 2026-10-01): the reconciler backstop. A Slack thread's coding task
// idle for 24 hours (no new worker event) with nobody waiting on it is cancelled inside the
// reconciler, through the shared cancel code the cancel route uses, and the thread gets one note.
// A waiter is a thread activeTurn naming the task whose seenAt is under 15 minutes old; one with no
// seenAt (written by an older Slack service) counts as a waiter until the task is idle 48 hours.
// #1650: the sweep's own cases ran a task in an old-engine Slack thread workspace, which the broker no longer creates (its thread
// workspace route finds the project by name alone and refuses; #1662 deletes the old engine), so only its pure parts are tested here.
import { describe, expect, it } from "vitest";
import { lastActivityAt, slackBotTokenFrom } from "../../packages/broker/src/aws/unwaited-tasks.js";

describe("the backstop's limits (#173)", () => {

  it("measures activity from the latest worker event, else the operation's updatedAt, never later than now", () => {
    const now = new Date("2026-10-01T12:00:00.000Z");
    expect(lastActivityAt({ createdAt: "2026-09-29T00:00:00.000Z", updatedAt: "2026-09-30T00:00:00.000Z" }, undefined, now)).toBe(Date.parse("2026-09-30T00:00:00.000Z"));
    expect(lastActivityAt({ createdAt: "2026-09-29T00:00:00.000Z", updatedAt: "2026-09-30T00:00:00.000Z" }, { timestamp: "2026-10-01T06:00:00.000Z" }, now)).toBe(Date.parse("2026-10-01T06:00:00.000Z"));
    expect(lastActivityAt({ createdAt: "2026-09-29T00:00:00.000Z", updatedAt: "2026-09-30T00:00:00.000Z" }, { timestamp: "2027-01-01T00:00:00.000Z" }, now)).toBe(now.getTime());
    expect(lastActivityAt({ createdAt: "2026-09-29T00:00:00.000Z" }, { timestamp: "not a time" }, now)).toBe(Date.parse("2026-09-29T00:00:00.000Z"));
  });
});

describe("the backstop: the bot token (#173)", () => {
  it("reads the bot token from the Slack secret", () => {
    expect(slackBotTokenFrom(JSON.stringify({ signingSecret: "s".repeat(32), botToken: "xoxb-1-2-3" }))).toBe("xoxb-1-2-3");
  });

  it("names a missing or unreadable secret SlackSecretInvalid, never carrying its text", () => {
    for (const text of [undefined, "", "not json PLANTED-SECRET", JSON.stringify({ botToken: "PLANTED-SECRET" })]) {
      let thrown: unknown;
      try {
        slackBotTokenFrom(text);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toMatchObject({ name: "SlackSecretInvalid" });
      expect(String((thrown as Error).message)).not.toContain("PLANTED");
    }
  });
});

describe("the backstop: where it runs (#173)", () => {
  it("is wired only where the threads table, the Slack secret and the signing key are named (named environments)", async () => {
    const { unwaitedTaskBackstopWanted } = await import("../../packages/broker/src/aws/unwaited-tasks.js");
    const named = { SLACK_THREADS_TABLE_NAME: "threads", SLACK_SECRET_ARN: "arn:aws:secretsmanager:us-east-1:111122223333:secret:agentx/staging/slack-AbCdEf", CALLBACK_SIGNING_KEY_SECRET_ID: "agentx/staging/callback-key" };
    expect(unwaitedTaskBackstopWanted(named)).toBe(true);
    for (const missing of Object.keys(named)) {
      expect(unwaitedTaskBackstopWanted({ ...named, [missing]: undefined })).toBe(false);
    }
    expect(unwaitedTaskBackstopWanted({})).toBe(false);
  });
});

describe("the backstop: its configuration (#173)", () => {
  it("says when its configuration is only partly present, so a half-wired environment is visible", async () => {
    const { unwaitedTaskBackstopConfiguration } = await import("../../packages/broker/src/aws/unwaited-tasks.js");
    const named = { SLACK_THREADS_TABLE_NAME: "threads", SLACK_SECRET_ARN: "arn:aws:secretsmanager:us-east-1:111122223333:secret:agentx/staging/slack-AbCdEf", CALLBACK_SIGNING_KEY_SECRET_ID: "agentx/staging/callback-key" };
    expect(unwaitedTaskBackstopConfiguration(named)).toEqual({ state: "on" });
    expect(unwaitedTaskBackstopConfiguration({})).toEqual({ state: "off" });
    expect(unwaitedTaskBackstopConfiguration({ ...named, CALLBACK_SIGNING_KEY_SECRET_ID: undefined })).toEqual({ state: "partial", missing: ["CALLBACK_SIGNING_KEY_SECRET_ID"] });
  });
});

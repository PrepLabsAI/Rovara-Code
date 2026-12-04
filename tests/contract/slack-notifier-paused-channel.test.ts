// A task already shared into a channel stops posting there once the channel's link is paused (it became shared with another company) or gone: the notifier reads the link again before each post.
import { describe, expect, it } from "vitest";
import { createNotifierHandler, SLACK_UPDATES_PAUSED_NOTE } from "../../packages/broker/src/aws/developer-task-notifier.js";
import { slackChannelBindingKeyFor } from "../../packages/broker/src/aws/slack-company-layout.js";
import { taskKey, taskPointerKey } from "../../packages/broker/src/developer/task-records.js";
import { FakeDynamoDb } from "../support/fake-dynamodb.js";
import type { OrgId } from "@agentx/contracts";

const COMPANY = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId;
const TEAM = "T0COMPANY1", CHANNEL = "C0SHARED001", TASK = "11111111-2222-4333-8444-555555555555", THREAD = "1695500000.000001";
const AT = "2026-12-03T12:00:00.000Z";

function world() {
  const db = new FakeDynamoDb();
  const posts: Array<Record<string, unknown>> = [];
  const logs: Array<Record<string, unknown>> = [];
  db.set({ ...taskKey(TASK), entityType: "DEVELOPER_TASK", taskId: TASK, companyId: COMPANY, project: "payments", developerId: "d".repeat(64), shared: true,
    share: { teamId: TEAM, channelId: CHANNEL, mode: "continue", sharedReason: "requested", sharedAt: "2026-12-03T11:00:00.000Z", threadTs: THREAD } });
  const key = slackChannelBindingKeyFor(COMPANY, TEAM, CHANNEL);
  const link = (extra: Record<string, unknown> = {}) => db.set({ ...key, entityType: "SLACK_BINDING", teamId: TEAM, channelId: CHANNEL, projectName: "payments", updatedAt: AT, updatedBy: "p".repeat(64), companyId: COMPANY, ...extra });
  const handler = createNotifierHandler({
    documentClient: db, tableName: "state", workspaces: { requireCompany: async () => COMPANY, tokenForCompany: async () => "xoxb-test" },
    enqueue: async () => undefined, retryLater: async () => undefined,
    post: async (input) => { posts.push(input as unknown as Record<string, unknown>); return { ts: "1695500001.000001" }; },
    now: () => Date.parse("2026-12-03T12:30:00.000Z"), log: (entry) => logs.push(entry), deliveryFailed: () => undefined,
  });
  let n = 0;
  const deliver = async (kind: string, extra: Record<string, unknown> = {}) => {
    n += 1;
    const notice = { id: `${TASK}:${kind}:${n}`, kind, at: AT, taskId: TASK, ...extra };
    return handler({ Records: [{ eventSource: "aws:sqs", messageId: `m${n}`, receiptHandle: `r${n}`, body: JSON.stringify(notice) }] });
  };
  const outcomes = () => logs.filter((entry) => entry.event === "developer_notifier.notice").map((entry) => entry.outcome);
  const note = () => db.get(`DEVTASK#${TASK}`, "SLACK_UPDATES_PAUSED");
  return { db, posts, logs, link, key, deliver, outcomes, note };
}

describe("the notifier holds a shared task's posts when its channel's link is paused or gone", () => {
  it("posts while the link serves (the control)", async () => {
    const w = world();
    w.link();
    await w.deliver("mode", { mode: "continue" });
    expect(w.posts).toEqual([expect.objectContaining({ channel: CHANNEL, threadTs: THREAD })]);
    expect(w.note()).toBeUndefined();
  });

  it("posts nothing into a paused link: the notice is dropped with a log line, and the task's note is written once", async () => {
    const w = world();
    w.link({ pausedAt: AT, pausedReason: "became_shared", shared: true });
    await w.deliver("mode", { mode: "continue" });
    await w.deliver("ready");
    expect(w.posts).toEqual([]);
    expect(w.outcomes()).toEqual(["channel_paused", "channel_paused"]);
    expect(w.logs.filter((entry) => entry.event === "developer_notifier.channel_held")).toEqual([
      expect.objectContaining({ reason: "paused", taskId: TASK, channelId: CHANNEL }), expect.objectContaining({ reason: "paused" })]);
    expect(w.logs.filter((entry) => entry.event === "developer_notifier.channel_held_noted")).toHaveLength(1);
    expect(w.note()).toMatchObject({ taskId: TASK, kind: "slack_updates_paused", text: SLACK_UPDATES_PAUSED_NOTE });
  });

  it("holds the start message too, and records nothing that would block it later", async () => {
    const w = world();
    w.db.set({ ...taskKey(TASK), entityType: "DEVELOPER_TASK", taskId: TASK, companyId: COMPANY, project: "payments", developerId: "d".repeat(64), shared: true,
      share: { teamId: TEAM, channelId: CHANNEL, mode: "continue", sharedReason: "requested", sharedAt: "2026-12-03T11:00:00.000Z" } });
    w.link({ pausedAt: AT, pausedReason: "became_shared", shared: true });
    await w.deliver("start");
    expect(w.posts).toEqual([]);
    expect(w.db.find((row) => String(row.sk).startsWith("NOTICE#"))).toEqual([]);
  });

  it("posts nothing into a channel that is no longer linked, and writes no note (nothing became shared)", async () => {
    const w = world();
    await w.deliver("mode", { mode: "continue" });
    expect(w.posts).toEqual([]);
    expect(w.outcomes()).toEqual(["channel_unlinked"]);
    expect(w.logs).toContainEqual(expect.objectContaining({ event: "developer_notifier.channel_held", reason: "unlinked" }));
    expect(w.note()).toBeUndefined();
  });

  it("posts again once an owner or admin has confirmed the link (the pause is gone)", async () => {
    const w = world();
    w.link({ pausedAt: AT, pausedReason: "became_shared", shared: true });
    await w.deliver("mode", { mode: "continue" });
    expect(w.posts).toEqual([]);
    w.link({ shared: true, confirmedBy: "a".repeat(64), confirmedAt: AT });
    await w.deliver("mode", { mode: "continue" });
    expect(w.posts).toHaveLength(1);
  });

  it("another company's link row for the same team and channel does not serve", async () => {
    const w = world();
    const other = slackChannelBindingKeyFor("org_bbbbbbbbbbbbbbbbbbbb", TEAM, CHANNEL);
    w.db.set({ ...other, entityType: "SLACK_BINDING", teamId: TEAM, channelId: CHANNEL, projectName: "payments", updatedAt: AT, updatedBy: "p".repeat(64), companyId: "org_bbbbbbbbbbbbbbbbbbbb" });
    await w.deliver("mode", { mode: "continue" });
    expect(w.posts).toEqual([]);
  });

  it("holds a ChatGPT fallback warning that would go to the task's share thread (and posts it when the link serves)", async () => {
    const WS = "33333333-3333-4333-8333-333333333333", OP = "44444444-4444-4444-8444-444444444444";
    for (const paused of [true, false]) {
      const w = world();
      w.link(paused ? { pausedAt: AT, pausedReason: "became_shared", shared: true } : {});
      w.db.set({ ...taskPointerKey(WS), entityType: "DEVELOPER_TASK_POINTER", taskId: TASK, workspaceId: WS });
      w.db.set({ ...taskKey(TASK), entityType: "DEVELOPER_TASK", taskId: TASK, companyId: COMPANY, project: "payments", developerId: "d".repeat(64), slackUserId: "U0MAYA0001", workspaceId: WS, shared: true,
        share: { teamId: TEAM, channelId: CHANNEL, mode: "continue", sharedReason: "requested", sharedAt: "2026-12-03T11:00:00.000Z", threadTs: THREAD } });
      w.db.set({ pk: `WORKSPACE#${WS}`, sk: `OPERATION#${OP}`, entityType: "OPERATION", id: OP, workspaceId: WS, kind: "task", status: "SUCCEEDED", fence: 1, chatgptFallback: "limit", chatgptDeveloperId: "d".repeat(64) });
      await w.deliver("chatgpt_fallback", { workspaceId: WS, operationId: OP });
      expect(w.posts, paused ? "paused" : "serving").toHaveLength(paused ? 0 : 1);
    }
  });

  it("holds a ChatGPT fallback warning that would go to the operation's own thread too (and posts it when that link serves)", async () => {
    const WS = "55555555-5555-4555-8555-555555555555", OP = "66666666-6666-4666-8666-666666666666";
    for (const paused of [true, false]) {
      const w = world();
      w.link(paused ? { pausedAt: AT, pausedReason: "became_shared", shared: true } : {});
      w.db.set({ pk: `WORKSPACE#${WS}`, sk: "META", entityType: "WORKSPACE", id: WS, companyId: COMPANY });
      w.db.set({ pk: `WORKSPACE#${WS}`, sk: `OPERATION#${OP}`, entityType: "OPERATION", id: OP, workspaceId: WS, kind: "task", status: "SUCCEEDED", fence: 1, chatgptFallback: "limit",
        chatgptDeveloperId: "d".repeat(64), chatgptThread: { teamId: TEAM, channelId: CHANNEL, threadTs: THREAD }, requestedBy: { teamId: TEAM, userId: "U0MAYA0001" } });
      await w.deliver("chatgpt_fallback", { workspaceId: WS, operationId: OP });
      expect(w.posts, paused ? "paused" : "serving").toHaveLength(paused ? 0 : 1);
    }
  });
});

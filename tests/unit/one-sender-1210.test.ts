// One-plan 1210, wording lane: ONE sender. Every message the task machinery sends to a person in Slack or Linear leaves through `core/notifier/sender.ts`. This scans the broker's source and fails when a file other than the
// sender posts one directly, and checks that the sender passes a message, its id and its key through unchanged (so each path keeps its own thread, its edit-in-place key and its repeat-drop).
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ChannelEvent } from "@agentx/contracts";
import { sendChatEvent, sendLinearActivity, sendSlackPost, sendSlackPrivateNote, sendTicketComment, sendTicketCommentEdit } from "../../packages/broker/src/core/notifier/sender.js";

const SRC = path.resolve(__dirname, "../../packages/broker/src");
const SENDER = "core/notifier/sender.ts";

function sourcesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return sourcesUnder(full);
    return full.endsWith(".ts") ? [full] : [];
  });
}
const code = (file: string): string => readFileSync(file, "utf8").split("\n").filter((line) => !/^\s*(\/\/|\*|\/\*)/u.test(line)).join("\n");

/**
 * What counts as a direct post of a task-status message, and where it is allowed to appear. Each pattern is a call that puts words in front of a person in Slack or Linear; the only files allowed to hold one are the sender and
 * the TRANSPORTS it sends through (a channel adapter's own `deliver`, the Linear API client, the tracker plug-ins and their fakes), which are the other end of the sender, not callers of it.
 */
const POSTS: Array<{ name: string; pattern: RegExp; allowed: (relative: string) => boolean }> = [
  { name: "a chat adapter's deliver", pattern: /\badapter\.deliver\(/u, allowed: (file) => file.startsWith("ports/") },
  { name: "a Linear agent activity", pattern: /\.agentActivity\(/u, allowed: (file) => file.startsWith("plugins/tracker/linear/") },
  { name: "a tracker comment", pattern: /\btracker\.(comment|updateComment)!?\(/u, allowed: (file) => file.startsWith("plugins/") },
  { name: "the retired Slack notifier's post", pattern: /\bdeps\.post(Ephemeral)?\(/u, allowed: (file) => !file.endsWith("aws/developer-task-notifier.ts") },
];

describe("no direct Slack or Linear post is left outside the sender", () => {
  const files = sourcesUnder(SRC).map((full) => ({ full, relative: path.relative(SRC, full).split(path.sep).join("/") })).filter((file) => file.relative !== SENDER);

  it.each(POSTS)("$name goes through the sender", ({ pattern, allowed }) => {
    const direct = files.filter((file) => !allowed(file.relative) && pattern.test(code(file.full))).map((file) => file.relative);
    expect(direct).toEqual([]);
  });

  it("the sender itself holds the posts (so the scan above cannot pass because it matches nothing)", () => {
    const sender = code(path.join(SRC, SENDER));
    for (const call of ["adapter.deliver(", "tracker.comment(", "tracker.updateComment(", "transport.post(", "transport.postEphemeral(", "port(input)"]) expect(sender, call).toContain(call);
    const users = files.filter((file) => /\bsend(ChatEvent|LinearActivity|TicketComment|TicketCommentEdit|SlackPost|SlackPrivateNote)\(/u.test(code(file.full))).map((file) => file.relative);
    for (const expected of ["core/channel/thread-notices.ts", "core/channel/workflow-notices.ts", "core/notify/attention.ts", "core/ticket-updates/handler.ts", "core/ticket-updates/thread.ts", "aws/linear-app-intake.ts", "aws/developer-task-notifier.ts", "core/notifier/notifier.ts"]) {
      expect(users, expected).toContain(expected);
    }
  });
});

describe("the sender passes a message through unchanged", () => {
  const event = { version: 1, id: "evt_abcdefghijklmnop", channel: "slack", conversation: { channel: "slack", tenant: "T1", space: "C1", thread: "1.1" }, createdAt: "2026-12-10T12:00:00.000Z", type: "message", data: { text: "Stopped: x", key: "task-status" } } as unknown as ChannelEvent;

  it("a chat event reaches its adapter as it is, and a failure is the adapter's own", async () => {
    const deliver = vi.fn(async () => undefined);
    await sendChatEvent({ deliver }, event);
    expect(deliver).toHaveBeenCalledWith(event);
    expect(deliver.mock.calls[0]![0]).toBe(event);
    await expect(sendChatEvent({ deliver: async () => { throw new Error("slack down"); } }, event)).rejects.toThrow("slack down");
  });

  it("a Linear activity keeps its activity id, so Linear drops a repeat", async () => {
    const port = vi.fn(async () => false);
    const input = { sessionId: "s1", activityId: "a1", type: "error" as const, body: "Stopped: x" };
    expect(await sendLinearActivity(port, input)).toBe(false);
    expect(port).toHaveBeenCalledWith(input);
  });

  it("a ticket comment keeps its key and its thread, called as the tracker's own method", async () => {
    const calls: unknown[][] = [];
    const tracker = { tag: "t", async comment(this: { tag: string }, ...args: unknown[]) { calls.push([this.tag, ...args]); return { commentId: "c1" }; }, async updateComment(this: { tag: string }, ...args: unknown[]) { calls.push([this.tag, ...args]); } };
    const ref = { tracker: "linear", id: "T-1", url: "https://linear.app/x/issue/T-1" };
    const scope = { kind: "org", orgId: "org_1" };
    expect(await sendTicketComment(tracker as never, ref as never, "words", scope as never, { key: "k1", requirePrivate: true, parentId: "p1" })).toEqual({ commentId: "c1" });
    await sendTicketCommentEdit(tracker as never, ref as never, "c1", "new words", scope as never);
    expect(calls).toEqual([["t", ref, "words", scope, { key: "k1", requirePrivate: true, parentId: "p1" }], ["t", ref, "c1", "new words", scope]]);
    await expect(sendTicketComment({} as never, ref as never, "w", scope as never)).rejects.toThrow("cannot comment");
  });

  it("a retired-notifier post is called as its dependencies' own method", async () => {
    const seen: unknown[] = [];
    const deps = { tag: "d", async post(this: { tag: string }, input: unknown) { seen.push([this.tag, input]); return { ts: "1.2" }; }, async postEphemeral(this: { tag: string }, input: unknown) { seen.push([this.tag, input]); } };
    expect(await sendSlackPost(deps, { channel: "C1", text: "hi" })).toEqual({ ts: "1.2" });
    await sendSlackPrivateNote(deps, { channel: "C1", text: "psst" });
    expect(seen).toEqual([["d", { channel: "C1", text: "hi" }], ["d", { channel: "C1", text: "psst" }]]);
  });
});

// One-plan 1210, wording lane: ONE sender. Every message the task machinery sends to a person in Slack or Linear leaves through `core/notifier/sender.ts`. This scans every file of the broker's source for the call shapes listed below
// and fails when a file other than the sender, the transports and the listed non-status calls holds one, and checks that the sender passes a message, its id and its key through unchanged (so each path keeps its own thread, its edit-in-place key and its repeat-drop).
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ChannelEvent } from "@agentx/contracts";
import { sendChatEvent, sendLinearActivity, sendSlackEdit, sendSlackPost, sendSlackThreadMessage, sendSlackPrivateNote, sendTicketComment, sendTicketCommentEdit } from "../../packages/broker/src/core/notifier/sender.js";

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
 * What counts as a direct post of a task-status message, and where it is allowed to appear. Each pattern is a call that puts words in front of a person in Slack or Linear. The scan reads EVERY file under packages/broker/src
 * (not one file) for each pattern; the only files allowed to hold a match are the sender and:
 *   - the TRANSPORTS the sender sends through (a channel adapter's own `deliver`, the Linear API client, the tracker plug-ins, the Slack Web API wrappers and the files that wire them into the notifier's and the router's dependencies);
 *   - a short list of calls that are NOT a task-status message, each with its reason below (a database update, an HTTP call to a worker, the reply to a person's own slash command, the account-link direct message, the Quick/Full question card).
 * It reads source text for the call shapes below. A Slack post made through some other name is not seen by it; what it does guarantee is that none of these shapes is left outside the sender or the lists.
 */
const NOT_A_STATUS_MESSAGE: Readonly<Record<string, string>> = {
  "core/design-review/slot-keys.ts": "`deps.update` writes a database row, not a Slack message",
  "aws/ec2-delivery.ts": "`dependencies.post` is an HTTP call to the worker machine",
  "aws/worker-machines/session-worker-machines.ts": "`deps.post` is an HTTP call to the worker machine",
  "aws/slack-rovara-front.ts": "the reply to the person's own slash command, at the response address Slack gave for it",
  "aws/slack-workflow-choice.ts": "the Quick or Full question card, a question the person answers, not a status",
};
const SLACK_WEB_TRANSPORTS: readonly string[] = ["aws/slack-web.ts", "aws/slack-adapter.ts", "aws/slack-thread-channel.ts", "aws/developer-task-notifier.ts", "aws/slack-ingress.ts", "aws/session-reconciler.ts", "aws/slack-link-slack.ts"];
const POSTS: Array<{ name: string; pattern: RegExp; allowed: (relative: string) => boolean }> = [
  { name: "a chat adapter's deliver", pattern: /\badapter\.deliver\(/u, allowed: (file) => file.startsWith("ports/") },
  { name: "a Linear agent activity", pattern: /\.agentActivity\(/u, allowed: (file) => file.startsWith("plugins/tracker/linear/") },
  { name: "a tracker comment", pattern: /\btracker\.(comment|updateComment)!?\(/u, allowed: (file) => file.startsWith("plugins/") },
  { name: "a Slack post, edit or private note through a notifier or router dependency (deps.post, postEphemeral, postMessage, update)", pattern: /\b(?:deps|dependencies)\.(?:post|postEphemeral|postMessage|update)\??\.?\(/u, allowed: (file) => file in NOT_A_STATUS_MESSAGE },
  { name: "a Slack Web API call (chatPostMessage, chatPostEphemeral, chatUpdate)", pattern: /\bchat(?:PostMessage|PostEphemeral|Update)\(/u, allowed: (file) => SLACK_WEB_TRANSPORTS.includes(file) },
];

describe("no direct Slack or Linear post of the shapes above is left outside the sender, the transports and the listed non-status calls", () => {
  const files = sourcesUnder(SRC).map((full) => ({ full, relative: path.relative(SRC, full).split(path.sep).join("/") })).filter((file) => file.relative !== SENDER);

  it.each(POSTS)("$name goes through the sender", ({ pattern, allowed }) => {
    const direct = files.filter((file) => !allowed(file.relative) && pattern.test(code(file.full))).map((file) => file.relative);
    expect(direct).toEqual([]);
  });

  it("every file the scan lets off the dependency rule still holds such a call (the list cannot go stale)", () => {
    const pattern = POSTS[3]!.pattern;
    const stale = Object.keys(NOT_A_STATUS_MESSAGE).filter((relative) => !pattern.test(code(path.join(SRC, relative))));
    expect(stale).toEqual([]);
  });

  it("the files that wire a Slack Web API call into the notifier, the router or a sweep hand it to the sender", () => {
    for (const relative of ["aws/developer-task-notifier.ts", "aws/slack-ingress.ts", "aws/session-reconciler.ts"]) expect(code(path.join(SRC, relative)), relative).toMatch(/\bsend(?:SlackPost|SlackEdit|SlackThreadMessage|SlackPrivateNote)\(/u);
  });

  it("the sender itself holds the posts (so the scan above cannot pass because it matches nothing)", () => {
    const sender = code(path.join(SRC, SENDER));
    for (const call of ["adapter.deliver(", "tracker.comment(", "tracker.updateComment(", "transport.post(", "transport.update(", "transport.postMessage(", "transport.postEphemeral(", "port(input)"]) expect(sender, call).toContain(call);
    const users = files.filter((file) => /\bsend(ChatEvent|LinearActivity|TicketComment|TicketCommentEdit|SlackPost|SlackEdit|SlackThreadMessage|SlackPrivateNote)\(/u.test(code(file.full))).map((file) => file.relative);
    for (const expected of ["core/channel/thread-notices.ts", "core/channel/workflow-notices.ts", "core/notify/attention.ts", "core/ticket-updates/handler.ts", "core/ticket-updates/thread.ts", "aws/linear-app-intake.ts", "aws/developer-task-notifier.ts", "core/notifier/notifier.ts", "aws/slack-ingress.ts", "aws/session-reconciler.ts", "aws/slack-task-actions.ts", "aws/slack-core-plan-press.ts", "aws/slack-chatgpt.ts"]) {
      expect(users, expected).toContain(expected);
    }
  });
});

describe("the sender passes a message through unchanged", () => {
  const event = { version: 1, id: "evt_abcdefghijklmnop", channel: "slack", conversation: { channel: "slack", tenant: "T1", space: "C1", thread: "1.1" }, createdAt: "2026-12-10T12:00:00.000Z", type: "message", data: { text: "Stopped: x", key: "task-status" } } as unknown as ChannelEvent;

  it("a chat event reaches its adapter as it is, and a failure is the adapter's own", async () => {
    const deliver = vi.fn(async (_event: ChannelEvent): Promise<void> => undefined);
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

  it("an edit in place and a router thread message are called as their transport's own method", async () => {
    const seen: unknown[] = [];
    const transport = { tag: "r", async update(this: { tag: string }, input: unknown) { seen.push([this.tag, "update", input]); }, async postMessage(this: { tag: string }, input: unknown) { seen.push([this.tag, "postMessage", input]); return { ts: "1.3" }; } };
    await sendSlackEdit(transport, { channel: "C1", ts: "1.2", text: "Decided" });
    expect(await sendSlackThreadMessage(transport, { channel: "C1", threadTs: "1.1", text: "Stopped: x" })).toEqual({ ts: "1.3" });
    expect(seen).toEqual([["r", "update", { channel: "C1", ts: "1.2", text: "Decided" }], ["r", "postMessage", { channel: "C1", threadTs: "1.1", text: "Stopped: x" }]]);
  });
});

// CONNECTORS F2 (design 3.6): the one notifier is open to any chat source. A thread on another chat tool's adapter (`kind: "chat"`) is worded, trimmed and sent exactly as a Slack thread is: byte-identical words, its own adapter and
// channel, its own `Seen`. The golden part: every status of the one view renders the same for both bindings. A ticket source needs nothing new: its place is the `ticket` binding over the Tracker port (a Jira one is in the Jira tests).
import { describe, expect, it } from "vitest";
import { type TaskView, type ChannelEvent } from "@agentx/contracts";
import { createNotifier, chatSink, styleOf, type Binding, type Seen } from "../../packages/broker/src/core/notifier/index.js";

const TASK = "11111111-2222-4333-8444-555555555555";
const person = { id: "u_1", name: "Dana" };
const base: TaskView = {
  id: TASK, version: 1, project: { id: "p_1", name: "Orders web" }, source: { kind: "api", connector: "sim", label: "Sim", requestedBy: person }, asked: "add a CSV export button", title: "Add CSV export to the orders page",
  stage: "plan", status: "working", headline: "Planning the change.", move: { who: "rovara" }, secondary: [], proof: { level: "not_proven", requirements: [], checks: [], pictures: [], notChecked: [] }, cost: { spentUsd: 0.1, limitUsd: 5 }, prs: [],
  proofHere: "", updatedAt: "2026-12-13T12:00:00.000Z",
} as unknown as TaskView;
const stopped: TaskView = { ...base, version: 5, stage: "build", status: "stopped", headline: "The install needs NPM_TOKEN for a private registry.", move: { who: "you" } } as TaskView;
const done: TaskView = { ...base, version: 9, stage: "done", status: "done", outcome: "merged", headline: "Merged: pull request #8.", move: { who: "nobody" }, prs: [{ repo: "orders", url: "https://github.example/o/orders/pull/8", number: 8, state: "merged", checks: "pass" }] } as TaskView;
const ctx = { taskUrl: "https://app.rovara.example/s/ses_1" };

async function sendAll(binding: Binding, channel: string, views: TaskView[]): Promise<ChannelEvent[]> {
  const events: ChannelEvent[] = [];
  const store = new Map<string, Seen>();
  let index = 0;
  const notifier = createNotifier({
    viewOf: async () => views[Math.min(index, views.length - 1)], bindings: async () => [binding],
    seen: { read: async (taskId, b) => store.get(`${taskId}/${b.kind}/${b.ref}`), write: async (taskId, b, seen) => { store.set(`${taskId}/${b.kind}/${b.ref}`, seen); } },
    sinks: { slack: chatSink((name) => (name === channel ? { deliver: async (event) => { events.push(event as ChannelEvent); } } : undefined), () => Date.parse("2026-12-13T12:00:00Z")) },
    now: () => 1_000, log: () => undefined,
  });
  for (index = 0; index < views.length; index += 1) await notifier.notify(TASK);
  return events;
}

describe("a chat thread of another source is worded exactly as a Slack thread is", () => {
  const slack: Binding = { kind: "slack", ref: "t1", conversation: { channel: "slack", tenant: "T0AAAAAAA", space: "C0AAAAAAA", thread: "1700000000.000001" }, ctx };
  const other: Binding = { kind: "chat", ref: "t1", connector: "sim", conversation: { channel: "simchat", tenant: "acme", space: "room-1", thread: "thread-1" }, ctx };

  it("the style is the same, so the words table is the same", () => {
    expect(styleOf(other)).toBe(styleOf(slack));
    expect(styleOf({ kind: "linear", ref: "x", sessionId: "s" })).toBe("linear");
  });

  it("every status renders the same words and parts for both, each on its own adapter's channel", async () => {
    const views = [base, stopped, done];
    const fromSlack = await sendAll(slack, "slack", views);
    const fromOther = await sendAll(other, "simchat", views);
    expect(fromOther.length).toBe(fromSlack.length);
    expect(fromOther.length).toBeGreaterThan(0);
    const words = (events: ChannelEvent[]) => events.map((event) => { const data = (event as unknown as { data: { text: string; key: string; parts: unknown } }).data; return { text: data.text, key: data.key, parts: data.parts }; });
    expect(words(fromOther)).toEqual(words(fromSlack));
    expect(fromOther.every((event) => event.channel === "simchat")).toBe(true);
    expect(fromSlack.every((event) => event.channel === "slack")).toBe(true);
    // The status word is the one table's: no other source's word appears.
    expect(JSON.stringify(fromOther)).toContain("Stopped");
  });

  it("a chat binding whose adapter is missing fails the send (owed again), never a throw to the task", async () => {
    const events = await sendAll({ ...other, conversation: { ...other.conversation, channel: "nobody" } } as Binding, "simchat", [base]);
    expect(events).toEqual([]);
  });
});

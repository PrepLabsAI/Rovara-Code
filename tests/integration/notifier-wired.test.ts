// ONE-PLAN 1210 (PLAN.md 5.6, FABLE-E2E-REVIEW 3.12): the ONE notifier, wired. A task changes; the chat thread and the Linear agent session that follow it each get the right words exactly once, through the real ports (the document-store
// SeenStore, the thread and Linear bindings, the chat and Linear sinks) over the memory store; only the chat adapter, the Linear client and the owner's standing are fakes. Every rule of the channel texts that shipped with the lane is checked
// through this path: no dollar figures, the proof line without check or file names, the plan "Approve on the Rovara page" in Linear, the plan button through the action door in chat, and one channel failing never holds another back.
import { describe, expect, it, vi } from "vitest";
import { change, orgChannelBindingKey, proofLineForChannels, taskActionButtonId, type ChannelEvent, type ConversationRef, type JsonValue, type OrgId, type TaskViewCore } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { FAKE_CHANNEL_CAPABILITIES, FakeChannelAdapter } from "../../packages/broker/src/ports/fake-channel-adapter.js";
import { bindChannelSpace, recordTaskThread } from "../../packages/broker/src/core/channel/index.js";
import { rememberLinearSession } from "../../packages/broker/src/core/notifier/index.js";
import { overrideItem } from "../../packages/broker/src/core/task-flow/overrides.js";
import { hostedNotifier } from "../../packages/broker/src/aws/hosted-notifier.js";
import { sessionPageUrl } from "../../packages/broker/src/core/decisions/open-path.js";
import { taskSessionId } from "../../packages/broker/src/core/sessions/create.js";
import { workflowTaskKey } from "../../packages/broker/src/core/decisions/workflow-subject.js";
import type { LinearAgentActivityInput } from "../../packages/broker/src/plugins/tracker/linear/api.js";
import { TEST_COMPANY } from "../support/test-owner.js";

const ORG = TEST_COMPANY as OrgId;
const TASK = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
const SESSION = taskSessionId(TASK);
const LINEAR_SESSION = "lin-session-1";
const CONVERSATION: ConversationRef = { channel: "examplechat", tenant: "team1", space: "room1", thread: "main" };
const PAGE = sessionPageUrl("https://app.example.test", SESSION)!;
const clock = { ms: Date.parse("2026-12-11T10:00:00.000Z") };

const WORKING: TaskViewCore = { stage: "build", status: "working", headline: "Building the change.", move: { who: "rovara" }, secondary: [] } as unknown as TaskViewCore;
const NEEDS_PLAN: TaskViewCore = { stage: "plan", status: "needs_you", headline: "The plan is ready for your approval.", move: { who: "you" }, secondary: [], action: { id: "plan.approve", label: "Approve plan", allowed: true, binding: { revision: 2, digest: "a".repeat(64) } }, card: { kind: "plan", label: "Plan to approve", title: "t", asked: "x", willDo: "x", requirements: [{ id: "R1", text: "x", proof: "test", how: "Test: x.", baseExpectation: "fails_today" }], requirementsMore: 0, requirementsTotal: 1, files: [], filesMore: 0, wontTouch: [], risk: { word: "Low", reason: "r" }, rows: { changes: "x", risk: "Low: x" }, nextStep: "x", characters: 10, fullCharacters: 10, tooBig: false, approval: { state: "needs_you" } }, wait: { code: "PLAN_APPROVAL" } } as unknown as TaskViewCore;
const DONE: TaskViewCore = { stage: "done", status: "done", outcome: "merged", headline: "Merged: pull request #8.", move: { who: "nobody" }, secondary: [] } as unknown as TaskViewCore;

async function world(options: { linear?: boolean; chat?: boolean } = {}) {
  const store = new MemoryDocumentStore();
  const adapter = new FakeChannelAdapter({ ...FAKE_CHANNEL_CAPABILITIES });
  const real = adapter.deliver.bind(adapter);
  const chat = { fail: false, calls: [] as ChannelEvent[] };
  adapter.deliver = async (event) => { chat.calls.push(event); if (chat.fail) throw new Error("chat is down"); await real(event); };
  const linear = { fail: false, calls: [] as LinearAgentActivityInput[], seen: new Set<string>() };
  const port = vi.fn(async (input: LinearAgentActivityInput) => {
    linear.calls.push(input);
    if (linear.fail) throw new Error("linear is down");
    if (linear.seen.has(input.activityId)) return false;
    linear.seen.add(input.activityId);
    return true;
  });
  const logs: Array<[string, Record<string, unknown>]> = [];
  const state = { core: WORKING, revision: 1, prs: [] as JsonValue[], results: [] as JsonValue[] };
  const writeTask = async (): Promise<void> => {
    await store.put({ item: { ...workflowTaskKey(TASK), taskId: TASK, orgId: ORG, companyId: ORG, project: "web", title: "Add a retry", sessionId: SESSION, developerId: "dev_1", developerName: "Dana", updatedAt: "2026-12-11T10:00:00.000Z",
      workflow: { revision: state.revision, pullRequests: state.prs, verification: { results: state.results } } } });
  };
  await writeTask();
  if (options.chat !== false) {
    await bindChannelSpace({ store, orgId: ORG, now: () => clock.ms }, { channel: CONVERSATION.channel, tenant: CONVERSATION.tenant, space: CONVERSATION.space }, "web");
    await recordTaskThread({ store, orgId: ORG, now: () => clock.ms }, { sessionId: SESSION, conversation: CONVERSATION, personId: "dev_1" });
  }
  if (options.linear === true) await rememberLinearSession(store, ORG, { sessionId: SESSION, linearSessionId: LINEAR_SESSION }, () => clock.ms);
  /** A fresh notifier over the same store: a redeploy. */
  const notifier = () => hostedNotifier({
    companyId: ORG, store, flow: { store }, threads: { adapterFor: (_org, channel) => (channel === CONVERSATION.channel ? adapter : undefined), companyOf: () => ORG },
    origin: () => "https://app.example.test", ...(options.linear === true ? { linearActivity: port } : {}),
    ownerStanding: async () => ({ view: state.core, prChecks: "none", standing: {} as never, statusView: {} as never }), now: () => clock.ms, log: (event, fields) => { logs.push([event, fields]); },
  });
  /** The task moves: its record and view change, then the notifier is told. */
  const move = async (core: TaskViewCore): Promise<void> => { state.core = core; state.revision += 1; await writeTask(); };
  return { store, adapter, chat, linear, port, logs, state, notifier, move, writeTask };
}

const chatText = (events: readonly ChannelEvent[]): string[] => events.map((event) => (event.type === "message" ? String((event.data as { text: string }).text) : ""));

describe("one change of a task: the thread and the Linear session each hear it once, in the one set of words", () => {
  it("the first sight is one status message in the thread and one thought in the session; the same change again says nothing more", async () => {
    const w = await world({ linear: true });
    const notifier = w.notifier();
    expect(await notifier.notify(TASK)).toMatchObject({ sent: 2, failed: 0 });
    expect(w.chat.calls).toHaveLength(1);
    expect(chatText(w.chat.calls)[0]).toContain("Add a retry");
    expect(w.linear.calls).toHaveLength(1);
    expect(w.linear.calls[0]).toMatchObject({ sessionId: LINEAR_SESSION, type: "thought" });
    expect(await notifier.notify(TASK)).toMatchObject({ sent: 0, failed: 0 });
    expect(w.chat.calls).toHaveLength(1);
    expect(w.linear.calls).toHaveLength(1);
  });

  it("the plan waits: the thread's status message is edited in place and a loud reply is posted with the plan button through the action door; the session is told where to approve", async () => {
    const w = await world({ linear: true });
    const notifier = w.notifier();
    await notifier.notify(TASK);
    await w.move(NEEDS_PLAN);
    await notifier.notify(TASK);
    // The loud reply is sent first and the status line that points at it follows (a pointer never stands alone).
    const [ack, loud, edit] = w.chat.calls;
    expect(ack!.id).not.toBe(edit!.id);
    const keyOf = (event: ChannelEvent): unknown => (event.data as { key?: string }).key;
    expect(keyOf(ack!)).toBe(keyOf(edit!));
    expect(keyOf(loud!)).not.toBe(keyOf(edit!));
    const buttons = JSON.stringify((loud!.data as { parts: unknown }).parts);
    expect(buttons).toContain(taskActionButtonId("plan.approve"));
    const elicitation = w.linear.calls.at(-1)!;
    expect(elicitation).toMatchObject({ type: "elicitation" });
    expect(JSON.stringify(elicitation)).toContain(`Approve on the Rovara page: ${PAGE}`);
  });

  it("no channel text holds a dollar figure, and the proof line is the level and the method with no check or file name", async () => {
    const w = await world({ linear: true });
    w.state.results = [{ checkId: "npm run test:unit src/orders/csv.test.ts", status: "PASS" }];
    w.state.prs = [{ repositoryId: "orders", url: "https://github.example/o/orders/pull/8", number: 8, state: "MERGED" }];
    const notifier = w.notifier();
    await notifier.notify(TASK);
    await w.move(DONE);
    await notifier.notify(TASK);
    const said = JSON.stringify([w.chat.calls.map((event) => event.data), w.linear.calls]);
    expect(said).not.toContain("$");
    expect(said).not.toContain("csv.test.ts");
    expect(said).not.toContain("npm run test:unit");
    expect(said).toContain(proofLineForChannels({ level: "not_proven", requirements: [], checks: [{ name: "x", result: "pass", link: "" }], pictures: [], notChecked: [] }).split(":")[0]);
    expect(w.linear.calls.at(-1)).toMatchObject({ type: "response" });
  });
});

describe("failures: a retry after a failed send, and one channel's outage never holds another back", () => {
  it("a failed chat send is owed again at the next change, sent once when it works, and the session is not told twice", async () => {
    const w = await world({ linear: true });
    const notifier = w.notifier();
    w.chat.fail = true;
    expect(await notifier.notify(TASK)).toMatchObject({ sent: 1, failed: 1 });
    expect(w.logs.some(([event]) => event === "notifier.sink_failed")).toBe(true);
    w.chat.fail = false;
    // Inside its backoff the place is only owed; after it, told.
    expect(await notifier.notify(TASK)).toMatchObject({ sent: 0, failed: 0, owed: 1 });
    clock.ms += 61_000;
    expect(await notifier.notify(TASK)).toMatchObject({ sent: 1, failed: 0 });
    expect(w.adapter.delivered).toHaveLength(1);
    expect(w.linear.seen.size).toBe(1);
    expect(await notifier.notify(TASK)).toMatchObject({ sent: 0, failed: 0 });
  });

  it("Linear down: the thread is still told, and the session gets its notice when Linear is back", async () => {
    const w = await world({ linear: true });
    const notifier = w.notifier();
    w.linear.fail = true;
    expect(await notifier.notify(TASK)).toMatchObject({ sent: 1, failed: 1 });
    expect(w.adapter.delivered).toHaveLength(1);
    w.linear.fail = false;
    clock.ms += 61_000;
    expect(await notifier.notify(TASK)).toMatchObject({ sent: 1, failed: 0 });
    expect(w.linear.seen.size).toBe(1);
    expect(w.adapter.delivered).toHaveLength(1);
  });
});

describe("a redeploy repeats nothing", () => {
  it("a new notifier over the same store tells nobody what they already heard, and tells only the next change", async () => {
    const w = await world({ linear: true });
    await w.notifier().notify(TASK);
    const before = { chat: w.chat.calls.length, linear: w.linear.calls.length };
    expect(await w.notifier().notify(TASK)).toMatchObject({ sent: 0, failed: 0 });
    expect({ chat: w.chat.calls.length, linear: w.linear.calls.length }).toEqual(before);
    await w.move(NEEDS_PLAN);
    expect((await w.notifier().notify(TASK)).sent).toBeGreaterThan(0);
  });

  it("an older notice delivered late never moves the place back: the stored version only rises", async () => {
    const w = await world({ linear: false });
    await w.notifier().notify(TASK);
    await w.move(NEEDS_PLAN);
    await w.notifier().notify(TASK);
    const count = w.chat.calls.length;
    w.state.revision = 1;
    await w.writeTask();
    expect(await w.notifier().notify(TASK)).toMatchObject({ sent: 0 });
    expect(w.chat.calls).toHaveLength(count);
  });
});

describe("who follows", () => {
  it("a task with no thread and no Linear session has nobody to tell, and a task of another company says nothing", async () => {
    const w = await world({ chat: false });
    expect(await w.notifier().notify(TASK)).toMatchObject({ sent: 0, failed: 0 });
    const other = await world({ linear: true });
    await other.store.put({ item: { ...workflowTaskKey(TASK), orgId: "org_bbbbbbbbbbbbbbbbbbbb", companyId: "org_bbbbbbbbbbbbbbbbbbbb", taskId: TASK, sessionId: SESSION, developerId: "dev_1", developerName: "Dana", title: "x", project: "web", updatedAt: "2026-12-11T10:00:00.000Z", workflow: { revision: 1 } } });
    expect(await other.notifier().notify(TASK)).toMatchObject({ sent: 0, skipped: 1 });
    expect(other.chat.calls).toHaveLength(0);
    expect(other.linear.calls).toHaveLength(0);
  });

  it("a thread whose link was paused is told nothing", async () => {
    const w = await world();
    await w.store.update({ key: orgChannelBindingKey(ORG, { channel: CONVERSATION.channel, tenant: CONVERSATION.tenant, space: CONVERSATION.space }), ops: [change.set("pausedAt", "2026-12-11T09:00:00.000Z")] });
    expect(await w.notifier().notify(TASK)).toMatchObject({ sent: 0, failed: 0 });
    expect(w.chat.calls).toHaveLength(0);
  });
});

describe("N6 and N2 through the real wiring: the mention is the current owner, and a change at the same revision is told", () => {
  const SLACK: ConversationRef = { channel: "slack", tenant: "T0AAAAAAAAA", space: "C0123456789", thread: "1700000000.000100" };
  const STARTER = "U0STARTER01";
  const TAKER = "U0TAKER0001";

  async function slackWorld() {
    const store = new MemoryDocumentStore();
    const adapter = new FakeChannelAdapter({ ...FAKE_CHANNEL_CAPABILITIES });
    const calls: ChannelEvent[] = [];
    const real = adapter.deliver.bind(adapter);
    adapter.deliver = async (event) => { calls.push(event); await real(event); };
    const state = { core: WORKING, revision: 1 };
    const writeTask = async (): Promise<void> => {
      await store.put({ item: { ...workflowTaskKey(TASK), taskId: TASK, orgId: ORG, companyId: ORG, project: "web", title: "Add a retry", sessionId: SESSION, developerId: "dev_1", developerName: "Dana", updatedAt: "2026-12-11T10:00:00.000Z", workflow: { revision: state.revision, pullRequests: [], verification: { results: [] } } } });
    };
    await writeTask();
    await bindChannelSpace({ store, orgId: ORG, now: () => clock.ms }, { channel: SLACK.channel, tenant: SLACK.tenant, space: SLACK.space }, "web");
    await recordTaskThread({ store, orgId: ORG, now: () => clock.ms }, { sessionId: SESSION, conversation: SLACK, personId: "dev_starter", actor: { channel: "slack", tenant: SLACK.tenant, userId: STARTER } });
    const notifier = hostedNotifier({
      companyId: ORG, store, flow: { store }, threads: { adapterFor: () => adapter, companyOf: () => ORG }, origin: () => "https://app.example.test",
      ownerStanding: async () => ({ view: state.core, prChecks: "none", standing: {} as never, statusView: {} as never }), now: () => clock.ms, log: () => undefined,
    });
    return { store, calls, state, writeTask, notifier };
  }
  const textOf = (calls: readonly ChannelEvent[]): string => JSON.stringify(calls.map((event) => event.data));

  it("a plan that waits mentions the thread starter; after the task is taken over, the new owner's own Slack account is mentioned instead", async () => {
    const first = await slackWorld();
    await first.notifier.notify(TASK);
    first.state.core = NEEDS_PLAN;
    first.state.revision = 2;
    await first.writeTask();
    await first.notifier.notify(TASK);
    expect(textOf(first.calls)).toContain(`<@${STARTER}>`);

    const taken = await slackWorld();
    await taken.notifier.notify(TASK);
    // The task was taken over by dev_taker (the People list), who has a Slack account linked in this workspace.
    await taken.store.put({ item: { ...workflowTaskKey(TASK), sk: "PEOPLE", people: [{ developerId: "dev_taker", name: "Tess", role: "owner", method: "cloud" }] } });
    const linkDeps = { store: taken.store, orgId: ORG, now: () => clock.ms };
    const { issueChannelLinkCode, redeemChannelLinkCode } = await import("../../packages/broker/src/core/channel/links.js");
    const { code } = await issueChannelLinkCode(linkDeps, { channel: "slack", tenant: SLACK.tenant, userId: TAKER });
    await redeemChannelLinkCode(linkDeps, "dev_taker", code);
    taken.state.core = NEEDS_PLAN;
    taken.state.revision = 2;
    await taken.writeTask();
    await taken.notifier.notify(TASK);
    expect(textOf(taken.calls)).toContain(`<@${TAKER}>`);
    expect(textOf(taken.calls)).not.toContain(`<@${STARTER}>`);
  });

  it("a task stopped without its workflow revision moving (a budget pause, a closed queued task) is told: the thread's one status message is edited and a loud reply posted", async () => {
    const w = await slackWorld();
    await w.notifier.notify(TASK);
    w.state.core = { stage: "build", status: "stopped", headline: "Paused at the spending limit.", move: { who: "you" }, secondary: [], stop: { code: "PROVIDER_ERROR", params: {}, cause: "Paused at the spending limit.", fixer: "requester", action: { id: "step.retry", label: "Retry", allowed: true } } } as unknown as TaskViewCore;
    await w.writeTask();
    expect(await w.notifier.notify(TASK)).toMatchObject({ sent: 2, failed: 0 });
    expect(textOf(w.calls)).toContain("Paused at the spending limit.");
  });
});

describe("A3: an override is said in the thread, once, through the notifier", () => {
  it("'Approved anyway by <name>: <reason>' and 'Hold released by <name>: <reason>' are each one message in the thread, and a repeat or a redeploy says nothing more", async () => {
    const w = await world();
    await w.notifier().notify(TASK);
    const before = w.chat.calls.length;
    const put = async (kind: "plan_check" | "login_bypass", requestId: string, name: string, reason: string, extra: Record<string, unknown> = {}) => {
      const item = overrideItem({ kind, taskId: TASK, requestId, personId: "dev_1", name, reason, at: new Date(clock.ms).toISOString(), ...extra }, new Date(clock.ms));
      if (item.kind !== "put") throw new Error("a put");
      await w.store.put({ item: item.item });
    };
    await put("plan_check", "req-1", "Dana Lee", "The check is wrong about the retry file.");
    expect(await w.notifier().notify(TASK)).toMatchObject({ sent: 1, failed: 0 });
    expect(chatText(w.chat.calls.slice(before))).toEqual(["Approved anyway by Dana Lee: The check is wrong about the retry file."]);
    // Told again (or by a fresh notifier after a redeploy): nothing more.
    await w.notifier().notify(TASK);
    await w.notifier().notify(TASK);
    expect(w.chat.calls.length).toBe(before + 1);
    clock.ms += 1_000;
    await put("login_bypass", "req-2", "Ada Admin", "The login skip is the test fixture's own.", { candidateDigest: "a".repeat(64), files: [] });
    await w.notifier().notify(TASK);
    expect(chatText(w.chat.calls.slice(before))).toEqual(["Approved anyway by Dana Lee: The check is wrong about the retry file.", "Hold released by Ada Admin: The login skip is the test fixture's own."]);
    expect(w.chat.calls.length).toBe(before + 2);
  });
});

describe("a Seen written before overrides were kept does not re-post the past ones", () => {
  it("the overrides that exist at the first run are recorded as told without a message; a later one is said, once", async () => {
    const w = await world();
    await w.notifier().notify(TASK);
    const put = async (requestId: string, name: string, reason: string) => {
      const item = overrideItem({ kind: "plan_check", taskId: TASK, requestId, personId: "dev_1", name, reason, at: new Date(clock.ms).toISOString() }, new Date(clock.ms));
      if (item.kind !== "put") throw new Error("a put");
      await w.store.put({ item: item.item });
    };
    await put("old-1", "Dana Lee", "The check is wrong about the retry file.");
    // A row as an older deploy wrote it: no overrides field at all.
    const keys = (await w.store.query({ pk: `DEVTASK#${TASK}`, sk: { op: "beginsWith", prefix: "NOTIFIED#" } })).items;
    for (const row of keys) await w.store.update({ key: { pk: String(row["pk"]), sk: String(row["sk"]) }, ops: [change.remove("seenOverrides")] });
    const before = w.chat.calls.length;
    await w.notifier().notify(TASK);
    await w.notifier().notify(TASK);
    expect(w.chat.calls.length).toBe(before);
    clock.ms += 1_000;
    await put("new-2", "Ada Admin", "The login skip is the fixture's own.");
    await w.notifier().notify(TASK);
    expect(chatText(w.chat.calls.slice(before))).toEqual(["Approved anyway by Ada Admin: The login skip is the fixture's own."]);
    await w.notifier().notify(TASK);
    expect(w.chat.calls.length).toBe(before + 1);
  });
});

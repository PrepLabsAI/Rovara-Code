// What a task tells the chat thread it was started from, besides its status (the one notifier's, `tests/journeys/notifier-wired.test.ts`): the cleanup at the end, the setup pause, and the "Seen" receipt of a message. The chat adapter is a fake and no
// chat tool is named; the store is the memory store.
import { describe, expect, it, vi } from "vitest";
import { createWorkflowSnapshot, orgChannelBindingKey, submitWorkflowArtifact, type ActorRef, type ChannelEvent, type CodeMilestone, type ConversationRef, type JsonValue, type OrgId, type WorkflowSnapshot } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { FAKE_CHANNEL_CAPABILITIES, FakeChannelAdapter } from "../../packages/broker/src/ports/fake-channel-adapter.js";
import { TEST_COMPANY, testOwnerPrincipal } from "../support/test-owner.js";
import { workflowTaskKey } from "../../packages/broker/src/core/decisions/workflow-subject.js";
import {
  bindChannelSpace, unbindChannelSpace, channelThreadHandler, messageSeenThreadNotice, SEEN_REACTION_NAME, type SeenReaction, SEEN_THREAD_WORDS, issueChannelLinkCode, redeemChannelLinkCode, recordTaskThread,
  type ChannelCompanyOf, type ChannelMemberRule,
} from "../../packages/broker/src/core/channel/index.js";
import { developerIdOf, taskSessionId } from "../../packages/broker/src/core/sessions/create.js";

const ORG = TEST_COMPANY as OrgId;
const OTHER = "org_bbbbbbbbbbbbbbbbbbbb" as OrgId;
const TASK = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
const SESSION = taskSessionId(TASK);
const DIGEST = "b".repeat(64);
const clock = { ms: Date.parse("2026-11-12T10:00:00.000Z") };
const now = (): number => clock.ms;
const owner = testOwnerPrincipal();
const OWNER_ID = developerIdOf(owner);
const ACTOR: ActorRef = { channel: "examplechat", tenant: "team1", userId: "user1" };
const CONVERSATION: ConversationRef = { channel: "examplechat", tenant: "team1", space: "room1", thread: "main" };

function waitingWorkflow(): WorkflowSnapshot {
  const initial = createWorkflowSnapshot({ taskId: TASK, ownerId: OWNER_ID, now: "2026-11-12T09:59:00.000Z" });
  return submitWorkflowArtifact(initial, {
    expectedRevision: initial.revision, now: "2026-11-12T10:00:00.000Z",
    artifact: { id: "plan-v1", type: "plan", version: 1, sha256: DIGEST, producer: "agentx-planner", objectKey: `tasks/${TASK}/plan-v1.json`, createdAt: "2026-11-12T10:00:00.000Z", format: "markdown" },
  });
}

interface WorldOptions {
  companyOf?: ChannelCompanyOf;
  isMember?: ChannelMemberRule;
  closeout?: (taskId: string) => Promise<void>;
  log?: (event: string, fields: Record<string, unknown>) => void;
}

async function world(options: WorldOptions = {}) {
  const store = new MemoryDocumentStore();
  const adapter = new FakeChannelAdapter({ ...FAKE_CHANNEL_CAPABILITIES });
  const deliveries: ChannelEvent[] = [];
  const realDeliver = adapter.deliver.bind(adapter);
  adapter.deliver = async (event) => { deliveries.push(event); await realDeliver(event); };
  const workflow = waitingWorkflow();
  await store.put({ item: { ...workflowTaskKey(TASK), orgId: ORG, project: "web", title: "Add a retry", sessionId: SESSION, workflow: JSON.parse(JSON.stringify(workflow)) as JsonValue } });
  const registry = { get: (point: string, name: string) => (point === "channel" && name === "examplechat" ? adapter : undefined) } as never;
  const deps = { store, orgId: ORG, now };
  await bindChannelSpace(deps, { channel: "examplechat", tenant: "team1", space: "room1" }, "web");
  await redeemChannelLinkCode(deps, OWNER_ID, (await issueChannelLinkCode(deps, ACTOR)).code);
  await recordTaskThread(deps, { sessionId: SESSION, conversation: CONVERSATION, personId: OWNER_ID, actor: ACTOR });
  const handler = channelThreadHandler({
    store, registry, now, ...(options.companyOf === undefined ? {} : { companyOf: options.companyOf }), ...(options.isMember === undefined ? {} : { isMember: options.isMember }),
    ...(options.closeout === undefined ? {} : { closeout: options.closeout }), ...(options.log === undefined ? {} : { log: options.log }),
  });
  return { store, adapter, deliveries, handler, deps };
}

const milestone = (kind: CodeMilestone["kind"], extra: Partial<CodeMilestone> = {}, org: OrgId = ORG): CodeMilestone => ({ kind, orgId: org, taskId: TASK, at: "2026-11-12T10:00:00.000Z", text: "x", ...extra });
const ofType = (events: readonly ChannelEvent[], type: string) => events.filter((event) => event.type === type);

describe("the end of a task, in its thread", () => {
  it("runs the thread's cleanup once the task is merged or closed, and posts no line of its own (the end's words are the notifier's)", async () => {
    const closeout = vi.fn(async () => undefined);
    const w = await world({ closeout });
    await w.handler.on(milestone("merged"));
    await w.handler.on(milestone("closed"));
    expect(closeout).toHaveBeenCalledTimes(2);
    expect(closeout).toHaveBeenCalledWith(TASK, expect.anything());
    expect(w.deliveries).toEqual([]);
  });

  it("keeps the milestone due while the cleanup is pending (it throws), and says nothing for the moments the notifier tells", async () => {
    const w = await world({ closeout: async () => { throw new Error("pending"); } });
    await expect(w.handler.on(milestone("merged"))).rejects.toThrow("pending");
    for (const kind of ["plan_ready", "pr_ready"] as const) await w.handler.on(milestone(kind));
    expect(w.deliveries).toEqual([]);
  });

  it("goes only to the task's own thread, and nothing crosses companies: another company's task, a failing company rule and a member who is not served get nothing", async () => {
    const closeout = vi.fn(async () => undefined);
    const w = await world({ closeout });
    await w.handler.on(milestone("merged", {}, OTHER));
    const noThread = await world({ closeout });
    await noThread.store.put({ item: { ...workflowTaskKey(TASK), orgId: ORG, project: "web", title: "x", sessionId: "ses_other" } });
    await noThread.handler.on(milestone("merged"));
    const foreign = await world({ closeout, companyOf: async () => OTHER });
    await foreign.handler.on(milestone("merged"));
    const failing = await world({ closeout, companyOf: async () => { throw new Error("rule down"); } });
    await failing.handler.on(milestone("merged"));
    const left = await world({ closeout, isMember: async () => false });
    await left.handler.on(milestone("merged"));
    expect(closeout).not.toHaveBeenCalled();
  });
});

describe("a thread whose channel link is paused or removed is not reached", () => {
  const spaceRef = { channel: "examplechat", tenant: "team1", space: "room1" };
  const pause = async (w: Awaited<ReturnType<typeof world>>) => { await w.store.put({ item: { ...(await w.store.get(orgChannelBindingKey(ORG, spaceRef)))!, pausedAt: "2026-11-12T10:00:00.000Z", pausedReason: "became_shared" } }); };

  it("does nothing into a paused link, and says why only in the log; the control (a serving link) runs the cleanup", async () => {
    const closeout = vi.fn(async () => undefined);
    const logs: Array<[string, Record<string, unknown>]> = [];
    const control = await world({ closeout });
    await control.handler.on(milestone("merged"));
    expect(closeout).toHaveBeenCalledTimes(1);
    const w = await world({ closeout, log: (event, fields) => logs.push([event, fields]) });
    await pause(w);
    await w.handler.on(milestone("merged"));
    expect(closeout).toHaveBeenCalledTimes(1);
    expect(logs).toContainEqual(["channel_thread.link_held", { channel: "examplechat", reason: "paused" }]);
  });

  it("does nothing into a channel that is no longer linked", async () => {
    const closeout = vi.fn(async () => undefined);
    const logs: Array<[string, Record<string, unknown>]> = [];
    const w = await world({ closeout, log: (event, fields) => logs.push([event, fields]) });
    expect(await unbindChannelSpace(w.deps, spaceRef)).toBe(true);
    await w.handler.on(milestone("merged"));
    expect(closeout).not.toHaveBeenCalled();
    expect(logs).toContainEqual(["channel_thread.link_held", { channel: "examplechat", reason: "unlinked" }]);
  });

  it("a link that cannot be read throws, so the notice is tried again (never read as unlinked)", async () => {
    const w = await world({ closeout: async () => undefined });
    const get = w.store.get.bind(w.store);
    w.store.get = (async (key: { pk: string; sk: string }) => { if (key.pk === orgChannelBindingKey(ORG, spaceRef).pk) throw new Error("table unavailable"); return get(key); });
    await expect(w.handler.on(milestone("merged"))).rejects.toThrow("table unavailable");
    expect(w.deliveries).toEqual([]);
  });
});

describe("a message sent in the task's chat thread is told \"Seen\" once Rovara has read it", () => {
  const spaceRef = { channel: "examplechat", tenant: "team1", space: "room1" };
  const heard = { messageId: "msg_aaaaaaaaaaaaaaaaaaaa", channel: "slack", replyRef: "room1:1700000001.000001" };
  const noticeOf = (w: Awaited<ReturnType<typeof world>>, extra: Partial<Parameters<typeof messageSeenThreadNotice>[0]> = {}) => messageSeenThreadNotice({ store: w.store, registry: { get: (point: string, name: string) => (point === "channel" && name === "examplechat" ? w.adapter : undefined) } as never, now, ...extra });

  it("says Seen in the thread, once per message however many times the step tells it, and says nothing for a website message", async () => {
    const w = await world();
    const seen = noticeOf(w);
    await seen(TASK, [heard]);
    await seen(TASK, [heard]);
    await seen(TASK, [{ messageId: "msg_bbbbbbbbbbbbbbbbbbbb", channel: "web" }]);
    const sent = ofType(w.deliveries, "progress") as Array<ChannelEvent & { data: { text: string } }>;
    expect(sent).toHaveLength(1);
    expect(sent[0]!.data.text).toBe(SEEN_THREAD_WORDS);
    // A second message is its own receipt.
    await seen(TASK, [{ ...heard, messageId: "msg_cccccccccccccccccccc" }]);
    expect(ofType(w.deliveries, "progress")).toHaveLength(2);
  });

  it("says nothing for a task with no thread, an unknown task, a paused or removed link, or a company or person that is not served", async () => {
    const w = await world();
    const seen = noticeOf(w);
    await seen("11111111-1111-4111-8111-111111111111", [heard]);
    await w.store.put({ item: { ...(await w.store.get(orgChannelBindingKey(ORG, spaceRef)))!, pausedAt: "2026-11-12T10:00:00.000Z", pausedReason: "became_shared" } });
    await seen(TASK, [heard]);
    expect(w.deliveries).toEqual([]);
    const gone = await world();
    await unbindChannelSpace(gone.deps, spaceRef);
    await noticeOf(gone)(TASK, [heard]);
    expect(gone.deliveries).toEqual([]);
    const other = await world();
    await noticeOf(other, { companyOf: async () => OTHER })(TASK, [heard]);
    expect(other.deliveries).toEqual([]);
    const notMember = await world();
    await noticeOf(notMember, { isMember: async () => false })(TASK, [heard]);
    expect(notMember.deliveries).toEqual([]);
  });

  it("never carries the message's words, and a failed delivery is sent again, not lost", async () => {
    const w = await world();
    expect(SEEN_THREAD_WORDS).not.toMatch(/[$<@]|\d/u);
    let fail = true;
    const realDeliver = w.adapter.deliver.bind(w.adapter);
    w.adapter.deliver = async (event) => { if (fail) throw new Error("chat down"); await realDeliver(event); };
    const seen = noticeOf(w);
    await expect(seen(TASK, [heard])).rejects.toThrow("chat down");
    fail = false;
    await seen(TASK, [heard]);
    expect(w.adapter.delivered.filter((event) => event.type === "progress").map((event) => (event as { data: { text: string } }).data.text)).toEqual([SEEN_THREAD_WORDS]);
  });
});

describe("a message sent from Slack is marked Seen with an eyes reaction, and told in the thread only where the reaction is not possible", () => {
  const spaceRef = { channel: "examplechat", tenant: "team1", space: "room1" };
  const channelNote = { messageId: "msg_aaaaaaaaaaaaaaaaaaaa", channel: "slack", replyRef: "T0AAAAAAA:C0SHARED00:1700000001.000001" };
  const directNote = { messageId: "msg_dddddddddddddddddddd", channel: "slack", replyRef: "T0AAAAAAA:D0DIRECT00:1700000002.000002" };
  const seenWith = (w: Awaited<ReturnType<typeof world>>, react: SeenReaction | undefined) => messageSeenThreadNotice({ store: w.store, registry: { get: (point: string, name: string) => (point === "channel" && name === "examplechat" ? w.adapter : undefined) } as never, now, ...(react === undefined ? {} : { react }) });
  const lines = (w: Awaited<ReturnType<typeof world>>) => ofType(w.deliveries, "progress");

  it("adds the eyes reaction to the very message (its workspace, channel and time), once however many times the step tells it, and says nothing in the thread", async () => {
    const w = await world();
    const react = vi.fn<SeenReaction>(async () => "added");
    const seen = seenWith(w, react);
    await seen(TASK, [channelNote]);
    await seen(TASK, [channelNote]);
    expect(react).toHaveBeenCalledOnce();
    expect(react).toHaveBeenCalledWith(ORG, { tenant: "T0AAAAAAA", space: "C0SHARED00", messageId: "1700000001.000001", name: SEEN_REACTION_NAME });
    expect(SEEN_REACTION_NAME).toBe("eyes");
    expect(lines(w)).toEqual([]);
  });

  it("falls back to the thread line when the chat says the reaction is not permitted (a workspace that has not approved the newer scopes), once per message", async () => {
    const w = await world();
    const react = vi.fn<SeenReaction>(async () => "unavailable");
    const seen = seenWith(w, react);
    await seen(TASK, [channelNote]);
    await seen(TASK, [channelNote]);
    expect(lines(w)).toHaveLength(1);
    expect((lines(w)[0] as { data: { text: string } }).data.text).toBe(SEEN_THREAD_WORDS);
  });

  it("says the thread line, as before, for a host with no reaction and for a note whose reference names no Slack message", async () => {
    const w = await world();
    await seenWith(w, undefined)(TASK, [channelNote]);
    expect(lines(w)).toHaveLength(1);
    const odd = await world();
    const react = vi.fn<SeenReaction>(async () => "added");
    await seenWith(odd, react)(TASK, [{ messageId: "msg_eeeeeeeeeeeeeeeeeeee", channel: "slack", replyRef: "room1:1700000001.000001" }, { messageId: "msg_ffffffffffffffffffff", channel: "slack" }]);
    expect(react).not.toHaveBeenCalled();
    expect(lines(odd)).toHaveLength(2);
  });

  it("reacts to a message sent in a direct message, and when that is not possible says nothing in a channel thread", async () => {
    const w = await world();
    const react = vi.fn<SeenReaction>(async () => "added");
    await seenWith(w, react)(TASK, [directNote]);
    expect(react).toHaveBeenCalledWith(ORG, expect.objectContaining({ space: "D0DIRECT00", messageId: "1700000002.000002" }));
    const refused = await world();
    await seenWith(refused, async () => "unavailable")(TASK, [directNote]);
    expect(lines(refused)).toEqual([]);
  });

  it("reacts to nothing that did not come from Slack, and nothing in a thread that is paused", async () => {
    const w = await world();
    const react = vi.fn<SeenReaction>(async () => "added");
    await seenWith(w, react)(TASK, [{ messageId: "msg_bbbbbbbbbbbbbbbbbbbb", channel: "web", replyRef: channelNote.replyRef }]);
    expect(react).not.toHaveBeenCalled();
    await w.store.put({ item: { ...(await w.store.get(orgChannelBindingKey(ORG, spaceRef)))!, pausedAt: "2026-11-12T10:00:00.000Z", pausedReason: "became_shared" } });
    await seenWith(w, react)(TASK, [channelNote]);
    expect(react).not.toHaveBeenCalled();
  });

  it("tells the message again after a failed reaction (it is not lost, and no thread line is said in its place)", async () => {
    const w = await world();
    let fail = true;
    const react = vi.fn<SeenReaction>(async () => { if (fail) throw new Error("slack down"); return "added"; });
    const seen = seenWith(w, react);
    await expect(seen(TASK, [channelNote])).rejects.toThrow("slack down");
    expect(lines(w)).toEqual([]);
    fail = false;
    await seen(TASK, [channelNote]);
    expect(react).toHaveBeenCalledTimes(2);
    expect(lines(w)).toEqual([]);
  });
});


// UX lane I (1211): the Slack side of the one plan.

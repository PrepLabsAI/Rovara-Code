// Lane L6b: notifications, channel only. A session that moves into a state someone must act on is queued for them; the sweep batches what is pending into one event per target and sends it through the
// channel adapters the registry holds. The adapters here are fakes; no provider is named.
 
import { describe, expect, it } from "vitest";
import type { ConversationRef, OrgId } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createAdapterRegistry } from "../../packages/broker/src/ports/adapter-registry.js";
import { FakeChannelAdapter } from "../../packages/broker/src/ports/fake-channel-adapter.js";
import { queueAttention } from "../support/queue-attention.js";
import { TEST_COMPANY, testOwnerPrincipal } from "../support/test-owner.js";
import { createTaskSessionItems, developerIdOf, refreshSessionSummary, taskSessionId, type SessionTaskFacts, type SummaryDependencies } from "../../packages/broker/src/core/sessions/index.js";
import { writeNotifyPrefs } from "../../packages/broker/src/core/notify/index.js";
import { ATTENTION_TARGET_TRIES_MAX, attentionText, batchEventId, drainWebSink, writeQueuedRows, PENDING_PK } from "../../packages/broker/src/core/notifier/index.js";

const ORG = TEST_COMPANY as OrgId;
const OWNER = testOwnerPrincipal();
const OWNER_ID = developerIdOf(OWNER);
const TASK = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
const SESSION = taskSessionId(TASK);
const T0 = "2026-11-09T10:00:00.000Z";
const clock = { ms: Date.parse("2026-11-09T10:05:00.000Z") };
const CONVERSATION: ConversationRef = { channel: "examplechat", tenant: "team1", space: "room1", thread: "main" };
const OTHER_CONVERSATION: ConversationRef = { channel: "otherchat", tenant: "team1", space: "room1", thread: "main" };

async function world() {
  const store = new MemoryDocumentStore();
  const state = { facts: { companyId: ORG, taskId: TASK, project: "web", ownerDeveloperId: OWNER_ID, runStatus: "RUNNING", workflow: { stage: "IMPLEMENT", state: "RUNNING" }, step: "Coding", updatedAt: T0 } as SessionTaskFacts };
  const logs: Array<Record<string, unknown>> = [];
  const deps: SummaryDependencies = {
    store, facts: { read: async () => state.facts }, cost: { costUsd: async () => 0 }, now: () => new Date(clock.ms), log: () => undefined,
    onChange: [async (change) => { await queueAttention({ store, now: () => new Date(clock.ms), log: (entry) => logs.push(entry) }, change); }],
  };
  await store.transact(createTaskSessionItems({ orgId: ORG, sessionId: SESSION, taskId: TASK, project: "web", agent: { agentId: "rovara-code", name: "Rovara Code", version: 1 }, title: "Add retry", owner: OWNER, origin: "app", payer: { kind: "member", developerId: OWNER_ID } as never, now: T0 }));
  const registry = createAdapterRegistry();
  const adapter = new FakeChannelAdapter();
  registry.register("channel", "examplechat", adapter);
  const pending = async () => (await store.query({ pk: PENDING_PK })).items;
  const move = async (facts: Partial<SessionTaskFacts>, onChange?: SummaryDependencies["onChange"]) => { state.facts = { ...state.facts, ...facts }; clock.ms += 1_000; return refreshSessionSummary(onChange === undefined ? deps : { ...deps, onChange }, ORG, SESSION); };
  const deliver = (overrides: Record<string, unknown> = {}) => drainWebSink({ store, registry, now: () => clock.ms, log: () => undefined, link: (session) => `https://example.test/sessions/${session.sessionId}`, ...overrides });
  const prefs = (targets: unknown[], muted = false) => writeNotifyPrefs({ store, now: () => new Date(clock.ms) }, ORG, OWNER_ID, { targets, muted });
  return { store, state, deps, registry, adapter, pending, move, deliver, prefs, logs };
}

const target = (conversation = CONVERSATION) => ({ channel: conversation.channel, conversation });

async function needsYou() {
  const w = await world();
  await w.move({});
  await w.move({ workflow: { stage: "IMPLEMENT", state: "RUNNING" } });
  await w.move({ workflow: { stage: "PLAN_REVIEW", state: "WAITING" } });
  return w;
}

describe("delivering", () => {

  it("gives up on a target that keeps failing", async () => {
    const w = await needsYou();
    const dead = new FakeChannelAdapter();
    dead.deliver = async () => { throw new Error("down"); };
    w.registry.register("channel", "otherchat", dead);
    await w.prefs([target(OTHER_CONVERSATION)]);
    let gaveUp = 0;
    for (let attempt = 0; attempt < ATTENTION_TARGET_TRIES_MAX + 2; attempt += 1) {
      clock.ms += 3 * 60 * 60_000;
      gaveUp += (await w.deliver()).gaveUp;
    }
    expect(gaveUp).toBe(1);
    expect(await w.pending()).toHaveLength(0);
  });

  it("sends to no chat when the host cannot say whose tenant a target is (companyOf throws)", async () => {
    const w = await needsYou();
    await w.prefs([target()]);
    expect(await w.deliver({ companyOf: () => { throw new Error("tenant map down"); } })).toMatchObject({ sent: 0, unreachable: 1 });
    expect(w.adapter.delivered).toEqual([]);
  });

  it("the event id belongs to the batch: the same rows to the same target give the same id", () => {
    const rows = [{ sk: "a", at: "t1" }, { sk: "b", at: "t2" }];
    expect(batchEventId("o", "p", "x", rows)).toBe(batchEventId("o", "p", "x", [...rows].reverse()));
    expect(batchEventId("o", "p", "x", rows)).not.toBe(batchEventId("o", "p", "y", rows));
    expect(batchEventId("o", "p", "x", rows)).not.toBe(batchEventId("o", "p", "x", rows.slice(1)));
    expect(batchEventId("o", "p", "x", rows)).toMatch(/^evt_[A-Za-z0-9_-]{32}$/u);
  });

  it("the text is cut to the channel's limit and counts the tasks it does not list", () => {
    const line = { title: "T".repeat(90), status: "Needs you", kind: "needs_you" as const };
    const text = attentionText(Array.from({ length: 10 }, () => line), 4, 600);
    expect([...text].length).toBeLessThanOrEqual(600);
    expect(attentionText([line], 0, 4000)).toContain("A task needs your attention");
    expect(attentionText([line, line], 3, 4000)).toContain("and 3 more");
  });
});

describe("followers and the footer", () => {
  const FOLLOWER = "f".repeat(64);

  it("tells a follower only where they chose, and only when they may still read the session", async () => {
    const failed = await world();
    await failed.move({});
    await failed.move({ workflow: undefined, runStatus: "FAILED", failureCategory: "timed_out" });
    // The notifier's web sink wrote this row for the follower (`web-notices-1211.test.ts`).
    await writeQueuedRows({ store: failed.store }, { orgId: ORG, sessionId: SESSION, at: new Date(clock.ms).toISOString() }, "failed", [FOLLOWER], clock.ms);
    await writeNotifyPrefs({ store: failed.store, now: () => new Date(clock.ms) }, ORG, FOLLOWER, { targets: [target()] });
    await failed.prefs([target(OTHER_CONVERSATION)]).catch(() => undefined);
    const outcome = await failed.deliver({ access: async (_org: OrgId, person: string) => (person === FOLLOWER ? { owner: false } : undefined) });
    expect(outcome).toMatchObject({ people: 1, sent: 1 });
    expect(failed.adapter.delivered).toHaveLength(1);
  });

  it("adds the footer after the list and keeps it whole when the text is cut", async () => {
    const w = await needsYou();
    await w.prefs([target()]);
    await w.deliver({ footer: "Open it with `rovara open`." });
    expect((w.adapter.delivered[0]!.data as { text: string }).text.endsWith("\nOpen it with `rovara open`.")).toBe(true);
    const line = { title: "x".repeat(300), status: "Needs you", kind: "needs_you" as const };
    const cut = attentionText([line], 0, 200, "Open it with `rovara open`.");
    expect([...cut].length).toBeLessThanOrEqual(200);
    expect(cut.endsWith("Open it with `rovara open`.")).toBe(true);
  });

  it("logs how many places were left out when a person has more than the cap, and still tells the first ones", async () => {
    const w = await needsYou();
    await w.prefs([target(), target(OTHER_CONVERSATION)]);
    w.registry.register("channel", "otherchat", new FakeChannelAdapter());
    const logs: Array<Record<string, unknown>> = [];
    await w.deliver({ maxTargets: 1, log: (entry: Record<string, unknown>) => logs.push(entry) });
    expect(logs).toContainEqual({ event: "attention.targets_truncated", dropped: 1 });
    expect(w.adapter.delivered).toHaveLength(1);
  });
});

describe("a stale needs-you (beta 1208): the task is read again right before it is told", () => {
  it("drops a needs-you row whose task moved on (plan approved) while the cached summary still says it waits, and tells it when the task still waits", async () => {
    const asked: string[] = [];
    // The summary says the plan waits (it lags the task); the task itself says the build is running: nothing is sent, the row goes.
    const moved = await needsYou();
    await moved.prefs([target()]);
    await moved.deliver({ taskMoved: async (session: { sessionId: string }, kind: string) => { asked.push(session.sessionId + ":" + kind); return true; } });
    expect(asked).toEqual([SESSION + ":needs_you"]);
    expect(moved.adapter.delivered).toHaveLength(0);
    expect(await moved.pending()).toHaveLength(0);
    // The task still waits: told as before.
    const waiting = await needsYou();
    await waiting.prefs([target()]);
    await waiting.deliver({ taskMoved: async () => false });
    expect(waiting.adapter.delivered).toHaveLength(1);
    // A check that fails does not hold a real wait back.
    const failing = await needsYou();
    await failing.prefs([target()]);
    await failing.deliver({ taskMoved: async () => { throw new Error("store down"); } });
    expect(failing.adapter.delivered).toHaveLength(1);
  });

  it("taskMovedOn reads the task itself: a plan approved (the build running) has moved on, a plan still waiting has not, and a task it cannot read is judged by the summary", async () => {
    const { taskMovedOn } = await import("../../packages/broker/src/core/channel/thread-notices.js");
    const { taskKey } = await import("../../packages/broker/src/core/task-flow/keys.js");
    const store = new MemoryDocumentStore();
    const session = { orgId: ORG, sessionId: SESSION, subject: { kind: "task", taskId: TASK } } as never;
    const put = async (workflow: unknown) => { await store.put({ item: { ...taskKey(TASK), entityType: "DEVELOPER_TASK", companyId: ORG, orgId: ORG, taskId: TASK, workflow } as never }); };
    const moved = taskMovedOn({ store });
    expect(await moved(session, "needs_you")).toBe(false);
    await put({ stage: "PLAN_REVIEW", state: "WAITING" });
    expect(await moved(session, "needs_you")).toBe(false);
    await put({ stage: "IMPLEMENT", state: "RUNNING" });
    expect(await moved(session, "needs_you")).toBe(true);
    await put({ stage: "IMPLEMENT", state: "BLOCKED" });
    expect(await moved(session, "needs_you")).toBe(false);
    await put({ stage: "WAIT_FOR_MERGE", state: "WAITING" });
    expect(await moved(session, "ready")).toBe(false);
    await put({ stage: "IMPLEMENT", state: "RUNNING" });
    expect(await moved(session, "ready")).toBe(true);
    expect(await moved(session, "failed")).toBe(false);
  });

  it("taskMovedOn follows the status model for needs-you and ready on every stage and state, and reads nothing for a kind it never drops", async () => {
    const { taskMovedOn } = await import("../../packages/broker/src/core/channel/thread-notices.js");
    const { statusOfTask } = await import("../../packages/broker/src/core/task-view/status.js");
    const { taskKey } = await import("../../packages/broker/src/core/task-flow/keys.js");
    const store = new MemoryDocumentStore();
    let reads = 0;
    const counting = { get: async (key: Parameters<typeof store.get>[0]) => { reads += 1; return store.get(key); } };
    const session = { orgId: ORG, sessionId: SESSION, subject: { kind: "task", taskId: TASK } } as never;
    const moved = taskMovedOn({ store: counting });
    for (const stage of ["UNDERSTAND", "PLAN", "PLAN_CRITIQUE", "PLAN_REVIEW", "IMPLEMENT", "VERIFY", "REVIEW", "PULL_REQUEST", "WAIT_FOR_MERGE", "MERGED", "CLOSED"]) {
      for (const state of ["READY", "RUNNING", "WAITING", "BLOCKED", "COMPLETE"]) {
        await store.put({ item: { ...taskKey(TASK), entityType: "DEVELOPER_TASK", companyId: ORG, orgId: ORG, taskId: TASK, workflow: { stage, state } } });
        const now = statusOfTask({ workflow: { stage, state } }, "running").state;
        // Batch RR: a task that waits for its merge is current for a needs-you too (a pull request whose stored standing is not ready reads Needs you: "Review before merging").
        if (stage === "WAIT_FOR_MERGE" && state === "WAITING") {
          expect(await moved(session, "needs_you"), "needs_you " + stage + "/" + state).toBe(false);
          expect(await moved(session, "ready"), "ready " + stage + "/" + state).toBe(false);
          continue;
        }
        expect(await moved(session, "needs_you"), "needs_you " + stage + "/" + state).toBe(now !== "needs_you");
        // A merged task and a blocked merge wait are no longer "ready to merge" either; the merge wait that nobody is asked about is.
        expect(await moved(session, "ready"), "ready " + stage + "/" + state).toBe(now !== "ready_to_merge");
      }
    }
    reads = 0;
    for (const kind of ["failed", "paused", "done"] as const) expect(await moved(session, kind)).toBe(false);
    expect(reads).toBe(0);
    // A read that fails sends: a task that cannot be read is judged by the summary alone.
    const broken = taskMovedOn({ store: { get: async () => { throw new Error("store down"); } } });
    await expect(broken(session, "needs_you")).rejects.toThrow("store down");
  });

  it("workflowAsksPerson agrees with the status model on every stage and state", async () => {
    const { workflowAsksPerson, statusOfTask } = await import("../../packages/broker/src/core/task-view/status.js");
    for (const stage of ["UNDERSTAND", "PLAN", "PLAN_CRITIQUE", "PLAN_REVIEW", "IMPLEMENT", "VERIFY", "REVIEW", "PULL_REQUEST", "WAIT_FOR_MERGE"]) {
      for (const state of ["RUNNING", "WAITING", "BLOCKED", "COMPLETE"]) {
        expect(workflowAsksPerson({ stage, state }), stage + "/" + state).toBe(statusOfTask({ workflow: { stage, state } }, "running").state === "needs_you");
        // The status model now takes this rule from `workflowAsksPerson`, so the two cannot disagree; what is asked is pinned by hand: a block, a plan to approve, questions to answer, and nothing else.
        expect(workflowAsksPerson({ stage, state }), "pinned " + stage + "/" + state).toBe(state === "BLOCKED" || (state === "WAITING" && (stage === "PLAN_REVIEW" || stage === "UNDERSTAND")));
      }
    }
  });
});

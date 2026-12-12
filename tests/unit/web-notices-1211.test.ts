// ONE-PLAN 1210 (PLAN.md 5.6, C.11), the web sink of the one notifier: one change of a task tells each person who follows it, once, in their inbox and (through the delivery) in the chat or email they chose. Who follows is read now, so a
// person who was removed hears nothing; a redeploy tells nothing twice; the admins of a plan that waits on one are told; the reminder to the admins and an admin's stop are told once from what is kept on the task.
import { describe, expect, it } from "vitest";
import type { ConversationRef, OrgId, TaskView } from "@agentx/contracts";
import { agentSessionKey } from "@agentx/contracts";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { createAdapterRegistry } from "../../packages/broker/src/ports/adapter-registry.js";
import { FakeChannelAdapter } from "../../packages/broker/src/ports/fake-channel-adapter.js";
import { TEST_COMPANY, testOwnerPrincipal } from "../support/test-owner.js";
import { createTaskSessionItems, developerIdOf, refreshSessionSummary, taskSessionId, type SessionTaskFacts, type SummaryDependencies } from "../../packages/broker/src/core/sessions/index.js";
import { inboxPartition, writeNotifyPrefs } from "../../packages/broker/src/core/notify/index.js";
import { drainWebSink, PENDING_PK } from "../../packages/broker/src/core/notifier/index.js";
import { createNotifier, documentSeenStore, followersOf, webPeopleOf, webSink, type PeopleOf, type Sink, type WebNote } from "../../packages/broker/src/core/notifier/index.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";

const ORG = TEST_COMPANY as OrgId;
const OWNER = testOwnerPrincipal();
const OWNER_ID = developerIdOf(OWNER);
const [COOWNER, FOLLOWER, ADMIN] = ["c", "f", "a"].map((letter) => letter.repeat(64)) as [string, string, string];
const TASK = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
const SESSION = taskSessionId(TASK);
const T0 = "2026-12-10T20:00:00.000Z";
const NOW = Date.parse("2026-12-10T20:05:00.000Z");
const CONVERSATION: ConversationRef = { channel: "examplechat", tenant: "team1", space: "room1", thread: "main" };

const view = (over: Partial<TaskView>): TaskView => ({
  id: TASK, version: 1, project: { id: "p_1", name: "Orders web" }, source: { kind: "web", requestedBy: { id: "u_1", name: "Dana" } }, asked: "add a CSV export button", title: "Add CSV export", stage: "build", status: "working",
  headline: "Working on it.", move: { who: "rovara" }, secondary: [], proof: { level: "not_proven", requirements: [], checks: [], pictures: [], notChecked: [] }, cost: { spentUsd: 41, limitUsd: 90 }, prs: [], proofHere: "Proof here: tests.", updatedAt: T0, ...over,
});
const needsYou = view({ version: 2, status: "needs_you", headline: "The plan is ready for your approval.", move: { who: "you" }, wait: { code: "PLAN_APPROVAL" } });
const merged = view({ version: 9, stage: "done", status: "done", outcome: "merged", headline: "Merged: pull request #8.", move: { who: "nobody" } });
const waitingOnAdmin = view({ version: 2, status: "waiting", headline: "Waiting for a company admin to approve.", wait: { code: "PLAN_APPROVAL" }, adminWait: { words: "Waiting for a company admin.", admins: ["Ana Admin"] } });

async function world(options: { owners?: string[]; admins?: string[]; task?: Record<string, unknown>; notes?: WebNote[] } = {}) {
  const store = new MemoryDocumentStore();
  const state = { view: view({}), owners: options.owners ?? [COOWNER], notes: options.notes ?? [], facts: { companyId: ORG, taskId: TASK, project: "web", ownerDeveloperId: OWNER_ID, runStatus: "RUNNING", workflow: { stage: "IMPLEMENT", state: "RUNNING" }, step: "Coding", updatedAt: T0 } as SessionTaskFacts };
  await store.transact(createTaskSessionItems({ orgId: ORG, sessionId: SESSION, taskId: TASK, project: "web", agent: { agentId: "rovara-code", name: "Rovara Code", version: 1 }, title: "Add CSV export", owner: OWNER, origin: "app", payer: { kind: "member", developerId: OWNER_ID } as never, now: T0 }));
  await store.put({ item: { ...taskKey(TASK), entityType: "TASK", taskId: TASK, orgId: ORG, companyId: ORG, sessionId: SESSION, ...options.task } });
  await store.put({ item: { ...agentSessionKey(ORG, SESSION, "FOLLOWER#"), sk: `FOLLOWER#${FOLLOWER}` } });
  const summaries: SummaryDependencies = { store, facts: { read: async () => state.facts }, cost: { costUsd: async () => 0 }, now: () => new Date(NOW), log: () => undefined };
  const settle = async (facts: Partial<SessionTaskFacts>) => { state.facts = { ...state.facts, ...facts }; await refreshSessionSummary(summaries, ORG, SESSION); };
  await settle({});
  const sent: Array<{ person: string; role: string; why: string }> = [];
  const peopleOf: PeopleOf = async () => ({ owners: state.owners, commenters: [] });
  const web = webSink({ store, orgId: ORG, now: () => NOW, canNotify: () => true });
  const counting: Sink = { async send(binding, notice, meta) { await web.send(binding, notice, meta); if (binding.kind === "web") sent.push({ person: binding.personId, role: binding.role, why: notice.target === "web" ? notice.why : "" }); } };
  // A new notifier over the same store is a redeploy: nothing is kept in it.
  const notifier = () => createNotifier({
    viewOf: async () => state.view, notes: async () => state.notes,
    bindings: followersOf({ store, orgId: ORG, adapterFor: () => undefined, people: webPeopleOf({ store, orgId: ORG, peopleOf, admins: options.admins === undefined ? undefined : async () => options.admins!.map((noticeId) => ({ noticeId })) }) }),
    seen: documentSeenStore(store, () => NOW), sinks: { web: counting }, now: () => NOW, log: () => undefined,
  });
  const told = async () => [...new Set((await store.query({ pk: PENDING_PK })).items.map((row) => `${row["developerId"] as string}:${row["kind"] as string}`))].sort();
  const inbox = async (person: string) => (await store.query({ pk: inboxPartition(ORG, person) })).items.length;
  return { store, state, settle, sent, notifier, told, inbox };
}

describe("the web sink of the one notifier", () => {
  it("one change tells the owner and the co-owner once each, not the follower, with an inbox row and a pending row; a repeat and a redeploy tell nothing", async () => {
    const w = await world();
    await w.settle({ workflow: { stage: "PLAN_REVIEW", state: "WAITING" } });
    w.state.view = needsYou;
    const first = await w.notifier().notify(TASK);
    expect(first).toEqual({ sent: 2, failed: 0, skipped: 0, owed: 0, dropped: 0 });
    expect(w.sent.map((entry) => `${entry.person}:${entry.role}:${entry.why}`).sort()).toEqual([`${COOWNER}:owner:loud`, `${OWNER_ID}:owner:loud`].sort());
    expect(await w.told()).toEqual([`${COOWNER}:needs_you`, `${OWNER_ID}:needs_you`].sort());
    expect(await w.inbox(OWNER_ID)).toBe(1);
    expect(await w.inbox(COOWNER)).toBe(1);
    expect(await w.inbox(FOLLOWER)).toBe(0);
    expect(await w.notifier().notify(TASK)).toMatchObject({ sent: 0, failed: 0 });
    expect(await w.notifier().notify(TASK)).toMatchObject({ sent: 0, failed: 0 });
    expect(w.sent).toHaveLength(2);
  });

  it("the delivery tells the owner in the chat they chose, in plain words with no dollar figure", async () => {
    const w = await world();
    await w.settle({ workflow: { stage: "PLAN_REVIEW", state: "WAITING" } });
    w.state.view = needsYou;
    await w.notifier().notify(TASK);
    const registry = createAdapterRegistry();
    const adapter = new FakeChannelAdapter();
    registry.register("channel", "examplechat", adapter);
    await writeNotifyPrefs({ store: w.store, now: () => new Date(NOW) }, ORG, OWNER_ID, { targets: [{ channel: CONVERSATION.channel, conversation: CONVERSATION }], muted: false });
    expect(await drainWebSink({ store: w.store, registry, now: () => NOW + 3_600_000, log: () => undefined, link: (session) => `https://example.test/sessions/${session.sessionId}` })).toMatchObject({ sent: 1 });
    expect(JSON.stringify(adapter.delivered)).not.toMatch(/\$\s?\d|\b41\b|\b90\b/u);
  });

  it("the end of a task tells the owner (merged), the co-owner and the follower once; a co-owner removed meanwhile hears nothing", async () => {
    const w = await world();
    await w.settle({ workflow: { stage: "PLAN_REVIEW", state: "WAITING" } });
    w.state.view = needsYou;
    await w.notifier().notify(TASK);
    w.sent.length = 0;
    w.state.owners = [];
    await w.settle({ workflow: { stage: "MERGED", state: "COMPLETE" }, step: "Merged" });
    w.state.view = merged;
    await w.notifier().notify(TASK);
    await w.notifier().notify(TASK);
    expect(w.sent.map((entry) => `${entry.person}:${entry.role}`).sort()).toEqual([`${FOLLOWER}:follower`, `${OWNER_ID}:owner`].sort());
    expect(w.sent.some((entry) => entry.person === COOWNER)).toBe(false);
  });

  it("a plan that waits at the spending rule tells the company's admins it needs them, and the owner nothing more", async () => {
    const w = await world({ admins: [ADMIN], owners: [], task: { workflow: { stage: "PLAN_REVIEW", state: "WAITING" }, runEstimate: { lowUsd: 1, highUsd: 40 } } });
    await w.settle({ workflow: { stage: "PLAN_REVIEW", state: "WAITING" } });
    w.state.view = waitingOnAdmin;
    await w.notifier().notify(TASK);
    expect(w.sent.map((entry) => `${entry.person}:${entry.role}`)).toEqual([`${ADMIN}:admin`]);
    expect(await w.told()).toEqual([`${ADMIN}:needs_you`]);
    expect(await w.notifier().notify(TASK)).toMatchObject({ sent: 0 });
  });

  it("the reminder to the admins and an admin's stop are told once each from the note kept on the task, to the right role only", async () => {
    const reminder: WebNote = { id: "remind-r1", role: "admin", kind: "plan_admin_reminder", by: "Pat Asker" };
    const stop: WebNote = { id: "stop-1", role: "owner", kind: "stopped_by_admin", by: "Alex Admin" };
    const w = await world({ admins: [ADMIN], owners: [], notes: [reminder, stop], task: { workflow: { stage: "PLAN_REVIEW", state: "WAITING" }, runEstimate: { lowUsd: 1, highUsd: 40 } } });
    await w.settle({ workflow: { stage: "PLAN_REVIEW", state: "WAITING" } });
    w.state.view = waitingOnAdmin;
    await w.notifier().notify(TASK);
    await w.notifier().notify(TASK);
    expect(w.sent.filter((entry) => entry.why === "note").map((entry) => `${entry.person}:${entry.role}`).sort()).toEqual([`${ADMIN}:admin`, `${OWNER_ID}:owner`].sort());
    const rows = (await w.store.query({ pk: PENDING_PK })).items;
    expect(rows.find((row) => row["kind"] === "plan_admin_reminder")).toMatchObject({ developerId: ADMIN, remindedBy: "Pat Asker" });
    expect(rows.find((row) => row["kind"] === "stopped_by_admin")).toMatchObject({ developerId: OWNER_ID, stoppedBy: "Alex Admin" });
  });

  it("a plan that waits at the spending rule a second time (after a re-plan) tells the admins again, once", async () => {
    const w = await world({ admins: [ADMIN], owners: [], task: { workflow: { stage: "PLAN_REVIEW", state: "WAITING" }, runEstimate: { lowUsd: 1, highUsd: 40 } } });
    await w.settle({ workflow: { stage: "PLAN_REVIEW", state: "WAITING" } });
    w.state.view = waitingOnAdmin;
    await w.notifier().notify(TASK);
    await w.store.put({ item: { ...taskKey(TASK), entityType: "TASK", taskId: TASK, orgId: ORG, companyId: ORG, sessionId: SESSION, workflow: { stage: "PLAN", state: "RUNNING" }, runEstimate: { lowUsd: 1, highUsd: 40 } } });
    w.state.view = view({ version: 3, stage: "plan", headline: "Changing the plan." });
    await w.notifier().notify(TASK);
    await w.store.put({ item: { ...taskKey(TASK), entityType: "TASK", taskId: TASK, orgId: ORG, companyId: ORG, sessionId: SESSION, workflow: { stage: "PLAN_REVIEW", state: "WAITING" }, runEstimate: { lowUsd: 1, highUsd: 45 } } });
    w.state.view = { ...waitingOnAdmin, version: 4 };
    await w.notifier().notify(TASK);
    await w.notifier().notify(TASK);
    expect(w.sent.filter((entry) => entry.role === "admin" && entry.why === "loud")).toHaveLength(2);
  });

  it("a note kept on a task from before the rollout is not told again to a person first seen now; a fresh one is", async () => {
    const old: WebNote = { id: "stop-old", role: "owner", kind: "stopped_by_admin", by: "Alex Admin", at: "2026-12-09T08:00:00.000Z" };
    const w = await world({ owners: [], notes: [old] });
    await w.notifier().notify(TASK);
    expect(w.sent.filter((entry) => entry.why === "note")).toEqual([]);
    w.state.notes = [old, { id: "stop-new", role: "owner", kind: "stopped_by_admin", by: "Alex Admin", at: T0 }];
    await w.notifier().notify(TASK);
    expect(w.sent.filter((entry) => entry.why === "note").map((entry) => entry.person)).toEqual([OWNER_ID]);
  });

  it("a task that has been quiet is not announced to a person it was only just made known to", async () => {
    const w = await world();
    await w.settle({ workflow: { stage: "PLAN_REVIEW", state: "WAITING" } });
    w.state.view = { ...needsYou, updatedAt: "2026-12-09T08:00:00.000Z" };
    expect(await w.notifier().notify(TASK)).toMatchObject({ sent: 0 });
    expect(await w.told()).toEqual([]);
  });
});

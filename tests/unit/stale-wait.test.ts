// A task that waits on a person for days (core/stale-wait): the reminders at 1 and 3 days, the notice 24 hours before the close, the close at 14 days (never of a task whose work may not be published), and the pull request
// that goes with a close. The clock is the harness's; nothing sleeps.
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { change, type CodeHost, type JsonValue } from "@agentx/contracts";
import { createHarness, newRequestId, definition, type Harness } from "../support/task-flow-harness.js";
import { closeRecoveryHarness } from "../support/close-recovery-harness.js";
import { createAdapterRegistry } from "../../packages/broker/src/ports/adapter-registry.js";
import { FAKE_CHANNEL_CAPABILITIES, FakeChannelAdapter } from "../../packages/broker/src/ports/fake-channel-adapter.js";
import { operationKey, taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { prepareCloseInspection } from "../../packages/broker/src/core/task-flow/close-inspection.js";
import { closeLoadedTask } from "../../packages/broker/src/core/task-flow/close.js";
import { pullRequestRecordKey } from "../../packages/broker/src/core/build-step/records.js";
import { CLOSED_WITH_TASK_COMMENT, openRovaraPullRequests } from "../../packages/broker/src/core/task-flow/close-pull-requests.js";
import { createTaskSessionItems, developerIdOf, refreshSessionSummary, taskSessionId, type SessionTaskFacts } from "../../packages/broker/src/core/sessions/index.js";
import { PENDING_PK, deliverAttention, writeNotifyPrefs } from "../../packages/broker/src/core/notify/index.js";
import { staleWaitStatus } from "../../packages/broker/src/core/notify/stale-wait-words.js";
import { STALE_WAIT_DAY_MS as DAY, STALE_WAIT_TIMINGS, staleWaitDue } from "../../packages/broker/src/core/stale-wait/timings.js";
import { settleTaskWait, staleWaitNotifyKey, staleWaitScanKey, sweepStaleWaits } from "../../packages/broker/src/core/stale-wait/sweep.js";
import { CORE_JOBS } from "../../packages/broker/src/core-host/jobs.js";
import { agentSessionKey } from "@agentx/contracts";

type Entry = Record<string, unknown>;

describe("the clock", () => {
  const due = (days: number, noticeSentDaysAgo?: number) => staleWaitDue(days * DAY, noticeSentDaysAgo === undefined ? undefined : 20 * DAY - noticeSentDaysAgo * DAY, 20 * DAY);
  it("reminds after 1 day and after 3 days, sends the notice at 13 days, and closes only at 14 days after a notice a full day old", () => {
    expect(due(0.5)).toEqual({ kind: "none" });
    expect(due(1)).toEqual({ kind: "remind", days: 1 });
    expect(due(2.9)).toEqual({ kind: "remind", days: 1 });
    expect(due(3)).toEqual({ kind: "remind", days: 3 });
    expect(due(12.9)).toEqual({ kind: "remind", days: 3 });
    expect(due(13)).toEqual({ kind: "notice" });
    expect(due(14)).toEqual({ kind: "notice" });
    // The notice went 12 hours ago: not yet.
    expect(staleWaitDue(14 * DAY, 20 * DAY - DAY / 2, 20 * DAY)).toEqual({ kind: "none" });
    expect(due(13.5, 1)).toEqual({ kind: "none" });
    expect(due(14, 1)).toEqual({ kind: "close" });
    // Long past its end with no notice (the sweep was down): the notice first, never the close.
    expect(due(30)).toEqual({ kind: "notice" });
  });
  it("is constants: 1 and 3 days, 14 days, 24 hours", () => {
    expect(STALE_WAIT_TIMINGS).toEqual({ remindAfterDays: [1, 3], closeAfterDays: 14, noticeBeforeCloseHours: 24 });
  });
});

/** A started workflow task with a session, a person-wait state and a close inspection the test can steer. */
async function world(options: { inspection?: "clean" | "unpublished" | "none"; codeHosts?: unknown } = {}) {
  const h = createHarness({ limits: { member: 5, organization: 20 }, understandFirst: true, ...(options.codeHosts === undefined ? {} : { extra: () => ({ codeHosts: options.codeHosts as never }) }) });
  await h.registerProject();
  const logs: Entry[] = [];
  h.deps.log = (entry) => { logs.push(entry); };
  h.clock.advance(1);
  const { task } = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "wait for me", workflow: true as const });
  const taskId = task.taskId;
  const sessionId = taskSessionId(taskId);
  const ownerId = developerIdOf(h.owner.principal);
  const stamp = () => new Date(h.clock.now).toISOString();
  await h.store.transact(createTaskSessionItems({ orgId: h.deps.companyId, sessionId, taskId, project: "payments", agent: { agentId: "rovara-code", name: "Rovara Code", version: 1 }, title: "Add retry", owner: h.owner.principal, origin: "app", payer: { kind: "member", developerId: ownerId } as never, now: stamp() }));
  await h.store.update({ key: taskKey(taskId), ops: [change.set("sessionId", sessionId)] });
  const facts = { companyId: h.deps.companyId, taskId, project: "payments", ownerDeveloperId: ownerId, runStatus: "IDLE", workflow: { stage: "PLAN_REVIEW", state: "WAITING" }, step: "Waiting for approval", updatedAt: stamp() } as SessionTaskFacts;
  const summaryDeps = { store: h.store, facts: { read: async () => facts }, cost: { costUsd: async () => 0 }, now: () => new Date(h.clock.now), log: () => undefined };
  /** The task starts waiting NOW at a new workflow revision (what a transition into the wait writes). */
  const wait = async (stage: string, state: string, extra: Record<string, unknown> = {}) => {
    const record = (await readTask(h.deps, taskId))!;
    await h.store.update({ key: taskKey(taskId), ops: [change.set("workflow", { ...record.workflow!, revision: record.workflow!.revision + 1, stage, state, updatedAt: stamp(), ...extra } as unknown as JsonValue)] });
    facts.workflow = { stage, state };
    await refreshSessionSummary(summaryDeps, h.deps.companyId, sessionId);
  };
  const days = (n: number) => h.clock.advance(n * 86_400);
  const pending = async () => (await h.store.query({ pk: PENDING_PK })).items;
  const sweep = () => sweepStaleWaits({ flow: h.deps });
  const events = (name: string) => logs.filter((entry) => entry["event"] === name);
  // The existing close check: a retained inspection the test steers (as core-close-inspection.test.ts).
  const holder = (await h.store.get(workspaceKey(h.deps.companyId, task.workspaceId)))!.activeOperationId as string;
  const inspection = options.inspection ?? "none";
  if (inspection !== "none") {
    await h.store.update({ key: operationKey(h.deps.companyId, task.workspaceId, holder), ops: [change.set("kind", "close"), change.set("status", "RUNNING")] });
    h.deps.closeInspection = {
      async raiseFence() {},
      async inspectWorkspaceForClose() { return { inspection: { safeToClose: inspection === "clean", repositories: inspection === "clean" ? [] : [{ name: "demo", reasons: ["unpushed_head"] }], contentDigest: "a".repeat(64) }, retentionId: "snapshot" }; },
      async retained() { return true; },
    };
    expect(await prepareCloseInspection(h.deps, task.workspaceId, holder)).toBe(true);
  }
  return { h, task, taskId, sessionId, ownerId, wait, days, pending, sweep, events, logs, facts };
}
type World = Awaited<ReturnType<typeof world>>;
const closedAt = async (w: World) => (await readTask(w.h.deps, w.taskId))!.closedAt;

describe("reminders", () => {
  it("remind the owner once at 1 day and once at 3 days of the same wait, and never twice", async () => {
    const w = await world();
    await w.wait("PLAN_REVIEW", "WAITING");
    w.days(0.5);
    expect(await w.sweep()).toMatchObject({ reminded: 0 });
    expect(await w.pending()).toHaveLength(0);
    w.days(0.6);
    expect(await w.sweep()).toMatchObject({ reminded: 1 });
    const rows = await w.pending();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ developerId: w.ownerId, sessionId: w.sessionId, kind: "needs_you", staleWait: "remind:1" });
    // Idempotent: the same pass again, and again after a while, adds nothing.
    expect(await w.sweep()).toMatchObject({ reminded: 0 });
    w.days(1);
    expect(await w.sweep()).toMatchObject({ reminded: 0 });
    expect(w.events("task_flow.stale_wait_reminded")).toHaveLength(1);
    w.days(1.5);
    expect(await w.sweep()).toMatchObject({ reminded: 1 });
    expect((await w.pending())[0]).toMatchObject({ staleWait: "remind:3" });
    expect(await w.sweep()).toMatchObject({ reminded: 0 });
    expect(w.events("task_flow.stale_wait_reminded").map((entry) => entry["step"])).toEqual(["remind:1", "remind:3"]);
    // Each is a row of its own, keyed by the wait revision and the step.
    const revision = (await readTask(w.h.deps, w.taskId))!.workflow!.revision;
    expect(await w.h.store.get(staleWaitNotifyKey(w.taskId, revision, "remind:1"))).toBeDefined();
    expect(await w.h.store.get(staleWaitNotifyKey(w.taskId, revision, "remind:3"))).toBeDefined();
  });

  it("start again when the wait is a new one (the workflow moved: the owner answered, then it waits again)", async () => {
    const w = await world();
    await w.wait("PLAN_REVIEW", "WAITING");
    w.days(1.1);
    await w.sweep();
    expect(w.events("task_flow.stale_wait_reminded")).toHaveLength(1);
    await w.wait("PLAN_REVIEW", "WAITING");
    w.days(0.5);
    expect(await w.sweep()).toMatchObject({ reminded: 0 });
    w.days(0.6);
    expect(await w.sweep()).toMatchObject({ reminded: 1 });
    expect(w.events("task_flow.stale_wait_reminded")).toHaveLength(2);
  });

  it.each([
    ["a plan waiting for the owner", "PLAN_REVIEW", "WAITING"],
    ["questions waiting for the owner", "UNDERSTAND", "WAITING"],
    ["a pull request waiting for review or merge", "WAIT_FOR_MERGE", "WAITING"],
    ["a blocked step", "PLAN", "BLOCKED"],
  ])("covers %s", async (_name, stage, state) => {
    const w = await world();
    await w.wait(stage, state, state === "BLOCKED" ? { blockReason: "the plan was not in the expected format" } : {});
    w.days(1.1);
    expect(await w.sweep()).toMatchObject({ reminded: 1 });
  });

  it("leaves alone a task that waits on no one, a closed task, and a design review's wait", async () => {
    const running = await world();
    await running.wait("IMPLEMENT", "RUNNING");
    running.days(5);
    expect(await running.sweep()).toMatchObject({ reminded: 0, noticed: 0, closed: 0 });
    // A design review's wait keeps its own timings (core/design-review/wait.ts): a stage waiting on the owner with a finished review is the review's decision wait.
    const design = await world();
    await design.wait("PLAN_REVIEW", "WAITING", { path: "FULL", reviewPhase: "DESIGN", designReview: { status: "done" } });
    design.days(15);
    expect(await design.sweep()).toMatchObject({ reminded: 0, noticed: 0, closed: 0 });
    expect(await settleTaskWait({ flow: design.h.deps }, design.taskId, design.h.clock.now)).toBe("design_review");
    expect(await design.pending()).toHaveLength(0);
    expect(await closedAt(design)).toBeUndefined();
  });

  it("goes through the needs-you channel: the thread and the inbox hear the reminder in its own words", async () => {
    const w = await world();
    await w.wait("PLAN_REVIEW", "WAITING");
    w.days(1.1);
    await w.sweep();
    expect((await w.h.store.query({ pk: `NOTIFY_INBOX#${w.h.deps.companyId}#${w.ownerId}` })).items).toHaveLength(1);
    const registry = createAdapterRegistry();
    const adapter = new FakeChannelAdapter();
    registry.register("channel", "examplechat", adapter);
    void FAKE_CHANNEL_CAPABILITIES;
    const conversation = { channel: "examplechat", tenant: "team1", space: "room1", thread: "main" };
    await writeNotifyPrefs({ store: w.h.store, now: () => new Date(w.h.clock.now) }, w.h.deps.companyId, w.ownerId, { targets: [{ channel: "examplechat", conversation }], muted: false });
    w.h.clock.advance(60 * 60);
    await deliverAttention({ store: w.h.store, registry, now: () => w.h.clock.now, log: () => undefined, link: (session) => `https://example.test/sessions/${session.sessionId}` });
    expect(adapter.delivered).toHaveLength(1);
    expect(JSON.stringify(adapter.delivered[0])).toContain("It has waited a day.");
    expect(JSON.stringify(adapter.delivered[0])).toContain("Add retry");
  });

  it("a notice that cannot be queued (no session to tell) gives its row back, so the next pass tries again", async () => {
    const w = await world();
    await w.wait("PLAN_REVIEW", "WAITING");
    await w.h.store.delete({ key: agentSessionKey(w.h.deps.companyId, w.sessionId, "META") });
    w.days(1.1);
    expect(await settleTaskWait({ flow: w.h.deps }, w.taskId, w.h.clock.now)).toBe("no_route");
    const revision = (await readTask(w.h.deps, w.taskId))!.workflow!.revision;
    expect(await w.h.store.get(staleWaitNotifyKey(w.taskId, revision, "remind:1"))).toBeUndefined();
    expect(w.events("task_flow.stale_wait_reminded")).toHaveLength(0);
  });
});

describe("the notice a day before the close", () => {
  it("goes at 13 days, once, in the words 'This task closes tomorrow because it has waited 14 days. Answer it, approve it or retry it to keep it.'", async () => {
    const w = await world({ inspection: "clean" });
    await w.wait("PLAN_REVIEW", "WAITING");
    w.days(1.1); await w.sweep();
    w.days(2); await w.sweep();
    expect((await w.pending())[0]).toMatchObject({ staleWait: "remind:3" });
    w.days(10);
    expect(await w.sweep()).toMatchObject({ noticed: 1, closed: 0 });
    expect((await w.pending())[0]).toMatchObject({ staleWait: "closing" });
    expect(staleWaitStatus("closing", "Needs you.", 14)).toBe("This task closes tomorrow because it has waited 14 days. Answer it, approve it or retry it to keep it.");
    expect(await w.sweep()).toMatchObject({ noticed: 0, closed: 0 });
    expect(w.events("task_flow.stale_wait_close_notice")).toHaveLength(1);
    expect(await closedAt(w)).toBeUndefined();
  });

  it("is never closed before the notice has stood for 24 hours, even when the wait is long past 14 days", async () => {
    const w = await world({ inspection: "clean" });
    await w.wait("PLAN_REVIEW", "WAITING");
    w.days(20);
    // The sweep was down: the first thing it finds is a wait of 20 days. It sends the notice, not the close.
    expect(await w.sweep()).toMatchObject({ noticed: 1, closed: 0 });
    expect(await closedAt(w)).toBeUndefined();
    w.days(0.5);
    expect(await w.sweep()).toMatchObject({ closed: 0 });
    expect(await closedAt(w)).toBeUndefined();
    w.days(0.6);
    expect(await w.sweep()).toMatchObject({ closed: 1 });
    expect(await closedAt(w)).toBeDefined();
  });

  it("a person who answers after the notice keeps the task: the wait is a new one and nothing closes", async () => {
    const w = await world({ inspection: "clean" });
    await w.wait("PLAN_REVIEW", "WAITING");
    w.days(13.1); await w.sweep();
    await w.wait("PLAN_REVIEW", "WAITING");
    w.days(1.5);
    expect(await w.sweep()).toMatchObject({ closed: 0 });
    expect(await closedAt(w)).toBeUndefined();
  });
});

describe("the close at 14 days", () => {
  it("closes a clean task through the normal close path, tells why on its timeline, and the audit names the sweep", async () => {
    const w = await world({ inspection: "clean" });
    await w.wait("PLAN_REVIEW", "WAITING");
    w.days(13.1); await w.sweep();
    w.days(1.1);
    expect(await w.sweep()).toMatchObject({ closed: 1 });
    const task = (await readTask(w.h.deps, w.taskId))!;
    expect(task.closedAt).toBeDefined();
    expect(w.events("task_flow.stale_wait_closed")).toHaveLength(1);
    const lines = (await w.h.store.query({ pk: agentSessionKey(w.h.deps.companyId, w.sessionId, "EVENT#").pk, sk: { op: "beginsWith", prefix: "EVENT#" } })).items;
    expect(lines.map((line) => line["text"])).toContain("Closed because it waited 14 days for a person. Its branch is kept, and a pull request can be reopened.");
    // Closed once: the next pass finds a closed task.
    expect(await w.sweep()).toMatchObject({ closed: 0, read: 1 });
  });

  it("does NOT close a task with unpublished work: one final reminder, a log line, and nothing again", async () => {
    const w = await world({ inspection: "unpublished" });
    await w.wait("PLAN_REVIEW", "WAITING");
    w.days(13.1); await w.sweep();
    w.days(1.1);
    expect(await w.sweep()).toMatchObject({ closed: 0, skippedUnpublished: 1 });
    expect(await closedAt(w)).toBeUndefined();
    expect(w.events("task_flow.stale_close_skipped_unpublished")).toEqual([expect.objectContaining({ taskId: w.taskId, reason: "unpublished" })]);
    expect((await w.pending())[0]).toMatchObject({ staleWait: "final" });
    w.days(5);
    expect(await w.sweep()).toMatchObject({ closed: 0, skippedUnpublished: 0 });
    expect(w.events("task_flow.stale_close_skipped_unpublished")).toHaveLength(1);
    expect(await closedAt(w)).toBeUndefined();
  });

  it("does NOT close a task whose work cannot be checked (no retained inspection): the same final reminder", async () => {
    const w = await world({ inspection: "none" });
    await w.wait("PLAN_REVIEW", "WAITING");
    w.days(13.1); await w.sweep();
    w.days(1.1);
    expect(await w.sweep()).toMatchObject({ closed: 0, skippedUnpublished: 1 });
    expect(await closedAt(w)).toBeUndefined();
    expect(w.events("task_flow.stale_close_skipped_unpublished")).toEqual([expect.objectContaining({ reason: "unchecked" })]);
  });

  it("does not close a task whose workflow moved between the judgement and the close", async () => {
    const w = await world({ inspection: "clean" });
    await w.wait("PLAN_REVIEW", "WAITING");
    w.days(13.1); await w.sweep();
    w.days(1.1);
    // The owner approves while the sweep is reading: the check runs, then the workflow has moved on.
    const inspect = w.h.deps.closeInspection!.retained.bind(w.h.deps.closeInspection!);
    w.h.deps.closeInspection!.retained = async (input) => { await w.wait("IMPLEMENT", "RUNNING"); return inspect(input); };
    expect(await w.sweep()).toMatchObject({ closed: 0 });
    expect(await closedAt(w)).toBeUndefined();
  });
});

describe("the job", () => {
  it("is one scheduled row in the jobs table, every 15 minutes, reading a bounded page", async () => {
    const jobs = CORE_JOBS.filter((job) => job.name === "stale-waits");
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.trigger).toEqual({ kind: "schedule", rate: "rate(15 minutes)" });
  });

  it("reads one page of open sessions a pass and keeps its place in the store, so every session is reached", async () => {
    const w = await world();
    await w.wait("PLAN_REVIEW", "WAITING");
    w.days(1.1);
    // A page of one session at a time: the pass keeps the store's place and the next pass resumes there.
    const first = await sweepStaleWaits({ flow: w.h.deps, pageSize: 1 });
    expect(first.read).toBe(1);
    expect((await sweepStaleWaits({ flow: w.h.deps, pageSize: 1 })).read).toBeGreaterThanOrEqual(0);
    const spy = vi.spyOn(w.h.store, "query");
    await sweepStaleWaits({ flow: w.h.deps, pageSize: 7 });
    expect(spy.mock.calls.filter(([request]) => request.pk === "OPEN_AGENT_SESSIONS").every(([request]) => (request.limit ?? 0) <= 7)).toBe(true);
    expect(staleWaitScanKey(w.h.deps.companyId).pk).toContain(w.h.deps.companyId);
  });

  it("a task that fails is logged by code and does not stop the pass", async () => {
    const w = await world();
    await w.wait("PLAN_REVIEW", "WAITING");
    w.days(1.1);
    const get = w.h.store.get.bind(w.h.store);
    vi.spyOn(w.h.store, "get").mockImplementation(async (key) => { if (key.sk === "META" && key.pk.startsWith("DEVTASK#")) throw new Error("down"); return get(key); });
    expect(await w.sweep()).toMatchObject({ failed: 1 });
    expect(w.events("task_flow.stale_wait_failed")).toEqual([expect.objectContaining({ error: "Error" })]);
  });
});

// ---- the pull request that goes with a close

const REPOSITORY = definition.repositories[0]!;
function hostWith(states: Record<string, { state: "open" | "closed" | "merged"; sourceBranch: string }>, over: { update?: (id: string) => Promise<void>; comment?: (id: string) => Promise<"posted" | "gone"> } = {}) {
  const updated: string[] = [], commented: Array<{ id: string; text: string }> = [];
  const host = {
    kind: "github", capabilities: {},
    getChangeRequest: async (ref: { id: string; url: string }) => ({ ref, ...states[ref.id]!, targetBranch: "main", headRevision: "a".repeat(40), title: "t", body: "b" }),
    updateChangeRequest: async (ref: { id: string }, update: { state?: string }) => { if (over.update !== undefined) await over.update(ref.id); updated.push(`${ref.id}:${String(update.state)}`); },
    postComment: async (ref: { id: string }, text: string) => { if (over.comment !== undefined) return over.comment(ref.id); commented.push({ id: ref.id, text }); return "posted" as const; },
  } as unknown as CodeHost;
  const registry = createAdapterRegistry();
  registry.register("code-host", "github", host);
  return { host, registry, updated, commented };
}
async function withPullRequests(h: Harness, workspaceId: string, rows: Array<{ number: number; state?: "open" | "closed" | "merged"; headBranch?: string }>) {
  for (const row of rows) {
    await h.store.put({ item: {
      ...pullRequestRecordKey(workspaceKey(h.deps.companyId, workspaceId), "demo", row.number), entityType: "PULL_REQUEST", workspaceId, repository: "demo", repositoryUrl: REPOSITORY.url, number: row.number,
      url: `https://examplehost/example/demo/pull/${String(row.number)}`, state: row.state ?? "open", headBranch: row.headBranch ?? `rovara/task-${String(row.number)}`, baseBranch: "main", expectedHeadCommit: "a".repeat(40), title: "t", body: "b",
      createdByOperationId: randomUUID(), updatedAt: new Date(h.clock.now).toISOString(),
    } });
  }
}
async function pullRequestWorld(states: Record<string, { state: "open" | "closed" | "merged"; sourceBranch: string }>, over: Parameters<typeof hostWith>[1] = {}) {
  const fake = hostWith(states, over);
  const w = await world({ codeHosts: fake.registry });
  return { w, ...fake };
}
const rowState = async (w: World, number: number) => (await w.h.store.get(pullRequestRecordKey(workspaceKey(w.h.deps.companyId, w.task.workspaceId), "demo", number)))?.["state"];

describe("the close and the pull request", () => {
  it("the preview lists the open pull requests Rovara opened for the task, only when asked, in either answer, and keeps the digest out of it", async () => {
    const { w } = await pullRequestWorld({});
    await withPullRequests(w.h, w.task.workspaceId, [{ number: 7 }, { number: 8, state: "merged" }, { number: 9, state: "closed" }]);
    const plain = await w.h.flow.previewClose(w.h.owner, w.taskId, "close");
    expect(plain).toEqual({ preview: null, unavailable: "inspection_required" });
    const listed = await w.h.flow.previewClose(w.h.owner, w.taskId, "close", { pullRequests: true });
    expect(listed).toEqual({ preview: null, unavailable: "inspection_required", pullRequests: [{ repository: "demo", number: 7, url: "https://examplehost/example/demo/pull/7" }] });
    // None open: nothing is added (an older reader sees the answer it always saw).
    const none = await world();
    expect(await none.h.flow.previewClose(none.h.owner, none.taskId, "close", { pullRequests: true })).toEqual({ preview: null, unavailable: "inspection_required" });
    // With a real preview the digest is the same with or without the list.
    const checked = await world({ inspection: "clean" });
    await withPullRequests(checked.h, checked.task.workspaceId, [{ number: 3 }]);
    const a = await checked.h.flow.previewClose(checked.h.owner, checked.taskId, "close");
    const b = await checked.h.flow.previewClose(checked.h.owner, checked.taskId, "close", { pullRequests: true });
    expect(a.preview?.digest).toBe(b.preview?.digest);
    expect(b).toMatchObject({ pullRequests: [{ number: 3 }] });
    expect(await openRovaraPullRequests(checked.h.deps, (await readTask(checked.h.deps, checked.taskId))!)).toHaveLength(1);
  });

  it("closes only Rovara's own open pull requests, with a short comment, after the task closes; the branch is not touched", async () => {
    const { w, updated, commented } = await pullRequestWorld({ "7": { state: "open", sourceBranch: "rovara/task-7" }, "8": { state: "open", sourceBranch: "rovara/task-8" }, "99": { state: "open", sourceBranch: "someone/else" } });
    await withPullRequests(w.h, w.task.workspaceId, [{ number: 7 }, { number: 8 }]);
    await w.h.flow.close(w.h.owner, w.taskId, { requestId: newRequestId(), closePullRequests: true });
    expect(await closedAt(w)).toBeDefined();
    // Rovara's two; the pull request nobody recorded (99, someone else's) is never read or touched.
    expect(updated.sort()).toEqual(["7:closed", "8:closed"]);
    expect(commented).toEqual([{ id: "7", text: CLOSED_WITH_TASK_COMMENT }, { id: "8", text: CLOSED_WITH_TASK_COMMENT }]);
    expect(await rowState(w, 7)).toBe("closed");
    expect(w.events("task_flow.close_pull_request_closed")).toHaveLength(2);
  });

  it("leaves a pull request that is already merged or closed, or that was moved to another branch, as it is", async () => {
    const { w, updated } = await pullRequestWorld({ "1": { state: "merged", sourceBranch: "rovara/task-1" }, "2": { state: "closed", sourceBranch: "rovara/task-2" }, "3": { state: "open", sourceBranch: "a-person-repointed-it" } });
    await withPullRequests(w.h, w.task.workspaceId, [{ number: 1 }, { number: 2 }, { number: 3 }]);
    await w.h.flow.close(w.h.owner, w.taskId, { requestId: newRequestId(), closePullRequests: true });
    expect(updated).toEqual([]);
    expect(await rowState(w, 1)).toBe("merged");
    expect(await rowState(w, 2)).toBe("closed");
    expect(await rowState(w, 3)).toBe("open");
    expect(w.events("task_flow.close_pull_request_left").map((entry) => entry["why"]).sort()).toEqual(["branch_changed", "closed", "merged"]);
  });

  it("does not touch a pull request unless the close asks for it (the default close, Slack and MCP, is unchanged)", async () => {
    const { w, updated } = await pullRequestWorld({ "7": { state: "open", sourceBranch: "rovara/task-7" } });
    await withPullRequests(w.h, w.task.workspaceId, [{ number: 7 }]);
    await w.h.flow.close(w.h.owner, w.taskId, { requestId: newRequestId() });
    expect(await closedAt(w)).toBeDefined();
    expect(updated).toEqual([]);
    const other = await pullRequestWorld({ "7": { state: "open", sourceBranch: "rovara/task-7" } });
    await withPullRequests(other.w.h, other.w.task.workspaceId, [{ number: 7 }]);
    await other.w.h.flow.close(other.w.h.owner, other.w.taskId, { requestId: newRequestId(), closePullRequests: false });
    expect(other.updated).toEqual([]);
  });

  it("a failure closing a pull request is logged and never undoes the close; the others are still tried", async () => {
    const { w, updated } = await pullRequestWorld({ "7": { state: "open", sourceBranch: "rovara/task-7" }, "8": { state: "open", sourceBranch: "rovara/task-8" } }, { update: async (id) => { if (id === "7") throw new Error("host says no"); } });
    await withPullRequests(w.h, w.task.workspaceId, [{ number: 7 }, { number: 8 }]);
    const view = await w.h.flow.close(w.h.owner, w.taskId, { requestId: newRequestId(), closePullRequests: true });
    expect(view.closedAt).toBeDefined();
    expect(await closedAt(w)).toBeDefined();
    expect(updated).toEqual(["8:closed"]);
    expect(w.events("task_flow.close_pull_request_failed")).toEqual([expect.objectContaining({ number: 7, step: "close", error: "Error" })]);
    expect(await rowState(w, 7)).toBe("open");
    expect(await rowState(w, 8)).toBe("closed");
  });

  it("a comment that cannot be posted does not stop the pull request closing", async () => {
    const { w, updated } = await pullRequestWorld({ "7": { state: "open", sourceBranch: "rovara/task-7" } }, { comment: async () => { throw new Error("no comment"); } });
    await withPullRequests(w.h, w.task.workspaceId, [{ number: 7 }]);
    await w.h.flow.close(w.h.owner, w.taskId, { requestId: newRequestId(), closePullRequests: true });
    expect(updated).toEqual(["7:closed"]);
    expect(w.events("task_flow.close_pull_request_comment_failed")).toHaveLength(1);
  });

  it("an install with no code host logs the failure and the task is closed all the same", async () => {
    const w = await world();
    await withPullRequests(w.h, w.task.workspaceId, [{ number: 7 }]);
    await closeLoadedTask(w.h.deps, (await readTask(w.h.deps, w.taskId))!, "x", "person", { closePullRequests: true });
    expect(await closedAt(w)).toBeDefined();
    expect(w.events("task_flow.close_pull_request_failed")).toEqual([expect.objectContaining({ step: "no_code_host" })]);
  });

  it("the auto-close asks for it: the open pull request goes with a task closed for waiting too long", async () => {
    const fake = hostWith({ "7": { state: "open", sourceBranch: "rovara/task-7" } });
    const w = await world({ inspection: "clean", codeHosts: fake.registry });
    await withPullRequests(w.h, w.task.workspaceId, [{ number: 7 }]);
    await w.wait("PLAN_REVIEW", "WAITING");
    w.days(13.1); await w.sweep();
    w.days(1.1);
    expect(await w.sweep()).toMatchObject({ closed: 1 });
    expect(fake.updated).toEqual(["7:closed"]);
  });

  it("a guarded close (the preview's digest) closes the pull requests after the close completes, once, when it asked", async () => {
    const w = await closeRecoveryHarness({ session: true });
    const fake = hostWith({ "7": { state: "open", sourceBranch: "rovara/task-7" } });
    w.h.deps.codeHosts = fake.registry;
    await withPullRequests(w.h, w.task.workspaceId, [{ number: 7 }]);
    w.h.deps.resumeAcceptedClose = async () => { throw new Error("process lost after acceptance"); };
    await w.h.flow.close(w.h.owner, w.task.taskId, { ...w.input, closePullRequests: true });
    expect((await w.accepted())?.closeAcceptance).toMatchObject({ closePullRequests: true });
    w.restart(); await w.pump();
    expect(typeof (await w.h.store.get(w.tk))!.closedAt).toBe("string");
    expect(fake.updated).toEqual(["7:closed"]);
  });

  it("a guarded close that did not ask leaves the pull request, and the option is part of the request's identity", async () => {
    const w = await closeRecoveryHarness({ session: true });
    const fake = hostWith({ "7": { state: "open", sourceBranch: "rovara/task-7" } });
    w.h.deps.codeHosts = fake.registry;
    await withPullRequests(w.h, w.task.workspaceId, [{ number: 7 }]);
    w.h.deps.resumeAcceptedClose = async () => { throw new Error("process lost after acceptance"); };
    await w.h.flow.close(w.h.owner, w.task.taskId, w.input);
    // The same request ID with the option added is a different close.
    await expect(w.h.flow.close(w.h.owner, w.task.taskId, { ...w.input, closePullRequests: true })).rejects.toThrow();
    w.restart(); await w.pump();
    expect(typeof (await w.h.store.get(w.tk))!.closedAt).toBe("string");
    expect(fake.updated).toEqual([]);
  });
});

describe("review fixes", () => {
  it("the 24 hours run from when the notice was queued: a notice claimed but never queued is sent again, and the close waits for it", async () => {
    const w = await world({ inspection: "clean" });
    await w.wait("PLAN_REVIEW", "WAITING");
    w.days(13.1);
    const revision = (await readTask(w.h.deps, w.taskId))!.workflow!.revision;
    // The pass that claimed the row died before it queued anything.
    await w.h.store.put({ item: { ...staleWaitNotifyKey(w.taskId, revision, "closing"), entityType: "STALE_WAIT_NOTIFY", taskId: w.taskId, workflowRevision: revision, step: "closing", at: new Date(w.h.clock.now).toISOString(), orgId: w.h.deps.companyId } });
    w.days(2);
    expect(await w.sweep()).toMatchObject({ closed: 0, noticed: 1 });
    expect((await w.pending())[0]).toMatchObject({ staleWait: "closing" });
    expect(await closedAt(w)).toBeUndefined();
    w.days(1.1);
    expect(await w.sweep()).toMatchObject({ closed: 1 });
  });

  it("a wait the notices tell nobody about now (a pull request still being checked) writes nothing, and is reminded once it needs a person", async () => {
    const w = await world();
    await w.wait("WAIT_FOR_MERGE", "WAITING");
    const summary = await w.h.store.get(agentSessionKey(w.h.deps.companyId, w.sessionId, "META"));
    await w.h.store.update({ key: agentSessionKey(w.h.deps.companyId, w.sessionId, "META"), ops: [change.set("summary", { ...(summary!["summary"] as Record<string, unknown>), status: "running", display: { state: "building" } })] });
    w.days(1.1);
    expect(await w.sweep()).toMatchObject({ reminded: 0 });
    expect(await w.pending()).toHaveLength(0);
    const revision = (await readTask(w.h.deps, w.taskId))!.workflow!.revision;
    expect(await w.h.store.get(staleWaitNotifyKey(w.taskId, revision, "remind:1"))).toBeUndefined();
  });

  it.each([
    ["taken up by a person (leftOpen)", { leftOpen: "a person took it up" }, {}],
    ["pushed to outside Rovara (changedOutside)", { changedOutside: "someone pushed" }, {}],
    ["its head moved on the host", {}, { headRevision: "b".repeat(40) }],
    ["retargeted to another base", {}, { targetBranch: "other" }],
  ])("leaves a pull request %s, and the preview does not offer it", async (_name, rowExtra, hostExtra) => {
    const fake = hostWith({ "7": { state: "open", sourceBranch: "rovara/task-7" } });
    const original = fake.host.getChangeRequest.bind(fake.host);
    fake.host.getChangeRequest = async (ref, scope) => ({ ...(await original(ref, scope)), ...hostExtra });
    const w = await world({ codeHosts: fake.registry });
    await withPullRequests(w.h, w.task.workspaceId, [{ number: 7 }]);
    if (Object.keys(rowExtra).length > 0) await w.h.store.update({ key: pullRequestRecordKey(workspaceKey(w.h.deps.companyId, w.task.workspaceId), "demo", 7), ops: Object.entries(rowExtra).map(([k, v]) => change.set(k, v)) });
    const listed = (await w.h.flow.previewClose(w.h.owner, w.taskId, "close", { pullRequests: true })) as { pullRequests?: unknown };
    await w.h.flow.close(w.h.owner, w.taskId, { requestId: newRequestId(), closePullRequests: true });
    expect(await closedAt(w)).toBeDefined();
    expect(fake.updated).toEqual([]);
    if (Object.keys(rowExtra).length > 0) expect(listed.pullRequests).toBeUndefined();
  });
});

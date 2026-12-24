// A task that waits on a person for days (core/stale-wait): the reminders at 1 and 3 days, the notice 24 hours before the close, the close at 14 days (never of a task whose work may not be published), and the pull request
// that goes with a close. The clock is the harness's; nothing sleeps.
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { INDEX_EXPIRY_ATTRIBUTE, change, type CodeHost, type JsonValue } from "@agentx/contracts";
import { createHarness, newRequestId, definition, type Harness } from "../support/task-flow-harness.js";
import { closeRecoveryHarness } from "../support/close-recovery-harness.js";
import { createAdapterRegistry } from "../../packages/broker/src/ports/adapter-registry.js";
import { FAKE_CHANNEL_CAPABILITIES, FakeChannelAdapter } from "../../packages/broker/src/ports/fake-channel-adapter.js";
import { openAgentSessionKey } from "@agentx/contracts";
import { operationKey, taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { prepareCloseInspection } from "../../packages/broker/src/core/task-flow/close-inspection.js";
import { closeLoadedTask } from "../../packages/broker/src/core/task-flow/close.js";
import { pullRequestRecordKey } from "../../packages/broker/src/core/build-step/records.js";
import { CLOSED_WITH_TASK_COMMENT, openRovaraPullRequests } from "../../packages/broker/src/core/task-flow/close-pull-requests.js";
import { createTaskSessionItems, developerIdOf, refreshSessionSummary, taskSessionId, type SessionTaskFacts } from "../../packages/broker/src/core/sessions/index.js";
import { writeNotifyPrefs } from "../../packages/broker/src/core/notify/index.js";
import { PENDING_PK, drainWebSink } from "../../packages/broker/src/core/notifier/index.js";
import { pendingRowKey } from "../../packages/broker/src/core/notify/pending-keys.js";
import { closePullRequestsPendingKey, markPullRequestsToClose } from "../../packages/broker/src/core/task-flow/close-pull-request-retry.js";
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
    await drainWebSink({ store: w.h.store, registry, now: () => w.h.clock.now, log: () => undefined, link: (session) => `https://example.test/sessions/${session.sessionId}` });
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
  it("goes at 13 days, once, in the words 'This task closes tomorrow because it will have waited 14 days. Answer it, approve it or retry it to keep it.'", async () => {
    const w = await world({ inspection: "clean" });
    await w.wait("PLAN_REVIEW", "WAITING");
    w.days(1.1); await w.sweep();
    w.days(2); await w.sweep();
    expect((await w.pending())[0]).toMatchObject({ staleWait: "remind:3" });
    w.days(10);
    expect(await w.sweep()).toMatchObject({ noticed: 1, closed: 0 });
    expect((await w.pending())[0]).toMatchObject({ staleWait: "closing" });
    expect(staleWaitStatus("closing", "Needs you.", 14)).toBe("This task closes tomorrow because it will have waited 14 days. Answer it, approve it or retry it to keep it.");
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
    expect(lines.map((line) => line["text"])).toContain("Closed because it waited 14 days for a person.");
    // This task never published a branch: the line does not claim one is kept.
    expect(JSON.stringify(lines.map((line) => line["text"]))).not.toContain("branch");
    // Closed once: the next pass finds a closed task.
    expect(await w.sweep()).toMatchObject({ closed: 0, read: 1 });
  });

  it("does NOT close a task with unpublished work: one final reminder at 13 days (never 'closes tomorrow'), a log line, and nothing again", async () => {
    const w = await world({ inspection: "unpublished" });
    await w.wait("PLAN_REVIEW", "WAITING");
    w.days(13.1);
    expect(await w.sweep()).toMatchObject({ closed: 0, noticed: 0, skippedUnpublished: 1 });
    expect((await w.pending())[0]).toMatchObject({ staleWait: "final" });
    expect(w.events("task_flow.stale_wait_close_notice")).toHaveLength(0);
    w.days(1.1);
    expect(await w.sweep()).toMatchObject({ closed: 0, skippedUnpublished: 0 });
    expect(await closedAt(w)).toBeUndefined();
    expect(w.events("task_flow.stale_close_skipped_unpublished")).toEqual([expect.objectContaining({ taskId: w.taskId, reason: "unpublished" })]);
    w.days(5);
    expect(await w.sweep()).toMatchObject({ closed: 0, skippedUnpublished: 0 });
    expect(w.events("task_flow.stale_close_skipped_unpublished")).toHaveLength(1);
    expect(await closedAt(w)).toBeUndefined();
  });

  it("does NOT close a task whose work cannot be checked (no retained inspection): the same final reminder, at 13 days", async () => {
    const w = await world({ inspection: "none" });
    await w.wait("PLAN_REVIEW", "WAITING");
    w.days(13.1);
    expect(await w.sweep()).toMatchObject({ closed: 0, noticed: 0, skippedUnpublished: 1 });
    w.days(1.1); await w.sweep();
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

/** The workspace is idle and ready, as it is while its task waits on a person (the harness leaves it preparing). */
async function idle(w: World) {
  const key = workspaceKey(w.h.deps.companyId, w.task.workspaceId);
  const holder = (await w.h.store.get(key))!.activeOperationId as string;
  await w.h.store.update({ key: operationKey(w.h.deps.companyId, w.task.workspaceId, holder), ops: [change.set("status", "SUCCEEDED")] });
  await w.h.store.update({ key, ops: [change.set("status", "READY"), change.set("activeOperationId", null)] });
}
const CANDIDATE = "d".repeat(64);
/** One open pull request holding exactly the reviewed code of a one-repository workspace: what the workflow records once everything is pushed. */
const PUBLISHED = { candidate: { digest: CANDIDATE, repositories: ["demo"] }, pullRequests: [{ number: 7, repositoryId: "demo", state: "OPEN", headSha: "a".repeat(40), candidateDigest: CANDIDATE }] };
/** Code built and not on any pull request. */
const NOT_PUBLISHED = { candidate: { digest: CANDIDATE, repositories: ["demo"] }, pullRequests: [] };

/** Day 13 (the notice, or the final reminder for a task that would not close), then day 14: the counts of both passes added. */
async function untilClose(w: World) {
  w.days(13.1);
  const first = await w.sweep();
  w.days(1.1);
  const second = await w.sweep();
  return { read: first.read + second.read, reminded: first.reminded + second.reminded, noticed: first.noticed + second.noticed, closed: first.closed + second.closed, skippedUnpublished: first.skippedUnpublished + second.skippedUnpublished, failed: first.failed + second.failed, pullRequestsRetried: first.pullRequestsRetried + second.pullRequestsRetried };
}

describe("auto-close is real: the positive answer comes from the same facts the manual close and the parked volume use", () => {
  it("a task with an open pull request, all pushed, closes at 14 days with no retained inspection, and its pull request is closed", async () => {
    const fake = hostWith({ "7": { state: "open", sourceBranch: "rovara/task-7" } });
    const w = await world({ codeHosts: fake.registry });
    await idle(w);
    await withPullRequests(w.h, w.task.workspaceId, [{ number: 7 }]);
    await w.wait("WAIT_FOR_MERGE", "WAITING", PUBLISHED);
    expect(w.h.deps.closeInspection).toBeUndefined();
    expect(await untilClose(w)).toMatchObject({ closed: 1, skippedUnpublished: 0 });
    expect(await closedAt(w)).toBeDefined();
    expect(fake.updated).toEqual(["7:closed"]);
    expect(await rowState(w, 7)).toBe("closed");
    expect(w.events("task_flow.stale_wait_closed")).toHaveLength(1);
  });

  it("a plan that waits for approval (nothing built, nothing to publish) closes at 14 days", async () => {
    const w = await world();
    await idle(w);
    await w.wait("PLAN_REVIEW", "WAITING");
    expect(await untilClose(w)).toMatchObject({ closed: 1 });
    expect(await closedAt(w)).toBeDefined();
  });

  it.each([
    ["code built and not on any pull request", "WAIT_FOR_MERGE", NOT_PUBLISHED],
    ["a pull request that holds other code than the reviewed one", "WAIT_FOR_MERGE", { ...PUBLISHED, pullRequests: [{ ...PUBLISHED.pullRequests[0], candidateDigest: "e".repeat(64) }] }],
    ["a fix being made on the pull request", "WAIT_FOR_MERGE", { ...PUBLISHED, fixSource: { kind: "ci" } }],
    ["a pull request that is not open", "WAIT_FOR_MERGE", { ...PUBLISHED, pullRequests: [{ ...PUBLISHED.pullRequests[0], state: "CLOSED" }] }],
    ["two repositories", "WAIT_FOR_MERGE", { ...PUBLISHED, candidate: { digest: CANDIDATE, repositories: ["demo", "other"] } }],
    ["a plan, but a candidate was recorded", "PLAN_REVIEW", NOT_PUBLISHED],
  ])("never closes a task with unpublished work: %s (the final reminder goes instead)", async (_name, stage, extra) => {
    const w = await world();
    await idle(w);
    await w.wait(stage, "WAITING", extra);
    const answer = await untilClose(w);
    expect(await closedAt(w)).toBeUndefined();
    expect(answer).toMatchObject({ closed: 0, skippedUnpublished: 1 });
    expect(w.events("task_flow.stale_close_skipped_unpublished")).toEqual([expect.objectContaining({ reason: "unchecked" })]);
  });

  it("never closes a task whose workspace is busy, or a plan whose workspace ever built or published something", async () => {
    const busy = await world();
    await busy.wait("PLAN_REVIEW", "WAITING");
    expect(await untilClose(busy)).toMatchObject({ closed: 0, skippedUnpublished: 1 });
    const built = await world();
    await idle(built);
    await built.h.store.put({ item: { ...operationKey(built.h.deps.companyId, built.task.workspaceId, randomUUID()), entityType: "OPERATION", companyId: built.h.deps.companyId, orgId: built.h.deps.companyId, id: randomUUID(), workspaceId: built.task.workspaceId, kind: "publish", status: "SUCCEEDED", fence: 1, eventSequence: 0, createdAt: new Date(built.h.clock.now).toISOString(), updatedAt: new Date(built.h.clock.now).toISOString() } });
    await built.wait("PLAN_REVIEW", "WAITING");
    expect(await untilClose(built)).toMatchObject({ closed: 0, skippedUnpublished: 1 });
    expect(await closedAt(built)).toBeUndefined();
  });

  it("a workspace whose volume was released is published by definition (Q1's volumeReleasedAt): the task closes", async () => {
    const w = await world();
    await idle(w);
    await w.h.store.update({ key: workspaceKey(w.h.deps.companyId, w.task.workspaceId), ops: [change.set("volumeReleasedAt", new Date(w.h.clock.now).toISOString())] });
    // A wait the records alone could not prove published (code built, no pull request): only the released volume says so.
    await w.wait("WAIT_FOR_MERGE", "WAITING", NOT_PUBLISHED);
    expect(await untilClose(w)).toMatchObject({ closed: 1 });
    expect(await closedAt(w)).toBeDefined();
  });

  it("the retained inspection, when the host wires it, still has the last word: unpublished there is never closed, whatever the records say", async () => {
    const w = await world({ inspection: "unpublished" });
    await w.wait("PLAN_REVIEW", "WAITING");
    expect(await untilClose(w)).toMatchObject({ closed: 0, skippedUnpublished: 1 });
    expect(w.events("task_flow.stale_close_skipped_unpublished")).toEqual([expect.objectContaining({ reason: "unpublished" })]);
  });
});

describe("the pull-request step of a close is retried", () => {
  const states = { "7": { state: "open" as const, sourceBranch: "rovara/task-7" } };

  it("a host that failed is tried again by the next pass, once the wait since the last try has passed, and the comment is posted once", async () => {
    let failing = true;
    const fake = hostWith(states, { update: async () => { if (failing) throw new Error("host down"); } });
    const w = await world({ codeHosts: fake.registry });
    await withPullRequests(w.h, w.task.workspaceId, [{ number: 7 }]);
    await w.h.flow.close(w.h.owner, w.taskId, { requestId: newRequestId(), closePullRequests: true });
    expect(await closedAt(w)).toBeDefined();
    expect(await rowState(w, 7)).toBe("open");
    expect(await w.h.store.get(closePullRequestsPendingKey(w.h.deps.companyId, w.taskId))).toMatchObject({ attempts: 1 });
    failing = false;
    // Too soon: the step that wrote the marker may still be running.
    expect(await w.sweep()).toMatchObject({ pullRequestsRetried: 0 });
    w.h.clock.advance(6 * 60);
    expect(await w.sweep()).toMatchObject({ pullRequestsRetried: 1 });
    expect(await rowState(w, 7)).toBe("closed");
    expect(await w.h.store.get(closePullRequestsPendingKey(w.h.deps.companyId, w.taskId))).toBeUndefined();
    expect(fake.updated).toEqual(["7:closed"]);
    expect(fake.commented).toHaveLength(1);
    // Done: nothing is tried again.
    w.h.clock.advance(6 * 60);
    expect(await w.sweep()).toMatchObject({ pullRequestsRetried: 0 });
    expect(fake.updated).toEqual(["7:closed"]);
  });

  it("a close that died after the task closed and before the step is finished by the next pass (the marker was written first)", async () => {
    const fake = hostWith(states);
    const w = await world({ codeHosts: fake.registry });
    await withPullRequests(w.h, w.task.workspaceId, [{ number: 7 }]);
    const task = (await readTask(w.h.deps, w.taskId))!;
    // The process dies right after the close commits (the marker is written in the same transaction): no step ran.
    const transact = w.h.store.transact.bind(w.h.store);
    w.h.store.transact = (async (items: Parameters<typeof transact>[0]) => {
      const done = await transact(items);
      if (items.some((item) => item.kind === "put" && item.item["entityType"] === "CLOSE_PR_PENDING")) throw new Error("process died");
      return done;
    });
    await expect(closeLoadedTask(w.h.deps, task, "x", "person", { closePullRequests: true })).rejects.toThrow("process died");
    w.h.store.transact = transact;
    expect(await closedAt(w)).toBeDefined();
    expect(await rowState(w, 7)).toBe("open");
    w.h.clock.advance(6 * 60);
    expect(await w.sweep()).toMatchObject({ pullRequestsRetried: 1 });
    expect(fake.updated).toEqual(["7:closed"]);
    expect(await w.h.store.get(closePullRequestsPendingKey(w.h.deps.companyId, w.taskId))).toBeUndefined();
  });

  it("a pull request that keeps failing is given up after five tries, with one log line, and the close stands", async () => {
    const fake = hostWith(states, { update: async () => { throw new Error("host down"); } });
    const w = await world({ codeHosts: fake.registry });
    await withPullRequests(w.h, w.task.workspaceId, [{ number: 7 }]);
    await w.h.flow.close(w.h.owner, w.taskId, { requestId: newRequestId(), closePullRequests: true });
    for (let i = 0; i < 8; i += 1) { w.h.clock.advance(6 * 60); await w.sweep(); }
    expect(w.events("task_flow.close_pull_requests_retried")).toHaveLength(4);
    expect(w.events("task_flow.close_pull_requests_gave_up")).toEqual([expect.objectContaining({ taskId: w.taskId, attempts: 5 })]);
    expect(await w.h.store.get(closePullRequestsPendingKey(w.h.deps.companyId, w.taskId))).toBeUndefined();
    expect(await closedAt(w)).toBeDefined();
  });

  it("a marker of a close that never happened is dropped after an hour, and the open task is left alone", async () => {
    const fake = hostWith(states);
    const w = await world({ codeHosts: fake.registry });
    await withPullRequests(w.h, w.task.workspaceId, [{ number: 7 }]);
    await markPullRequestsToClose(w.h.deps, (await readTask(w.h.deps, w.taskId))!);
    w.h.clock.advance(10 * 60);
    await w.sweep();
    expect(await w.h.store.get(closePullRequestsPendingKey(w.h.deps.companyId, w.taskId))).toBeDefined();
    w.h.clock.advance(61 * 60);
    await w.sweep();
    expect(await w.h.store.get(closePullRequestsPendingKey(w.h.deps.companyId, w.taskId))).toBeUndefined();
    expect(fake.updated).toEqual([]);
    expect(await closedAt(w)).toBeUndefined();
  });
});

describe("the notice rows expire", () => {
  const seconds = (w: World) => Math.floor(w.h.clock.now / 1000);

  it("a row has a backstop expiry while the wait goes on (a row that expired would send the same reminder again)", async () => {
    const w = await world();
    await w.wait("PLAN_REVIEW", "WAITING");
    w.days(1.1); await w.sweep();
    const revision = (await readTask(w.h.deps, w.taskId))!.workflow!.revision;
    const row = (await w.h.store.get(staleWaitNotifyKey(w.taskId, revision, "remind:1")))!;
    expect(row[INDEX_EXPIRY_ATTRIBUTE]).toBe(seconds(w) + 400 * 86_400);
  });

  it("every row of a task that closed expires 30 days after the close", async () => {
    const w = await world();
    await idle(w);
    await w.wait("PLAN_REVIEW", "WAITING");
    w.days(1.1); await w.sweep();
    expect(await untilClose(w)).toMatchObject({ closed: 1 });
    const revision = (await readTask(w.h.deps, w.taskId))!.workflow!.revision;
    for (const step of ["remind:1", "closing"] as const) {
      expect((await w.h.store.get(staleWaitNotifyKey(w.taskId, revision, step)))![INDEX_EXPIRY_ATTRIBUTE]).toBe(seconds(w) + 30 * 86_400);
    }
  });

  it("when the wait ends (a later revision writes its own row), the rows of the earlier revisions expire 30 days later", async () => {
    const w = await world();
    await w.wait("PLAN_REVIEW", "WAITING");
    const first = (await readTask(w.h.deps, w.taskId))!.workflow!.revision;
    w.days(1.1); await w.sweep();
    // The owner answered: the next wait is a new revision, with a clock of its own.
    await w.wait("PLAN_REVIEW", "WAITING");
    w.days(1.1); await w.sweep();
    const second = (await readTask(w.h.deps, w.taskId))!.workflow!.revision;
    expect(second).toBeGreaterThan(first);
    expect((await w.h.store.get(staleWaitNotifyKey(w.taskId, first, "remind:1")))![INDEX_EXPIRY_ATTRIBUTE]).toBe(seconds(w) + 30 * 86_400);
    expect((await w.h.store.get(staleWaitNotifyKey(w.taskId, second, "remind:1")))![INDEX_EXPIRY_ATTRIBUTE]).toBe(seconds(w) + 400 * 86_400);
  });
});

describe("a stale-wait row never replaces an ordinary pending row", () => {
  it("keeps the ordinary row of the same person, session and kind as it was, and writes its own beside it", async () => {
    const w = await world();
    await w.wait("PLAN_REVIEW", "WAITING");
    const at = new Date(w.h.clock.now).toISOString();
    const normal = pendingRowKey(w.h.deps.companyId, w.ownerId, w.sessionId, "needs_you");
    await w.h.store.put({ item: { ...normal, entityType: "NOTIFY_PENDING", orgId: w.h.deps.companyId, developerId: w.ownerId, sessionId: w.sessionId, kind: "needs_you", at, doneTargets: ["chat:1"] } });
    w.days(1.1);
    expect(await w.sweep()).toMatchObject({ reminded: 1 });
    const rows = await w.pending();
    expect(rows).toHaveLength(2);
    const ordinary = rows.find((row) => row["sk"] === normal.sk)!;
    expect(ordinary).toMatchObject({ at, doneTargets: ["chat:1"] });
    expect(ordinary["staleWait"]).toBeUndefined();
    expect(rows.find((row) => row["sk"] !== normal.sk)).toMatchObject({ sk: `${normal.sk}~stale-wait`, staleWait: "remind:1" });
    // A later reminder replaces only the reminder's own row.
    w.days(2);
    expect(await w.sweep()).toMatchObject({ reminded: 1 });
    const after = await w.pending();
    expect(after).toHaveLength(2);
    expect(after.find((row) => row["sk"] === normal.sk)).toMatchObject({ at, doneTargets: ["chat:1"] });
    expect(after.find((row) => row["sk"] !== normal.sk)).toMatchObject({ staleWait: "remind:3" });
  });

  it("tells the two as one message with the reminder's words, and clears both rows", async () => {
    const w = await world();
    await w.wait("PLAN_REVIEW", "WAITING");
    await w.h.store.put({ item: { ...pendingRowKey(w.h.deps.companyId, w.ownerId, w.sessionId, "needs_you"), entityType: "NOTIFY_PENDING", orgId: w.h.deps.companyId, developerId: w.ownerId, sessionId: w.sessionId, kind: "needs_you", at: new Date(w.h.clock.now).toISOString() } });
    w.days(1.1); await w.sweep();
    const registry = createAdapterRegistry();
    const adapter = new FakeChannelAdapter();
    registry.register("channel", "examplechat", adapter);
    await writeNotifyPrefs({ store: w.h.store, now: () => new Date(w.h.clock.now) }, w.h.deps.companyId, w.ownerId, { targets: [{ channel: "examplechat", conversation: { channel: "examplechat", tenant: "team1", space: "room1", thread: "main" } }], muted: false });
    w.h.clock.advance(60 * 60);
    await drainWebSink({ store: w.h.store, registry, now: () => w.h.clock.now, log: () => undefined, link: (session) => `https://example.test/sessions/${session.sessionId}` });
    expect(adapter.delivered).toHaveLength(1);
    expect(JSON.stringify(adapter.delivered[0])).toContain("It has waited a day.");
    expect(await w.pending()).toHaveLength(0);
  });

  it("reads a row with a reminder's note on an ordinary key (or the other way round) as nothing", async () => {
    const w = await world();
    await w.wait("PLAN_REVIEW", "WAITING");
    const normal = pendingRowKey(w.h.deps.companyId, w.ownerId, w.sessionId, "needs_you");
    const base = { entityType: "NOTIFY_PENDING", orgId: w.h.deps.companyId, developerId: w.ownerId, sessionId: w.sessionId, kind: "needs_you", at: new Date(w.h.clock.now).toISOString() };
    await w.h.store.put({ item: { ...normal, ...base, staleWait: "remind:1" } });
    await w.h.store.put({ item: { ...normal, sk: `${normal.sk}~stale-wait`, ...base } });
    const registry = createAdapterRegistry();
    const adapter = new FakeChannelAdapter();
    registry.register("channel", "examplechat", adapter);
    await writeNotifyPrefs({ store: w.h.store, now: () => new Date(w.h.clock.now) }, w.h.deps.companyId, w.ownerId, { targets: [{ channel: "examplechat", conversation: { channel: "examplechat", tenant: "team1", space: "room1", thread: "main" } }], muted: false });
    w.h.clock.advance(60 * 60);
    await drainWebSink({ store: w.h.store, registry, now: () => w.h.clock.now, log: () => undefined, link: () => undefined });
    expect(adapter.delivered).toHaveLength(0);
  });
});

// Fresh review (Q3, 2026-12-09): holes found by attack. Each fails on 6defd1d94.
describe("review: the close never races a resume, and a stale marker never closes a pull request nobody asked to close", () => {
  it("a person who resumes the task after the sweep's last read and before the close commits keeps the task, and the step that started is not interrupted", async () => {
    const w = await world();
    await idle(w);
    await w.wait("PLAN_REVIEW", "WAITING");
    w.days(13.1); await w.sweep();
    w.days(1.1);
    // The owner approves the plan in the gap between the sweep's fresh read (sweep.ts closeStaleTask) and the close's own transaction (just before it commits): a new revision and a running IMPLEMENT step on the workspace.
    const resumedOp = randomUUID();
    const put = w.h.store.put.bind(w.h.store), transact = w.h.store.transact.bind(w.h.store);
    let resumed = false;
    const closing = (items: Parameters<typeof transact>[0]) => items.some((item) => item.kind === "update" && item.key.sk === taskKey(w.taskId).sk && item.key.pk === taskKey(w.taskId).pk && JSON.stringify(item.ops).includes("closedAt"));
    w.h.store.transact = (async (items: Parameters<typeof transact>[0]) => {
      if (!resumed && closing(items)) {
        resumed = true;
        const now = new Date(w.h.clock.now).toISOString();
        await put({ item: { ...operationKey(w.h.deps.companyId, w.task.workspaceId, resumedOp), entityType: "OPERATION", companyId: w.h.deps.companyId, orgId: w.h.deps.companyId, id: resumedOp, workspaceId: w.task.workspaceId, kind: "task", workflowMode: "IMPLEMENT", status: "RUNNING", fence: 1, eventSequence: 0, createdAt: now, updatedAt: now } });
        await w.h.store.update({ key: workspaceKey(w.h.deps.companyId, w.task.workspaceId), ops: [change.set("status", "RUNNING"), change.set("activeOperationId", resumedOp)] });
        await w.wait("IMPLEMENT", "RUNNING");
      }
      return transact(items);
    });
    await w.sweep();
    expect(resumed).toBe(true);
    expect(await closedAt(w)).toBeUndefined();
    expect((await w.h.store.get(operationKey(w.h.deps.companyId, w.task.workspaceId, resumedOp)))?.["status"]).toBe("RUNNING");
  });

  it("a marker left by a close that did not happen never closes the pull request of a later close that did not ask for it", async () => {
    const fake = hostWith({ "7": { state: "open", sourceBranch: "rovara/task-7" } });
    const w = await world({ codeHosts: fake.registry });
    await withPullRequests(w.h, w.task.workspaceId, [{ number: 7 }]);
    // An auto-close (or a ticked dialog) wrote its marker and then failed before the task closed (WORKSPACE_BUSY, a crash).
    await markPullRequestsToClose(w.h.deps, (await readTask(w.h.deps, w.taskId))!);
    w.h.clock.advance(10 * 60);
    // Within the hour the owner closes the task themself and leaves the box unticked.
    await w.h.flow.close(w.h.owner, w.taskId, { requestId: newRequestId() });
    expect(await closedAt(w)).toBeDefined();
    w.h.clock.advance(6 * 60);
    await w.sweep();
    expect(fake.updated).toEqual([]);
    expect(await rowState(w, 7)).toBe("open");
  });
});

describe("review: two closes at once", () => {
  it("two passes that close the same task at once (an overrun schedule, or a person's close beside the sweep) leave one comment on its pull request", async () => {
    const states: Record<string, { state: "open" | "closed" | "merged"; sourceBranch: string }> = { "7": { state: "open", sourceBranch: "rovara/task-7" } };
    const fake = hostWith(states, { update: async (id) => { states[id]!.state = "closed"; } });
    const w = await world({ codeHosts: fake.registry });
    await withPullRequests(w.h, w.task.workspaceId, [{ number: 7 }]);
    const task = (await readTask(w.h.deps, w.taskId))!;
    await Promise.all([
      closeLoadedTask(w.h.deps, task, "stale-wait", "system", { closePullRequests: true }),
      closeLoadedTask(w.h.deps, task, "stale-wait", "system", { closePullRequests: true }),
    ]);
    expect(await closedAt(w)).toBeDefined();
    expect(fake.commented).toHaveLength(1);
  });
});

/** A channel the owner is told in, and a delivery sweep one hour on. */
async function chat(w: World) {
  const registry = createAdapterRegistry();
  const adapter = new FakeChannelAdapter();
  registry.register("channel", "examplechat", adapter);
  const prefs = { targets: [{ channel: "examplechat", conversation: { channel: "examplechat", tenant: "team1", space: "room1", thread: "main" } }], muted: false };
  const setPrefs = (extra: Record<string, unknown> = {}) => writeNotifyPrefs({ store: w.h.store, now: () => new Date(w.h.clock.now) }, w.h.deps.companyId, w.ownerId, { ...prefs, ...extra });
  const deliver = async () => { w.h.clock.advance(60 * 60); await drainWebSink({ store: w.h.store, registry, now: () => w.h.clock.now, log: () => undefined, link: (session) => `https://example.test/sessions/${session.sessionId}` }); };
  return { adapter, setPrefs, deliver };
}

describe("the notice that a task closes tomorrow is not held", () => {
  it("goes through quiet hours at once, while a reminder of the same person waits for them to end", async () => {
    const w = await world({ inspection: "clean" });
    await w.wait("PLAN_REVIEW", "WAITING");
    const { adapter, setPrefs, deliver } = await chat(w);
    // Quiet all day (every minute but one).
    await setPrefs({ quietHours: { start: "00:00", end: "23:59" }, timeZone: "UTC" });
    w.days(1.1); await w.sweep();
    await deliver();
    expect(adapter.delivered).toHaveLength(0);
    expect((await w.pending())[0]).toMatchObject({ staleWait: "remind:1" });
    w.days(12); await w.sweep();
    await deliver();
    expect(adapter.delivered).toHaveLength(1);
    expect(JSON.stringify(adapter.delivered[0])).toContain("closes tomorrow");
    expect(await closedAt(w)).toBeUndefined();
  });

  it("and not for a daily digest either", async () => {
    const w = await world({ inspection: "clean" });
    await w.wait("PLAN_REVIEW", "WAITING");
    const { adapter, setPrefs, deliver } = await chat(w);
    // A digest at 23:30 UTC that has already gone today: everything else waits for tomorrow's.
    await setPrefs({ digestAt: "23:30", timeZone: "UTC" });
    w.days(13.1); await w.sweep();
    await deliver();
    expect(JSON.stringify(adapter.delivered)).toContain("closes tomorrow");
  });
});

describe("the notice goes only to a task that would close", () => {
  it("a task whose work cannot be shown published gets the honest final reminder at 13 days, never 'closes tomorrow'", async () => {
    const w = await world();
    await w.wait("WAIT_FOR_MERGE", "WAITING", NOT_PUBLISHED);
    await idle(w);
    const { adapter, setPrefs, deliver } = await chat(w);
    await setPrefs();
    w.days(13.1);
    expect(await w.sweep()).toMatchObject({ noticed: 0, skippedUnpublished: 1 });
    await deliver();
    const told = JSON.stringify(adapter.delivered);
    expect(told).toContain("Rovara will not close it");
    expect(told).not.toContain("closes tomorrow");
    expect(w.events("task_flow.stale_wait_close_notice")).toHaveLength(0);
  });

  it("a task shown published gets the notice, and one that stopped being so by the close gets the final reminder instead of the close", async () => {
    const w = await world();
    await idle(w);
    await w.wait("PLAN_REVIEW", "WAITING");
    w.days(13.1);
    expect(await w.sweep()).toMatchObject({ noticed: 1 });
    // Code was built on the workspace meanwhile (a coding run recorded): no longer shown to be published.
    await w.h.store.put({ item: { ...operationKey(w.h.deps.companyId, w.task.workspaceId, randomUUID()), entityType: "OPERATION", companyId: w.h.deps.companyId, orgId: w.h.deps.companyId, id: randomUUID(), workspaceId: w.task.workspaceId, kind: "publish", status: "SUCCEEDED", fence: 1, eventSequence: 0, createdAt: new Date(w.h.clock.now).toISOString(), updatedAt: new Date(w.h.clock.now).toISOString() } });
    w.days(1.1);
    expect(await w.sweep()).toMatchObject({ closed: 0, skippedUnpublished: 1 });
    expect(await closedAt(w)).toBeUndefined();
  });
});

describe("a held row is told only for the wait it is about", () => {
  it("drops a reminder whose wait moved on (the person answered and a new wait of the same kind began)", async () => {
    const w = await world();
    await w.wait("PLAN_REVIEW", "WAITING");
    const { adapter, setPrefs, deliver } = await chat(w);
    await setPrefs();
    w.days(1.1); await w.sweep();
    expect((await w.pending())[0]).toMatchObject({ staleWait: "remind:1" });
    // The owner answered; a new plan waits at a new revision before the delivery sweep ran.
    await w.wait("PLAN_REVIEW", "WAITING");
    await deliver();
    expect(adapter.delivered).toHaveLength(0);
    expect(await w.pending()).toHaveLength(0);
  });

  it("still tells it while the task is in that wait, and drops it once the task is closed", async () => {
    const w = await world();
    await w.wait("PLAN_REVIEW", "WAITING");
    const { adapter, setPrefs, deliver } = await chat(w);
    await setPrefs();
    w.days(1.1); await w.sweep();
    await deliver();
    expect(adapter.delivered).toHaveLength(1);
    const closed = await world();
    await closed.wait("PLAN_REVIEW", "WAITING");
    const again = await chat(closed);
    await again.setPrefs();
    closed.days(1.1); await closed.sweep();
    await closeLoadedTask(closed.h.deps, (await readTask(closed.h.deps, closed.taskId))!, "x", "person", {});
    await again.deliver();
    expect(again.adapter.delivered).toHaveLength(0);
  });

  it("a row that carries no revision is not one of ours: it is read as nothing", async () => {
    const w = await world();
    await w.wait("PLAN_REVIEW", "WAITING");
    const normal = pendingRowKey(w.h.deps.companyId, w.ownerId, w.sessionId, "needs_you");
    await w.h.store.put({ item: { ...normal, sk: `${normal.sk}~stale-wait`, entityType: "NOTIFY_PENDING", orgId: w.h.deps.companyId, developerId: w.ownerId, sessionId: w.sessionId, kind: "needs_you", at: new Date(w.h.clock.now).toISOString(), staleWait: "remind:1" } });
    const { adapter, setPrefs, deliver } = await chat(w);
    await setPrefs();
    await deliver();
    expect(adapter.delivered).toHaveLength(0);
  });
});

describe("the closed line only claims a branch that exists", () => {
  it("says the branch is kept when the task had a pull request", async () => {
    const fake = hostWith({ "7": { state: "open", sourceBranch: "rovara/task-7" } });
    const w = await world({ codeHosts: fake.registry });
    await idle(w);
    await withPullRequests(w.h, w.task.workspaceId, [{ number: 7 }]);
    await w.wait("WAIT_FOR_MERGE", "WAITING", PUBLISHED);
    expect(await untilClose(w)).toMatchObject({ closed: 1 });
    const lines = (await w.h.store.query({ pk: agentSessionKey(w.h.deps.companyId, w.sessionId, "EVENT#").pk, sk: { op: "beginsWith", prefix: "EVENT#" } })).items;
    expect(lines.map((line) => line["text"])).toContain("Closed because it waited 14 days for a person. Its branch is kept, and a pull request can be reopened.");
  });
});

describe("a long list of open sessions is covered inside a day", () => {
  it("20,000 open sessions, 500 of them waiting: every waiting task has its day-1 reminder within one day of becoming due", async () => {
    const w = await world();
    await w.wait("PLAN_REVIEW", "WAITING");
    const waiting = (await w.h.store.get(taskKey(w.taskId)))!;
    const meta = (await w.h.store.get(agentSessionKey(w.h.deps.companyId, w.sessionId, "META")))!;
    const open = (await w.h.store.get(openAgentSessionKey(w.h.deps.companyId, w.sessionId)))!;
    const again = (text: string, from: string, to: string): string => text.split(from).join(to);
    const ids: string[] = [];
    const puts: Promise<unknown>[] = [];
    for (let i = 0; i < 20_000; i += 1) {
      const taskId = randomUUID(), sessionId = taskSessionId(taskId);
      // 500 of them wait on a person (a copy of the real waiting task); the others have a session and no task that waits.
      if (i % 40 === 0) {
        ids.push(taskId);
        const clone = (doc: Record<string, unknown>) => JSON.parse(again(again(again(JSON.stringify(doc), w.taskId, taskId), w.sessionId, sessionId), w.taskId, taskId)) as never;
        puts.push(w.h.store.put({ item: clone(waiting) }), w.h.store.put({ item: clone(meta) }), w.h.store.put({ item: clone(open) }));
      } else {
        puts.push(w.h.store.put({ item: { ...openAgentSessionKey(w.h.deps.companyId, sessionId), entityType: "OPEN_AGENT_SESSION", orgId: w.h.deps.companyId, sessionId, taskId } }));
      }
      if (puts.length >= 600) await Promise.all(puts.splice(0));
    }
    await Promise.all(puts);
    expect(ids).toHaveLength(500);
    // The day-1 reminder falls due; passes run every 15 minutes for one day.
    w.days(1.01);
    let passes = 0;
    const reminded = async () => { let n = 0; for (const id of ids) if ((await w.h.store.get(staleWaitNotifyKey(id, waiting["workflow"] ? (waiting["workflow"] as { revision: number }).revision : 0, "remind:1"))) !== undefined) n += 1; return n; };
    while (passes < 96 && (await reminded()) < 500) { await w.sweep(); w.h.clock.advance(15 * 60); passes += 1; }
    expect(await reminded()).toBe(500);
    expect(passes).toBeLessThan(96);
  }, 240_000);
});

describe("PV2 (owner 2026-12-23): a pull request OPEN only by the merge observation's confirm fact is never stale-closed", () => {
  const DIGEST = "d".repeat(64), HEAD = "a".repeat(40), TREE = "7".repeat(40);
  const openPullRequest = { repositoryId: "demo", number: 1, url: "https://examplehost/example/demo/pull/1", headSha: HEAD, headTreeSha: TREE, candidateDigest: DIGEST, required: true, state: "OPEN" };
  /** The task waits for the merge with its one pull request OPEN and the workspace idle: all its work published by the workflow's record. `confirmed`: that OPEN came from the confirm fact (the task is marked). */
  async function waitingForMerge(confirmed: boolean) {
    const w = await world();
    await w.h.store.update({ key: workspaceKey(w.h.deps.companyId, w.task.workspaceId), ops: [change.set("status", "READY"), change.set("activeOperationId", null)] });
    await w.wait("WAIT_FOR_MERGE", "WAITING", { candidate: { digest: DIGEST, repositories: [{ repositoryId: "demo", treeSha: TREE }] }, pullRequests: [openPullRequest] });
    if (confirmed) await w.h.store.update({ key: taskKey(w.taskId), ops: [change.set("pullRequestOpenConfirmed", { repositoryId: "demo", number: 1, headSha: HEAD, at: new Date(w.h.clock.now).toISOString() })] });
    return w;
  }

  it("a confirmed task gets no 'closes tomorrow' notice and is never closed, even 15 and 30 days later; it gets the one last reminder, as before PV2", async () => {
    const w = await waitingForMerge(true);
    w.days(13.1);
    expect(await w.sweep()).toMatchObject({ closed: 0, noticed: 0, skippedUnpublished: 1 });
    expect(w.events("task_flow.stale_wait_close_notice")).toHaveLength(0);
    w.days(2);
    expect(await w.sweep()).toMatchObject({ closed: 0, noticed: 0 });
    w.days(15);
    expect(await w.sweep()).toMatchObject({ closed: 0, noticed: 0 });
    expect(await closedAt(w)).toBeUndefined();
    expect(w.events("task_flow.stale_close_skipped_unpublished")).toEqual([expect.objectContaining({ taskId: w.taskId, reason: "unchecked" })]);
  });

  it("even with its volume released (which a confirmed task may be): never closed", async () => {
    const w = await waitingForMerge(true);
    await w.h.store.update({ key: workspaceKey(w.h.deps.companyId, w.task.workspaceId), ops: [change.set("volumeReleasedAt", new Date(w.h.clock.now).toISOString())] });
    w.days(13.1); await w.sweep();
    w.days(2); await w.sweep();
    expect(await closedAt(w)).toBeUndefined();
    expect(w.events("task_flow.stale_wait_close_notice")).toHaveLength(0);
  });

  it("a task published the normal way is unchanged: the notice at 13 days, the close after it stood a day", async () => {
    const w = await waitingForMerge(false);
    w.days(13.1);
    expect(await w.sweep()).toMatchObject({ noticed: 1 });
    w.days(1.1);
    expect(await w.sweep()).toMatchObject({ closed: 1 });
    expect(await closedAt(w)).toBeDefined();
  });

  it("the confirm fact landing after the published-work check and before the close (it moves no revision): the task is not closed and its pull request stays open", async () => {
    const w = await world({ inspection: "clean" });
    await w.wait("WAIT_FOR_MERGE", "WAITING", { candidate: { digest: DIGEST, repositories: [{ repositoryId: "demo", treeSha: TREE }] }, pullRequests: [{ ...openPullRequest, state: "UNKNOWN" }] });
    w.days(13.1);
    expect(await w.sweep()).toMatchObject({ noticed: 1 });
    w.days(1.1);
    // The decision is made (the retained inspection says clean), then the merge observation's confirm fact lands, then the close is attempted.
    const inspect = w.h.deps.closeInspection!.retained.bind(w.h.deps.closeInspection!);
    w.h.deps.closeInspection!.retained = async (input) => {
      await w.h.store.update({ key: taskKey(w.taskId), ops: [change.set("pullRequestOpenConfirmed", { repositoryId: "demo", number: 1, headSha: HEAD, at: new Date(w.h.clock.now).toISOString() })] });
      return inspect(input);
    };
    expect(await w.sweep()).toMatchObject({ closed: 0 });
    expect(await closedAt(w)).toBeUndefined();
    expect(w.events("task_flow.stale_wait_closed")).toHaveLength(0);
    expect(w.events("task_flow.stale_close_skipped_unpublished")).toEqual([expect.objectContaining({ taskId: w.taskId, reason: "unchecked" })]);
    expect(await w.h.store.get(closePullRequestsPendingKey(w.h.deps.companyId, w.taskId))).toBeUndefined();
  });

  it("a confirmed task Rovara later pushes a fix to (a new recorded head, a new wait) is published the normal way and judged as before", async () => {
    const w = await waitingForMerge(true);
    await w.wait("WAIT_FOR_MERGE", "WAITING", { pullRequests: [{ ...openPullRequest, headSha: "e".repeat(40), headTreeSha: "8".repeat(40) }] });
    w.days(13.1);
    expect(await w.sweep()).toMatchObject({ noticed: 1 });
    w.days(1.1);
    expect(await w.sweep()).toMatchObject({ closed: 1 });
  });
});

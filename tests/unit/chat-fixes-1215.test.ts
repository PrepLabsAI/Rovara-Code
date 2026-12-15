// Chat fixes of the 15 Dec beta end-to-end run (Slack and Linear):
//   - a task that waits in its person's line carries the caller's fence (a Slack thread's guard row), so the thread's later replies are the task's and not new questions;
//   - a ticket whose task only queued is told it queued (and followed), never "the start was refused";
//   - the status line that points at a loud reply is sent after that reply, and never alone.
import { describe, expect, it } from "vitest";
import { sharedTaskKey, type SlackThread, type TaskView } from "@agentx/contracts";
import { createNotifier, documentSeenStore, renderMessage, type Binding, type Sink } from "../../packages/broker/src/core/notifier/index.js";
import { NOTICE_CLAIM_STALE_MS } from "../../packages/broker/src/core/notifier/seen-store.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { withStartFence, withStartFenceExtras } from "../../packages/broker/src/core/task-flow/start-fence.js";
import { slackThreadGuardItem } from "../../packages/broker/src/aws/slack-core-start.js";
import { ingestIntake } from "../../packages/broker/src/core/intake/engine.js";
import { intakePortsOf } from "../../packages/broker/src/core/intake/wiring.js";
import { createSessionStartExtras } from "../../packages/broker/src/core-host/app/session-start.js";
import { sessionForSurface } from "../../packages/broker/src/core/sessions/bindings.js";
import { taskSessionId } from "../../packages/broker/src/core/sessions/create.js";
import { createHarness, newRequestId } from "../support/task-flow-harness.js";
import { testOwnerPrincipal } from "../support/test-owner.js";

describe("a queued Slack task has its thread's guard row", () => {
  const THREAD: SlackThread = { teamId: "T0AAAAAAAAA", channelId: "C0123456789", threadTs: "1700000000.000100" };
  const thread = (n: number): SlackThread => ({ ...THREAD, threadTs: `1700000000.00${String(n).padStart(4, "0")}` });

  /** The harness as the deployed host composes it: the session's extras with the call's fence. */
  const hosted = (h: ReturnType<typeof createHarness>): void => { h.deps.startExtras = withStartFenceExtras(createSessionStartExtras(h.deps.companyId)); };

  async function started(h: ReturnType<typeof createHarness>, at: SlackThread, text: string) {
    const requestId = newRequestId();
    // A Slack person's id is the hashed kind the guard row's schema reads.
    const person = { ...h.owner, principal: testOwnerPrincipal({ companyId: h.deps.companyId, personId: "a".repeat(64) }) };
    return await withStartFence((extras) => [slackThreadGuardItem({ thread: at, companyId: h.deps.companyId, requestId }, extras)], () => h.flow.start(person, { requestId, project: "payments", instructions: text, workflow: true }));
  }

  it("a start made while every place is taken is queued with the thread's guard row, which names the queued task", async () => {
    const h = createHarness({ limits: { member: 1, organization: 5 }, understandFirst: true });
    hosted(h);
    await h.registerProject();
    const first = await started(h, thread(1), "first");
    expect(first.queued).toBeUndefined();
    const waiting = await started(h, thread(2), "second");
    expect(waiting.queued).toMatchObject({ position: 1 });
    const row = await h.store.get(sharedTaskKey(thread(2)));
    expect(row).toMatchObject({ entityType: "SHARED_TASK", taskId: waiting.task.taskId, workflowThread: true, companyId: h.deps.companyId });
    // The first, unqueued start still has its own.
    expect(await h.store.get(sharedTaskKey(thread(1)))).toMatchObject({ taskId: first.task.taskId });
  });

  it("a second task cannot be queued into a thread that already has one (the guard row is absent-only for a queued start too)", async () => {
    const h = createHarness({ limits: { member: 1, organization: 5 }, understandFirst: true });
    hosted(h);
    await h.registerProject();
    await started(h, thread(1), "first");
    await started(h, thread(2), "second");
    await expect(started(h, thread(2), "third")).rejects.toThrow();
  });

  it("a queued task started from the line during another Slack start never takes that start's thread (the caller's fence is not the queued task's)", async () => {
    const h = createHarness({ limits: { member: 1, organization: 5 }, understandFirst: true });
    hosted(h);
    await h.registerProject();
    await started(h, thread(1), "first");
    const waiting = await started(h, thread(2), "second");
    expect(waiting.queued).toMatchObject({ position: 1 });
    // A place opens (the limit is raised); the next Slack start lets the older queued task go first, inside its own call.
    h.deps.limits = { member: 2, organization: 5 };
    const third = await started(h, thread(3), "third");
    // The queued task keeps its own thread; the new thread's row names the new task, never the one started from the line.
    expect(await h.store.get(sharedTaskKey(thread(2)))).toMatchObject({ taskId: waiting.task.taskId });
    expect(await h.store.get(sharedTaskKey(thread(3)))).toMatchObject({ taskId: third.task.taskId });
    expect(third.task.taskId).not.toBe(waiting.task.taskId);
  });
});

describe("a ticket whose task only queued is not told the start was refused", () => {
  it("answers started with the queue flag and the session the task will have, and the ticket's binding is written when the task leaves the line", async () => {
    const h = createHarness({ limits: { member: 1, organization: 5 }, understandFirst: true });
    h.deps.startExtras = createSessionStartExtras(h.deps.companyId);
    await h.registerProject();
    const ports = intakePortsOf({ store: h.store, companyId: h.deps.companyId, now: () => h.clock.now, identity: { getPrincipal: async () => h.owner.principal, resolveExternalAccount: async () => h.owner.principal }, access: h.deps.access, flow: h.flow, owner: h.owner.principal, fenceKey: Buffer.alloc(32, 4) });
    const ticket = (id: string) => ({ orgId: h.deps.companyId, project: "payments", channel: "tracker" as const, externalRef: { system: "linear", id, url: `https://linear.app/acme/issue/${id}` }, title: `Ticket ${id}`, body: `Ticket ${id}`, actor: { kind: "person" as const, account: { provider: "linear", tenant: "", accountId: "person" } } });
    // The first ticket takes the person's only place; the second finds it taken and waits in line.
    const one = await ingestIntake(ports, ticket("issue-1"));
    expect(one.outcome).toBe("started");
    const two = await ingestIntake(ports, ticket("issue-2"));
    expect(two).toMatchObject({ outcome: "started", queued: true });
    if (two.outcome !== "started") throw new Error("not started");
    expect(two.sessionId).toBe(taskSessionId(two.taskId));
    // Nothing is yet bound (the session is made when the task takes its place); closing the first gives it the place, and the start writes the session and the ticket's binding together.
    expect(await sessionForSurface(h.store, h.deps.companyId, { kind: "tracker_item", system: "linear", id: "issue-2", url: "https://linear.app/acme/issue/issue-2" })).toBeUndefined();
    if (one.outcome !== "started") throw new Error("not started");
    await h.flow.close(h.owner, one.taskId);
    const bound = await sessionForSurface(h.store, h.deps.companyId, { kind: "tracker_item", system: "linear", id: "issue-2", url: "https://linear.app/acme/issue/issue-2" });
    expect(bound?.sessionId).toBe(two.sessionId);
  });
});

describe("the status line that points at a loud reply never stands alone", () => {
  const TASK = "11111111-2222-4333-8444-555555555555";
  const base: TaskView = {
    id: TASK, version: 1, project: { id: "p_1", name: "Orders web" }, source: { kind: "slack", requestedBy: { id: "u_1", name: "Dana" } }, asked: "add a CSV export button", title: "Add CSV export to the orders page",
    stage: "plan", status: "working", headline: "Planning the change.", move: { who: "rovara" }, secondary: [],
    proof: { level: "not_proven", requirements: [], checks: [], pictures: [], notChecked: [] }, cost: { spentUsd: 0.1, limitUsd: 5 }, prs: [], proofHere: "Proof here: tests and pictures. Not CI.", updatedAt: "2026-12-10T20:00:00Z",
  };
  const needs: TaskView = { ...base, version: 2, status: "needs_you", headline: "Questions about the request need answers. Answer them.", move: { who: "you" }, wait: { code: "QUESTION" } };
  const binding: Binding = { kind: "slack", ref: "T1/C1/1.1", conversation: { channel: "slack", tenant: "T1", space: "C1", thread: "1.1" }, ctx: { taskUrl: "https://app.rovara.example/s/ses_1", mention: "<@U1>" } };

  function run(options: { loud?: "fail" | "refuse"; claimFails?: boolean }) {
    const store = new MemoryDocumentStore();
    const real = documentSeenStore(store, () => 1_000);
    const seen = options.claimFails === true ? { ...real, claim: async () => { throw new Error("throttled"); } } : real;
    const said: string[] = [];
    const sink: Sink = {
      async send(_b, notice) {
        if (notice.target !== "slack") return;
        if (notice.why === "loud" && options.loud === "fail") throw new Error("down");
        if (notice.why === "loud" && options.loud === "refuse") throw Object.assign(new Error("gone"), { code: "channel_not_found" });
        said.push(`${notice.mode}:${notice.message.text}`);
      },
    };
    let view: TaskView = base;
    const notifier = createNotifier({ viewOf: async () => view, bindings: async () => [binding], seen, sinks: { slack: sink }, now: () => 1_000, log: () => undefined });
    return { said, notifier, move: () => { view = needs; } };
  }

  it("a reply that cannot be sent leaves no pointer: the run fails with nothing said, so the retry says both", async () => {
    const w = run({ loud: "fail" });
    await w.notifier.notify(TASK);
    w.said.length = 0;
    w.move();
    expect(await w.notifier.notify(TASK)).toMatchObject({ failed: 1 });
    expect(w.said.filter((line) => line.includes("see the message below"))).toEqual([]);
  });

  it("a claim that cannot be made (the store throws) leaves no pointer either", async () => {
    const w = run({ claimFails: true });
    await w.notifier.notify(TASK);
    w.said.length = 0;
    w.move();
    await w.notifier.notify(TASK);
    expect(w.said.filter((line) => line.includes("see the message below"))).toEqual([]);
  });

  it("a reply refused for good (the channel is gone) leaves the status line saying the whole message, not a pointer to nothing", async () => {
    const w = run({ loud: "refuse" });
    await w.notifier.notify(TASK);
    w.said.length = 0;
    w.move();
    await w.notifier.notify(TASK);
    expect(w.said).toHaveLength(1);
    expect(w.said[0]).toContain(needs.headline);
    expect(w.said[0]).not.toContain("see the message below");
  });

  it("when the reply is sent, the pointer follows it", async () => {
    const w = run({});
    await w.notifier.notify(TASK);
    w.said.length = 0;
    w.move();
    await w.notifier.notify(TASK);
    expect(w.said.map((line) => line.split(":")[0])).toEqual(["post", "edit"]);
    expect(w.said[1]).toContain("see the message below");
  });
});

describe("a pointer is sent only by the run that holds the reply it points at, and only for a task that has stopped (beta 2026-12-15: 'Stopped: see the message below.' seconds after the start)", () => {
  const TASK = "11111111-2222-4333-8444-555555555555";
  const base: TaskView = {
    id: TASK, version: 1, project: { id: "p_1", name: "Orders web" }, source: { kind: "slack", requestedBy: { id: "u_1", name: "Dana" } }, asked: "add a CSV export button", title: "Add CSV export to the orders page",
    stage: "plan", status: "working", headline: "Planning the change.", move: { who: "rovara" }, secondary: [],
    proof: { level: "not_proven", requirements: [], checks: [], pictures: [], notChecked: [] }, cost: { spentUsd: 0, limitUsd: 5 }, prs: [], proofHere: "Proof here: tests and pictures. Not CI.", updatedAt: "2026-12-15T12:00:00Z",
  };
  const stopped: TaskView = { ...base, version: 2, status: "stopped", headline: "Stopped: Your company reached today's AI spending limit.", move: { who: "you" } };
  const binding: Binding = { kind: "slack", ref: "T1/C1/1.1", conversation: { channel: "slack", tenant: "T1", space: "C1", thread: "1.1" }, ctx: { taskUrl: "https://app.rovara.example/s/ses_1", mention: "<@U1>" } };
  const loudKey = `reply:${TASK}:stopped:${""}:2`;

  function world() {
    const store = new MemoryDocumentStore();
    let clock = 1_000;
    const seen = documentSeenStore(store, () => clock);
    const said: string[] = [];
    const sink: Sink = { async send(_b, notice) { if (notice.target === "slack") said.push(`${notice.mode}:${notice.message.text}`); } };
    let view: TaskView = base;
    const notifier = createNotifier({ viewOf: async () => view, bindings: async () => [binding], seen, sinks: { slack: sink }, now: () => clock, log: () => undefined });
    return { said, seen, notifier, move: () => { view = stopped; }, later: (ms: number) => { clock += ms; } };
  }

  it("a reply whose holder died is still owed, and a run after the claim went stale sends the reply and then the pointer (it is never lost)", async () => {
    const w = world();
    await w.notifier.notify(TASK);
    w.said.length = 0;
    w.move();
    // The holder took the reply and died before its send: it never gives the claim back.
    expect(await w.seen.claim!(TASK, binding, loudKey)).toBe(true);
    // A run that finds it taken sends nothing, but the place is still owed (the notices pass comes back for it).
    expect(await w.notifier.notify(TASK)).toMatchObject({ failed: 0, sent: 0, owed: 1 });
    expect(w.said).toEqual([]);
    // Once the claim is stale the next run takes it and says both, in order, and nothing is owed any more.
    w.later(NOTICE_CLAIM_STALE_MS + 1);
    expect(await w.notifier.notify(TASK)).toMatchObject({ failed: 0, owed: 0 });
    expect(w.said.map((line) => line.split(":")[0])).toEqual(["post", "edit"]);
    expect(w.said[1]).toBe("edit:Stopped: see the message below.");
  });

  it("a status message of a task that is working, waiting or queued never reads 'see the message below'", () => {
    for (const status of ["working", "waiting", "queued"] as const) {
      expect(renderMessage({ ...base, status }, { actionsBelow: true }).text, status).not.toContain("see the message below");
    }
    expect(renderMessage(stopped, { actionsBelow: true }).text).toBe("Stopped: see the message below.");
  });

  it("a run that finds the reply taken by another run sends no pointer and tells the place nothing, so the run that holds the reply sends both, in order", async () => {
    const w = world();
    await w.notifier.notify(TASK);
    w.said.length = 0;
    w.move();
    // Another run holds the loud reply (its send is still in flight): this run must not point at it.
    expect(await w.seen.claim!(TASK, binding, loudKey)).toBe(true);
    expect(await w.notifier.notify(TASK)).toMatchObject({ failed: 0, sent: 0, owed: 1 });
    expect(w.said).toEqual([]);
    // The other run's send failed and it gave the reply back: the retry sends the reply, then the pointer.
    await w.seen.release!(TASK, binding, loudKey);
    await w.notifier.notify(TASK);
    expect(w.said.map((line) => line.split(":")[0])).toEqual(["post", "edit"]);
    expect(w.said[1]).toBe("edit:Stopped: see the message below.");
  });
});

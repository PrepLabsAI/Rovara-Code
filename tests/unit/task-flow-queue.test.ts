// A start made while every one of the person's open-task places is taken waits in line instead of being refused: the task is made queued (quote and limit fixed then, nothing held, nothing spent), starts by itself when a
// place is given back (oldest first), can be cancelled free at any time, is held to a queue of five a person, and is checked again when it starts (a task that can no longer start is stopped with the reason, never started over a limit).
import { describe, expect, it } from "vitest";
import { agentXError, change, taskStatusText, type Admission, type AdmissionRequest, type JsonValue, type TransactItem } from "@agentx/contracts";
import { SONNET_RATES } from "../support/estimate-stages.js";
import { createHarness, newRequestId, type Harness } from "../support/task-flow-harness.js";
import { taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask, taskViewOf } from "../../packages/broker/src/core/task-flow/reads.js";
import { developerTaskView, readsOwnQueue } from "../../packages/broker/src/core-host/app/task-view.js";
import { releaseFinishedPlace } from "../../packages/broker/src/core/task-flow/finished-slots.js";
import { startTask } from "../../packages/broker/src/core/task-flow/start.js";
import { stopTaskOnRequest } from "../../packages/broker/src/core/task-flow/stop-request.js";
import { QUEUE_PER_PERSON_MAX, listQueue, queueCountKey } from "../../packages/broker/src/core/task-flow/task-queue-read.js";
import { standingFactsOf } from "../../packages/broker/src/core/task-view/facts.js";
import { stateOf } from "../../packages/broker/src/core/task-view/state.js";
import { startEstimates } from "../../packages/broker/src/core/cost/start-estimates.js";

const memberCount = async (h: Harness) => (await h.store.get({ pk: "DEVELOPER_LIMIT#local-owner", sk: "MEMBER" }))?.count;
/** Each start is a moment of its own, so the line is in the order they were made. */
const start = (h: Harness, instructions: string, workflow = false) => { h.clock.advance(1); return h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions, ...(workflow ? { workflow: true as const } : {}) }); };
const queueLength = async (h: Harness) => (await listQueue(h.deps, "local-owner", 50)).length;

function recordingAdmission(refuse?: (request: AdmissionRequest) => { code: string; message: string } | undefined): Admission & { asked: string[] } {
  const asked: string[] = [];
  const decide = (request: AdmissionRequest) => {
    asked.push(request.idempotencyKey);
    const refusal = refuse?.(request);
    return refusal === undefined ? { allowed: true as const, reservationId: `res:${request.idempotencyKey}` } : { allowed: false as const, ...refusal };
  };
  return { asked, async admit(request) { return decide(request); }, async stage(request) { return { decision: decide(request), items: [] as readonly TransactItem[] }; }, async settle() {}, async release() {} };
}

describe("a start made while every place is taken waits in line", () => {
  it("answers queued with the place in line and the titles ahead, and makes a task that holds and spends nothing", async () => {
    const admission = recordingAdmission();
    const h = createHarness({ limits: { member: 1, organization: 5 }, admission });
    await h.registerProject();
    const first = await start(h, "first task");
    expect(first.queued).toBeUndefined();
    expect(admission.asked).toHaveLength(1);
    const second = await start(h, "second task");
    const third = await start(h, "third task");
    expect(second.queued).toMatchObject({ position: 1, aheadOf: [] });
    expect(third.queued).toMatchObject({ position: 2, aheadOf: ["second task"] });
    // Nothing was asked of the allowance, no workspace or counter place was taken, no preparation was dispatched.
    expect(admission.asked).toHaveLength(1);
    expect(await memberCount(h)).toBe(1);
    const queued = (await readTask(h.deps, second.task.taskId))!;
    expect(queued.queued).toBeDefined();
    expect(await h.store.get(workspaceKey(h.deps.companyId, queued.workspaceId))).toBeUndefined();
    expect(await h.store.get({ pk: "DEVELOPER_LIMIT#local-owner", sk: `TASK#${second.task.taskId}` })).toBeUndefined();
    expect((await h.flow.get(h.owner, third.task.taskId)).queue).toMatchObject({ position: 2, aheadOf: ["second task"] });
    expect((await h.flow.list(h.owner)).tasks.map((row) => row.taskId)).toEqual(expect.arrayContaining([second.task.taskId, third.task.taskId]));
  });

  it("says Queued in the one status line, with the place in line", async () => {
    const h = createHarness({ limits: { member: 1, organization: 5 } });
    await h.registerProject();
    await start(h, "first");
    await start(h, "second");
    const third = await start(h, "third");
    const facts = await standingFactsOf(h.deps, (await readTask(h.deps, third.task.taskId))!);
    expect(taskStatusText(stateOf(facts).status)).toBe("Queued: 2nd in line. Starts when one of the owner's running tasks finishes");
  });

  it("answers a repeat of the same request with the same queued task", async () => {
    const h = createHarness({ limits: { member: 1, organization: 5 } });
    await h.registerProject();
    await start(h, "first");
    const body = { requestId: newRequestId(), project: "payments", instructions: "again" };
    const one = await h.flow.start(h.owner, body);
    const two = await h.flow.start(h.owner, body);
    expect(two.task.taskId).toBe(one.task.taskId);
    expect(two.duplicate).toBe(true);
    expect(two.queued).toMatchObject({ position: 1, aheadOf: [] });
    expect(await queueLength(h)).toBe(1);
  });

  it("starts the oldest queued task first, one for each place that is given back", async () => {
    const h = createHarness({ limits: { member: 1, organization: 5 } });
    await h.registerProject();
    const running = await start(h, "running");
    const a = await start(h, "a");
    const b = await start(h, "b");
    await h.flow.close(h.owner, running.task.taskId);
    expect((await readTask(h.deps, a.task.taskId))?.queued).toBeUndefined();
    expect((await readTask(h.deps, b.task.taskId))?.queued).toBeDefined();
    expect((await h.flow.get(h.owner, b.task.taskId)).queue).toMatchObject({ position: 1, aheadOf: [] });
    expect(await memberCount(h)).toBe(1);
    // The task that started holds its place for real: a workspace and a marker.
    expect((await h.flow.get(h.owner, a.task.taskId)).queuedStart).toBeDefined();
    expect(await h.store.get({ pk: "DEVELOPER_LIMIT#local-owner", sk: `TASK#${a.task.taskId}` })).toBeDefined();
    await h.flow.close(h.owner, a.task.taskId);
    expect((await readTask(h.deps, b.task.taskId))?.queued).toBeUndefined();
    expect(await queueLength(h)).toBe(0);
  });

  it("starts the oldest queued task when a task finishes (its place is given back, nothing is closed)", async () => {
    const h = createHarness({ limits: { member: 1, organization: 5 }, understandFirst: true });
    await h.registerProject();
    const running = await start(h, "running", true);
    const waiting = await start(h, "waiting", true);
    expect(waiting.queued).toBeDefined();
    const task = (await readTask(h.deps, running.task.taskId))!;
    await h.store.update({ key: taskKey(running.task.taskId), ops: [change.set("workflow", { ...task.workflow!, revision: task.workflow!.revision + 1, stage: "CLOSED", state: "COMPLETE", outcome: "ANSWERED" } as unknown as JsonValue)] });
    expect(await releaseFinishedPlace(h.deps, running.task.taskId)).toBe(true);
    expect((await readTask(h.deps, waiting.task.taskId))?.queued).toBeUndefined();
    expect((await readTask(h.deps, running.task.taskId))?.closedAt).toBeUndefined();
    expect(await memberCount(h)).toBe(1);
  });

  it("does not let a new start jump the line: with a task waiting and room free, the waiting task starts first", async () => {
    const h = createHarness({ limits: { member: 2, organization: 5 } });
    await h.registerProject();
    await start(h, "one");
    await start(h, "two");
    const waiting = await start(h, "waiting");
    // A place is freed behind the flow's back (no hook ran), then a new start comes in.
    const [held] = (await h.flow.list(h.owner)).tasks.filter((row) => row.taskId !== waiting.task.taskId);
    await h.store.transact([
      { kind: "update", key: { pk: "DEVELOPER_LIMIT#local-owner", sk: "MEMBER" }, ops: [change.add("count", -1)] },
      { kind: "delete", key: { pk: "DEVELOPER_LIMIT#local-owner", sk: `TASK#${held!.taskId}` } },
    ]);
    const fresh = await start(h, "fresh");
    expect((await readTask(h.deps, waiting.task.taskId))?.queued).toBeUndefined();
    expect(fresh.queued).toMatchObject({ position: 1, aheadOf: [] });
  });
});

describe("cancelling a queued task", () => {
  it("is free and works at any time: the task is closed, leaves the line, takes no place and the ones behind it move up", async () => {
    const admission = recordingAdmission();
    const h = createHarness({ limits: { member: 1, organization: 5 }, admission });
    await h.registerProject();
    const running = await start(h, "running");
    const a = await start(h, "a");
    const b = await start(h, "b");
    const cancelled = await h.flow.close(h.owner, a.task.taskId);
    expect(cancelled.status).toBe("CLOSED");
    expect((await readTask(h.deps, a.task.taskId))?.queued).toBeUndefined();
    expect(await queueLength(h)).toBe(1);
    expect((await h.flow.get(h.owner, b.task.taskId)).queue).toMatchObject({ position: 1, aheadOf: [] });
    expect(await memberCount(h)).toBe(1);
    expect(admission.asked).toHaveLength(1);
    // Cancelling again changes nothing, and a place given back starts the next one, not the cancelled one.
    await h.flow.close(h.owner, a.task.taskId);
    await h.flow.close(h.owner, running.task.taskId);
    expect((await readTask(h.deps, b.task.taskId))?.queued).toBeUndefined();
    expect((await readTask(h.deps, a.task.taskId))?.workflow).toBeUndefined();
    expect(await memberCount(h)).toBe(1);
  });

  it("is what the task's Stop does too (the cancel Cloud's Stop press sends): the task leaves the line, free, with nothing to stop", async () => {
    const admission = recordingAdmission();
    const h = createHarness({ limits: { member: 1, organization: 5 }, admission });
    await h.registerProject();
    await start(h, "running");
    const waiting = await start(h, "waiting");
    const stopped = await stopTaskOnRequest(h.deps, { ...h.owner, companyRole: "owner" }, waiting.task.taskId, () => ({ requestId: newRequestId() }));
    expect(stopped).toMatchObject({ repeated: false, nothingRunning: true });
    expect(stopped.task.closedAt).toBeDefined();
    expect(stopped.task.queued).toBeUndefined();
    expect(await queueLength(h)).toBe(0);
    expect(await memberCount(h)).toBe(1);
    expect(admission.asked).toHaveLength(1);
  });
});

describe("the queue holds five a person", () => {
  it("refuses a sixth waiting task in words, and a start made while the whole install is full waits too", async () => {
    const h = createHarness({ limits: { member: 1, organization: 5 } });
    await h.registerProject();
    await start(h, "running");
    for (let n = 1; n <= QUEUE_PER_PERSON_MAX; n += 1) expect((await start(h, `waiting ${String(n)}`)).queued?.position).toBe(n);
    await expect(start(h, "one too many")).rejects.toMatchObject({ code: "WORKSPACE_LIMIT", message: "WORKSPACE_LIMIT: you already have 5 tasks waiting to start; cancel one, or wait for a task to finish" });
    expect(await queueLength(h)).toBe(5);
    const install = createHarness({ limits: { member: 5, organization: 1 } });
    await install.registerProject();
    await start(install, "only one");
    // The install being full is not a refusal any more: the start waits in the person's line and starts when a place is given back anywhere.
    expect((await start(install, "install is full")).queued).toMatchObject({ position: 1 });
    expect(await queueLength(install)).toBe(1);
  });
});

describe("the quote and the limit are fixed when the task queues", () => {
  it("keeps the quote it was given and reads none again when it starts", async () => {
    let captures = 0;
    const h = createHarness({
      limits: { member: 1, organization: 5 }, understandFirst: false,
      extra: () => ({ captureStartComparison: async ({ project, inputText }: { project: string; inputText: string }) => {
        captures += 1;
        return startEstimates({ store: h.store }, { orgId: h.deps.companyId, project, request: { quoteVersion: 2, inputText }, asOf: new Date(h.clock.now).toISOString(), context: { policyRevision: `policy-${String(captures)}`, stages: { build: {
          model: { state: "available", value: { provider: "anthropic", modelId: "claude-test" } },
          source: { state: "available", value: { kind: "company_key", id: "own", name: "Own", provider: "anthropic", connectionRevision: "1" } },
          price: { state: "available", value: { authority: "gateway", version: "1", hash: "a".repeat(64), fetchedAt: "2026-11-09T09:00:00.000Z" } },
          rates: SONNET_RATES,
        } }, limits: [] } });
      } }),
    });
    await h.registerProject();
    const body = (instructions: string) => ({ requestId: newRequestId(), project: "payments", instructions, workflow: true as const, workflowPath: "QUICK" as const });
    const running = await h.flow.start(h.owner, body("running"));
    h.clock.advance(1);
    const waiting = await h.flow.start(h.owner, body("waiting"));
    expect(captures).toBe(2);
    const queued = (await readTask(h.deps, waiting.task.taskId))!;
    expect(queued.startComparison).toMatchObject({ policyRevision: "policy-2" });
    expect(queued.taskLimitMicros).toBeGreaterThan(0);
    await h.flow.close(h.owner, running.task.taskId);
    const started = (await readTask(h.deps, waiting.task.taskId))!;
    expect(started.queued).toBeUndefined();
    expect(captures).toBe(2);
    expect(started.startComparison).toEqual(queued.startComparison);
    expect(started.taskLimitMicros).toBe(queued.taskLimitMicros);
  });
});

describe("a queued task is checked again when it starts", () => {
  it("is stopped with the reason when its project no longer accepts work, and the next in line starts instead", async () => {
    const h = createHarness({ limits: { member: 1, organization: 5 } });
    await h.registerProject();
    const running = await start(h, "running");
    const doomed = await start(h, "doomed");
    const next = await start(h, "next");
    const notices: string[] = [];
    h.deps.queueNotice = (event) => { notices.push(`${event.kind}:${event.task.title}${event.reason === undefined ? "" : `:${event.reason}`}`); };
    const projects = h.deps.projects;
    let archived = true;
    h.deps.projects = { ...projects, latest: async (name: string) => { const found = await projects.latest(name); return found === undefined || !archived ? found : { ...found, archived: true }; } };
    await h.flow.close(h.owner, running.task.taskId);
    const stopped = (await readTask(h.deps, doomed.task.taskId))!;
    expect(stopped.closedAt).toBeDefined();
    expect(stopped.queued).toBeUndefined();
    expect(stopped.queueStopped).toContain("archived");
    expect((await h.flow.get(h.owner, doomed.task.taskId)).queueStopped).toContain("archived");
    // The next task met the same project: stopped too. Nothing was charged for either.
    expect((await readTask(h.deps, next.task.taskId))?.queueStopped).toContain("archived");
    expect(await memberCount(h)).toBe(0);
    expect(notices).toEqual([expect.stringMatching(/^stopped:doomed:/u), expect.stringMatching(/^stopped:next:/u)]);
    archived = false;
  });

  it("is stopped, not started, when the AI settings no longer allow it", async () => {
    const h = createHarness({ limits: { member: 1, organization: 5 } });
    await h.registerProject();
    const running = await start(h, "running");
    const waiting = await start(h, "waiting");
    h.deps.startModelCheck = async () => agentXError("MODEL_PROXY_UNAVAILABLE", "no AI model is set up for this company");
    await h.flow.close(h.owner, running.task.taskId);
    expect((await readTask(h.deps, waiting.task.taskId))?.queueStopped).toBe("no AI model is set up for this company");
    expect(await memberCount(h)).toBe(0);
  });

  it("is stopped, not started over a limit, when the allowance refuses it", async () => {
    let refuse = false;
    const admission = recordingAdmission(() => (refuse ? { code: "BUDGET_EXCEEDED", message: "the project's budget is used up" } : undefined));
    const h = createHarness({ limits: { member: 1, organization: 5 }, admission });
    await h.registerProject();
    const running = await start(h, "running");
    const waiting = await start(h, "waiting");
    refuse = true;
    await h.flow.close(h.owner, running.task.taskId);
    expect((await readTask(h.deps, waiting.task.taskId))?.queueStopped).toBe("the project's budget is used up");
    expect(await memberCount(h)).toBe(0);
  });

  it("tells the host when a task was queued and when it started", async () => {
    const notices: string[] = [];
    const h = createHarness({ limits: { member: 1, organization: 5 }, extra: () => ({ queueNotice: (event) => { notices.push(`${event.kind}:${event.task.title}`); } }) });
    await h.registerProject();
    const running = await start(h, "running");
    await start(h, "waiting");
    await h.flow.close(h.owner, running.task.taskId);
    expect(notices).toEqual(["queued:waiting", "started:waiting"]);
  });
});

// Review of PR #1846: the claim under concurrency, the access re-check at start, who may cancel, a passing fault, and the titles ahead as another reader sees them.
describe("the queue under races and re-checks", () => {
  const pump = async (h: Harness, task: { charge: unknown }) => { await h.deps.afterPlaceFreed!(task.charge as never); };

  it("two places given back at the same moment start the two oldest once each, never more than the limit", async () => {
    const h = createHarness({ limits: { member: 2, organization: 9 } });
    await h.registerProject();
    const one = await start(h, "one");
    const two = await start(h, "two");
    const a = await start(h, "a");
    const b = await start(h, "b");
    const c = await start(h, "c");
    const held = (await readTask(h.deps, one.task.taskId))!;
    await h.store.transact([
      { kind: "update", key: { pk: "DEVELOPER_LIMIT#local-owner", sk: "MEMBER" }, ops: [change.add("count", -2)] },
      { kind: "delete", key: { pk: "DEVELOPER_LIMIT#local-owner", sk: `TASK#${one.task.taskId}` } },
      { kind: "delete", key: { pk: "DEVELOPER_LIMIT#local-owner", sk: `TASK#${two.task.taskId}` } },
    ]);
    await Promise.all([pump(h, held), pump(h, held), pump(h, held)]);
    expect((await readTask(h.deps, a.task.taskId))?.queued).toBeUndefined();
    expect((await readTask(h.deps, b.task.taskId))?.queued).toBeUndefined();
    expect((await readTask(h.deps, c.task.taskId))?.queued).toBeDefined();
    expect(await memberCount(h)).toBe(2);
    expect(await queueLength(h)).toBe(1);
    for (const id of [a.task.taskId, b.task.taskId]) expect(await h.store.get({ pk: "DEVELOPER_LIMIT#local-owner", sk: `TASK#${id}` })).toBeDefined();
    expect(await h.store.get({ pk: "DEVELOPER_LIMIT#local-owner", sk: `TASK#${c.task.taskId}` })).toBeUndefined();
  });

  it("three queued tasks started at the same moment with two places free: the counter's own condition lets two through, the third stays in line", async () => {
    const h = createHarness({ limits: { member: 2, organization: 9 } });
    await h.registerProject();
    const one = await start(h, "one");
    const two = await start(h, "two");
    const waiting = [await start(h, "a"), await start(h, "b"), await start(h, "c")];
    await h.store.transact([
      { kind: "update", key: { pk: "DEVELOPER_LIMIT#local-owner", sk: "MEMBER" }, ops: [change.add("count", -2)] },
      { kind: "delete", key: { pk: "DEVELOPER_LIMIT#local-owner", sk: `TASK#${one.task.taskId}` } },
      { kind: "delete", key: { pk: "DEVELOPER_LIMIT#local-owner", sk: `TASK#${two.task.taskId}` } },
    ]);
    const entries = await listQueue(h.deps, "local-owner", 50);
    await Promise.all(entries.map(async (entry) => {
      const task = (await readTask(h.deps, entry.taskId))!;
      await startTask(h.deps, entry.caller as never, entry.request, { fromQueue: { taskId: task.taskId, workspaceId: task.workspaceId, conversationId: task.conversationId, queuedAt: task.queued!.at, startComparison: task.startComparison } }).catch(() => undefined);
    }));
    const still = (await Promise.all(waiting.map(async (w) => readTask(h.deps, w.task.taskId)))).filter((task) => task?.queued !== undefined);
    expect(still).toHaveLength(1);
    expect(await memberCount(h)).toBe(2);
    expect(await queueLength(h)).toBe(1);
  });

  it("a cancel racing the start of the same queued task: exactly one of them wins, and nothing is held twice", async () => {
    const h = createHarness({ limits: { member: 1, organization: 9 } });
    await h.registerProject();
    const running = await start(h, "running");
    const waiting = await start(h, "waiting");
    const record = (await readTask(h.deps, running.task.taskId))!;
    await h.store.transact([
      { kind: "update", key: { pk: "DEVELOPER_LIMIT#local-owner", sk: "MEMBER" }, ops: [change.add("count", -1)] },
      { kind: "delete", key: { pk: "DEVELOPER_LIMIT#local-owner", sk: `TASK#${running.task.taskId}` } },
    ]);
    await Promise.all([pump(h, record), h.flow.close(h.owner, waiting.task.taskId).catch(() => undefined)]);
    const after = (await readTask(h.deps, waiting.task.taskId))!;
    expect(after.queued).toBeUndefined();
    expect(await queueLength(h)).toBe(0);
    // Started (it holds its one place) or cancelled before it started (it holds none); never both, never a place for a closed task.
    const marker = await h.store.get({ pk: "DEVELOPER_LIMIT#local-owner", sk: `TASK#${waiting.task.taskId}` });
    if (after.queuedFrom === undefined) {
      expect(after.closedAt).toBeDefined();
      expect(marker).toBeUndefined();
      expect(await memberCount(h)).toBe(0);
    } else {
      expect(await memberCount(h)).toBe(after.closedAt === undefined ? 1 : 0);
    }
  });

  it("is stopped, not started, when the person may no longer start tasks in the project", async () => {
    const h = createHarness({ limits: { member: 1, organization: 5 } });
    await h.registerProject();
    const running = await start(h, "running");
    const waiting = await start(h, "waiting");
    const access = h.deps.access;
    h.deps.access = { ...access, checkStart: async () => ({ allowed: false, code: "FORBIDDEN", message: "you no longer have access to this project" }) };
    await h.flow.close(h.owner, running.task.taskId);
    expect((await readTask(h.deps, waiting.task.taskId))?.queueStopped).toBe("you no longer have access to this project");
    expect(await memberCount(h)).toBe(0);
  });

  it("keeps its place in line when the start meets a passing fault, and starts at the next place given back", async () => {
    const h = createHarness({ limits: { member: 1, organization: 5 } });
    await h.registerProject();
    const running = await start(h, "running");
    const waiting = await start(h, "waiting");
    const projects = h.deps.projects;
    let fail = true;
    h.deps.projects = { ...projects, latest: async (name: string) => { if (fail) throw new Error("store throttled"); return projects.latest(name); } };
    await h.flow.close(h.owner, running.task.taskId);
    const kept = (await readTask(h.deps, waiting.task.taskId))!;
    expect(kept.queued).toBeDefined();
    expect(kept.queueStopped).toBeUndefined();
    expect(await queueLength(h)).toBe(1);
    fail = false;
    await pump(h, kept);
    expect((await readTask(h.deps, waiting.task.taskId))?.queued).toBeUndefined();
    expect(await memberCount(h)).toBe(1);
  });

  it("may not be cancelled through Stop by someone who may only read the task (fixed refusal, still waiting)", async () => {
    const h = createHarness({ limits: { member: 1, organization: 5 } });
    await h.registerProject();
    await start(h, "running");
    const waiting = await start(h, "waiting");
    const reader = { ...h.owner, principal: { ...h.owner.principal, personId: "someone-else" }, companyRole: "member" as const };
    h.deps.access = { ...h.deps.access, canAct: async () => true, ownerActing: async (principal: { personId: string }) => (principal.personId === "local-owner" ? { actorId: "owner" } : undefined) };
    await expect(stopTaskOnRequest(h.deps, reader, waiting.task.taskId, () => ({ requestId: newRequestId() }))).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await readTask(h.deps, waiting.task.taskId))?.queued).toBeDefined();
    expect(await queueLength(h)).toBe(1);
  });

  it("names the titles ahead only to the person whose line it is", async () => {
    const h = createHarness({ limits: { member: 1, organization: 5 } });
    await h.registerProject();
    await start(h, "running");
    await start(h, "private elsewhere");
    const waiting = await start(h, "waiting");
    const record = (await readTask(h.deps, waiting.task.taskId))!;
    const view = await taskViewOf(h.deps, record);
    expect(view.queue).toMatchObject({ position: 2, aheadOf: ["private elsewhere"] });
    const blobs = {} as never;
    expect((await developerTaskView(record, view, blobs))["queue"]).toEqual({ position: 2, reason: "some_running", words: "Queued (2nd in line). Waiting for one of the task owner's running tasks to finish.", aheadOf: [] });
    expect((await developerTaskView(record, view, blobs, undefined, undefined, true, readsOwnQueue(record, { personId: "someone-else", provider: record.provider })))["queue"]).toEqual({ position: 2, reason: "some_running", words: "Queued (2nd in line). Waiting for one of the task owner's running tasks to finish.", aheadOf: [] });
    expect((await developerTaskView(record, view, blobs, undefined, undefined, false, readsOwnQueue(record, h.owner.principal)))["queue"]).toMatchObject({ position: 2, aheadOf: ["private elsewhere"] });
  });
});

describe("the count of waiting tasks stays equal to the line", () => {
  const countRow = async (h: Harness) => (await h.store.get(queueCountKey(h.deps.companyId, "local-owner")))?.["count"] ?? 0;

  it("after queueing, a cancel, a start from the line and a stop at the re-check", async () => {
    const h = createHarness({ limits: { member: 1, organization: 9 } });
    await h.registerProject();
    const running = await start(h, "running");
    const a = await start(h, "a");
    await start(h, "b");
    await start(h, "c");
    expect(await countRow(h)).toBe(3);
    await h.flow.close(h.owner, a.task.taskId);
    expect(await countRow(h)).toBe(2);
    await h.flow.close(h.owner, running.task.taskId);
    expect(await countRow(h)).toBe(1);
    expect(await queueLength(h)).toBe(1);
    const startedB = (await h.flow.list(h.owner)).tasks.find((row) => row.title === "b" && row.status !== "CLOSED")!;
    h.deps.startModelCheck = async () => agentXError("MODEL_PROXY_UNAVAILABLE", "no AI model is set up for this company");
    await h.flow.close(h.owner, startedB.taskId);
    expect(await queueLength(h)).toBe(0);
    expect(await countRow(h)).toBe(0);
  });
});

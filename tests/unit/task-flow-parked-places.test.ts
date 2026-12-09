// A task that waits on a person holds no open-task place while nothing runs for it (G1204-81): the place goes back, a new start is not queued behind it, a waiting task starts, the task takes a place again when its run goes on (never refused, it waits in line),
// closing a parked task does not count its place twice, and a task that does have to wait names the tasks that hold the places.
import { describe, expect, it } from "vitest";
import { change, type JsonValue } from "@agentx/contracts";
import { createHarness, newRequestId, type Harness } from "../support/task-flow-harness.js";
import { taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { readTask, taskViewOf } from "../../packages/broker/src/core/task-flow/reads.js";
import { blockTaskWorkflow } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { parkedRowKey, syncParkedPlaces } from "../../packages/broker/src/core/task-flow/parked-places.js";
import { waitsOnPerson } from "../../packages/broker/src/core/task-flow/waits-on-person.js";
import { developerTaskView, readsOwnQueue } from "../../packages/broker/src/core-host/app/task-view.js";
import { computeTaskState } from "../../packages/broker/src/core/sessions/summary.js";
import { createTaskFactsSource } from "../../packages/broker/src/core-host/app/facts.js";

const counter = async (h: Harness, key = { pk: "DEVELOPER_LIMIT#local-owner", sk: "MEMBER" }) => (await h.store.get(key))?.count;
const start = (h: Harness, instructions: string) => { h.clock.advance(1); return h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions, workflow: true as const }); };
const marker = (taskId: string) => ({ pk: "DEVELOPER_LIMIT#local-owner", sk: `TASK#${taskId}` });

/** Moves the task's workflow to a state, behind the flow's back (no hook runs): what a write at any of the flow's many places leaves. */
async function setWorkflow(h: Harness, taskId: string, patch: Record<string, unknown>): Promise<void> {
  const task = (await readTask(h.deps, taskId))!;
  await h.store.update({ key: taskKey(taskId), ops: [change.set("workflow", { ...task.workflow!, revision: task.workflow!.revision + 1, ...patch } as unknown as JsonValue)] });
}
const blocked = { stage: "PLAN", state: "BLOCKED", blockReason: "the plan was not in the expected format" };
const running = { stage: "IMPLEMENT", state: "RUNNING" };

describe("which tasks wait on a person", () => {
  it("is a blocked step, a plan or questions waiting for the owner, and a pull request waiting for review or merge; nothing else", () => {
    expect(waitsOnPerson({ stage: "PLAN", state: "BLOCKED" })).toBe(true);
    expect(waitsOnPerson({ stage: "REVIEW", state: "BLOCKED" })).toBe(true);
    expect(waitsOnPerson({ stage: "PLAN_REVIEW", state: "WAITING" })).toBe(true);
    expect(waitsOnPerson({ stage: "UNDERSTAND", state: "WAITING" })).toBe(true);
    expect(waitsOnPerson({ stage: "WAIT_FOR_MERGE", state: "WAITING" })).toBe(true);
    // Between runs the checks and reviews sit in WAITING too, and a step that runs holds its place.
    expect(waitsOnPerson({ stage: "VERIFY", state: "WAITING" })).toBe(false);
    expect(waitsOnPerson({ stage: "PLAN", state: "RUNNING" })).toBe(false);
    expect(waitsOnPerson({ stage: "IMPLEMENT", state: "READY" })).toBe(false);
    expect(waitsOnPerson({ stage: "MERGED", state: "COMPLETE" })).toBe(false);
    expect(waitsOnPerson(undefined)).toBe(false);
  });
});

describe("a task blocked at Needs a person does not keep the person from starting new work", () => {
  it("starts a new task at once instead of queueing it behind a blocked one (the beta case)", async () => {
    const h = createHarness({ limits: { member: 2, organization: 20 }, understandFirst: true });
    await h.registerProject();
    const a = await start(h, "blocked one");
    const b = await start(h, "blocked two");
    await setWorkflow(h, a.task.taskId, blocked);
    await setWorkflow(h, b.task.taskId, blocked);
    expect(await counter(h)).toBe(2);
    const workspaceBefore = await h.store.get(workspaceKey(h.deps.companyId, (await readTask(h.deps, a.task.taskId))!.workspaceId));
    const fresh = await start(h, "new full task");
    expect(fresh.queued).toBeUndefined();
    expect((await readTask(h.deps, fresh.task.taskId))?.queued).toBeUndefined();
    // The two blocked tasks gave their places back and stay open and visible; the new task holds one.
    expect(await counter(h)).toBe(1);
    expect(await h.store.get(marker(a.task.taskId))).toBeUndefined();
    expect(await h.store.get(marker(b.task.taskId))).toBeUndefined();
    expect(await h.store.get(marker(fresh.task.taskId))).toBeDefined();
    const parked = (await readTask(h.deps, a.task.taskId))!;
    expect(parked.placeParkedAt).toBeDefined();
    expect(parked.closedAt).toBeUndefined();
    expect(await h.store.get(parkedRowKey(parked.charge, a.task.taskId))).toBeDefined();
    expect(await counter(h, parked.charge.organization)).toBe(1);
    // Parking only moves the open-task count: the task's workspace (and its machine, which the idle reaper stops) is not touched, so nothing is leaked or left unowned.
    expect(await h.store.get(workspaceKey(h.deps.companyId, parked.workspaceId))).toEqual(workspaceBefore);
  });

  it("parks the task the moment a write blocks it, and starts the oldest waiting task", async () => {
    const h = createHarness({ limits: { member: 1, organization: 20 }, understandFirst: true });
    await h.registerProject();
    const first = await start(h, "will block");
    const waiting = await start(h, "waiting");
    expect(waiting.queued).toBeDefined();
    const task = (await readTask(h.deps, first.task.taskId))!;
    await blockTaskWorkflow(h.deps, first.task.taskId, task.workflow!.revision, "the plan was not in the expected format");
    expect((await readTask(h.deps, first.task.taskId))?.placeParkedAt).toBeDefined();
    expect((await readTask(h.deps, waiting.task.taskId))?.queued).toBeUndefined();
    expect(await counter(h)).toBe(1);
    expect(await h.store.get(marker(waiting.task.taskId))).toBeDefined();
  });

  it("does not park a task that is still running, or a plain task with no workflow", async () => {
    const h = createHarness({ limits: { member: 2, organization: 20 }, understandFirst: true });
    await h.registerProject();
    const a = await start(h, "running");
    h.clock.advance(1);
    const plain = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "plain" });
    expect(await syncParkedPlaces(h.deps, (await readTask(h.deps, a.task.taskId))!.charge)).toBe(0);
    expect(await counter(h)).toBe(2);
    expect((await readTask(h.deps, plain.task.taskId))?.placeParkedAt).toBeUndefined();
  });
});

describe("a parked task that resumes takes a place again only when its run goes on", () => {
  it("is not counted before its run asks for a place, so the count never stands above the limit and a new start still queues (the run's wait is in task-flow-run-slot-line.test.ts)", async () => {
    const h = createHarness({ limits: { member: 1, organization: 20 }, understandFirst: true });
    await h.registerProject();
    const a = await start(h, "will resume");
    await setWorkflow(h, a.task.taskId, blocked);
    const other = await start(h, "takes the free place");
    expect(other.queued).toBeUndefined();
    expect(await counter(h)).toBe(1);
    // The person answers: the blocked task is running again, behind the flow's back.
    await setWorkflow(h, a.task.taskId, running);
    const queued = await start(h, "has to wait");
    expect(queued.queued).toBeDefined();
    const resumed = (await readTask(h.deps, a.task.taskId))!;
    expect(resumed.placeParkedAt).toBeDefined();
    expect(await h.store.get(marker(a.task.taskId))).toBeUndefined();
    expect(await h.store.get(parkedRowKey(resumed.charge, a.task.taskId))).toBeDefined();
    expect(await counter(h)).toBe(1);
    expect(await counter(h, resumed.charge.organization)).toBe(1);
  });

  it("gives both places back when the person closes tasks, never counting a parked task's place twice", async () => {
    const h = createHarness({ limits: { member: 2, organization: 20 }, understandFirst: true });
    await h.registerProject();
    const a = await start(h, "parked then closed");
    const b = await start(h, "stays");
    await setWorkflow(h, a.task.taskId, blocked);
    await syncParkedPlaces(h.deps, (await readTask(h.deps, a.task.taskId))!.charge);
    expect(await counter(h)).toBe(1);
    await h.flow.close(h.owner, a.task.taskId);
    expect(await counter(h)).toBe(1);
    expect((await readTask(h.deps, a.task.taskId))?.closedAt).toBeDefined();
    // The row of the closed task is dropped at the next pass; the count is not lowered again.
    await syncParkedPlaces(h.deps, (await readTask(h.deps, b.task.taskId))!.charge);
    expect(await h.store.get(parkedRowKey((await readTask(h.deps, a.task.taskId))!.charge, a.task.taskId))).toBeUndefined();
    expect(await counter(h)).toBe(1);
    await h.flow.close(h.owner, b.task.taskId);
    expect(await counter(h)).toBe(0);
  });

  it("parks and resumes the same task more than once without drifting the count", async () => {
    const h = createHarness({ limits: { member: 3, organization: 20 }, understandFirst: true });
    await h.registerProject();
    const a = await start(h, "back and forth");
    const charge = (await readTask(h.deps, a.task.taskId))!.charge;
    for (let round = 0; round < 3; round += 1) {
      await setWorkflow(h, a.task.taskId, blocked);
      await syncParkedPlaces(h.deps, charge);
      expect(await counter(h)).toBe(0);
      await setWorkflow(h, a.task.taskId, running);
      await syncParkedPlaces(h.deps, charge);
      // It takes a place again at its next run (`task-flow-run-slot-line.test.ts`), not when the count is read.
      expect(await counter(h)).toBe(0);
    }
    await h.flow.close(h.owner, a.task.taskId);
    expect(await counter(h)).toBe(0);
  });
});

describe("a task that has to wait names the tasks that hold the places", () => {
  it("lists each holder with its id and title, and says whether it waits on a person", async () => {
    const h = createHarness({ limits: { member: 2, organization: 20 }, understandFirst: true });
    await h.registerProject();
    const a = await start(h, "running task");
    const b = await start(h, "stuck task");
    // A task that waits on a person but was not parked (a pass failed, or the ceiling was reached) still reads as needing a person.
    await h.store.update({ key: taskKey(b.task.taskId), ops: [change.set("personStop", { at: "2026-11-09T10:00:00.000Z" })] });
    const waiting = await start(h, "has to wait");
    expect(waiting.queued).toMatchObject({ position: 1, aheadOf: [], holding: [{ taskId: b.task.taskId, title: "stuck task", needsPerson: true }, { taskId: a.task.taskId, title: "running task", needsPerson: false }] });
    const record = (await readTask(h.deps, waiting.task.taskId))!;
    const view = await taskViewOf(h.deps, record);
    expect(view.queue?.holding?.map((entry) => entry.taskId)).toEqual([b.task.taskId, a.task.taskId]);
    const blobs = {} as never;
    // Only the person whose line it is reads the titles and ids.
    expect((await developerTaskView(record, view, blobs, undefined, undefined, false, readsOwnQueue(record, h.owner.principal)))["queue"]).toMatchObject({ holding: [{ title: "stuck task" }, { title: "running task" }] });
    expect((await developerTaskView(record, view, blobs, undefined, undefined, true, readsOwnQueue(record, { personId: "someone-else", provider: record.provider })))["queue"]).toEqual({ position: 1, reason: "some_running", words: "Queued (1st in line). Waiting for one of the task owner's running tasks to finish.", aheadOf: [] });
  });
});

describe("a blocked task does not read as running (G1204-80)", () => {
  it("is Needs a person with its own step line in the session summary, never Running or Working", async () => {
    const h = createHarness({ limits: { member: 2, organization: 20 }, understandFirst: true });
    await h.registerProject();
    const a = await start(h, "blocked quick plan");
    await setWorkflow(h, a.task.taskId, { ...blocked, path: "QUICK" });
    const facts = (await createTaskFactsSource(h.deps).read(h.deps.companyId, a.task.taskId))!;
    const { summary } = computeTaskState(facts, 0, undefined, Date.parse("2026-11-09T10:00:00.000Z"));
    expect(summary.status).toBe("needs_person");
    expect(summary.step).toBe("Needs your attention");
    expect(summary.display?.state).toBe("needs_you");
  });
});

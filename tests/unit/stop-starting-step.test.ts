// LIVE-BUG (beta matrix trial 3, 2026-12-12): no Stop showed while a task's first step waited for its machine (16 to 17 minutes). The step is "due" (its dispatch row stands) while the workflow is READY, and the Stop move was
// offered only for RUNNING; and a Stop of a step with no run did nothing, so the dispatcher would have started it later. Now a due step is offered Stop, and the stop blocks it and takes its due row away in one write.
import { describe, expect, it } from "vitest";
import { change } from "@agentx/contracts";
import { createHarness, newRequestId } from "../support/task-flow-harness.js";
import { cancelTask, STOPPED_STEP_REASON } from "../../packages/broker/src/core/task-flow/cancel.js";
import { toDocument } from "../../packages/broker/src/core/task-flow/records.js";
import { chargeMarkerKey, dispatchRowKey, taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { dispatchRowItem } from "../../packages/broker/src/core/task-flow/dispatch-rows.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { readTask, workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import { runParityTaskAction } from "../../packages/broker/src/core-host/parity-task-actions.js";
import type { TaskCaller } from "../../packages/broker/src/core/task-flow/deps.js";
import { runDueDispatches } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { NEVER_STARTED_TASK } from "../../packages/broker/src/core/task-flow/owner-round.js";
import type { WorkspaceRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { stopWhen } from "../../packages/broker/src/core/task-actions/effects/moves.js";

async function due(stage: "UNDERSTAND" | "PLAN" | "IMPLEMENT" | "VERIFY" = "PLAN", state: "READY" | "RUNNING" = "READY") {
  const h = createHarness();
  await h.registerProject();
  const started = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Add a health endpoint", workflow: true, workflowPath: "QUICK" });
  const task = (await readTask(h.deps, started.task.taskId))!;
  const workflow = { ...task.workflow!, stage, state };
  await h.store.update({ key: taskKey(task.taskId), ops: [change.set("workflow", toDocument(workflow))] });
  const location = await workspaceKeys(h.deps, task.workspaceId);
  await h.store.update({ key: location.workspaceKey, ops: [change.set("status", "READY"), change.set("activeOperationId", null)] });
  await h.store.transact([dispatchRowItem(h.deps, task.taskId, workflow.revision, "PLAN", new Date(h.clock.now).toISOString())]);
  return { ...h, task, workflow, location };
}

describe("Stop while a task's step is due and its machine has not started", () => {
  it("is offered for a due step and for a running one, and for nothing that is not a step of the dispatcher's", async () => {
    for (const stage of ["PLAN", "IMPLEMENT"] as const) {
      const w = await due(stage);
      expect(stopWhen((await readTask(w.deps, w.task.taskId))!), stage).toEqual({ revision: 0 });
    }
    const running = await due("PLAN", "RUNNING");
    expect(stopWhen((await readTask(running.deps, running.task.taskId))!)).toEqual({ revision: 0 });
    const checks = await due("VERIFY", "READY");
    expect(stopWhen((await readTask(checks.deps, checks.task.taskId))!)).toBeUndefined();
  });

  it("blocks the step with the stop's own words and takes its due row away, so the dispatcher never starts it", async () => {
    const w = await due();
    expect(await w.store.get(dispatchRowKey(w.deps.companyId, w.task.taskId, w.workflow.revision))).toBeDefined();
    expect(await cancelTask(w.deps, w.task.taskId)).toMatchObject({ nothingRunning: false });
    const after = (await readTask(w.deps, w.task.taskId))!.workflow!;
    expect(after).toMatchObject({ stage: "PLAN", state: "BLOCKED", blockReason: STOPPED_STEP_REASON, revision: w.workflow.revision + 1 });
    expect(await w.store.get(dispatchRowKey(w.deps.companyId, w.task.taskId, w.workflow.revision))).toBeUndefined();
  });

  it("writes nothing when a run took the workspace first", async () => {
    const w = await due();
    await w.store.update({ key: w.location.workspaceKey, ops: [change.set("activeOperationId", newRequestId()), change.set("status", "BUSY")] });
    const before = (await readTask(w.deps, w.task.taskId))!;
    await cancelTask(w.deps, w.task.taskId);
    expect((await readTask(w.deps, w.task.taskId))!.workflow).toEqual(before.workflow);
  });

  it("loses no stop to a dispatcher that starts the step in the same moment: the run it started is stopped", async () => {
    const w = await due();
    const transact = w.store.transact.bind(w.store);
    let raced = false;
    // The dispatcher's start commits between the stop's read and its write (the stop's write is the one that deletes the due row).
    w.store.transact = async (items) => {
      if (!raced && items.some((item) => item.kind === "delete")) {
        raced = true;
        w.store.transact = transact;
        await runDueDispatches(w.deps);
        expect((await readTask(w.deps, w.task.taskId))!.workflow).toMatchObject({ stage: "PLAN", state: "RUNNING" });
      }
      return transact(items);
    };
    expect(await cancelTask(w.deps, w.task.taskId)).toMatchObject({ nothingRunning: false });
    expect(raced).toBe(true);
    expect((await readTask(w.deps, w.task.taskId))!.workflow).toMatchObject({ stage: "PLAN", state: "BLOCKED", blockReason: STOPPED_STEP_REASON });
    const run = (await workspaceOperations(w.deps, w.task.workspaceId)).find((operation) => operation.kind === "task")!;
    expect(run.status).toBe("CANCELLED");
  });
});

/** A task with understand-first, stopped while its first preparation ran on its machine. */
async function stoppedFirstPreparation(quick = false) {
  const h = createHarness({ understandFirst: !quick });
  await h.registerProject();
  const starts: string[] = [];
  const start = h.machines.start.bind(h.machines);
  h.machines.start = async (spec) => { const handle = await start(spec); starts.push(handle.machineId); return handle; };
  const started = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Add a health endpoint", workflow: true, ...(quick ? { workflowPath: "QUICK" as const } : {}) });
  const taskId = started.task.taskId;
  const location = await workspaceKeys(h.deps, started.task.workspaceId);
  const settle = async () => { for (let round = 0; round < 6 && (await h.flow.dispatchOnce({ maxMessages: 10 })).received > 0; round += 1) h.clock.advance(70); };
  const workspaceOf = async () => (await h.store.get(location.workspaceKey)) as unknown as WorkspaceRecord;
  const preparations = async () => (await workspaceOperations(h.deps, started.task.workspaceId)).filter((operation) => operation.kind === "prepare");
  await settle();
  const before = (await readTask(h.deps, taskId))!;
  expect((await workspaceOf()).status).toBe("PREPARING");
  expect(before.workflow).toMatchObject({ stage: quick ? "PLAN" : "UNDERSTAND", state: quick ? "RUNNING" : "READY" });
  expect(stopWhen(before)).toEqual({ revision: 0 });
  expect(await cancelTask(h.deps, taskId)).toMatchObject({ nothingRunning: false });
  const stopped = (await readTask(h.deps, taskId))!.workflow!;
  expect(stopped).toMatchObject({ stage: quick ? "PLAN" : "UNDERSTAND", state: "BLOCKED", blockReason: STOPPED_STEP_REASON });
  const retry = (caller: TaskCaller = h.owner) => runParityTaskAction(h.deps, {}, caller, taskId, "workflow/retry", { requestId: newRequestId(), instructions: "Retry", expectedRevision: (stopped.revision) });
  return { h, taskId, started, starts, settle, workspaceOf, preparations, stopped, retry, location };
}

describe("Stop while the workspace's first preparation runs and the first step waits for it", () => {
  it("keeps the task's place and its first step blocked with the stop's own words (the machine was stopped)", async () => {
    const w = await stoppedFirstPreparation();
    expect(new Set(w.starts).size).toBe(1);
    expect(await w.workspaceOf()).toMatchObject({ status: "PREPARATION_FAILED", activeOperationId: null });
    // The task is not ended (`releasedAt`): its place is parked while it waits for its owner, like any blocked step's, and taken again by the Retry's run.
    const task = (await readTask(w.h.deps, w.taskId)) as unknown as { releasedAt?: string; placeParkedAt?: string; charge: Parameters<typeof chargeMarkerKey>[0] };
    expect(task.releasedAt).toBeUndefined();
    expect(task.placeParkedAt !== undefined || await w.h.store.get(chargeMarkerKey(task.charge, w.taskId)) !== undefined).toBe(true);
    expect((await w.preparations()).map((operation) => operation.status)).toEqual(["CANCELLED"]);
  });

  it("Retry prepares again on the same machine (never a second one) and the task carries on from its first step as after a new start", async () => {
    const w = await stoppedFirstPreparation();
    await w.retry();
    const after = (await readTask(w.h.deps, w.taskId))!.workflow!;
    expect(after).toMatchObject({ stage: "UNDERSTAND", state: "READY", revision: w.stopped.revision + 1 });
    expect(after.blockReason).toBeUndefined();
    expect(await w.workspaceOf()).toMatchObject({ status: "PREPARING" });
    const ops = await w.preparations();
    expect(ops.map((operation) => operation.status)).toEqual(["CANCELLED", "ACCEPTED"]);
    await w.settle();
    const machineId = w.starts[0]!;
    expect(new Set(w.starts).size, "one machine for the whole task").toBe(1);
    // The preparation ends well; the first step (Understand) is started on it, as for a task that was never stopped.
    const again = w.h.machines.delivered(machineId).find((job) => job.operationId === ops[1]!.id)!;
    expect(again).toMatchObject({ kind: "prepare" });
    w.h.machines.finish(machineId, again.operationId);
    await w.h.flow.recordResult({ workspaceId: w.started.task.workspaceId, operationId: again.operationId, fence: again.fence, status: "SUCCEEDED", outcome: { kind: "prepared" } });
    await w.settle();
    expect((await readTask(w.h.deps, w.taskId))!.workflow).toMatchObject({ stage: "UNDERSTAND", state: "RUNNING" });
    expect(w.h.machines.delivered(machineId).at(-1)).toMatchObject({ kind: "task" });
    expect(new Set(w.starts).size).toBe(1);
    const task = (await readTask(w.h.deps, w.taskId)) as unknown as { releasedAt?: string; placeParkedAt?: string; charge: Parameters<typeof chargeMarkerKey>[0] };
    expect(task.releasedAt).toBeUndefined();
    expect(task.placeParkedAt, "the run took the task's place again").toBeUndefined();
    expect(await w.h.store.get(chargeMarkerKey(task.charge, w.taskId))).toBeDefined();
  });

  it("a Retry by someone who may not act on the task is refused and writes nothing", async () => {
    const w = await stoppedFirstPreparation();
    await expect(w.retry(w.h.guest)).rejects.toMatchObject({ code: "TASK_NOT_FOUND" });
    expect((await readTask(w.h.deps, w.taskId))!.workflow).toEqual(w.stopped);
    expect(await w.workspaceOf()).toMatchObject({ status: "PREPARATION_FAILED" });
    expect(await w.preparations()).toHaveLength(1);
  });

  it("a second Stop and a second Retry work the same way, and a Retry pressed twice starts one preparation", async () => {
    const w = await stoppedFirstPreparation();
    await w.retry();
    await w.settle();
    expect(await cancelTask(w.h.deps, w.taskId)).toMatchObject({ nothingRunning: false });
    const second = (await readTask(w.h.deps, w.taskId))!.workflow!;
    expect(second).toMatchObject({ stage: "UNDERSTAND", state: "BLOCKED", blockReason: STOPPED_STEP_REASON });
    expect(await w.workspaceOf()).toMatchObject({ status: "PREPARATION_FAILED" });
    const press = () => runParityTaskAction(w.h.deps, {}, w.h.owner, w.taskId, "workflow/retry", { requestId: newRequestId(), instructions: "Retry", expectedRevision: second.revision });
    await press();
    await expect(press()).rejects.toMatchObject({ code: "CONFIG_INVALID" });
    await w.settle();
    const ops = await w.preparations();
    expect(ops.map((operation) => operation.status).slice(0, 2)).toEqual(["CANCELLED", "CANCELLED"]);
    expect(ops, "one preparation for the two presses").toHaveLength(3);
    expect(w.h.machines.delivered(w.starts[0]!).some((job) => job.operationId === ops[2]!.id)).toBe(true);
    expect(new Set(w.starts).size, "no second machine").toBe(1);
    expect(await w.workspaceOf()).toMatchObject({ status: "PREPARING" });
  });

  it.each([["with no workflow", {}]])("a task %s, whose Retry does not prepare again, still gives its place back when stopped while starting", async (_name, shape) => {
    const h = createHarness();
    await h.registerProject();
    const started = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Add a health endpoint", ...shape });
    for (let round = 0; round < 6 && (await h.flow.dispatchOnce({ maxMessages: 10 })).received > 0; round += 1) h.clock.advance(70);
    const location = await workspaceKeys(h.deps, started.task.workspaceId);
    expect(((await h.store.get(location.workspaceKey)) as unknown as WorkspaceRecord).status).toBe("PREPARING");
    expect(await cancelTask(h.deps, started.task.taskId)).toMatchObject({ nothingRunning: false });
    const task = (await readTask(h.deps, started.task.taskId)) as unknown as { releasedAt?: string; workflow?: unknown; charge: Parameters<typeof chargeMarkerKey>[0] };
    expect(task.releasedAt, "nothing prepares it again: its place goes back").toBeDefined();
    expect(await h.store.get(chargeMarkerKey(task.charge, started.task.taskId))).toBeUndefined();
  });

  it("JOURNEY-CODE: a Quick task (it starts at its plan, no Understand) stopped while starting keeps its place, and Retry prepares again and carries on from the plan, never \"not ready yet\"", async () => {
    const w = await stoppedFirstPreparation(true);
    expect(await w.workspaceOf()).toMatchObject({ status: "PREPARATION_FAILED", activeOperationId: null });
    const task = (await readTask(w.h.deps, w.taskId)) as unknown as { releasedAt?: string };
    expect(task.releasedAt, "the place is kept").toBeUndefined();
    await w.retry();
    const after = (await readTask(w.h.deps, w.taskId))!.workflow!;
    expect(after).toMatchObject({ stage: "PLAN", state: "READY", revision: w.stopped.revision + 1 });
    expect(await w.workspaceOf()).toMatchObject({ status: "PREPARING" });
    await w.settle();
    const ops = await w.preparations();
    expect(ops.map((operation) => operation.status)[0]).toBe("CANCELLED");
    expect(ops, "one new preparation").toHaveLength(2);
    expect(new Set(w.starts).size, "one machine for the whole task").toBe(1);
    const again = w.h.machines.delivered(w.starts[0]!).find((job) => job.operationId === ops[1]!.id)!;
    w.h.machines.finish(w.starts[0]!, again.operationId);
    await w.h.flow.recordResult({ workspaceId: w.started.task.workspaceId, operationId: again.operationId, fence: again.fence, status: "SUCCEEDED", outcome: { kind: "prepared" } });
    await w.settle();
    expect((await readTask(w.h.deps, w.taskId))!.workflow).toMatchObject({ stage: "PLAN", state: "RUNNING" });
  });

  it("a task stopped before this rule (its place was given back) is not started again: Retry says the task never started", async () => {
    const w = await stoppedFirstPreparation();
    await w.h.store.update({ key: taskKey(w.taskId), ops: [change.set("releasedAt", new Date(w.h.clock.now).toISOString())] });
    await expect(w.retry()).rejects.toThrow(NEVER_STARTED_TASK);
    expect((await readTask(w.h.deps, w.taskId))!.workflow).toEqual(w.stopped);
    expect(await w.workspaceOf()).toMatchObject({ status: "PREPARATION_FAILED", activeOperationId: null });
    expect(await w.preparations()).toHaveLength(1);
  });

  it("a preparation that failed on its own is not started again: Retry says the task never started, and the task gave its place back", async () => {
    const w = await stoppedFirstPreparation();
    const [operation] = await w.preparations();
    await w.h.store.update({ key: w.location.operationKey(operation!.id), ops: [change.set("status", "FAILED")] });
    await expect(w.retry()).rejects.toThrow(NEVER_STARTED_TASK);
    expect((await readTask(w.h.deps, w.taskId))!.workflow).toEqual(w.stopped);
    expect(await w.preparations()).toHaveLength(1);
  });
});

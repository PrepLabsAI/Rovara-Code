// LIVE-BUG (beta matrix trial 3, 2026-12-12): no Stop showed while a task's first step waited for its machine (16 to 17 minutes). The step is "due" (its dispatch row stands) while the workflow is READY, and the Stop move was
// offered only for RUNNING; and a Stop of a step with no run did nothing, so the dispatcher would have started it later. Now a due step is offered Stop, and the stop blocks it and takes its due row away in one write.
import { describe, expect, it } from "vitest";
import { change } from "@agentx/contracts";
import { createHarness, newRequestId } from "../support/task-flow-harness.js";
import { cancelTask, STOPPED_STEP_REASON } from "../../packages/broker/src/core/task-flow/cancel.js";
import { toDocument } from "../../packages/broker/src/core/task-flow/records.js";
import { dispatchRowKey, taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { dispatchRowItem } from "../../packages/broker/src/core/task-flow/dispatch-rows.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { readTask, workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import { retryBlockedStep } from "../../packages/broker/src/core/task-flow/retry.js";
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

describe("Stop while the workspace's first preparation runs and the first step waits for it", () => {
  it("blocks the step; a Retry is refused in plain words, never left sitting \"starting\" with nothing due", async () => {
    const h = createHarness({ understandFirst: true });
    await h.registerProject();
    const started = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Add a health endpoint", workflow: true });
    for (let round = 0; round < 6 && (await h.flow.dispatchOnce({ maxMessages: 10 })).received > 0; round += 1) h.clock.advance(70);
    const location = await workspaceKeys(h.deps, started.task.workspaceId);
    const before = (await readTask(h.deps, started.task.taskId))!;
    expect(((await h.store.get(location.workspaceKey)) as unknown as WorkspaceRecord).status).toBe("PREPARING");
    expect(before.workflow).toMatchObject({ stage: "UNDERSTAND", state: "READY" });
    expect(stopWhen(before)).toEqual({ revision: 0 });

    expect(await cancelTask(h.deps, started.task.taskId)).toMatchObject({ nothingRunning: false });
    const stopped = (await readTask(h.deps, started.task.taskId))!.workflow!;
    expect(stopped).toMatchObject({ stage: "UNDERSTAND", state: "BLOCKED", blockReason: STOPPED_STEP_REASON });
    await expect(retryBlockedStep(h.deps, started.task.taskId)).rejects.toThrow(NEVER_STARTED_TASK);
    expect((await readTask(h.deps, started.task.taskId))!.workflow).toEqual(stopped);
  });
});

// A coding run a spending limit stopped is said so in the task's own words (never "The build step failed."), through the whole path: the ended operation's typed stop -> the build step's block -> what the owner reads.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { change, stopWords, workflowStopOf } from "@agentx/contracts";
import { createHarness, newRequestId } from "../support/task-flow-harness.js";
import { recordBuilt } from "../../packages/broker/src/core/build-step/results.js";
import { readWorkspace } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { toDocument, type OperationRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";

async function fixture() {
  const h = createHarness(); await h.registerProject();
  const start = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Retry payments", workflow: true, workflowPath: "QUICK" });
  const task = (await readTask(h.deps, start.task.taskId))!;
  task.workflow = { ...task.workflow!, revision: task.workflow!.revision + 1, stage: "IMPLEMENT", state: "RUNNING", reviewBase: [{ repositoryId: "demo", baseCommitSha: "c".repeat(40) }],
    checkPolicy: { required: [], optional: [], proposed: [], selectedOptionalIds: [], noneReason: "No checks apply" } };
  await h.store.update({ key: taskKey(task.taskId), ops: [change.set("workflow", toDocument(task.workflow))] });
  const workspace = (await readWorkspace(h.deps, task.workspaceId))!;
  const operation = { ...workspace, sk: `OPERATION#${randomUUID()}`, id: randomUUID(), entityType: "OPERATION", kind: "task", workflowMode: "IMPLEMENT", workflowRevision: task.workflow.revision,
    companyId: h.deps.companyId, workspaceId: task.workspaceId } as unknown as OperationRecord;
  return { ...h, task, operation };
}

describe("a coding run that ends FAILED", () => {
  it("with a typed spending-limit stop blocks the task with the stop's own words and keeps the stop", async () => {
    const h = await fixture();
    const stop = { limit: "task" as const, spentMicros: 1_780_000, limitMicros: 1_260_000 };
    await recordBuilt(h.deps, h.task, h.operation, { status: "FAILED", stop });
    const workflow = (await readTask(h.deps, h.task.taskId))!.workflow!;
    expect(workflow).toMatchObject({ stage: "IMPLEMENT", state: "BLOCKED", blockReason: stopWords(stop) });
    expect(workflow.blockReason).not.toMatch(/build step failed/u);
    expect(workflowStopOf(workflow)).toMatchObject({ limit: "task" });
  });
  it("with no stop keeps the plain failure words", async () => {
    const h = await fixture();
    await recordBuilt(h.deps, h.task, h.operation, { status: "FAILED" });
    const workflow = (await readTask(h.deps, h.task.taskId))!.workflow!;
    expect(workflow).toMatchObject({ state: "BLOCKED", blockReason: "The build step failed." });
    expect(workflowStopOf(workflow)).toBeUndefined();
  });
});

// Fail before, pass after in Build, release order: `CheckReportSchema` is strict, so a worker may send `newTests` on its check report only to a broker that knows the field. The broker says so with
// `checkReportNewTests` on a build run, and only to a worker that lists the feature (an older worker's strict parse would refuse the field). Every other run is sent nothing.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CHECK_REPORT_NEW_TESTS_FEATURE, WORKER_INVOCATION_FEATURES, WorkerInvocationSchema, change } from "@agentx/contracts";
import { WORKER_IMPLEMENTED_FEATURES } from "../../packages/worker/src/implemented-features.js";
import { startImplementation } from "../../packages/broker/src/core/build-step/start.js";
import { readTask, workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { toDocument } from "../../packages/broker/src/core/task-flow/records.js";
import { readWorkspace } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { createHarness, newRequestId } from "../support/task-flow-harness.js";

/** A task with an approved plan, whose build run (and then a checks rerun) is dispatched to a worker with or without the feature; the payloads the worker was sent, by mode. */
async function sentPayloads(feature: boolean): Promise<Record<string, Record<string, unknown> | undefined>> {
  const h = createHarness({ understandFirst: false, machines: { startingChecks: 0, features: WORKER_INVOCATION_FEATURES.filter((entry) => feature || entry !== CHECK_REPORT_NEW_TESTS_FEATURE) } });
  await h.registerProject();
  const start = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Code", workflow: true, workflowPath: "QUICK" });
  const task = (await readTask(h.deps, start.task.taskId))!;
  const bytes = Buffer.from("# Owner approved plan\n"); const digest = createHash("sha256").update(bytes).digest("hex");
  const at = new Date(h.clock.now).toISOString();
  const artifact = { id: "plan", type: "plan" as const, version: 1, sha256: digest, objectKey: "plan.md", producer: "planner", createdAt: at };
  const workflow = { ...task.workflow!, revision: task.workflow!.revision + 1, stage: "IMPLEMENT" as const, state: "READY" as const, artifacts: [artifact],
    decisions: [{ requestId: newRequestId(), workflowRevision: 2, decision: "APPROVE" as const, artifactDigest: digest, actorId: task.ownerKey, actorRole: "TASK_OWNER" as const, reason: "approved", at }] };
  await h.store.update({ key: taskKey(task.taskId), ops: [change.set("workflow", toDocument(workflow))] });
  const location = await workspaceKeys(h.deps, task.workspaceId);
  await h.store.update({ key: location.workspaceKey, ops: [change.set("status", "READY"), change.set("activeOperationId", null)] });
  h.deps.artifacts = { get: async () => bytes };
  expect(await startImplementation(h.deps, { taskId: task.taskId, workflowRevision: workflow.revision })).toBe("STARTED");
  await h.flow.dispatchOnce({ maxMessages: 10 });
  const workspace = (await readWorkspace(h.deps, task.workspaceId))!;
  const sent: Record<string, Record<string, unknown> | undefined> = {};
  for (const operation of await workspaceOperations(h.deps, task.workspaceId)) {
    const job = h.machines.delivered(workspace.machine!.machineId).find((entry) => entry.operationId === operation.id) as { payload?: Record<string, unknown> } | undefined;
    if (job !== undefined && operation.workflowMode !== undefined) sent[operation.workflowMode] = job.payload;
  }
  return sent;
}

describe("checkReportNewTests on a run's payload", () => {
  it("is sent on a build run to a worker that lists the feature", async () => {
    const sent = await sentPayloads(true);
    expect(sent["IMPLEMENT"]).toBeDefined();
    expect(sent["IMPLEMENT"]?.["checkReportNewTests"]).toBe(true);
  });

  it("is not sent to a worker that does not list the feature, and the build run still goes", async () => {
    const sent = await sentPayloads(false);
    expect(sent["IMPLEMENT"]).toBeDefined();
    expect(sent["IMPLEMENT"]).not.toHaveProperty("checkReportNewTests");
  });

  it("is a feature the broker may require and the worker implements, and the payload may carry it", () => {
    expect(CHECK_REPORT_NEW_TESTS_FEATURE).toBe("task.checkReportNewTests.v1");
    expect(WORKER_INVOCATION_FEATURES).toContain(CHECK_REPORT_NEW_TESTS_FEATURE);
    expect(WORKER_IMPLEMENTED_FEATURES as readonly string[]).toContain(CHECK_REPORT_NEW_TESTS_FEATURE);
    const invocation = (workflowMode: string) => ({ protocolVersion: 1, kind: "task", operationId: "00000000-0000-4000-8000-000000000001", workspaceId: "00000000-0000-4000-8000-000000000002", fence: 1, projectRevision: 1, callbackCapability: "c".repeat(64),
      payload: { conversationId: "00000000-0000-4000-8000-000000000003", prompt: "p", workflowMode, checkReportNewTests: true } });
    expect(WorkerInvocationSchema.safeParse(invocation("IMPLEMENT")).success).toBe(true);
  });
});

// Batch TOOLCHAINS (12-12): the coding run is told the project's verified test commands (the profile's verified Test capability, the planner's own source), so the coder runs `.venv/bin/pytest` and not a system
// `python3 -m pytest`. A project with none says nothing more than before.
import { describe, expect, it } from "vitest";
import { WORKER_INVOCATION_FEATURES, type JsonValue, type ProjectProfile, type WorkflowSnapshot } from "@agentx/contracts";
import { startImplementation } from "../../packages/broker/src/core/build-step/start.js";
import { writeProjectProfile } from "../../packages/broker/src/core/environment/profile-store.js";
import { readTask, workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import { readWorkspace } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { createHarness, definition, newRequestId } from "../support/task-flow-harness.js";

const profileWithTest = (test: unknown): ProjectProfile => ({ projectId: "payments", version: 1, updatedAt: "2026-12-10T10:00:00Z", units: [{ path: "repo/demo", language: ["python"], ...(test === undefined ? {} : { test }) }] } as unknown as ProjectProfile);
const verified = { state: "verified", source: "scan", value: { command: ".venv/bin/pytest -q", tests: 4, minutes: 1, baselineRef: "k" } };

async function codingPrompt(test: unknown): Promise<string> {
  const h = createHarness({ understandFirst: false, machines: { startingChecks: 0, features: WORKER_INVOCATION_FEATURES } });
  await h.registerProject(definition);
  if (test !== undefined) await writeProjectProfile(h.store, h.deps.companyId, "payments", profileWithTest(test), undefined);
  const started = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Change", workflow: true, workflowPath: "QUICK" });
  const answered = new Set<string>();
  for (let round = 0; round < 8; round++) {
    const current = (await readWorkspace(h.deps, started.task.workspaceId))!;
    if (current.status === "READY" && current.activeOperationId === null) break;
    await h.flow.dispatchOnce({ maxMessages: 10 }); h.clock.advance(70);
    const after = (await readWorkspace(h.deps, started.task.workspaceId))!;
    const job = after.machine === undefined ? undefined : h.machines.delivered(after.machine.machineId).find((entry) => !answered.has(entry.operationId));
    if (job === undefined) continue; answered.add(job.operationId);
    await h.flow.recordResult({ workspaceId: after.id, operationId: job.operationId, fence: job.fence ?? after.fence, status: "SUCCEEDED" });
  }
  const task = (await readTask(h.deps, started.task.taskId))!;
  const workflow = { ...task.workflow!, revision: task.workflow!.revision + 1, stage: "IMPLEMENT", state: "READY", fixSource: "conflict", fixProblems: ["a.txt"], checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [] } } as unknown as WorkflowSnapshot;
  await h.store.update({ key: taskKey(task.taskId), ops: [{ op: "set", path: ["workflow"], value: JSON.parse(JSON.stringify(workflow)) as JsonValue }] });
  h.deps.artifacts = { get: async () => undefined };
  expect(await startImplementation(h.deps, { taskId: task.taskId, workflowRevision: workflow.revision })).toBe("STARTED");
  const operation = (await workspaceOperations(h.deps, task.workspaceId)).find((entry) => entry.workflowMode === "IMPLEMENT")!;
  await h.flow.dispatchOnce({ maxMessages: 10 });
  const workspace = (await readWorkspace(h.deps, task.workspaceId))!;
  const job = h.machines.delivered(workspace.machine!.machineId).find((entry) => entry.operationId === operation.id)!;
  return String((job.payload as { prompt?: unknown }).prompt);
}

describe("the coding run is given the project's verified test commands", () => {
  it("a verified command is in the prompt, with the warning about a system python -m pytest; a project with none gets neither", async () => {
    const prompt = await codingPrompt(verified);
    expect(prompt).toContain("```\n.venv/bin/pytest -q  # in repo/demo\n```");
    expect(prompt).toContain("No module named pytest");
    const none = await codingPrompt(undefined);
    expect(none).not.toContain("which Get ready ran and verified");
    expect(await codingPrompt({ ...verified, stale: true })).not.toContain("which Get ready ran and verified");
  });
});

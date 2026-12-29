// OP-RULES2 1228: the coding run of an approved plan carries the plan's test names (the wiring of `withPlannedTestNames` into the step that starts coding), in the prompt and in the plan kept for compaction.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { OPERATION_PROMPT_MAX_BYTES, WORKER_INVOCATION_FEATURES, canonicalJson, type JsonValue, type WorkflowSnapshot } from "@agentx/contracts";
import { startImplementation } from "../../packages/broker/src/core/build-step/start.js";
import { workspaceOperations, readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { readWorkspace } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { createHarness, definition, newRequestId } from "../support/task-flow-harness.js";

const PLAN = canonicalJson({
  schemaVersion: 1, title: "Add tax", why: [{ text: "w", author: "A" }], claims: [{ id: "1", text: "The cart total adds tax." }], notChanging: ["none"], risks: ["none"], decisions: [],
  provesTests: { "1": ["src/cart.test.ts::cart total adds tax"] },
});

async function dispatched(plan: string, ownerNote?: string, lines: string[] = []): Promise<{ prompt: string; approved: string }> {
  const h = createHarness({ understandFirst: false, machines: { startingChecks: 0, features: WORKER_INVOCATION_FEATURES } });
  await h.registerProject(definition);
  h.deps.log = (entry: unknown) => { lines.push(JSON.stringify(entry)); };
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
  const artifact = { type: "plan", version: 1, format: "structured", objectKey: "plan.json", sha256: createHash("sha256").update(plan, "utf8").digest("hex"), createdAt: "2026-12-28T00:00:00.000Z" };
  const workflow = { ...task.workflow!, revision: task.workflow!.revision + 1, stage: "IMPLEMENT", state: "READY", artifacts: [artifact], checkPolicy: { required: [], optional: [], selectedOptionalIds: [] } } as unknown as WorkflowSnapshot;
  await h.store.update({ key: taskKey(task.taskId), ops: [{ op: "set", path: ["workflow"], value: JSON.parse(JSON.stringify(workflow)) as JsonValue }] });
  h.deps.artifacts = { get: async (key) => (key === "plan.json" ? new TextEncoder().encode(plan) : undefined) };
  expect(await startImplementation(h.deps, { taskId: task.taskId, workflowRevision: workflow.revision }, ownerNote === undefined ? undefined : { requestId: newRequestId(), instructions: ownerNote })).toBe("STARTED");
  const operation = (await workspaceOperations(h.deps, task.workspaceId)).find((entry) => entry.workflowMode === "IMPLEMENT")!;
  await h.flow.dispatchOnce({ maxMessages: 10 });
  const workspace = (await readWorkspace(h.deps, task.workspaceId))!;
  const job = h.machines.delivered(workspace.machine!.machineId).find((entry) => entry.operationId === operation.id)!;
  const payload = job.payload as { prompt?: unknown; workflowApprovedPlan?: { markdown?: unknown } };
  return { prompt: String(payload.prompt), approved: String(payload.workflowApprovedPlan?.markdown) };
}

describe("the coding run of a plan that names tests", () => {
  it("is given the names, in the prompt and in the plan kept for compaction", async () => {
    const { prompt, approved } = await dispatched(PLAN);
    for (const text of [prompt, approved]) {
      expect(text).toContain("## Tests named for each requirement");
      expect(text).toContain("- Requirement 1: `src/cart.test.ts::cart total adds tax`");
    }
  });

  it("goes ahead without a list that is too big, and logs counts only", async () => {
    const names = Array.from({ length: 20 }, (_, index) => `t/${"n".repeat(400)}${String(index)}.test.ts::secretive name`);
    const lines: string[] = [];
    const { prompt } = await dispatched(canonicalJson({ ...(JSON.parse(PLAN) as Record<string, unknown>), provesTests: { "1": names } }), undefined, lines);
    expect(prompt).not.toContain("## Tests named for each requirement");
    const line = lines.filter((entry) => entry.includes("build_step.test_names_left_out"));
    expect(line).toHaveLength(1);
    expect(line[0]).toContain('"names":20');
    expect(line[0]).not.toContain("secretive");
  });

  it("goes ahead without the list when the list alone would take the prompt over what a step accepts", async () => {
    const small = (await dispatched(PLAN, "n")).prompt;
    // The owner's note fills the prompt to 100 bytes under the limit without the list: with it, over.
    const note = "n".repeat(OPERATION_PROMPT_MAX_BYTES - 100 - (Buffer.byteLength(small) - 1 - Buffer.byteLength(small.slice(small.indexOf("\n## Tests named for each requirement"), small.indexOf("total adds tax`\n") + "total adds tax`\n".length))));
    const lines: string[] = [];
    const { prompt } = await dispatched(PLAN, note, lines);
    expect(prompt).not.toContain("## Tests named for each requirement");
    expect(prompt).toContain(note);
    expect(lines.filter((entry) => entry.includes("build_step.test_names_left_out"))).toHaveLength(1);
  });

  it("is given no such section when the plan names none", async () => {
    const { provesTests: _named, ...rest } = JSON.parse(PLAN) as Record<string, unknown>;
    void _named;
    expect((await dispatched(canonicalJson(rest))).prompt).not.toContain("## Tests named for each requirement");
  });
});

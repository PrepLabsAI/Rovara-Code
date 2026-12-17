// P4b (beta 2026-12-17): a task whose own setup step was STOPPED part way (the setup's time budget ran out in a package install) leaves a half-made install; the coding run is told which step and command, and to run that
// same command again before the tests. Nothing here is language-specific: the same words for any package manager. A step that ended with an error of its own, and a task whose setup finished, get nothing.
import { describe, expect, it } from "vitest";
import { WORKER_INVOCATION_FEATURES, type JsonValue, type SetupOutcome, type WorkflowSnapshot } from "@agentx/contracts";
import { startImplementation } from "../../packages/broker/src/core/build-step/start.js";
import { unfinishedSetupNote } from "../../packages/broker/src/core/build-step/prompts.js";
import { readTask, workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import { readWorkspace } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { createHarness, definition, newRequestId } from "../support/task-flow-harness.js";

const stopped = (reason: "timed_out" | "killed" | "exited" | "could_not_run", command = "pnpm install --frozen-lockfile"): SetupOutcome => ({
  setup: "failed", readinessSkipped: true,
  failed: [{ stage: "setup", index: 1, reason, ...(reason === "exited" ? { exitCode: 1 } : {}), command, summary: "setup step 2 stopped" }],
} as unknown as SetupOutcome);

async function codingPrompt(outcome: SetupOutcome | undefined): Promise<string> {
  const h = createHarness({ understandFirst: false, machines: { startingChecks: 0, features: WORKER_INVOCATION_FEATURES } });
  await h.registerProject(definition);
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
  if (outcome !== undefined) await h.store.update({ key: taskKey(task.taskId), ops: [{ op: "set", path: ["setupOutcome"], value: JSON.parse(JSON.stringify(outcome)) as JsonValue }] });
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

describe("the coding run is told when its own setup did not finish", () => {
  it("a step the time budget stopped is named with its command, and the prompt says to run that command again before the tests", async () => {
    const prompt = await codingPrompt(stopped("timed_out"));
    expect(prompt).toContain("setup step 2 ran out of time before it was done");
    expect(prompt).toContain("`pnpm install --frozen-lockfile`");
    expect(prompt).toContain("run that same command again");
    expect(prompt).toContain("do not claim a test passed that did not run");
    expect(await codingPrompt(stopped("killed"))).toContain("setup step 2 was stopped before it was done");
  });

  it("a step that ended with an error of its own, a setup that finished and a task with no outcome say nothing", async () => {
    for (const outcome of [stopped("exited"), stopped("could_not_run"), { setup: "ok" } as SetupOutcome, undefined]) {
      expect(await codingPrompt(outcome)).not.toContain("own setup did not finish");
    }
  });
});

describe("unfinishedSetupNote", () => {
  const step = { stage: "setup" as const, step: 3, reason: "timed_out" as const, command: "composer install --prefer-source --no-interaction" };
  it("is the same words for any package manager, keeps the command a data code span, and is empty without a command, a stopped setup step or a failure", () => {
    expect(unfinishedSetupNote(step)).toContain("`composer install --prefer-source --no-interaction`");
    expect(unfinishedSetupNote({ ...step, command: "echo `id`" })).toContain("`echo 'id'`");
    expect(unfinishedSetupNote(undefined)).toBe("");
    const { command: _command, ...noCommand } = step;
    void _command;
    expect(unfinishedSetupNote(noCommand)).toBe("");
    expect(unfinishedSetupNote({ ...step, stage: "readiness" })).toBe("");
    expect(unfinishedSetupNote({ ...step, reason: "exited" })).toBe("");
    expect(unfinishedSetupNote({ ...step, reason: "could_not_run" })).toBe("");
  });
});

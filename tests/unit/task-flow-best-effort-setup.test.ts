// W-PREP, broker side: a person's failed setup check no longer refuses a start; the task's own preparation is sent in best effort (for a worker that lists the feature); the setup outcome the worker reports is stored once on
// the task, drawn in the pull request's "Test setup" section, noticed in one line on the task, and gives the auto-fix signal `setupFailedInTask` its producer.
import { describe, expect, it } from "vitest";
import { PREPARE_BEST_EFFORT_FEATURE, WORKER_INVOCATION_FEATURES, projectMetaKey, type JsonValue, type ProjectDefinition } from "@agentx/contracts";
import { readOutcome } from "../../packages/broker/src/services/callbacks.js";
import { buildSetupCheck, relayCheck } from "../../packages/broker/src/core/workspace/task-less-check.js";
import { prepareLinesOf, setupFailureOf, setupOutcomeFacts, setupOutcomeNotice } from "../../packages/broker/src/core/prepare/outcome.js";
import { readTask, taskViewOf, workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import { readWorkspace } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { createHarness, definition, newRequestId, type Harness } from "../support/task-flow-harness.js";

const project = (name = "payments"): ProjectDefinition => ({ ...definition, name, setup: [{ cwd: "repo/demo", executable: "npm", args: ["ci"], timeoutSeconds: 60 }], readiness: [{ cwd: "repo/demo", executable: "npm", args: ["test"], timeoutSeconds: 60 }] });
const FAILED = { setup: "failed", readinessSkipped: true, failed: [{ stage: "setup", index: 0, reason: "exited", exitCode: 1 }] } as const;

async function world(options: { feature?: boolean } = {}) {
  const features = WORKER_INVOCATION_FEATURES.filter((feature) => options.feature !== false || feature !== PREPARE_BEST_EFFORT_FEATURE);
  const h = createHarness({ understandFirst: false, machines: { startingChecks: 0, features } });
  await h.registerProject(project());
  await h.store.put({ item: { ...projectMetaKey(h.deps.companyId, "payments"), entityType: "PROJECT_META" } });
  const logs: unknown[] = [];
  h.deps.log = (entry) => { logs.push(entry); };
  return { h, logs };
}
const start = (h: Harness) => h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Change a thing", workflow: true, workflowPath: "QUICK" });

/** The prepare job the worker machine was delivered, and the operation's own stored payload. */
async function deliveredPrepare(h: Harness, workspaceId: string) {
  await h.flow.dispatchOnce({ maxMessages: 10 });
  const workspace = (await readWorkspace(h.deps, workspaceId))!;
  const operation = (await workspaceOperations(h.deps, workspaceId)).find((entry) => entry.kind === "prepare")!;
  const job = h.machines.delivered(workspace.machine!.machineId).find((entry) => entry.operationId === operation.id) as { payload?: Record<string, unknown> } | undefined;
  return { workspace, operation, job };
}
async function finishPrepare(h: Harness, workspaceId: string, result: unknown) {
  const { workspace, operation } = await deliveredPrepare(h, workspaceId);
  await h.flow.recordResult({ workspaceId, operationId: operation.id, fence: workspace.fence, status: "SUCCEEDED", outcome: { kind: "prepared", ...(result === undefined ? {} : { setup: result as never }) } });
}

describe("a person's failed setup check does not refuse a start", () => {
  it("the check fails (strict: PREPARATION_FAILED, status failed) and the start still goes through", async () => {
    const { h } = await world();
    const { setupStateOf } = await import("../../packages/broker/src/core/workspace/task-less-check.js");
    const own = buildSetupCheck(h.deps, { project: "payments", revision: 1, startedBy: "local-owner", requestId: newRequestId(), candidate: false });
    expect((await h.store.transact(own.items)).applied).toBe(true);
    await relayCheck(h.deps, own);
    await h.flow.dispatchOnce({ maxMessages: 10 });
    const workspace = (await readWorkspace(h.deps, own.workspaceId))!;
    await h.flow.recordResult({ workspaceId: own.workspaceId, operationId: own.operationId, fence: workspace.fence, status: "FAILED", error: "setup step 0 (npm ci in repo/demo) exited 1" });
    await h.store.update({ key: projectMetaKey(h.deps.companyId, "payments"), ops: [{ op: "set", path: ["setupCheck"], value: own.mark as unknown as JsonValue }] });
    expect((await setupStateOf(h.deps, "payments", project())).status, "the check itself stays strict").toBe("failed");
    const started = await start(h);
    expect(started.task.taskId).toBeDefined();
  });
});

describe("the task's own preparation", () => {
  it("is sent in best effort to a worker that lists the feature", async () => {
    const { h } = await world();
    const started = await start(h);
    const { operation, job } = await deliveredPrepare(h, started.task.workspaceId);
    expect(operation.dispatch.payload).toMatchObject({ setupMode: "best_effort" });
    expect(job?.payload).toMatchObject({ setupMode: "best_effort" });
  });

  it("drops the mode for an older worker, logged (old worker = old behaviour during a rollout only)", async () => {
    const { h, logs } = await world({ feature: false });
    const started = await start(h);
    const { job } = await deliveredPrepare(h, started.task.workspaceId);
    expect(job?.payload).not.toHaveProperty("setupMode");
    expect(JSON.stringify(logs)).toContain("prepare_best_effort_dropped_unsupported_worker");
  });

  it("the setup check's own preparation sends no mode: it stays strict", async () => {
    const { h } = await world();
    const own = buildSetupCheck(h.deps, { project: "payments", revision: 1, startedBy: "local-owner", requestId: newRequestId(), candidate: false });
    expect(own.items.some((item) => JSON.stringify(item).includes("setupMode"))).toBe(false);
  });
});

describe("the setup outcome the worker reports", () => {
  it("is stored once on the task, drawn in the pull request's setup line, noticed on the task, and gives setupFailedInTask a producer", async () => {
    const { h } = await world();
    const started = await start(h);
    await finishPrepare(h, started.task.workspaceId, FAILED);
    const stored = (await readTask(h.deps, started.task.taskId))!;
    expect(stored.setupOutcome).toEqual(FAILED);
    expect(setupOutcomeFacts(stored)).toEqual({ setupFailedInTask: true });
    const view = await taskViewOf(h.deps, stored);
    expect(view.setupRecheck, "one line on the task, through the line the re-check uses").toBe("Setup couldn't finish; work continues.");
  });

  it("keeps the failing step's command and scrubbed output through the prepare result, and the task view shows them (SETUP-STEP-ERROR-1201)", async () => {
    const { h } = await world();
    const started = await start(h);
    const failed = { setup: "failed", readinessSkipped: true, failed: [{ stage: "setup", index: 8, reason: "exited", exitCode: 2, command: "uv sync", outputTail: "error: no solution found" }] };
    await finishPrepare(h, started.task.workspaceId, failed);
    const stored = (await readTask(h.deps, started.task.taskId))!;
    expect(stored.setupOutcome).toEqual(failed);
    expect((await taskViewOf(h.deps, stored)).setupFailure).toEqual({ stage: "setup", step: 9, reason: "exited", exitCode: 2, command: "uv sync", outputTail: "error: no solution found" });
    expect(setupFailureOf(stored)?.step).toBe(9);
  });

  it("is kept once: an outcome already on the task is never replaced by a later report", async () => {
    const { h } = await world();
    const started = await start(h);
    await h.store.update({ key: taskKey(started.task.taskId), ops: [{ op: "set", path: ["setupOutcome"], value: { setup: "partial" } as unknown as JsonValue }] });
    await finishPrepare(h, started.task.workspaceId, FAILED);
    expect((await readTask(h.deps, started.task.taskId))!.setupOutcome).toEqual({ setup: "partial" });
  });

  it("a passing outcome says nothing (no notice, no fact); a test-command-only failure is a partial outcome that is no setup failure", async () => {
    const { h } = await world();
    const started = await start(h);
    await finishPrepare(h, started.task.workspaceId, { setup: "ok" });
    const stored = (await readTask(h.deps, started.task.taskId))!;
    expect(stored.setupOutcome).toEqual({ setup: "ok" });
    expect(setupOutcomeFacts(stored)).toEqual({});
    expect((await taskViewOf(h.deps, stored)).setupRecheck).toBeUndefined();
    expect(setupOutcomeFacts({ setupOutcome: { setup: "partial" } })).toEqual({});
    expect(setupOutcomeFacts({})).toEqual({});
  });

  it("an outcome the broker cannot read is no outcome (a worker that sends none, a strict preparation)", async () => {
    const { h } = await world();
    const started = await start(h);
    await finishPrepare(h, started.task.workspaceId, undefined);
    expect((await readTask(h.deps, started.task.taskId))!.setupOutcome).toBeUndefined();
  });
});

describe("the stored outcome is read tolerantly (a record written by a newer release)", () => {
  const stored = (setupOutcome: unknown) => ({ setupOutcome }) as never;
  it("an unknown reason prints fixed words, never undefined; an unreadable record is no outcome", () => {
    const line = prepareLinesOf(stored({ setup: "failed", failed: [{ stage: "setup", index: 0, reason: "from-the-future" }] })).join(" ");
    expect(line).toContain("setup step 1 could not run");
    expect(line).not.toContain("undefined");
    expect(setupOutcomeFacts(stored({ setup: "failed", futureField: 1 }))).toEqual({ setupFailedInTask: true });
    // Absent is no outcome; PRESENT but unreadable is the generic "did not finish", never silence.
    expect(prepareLinesOf({})).toEqual([]);
    expect(setupOutcomeNotice({})).toBeUndefined();
    for (const garbage of [{ setup: "from-the-future" }, "garbage", { setup: "failed", failed: [{ stage: "from-the-future", index: 0, reason: "exited" }] }]) {
      expect(setupOutcomeNotice(stored(garbage)), JSON.stringify(garbage)).toBe("Setup couldn't finish; work continues.");
      expect(setupOutcomeFacts(stored(garbage))).toEqual({ setupFailedInTask: true });
      expect(prepareLinesOf(stored(garbage)).join(" ")).toContain("Setup couldn't finish");
    }
  });
});

describe("the prepare result's setupOutcome", () => {
  const operation = { kind: "prepare" } as never;
  it("is read tolerantly from the worker's result: what reads is kept, what does not is no outcome, and the base still reads", async () => {
    expect(await readOutcome({} as never, operation, { preparedBase: [], setupOutcome: FAILED })).toMatchObject({ kind: "prepared", setup: FAILED });
    expect(await readOutcome({} as never, operation, { setupOutcome: { setup: "failed", futureField: 1, failed: [{ stage: "setup", index: 0, reason: "new-reason" }] } })).toMatchObject({ setup: { setup: "failed", failed: [{ reason: "could_not_run" }] } });
    // Present but unreadable: the worker said something went wrong, so the task says the setup did not finish (never nothing).
    expect(await readOutcome({} as never, operation, { setupOutcome: { setup: "weird" } })).toEqual({ kind: "prepared", setup: { setup: "failed", readinessSkipped: true } });
    expect(await readOutcome({} as never, operation, {})).toEqual({ kind: "prepared" });
    expect(await readOutcome({} as never, operation, undefined)).toEqual({ kind: "prepared" });
  });
});

// SESSION-1 on the real task flow (the fake worker machines): what a worker is sent, and what it is not.
//  - the session's preparation only CLONES, pinned to the commits the broker read (no project install), and its first step carries the descriptor;
//  - a worker that does not list `task.environmentRun.v1` NEVER gets the step: the step ends in the fixed "too old" words and the run ends failed with a fixed sentence (it neither hangs nor runs the old setup path);
//  - money: a company whose model check is refused still STARTS a session (every repository that needs no AI can finish) but with its AI OFF, and is marked in use; an ordinary start with the same check is refused;
//    nothing in the start turns the AI on for a company the gateway would stop (the AI call itself is metered and stopped by the gateway: tested in worker-environment-run).
import { describe, expect, it, vi } from "vitest";
import { ENVIRONMENT_RUN_FEATURE, ENVIRONMENT_RUN_V2_FEATURE, PREPARE_PINS_FEATURE, WORKER_INVOCATION_FEATURES, agentXError, queryAll, type WorkerInvocation } from "@agentx/contracts";
import { startTask } from "../../packages/broker/src/core/task-flow/start.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import type { EnvironmentRunDescriptor, OperationRecord, WorkspaceRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { SESSION_LIMITS } from "../../packages/broker/src/core/environment/session.js";
import { COMPANY, createHarness, newRequestId, type Harness } from "../support/task-flow-harness.js";

/** What a current worker lists (the invocation features, and the ones the clone-only preparation needs). */
const CURRENT: string[] = [...WORKER_INVOCATION_FEATURES, "task.agentRun", PREPARE_PINS_FEATURE];
const COMMIT = "a".repeat(40);
const TOO_OLD = "this worker is too old to run this step; upgrade it";

async function drain(h: Harness, rounds = 12): Promise<void> {
  for (let round = 0; round < rounds; round += 1) {
    const report = await h.flow.dispatchOnce({ maxMessages: 10 });
    if (report.received === 0) return;
    h.clock.advance(70);
  }
}
const operationsOf = async (h: Harness, workspaceId: string): Promise<OperationRecord[]> =>
  (await queryAll(h.store, { pk: workspaceKey(COMPANY, workspaceId).pk, sk: { op: "beginsWith", prefix: "OPERATION#" } })).map((item) => item as unknown as OperationRecord).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.fence - b.fence);

const SENDER = "person p_0a1b2c";
async function startSession(h: Harness, environment: Partial<EnvironmentRunDescriptor> = {}) {
  await h.registerProject();
  const run = { setupAgent: { limits: { ...SESSION_LIMITS }, seenTaskId: undefined, environment: { reason: "first" as const, repos: [{ repo: "demo", commit: COMMIT, startedFrom: "scan" as const }], ...environment } } };
  const result = await startTask(h.deps, h.owner, { requestId: newRequestId(), project: "payments", instructions: "Get the project ready", title: "Get payments ready" }, run);
  return result.task;
}

async function prepared(h: Harness, taskId: string, workspaceId: string) {
  await drain(h);
  const workspace = (await h.store.get(workspaceKey(COMPANY, workspaceId))) as unknown as WorkspaceRecord;
  const machineId = workspace.machine!.machineId;
  const prepare = h.machines.delivered(machineId).at(-1)!;
  h.machines.finish(machineId, prepare.operationId);
  await h.flow.recordResult({ workspaceId, operationId: prepare.operationId, fence: 1, status: "SUCCEEDED", outcome: { kind: "prepared", result: { repositories: [{ repositoryId: "demo", baseCommitSha: COMMIT }] } } as never });
  await drain(h);
  return { machineId, prepare, taskId };
}
const taskInvocation = (h: Harness, machineId: string): WorkerInvocation | undefined => h.machines.delivered(machineId).filter((entry) => entry.kind === "task").at(-1);

describe("what a Get ready session sends a worker", () => {
  it("prepares by cloning only, pinned to the broker's commits, then sends the step with the session's descriptor and fixed limits", async () => {
    const h = createHarness({ machines: { features: CURRENT } });
    const task = await startSession(h);
    const { machineId, prepare } = await prepared(h, task.taskId, task.workspaceId);
    const payload = (prepare as unknown as { payload: Record<string, unknown> }).payload;
    expect(payload).toMatchObject({ readOnly: true, pins: [{ repository: "demo", commit: COMMIT }] });
    expect(payload["setupMode"]).toBeUndefined();
    const step = taskInvocation(h, machineId) as unknown as { payload: { workflowMode: string; setupAgent: { environmentRun: unknown; limits: { budgetCents: number } } } } | undefined;
    expect(step?.payload.workflowMode).toBe("SETUP_AGENT");
    expect(step?.payload.setupAgent.environmentRun).toEqual({ reason: "first", repos: [{ repo: "demo", startedFrom: "scan" }] });
    expect(step?.payload.setupAgent.limits.budgetCents).toBe(300);
  });

  it("a worker without task.environmentRun.v1 never gets the step: it ends in the fixed words and the run ends failed, not hung", async () => {
    const h = createHarness({ machines: { features: CURRENT.filter((feature) => feature !== ENVIRONMENT_RUN_FEATURE) } });
    const task = await startSession(h);
    const { machineId } = await prepared(h, task.taskId, task.workspaceId);
    expect(taskInvocation(h, machineId)).toBeUndefined();
    const operations = await operationsOf(h, task.workspaceId);
    expect(operations.at(-1)).toMatchObject({ kind: "task", status: "FAILED", error: TOO_OLD });
    const ended = await readTask(h.deps, task.taskId);
    expect(ended?.environmentRunEnd).toMatchObject({ status: "failed", stop: "infrastructure" });
    expect(ended?.environmentRunEnd?.failure).not.toContain("old");
  });
});

describe("which worker a Get ready run needs (SESSION-2)", () => {
  const V1_ONLY = CURRENT.filter((feature) => feature !== ENVIRONMENT_RUN_V2_FEATURE);
  const record = { repos: [{ repo: "demo", commit: COMMIT, startedFrom: "record" as const, base: { revision: 1, digest: "d".repeat(64) } }] };
  const stepOf = (h: Harness, machineId: string) => taskInvocation(h, machineId) as unknown as { payload: { setupAgent: { environmentRun: { repos: unknown; note?: unknown } } } } | undefined;

  it("a plain first run, from the scan, still goes to a worker that only knows version 1", async () => {
    const h = createHarness({ machines: { features: V1_ONLY } });
    const task = await startSession(h);
    const { machineId } = await prepared(h, task.taskId, task.workspaceId);
    expect(stepOf(h, machineId)?.payload.setupAgent.environmentRun.repos).toEqual([{ repo: "demo", startedFrom: "scan" }]);
  });

  it.each([
    ["a start from the saved setup", record],
    ["a Continue", { continueOf: "task-before" }],
    ["a run with a note", { note: { text: "use pnpm", sender: SENDER } }],
  ])("%s is never sent to a worker without version 2: it ends in the fixed words and the run ends failed, not hung", async (_name, environment) => {
    const h = createHarness({ machines: { features: V1_ONLY } });
    const task = await startSession(h, environment);
    const { machineId } = await prepared(h, task.taskId, task.workspaceId);
    expect(taskInvocation(h, machineId)).toBeUndefined();
    expect((await operationsOf(h, task.workspaceId)).at(-1)).toMatchObject({ kind: "task", status: "FAILED", error: TOO_OLD });
    expect((await readTask(h.deps, task.taskId))?.environmentRunEnd).toMatchObject({ status: "failed", stop: "infrastructure" });
  });

  it("a worker with version 2 gets where each repository starts from and the person's note, and never the saved lines or the pins", async () => {
    const h = createHarness({ machines: { features: CURRENT } });
    const task = await startSession(h, { ...record, note: { text: "use pnpm", sender: SENDER } });
    const { machineId } = await prepared(h, task.taskId, task.workspaceId);
    const environmentRun = stepOf(h, machineId)?.payload.setupAgent.environmentRun;
    expect(environmentRun).toMatchObject({ repos: [{ repo: "demo", startedFrom: "record" }], note: { text: "use pnpm", sender: SENDER } });
    expect(JSON.stringify(environmentRun)).not.toContain("digest");
  });
});

describe("money: the AI is never turned on by the start", () => {
  const refusing = (h: Harness) => { h.deps.startModelCheck = async () => agentXError("CONFIG_INVALID", "the company's model is not offered"); return vi.fn(async () => undefined); };

  it("a company whose model check refuses still starts a session, with its AI OFF, marked in use; the step tells the worker", async () => {
    const h = createHarness({ machines: { features: CURRENT } });
    const marked = refusing(h);
    h.deps.markInUse = marked;
    const task = await startSession(h);
    expect((await readTask(h.deps, task.taskId))?.environmentRun?.ai).toBe("off");
    expect(marked).toHaveBeenCalledTimes(1);
    const { machineId } = await prepared(h, task.taskId, task.workspaceId);
    expect((taskInvocation(h, machineId) as unknown as { payload: { setupAgent: { environmentRun: { ai?: string } } } }).payload.setupAgent.environmentRun.ai).toBe("off");
  });

  it("a readiness fault that throws also starts the session with its AI off (the deterministic repositories still finish)", async () => {
    const h = createHarness({ machines: { features: CURRENT } });
    h.deps.startModelCheck = async () => { throw agentXError("RUNTIME_UNAVAILABLE", "signed-price gateway is not ready"); };
    h.deps.markInUse = async () => undefined;
    expect((await readTask(h.deps, (await startSession(h)).taskId))?.environmentRun?.ai).toBe("off");
  });

  it("a ready model leaves the AI on, and an ordinary start with the refusing check is still refused", async () => {
    const ok = createHarness();
    ok.deps.startModelCheck = async () => undefined;
    const marked = vi.fn(async () => undefined);
    ok.deps.markInUse = marked;
    expect((await readTask(ok.deps, (await startSession(ok)).taskId))?.environmentRun?.ai).toBeUndefined();
    expect(marked).not.toHaveBeenCalled();
    const h = createHarness();
    refusing(h);
    await h.registerProject();
    await expect(startTask(h.deps, h.owner, { requestId: newRequestId(), project: "payments", instructions: "Add a /health endpoint" })).rejects.toMatchObject({ code: "CONFIG_INVALID" });
  });
});

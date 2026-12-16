// Lane core-money-stop, the flow's side (core/task-flow/money-stop.ts): on a deployed install a Stop and a close let a running model run send its usage before it is ended, a run whose
// usage never comes is marked `usageUnflushed` and books nothing (its actual figure is settled from the gateway's record on the next spend read), a run past a cap is stopped with a fixed reason, and each model run is admitted before it is handed to a worker that
// reports usage while it runs. Without `moneyStop` (the laptop) every one of these paths is as before.
import { describe, expect, it } from "vitest";
import { CANCEL_REASON_FEATURE, ROVARA_AI_ALLOWANCE_USED_MESSAGE, ROVARA_ALLOWANCE_REASON, USAGE_CHECKPOINTS_FEATURE, budgetExhaustedWords, stopWords, type Admission, type OrgId, type WorkerInvocation } from "@agentx/contracts";
import * as services from "../../packages/broker/src/services/index.js";
import { cancelTask } from "../../packages/broker/src/core/task-flow/cancel.js";
import { allowKeepGoing } from "../../packages/broker/src/core/task-flow/keep-going-more.js";
import { PAUSED_AT_LIMIT_REFUSAL } from "../../packages/broker/src/core/task-flow/owner-round.js";
import { operationKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { RUN_START_ACTION, SPEND_UNKNOWN_STOP_REASON, spendStopReason, USAGE_FLUSH_WAIT_MS, recordSpendStopLine, requestSpendStop, type MoneyStop } from "../../packages/broker/src/core/task-flow/money-stop.js";
import { RUN_LOST_GRACE_SECONDS, RUN_LOST_MESSAGE } from "../../packages/broker/src/core/task-flow/run-watch.js";
import type { OperationRecord, WorkspaceRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { createAllowAllAdmission } from "../../packages/broker/src/ports/policy-defaults.js";
import { readTask, workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import { projectTaskViewCore, standingFactsOf, stateOf } from "../../packages/broker/src/core/task-view/index.js";
import { COMPANY_DAY_CAP_REACHED } from "../../packages/broker/src/core-host/hosted-modules.js";
import { stoppedLine } from "../../packages/worker/src/run-task.js";
import { createHarness, newRequestId, type Harness, type HarnessOptions } from "../support/task-flow-harness.js";

const SCOPED_COMPANY = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId;
const FEATURES = ["task.workflowMode", "task.structuredPlans", USAGE_CHECKPOINTS_FEATURE];

interface StopWorld {
  h: Harness;
  /** Runs at each wait of a Stop (the worker's side: it may send its result here). */
  onWait: { run?: (() => Promise<void>) | undefined };
  cancels: WorkerInvocation[];
}

function world(options: { companyId?: OrgId; moneyStop?: boolean; features?: string[]; admission?: Admission; understandFirst?: boolean } = {}): StopWorld {
  const onWait: StopWorld["onWait"] = {};
  const dispatcher: { run?: () => Promise<unknown> } = {};
  const harness: HarnessOptions = {
    ...(options.companyId === undefined ? {} : { companyId: options.companyId }),
    machines: { features: options.features ?? FEATURES },
    ...(options.understandFirst === undefined ? {} : { understandFirst: options.understandFirst }),
    ...(options.admission === undefined ? {} : { admission: options.admission }),
    ...(options.moneyStop === false ? {} : {
      extra: (clock) => ({
        moneyStop: {
          pollMs: 1_000,
          // Each wait: the dispatcher hands over what was queued (the cancel), then the worker may answer.
          sleep: async (ms: number) => { clock.advance(ms / 1_000); await dispatcher.run?.(); const run = onWait.run; onWait.run = undefined; await run?.(); },
        } satisfies MoneyStop,
      }),
    }),
  };
  const h = createHarness(harness);
  dispatcher.run = () => h.flow.dispatchOnce({ maxMessages: 10 });
  // Every invocation handed to a machine, kept (the fake forgets a stopped machine's jobs).
  const deliver = h.machines.deliver.bind(h.machines);
  const cancels: WorkerInvocation[] = [];
  h.machines.deliver = async (machineId, invocation) => { if (invocation.kind === "cancel") cancels.push(structuredClone(invocation)); return deliver(machineId, invocation); };
  return { h, onWait, cancels };
}

/** A Full task whose planning step has been handed to its worker machine. */
async function runningPlan(h: Harness) {
  await h.registerProject();
  const started = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Rename the flag", workflow: true, workflowPath: "FULL" });
  const drain = async (): Promise<void> => {
    for (let round = 0; round < 12; round += 1) {
      if ((await h.flow.dispatchOnce({ maxMessages: 10 })).received === 0) return;
      h.clock.advance(70);
    }
  };
  await drain();
  const workspace = (await h.store.get(workspaceKey(h.deps.companyId, started.task.workspaceId))) as unknown as WorkspaceRecord;
  const machineId = workspace.machine!.machineId;
  const prepare = h.machines.delivered(machineId).at(-1)!;
  h.machines.finish(machineId, prepare.operationId);
  await h.flow.recordResult({ workspaceId: workspace.id, operationId: prepare.operationId, fence: 1, status: "SUCCEEDED", outcome: { kind: "prepared" } });
  await drain();
  const plan = h.machines.delivered(machineId).at(-1)!;
  return { taskId: started.task.taskId, workspaceId: workspace.id, machineId, operationId: plan.operationId, fence: plan.fence, plan, drain };
}

const operationOf = async (h: Harness, run: { workspaceId: string; operationId: string }): Promise<OperationRecord> => (await h.store.get(operationKey(h.deps.companyId, run.workspaceId, run.operationId))) as unknown as OperationRecord;
const cancelsTo = (w: Pick<StopWorld, "cancels">, run: { operationId: string }) => w.cancels.filter((invocation) => invocation.kind === "cancel" && invocation.payload.targetOperationId === run.operationId);

describe("Stop on a deployed install: the worker sends its usage first", () => {
  it("asks the worker to stop, waits for its end, and marks nothing unflushed when the worker's result came", async () => {
    const w = world(); const { h, onWait } = w;
    const run = await runningPlan(h);
    // The worker stops and reports (its usage batch precedes its result) during the wait.
    onWait.run = async () => { await h.flow.recordResult({ workspaceId: run.workspaceId, operationId: run.operationId, fence: run.fence, status: "CANCELLED" }); };
    const started = h.clock.now;
    expect(await cancelTask(h.deps, run.taskId)).toEqual({ nothingRunning: false });
    expect(cancelsTo(w, run)).toHaveLength(1);
    // The cancel carries no callback right: it is answered on its own request.
    expect(cancelsTo(w, run)[0]).toMatchObject({ kind: "cancel", workspaceId: run.workspaceId, fence: run.fence });
    expect(await operationOf(h, run)).toMatchObject({ status: "CANCELLED" });
    expect(await operationOf(h, run)).not.toHaveProperty("usageUnflushed");
    expect(h.clock.now - started).toBeLessThan(USAGE_FLUSH_WAIT_MS);
    const view = await h.flow.get(h.owner, run.taskId);
    expect(view.workflow).toMatchObject({ state: "BLOCKED", blockReason: "You stopped this step. Retry to run it again." });
  });

  it("does not block the next step a run that succeeded during the wait already started", async () => {
    const w = world({ understandFirst: true }); const { h, onWait } = w;
    await h.registerProject();
    const started = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Add a health endpoint", workflow: true });
    const drain = async (): Promise<void> => { for (let round = 0; round < 12; round += 1) { if ((await h.flow.dispatchOnce({ maxMessages: 10 })).received === 0) return; h.clock.advance(70); } };
    await drain();
    const workspace = (await h.store.get(workspaceKey(h.deps.companyId, started.task.workspaceId))) as unknown as WorkspaceRecord;
    const prepare = h.machines.delivered(workspace.machine!.machineId).at(-1)!;
    h.machines.finish(workspace.machine!.machineId, prepare.operationId);
    await h.flow.recordResult({ workspaceId: workspace.id, operationId: prepare.operationId, fence: 1, status: "SUCCEEDED", outcome: { kind: "prepared" } });
    await drain();
    const understand = h.machines.delivered(workspace.machine!.machineId).at(-1)!;
    expect(understand).toMatchObject({ kind: "task", payload: { workflowMode: "UNDERSTAND" } });
    onWait.run = async () => {
      await h.flow.recordResult({ workspaceId: workspace.id, operationId: understand.operationId, fence: understand.fence, status: "SUCCEEDED", outcome: { kind: "understood", assessment: { kind: "ready", path: "QUICK", restatement: "Add a health endpoint", assumptions: ["It returns 200"] } } });
    };
    await cancelTask(h.deps, started.task.taskId);
    expect((await h.flow.get(h.owner, started.task.taskId)).workflow).toMatchObject({ stage: "PLAN", state: "RUNNING" });
  });

  it("marks the run unflushed when the cancel cannot reach the worker (its machine is gone): the dispatcher drops it and the wait runs out", async () => {
    const w = world(); const { h } = w;
    const run = await runningPlan(h);
    await h.machines.terminate(run.machineId);
    await cancelTask(h.deps, run.taskId);
    // The dispatcher tried it once (the machine answers "not found", which is not retried).
    expect(cancelsTo(w, run)).toHaveLength(1);
    expect(await operationOf(h, run)).toMatchObject({ status: "CANCELLED", usageUnflushed: true });
  });

  it("the broker never reaches the worker itself: the cancel is a dispatch message the dispatcher delivers, and only while the run is being stopped", async () => {
    const w = world(); const { h } = w;
    const run = await runningPlan(h);
    const sent: string[] = [];
    const deliver = h.machines.deliver.bind(h.machines);
    h.machines.deliver = async (machineId, invocation) => { sent.push(invocation.kind); return deliver(machineId, invocation); };
    // The run already ended: a queued cancel of it is dropped, not delivered.
    expect(await requestSpendStop(h.deps, await operationOf(h, run), "task_cap")).toBe(true);
    expect(sent).toEqual([]);
    await h.flow.recordResult({ workspaceId: run.workspaceId, operationId: run.operationId, fence: run.fence, status: "CANCELLED" });
    expect(await h.flow.dispatchOnce({ maxMessages: 10 })).toMatchObject({ dropped: 1, delivered: 0 });
    expect(sent).toEqual([]);
    // One that is still being stopped gets its cancel, with no callback right.
    const other = world();
    const second = await runningPlan(other.h);
    await requestSpendStop(other.h.deps, await operationOf(other.h, second), "task_cap");
    expect(cancelsTo(other, second)).toEqual([]);
    expect(await other.h.flow.dispatchOnce({ maxMessages: 10 })).toMatchObject({ delivered: 1 });
    expect(cancelsTo(other, second)).toHaveLength(1);
  });
});

describe("closing a task with a run going, on a deployed install", () => {

  it("ends the run INTERRUPTED and marks the run unflushed (and books nothing) when the worker does not answer", async () => {
    const w = world(); const { h } = w;
    const run = await runningPlan(h);
    await h.flow.close(h.owner, run.taskId);
    expect(await operationOf(h, run)).toMatchObject({ status: "INTERRUPTED", error: "the task was closed", usageUnflushed: true });
  });
});

describe("the per-run stop", () => {

  it("names spend that could not be read in its own words", async () => {
    const w = world(); const { h } = w;
    const run = await runningPlan(h);
    await requestSpendStop(h.deps, await operationOf(h, run), "spend_unknown");
    await h.flow.recordResult({ workspaceId: run.workspaceId, operationId: run.operationId, fence: run.fence, status: "CANCELLED" });
    expect((await h.flow.get(h.owner, run.taskId)).workflow?.blockReason).toBe(SPEND_UNKNOWN_STOP_REASON);
  });

  it("the run-lost sweep ends a stop the worker never answered, after the flush wait: CANCELLED with the reason, marked unflushed, its machine stopped", async () => {
    const w = world(); const { h } = w;
    const run = await runningPlan(h);
    await requestSpendStop(h.deps, await operationOf(h, run), "company_day_cap");
    h.clock.advance(USAGE_FLUSH_WAIT_MS / 1_000 - 1);
    expect(await h.flow.sweepRunsOnce()).toMatchObject({ interrupted: 0 });
    expect((await operationOf(h, run)).status).toBe("CANCEL_REQUESTED");
    h.clock.advance(2);
    expect(await h.flow.sweepRunsOnce()).toMatchObject({ interrupted: 1 });
    expect(await operationOf(h, run)).toMatchObject({ status: "CANCELLED", error: spendStopReason("company_day_cap"), usageUnflushed: true });
    expect((await h.machines.health(run.machineId)).state).toBe("stopped");
    expect((await h.flow.get(h.owner, run.taskId)).workflow).toMatchObject({ state: "BLOCKED", blockReason: spendStopReason("company_day_cap") });
  });

  it("does nothing on an install without the money stop, or for a run already ended", async () => {
    const w = world({ moneyStop: false }); const { h } = w;
    const run = await runningPlan(h);
    const before = await operationOf(h, run);
    expect(await requestSpendStop(h.deps, before, "task_cap")).toBe(false);
    expect(await operationOf(h, run)).toEqual(before);
    const other = world();
    const ended = await runningPlan(other.h);
    await other.h.flow.recordResult({ workspaceId: ended.workspaceId, operationId: ended.operationId, fence: ended.fence, status: "FAILED", error: "x" });
    expect(await requestSpendStop(other.h.deps, await operationOf(other.h, ended), "task_cap")).toBe(false);
    expect(await operationOf(other.h, ended)).not.toHaveProperty("stopReason");
  });

  it("a worker lost under a run marks it unflushed (the run-lost end)", async () => {
    const w = world(); const { h } = w;
    const run = await runningPlan(h);
    await h.machines.terminate(run.machineId);
    await h.flow.sweepRunsOnce();
    h.clock.advance(RUN_LOST_GRACE_SECONDS + 1);
    await h.flow.sweepRunsOnce();
    expect(await operationOf(h, run)).toMatchObject({ status: "INTERRUPTED", error: RUN_LOST_MESSAGE, usageUnflushed: true });
  });
});

describe("dispatching a model run on a deployed install", () => {

  it("ends a run its task's cap refuses with the fixed reason, before any worker gets it", async () => {
    const base = createAllowAllAdmission();
    const admission: Admission = { ...base, async admit(request) { return request.action === RUN_START_ACTION ? { allowed: false, code: "task_cap", message: "over" } : base.admit(request); } };
    const w = world({ admission, companyId: SCOPED_COMPANY }); const { h } = w;
    await h.registerProject();
    const started = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Rename the flag", workflow: true, workflowPath: "FULL" });
    for (let round = 0; round < 12; round += 1) { if ((await h.flow.dispatchOnce({ maxMessages: 10 })).received === 0) break; h.clock.advance(70); }
    const workspace = (await h.store.get(workspaceKey(h.deps.companyId, started.task.workspaceId))) as unknown as WorkspaceRecord;
    const prepare = h.machines.delivered(workspace.machine!.machineId).at(-1)!;
    h.machines.finish(workspace.machine!.machineId, prepare.operationId);
    await h.flow.recordResult({ workspaceId: workspace.id, operationId: prepare.operationId, fence: 1, status: "SUCCEEDED", outcome: { kind: "prepared" } });
    for (let round = 0; round < 12; round += 1) { if ((await h.flow.dispatchOnce({ maxMessages: 10 })).received === 0) break; h.clock.advance(70); }
    expect(h.machines.delivered(workspace.machine!.machineId).filter((invocation) => invocation.kind === "task")).toEqual([]);
    const view = await h.flow.get(h.owner, started.task.taskId);
    // Ended as a spend stop (CANCELLED with the reason), not as a failure a retry policy would repeat. The task is paused at its own limit, waiting on "Keep going?" (C-STOP: that is the stop of every task's own limit, whether or not there is room to add).
    expect(view.workflow).toMatchObject({ state: "BLOCKED", blockReason: budgetExhaustedWords("keep_going"), stop: { limit: "keep_going" } });
    const operations = (await h.store.query({ pk: workspaceKey(workspace.companyId, workspace.id).pk, sk: { op: "beginsWith", prefix: "OPERATION#" } })).items as unknown as OperationRecord[];
    expect(operations.filter((operation) => operation.kind === "task")).toEqual([expect.objectContaining({ status: "CANCELLED", stopReason: "task_cap", error: spendStopReason("task_cap") })]);
  });

  it("refuses a model run to a worker that does not report usage while it runs", async () => {
    const w = world({ features: ["task.workflowMode", "task.structuredPlans"] }); const { h } = w;
    await h.registerProject();
    const started = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Rename the flag", workflow: true, workflowPath: "FULL" });
    for (let round = 0; round < 12; round += 1) { if ((await h.flow.dispatchOnce({ maxMessages: 10 })).received === 0) break; h.clock.advance(70); }
    const workspace = (await h.store.get(workspaceKey(h.deps.companyId, started.task.workspaceId))) as unknown as WorkspaceRecord;
    const prepare = h.machines.delivered(workspace.machine!.machineId).at(-1)!;
    h.machines.finish(workspace.machine!.machineId, prepare.operationId);
    await h.flow.recordResult({ workspaceId: workspace.id, operationId: prepare.operationId, fence: 1, status: "SUCCEEDED", outcome: { kind: "prepared" } });
    for (let round = 0; round < 12; round += 1) { if ((await h.flow.dispatchOnce({ maxMessages: 10 })).received === 0) break; h.clock.advance(70); }
    expect(h.machines.delivered(workspace.machine!.machineId).filter((invocation) => invocation.kind === "task")).toEqual([]);
    expect((await h.flow.get(h.owner, started.task.taskId)).workflow?.blockReason).toContain("this worker is too old to run this step; upgrade it");
  });
});

describe("a run stopped for money says which limit, wherever the task is read", () => {
  const eventLines = async (h: Harness, run: { workspaceId: string; operationId: string }): Promise<string[]> => {
    const rows = await h.store.query({ pk: workspaceKey(h.deps.companyId, run.workspaceId).pk, sk: { op: "beginsWith", prefix: `EVENT#${run.operationId}#` } });
    return rows.items.flatMap((row) => { const message = (row["payload"] as { message?: unknown } | null | undefined)?.message; return typeof message === "string" ? [message] : []; });
  };

  it("the stop's words are on the task's own activity, and the task carries the stop beside the words (a project's per-task limit pauses the task for Keep going)", async () => {
    const { h } = world();
    const run = await runningPlan(h);
    await requestSpendStop(h.deps, await operationOf(h, run), "project_task_cap");
    // The worker's end says nothing of why (as the backstop's does not).
    await h.flow.recordResult({ workspaceId: run.workspaceId, operationId: run.operationId, fence: run.fence, status: "CANCELLED" });
    // The task's own limit, a project's setting or the task's cap alike, pauses the task at "Keep going?" (the owner's rule: paused, not failed); the run itself still names the limit it hit.
    const words = budgetExhaustedWords("keep_going");
    expect(await eventLines(h, run)).toEqual([words]);
    const view = await h.flow.get(h.owner, run.taskId);
    expect(view.workflow).toMatchObject({ state: "BLOCKED", blockReason: words, stop: { limit: "keep_going" } });
    expect(view.operations.find((operation) => operation.id === run.operationId)).toMatchObject({ status: "CANCELLED", stopLimit: "project_task" });
  });

  it("a stop at the task's own limit says what the task spent and the limit, on its activity, its block and its stop, and the figures survive the end (PRICING-REVIEW-1202 PR2)", async () => {
    const { h } = world();
    const run = await runningPlan(h);
    await requestSpendStop(h.deps, await operationOf(h, run), "task_cap", { spentMicros: 4_980_000, limitMicros: 5_000_000 });
    await h.flow.recordResult({ workspaceId: run.workspaceId, operationId: run.operationId, fence: run.fence, status: "CANCELLED" });
    const words = stopWords({ limit: "keep_going", spentMicros: 4_980_000, limitMicros: 5_000_000 });
    expect(words).toContain("(about $4.98 spent of $5.00)");
    // The task is paused at "Keep going?" even in a world with no limit stored on it: the card, not this line, says whether anything can be added (live), so the words never go stale.
    expect(words).toContain("Keep going?");
    expect(await eventLines(h, run)).toEqual([words]);
    const view = await h.flow.get(h.owner, run.taskId);
    expect(view.workflow).toMatchObject({ state: "BLOCKED", blockReason: words, stop: { limit: "keep_going", spentMicros: 4_980_000, limitMicros: 5_000_000 } });
    expect(view.operations.find((operation) => operation.id === run.operationId)).toMatchObject({ status: "CANCELLED", stopLimit: "task" });
  });

  it("a stop for money with no figures, or at a limit that is not the task's own, keeps its plain words and never carries a company figure", async () => {
    const { h } = world();
    const run = await runningPlan(h);
    await requestSpendStop(h.deps, await operationOf(h, run), "company_day_cap", { spentMicros: 90_000_000, limitMicros: 100_000_000 });
    await h.flow.recordResult({ workspaceId: run.workspaceId, operationId: run.operationId, fence: run.fence, status: "CANCELLED" });
    const words = budgetExhaustedWords("company_day");
    expect(await eventLines(h, run)).toEqual([words]);
    const view = await h.flow.get(h.owner, run.taskId);
    expect(view.workflow).toMatchObject({ state: "BLOCKED", blockReason: words, stop: { limit: "company_day" } });
    expect(view.workflow?.stop).not.toHaveProperty("spentMicros");
  });

  it("a worker's own last line that already says the words is not repeated, and a repeat of the end adds nothing", async () => {
    const { h } = world();
    const run = await runningPlan(h);
    await requestSpendStop(h.deps, await operationOf(h, run), "task_cap");
    const words = budgetExhaustedWords("task");
    await h.store.put({ item: { ...workspaceKey(h.deps.companyId, run.workspaceId), sk: `EVENT#${run.operationId}#0000000001`, entityType: "OPERATION_EVENT", operationId: run.operationId, sequence: 1, type: "progress", timestamp: new Date(h.clock.now).toISOString(), payload: { message: `Rovara stopped this run. ${words}` } } });
    await h.flow.recordResult({ workspaceId: run.workspaceId, operationId: run.operationId, fence: run.fence, status: "CANCELLED" });
    await h.flow.recordResult({ workspaceId: run.workspaceId, operationId: run.operationId, fence: run.fence, status: "CANCELLED" });
    expect(await eventLines(h, run)).toEqual([`Rovara stopped this run. ${words}`]);
  });

  it("the line is written once when the worker's result and the sweep's end both come", async () => {
    const { h } = world();
    const run = await runningPlan(h);
    await requestSpendStop(h.deps, await operationOf(h, run), "task_cap");
    // The words the task's own limit ends with now: the task pauses at "Keep going?".
    const words = budgetExhaustedWords("keep_going");
    // The two ends race: both read the run's lines before either wrote.
    const operation = await operationOf(h, run);
    await h.flow.recordResult({ workspaceId: run.workspaceId, operationId: run.operationId, fence: run.fence, status: "CANCELLED" });
    await recordSpendStopLine(h.deps, operation, words);
    expect(await eventLines(h, run)).toEqual([words]);
    // Even past the window of lines the check looks at.
    for (let n = 0; n < 10; n += 1) await h.store.put({ item: { ...workspaceKey(h.deps.companyId, run.workspaceId), sk: `EVENT#${run.operationId}#${String(90 + n).padStart(10, "0")}`, entityType: "OPERATION_EVENT", operationId: run.operationId, sequence: 90 + n, type: "progress", timestamp: new Date(h.clock.now).toISOString(), payload: { message: `later line ${String(n)}` } } });
    await recordSpendStopLine(h.deps, operation, words);
    expect((await eventLines(h, run)).filter((line) => line === words)).toHaveLength(1);
  });

  it("a worker's last line with the stop's sentence (its leading \"Stopped:\" dropped) counts as said", async () => {
    const { h } = world();
    const run = await runningPlan(h);
    await requestSpendStop(h.deps, await operationOf(h, run), "task_cap");
    const words = budgetExhaustedWords("task");
    await h.store.put({ item: { ...workspaceKey(h.deps.companyId, run.workspaceId), sk: `EVENT#${run.operationId}#0000000001`, entityType: "OPERATION_EVENT", operationId: run.operationId, sequence: 1, type: "progress", timestamp: new Date(h.clock.now).toISOString(), payload: { message: stoppedLine(words) } } });
    await h.flow.recordResult({ workspaceId: run.workspaceId, operationId: run.operationId, fence: run.fence, status: "CANCELLED" });
    expect(await eventLines(h, run)).toEqual([stoppedLine(words)]);
    expect(stoppedLine(words)).not.toMatch(/stopped.*stopped:/iu);
  });

  it("the backstop's end of a worker that never answered shows the same", async () => {
    const { h } = world();
    const run = await runningPlan(h);
    await requestSpendStop(h.deps, await operationOf(h, run), "company_day_cap");
    h.clock.advance(USAGE_FLUSH_WAIT_MS / 1_000 + 1);
    await h.flow.sweepRunsOnce();
    expect(await eventLines(h, run)).toEqual([budgetExhaustedWords("company_day")]);
    expect((await h.flow.get(h.owner, run.taskId)).workflow).toMatchObject({ state: "BLOCKED", stop: { limit: "company_day" } });
  });

  it("spend that could not be read is no limit: its words are shown, and (B3) its own stop reason is kept, a Rovara-side stop with an incident ref, never a spending limit", async () => {
    const { h } = world();
    const run = await runningPlan(h);
    await requestSpendStop(h.deps, await operationOf(h, run), "spend_unknown");
    await h.flow.recordResult({ workspaceId: run.workspaceId, operationId: run.operationId, fence: run.fence, status: "CANCELLED" });
    expect(await eventLines(h, run)).toEqual([SPEND_UNKNOWN_STOP_REASON]);
    const view = await h.flow.get(h.owner, run.taskId);
    expect(view.workflow).toMatchObject({ state: "BLOCKED", blockReason: SPEND_UNKNOWN_STOP_REASON, stop: { limit: "spend_unknown" } });
    expect(view.operations.find((operation) => operation.id === run.operationId)).toMatchObject({ stopLimit: "spend_unknown" });
    const task = (await readTask(h.deps, run.taskId))!;
    const facts = await standingFactsOf(h.deps, task);
    const core = projectTaskViewCore({ facts, state: stateOf(facts), needed: true, actions: [], readerIsAdmin: true, readerIsOwner: true, incidentSeed: run.taskId, project: "payments" });
    expect(core.stop).toMatchObject({ code: "PLATFORM_ERROR", params: { reason: "spend_unknown" } });
    expect(core.stop!.incidentRef).toMatch(/\S/u);
    expect(core.stop!.cause).toContain(core.stop!.incidentRef!);
    expect(core.stop!.cause).not.toMatch(/limit/iu);
  });

  it("a person's Stop names no limit", async () => {
    const { h, onWait } = world();
    const run = await runningPlan(h);
    onWait.run = async () => { await h.flow.recordResult({ workspaceId: run.workspaceId, operationId: run.operationId, fence: run.fence, status: "CANCELLED" }); };
    await cancelTask(h.deps, run.taskId);
    const view = await h.flow.get(h.owner, run.taskId);
    expect(view.workflow).not.toHaveProperty("stop");
    expect(await eventLines(h, run)).toEqual([]);
  });

  it("Keep going after the limit is hit clears the stop (Retry is refused meanwhile), and a late or repeated end of the old run never blocks the new run's step with it", async () => {
    const { h } = world();
    const run = await runningPlan(h);
    await requestSpendStop(h.deps, await operationOf(h, run), "project_task_cap");
    await h.flow.recordResult({ workspaceId: run.workspaceId, operationId: run.operationId, fence: run.fence, status: "CANCELLED" });
    const blocked = (await h.flow.get(h.owner, run.taskId)).workflow!;
    expect(blocked).toMatchObject({ state: "BLOCKED", stop: { limit: "keep_going" } });

    // The task is paused at its limit, not failed: Retry is not offered on it, and refuses in words while it waits on "Keep going?".
    await expect(services.createSessionActionsService(h.deps).retryBlockedStep(run.taskId, blocked.revision)).rejects.toThrow(PAUSED_AT_LIMIT_REFUSAL);
    expect((await h.flow.get(h.owner, run.taskId)).workflow).toMatchObject({ state: "BLOCKED", revision: blocked.revision });

    // The task's owner answers "Keep going" (the limit is raised and the step runs again): nothing of the stop is left on it. This world reads the task's limit and the company's per-task maximum like a deployed install does.
    h.deps.taskCapUsd = async () => 5; h.deps.taskMaximumUsd = async () => 100;
    await allowKeepGoing(h.deps, run.taskId, { personId: "person-1" });
    await run.drain();
    const retried = (await h.flow.get(h.owner, run.taskId)).workflow!;
    expect(retried.state).toBe("RUNNING");
    expect(retried).not.toHaveProperty("stop");
    expect(retried).not.toHaveProperty("blockReason");

    // The old run's worker retries its end callback after the new run has started: recorded as a repeat, it blocks nothing.
    await h.flow.recordResult({ workspaceId: run.workspaceId, operationId: run.operationId, fence: run.fence, status: "CANCELLED" });
    const after = (await h.flow.get(h.owner, run.taskId)).workflow!;
    expect(after).toMatchObject({ state: "RUNNING", revision: retried.revision });
    expect(after).not.toHaveProperty("stop");
    expect(after).not.toHaveProperty("blockReason");
  });

  it("AI-ALLOWANCE 1214: a run the gateway refused at the used-up Rovara AI allowance pauses the step with its work kept, and Continue (the step's retry) runs it again once the company's own key is connected", async () => {
    const { h } = world();
    const run = await runningPlan(h);
    const words = budgetExhaustedWords("rovara_allowance");
    await h.flow.recordResult({ workspaceId: run.workspaceId, operationId: run.operationId, fence: run.fence, status: "FAILED", error: words, stop: { limit: "rovara_allowance" } });
    const view = await h.flow.get(h.owner, run.taskId);
    // Paused, not failed or closed: the step is blocked with the stop beside its words, and the task stays open.
    expect(view.workflow).toMatchObject({ state: "BLOCKED", blockReason: words, stop: { limit: "rovara_allowance" } });
    expect(view.closedAt).toBeUndefined();
    expect(view.operations.find((operation) => operation.id === run.operationId)).toMatchObject({ stopLimit: "rovara_allowance" });
    // The company connects its own key (the gateway then resolves the company's source on the next call); the owner presses Continue: the step runs again and nothing of the stop is left.
    await services.createSessionActionsService(h.deps).retryBlockedStep(run.taskId, view.workflow!.revision);
    await run.drain();
    const retried = (await h.flow.get(h.owner, run.taskId)).workflow!;
    expect(retried.state).toBe("RUNNING");
    expect(retried).not.toHaveProperty("stop");
  });

  it("beta 2026-12-15: a planning step the gateway refused at the company's limit is paused at that limit (its words and stop kept), never a Rovara error", async () => {
    for (const limit of ["org", "company_day", "member", "project"] as const) {
      const { h } = world();
      const run = await runningPlan(h);
      const words = budgetExhaustedWords(limit);
      await h.flow.recordResult({ workspaceId: run.workspaceId, operationId: run.operationId, fence: run.fence, status: "FAILED", error: words, stop: { limit } });
      const view = await h.flow.get(h.owner, run.taskId);
      expect(view.workflow, limit).toMatchObject({ state: "BLOCKED", blockReason: words, stop: { limit } });
      expect(view.workflow, limit).not.toHaveProperty("blockStop");
      const task = (await readTask(h.deps, run.taskId))!;
      const facts = await standingFactsOf(h.deps, task);
      const core = projectTaskViewCore({ facts, state: stateOf(facts), needed: true, actions: [], readerIsAdmin: true, readerIsOwner: true, incidentSeed: run.taskId, project: "payments" });
      expect(core.stop, limit).toMatchObject({ code: "COMPANY_LIMIT_REACHED", params: { state: limit } });
      expect(core.stop!.incidentRef, limit).toBeUndefined();
    }
  });

  it("beta 2026-12-15: a planning step that ended with the used-up Rovara AI allowance's words and no typed stop (the gateway's own sentence too) still pauses at the allowance, with the add-your-own-key prompt", async () => {
    for (const error of [budgetExhaustedWords("rovara_allowance"), `MODEL_NOT_ALLOWED: ${ROVARA_AI_ALLOWANCE_USED_MESSAGE}`, ROVARA_AI_ALLOWANCE_USED_MESSAGE]) {
      const { h } = world();
      const run = await runningPlan(h);
      await h.flow.recordResult({ workspaceId: run.workspaceId, operationId: run.operationId, fence: run.fence, status: "FAILED", error });
      const task = (await readTask(h.deps, run.taskId))!;
      expect(task.workflow, error).toMatchObject({ state: "BLOCKED", blockReason: budgetExhaustedWords("rovara_allowance"), stop: { limit: "rovara_allowance" } });
      const facts = await standingFactsOf(h.deps, task);
      const core = projectTaskViewCore({ facts, state: stateOf(facts), needed: true, actions: [], readerIsAdmin: true, readerIsOwner: true, incidentSeed: run.taskId, project: "payments" });
      expect(core.stop, error).toMatchObject({ code: "AI_NOT_SET_UP", params: { reason: ROVARA_ALLOWANCE_REASON } });
      expect(core.stop!.action, error).toMatchObject({ label: "Connect your own AI", href: "/app/admin/ai-spending" });
      expect(core.headline, error).toMatch(/own AI key/u);
      expect(core.stop!.incidentRef, error).toBeUndefined();
    }
  });

  it("beta 2026-12-15: a run the install refused at the company's DAY cap before it started ends with the day's stop, and the step says today's limit", async () => {
    // B3: the adapter names the stop as data (`stop`); the words are only shown.
    const dayCap: Admission = { ...createAllowAllAdmission(), admit: async (request) => (request.action === "machine.start" ? { allowed: false, code: "company_day_cap", message: COMPANY_DAY_CAP_REACHED, stop: { limit: "company_day" } } : { allowed: true }) };
    const { h } = world({ admission: dayCap });
    await h.registerProject();
    const started = await h.flow.start(h.owner, { requestId: newRequestId(), project: "payments", instructions: "Rename the flag", workflow: true, workflowPath: "FULL" });
    for (let round = 0; round < 12; round += 1) {
      if ((await h.flow.dispatchOnce({ maxMessages: 10 })).received === 0) break;
      h.clock.advance(70);
    }
    const task = (await readTask(h.deps, started.task.taskId))!;
    const operations = await workspaceOperations(h.deps, task.workspaceId);
    expect(operations.find((operation) => operation.status === "FAILED")).toMatchObject({ stopLimit: "company_day", error: COMPANY_DAY_CAP_REACHED });
    const facts = await standingFactsOf(h.deps, task);
    // The task reads as stopped at today's limit, never as "the repository could not be prepared".
    const core = projectTaskViewCore({ facts, state: stateOf(facts), needed: true, actions: [], readerIsAdmin: true, readerIsOwner: true, incidentSeed: task.taskId, project: "payments" });
    expect(core.stop).toMatchObject({ code: "COMPANY_LIMIT_REACHED", params: { state: "company_day" } });
    expect(core.headline).toMatch(/today's AI spending limit/u);
    expect(core.headline).not.toMatch(/repository could not be prepared/u);
  });

  it("the cancel of a spend stop carries the limit's words to a worker that lists the feature, and to no other; a person's Stop carries none", async () => {
    const withFeature = world({ features: [...FEATURES, CANCEL_REASON_FEATURE] });
    const first = await runningPlan(withFeature.h);
    await requestSpendStop(withFeature.h.deps, await operationOf(withFeature.h, first), "project_task_cap");
    await withFeature.h.flow.dispatchOnce({ maxMessages: 10 });
    expect(cancelsTo(withFeature, first)[0]).toMatchObject({ payload: { targetOperationId: first.operationId, reason: budgetExhaustedWords("project_task") } });

    const older = world();
    const second = await runningPlan(older.h);
    await requestSpendStop(older.h.deps, await operationOf(older.h, second), "project_task_cap");
    await older.h.flow.dispatchOnce({ maxMessages: 10 });
    expect(cancelsTo(older, second)).toHaveLength(1);
    expect(cancelsTo(older, second)[0]!.payload).toEqual({ targetOperationId: second.operationId });

    const stopped = world({ features: [...FEATURES, CANCEL_REASON_FEATURE] });
    const third = await runningPlan(stopped.h);
    await cancelTask(stopped.h.deps, third.taskId);
    expect(cancelsTo(stopped, third)[0]!.payload).toEqual({ targetOperationId: third.operationId });
  });
});

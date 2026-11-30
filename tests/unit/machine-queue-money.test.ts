// Task queue, slice Q1: money is asked again at the grant. A run waits in line with its hold; if its task crossed a cap while it waited, the run.start gate that every dispatch passes stops it at the grant, before any
// machine, and the slot it was granted goes back. (The gate comes before the slot in dispatch, so a run that cannot be paid for never takes a place either.)
import { describe, expect, it, vi } from "vitest";
import type { Admission } from "@agentx/contracts";
import { reviewedFeedbackWorld, type ReviewedFeedbackWorld } from "../support/pr-feedback-world.js";
import { decidePrFeedback } from "../../packages/broker/src/core/pr-feedback/decide.js";
import { startImplementation } from "../../packages/broker/src/core/build-step/start.js";
import { readTask, workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import { runDispatchOnce } from "../../packages/broker/src/core/task-flow/dispatch.js";
import { costPartition, taskCostFromTotal } from "../../packages/broker/src/core/cost/ledger.js";
import { createCompanyTaskSpend } from "../../packages/broker/src/core-host/company-task-spend.js";
import { runSpendState } from "../../packages/broker/src/core-host/hosted-modules.js";
import { RUN_START_ACTION, spendStopReason } from "../../packages/broker/src/core/task-flow/money-stop.js";
import { companySlotsKey, slotMarkerKey, waitRowKey } from "../../packages/broker/src/core/machine-queue/ledger.js";

const CAP_USD = 5;

async function bookSpend(w: ReviewedFeedbackWorld, usd: number): Promise<void> {
  await w.h.store.put({ item: { pk: costPartition(w.h.deps.companyId, w.task.taskId), sk: "TOTAL", entityType: "COST_TOTAL", companyId: w.h.deps.companyId, taskId: w.task.taskId,
    currency: "USD", micros: usd * 1_000_000, entries: 1, unpricedEntries: 0, tokensInput: 1, tokensOutput: 1, tokensCacheRead: 0, tokensCacheWrite: 0 } });
}

describe("a run that waited for a machine, whose task then crossed its spending cap", () => {
  it("is stopped at the grant by the run.start gate, before any machine, and gives its slot back", async () => {
    const w = await reviewedFeedbackWorld();
    await bookSpend(w, 1);
    for (const run of await workspaceOperations(w.h.deps, w.task.workspaceId)) {
      await w.h.store.put({ item: { pk: costPartition(w.h.deps.companyId, w.task.taskId), sk: `ENTRY#usage:${run.id}:test`, entityType: "COST_ENTRY", companyId: w.h.deps.companyId, taskId: w.task.taskId } });
    }
    w.h.deps.taskCapUsd = async () => CAP_USD;
    w.h.deps.taskSpendUsd = createCompanyTaskSpend({ store: w.h.store, companyId: w.h.deps.companyId });
    const settings = { taskCapMicros: CAP_USD * 1_000_000, companyDayCapMicros: 1_000 * 1_000_000 };
    const ledger = { taskCost: async (companyId: string, taskId: string) => taskCostFromTotal(taskId, await w.h.store.get({ pk: costPartition(companyId, taskId), sk: "TOTAL" })) };
    const base: Admission = w.h.deps.admission;
    w.h.deps.admission = { ...base, admit: async (request) => {
      if (request.action !== RUN_START_ACTION) return base.admit(request);
      const state = await runSpendState({ store: w.h.store, ledger, settings, now: () => new Date(w.clock.ms) }, request.companyId, request.subject!.id);
      return state === "within" ? { allowed: true } : { allowed: false, code: state, message: state };
    } };
    w.h.deps.moneyStop = {};
    // The company has no room: the approved fix waits in line.
    let company = 0;
    w.h.deps.capacity = { limits: async () => ({ company }) };
    await decidePrFeedback(w.h.deps, w.h.owner, w.task.taskId, w.request);
    const approved = (await readTask(w.h.deps, w.task.taskId))!;
    expect(await startImplementation(w.h.deps, { taskId: w.task.taskId, workflowRevision: approved.workflow!.revision })).toBe("STARTED");
    const operation = (await workspaceOperations(w.h.deps, w.task.workspaceId)).find((op) => op.workflowMode === "IMPLEMENT")!;
    const start = vi.spyOn(w.h.machines, "start");
    const first = await runDispatchOnce(w.h.deps);
    expect(first).toMatchObject({ queued: 1 });
    expect(await w.h.store.get(waitRowKey(w.h.deps.companyId, operation.id))).toBeDefined();
    // Room appears, and the task's spend crosses its cap while the run waits.
    company = 1;
    await bookSpend(w, CAP_USD + 1);
    expect(await w.h.flow.machineQueueOnce()).toMatchObject({ granted: 1 });
    expect(await runDispatchOnce(w.h.deps)).toMatchObject({ failed: 1 });
    expect(start).not.toHaveBeenCalled();
    const after = (await workspaceOperations(w.h.deps, w.task.workspaceId)).find((op) => op.id === operation.id)!;
    expect(after.status).toBe("CANCELLED");
    expect(String(after.error)).toBe(spendStopReason("task_cap"));
    expect(await w.h.store.get(slotMarkerKey(w.h.deps.companyId, w.task.workspaceId))).toBeUndefined();
    expect((await w.h.store.get(companySlotsKey(w.h.deps.companyId)))?.["count"]).toBe(0);
  });
});

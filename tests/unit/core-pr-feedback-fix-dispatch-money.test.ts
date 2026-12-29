// LIVE-BUG (2026-11-24): on hosted, an approved PR-feedback fix always failed at dispatch. The dispatch re-check (feedbackApprovalCurrent) and the worker's feedback-approval callback both ran
// validateFeedbackApproval, which re-ran the full money check through the STRICT hosted reader (createCompanyTaskSpend), and that reader refuses while any run of the task has not ended: the fix's own
// run is ACCEPTED or RUNNING. These tests use the REAL reader over the world's store (not an unset or stubbed one). Money is checked at approval and at start; the re-check only verifies the approval.
import { describe, expect, it, vi } from "vitest";
import { change } from "@agentx/contracts";
import { reviewedFeedbackWorld, type ReviewedFeedbackWorld } from "../support/pr-feedback-world.js";
import { decidePrFeedback } from "../../packages/broker/src/core/pr-feedback/decide.js";
import { startImplementation } from "../../packages/broker/src/core/build-step/start.js";
import { readTask, workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import { feedbackFixContext, validateFeedbackApproval } from "../../packages/broker/src/core/pr-feedback/fix-context.js";
import { runDispatchOnce } from "../../packages/broker/src/core/task-flow/dispatch.js";
import { costPartition } from "../../packages/broker/src/core/cost/ledger.js";
import { createCompanyTaskSpend } from "../../packages/broker/src/core-host/company-task-spend.js";
import { refusingTaskAccess } from "../../packages/broker/src/aws/worker-machines/dispatcher-core.js";

const CAP_USD = 5;

/** The task's TOTAL row as the ledger writes it, in whole US dollars. */
async function bookSpend(w: ReviewedFeedbackWorld, usd: number): Promise<void> {
  await w.h.store.put({ item: { pk: costPartition(w.h.deps.companyId, w.task.taskId), sk: "TOTAL", entityType: "COST_TOTAL", companyId: w.h.deps.companyId, taskId: w.task.taskId,
    currency: "USD", micros: usd * 1_000_000, entries: 1, unpricedEntries: 0, tokensInput: 1, tokensOutput: 1, tokensCacheRead: 0, tokensCacheWrite: 0 } });
}

/** A hosted-shaped world: the $5 cap and the real strict spend reader, with the finished review's usage already booked ($1). */
async function hostedMoneyWorld(): Promise<ReviewedFeedbackWorld> {
  const w = await reviewedFeedbackWorld();
  await bookSpend(w, 1);
  // The finished review run reported its usage (the reader asks for one entry per run that reached a worker).
  for (const run of await workspaceOperations(w.h.deps, w.task.workspaceId)) {
    await w.h.store.put({ item: { pk: costPartition(w.h.deps.companyId, w.task.taskId), sk: `ENTRY#usage:${run.id}:test`, entityType: "COST_ENTRY", companyId: w.h.deps.companyId, taskId: w.task.taskId } });
  }
  w.h.deps.taskCapUsd = async () => CAP_USD;
  w.h.deps.taskSpendUsd = createCompanyTaskSpend({ store: w.h.store, companyId: w.h.deps.companyId });
  return w;
}

const implementOf = async (w: ReviewedFeedbackWorld) => (await workspaceOperations(w.h.deps, w.task.workspaceId)).find(op => op.workflowMode === "IMPLEMENT")!;

async function approvedAndStarted(w: ReviewedFeedbackWorld) {
  await decidePrFeedback(w.h.deps, w.h.owner, w.task.taskId, w.request);
  const approved = (await readTask(w.h.deps, w.task.taskId))!;
  expect(await startImplementation(w.h.deps, { taskId: w.task.taskId, workflowRevision: approved.workflow!.revision })).toBe("STARTED");
  return implementOf(w);
}

describe("an approved PR-feedback fix over the real hosted spend reader", () => {
  it("is delivered to a worker at dispatch, not failed, although its own run is open", async () => {
    const w = await hostedMoneyWorld();
    const operation = await approvedAndStarted(w);
    expect(operation.status).not.toBe("FAILED");
    // The strict reader really does refuse while this run is open (it stays strict for automatic fixing).
    await expect(w.h.deps.taskSpendUsd!(w.task.taskId)).rejects.toThrow("the task's spend could not be read");
    const start = vi.spyOn(w.h.machines, "start");
    await runDispatchOnce(w.h.deps);
    expect(start).toHaveBeenCalledOnce();
    const after = (await workspaceOperations(w.h.deps, w.task.workspaceId)).find(op => op.id === operation.id)!;
    expect(after.status).not.toBe("FAILED");
    expect(after.workflowFeedbackApproval).toEqual(operation.workflowFeedbackApproval);
    expect(JSON.stringify(after.dispatch.payload["prompt"])).toContain("Add a bounded retry.");
    // Review 1229: a feedback round carries the plan beside its prompt too, so the worker keeps the same tests as the round before.
    expect(after.dispatch.payload["workflowApprovedPlan"]).toMatchObject({ markdown: expect.any(String) as string });
  });

  it("answers the worker's feedback-approval callback as authorized while the run is RUNNING", async () => {
    const w = await hostedMoneyWorld();
    const operation = await approvedAndStarted(w);
    await w.h.store.update({ key: { pk: operation.pk, sk: operation.sk }, ops: [change.set("status", "RUNNING")] });
    expect((await implementOf(w)).status).toBe("RUNNING");
    const { createCallbackHandler, CAPABILITY_HEADER } = await import("../../packages/broker/src/services/callbacks.js");
    const { CallbackCapabilities } = await import("../../packages/broker/src/callbacks.js");
    const handler = createCallbackHandler({ flow: w.h.deps, blobs: w.registry.require("object-storage"), grants: w.h.deps.repositoryGrants as never });
    const token = new CallbackCapabilities(Buffer.from(w.h.deps.callbackSigningKey)).issue({ workspaceId: operation.workspaceId,
      operationId: operation.id, fence: operation.fence, actions: ["feedback-approval"], expiresInSeconds: 100 });
    const response = await handler({ method: "POST", path: `/v1/internal/workspaces/${operation.workspaceId}/operations/${operation.id}/feedback-approval`,
      headers: { [CAPABILITY_HEADER]: token }, body: JSON.stringify(operation.workflowFeedbackApproval) });
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body) as unknown).toEqual({ authorized: true });
  });

  it("re-verifies the approval without a money check, but still refuses a changed approval", async () => {
    const w = await hostedMoneyWorld();
    const operation = await approvedAndStarted(w);
    await expect(validateFeedbackApproval(w.h.deps, operation, operation.workflowFeedbackApproval!)).resolves.toBeUndefined();
    const current = (await readTask(w.h.deps, w.task.taskId))!;
    current.workflow!.feedbackDecisions!.at(-1)!.selectedFindingIds = ["finding-2"];
    const { toDocument } = await import("../../packages/broker/src/core/task-flow/records.js");
    await w.h.store.put({ item: toDocument(current) });
    await expect(validateFeedbackApproval(w.h.deps, operation, operation.workflowFeedbackApproval!)).rejects.toBeDefined();
  });

  it("still runs the money check at approval: an over-cap task is refused and nothing is queued", async () => {
    const w = await hostedMoneyWorld();
    await bookSpend(w, CAP_USD + 1);
    await expect(decidePrFeedback(w.h.deps, w.h.owner, w.task.taskId, w.request)).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    expect(await implementOf(w)).toBeUndefined();
  });

  it("still runs the money check at start: spend that crossed the cap after approval stops the fix before any run", async () => {
    const w = await hostedMoneyWorld();
    await decidePrFeedback(w.h.deps, w.h.owner, w.task.taskId, w.request);
    await bookSpend(w, CAP_USD + 1);
    const approved = (await readTask(w.h.deps, w.task.taskId))!;
    await expect(startImplementation(w.h.deps, { taskId: w.task.taskId, workflowRevision: approved.workflow!.revision })).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    expect(await implementOf(w)).toBeUndefined();
  });

  it("feedbackFixContext keeps its money check by default and skips it only when told `admit: false`", async () => {
    const w = await hostedMoneyWorld();
    await decidePrFeedback(w.h.deps, w.h.owner, w.task.taskId, w.request);
    await bookSpend(w, CAP_USD + 1);
    const task = (await readTask(w.h.deps, w.task.taskId))!;
    await expect(feedbackFixContext(w.h.deps, task, task.workflow!.revision)).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    await expect(feedbackFixContext(w.h.deps, task, task.workflow!.revision, { admit: true })).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    await expect(feedbackFixContext(w.h.deps, task, task.workflow!.revision, { admit: false })).resolves.toMatchObject({ approval: { taskId: task.taskId } });
  });

  it("a refusal at dispatch says its real reason, never that the approval 'could not be verified' for a money check", async () => {
    const w = await hostedMoneyWorld();
    const operation = await approvedAndStarted(w);
    const current = (await readTask(w.h.deps, w.task.taskId))!;
    current.workflow!.feedbackDecisions!.at(-1)!.selectedCommentIds = ["other-comment"];
    const { toDocument } = await import("../../packages/broker/src/core/task-flow/records.js");
    await w.h.store.put({ item: toDocument(current) });
    const start = vi.spyOn(w.h.machines, "start");
    await runDispatchOnce(w.h.deps);
    expect(start).not.toHaveBeenCalled();
    const after = (await workspaceOperations(w.h.deps, w.task.workspaceId)).find(op => op.id === operation.id)!;
    expect(after.status).toBe("FAILED");
    expect(String(after.error)).toContain("The feedback approval no longer matches its evidence.");
    expect(String(after.error)).not.toContain("could not be verified");
  });

  // LIVE-BUG (beta 2026-12-12, ask for changes on an open pull request, INC-93F960D0 / INC-CADEE375 / INC-91950608): the fix run was accepted by the broker, then the DISPATCHER's re-check failed it at once with
  // "no such task". The dispatcher decides nothing for a person (its task access refuses every question: `refusingTaskAccess`), and the re-check asked the owner's live standing. Who may fix was proved at the decision and at
  // the start (both on the broker) and is proved again on the broker when the worker asks (feedback-approval callback); the dispatch only verifies the approval is still the one the run was started for.
  it("is delivered by a dispatcher that cannot decide for a person (its access refuses every question), and fails closed when the approval changed", async () => {
    const w = await hostedMoneyWorld();
    const operation = await approvedAndStarted(w);
    const broker = w.h.deps.access;
    w.h.deps.access = refusingTaskAccess();
    const start = vi.spyOn(w.h.machines, "start");
    await runDispatchOnce(w.h.deps);
    expect(start).toHaveBeenCalledOnce();
    const after = (await workspaceOperations(w.h.deps, w.task.workspaceId)).find(op => op.id === operation.id)!;
    expect(after.status).not.toBe("FAILED");
    expect(String(after.error ?? "")).not.toContain("no such task");
    // The worker's callback is answered on the broker, which still proves the owner live: a person who no longer may act is not authorized there.
    w.h.deps.access = { ...broker, canAct: async () => false };
    await expect(validateFeedbackApproval(w.h.deps, operation, operation.workflowFeedbackApproval!)).rejects.toMatchObject({ code: "TASK_NOT_FOUND" });
  });

  // W9 (beta 2026-12-12): "Send back with instructions" on the stopped fix did nothing, because the round it started was the same fix and stopped the same way at once. It starts now, and the owner's words ride with it.
  it("a stopped fix sent back with instructions runs again with the owner's words", async () => {
    const w = await hostedMoneyWorld();
    const operation = await approvedAndStarted(w);
    const { recordOperationResult } = await import("../../packages/broker/src/core/task-flow/results.js");
    const { createTaskActions } = await import("../../packages/broker/src/core/task-flow/task-actions.js");
    await recordOperationResult(w.h.deps, { workspaceId: operation.workspaceId, operationId: operation.id, fence: operation.fence, status: "FAILED", error: "the step stopped" });
    const stopped = (await readTask(w.h.deps, w.task.taskId))!;
    expect(stopped.workflow).toMatchObject({ state: "BLOCKED", stage: "IMPLEMENT", fixSource: "feedback" });
    await createTaskActions(w.h.deps, { roundCap: async () => ({ limitUsd: CAP_USD, spentUsd: 1 }) }).sendBack(w.h.owner, w.task.taskId,
      { requestId: "88888888-8888-4888-8888-888888888888", expectedRevision: stopped.workflow!.revision, instructions: "Also cover the empty input." });
    w.h.deps.access = refusingTaskAccess();
    await runDispatchOnce(w.h.deps);
    const runs = (await workspaceOperations(w.h.deps, w.task.workspaceId)).filter(op => op.workflowMode === "IMPLEMENT");
    const again = runs.find(op => op.id !== operation.id)!;
    expect(again.status).not.toBe("FAILED");
    const prompt = JSON.stringify(again.dispatch.payload["prompt"]);
    expect(prompt).toContain("Also cover the empty input.");
    expect(prompt).toContain("Add a bounded retry.");
  });
});

// LIVE-BUG (beta 2026-12-12): "Ask for changes" failed with STALE_FENCE right after Confirm. The fix's binding was compared with JSON text, but the stored operation comes back from DynamoDB with its keys in
// alphabetical order while the fresh binding has the schema's order, so a correct approval never matched. The in-memory store keeps insertion order, which is why no test caught it. These tests put the stored
// copies back in alphabetical order, as DynamoDB returns them, and run both doors: the dispatcher's re-check and the worker's feedback-approval callback.
import { describe, expect, it, vi } from "vitest";
import { change, sortKeys, type WorkflowFeedbackApprovalBinding } from "@agentx/contracts";
import { reviewedFeedbackWorld, type ReviewedFeedbackWorld } from "../support/pr-feedback-world.js";
import { decidePrFeedback } from "../../packages/broker/src/core/pr-feedback/decide.js";
import { startImplementation } from "../../packages/broker/src/core/build-step/start.js";
import { readTask, workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import { toDocument } from "../../packages/broker/src/core/task-flow/records.js";
import { validateFeedbackApproval } from "../../packages/broker/src/core/pr-feedback/fix-context.js";
import { runDispatchOnce } from "../../packages/broker/src/core/task-flow/dispatch.js";
import { createCallbackHandler, CAPABILITY_HEADER } from "../../packages/broker/src/services/callbacks.js";
import { CallbackCapabilities } from "../../packages/broker/src/callbacks.js";
import { refusingTaskAccess } from "../../packages/broker/src/aws/worker-machines/dispatcher-core.js";

/** An approved, started fix whose stored operation and task hold the binding with its keys sorted, the way DynamoDB hands them back. */
async function startedWithSortedKeys(): Promise<{ w: ReviewedFeedbackWorld; operationId: string; binding: WorkflowFeedbackApprovalBinding }> {
  const w = await reviewedFeedbackWorld();
  await decidePrFeedback(w.h.deps, w.h.owner, w.task.taskId, w.request);
  const approved = (await readTask(w.h.deps, w.task.taskId))!;
  expect(await startImplementation(w.h.deps, { taskId: w.task.taskId, workflowRevision: approved.workflow!.revision })).toBe("STARTED");
  const operation = (await workspaceOperations(w.h.deps, w.task.workspaceId)).find(op => op.workflowMode === "IMPLEMENT")!;
  const sorted = sortKeys(operation.workflowFeedbackApproval) as WorkflowFeedbackApprovalBinding;
  expect(Object.keys(sorted)).not.toEqual(Object.keys(operation.workflowFeedbackApproval!));
  await w.h.store.update({ key: { pk: operation.pk, sk: operation.sk }, ops: [change.set("workflowFeedbackApproval", sorted as never)] });
  const task = (await readTask(w.h.deps, w.task.taskId))!;
  task.workflow!.feedbackDispatchApproval = sorted;
  await w.h.store.put({ item: toDocument(task) });
  return { w, operationId: operation.id, binding: sorted };
}

describe("an approved PR-feedback fix whose stored binding has its keys in another order", () => {
  it("is delivered by the dispatcher, not failed as STALE_FENCE", async () => {
    const { w, operationId } = await startedWithSortedKeys();
    w.h.deps.access = refusingTaskAccess();
    const start = vi.spyOn(w.h.machines, "start");
    await runDispatchOnce(w.h.deps);
    expect(start).toHaveBeenCalledOnce();
    const after = (await workspaceOperations(w.h.deps, w.task.workspaceId)).find(op => op.id === operationId)!;
    expect(after.status).not.toBe("FAILED");
    expect(String(after.error ?? "")).not.toContain("no longer current");
  });

  it("is answered as authorized on the worker's feedback-approval callback, with the body in any key order", async () => {
    const { w, operationId, binding } = await startedWithSortedKeys();
    const operation = (await workspaceOperations(w.h.deps, w.task.workspaceId)).find(op => op.id === operationId)!;
    await w.h.store.update({ key: { pk: operation.pk, sk: operation.sk }, ops: [change.set("status", "RUNNING")] });
    const handler = createCallbackHandler({ flow: w.h.deps, blobs: w.registry.require("object-storage"), grants: w.h.deps.repositoryGrants as never });
    const token = new CallbackCapabilities(Buffer.from(w.h.deps.callbackSigningKey)).issue({ workspaceId: operation.workspaceId, operationId: operation.id,
      fence: operation.fence, actions: ["feedback-approval"], expiresInSeconds: 100 });
    for (const body of [binding, Object.fromEntries(Object.entries(binding).reverse())]) {
      const response = await handler({ method: "POST", path: `/v1/internal/workspaces/${operation.workspaceId}/operations/${operation.id}/feedback-approval`,
        headers: { [CAPABILITY_HEADER]: token }, body: JSON.stringify(body) });
      expect(response.statusCode).toBe(200);
      expect(JSON.parse(response.body) as unknown).toEqual({ authorized: true });
    }
  });

  it("still refuses a binding whose content differs", async () => {
    const { w, operationId, binding } = await startedWithSortedKeys();
    const operation = (await workspaceOperations(w.h.deps, w.task.workspaceId)).find(op => op.id === operationId)!;
    await expect(validateFeedbackApproval(w.h.deps, operation, binding)).resolves.toBeUndefined();
    await expect(validateFeedbackApproval(w.h.deps, operation, { ...binding, selectedFindingIds: ["finding-other"] })).rejects.toMatchObject({ code: "STALE_FENCE" });
  });
});

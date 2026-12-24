// PV2: a queued feedback review ("Ask for changes", collected comments, a Retry) on a task whose volume was released waits for its workspace to be prepared again (re-prepare.ts) before it can start. That wait is not the review's:
// the 12-minute queued deadline (pr-feedback/recovery.ts) counts the time since the row was written LESS the time the workspace spent being prepared again, up to a fixed allowance, so the whole wait stays bounded. Any other wait
// still counts as before.
import { expect, it } from "vitest";
import { change } from "@agentx/contracts";
import { feedbackWorld, type FeedbackWorld } from "../support/pr-feedback-world.js";
import { collectPrFeedback } from "../../packages/broker/src/core/pr-feedback/collect.js";
import { PR_FEEDBACK_REVIEW_DEADLINE_MS, PR_FEEDBACK_RE_PREPARE_ALLOWANCE_MS, recoverPrFeedback } from "../../packages/broker/src/core/pr-feedback/recovery.js";
import { buildOperation } from "../../packages/broker/src/core/task-flow/accept.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { dispatchRowKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { iso } from "../../packages/broker/src/core/task-flow/support.js";
import { PREPARATION_TIMEOUT_MS } from "../../packages/broker/src/core/task-flow/prepare-watch.js";
import { toDocument, type OperationRecord } from "../../packages/broker/src/core/task-flow/records.js";

const MINUTE = 60;

/** A queued feedback review (collected, its dispatch row written) and a preparation of its workspace written as the broker writes one: made again (`rePrepare`) or not. */
async function queuedWithPreparation(rePrepare: boolean): Promise<{ w: FeedbackWorld; operation: OperationRecord; recover: () => Promise<string> }> {
  const w = await feedbackWorld();
  await collectPrFeedback(w.deps, w.task, w.budget);
  const task = (await readTask(w.h.deps, w.task.taskId))!;
  const row = dispatchRowKey(w.h.deps.companyId, task.taskId, task.workflow!.revision);
  expect(await w.h.store.get(row)).toMatchObject({ kind: "REVIEW" });
  const workspace = { pk: workspaceKey(w.h.deps.companyId, task.workspaceId).pk, id: task.workspaceId, ownerKey: task.ownerKey, fence: 2 };
  const built = buildOperation(w.h.deps, { workspace, kind: "prepare", requestId: crypto.randomUUID(), firstEvent: "Preparing the workspace again", ...(rePrepare ? { marks: { rePrepare: true as const } } : {}),
    dispatch: { kind: "prepare", projectRevision: 1, payload: {} } });
  const operation: OperationRecord = { ...built.operation, status: "RUNNING" };
  await w.h.store.put({ item: toDocument(operation) });
  const recover = async (): Promise<string> => {
    await recoverPrFeedback(w.h.deps, (await readTask(w.h.deps, task.taskId))!);
    const after = (await readTask(w.h.deps, task.taskId))!;
    return after.workflow!.feedbackReview?.status === "COLLECTING" && await w.h.store.get(row) !== undefined ? "queued" : after.workflow!.feedbackReview?.reviewRef?.status === "BLOCKED" ? "timed out" : "other";
  };
  return { w, operation, recover };
}

async function end(w: FeedbackWorld, operation: OperationRecord): Promise<void> {
  await w.h.store.update({ key: { pk: operation.pk, sk: operation.sk }, ops: [change.set("status", "SUCCEEDED"), change.set("updatedAt", iso(w.h.deps))] });
}

it("does not time the review out while its workspace is being prepared again, however long past 12 minutes", async () => {
  const { w, recover } = await queuedWithPreparation(true);
  w.h.clock.advance(PR_FEEDBACK_REVIEW_DEADLINE_MS / 1000 + 20 * MINUTE);
  expect(await recover()).toBe("queued");
});

it("counts only the time outside the preparation: 12 minutes after it ended (with the minutes before it) the review times out, and not a minute earlier", async () => {
  const { w, operation, recover } = await queuedWithPreparation(true);
  w.h.clock.advance(20 * MINUTE);
  await end(w, operation);
  w.h.clock.advance(PR_FEEDBACK_REVIEW_DEADLINE_MS / 1000 - MINUTE);
  expect(await recover()).toBe("queued");
  w.h.clock.advance(MINUTE);
  expect(await recover()).toBe("timed out");
});

it("stays bounded: a preparation that runs past its allowance stops counting as the preparation's, and the review times out", async () => {
  expect(PR_FEEDBACK_RE_PREPARE_ALLOWANCE_MS).toBeGreaterThan(PREPARATION_TIMEOUT_MS);
  expect(Number.isFinite(PR_FEEDBACK_RE_PREPARE_ALLOWANCE_MS)).toBe(true);
  const { w, recover } = await queuedWithPreparation(true);
  w.h.clock.advance((PR_FEEDBACK_RE_PREPARE_ALLOWANCE_MS + PR_FEEDBACK_REVIEW_DEADLINE_MS) / 1000 - MINUTE);
  expect(await recover()).toBe("queued");
  w.h.clock.advance(MINUTE);
  expect(await recover()).toBe("timed out");
});

it("any other wait still counts: with a preparation that is not one made again, the review times out at 12 minutes as before", async () => {
  const { w, recover } = await queuedWithPreparation(false);
  w.h.clock.advance(PR_FEEDBACK_REVIEW_DEADLINE_MS / 1000 - MINUTE);
  expect(await recover()).toBe("queued");
  w.h.clock.advance(MINUTE);
  expect(await recover()).toBe("timed out");
});

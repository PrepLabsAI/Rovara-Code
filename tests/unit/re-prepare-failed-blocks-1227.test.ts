// OP-FIX 1227: a preparation made again (re-prepare.ts) for a task whose pull request is open must never end the task, and must never leave it standing with nothing to press.
// Driven through the real path: the owner approves a feedback fix (`decidePrFeedback`), the step starts (`startImplementation`), its workspace is prepared again, the dispatcher takes the place back and hands the job over, and the
// worker's FAILED result is recorded (`recordOperationResult`). What a person is then shown, what Retry does, how many places are held, and whether Merge still works are read from the stored records.
import { cancelTask } from "../../packages/broker/src/core/task-flow/cancel.js";
import { closeTask } from "../../packages/broker/src/core/task-flow/close.js";
import { spawnSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { MERGE_NOT_READY_MESSAGES as M, PREPARATION_FAILURES_MAX, SYNC_FAILURES_MAX, WorkflowSnapshotSchema, blockWorkflowBranchSync, branchSyncGiveUpMessage, oneMoreSyncTry, change, endWorkflowBranchSync, startWorkflowBranchSync, startWorkflowFix, type JsonValue } from "@agentx/contracts";
import { type ReviewedFeedbackWorld } from "../support/pr-feedback-world.js";
import { ORG, TASK_ID } from "../support/merge-world.js";
import { startImplementation } from "../../packages/broker/src/core/build-step/start.js";
import { decidePrFeedback, retryPrFeedback } from "../../packages/broker/src/core/pr-feedback/decide.js";
import { prepareMerge } from "../../packages/broker/src/core/merge/merge.js";
import { buildOperation } from "../../packages/broker/src/core/task-flow/accept.js";
import { chargeMarkerKey, taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { parkedRowKey } from "../../packages/broker/src/core/task-flow/parked-volumes.js";
import { REPREPARE_FAILED_TASK, countRePrepareFailure, startRePrepare } from "../../packages/broker/src/core/task-flow/re-prepare.js";
import { recordOperationResult } from "../../packages/broker/src/core/task-flow/results.js";
import { retryBlockedStep } from "../../packages/broker/src/core/task-flow/retry.js";
import { syncParkedPlaces } from "../../packages/broker/src/core/task-flow/parked-places.js";
import { type OperationRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { newRequestId } from "../support/task-flow-harness.js";
import { MEMBER_KEY, ORG_KEY, approvedAndPreparing, countOf, fail, orgCountOf, prepared, rePreparations, releasedTask, taskNow, workspaceNow } from "../support/re-prepare-world.js";
import { startPrFeedbackReview } from "../../packages/broker/src/core/pr-feedback/review.js";
import { PR_FEEDBACK_REVIEW_DEADLINE_MS, recoverPrFeedback } from "../../packages/broker/src/core/pr-feedback/recovery.js";
import { collectPrFeedback } from "../../packages/broker/src/core/pr-feedback/collect.js";
import { listQueue } from "../../packages/broker/src/core/task-flow/task-queue-read.js";
import { workspaceAfterPrepare } from "../../packages/broker/src/core/task-flow/install-phase.js";
import { dispatchRowKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { blockTaskWorkflow, runDueDispatches } from "../../packages/broker/src/core/task-flow/stage-machine.js";
import { sweepPreparations, PREPARATION_TIMEOUT_MS } from "../../packages/broker/src/core/task-flow/prepare-watch.js";

describe("a failed preparation made again for an approved fix (the reviewer's path, end to end)", () => {
  it("leaves the task BLOCKED in plain words with its place given back once, never `releasedAt`; Retry prepares again, the place is held once, and the close gives it back once", async () => {
    const w = await releasedTask();
    const operation = await approvedAndPreparing(w);
    const readyRevision = (await taskNow(w)).workflow!.revision;
    await fail(w, operation);
    const stopped = await taskNow(w);
    expect(stopped.workflow).toMatchObject({ stage: "IMPLEMENT", state: "BLOCKED", blockReason: REPREPARE_FAILED_TASK, revision: readyRevision + 1 });
    expect(REPREPARE_FAILED_TASK).toBe("Rovara couldn't set up this task's workspace again. Try again, or close the task.");
    expect((stopped as { releasedAt?: string }).releasedAt, "the task is not over").toBeUndefined();
    expect(stopped.placeParkedAt, "it waits on a person: its place went back through the park").toBeDefined();
    expect(await w.h.store.get(chargeMarkerKey(stopped.charge, TASK_ID))).toBeUndefined();
    expect(await countOf(w)).toBe(0);
    expect(await orgCountOf(w)).toBe(0);
    expect(await syncParkedPlaces(w.h.deps, stopped.charge), "nothing more to park").toBe(0);
    expect(await workspaceNow(w)).toMatchObject({ status: "PREPARATION_FAILED", rePrepareFailedRevision: readyRevision });
    // Retry (the owner's real move): the failed workspace opens, it is prepared again, and the run takes the place once.
    await retryBlockedStep(w.h.deps, TASK_ID);
    for (let round = 0; round < 6 && (await rePreparations(w)).length < 2; round += 1) { await w.h.flow.relayOnce(); await w.h.flow.dispatchOnce({ maxMessages: 10 }); w.h.clock.advance(70); }
    const again = (await rePreparations(w)).at(-1)!;
    expect(again.id).not.toBe(operation.id);
    for (let round = 0; round < 6 && (await countOf(w)) === 0; round += 1) { await w.h.flow.relayOnce(); await w.h.flow.dispatchOnce({ maxMessages: 10 }); w.h.clock.advance(70); }
    expect(await countOf(w)).toBe(1);
    await recordOperationResult(w.h.deps, { workspaceId: again.workspaceId, operationId: again.id, fence: again.fence, status: "SUCCEEDED", outcome: prepared as never });
    expect(await workspaceNow(w)).not.toHaveProperty("volumeReleasedAt");
    expect(await countOf(w), "one place for the whole of it").toBe(1);
    expect((await taskNow(w)).workflow!.state).not.toBe("BLOCKED");
    await w.h.flow.close(w.h.owner, TASK_ID);
    expect(await countOf(w)).toBe(0);
    expect(await orgCountOf(w)).toBe(0);
    expect(((await taskNow(w)) as { closedAt?: string }).closedAt).toBeDefined();
  });

  it("the failed result delivered twice blocks once, and the failure's revision stays the one Retry reads", async () => {
    const w = await releasedTask();
    const operation = await approvedAndPreparing(w);
    const readyRevision = (await taskNow(w)).workflow!.revision;
    await fail(w, operation);
    await fail(w, operation);
    expect((await taskNow(w)).workflow).toMatchObject({ state: "BLOCKED", revision: readyRevision + 1 });
    expect(await workspaceNow(w)).toMatchObject({ status: "PREPARATION_FAILED", rePrepareFailedRevision: readyRevision });
    expect(await countOf(w)).toBe(0);
    await retryBlockedStep(w.h.deps, TASK_ID);
    expect((await rePreparations(w)).length, "Retry still prepares again after the repeat").toBe(2);
  });

  it("the first failure's result arriving again while Retry's preparation runs moves nothing", async () => {
    const w = await releasedTask();
    const operation = await approvedAndPreparing(w);
    await fail(w, operation);
    await retryBlockedStep(w.h.deps, TASK_ID);
    const retried = (await taskNow(w)).workflow!;
    const [, second] = await rePreparations(w);
    expect(second).toBeDefined();
    expect(retried.state).toBe("READY");
    await fail(w, operation);
    expect((await taskNow(w)).workflow).toMatchObject({ state: "READY", revision: retried.revision });
    expect(await workspaceNow(w)).toMatchObject({ activeOperationId: second!.id });
  });

  it("a failure that arrives after the person closed the task changes nothing and gives nothing back twice", async () => {
    const w = await releasedTask();
    const operation = await approvedAndPreparing(w);
    await w.h.flow.close(w.h.owner, TASK_ID);
    expect(await countOf(w)).toBe(0);
    await fail(w, operation).catch(() => undefined);
    const after = await taskNow(w);
    expect(after.workflow!.state).not.toBe("BLOCKED");
    expect(await countOf(w)).toBe(0);
    expect(await orgCountOf(w)).toBe(0);
  });

  it("a first preparation that fails still ends the task as it always did, even with a step due (READY): place given back, `releasedAt` written, the workflow left as it was and not blocked with the re-preparation's words", async () => {
    const w = await releasedTask();
    await decidePrFeedback(w.h.deps, w.h.owner, TASK_ID, w.request);
    const due = (await taskNow(w)).workflow!;
    expect(due).toMatchObject({ stage: "IMPLEMENT", state: "READY" });
    const workspace = await workspaceNow(w);
    // The task holds its place and its first preparation (not a re-preparation) is the one that fails.
    const at = new Date(w.clock.ms).toISOString();
    const first = buildOperation(w.h.deps, {
      workspace: { pk: workspace.pk, id: workspace.id, ownerKey: workspace.ownerKey, fence: workspace.fence + 1 }, kind: "prepare", requestId: newRequestId(), now: at, firstEvent: "Starting the workspace",
      dispatch: { kind: "prepare", projectRevision: 1, payload: { repositories: [] } }, requester: { personId: w.task.developerId, provider: "local-owner" },
    });
    await w.h.store.transact(first.items);
    await w.h.store.update({ key: workspaceKey(ORG, workspace.id), ops: [change.set("status", "PREPARING"), change.set("activeOperationId", first.operation.id), change.set("fence", workspace.fence + 1), change.remove("volumeReleasedAt")] });
    await w.h.store.update({ key: taskKey(TASK_ID), ops: [change.remove("placeParkedAt")] });
    await w.h.store.transact([
      { kind: "put", item: { ...chargeMarkerKey(w.task.charge, TASK_ID), entityType: "DEVELOPER_LIMIT_TASK", taskId: TASK_ID, memberSk: MEMBER_KEY(w).sk, chargedAt: at } },
      { kind: "update", key: MEMBER_KEY(w), ops: [change.add("count", 1)] }, { kind: "update", key: ORG_KEY(w), ops: [change.add("count", 1)] },
    ]);
    await recordOperationResult(w.h.deps, { workspaceId: workspace.id, operationId: first.operation.id, fence: first.operation.fence, status: "FAILED", error: "the worker could not clone the repository" });
    const ended = await taskNow(w);
    expect((ended as { releasedAt?: string }).releasedAt).toBeDefined();
    expect(await w.h.store.get(chargeMarkerKey(ended.charge, TASK_ID))).toBeUndefined();
    expect(await countOf(w)).toBe(0);
    expect(ended.workflow).toMatchObject({ state: "READY", revision: due.revision });
    expect(ended.workflow!.blockReason).not.toBe(REPREPARE_FAILED_TASK);
  });
});

describe("a merge of the base branch that was due when its preparation made again failed", () => {
  it("ends as every merge that cannot run does: the task waits for the merge again as it did (nothing blocked, nothing to Retry), the place is given back once, and the failure is counted as a failure of the preparation (apart from the merge's own and from GitHub's), with the wait before the next try", async () => {
    const w = await releasedTask();
    const workspace = await workspaceNow(w);
    // The owner's feedback card is not open (the sync only starts with nothing waiting on the owner).
    const { feedbackReview: _card, ...waiting } = (await taskNow(w)).workflow!;
    void _card;
    const due = startWorkflowBranchSync(waiting, { repositoryId: "app", number: 1, reason: "behind", now: new Date(w.clock.ms).toISOString() });
    await w.h.store.update({ key: taskKey(TASK_ID), ops: [change.set("workflow", JSON.parse(JSON.stringify(due)) as JsonValue)] });
    expect(due).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "READY" });
    expect(await startRePrepare(w.h.deps, await taskNow(w), workspace)).toBe(true);
    for (let round = 0; round < 6 && (await countOf(w)) === 0; round += 1) { await w.h.flow.relayOnce(); await w.h.flow.dispatchOnce({ maxMessages: 10 }); w.h.clock.advance(70); }
    expect(await countOf(w), "the dispatcher took the task's place back").toBe(1);
    const [operation] = await rePreparations(w);
    await fail(w, operation!);
    const after = await taskNow(w);
    expect(after.workflow).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "WAITING", revision: due.revision + 1, syncFailures: { count: 0 } });
    expect(after.workflow!.syncFailures!.retryAfter, "the next try waits").toBeDefined();
    expect((await workspaceNow(w)).rePrepareFailures, "counted on the workspace record, not in the snapshot").toMatchObject({ count: 1, operationId: operation!.id });
    expect(after.workflow).not.toHaveProperty("branchSync");
    expect(after.workflow).not.toHaveProperty("blockReason");
    expect(after.placeParkedAt, "waiting for the merge parked it with the write").toBeDefined();
    expect(await syncParkedPlaces(w.h.deps, after.charge), "once").toBe(0);
    expect(await countOf(w)).toBe(0);
    expect(((await taskNow(w)) as { releasedAt?: string }).releasedAt).toBeUndefined();
  });
});

describe("Merge after a failed and then successful preparation made again", () => {
  it("is not refused as a closed task: the failure never marked it, so the core's merge read passes the closed-task guard", async () => {
    const w = await releasedTask();
    // The task waits for its merge (its pull request is open) and its workspace is prepared again for a check: the dispatcher's run takes the place back, and the preparation fails.
    const at = new Date(w.clock.ms).toISOString();
    const workspace = await workspaceNow(w);
    const workflow = (await taskNow(w)).workflow!;
    // Take the place back as a resume does, then start the re-preparation the way the gate does.
    await w.h.store.update({ key: taskKey(TASK_ID), ops: [change.remove("placeParkedAt")] });
    await w.h.store.transact([
      { kind: "delete", key: parkedRowKey(w.task.charge, TASK_ID) },
      { kind: "put", item: { ...chargeMarkerKey(w.task.charge, TASK_ID), entityType: "DEVELOPER_LIMIT_TASK", taskId: TASK_ID, memberSk: MEMBER_KEY(w).sk, chargedAt: at } },
      { kind: "update", key: MEMBER_KEY(w), ops: [change.add("count", 1)] }, { kind: "update", key: ORG_KEY(w), ops: [change.add("count", 1)] },
    ]);
    expect(await startRePrepare(w.h.deps, await taskNow(w), workspace)).toBe(true);
    const [first] = await rePreparations(w);
    await fail(w, first!);
    expect(((await taskNow(w)) as { releasedAt?: string }).releasedAt).toBeUndefined();
    const guard = (): Promise<unknown> => prepareMerge(w.world.deps, { taskId: TASK_ID, requestId: newRequestId() }).then(() => "prepared", (error: { message?: string }) => error.message);
    expect(await guard(), "refused for no closed task").not.toBe(M.taskClosed);
    expect(workflow.state).toBe("WAITING");
    // The next preparation works: the workspace opens (the person's move) and is prepared again; Merge is still not a closed task's.
    await w.h.store.update({ key: workspaceKey(ORG, workspace.id), ops: [change.set("status", "READY")] });
    expect(await guard()).not.toBe(M.taskClosed);
  });
});

/** The owner asks for changes (or a new comment is collected): its feedback review is queued at the merge wait, meets the released workspace, and waits for it to be prepared again. Returns the preparation. */
async function reviewWaitingForPreparation(w: ReviewedFeedbackWorld): Promise<OperationRecord> {
  const { ownerNote: _note, ...rest } = w.request;
  void _note;
  await decidePrFeedback(w.h.deps, w.h.owner, TASK_ID, { ...rest, decision: "REQUEST_CHANGES", selectedFindingIds: [], ownerNote: "look again" });
  const queued = (await taskNow(w)).workflow!;
  expect(queued).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "WAITING", feedbackReview: { status: "COLLECTING" } });
  await startPrFeedbackReview(w.h.deps, { taskId: TASK_ID, workflowRevision: queued.revision });
  const [operation] = await rePreparations(w);
  expect(operation, "the review met the released workspace and started its preparation").toBeDefined();
  return operation!;
}

const driveRounds = async (w: ReviewedFeedbackWorld, until: () => Promise<boolean>): Promise<void> => { for (let round = 0; round < 6 && !(await until()); round += 1) { await w.h.flow.relayOnce(); await w.h.flow.dispatchOnce({ maxMessages: 10 }); w.h.clock.advance(70); } };

describe("a failed preparation made again under a feedback review queued at the merge wait", () => {
  it("fails the review in the words of its own failure at once: it is no longer COLLECTING, Merge is not held by it, the place is given back once, and the person's Retry review prepares again", async () => {
    const w = await releasedTask();
    const operation = await reviewWaitingForPreparation(w);
    expect(await countOf(w), "a task waiting for its merge holds no place while its review waits (the dispatcher takes none for a step that waits on a person)").toBe(0);
    await fail(w, operation);
    const stopped = await taskNow(w);
    expect(stopped.workflow).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "WAITING" });
    expect(stopped.workflow!.feedbackReview?.status).not.toBe("COLLECTING");
    expect(stopped.workflow!.feedbackReview?.reviewRef?.status).toBe("BLOCKED");
    expect((await w.h.store.get(dispatchRowKey(w.h.deps.companyId, TASK_ID, stopped.workflow!.revision - 1))), "its queued row is gone").toBeUndefined();
    expect((stopped as { releasedAt?: string }).releasedAt).toBeUndefined();
    expect(stopped.placeParkedAt).toBeDefined();
    expect(await countOf(w)).toBe(0);
    expect(await orgCountOf(w)).toBe(0);
    // Past every deadline of the review, with every pass the tracker and the sweeps run: nothing comes back to COLLECTING and nothing is held.
    for (let k = 0; k < 6; k += 1) { w.h.clock.advance(4 * 3_600); await recoverPrFeedback(w.h.deps, await taskNow(w)); await runDueDispatches(w.h.deps); }
    expect((await taskNow(w)).workflow!.feedbackReview?.status).not.toBe("COLLECTING");
    expect(await countOf(w)).toBe(0);
    // Retry review (the person's move): the workspace opens and is prepared again, the run takes the place once.
    const digest = stopped.workflow!.feedbackReview!.reviewRef!.sha256;
    const retried = await retryPrFeedback(w.h.deps, w.h.owner, TASK_ID, { reviewDigest: digest });
    expect(retried.started).toBe(true);
    await runDueDispatches(w.h.deps);
    await driveRounds(w, async () => (await rePreparations(w)).length >= 2);
    expect((await rePreparations(w)).length).toBe(2);
    await w.h.flow.close(w.h.owner, TASK_ID);
    expect(await countOf(w)).toBe(0);
  });

  it("the failed result delivered twice fails the review once", async () => {
    const w = await releasedTask();
    const operation = await reviewWaitingForPreparation(w);
    await fail(w, operation);
    const once = (await taskNow(w)).workflow!;
    await fail(w, operation);
    expect((await taskNow(w)).workflow).toMatchObject({ revision: once.revision, state: "WAITING" });
  });

  it("a new comment on a parked pull request collected after the owner kept it takes the same road", async () => {
    const w = await releasedTask();
    // The owner dismissed the first round's findings: the pull request waits for its merge again with nothing queued.
    await decidePrFeedback(w.h.deps, w.h.owner, TASK_ID, { ...w.request, decision: "DISMISS", selectedFindingIds: [], ownerNote: "fine as it is" });
    expect((await taskNow(w)).workflow).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "WAITING" });
    w.feedback.comments = [...w.feedback.comments, { id: "comment-2", kind: "discussion", url: "https://github.com/acme/app/pull/1#issuecomment-2", author: "reviewer", updatedAt: new Date(w.clock.ms + 1_000).toISOString(), body: "One more thing." }];
    w.clock.ms += 5_000;
    expect(await collectPrFeedback(w.deps, await taskNow(w), w.budget)).toBe("collected");
    const queued = (await taskNow(w)).workflow!;
    expect(queued.feedbackReview?.status).toBe("COLLECTING");
    await startPrFeedbackReview(w.h.deps, { taskId: TASK_ID, workflowRevision: queued.revision });
    const [operation] = await rePreparations(w);
    expect(operation).toBeDefined();
    await fail(w, operation!);
    const stopped = await taskNow(w);
    expect(stopped.workflow!.feedbackReview?.status).not.toBe("COLLECTING");
    expect(stopped.workflow!.feedbackReview?.reviewRef?.status).toBe("BLOCKED");
  });

  it("a queued review whose row was lost and written again keeps its first time, so its deadline is reached", async () => {
    const w = await releasedTask();
    const { ownerNote: _note, ...rest } = w.request;
    void _note;
    await decidePrFeedback(w.h.deps, w.h.owner, TASK_ID, { ...rest, decision: "REQUEST_CHANGES", selectedFindingIds: [], ownerNote: "look again" });
    const queued = (await taskNow(w)).workflow!;
    const rowKey = dispatchRowKey(w.h.deps.companyId, TASK_ID, queued.revision);
    await w.h.store.delete({ key: rowKey });
    w.h.clock.advance(300);
    await recoverPrFeedback(w.h.deps, await taskNow(w));
    expect(await w.h.store.get(rowKey), "the next pass wrote it again").toMatchObject({ kind: "REVIEW", createdAt: queued.updatedAt });
    w.h.clock.advance(PR_FEEDBACK_REVIEW_DEADLINE_MS / 1000);
    await recoverPrFeedback(w.h.deps, await taskNow(w));
    expect((await taskNow(w)).workflow!.feedbackReview?.status, "past its deadline whatever dropped the row").not.toBe("COLLECTING");
  });
});

describe("an old failed result never stops a newer step (S1)", () => {
  it("a failure of the review's preparation arriving again after a CI fix became due leaves the fix READY", async () => {
    const w = await releasedTask();
    const operation = await reviewWaitingForPreparation(w);
    await fail(w, operation);
    const failed = (await taskNow(w)).workflow!;
    const { feedbackReview: _card, ...bare } = failed;
    void _card;
    const fix = startWorkflowFix(bare, { source: "ci", problems: ["unit"], now: new Date(w.clock.ms).toISOString() });
    await w.h.store.update({ key: taskKey(TASK_ID), ops: [change.set("workflow", JSON.parse(JSON.stringify(fix)) as JsonValue)] });
    expect(fix.state).toBe("READY");
    expect((await workspaceNow(w)).rePrepareFailedRevision, "the failure was noted for the review's own revision").toBeLessThan(fix.revision);
    await fail(w, operation);
    expect((await taskNow(w)).workflow, "a step that never tried to prepare is not stopped by an old result").toMatchObject({ state: "READY", revision: fix.revision });
  });
});

describe("a stop lost after the failure is recorded is healed by the next pass (S2)", () => {
  const failingOnce = (w: ReviewedFeedbackWorld, when: (items: Array<{ item?: { entityType?: string } }>) => boolean): void => {
    const transact = w.h.store.transact.bind(w.h.store);
    let tripped = false;
    (w.h.store as { transact: unknown }).transact = async (items: Array<{ item?: { entityType?: string } }>, ...rest: unknown[]) => {
      if (!tripped && when(items)) { tripped = true; throw new Error("store down"); }
      return (transact as (...args: unknown[]) => unknown)(items, ...rest);
    };
  };
  const waitingOnYou = (items: Array<{ item?: { entityType?: string } }>): boolean => items.some((entry) => entry.item?.entityType === "WAITING_ON_YOU");

  it("the block's write failing once with no result sent again: the next dispatch sweep blocks the task with the words, once", async () => {
    const w = await releasedTask();
    const operation = await approvedAndPreparing(w);
    const readyRevision = (await taskNow(w)).workflow!.revision;
    failingOnce(w, waitingOnYou);
    await fail(w, operation).catch(() => undefined);
    expect((await taskNow(w)).workflow, "the stop was lost").toMatchObject({ state: "READY", revision: readyRevision });
    expect(await workspaceNow(w)).toMatchObject({ status: "PREPARATION_FAILED", rePrepareFailedRevision: readyRevision });
    w.h.clock.advance(120);
    await runDueDispatches(w.h.deps);
    const healed = await taskNow(w);
    expect(healed.workflow).toMatchObject({ state: "BLOCKED", blockReason: REPREPARE_FAILED_TASK, revision: readyRevision + 1 });
    expect(healed.placeParkedAt).toBeDefined();
    expect(await countOf(w)).toBe(0);
    await runDueDispatches(w.h.deps);
    expect((await taskNow(w)).workflow!.revision, "a second pass changes nothing").toBe(readyRevision + 1);
    expect(await w.h.store.get(dispatchRowKey(w.h.deps.companyId, TASK_ID, readyRevision)), "the step's row is resolved, not left behind").toBeUndefined();
  });

  it("a stop that fails again in the sweep is the row's to retry, not swallowed: the row stays and the next sweep stops the task", async () => {
    const w = await releasedTask();
    const operation = await approvedAndPreparing(w);
    const readyRevision = (await taskNow(w)).workflow!.revision;
    failingOnce(w, waitingOnYou);
    await fail(w, operation).catch(() => undefined);
    failingOnce(w, waitingOnYou);
    w.h.clock.advance(120);
    const first = await runDueDispatches(w.h.deps);
    expect(first.failed, "the sweep reports the row as failed, to be tried again").toBe(1);
    expect((await taskNow(w)).workflow).toMatchObject({ state: "READY", revision: readyRevision });
    expect(await w.h.store.get(dispatchRowKey(w.h.deps.companyId, TASK_ID, readyRevision)), "the row is kept for the next sweep").toBeDefined();
    w.h.clock.advance(3_600);
    await runDueDispatches(w.h.deps);
    expect((await taskNow(w)).workflow).toMatchObject({ state: "BLOCKED", blockReason: REPREPARE_FAILED_TASK });
    expect(await w.h.store.get(dispatchRowKey(w.h.deps.companyId, TASK_ID, readyRevision))).toBeUndefined();
  });

  it("a failure of the preparation made for an earlier step, arriving after the task moved on, stops nothing: it is noted at its own step (also when the note was lost and only the sweep sees it)", async () => {
    for (const via of ["result", "sweep"] as const) {
      const w = await releasedTask();
      const operation = await approvedAndPreparing(w);
      const stepRevision = (await taskNow(w)).workflow!.revision;
      expect(operation.rePrepareFor, "the preparation names the step that waited for it").toBe(stepRevision);
      await w.h.store.update({ key: taskKey(TASK_ID), ops: [change.set(["workflow", "revision"], stepRevision + 1)] });
      if (via === "sweep") {
        const update = w.h.store.update.bind(w.h.store);
        let lost = false;
        (w.h.store as { update: unknown }).update = async (input: { ops: unknown[] }) => {
          if (!lost && JSON.stringify(input.ops).includes("rePrepareFailedRevision")) { lost = true; throw new Error("store down"); }
          return (update as (value: unknown) => unknown)(input);
        };
        await fail(w, operation).catch(() => undefined);
        w.h.clock.advance(120);
        await runDueDispatches(w.h.deps);
      } else {
        await fail(w, operation);
        expect((await workspaceNow(w)).rePrepareFailedRevision, "noted at the step it was made for, not at the revision the task is at now").toBe(stepRevision);
      }
      expect((await taskNow(w)).workflow, via).toMatchObject({ state: "READY", revision: stepRevision + 1 });
      expect((await taskNow(w)).workflow, via).not.toHaveProperty("blockReason");
    }
  });

  it("a preparation an older broker started (it names no step) still stops the step that waited for it, both when its result arrives and when the sweep finds it", async () => {
    for (const via of ["result", "sweep"] as const) {
      const w = await releasedTask();
      const operation = await approvedAndPreparing(w);
      const readyRevision = (await taskNow(w)).workflow!.revision;
      await w.h.store.update({ key: { pk: operation.pk, sk: operation.sk }, ops: [change.remove("rePrepareFor")] });
      expect((await w.h.store.get({ pk: operation.pk, sk: operation.sk }))!["rePrepareFor"]).toBeUndefined();
      if (via === "result") await fail(w, { ...operation });
      else {
        const update = w.h.store.update.bind(w.h.store);
        let lost = false;
        (w.h.store as { update: unknown }).update = async (input: { ops: unknown[] }) => {
          if (!lost && JSON.stringify(input.ops).includes("rePrepareFailedRevision")) { lost = true; throw new Error("store down"); }
          return (update as (value: unknown) => unknown)(input);
        };
        await fail(w, operation).catch(() => undefined);
        w.h.clock.advance(120);
        await runDueDispatches(w.h.deps);
      }
      expect((await taskNow(w)).workflow, via).toMatchObject({ state: "BLOCKED", blockReason: REPREPARE_FAILED_TASK, revision: readyRevision + 1 });
    }
  });

  it("the failure's note lost: the result's error is not swallowed (it is sent again), and a resend stops the task once", async () => {
    const w = await releasedTask();
    const operation = await approvedAndPreparing(w);
    const readyRevision = (await taskNow(w)).workflow!.revision;
    const update = w.h.store.update.bind(w.h.store);
    let lost = false;
    (w.h.store as { update: unknown }).update = async (input: { ops: unknown[] }) => {
      if (!lost && JSON.stringify(input.ops).includes("rePrepareFailedRevision")) { lost = true; throw new Error("store down"); }
      return (update as (value: unknown) => unknown)(input);
    };
    await expect(fail(w, operation)).rejects.toThrow("store down");
    expect((await taskNow(w)).workflow, "nothing stopped yet").toMatchObject({ state: "READY", revision: readyRevision });
    await fail(w, operation);
    expect((await taskNow(w)).workflow).toMatchObject({ state: "BLOCKED", blockReason: REPREPARE_FAILED_TASK, revision: readyRevision + 1 });
    expect(await workspaceNow(w)).toMatchObject({ rePrepareFailedRevision: readyRevision });
  });

  it("the note lost and no resend: the sweep finds the failed preparation from the workspace, writes the note and stops the task", async () => {
    const w = await releasedTask();
    const operation = await approvedAndPreparing(w);
    const readyRevision = (await taskNow(w)).workflow!.revision;
    const update = w.h.store.update.bind(w.h.store);
    let lost = false;
    (w.h.store as { update: unknown }).update = async (input: { ops: unknown[] }) => {
      if (!lost && JSON.stringify(input.ops).includes("rePrepareFailedRevision")) { lost = true; throw new Error("store down"); }
      return (update as (value: unknown) => unknown)(input);
    };
    await fail(w, operation).catch(() => undefined);
    expect((await workspaceNow(w)).rePrepareFailedRevision, "the note was not written").toBeUndefined();
    w.h.clock.advance(120);
    await runDueDispatches(w.h.deps);
    expect((await taskNow(w)).workflow).toMatchObject({ state: "BLOCKED", blockReason: REPREPARE_FAILED_TASK, revision: readyRevision + 1 });
    expect(await workspaceNow(w)).toMatchObject({ rePrepareFailedRevision: readyRevision });
    expect(await countOf(w)).toBe(0);
    // Retry opens the workspace as ever.
    await retryBlockedStep(w.h.deps, TASK_ID);
    expect((await rePreparations(w)).length).toBe(2);
  });

  it("the same for a failure the prepare watch recorded", async () => {
    const w = await releasedTask();
    await approvedAndPreparing(w);
    const readyRevision = (await taskNow(w)).workflow!.revision;
    failingOnce(w, waitingOnYou);
    w.h.clock.advance(PREPARATION_TIMEOUT_MS / 1000 + 60);
    await sweepPreparations(w.h.deps, {}).catch(() => undefined);
    expect(await workspaceNow(w)).toMatchObject({ status: "PREPARATION_FAILED" });
    expect((await taskNow(w)).workflow).toMatchObject({ state: "READY", revision: readyRevision });
    w.h.clock.advance(120);
    await runDueDispatches(w.h.deps);
    expect((await taskNow(w)).workflow).toMatchObject({ state: "BLOCKED", blockReason: REPREPARE_FAILED_TASK });
    expect(await countOf(w)).toBe(0);
  });
});

/** The person is full (their open-task limit is used up): the approved fix's preparation waits for a place. */
async function waitingForPlace(): Promise<{ w: ReviewedFeedbackWorld; operation: OperationRecord }> {
  const w = await releasedTask();
  await w.h.store.update({ key: MEMBER_KEY(w), ops: [change.add("count", 50)] });
  await decidePrFeedback(w.h.deps, w.h.owner, TASK_ID, w.request);
  await startImplementation(w.h.deps, { taskId: TASK_ID, workflowRevision: (await taskNow(w)).workflow!.revision });
  await driveRounds(w, async () => (await listQueue(w.h.deps, w.task.developerId, 5)).length > 0);
  const [operation] = await rePreparations(w);
  expect(operation, "the preparation is made again").toBeDefined();
  expect((await listQueue(w.h.deps, w.task.developerId, 5)).length, "it waits in the person's line").toBe(1);
  return { w, operation: operation! };
}

describe("a merge of the base branch whose preparation keeps failing waits longer each time and gives up only after several in a row (S3)", () => {
  const MINUTE_MS = 60_000;
  /** One more due merge of the base whose preparation made again fails; the clock moves on by `waitMinutes` first (the backoff the pass waits out). */
  async function dueAndFailed(w: Awaited<ReturnType<typeof releasedTask>>, reason: "behind" | "conflict", waitMinutes: number): Promise<NonNullable<Awaited<ReturnType<typeof taskNow>>["workflow"]>> {
    w.h.clock.advance(waitMinutes * 60);
    const { feedbackReview: _card, ...waiting } = (await taskNow(w)).workflow!;
    void _card;
    const due = startWorkflowBranchSync(waiting, { repositoryId: "app", number: 1, reason, now: new Date(w.h.clock.now).toISOString() });
    await w.h.store.update({ key: taskKey(TASK_ID), ops: [change.set("workflow", JSON.parse(JSON.stringify(due)) as JsonValue)] });
    const workspace = await workspaceNow(w);
    if (workspace.status === "PREPARATION_FAILED") await w.h.store.update({ key: workspaceKey(ORG, workspace.id), ops: [change.set("status", "READY"), change.remove("rePrepareFailedRevision")] });
    expect(await startRePrepare(w.h.deps, await taskNow(w), await workspaceNow(w))).toBe(true);
    await fail(w, (await rePreparations(w)).at(-1)!);
    return (await taskNow(w)).workflow!;
  }

  /** The failures in a row the workspace record keeps for the merge's head (the snapshot holds none of it). */
  const inARow = async (w: Awaited<ReturnType<typeof releasedTask>>): Promise<number | undefined> => (await workspaceNow(w)).rePrepareFailures?.count;

  it("a short machine outage is outlived: the failures wait 5, 10, 20 and 40 minutes, count apart from the merge's and GitHub's, and nothing is told until the fifth in a row", async () => {
    const w = await releasedTask();
    const waits = [0, 5, 10, 20];
    const seen: Array<{ rows: number | undefined; transient?: number | undefined; count: number; retryAfter?: string | undefined; at: number }> = [];
    for (const wait of waits) {
      const after = await dueAndFailed(w, "behind", wait);
      seen.push({ ...after.syncFailures!, rows: await inARow(w), at: new Date(w.h.clock.now).getTime() });
      expect(after).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "WAITING" });
    }
    expect(seen.map((entry) => entry.rows)).toEqual([1, 2, 3, 4]);
    expect(seen.every((entry) => entry.count === 0 && entry.transient === undefined), "not the merge's own failures, not GitHub's").toBe(true);
    // The wait before the next try doubles: 5, 10, 20, 40 minutes after each failure.
    expect(seen.map((entry) => Math.round((Date.parse(entry.retryAfter!) - entry.at) / MINUTE_MS))).toEqual([5, 10, 20, 40]);
  });

  it(`the ${String(PREPARATION_FAILURES_MAX)}th failure in a row gives up in the merge's existing words once, and the tries stop; a new head, or a preparation that succeeds, starts the count again; GitHub's outages never stop`, async () => {
    const w = await releasedTask();
    const items = vi.fn(() => []);
    (w.h.deps as { milestones?: unknown }).milestones = { items, deliver: async () => undefined };
    let after = await dueAndFailed(w, "behind", 0);
    for (let attempt = 2; attempt < PREPARATION_FAILURES_MAX; attempt += 1) after = await dueAndFailed(w, "behind", 5 * 2 ** (attempt - 2));
    expect(after.syncFailures).toMatchObject({ count: 0 });
    expect(await inARow(w)).toBe(PREPARATION_FAILURES_MAX - 1);
    expect(items).not.toHaveBeenCalled();
    after = await dueAndFailed(w, "behind", 80);
    expect(after).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "WAITING", syncFailures: { count: SYNC_FAILURES_MAX } });
    expect(after).not.toHaveProperty("branchSync");
    expect(after.syncFailures).not.toHaveProperty("retryAfter");
    expect(items).toHaveBeenCalledTimes(1);
    const prUrl = after.pullRequests!.find((entry) => entry.repositoryId === "app" && entry.number === 1)!.url;
    expect(items.mock.calls[0]).toEqual([{ kind: "stuck", orgId: ORG, taskId: TASK_ID, ...((await taskNow(w)).sessionId === undefined ? {} : { sessionId: (await taskNow(w)).sessionId }), at: after.updatedAt, text: branchSyncGiveUpMessage("other"), pullRequests: [{ repository: "app", number: 1, url: prUrl }] }, after.revision]);
    // A person's one more try (the workflow says one failure short of the stop) that fails again stops again, whatever the count says: it never goes past the stop.
    expect(await inARow(w)).toBe(PREPARATION_FAILURES_MAX);
    // A head that moved starts the count again.
    const current = (await taskNow(w)).workflow!;
    await w.h.store.update({ key: taskKey(TASK_ID), ops: [change.set("workflow", JSON.parse(JSON.stringify({ ...current, pullRequests: current.pullRequests!.map((entry) => ({ ...entry, headSha: "d".repeat(40) })) })) as JsonValue)] });
    after = await dueAndFailed(w, "behind", 0);
    expect(await inARow(w)).toBe(1);
    expect(after.syncFailures).toMatchObject({ headSha: "d".repeat(40), count: 0 });
    // The success of a preparation made again removes it.
    const operation = (await rePreparations(w)).at(-1)!;
    expect(workspaceAfterPrepare(operation, "SUCCEEDED", undefined).ops.map((op) => JSON.stringify(op))).toEqual(expect.arrayContaining([expect.stringContaining("rePrepareFailures")]));
    // GitHub's outages are never counted toward the stop: twelve in a row give up nothing.
    let github = startWorkflowBranchSync({ ...after, syncFailures: undefined }, { repositoryId: "app", number: 1, reason: "behind", now: new Date(w.h.clock.now).toISOString() });
    for (let outage = 0; outage < 12; outage += 1) {
      github = endWorkflowBranchSync(github, new Date(w.h.clock.now).toISOString(), { failed: "transient" });
      expect(github.syncFailures).toMatchObject({ count: 0, transient: outage + 1 });
      github = startWorkflowBranchSync(github, { repositoryId: "app", number: 1, reason: "behind", now: new Date(w.h.clock.now).toISOString() });
    }
  });

  it("compatible with the brokers that run beside this one and with a rollback: after every failure and at the stop, the snapshot holds only the keys the schema on origin/mainline parses (its `syncFailures` is strict), and the count is on the workspace record", async () => {
    // The keys of `syncFailures` as the schema on origin/mainline (and the one Cloud vendors) lists them.
    const known = ["headSha", "count", "transient", "retryAfter"];
    const fromGit = spawnSync("git", ["show", "origin/mainline:packages/contracts/src/task-workflow.ts"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if (fromGit.status === 0) {
      const block = /syncFailures: z\.object\(\{([\s\S]*?)\}\)\.strict\(\)/u.exec(fromGit.stdout)?.[1] ?? "";
      expect([...block.matchAll(/^\s{4}(\w+): z\./gmu)].map((match) => match[1]), "the schema on origin/mainline lists these keys").toEqual(known);
    }
    const w = await releasedTask();
    for (let attempt = 1; attempt <= PREPARATION_FAILURES_MAX; attempt += 1) {
      const after = await dueAndFailed(w, "behind", attempt === 1 ? 0 : 5 * 2 ** (attempt - 2));
      expect(Object.keys(after.syncFailures!).filter((key) => !known.includes(key)), `after failure ${String(attempt)}`).toEqual([]);
      const stored = (await w.h.store.get(taskKey(TASK_ID)))!["workflow"] as { syncFailures: Record<string, unknown> };
      expect(Object.keys(stored.syncFailures).filter((key) => !known.includes(key))).toEqual([]);
      expect(await inARow(w)).toBe(attempt);
    }
    // Nothing else of the task row or the operation is new either: the operation's own note is a plain field older readers ignore.
    expect(Object.keys((await taskNow(w)).workflow!.syncFailures!).sort()).toEqual(["count", "headSha"]);
  });

  it("the count is kept before the workflow is written, and the same failure is not counted again when that write is tried again", async () => {
    const w = await releasedTask();
    const { feedbackReview: _card, ...waiting } = (await taskNow(w)).workflow!;
    void _card;
    const due = startWorkflowBranchSync(waiting, { repositoryId: "app", number: 1, reason: "behind", now: new Date(w.h.clock.now).toISOString() });
    await w.h.store.update({ key: taskKey(TASK_ID), ops: [change.set("workflow", JSON.parse(JSON.stringify(due)) as JsonValue)] });
    expect(await startRePrepare(w.h.deps, await taskNow(w), await workspaceNow(w))).toBe(true);
    const operation = (await rePreparations(w)).at(-1)!;
    const transact = w.h.store.transact.bind(w.h.store);
    let broken = true;
    (w.h.store as { transact: unknown }).transact = async (items: Array<{ kind: string; key?: { pk: string; sk: string } }>) => {
      if (broken && items.some((item) => item.kind === "update" && item.key?.pk === taskKey(TASK_ID).pk && item.key.sk === taskKey(TASK_ID).sk)) { broken = false; throw new Error("store down"); }
      return (transact as (value: unknown) => unknown)(items);
    };
    await fail(w, operation).catch(() => undefined);
    expect(broken, "the write of the workflow failed once").toBe(false);
    expect(await inARow(w), "counted before it").toBe(1);
    expect((await taskNow(w)).workflow).toMatchObject({ state: "READY" });
    expect((await taskNow(w)).workflow?.branchSync).toBeDefined();
    await fail(w, operation);
    expect((await taskNow(w)).workflow).toMatchObject({ state: "WAITING" });
    expect(await inARow(w), "the same failure, counted once").toBe(1);
  });

  it("a count an older broker's success left behind (it does not remove it) is voided: a later failure counts from one", async () => {
    const w = await releasedTask();
    await dueAndFailed(w, "behind", 0);
    await dueAndFailed(w, "behind", 5);
    await dueAndFailed(w, "behind", 10);
    const left = (await workspaceNow(w)).rePrepareFailures!;
    expect(left.count).toBe(3);
    // The next preparation made again succeeds; the older broker that records it leaves `rePrepareFailures` as it was.
    w.h.clock.advance(20 * 60);
    const { feedbackReview: _card, ...waiting } = (await taskNow(w)).workflow!;
    void _card;
    const due = startWorkflowBranchSync(waiting, { repositoryId: "app", number: 1, reason: "behind", now: new Date(w.h.clock.now).toISOString() });
    await w.h.store.update({ key: taskKey(TASK_ID), ops: [change.set("workflow", JSON.parse(JSON.stringify(due)) as JsonValue)] });
    await w.h.store.update({ key: workspaceKey(ORG, w.task.workspaceId), ops: [change.set("status", "READY"), change.remove("rePrepareFailedRevision")] });
    expect(await startRePrepare(w.h.deps, await taskNow(w), await workspaceNow(w))).toBe(true);
    const succeeding = (await rePreparations(w)).at(-1)!;
    await recordOperationResult(w.h.deps, { workspaceId: w.task.workspaceId, operationId: succeeding.id, fence: succeeding.fence, status: "SUCCEEDED", outcome: prepared as never });
    expect((await workspaceNow(w)).rePrepareFailures, "the new code removes it itself").toBeUndefined();
    const running = (await taskNow(w)).workflow!;
    if (running.branchSync !== undefined) await w.h.store.update({ key: taskKey(TASK_ID), ops: [change.set("workflow", JSON.parse(JSON.stringify(endWorkflowBranchSync(running, new Date(w.h.clock.now).toISOString()))) as JsonValue)] });
    await w.h.store.update({ key: workspaceKey(ORG, w.task.workspaceId), ops: [change.set("rePrepareFailures", left), change.set("volumeReleasedAt", new Date(w.h.clock.now).toISOString())] });
    await dueAndFailed(w, "behind", 5);
    expect(await inARow(w), "counted from one, not four").toBe(1);
  });

  it("the count is written only while the workspace still shows this failure: a failure of an older hold, or a workspace that is not failed, writes nothing and counts for nothing", async () => {
    const w = await releasedTask();
    await dueAndFailed(w, "behind", 0);
    const workspace = await workspaceNow(w);
    const failed = (await rePreparations(w)).at(-1)!;
    const before = workspace.rePrepareFailures;
    expect(await countRePrepareFailure(w.h.deps, workspace, before!.headSha, { id: "another-run", fence: failed.fence - 1 }, PREPARATION_FAILURES_MAX), "an older hold").toBeUndefined();
    await w.h.store.update({ key: workspaceKey(ORG, w.task.workspaceId), ops: [change.set("status", "READY")] });
    expect(await countRePrepareFailure(w.h.deps, workspace, before!.headSha, { id: "another-run", fence: failed.fence }, PREPARATION_FAILURES_MAX), "not failed any more").toBeUndefined();
    expect((await workspaceNow(w)).rePrepareFailures).toEqual(before);
  });

  it("a count that could not be written because the workspace moved on ends nothing: the merge stays as it was and the result sent again counts it", async () => {
    const w = await releasedTask();
    const { feedbackReview: _card, ...waiting } = (await taskNow(w)).workflow!;
    void _card;
    const due = startWorkflowBranchSync(waiting, { repositoryId: "app", number: 1, reason: "behind", now: new Date(w.h.clock.now).toISOString() });
    await w.h.store.update({ key: taskKey(TASK_ID), ops: [change.set("workflow", JSON.parse(JSON.stringify(due)) as JsonValue)] });
    expect(await startRePrepare(w.h.deps, await taskNow(w), await workspaceNow(w))).toBe(true);
    const operation = (await rePreparations(w)).at(-1)!;
    const update = w.h.store.update.bind(w.h.store);
    let refusing = true;
    (w.h.store as { update: unknown }).update = async (input: { ops: unknown[] }) => (refusing && JSON.stringify(input.ops).includes("rePrepareFailures") ? { applied: false } : (update as (value: unknown) => unknown)(input));
    await fail(w, operation);
    expect((await taskNow(w)).workflow, "the merge is left as it was").toMatchObject({ state: "READY" });
    expect((await taskNow(w)).workflow?.branchSync).toBeDefined();
    expect(await inARow(w)).toBeUndefined();
    refusing = false;
    await fail(w, operation);
    expect((await taskNow(w)).workflow).toMatchObject({ state: "WAITING", syncFailures: { count: 0 } });
    expect(await inARow(w)).toBe(1);
  });

  it("a run that waits in line only counts as waiting while it is still accepted: a run that is on its machine (or ended) and an overdue row is blocked as before", async () => {
    const { w, operation } = await waitingForPlace();
    await w.h.store.update({ key: { pk: operation.pk, sk: operation.sk }, ops: [change.set("status", "RUNNING")] });
    for (let step = 0; step < 5; step += 1) { w.h.clock.advance(15 * 60); await runDueDispatches(w.h.deps); }
    expect((await taskNow(w)).workflow).toMatchObject({ state: "BLOCKED" });
  });

  it("a failure counted once: the result of the same failed preparation sent again, or the sweep after it, does not count it again; a count that is lost only means more tries", async () => {
    const w = await releasedTask();
    await dueAndFailed(w, "behind", 0);
    const failed = (await rePreparations(w)).at(-1)!;
    await fail(w, failed);
    await runDueDispatches(w.h.deps);
    expect(await inARow(w)).toBe(1);
    // The record is gone (or written by something that does not know it): the next failure counts from one.
    await w.h.store.update({ key: workspaceKey(ORG, w.task.workspaceId), ops: [change.remove("rePrepareFailures")] });
    const after = await dueAndFailed(w, "behind", 5);
    expect(await inARow(w)).toBe(1);
    expect(after).toMatchObject({ state: "WAITING", syncFailures: { count: 0 } });
  });

  it("a conflict round's merge whose preparation keeps failing blocks with the same words at the stop", async () => {
    const w = await releasedTask();
    const items = vi.fn(() => []);
    (w.h.deps as { milestones?: unknown }).milestones = { items, deliver: async () => undefined };
    let after = await dueAndFailed(w, "conflict", 0);
    for (let attempt = 2; attempt <= PREPARATION_FAILURES_MAX; attempt += 1) after = await dueAndFailed(w, "conflict", 5 * 2 ** (attempt - 2));
    expect(items, "told once, at the stop").toHaveBeenCalledTimes(1);
    expect(items.mock.calls[0]).toMatchObject([{ kind: "stuck", text: branchSyncGiveUpMessage("other") }, after.revision]);
    expect(after).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "BLOCKED", blockReason: branchSyncGiveUpMessage("other"), syncFailures: { count: SYNC_FAILURES_MAX } });
  });
});

describe("the prepare watch does not count the time a preparation made again waits in the person's line for a place (S1)", () => {
  const minutes = (w: { h: { clock: { advance: (seconds: number) => void } } }, count: number): void => w.h.clock.advance(count * 60);

  it("a run still waiting in line after 51 minutes is not failed, and not blocked", async () => {
    const { w } = await waitingForPlace();
    minutes(w, 51);
    await sweepPreparations(w.h.deps, {});
    expect(await workspaceNow(w)).not.toMatchObject({ status: "PREPARATION_FAILED" });
    expect((await taskNow(w)).workflow).toMatchObject({ state: "READY" });
  });

  it("its 50 minutes start at the grant: running for 20 minutes after waiting 40 is not failed, running for 55 minutes is", async () => {
    const { w, operation } = await waitingForPlace();
    minutes(w, 40);
    await sweepPreparations(w.h.deps, {});
    expect(await workspaceNow(w)).not.toMatchObject({ status: "PREPARATION_FAILED" });
    // A place is given back: the head of the line is granted, and the run goes on to its machine.
    await w.h.store.update({ key: MEMBER_KEY(w), ops: [change.add("count", -50)] });
    await w.h.deps.afterPlaceFreed?.(w.task.charge);
    await driveRounds(w, async () => (await countOf(w)) === 1);
    expect(await countOf(w), "the grant took the place").toBe(1);
    minutes(w, 20);
    await sweepPreparations(w.h.deps, {});
    expect(await workspaceNow(w), "60 minutes since it began, 20 since the grant").not.toMatchObject({ status: "PREPARATION_FAILED" });
    expect((await rePreparations(w)).find((candidate) => candidate.id === operation.id)?.status).not.toBe("FAILED");
    minutes(w, 35);
    await sweepPreparations(w.h.deps, {});
    expect(await workspaceNow(w), "55 minutes since the grant: a stalled preparation ends").toMatchObject({ status: "PREPARATION_FAILED" });
    expect((await taskNow(w)).workflow).toMatchObject({ state: "BLOCKED", blockReason: REPREPARE_FAILED_TASK });
  });

  /** A place is given back to the person and the line moves: the head of the line is granted and its run goes on to its machine. */
  async function placeFrees(w: ReviewedFeedbackWorld, until: () => Promise<boolean>): Promise<void> {
    await w.h.store.update({ key: MEMBER_KEY(w), ops: [change.add("count", -50)] });
    await w.h.deps.afterPlaceFreed?.(w.task.charge);
    await driveRounds(w, until);
  }
  const onMachine = async (w: ReviewedFeedbackWorld, id: string): Promise<boolean> => ["DISPATCHING", "RUNNING", "SUCCEEDED"].includes((await rePreparations(w)).find((candidate) => candidate.id === id)?.status ?? "");
  const live = async (w: ReviewedFeedbackWorld): Promise<OperationRecord[]> => (await rePreparations(w)).filter((candidate) => !["SUCCEEDED", "FAILED", "CANCELLED", "INTERRUPTED"].includes(candidate.status));

  it("B1: 75 minutes in the person's line do not block the task (the step's row waits), and when a place frees the run starts on a machine", async () => {
    const { w, operation } = await waitingForPlace();
    const readyRevision = (await taskNow(w)).workflow!.revision;
    for (let step = 0; step < 5; step += 1) { minutes(w, 15); await runDueDispatches(w.h.deps); await sweepPreparations(w.h.deps, {}); }
    expect((await taskNow(w)).workflow, "75 minutes in line").toMatchObject({ state: "READY", revision: readyRevision });
    expect((await taskNow(w)).placeWaiting?.operationId, "still waiting for a place, which the page says").toBe(operation.id);
    expect(await workspaceNow(w)).not.toMatchObject({ status: "PREPARATION_FAILED" });
    await placeFrees(w, async () => await onMachine(w, operation.id));
    expect(await countOf(w), "the grant took the place").toBe(1);
    expect(await onMachine(w, operation.id), "a machine started").toBe(true);
    expect((await taskNow(w)).placeWaiting).toBeUndefined();
  });

  it("B1: a task blocked for another reason when the place frees leaves nothing live: the run ends as failed, and Retry prepares again and starts a machine", async () => {
    const { w, operation } = await waitingForPlace();
    const readyRevision = (await taskNow(w)).workflow!.revision;
    minutes(w, 10);
    await blockTaskWorkflow(w.h.deps, TASK_ID, readyRevision, "Rovara could not start the next step because of something else.");
    expect((await taskNow(w)).workflow).toMatchObject({ state: "BLOCKED" });
    await placeFrees(w, async () => (await listQueue(w.h.deps, w.task.developerId, 5)).length === 0);
    expect((await listQueue(w.h.deps, w.task.developerId, 5)).length, "the entry left the line").toBe(0);
    expect((await taskNow(w)).placeWaiting).toBeUndefined();
    expect(await live(w), "nothing is left live with nobody to send it").toEqual([]);
    expect((await rePreparations(w)).find((candidate) => candidate.id === operation.id)?.status).toBe("FAILED");
    expect(await workspaceNow(w)).toMatchObject({ status: "PREPARATION_FAILED", activeOperationId: null });
    expect(await countOf(w), "no place is held for a task that waits on a person").toBe(0);
    await retryBlockedStep(w.h.deps, TASK_ID);
    const again = (await rePreparations(w)).find((candidate) => candidate.id !== operation.id);
    expect(again, "Retry prepares again").toBeDefined();
    await driveRounds(w, async () => await onMachine(w, again!.id));
    expect(await onMachine(w, again!.id), "and a machine starts").toBe(true);
  });

  it.each(["run no longer named by the task", "workflow ended"] as const)("B1: every other way the line drops an entry ends its run as failed (%s)", async (how) => {
    const { w, operation } = await waitingForPlace();
    if (how === "run no longer named by the task") await w.h.store.update({ key: taskKey(TASK_ID), ops: [change.remove("placeWaiting")] });
    else {
      const current = (await taskNow(w)).workflow!;
      await w.h.store.update({ key: taskKey(TASK_ID), ops: [change.set("workflow", JSON.parse(JSON.stringify({ ...current, stage: "CLOSED", state: "COMPLETE", revision: current.revision + 1 })) as JsonValue)] });
    }
    await placeFrees(w, async () => (await listQueue(w.h.deps, w.task.developerId, 5)).length === 0);
    expect((await listQueue(w.h.deps, w.task.developerId, 5)).length).toBe(0);
    expect(await live(w)).toEqual([]);
    expect((await rePreparations(w)).find((candidate) => candidate.id === operation.id)?.status).toBe("FAILED");
  });

  it("B1: a close, or a person's Stop, while the run waits in line leaves nothing live and nothing in the line", async () => {
    for (const how of ["close", "stop"] as const) {
      const { w, operation } = await waitingForPlace();
      if (how === "close") await closeTask(w.h.deps, w.h.owner, TASK_ID);
      else await cancelTask(w.h.deps, TASK_ID);
      await placeFrees(w, async () => (await listQueue(w.h.deps, w.task.developerId, 5)).length === 0);
      expect((await listQueue(w.h.deps, w.task.developerId, 5)).length, how).toBe(0);
      expect(await live(w), how).toEqual([]);
      expect(["INTERRUPTED", "CANCELLED", "FAILED"], how).toContain((await rePreparations(w)).find((candidate) => candidate.id === operation.id)?.status);
      expect((await workspaceNow(w)).activeOperationId, how).toBeNull();
    }
  });
});

describe("one more try of a merge of the base is only for a give-up (oneMoreSyncTry)", () => {
  it("a quiet give-up (count at the stop) and the blocked give-up in its own words are let go; a count below the stop, another block, or a merge under way is not", async () => {
    const w = await releasedTask();
    const { feedbackReview: _card, ...base } = (await taskNow(w)).workflow!;
    void _card;
    const head = "a".repeat(40);
    const at = new Date(w.h.clock.now).toISOString();
    const waiting = (count: number) => WorkflowSnapshotSchema.parse({ ...base, syncFailures: { headSha: head, count } });
    expect(oneMoreSyncTry(waiting(SYNC_FAILURES_MAX), at)).toMatchObject({ state: "WAITING", syncFailures: { headSha: head, count: SYNC_FAILURES_MAX - 1 } });
    expect(oneMoreSyncTry(waiting(SYNC_FAILURES_MAX - 1), at), "not at the stop").toBeUndefined();
    const gaveUp = blockWorkflowBranchSync(waiting(SYNC_FAILURES_MAX), { reason: branchSyncGiveUpMessage("other"), now: at });
    expect(oneMoreSyncTry(gaveUp, at), "blocked in the give-up's words").toMatchObject({ state: "WAITING" });
    expect(oneMoreSyncTry(gaveUp, at)).not.toHaveProperty("blockReason");
    const otherBlock = WorkflowSnapshotSchema.parse({ ...waiting(SYNC_FAILURES_MAX), state: "BLOCKED", blockReason: "Something else stopped this task." });
    expect(oneMoreSyncTry(otherBlock, at), "blocked for another reason").toBeUndefined();
    expect(oneMoreSyncTry(startWorkflowBranchSync(waiting(SYNC_FAILURES_MAX), { repositoryId: "app", number: 1, reason: "behind", now: at }), at), "a merge is under way").toBeUndefined();
    expect(oneMoreSyncTry(base, at), "no failures recorded").toBeUndefined();
  });
});

// OP-FIX 1227: a preparation made again (re-prepare.ts) for a task whose pull request is open must never end the task, and must never leave it standing with nothing to press.
// Driven through the real path: the owner approves a feedback fix (`decidePrFeedback`), the step starts (`startImplementation`), its workspace is prepared again, the dispatcher takes the place back and hands the job over, and the
// worker's FAILED result is recorded (`recordOperationResult`). What a person is then shown, what Retry does, how many places are held, and whether Merge still works are read from the stored records.
import { describe, expect, it, vi } from "vitest";
import { MERGE_NOT_READY_MESSAGES as M, SYNC_FAILURES_MAX, branchSyncGiveUpMessage, change, startWorkflowBranchSync, startWorkflowFix, type JsonValue } from "@agentx/contracts";
import { type ReviewedFeedbackWorld } from "../support/pr-feedback-world.js";
import { ORG, TASK_ID } from "../support/merge-world.js";
import { decidePrFeedback, retryPrFeedback } from "../../packages/broker/src/core/pr-feedback/decide.js";
import { prepareMerge } from "../../packages/broker/src/core/merge/merge.js";
import { buildOperation } from "../../packages/broker/src/core/task-flow/accept.js";
import { chargeMarkerKey, taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { parkedRowKey } from "../../packages/broker/src/core/task-flow/parked-volumes.js";
import { REPREPARE_FAILED_TASK, startRePrepare } from "../../packages/broker/src/core/task-flow/re-prepare.js";
import { recordOperationResult } from "../../packages/broker/src/core/task-flow/results.js";
import { retryBlockedStep } from "../../packages/broker/src/core/task-flow/retry.js";
import { syncParkedPlaces } from "../../packages/broker/src/core/task-flow/parked-places.js";
import { type OperationRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { newRequestId } from "../support/task-flow-harness.js";
import { MEMBER_KEY, ORG_KEY, approvedAndPreparing, countOf, fail, orgCountOf, prepared, rePreparations, releasedTask, taskNow, workspaceNow } from "../support/re-prepare-world.js";
import { startPrFeedbackReview } from "../../packages/broker/src/core/pr-feedback/review.js";
import { PR_FEEDBACK_REVIEW_DEADLINE_MS, recoverPrFeedback } from "../../packages/broker/src/core/pr-feedback/recovery.js";
import { collectPrFeedback } from "../../packages/broker/src/core/pr-feedback/collect.js";
import { dispatchRowKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { runDueDispatches } from "../../packages/broker/src/core/task-flow/stage-machine.js";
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
  it("ends as every merge that cannot run does: the task waits for the merge again as it did (nothing blocked, nothing to Retry), the place is given back once, and the failure is counted as a failed merge on that head", async () => {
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
    expect(after.workflow).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "WAITING", revision: due.revision + 1, syncFailures: { count: 1 } });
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

describe("a merge of the base branch whose preparation keeps failing gives up in the merge's own words (S3)", () => {
  it.each(["behind", "conflict"] as const)(`counts each failed preparation of a merge (%s) as a failed merge on the head: at ${String(SYNC_FAILURES_MAX)} the task gives up as a merge that did not go through does`, async (reason) => {
    const w = await releasedTask();
    const { feedbackReview: _card, ...waiting } = (await taskNow(w)).workflow!;
    void _card;
    let workflow = waiting;
    const items = vi.fn(() => []);
    (w.h.deps as { milestones?: unknown }).milestones = { items, deliver: async () => undefined };
    const failures: Array<{ count: number; transient?: number }> = [];
    for (let attempt = 1; attempt <= SYNC_FAILURES_MAX; attempt += 1) {
      const due = startWorkflowBranchSync(workflow, { repositoryId: "app", number: 1, reason, now: new Date(w.clock.ms).toISOString() });
      await w.h.store.update({ key: taskKey(TASK_ID), ops: [change.set("workflow", JSON.parse(JSON.stringify(due)) as JsonValue)] });
      const workspace = await workspaceNow(w);
      if (workspace.status === "PREPARATION_FAILED") await w.h.store.update({ key: workspaceKey(ORG, workspace.id), ops: [change.set("status", "READY"), change.remove("rePrepareFailedRevision")] });
      expect(await startRePrepare(w.h.deps, await taskNow(w), await workspaceNow(w))).toBe(true);
      await fail(w, (await rePreparations(w)).at(-1)!);
      workflow = (await taskNow(w)).workflow!;
      failures.push((workflow as { syncFailures?: { count: number; transient?: number } }).syncFailures!);
      w.h.clock.advance(60);
    }
    expect(failures.map((entry) => entry.count)).toEqual(Array.from({ length: SYNC_FAILURES_MAX }, (_, index) => index + 1));
    const given = (await taskNow(w)).workflow!;
    // A merge that was only to bring the branch up to date gives up quietly and the task keeps waiting; a conflict round's merge waits for a person, as it does where the merge itself fails.
    expect(given).toMatchObject(reason === "conflict" ? { stage: "WAIT_FOR_MERGE", state: "BLOCKED", blockReason: branchSyncGiveUpMessage("other") } : { stage: "WAIT_FOR_MERGE", state: "WAITING" });
    expect(given).toMatchObject({ syncFailures: { count: SYNC_FAILURES_MAX } });
    expect(given).not.toHaveProperty("branchSync");
    // The give-up is said once, in the merge's own words, for the pull request (the first failure said nothing).
    expect(items).toHaveBeenCalledTimes(1);
    expect(items.mock.calls[0]).toMatchObject([{ kind: "stuck", text: branchSyncGiveUpMessage("other"), pullRequests: [{ repository: "app", number: 1 }] }, given.revision]);
    // Nothing starts another merge for this head: a person's Update now does (the existing press).
    expect((await taskNow(w)).workflow!.syncFailures).toMatchObject({ count: SYNC_FAILURES_MAX });
  });
});

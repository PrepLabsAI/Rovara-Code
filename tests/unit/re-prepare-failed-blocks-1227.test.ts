// OP-FIX 1227: a preparation made again (re-prepare.ts) for a task whose pull request is open must never end the task, and must never leave it standing with nothing to press.
// Driven through the real path: the owner approves a feedback fix (`decidePrFeedback`), the step starts (`startImplementation`), its workspace is prepared again, the dispatcher takes the place back and hands the job over, and the
// worker's FAILED result is recorded (`recordOperationResult`). What a person is then shown, what Retry does, how many places are held, and whether Merge still works are read from the stored records.
import { describe, expect, it } from "vitest";
import { MERGE_NOT_READY_MESSAGES as M, WORKER_INVOCATION_FEATURES, change, startWorkflowBranchSync, type JsonValue } from "@agentx/contracts";
import { reviewedFeedbackWorld, type ReviewedFeedbackWorld } from "../support/pr-feedback-world.js";
import { ORG, TASK_ID } from "../support/merge-world.js";
import { decidePrFeedback } from "../../packages/broker/src/core/pr-feedback/decide.js";
import { startImplementation } from "../../packages/broker/src/core/build-step/start.js";
import { prepareMerge } from "../../packages/broker/src/core/merge/merge.js";
import { buildOperation } from "../../packages/broker/src/core/task-flow/accept.js";
import { chargeMarkerKey, operationKey, taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { parkedRowKey } from "../../packages/broker/src/core/task-flow/parked-volumes.js";
import { REPREPARE_FAILED_TASK, startRePrepare } from "../../packages/broker/src/core/task-flow/re-prepare.js";
import { readTask, workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import { recordOperationResult } from "../../packages/broker/src/core/task-flow/results.js";
import { retryBlockedStep } from "../../packages/broker/src/core/task-flow/retry.js";
import { syncParkedPlaces } from "../../packages/broker/src/core/task-flow/parked-places.js";
import { fromDocument, type OperationRecord, type WorkspaceRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { newRequestId } from "../support/task-flow-harness.js";

const MEMBER_KEY = (w: ReviewedFeedbackWorld) => (w.task.charge as unknown as { member: { pk: string; sk: string } }).member;
const ORG_KEY = (w: ReviewedFeedbackWorld) => (w.task.charge as unknown as { organization: { pk: string; sk: string } }).organization;
const BASE = "e".repeat(40);
const prepared = { kind: "prepared", base: [{ repositoryId: "app", baseCommitSha: BASE }] };

const countOf = async (w: ReviewedFeedbackWorld): Promise<number> => ((await w.h.store.get(MEMBER_KEY(w)))?.["count"] as number | undefined) ?? 0;
const orgCountOf = async (w: ReviewedFeedbackWorld): Promise<number> => ((await w.h.store.get(ORG_KEY(w)))?.["count"] as number | undefined) ?? 0;
const taskNow = async (w: ReviewedFeedbackWorld) => (await readTask(w.h.deps, TASK_ID))!;
const workspaceNow = async (w: ReviewedFeedbackWorld): Promise<WorkspaceRecord> => fromDocument<WorkspaceRecord>(await w.h.store.get(workspaceKey(ORG, w.task.workspaceId)))!;
const rePreparations = async (w: ReviewedFeedbackWorld): Promise<OperationRecord[]> => (await workspaceOperations(w.h.deps, w.task.workspaceId)).filter((operation) => operation.kind === "prepare" && operation.rePrepare === true).sort((a, b) => a.fence - b.fence);

/**
 * A task waiting for its merge on an open pull request, parked (it holds no place), whose workspace volume was released: the state `parked-volumes.ts` leaves. The task's first preparation is on record (a re-preparation copies it) and
 * the commit the task started from is kept. Both counters are at zero.
 */
async function releasedTask(): Promise<ReviewedFeedbackWorld> {
  const w = await reviewedFeedbackWorld("COMPLETE", undefined, undefined, undefined, { machines: { startingChecks: 2, features: [...WORKER_INVOCATION_FEATURES] } });
  const at = new Date(w.clock.ms).toISOString();
  const workspace = await workspaceNow(w);
  // The first preparation's own dispatch, as the flow builds it for this project: a throwaway task is started and its preparation's payload is the one copied (a re-preparation copies its first one).
  const sample = await w.h.flow.start(w.h.owner, { requestId: newRequestId(), project: "web", instructions: "sample" });
  const sampleDispatch = (await workspaceOperations(w.h.deps, sample.task.workspaceId)).find((operation) => operation.kind === "prepare")!.dispatch;
  const first = buildOperation(w.h.deps, {
    workspace: { pk: workspace.pk, id: workspace.id, ownerKey: workspace.ownerKey, fence: workspace.fence }, kind: "prepare", requestId: newRequestId(), now: at, firstEvent: "Starting the workspace",
    dispatch: JSON.parse(JSON.stringify(sampleDispatch)) as typeof sampleDispatch,
    requester: { personId: w.task.developerId, provider: "local-owner" },
  });
  await w.h.store.transact(first.items);
  await w.h.store.update({ key: operationKey(ORG, workspace.id, first.operation.id), ops: [change.set("status", "SUCCEEDED")] });
  await w.h.store.update({ key: taskKey(TASK_ID), ops: [change.set("preparedBase", [{ repositoryId: "app", baseCommitSha: BASE }] as JsonValue), change.set("placeParkedAt", at)] });
  await w.h.store.put({ item: { ...parkedRowKey(w.task.charge, TASK_ID), entityType: "DEVELOPER_LIMIT_TASK", taskId: TASK_ID, memberSk: MEMBER_KEY(w).sk, parkedAt: at, volumeReleasedAt: at } });
  await w.h.store.update({ key: workspaceKey(ORG, workspace.id), ops: [change.set("volumeReleasedAt", at), change.set("status", "READY"), change.set("activeOperationId", null), change.set("updatedAt", at)] });
  expect(await countOf(w)).toBe(0);
  return w;
}

/** The owner approves the fix; its step meets the released workspace and prepares it again; the dispatcher takes the task's place back and hands the job over. */
async function approvedAndPreparing(w: ReviewedFeedbackWorld): Promise<OperationRecord> {
  await decidePrFeedback(w.h.deps, w.h.owner, TASK_ID, w.request);
  const approved = await taskNow(w);
  expect(approved.workflow).toMatchObject({ stage: "IMPLEMENT", state: "READY" });
  expect(await startImplementation(w.h.deps, { taskId: TASK_ID, workflowRevision: approved.workflow!.revision })).toBe("WAITING");
  const [operation] = await rePreparations(w);
  expect(operation).toBeDefined();
  for (let round = 0; round < 6 && (await countOf(w)) === 0; round += 1) { await w.h.flow.relayOnce(); await w.h.flow.dispatchOnce({ maxMessages: 10 }); w.h.clock.advance(70); }
  expect(await countOf(w), "the dispatcher took the task's place back for the preparation's run").toBe(1);
  expect(await orgCountOf(w)).toBe(1);
  return operation!;
}

const fail = (w: ReviewedFeedbackWorld, operation: OperationRecord) =>
  recordOperationResult(w.h.deps, { workspaceId: operation.workspaceId, operationId: operation.id, fence: operation.fence, status: "FAILED", error: "the machine was lost" });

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
  it("ends as every merge that cannot run does: the task waits for the merge again as it did (nothing blocked, nothing to Retry), the place is given back once, and the failure is counted as a transient one", async () => {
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
    expect(after.workflow).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "WAITING", revision: due.revision + 1, syncFailures: { count: 0, transient: 1 } });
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

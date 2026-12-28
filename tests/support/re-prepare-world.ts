// The world of OP-FIX 1227's tests: a task waiting for its merge on an open pull request, parked, whose workspace volume was released, and the reads of what its preparation made again did to it (records, counters).
import { expect } from "vitest";
import { WORKER_INVOCATION_FEATURES, change, type JsonValue } from "@agentx/contracts";
import { reviewedFeedbackWorld, type ReviewedFeedbackWorld } from "./pr-feedback-world.js";
import { ORG, TASK_ID } from "./merge-world.js";
import { decidePrFeedback } from "../../packages/broker/src/core/pr-feedback/decide.js";
import { startImplementation } from "../../packages/broker/src/core/build-step/start.js";
import { buildOperation } from "../../packages/broker/src/core/task-flow/accept.js";
import { operationKey, taskKey, workspaceKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { parkedRowKey } from "../../packages/broker/src/core/task-flow/parked-volumes.js";
import { readTask, workspaceOperations } from "../../packages/broker/src/core/task-flow/reads.js";
import { recordOperationResult } from "../../packages/broker/src/core/task-flow/results.js";
import { fromDocument, type OperationRecord, type WorkspaceRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { newRequestId } from "./task-flow-harness.js";

/** What the reads need of a world: the harness and the task. */
export type TaskWorld = Pick<ReviewedFeedbackWorld, "h" | "task">;
/** What making a task released needs of a world: those, and its clock. */
export type ReleasableWorld = TaskWorld & Pick<ReviewedFeedbackWorld, "clock">;

export const MEMBER_KEY = (w: TaskWorld) => (w.task.charge as unknown as { member: { pk: string; sk: string } }).member;
export const ORG_KEY = (w: TaskWorld) => (w.task.charge as unknown as { organization: { pk: string; sk: string } }).organization;
export const BASE = "e".repeat(40);
export const prepared = { kind: "prepared", base: [{ repositoryId: "app", baseCommitSha: BASE }] };

export const countOf = async (w: TaskWorld): Promise<number> => ((await w.h.store.get(MEMBER_KEY(w)))?.["count"] as number | undefined) ?? 0;
export const orgCountOf = async (w: TaskWorld): Promise<number> => ((await w.h.store.get(ORG_KEY(w)))?.["count"] as number | undefined) ?? 0;
export const taskNow = async (w: TaskWorld) => (await readTask(w.h.deps, TASK_ID))!;
export const workspaceNow = async (w: TaskWorld): Promise<WorkspaceRecord> => fromDocument<WorkspaceRecord>(await w.h.store.get(workspaceKey(ORG, w.task.workspaceId)))!;
export const rePreparations = async (w: TaskWorld): Promise<OperationRecord[]> => (await workspaceOperations(w.h.deps, w.task.workspaceId)).filter((operation) => operation.kind === "prepare" && operation.rePrepare === true).sort((a, b) => a.fence - b.fence);

/**
 * A task waiting for its merge on an open pull request, parked (it holds no place), whose workspace volume was released: the state `parked-volumes.ts` leaves. The task's first preparation is on record (a re-preparation copies it) and
 * the commit the task started from is kept. Both counters are at zero.
 */
export async function releasedTask(): Promise<ReviewedFeedbackWorld>;
export async function releasedTask<W extends ReleasableWorld>(given: W): Promise<W>;
export async function releasedTask(given?: ReleasableWorld): Promise<ReleasableWorld> {
  const w: ReleasableWorld = given ?? await reviewedFeedbackWorld("COMPLETE", undefined, undefined, undefined, { machines: { startingChecks: 2, features: [...WORKER_INVOCATION_FEATURES] } });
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
export async function approvedAndPreparing(w: ReviewedFeedbackWorld): Promise<OperationRecord> {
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

export const fail = (w: TaskWorld, operation: OperationRecord) =>
  recordOperationResult(w.h.deps, { workspaceId: operation.workspaceId, operationId: operation.id, fence: operation.fence, status: "FAILED", error: "the machine was lost" });


import { change, when, type TransactItem } from "@agentx/contracts";
import type { TaskFlowDeps } from "./deps.js";
import type { OperationRecord } from "./records.js";
import { prepareWatchKey } from "./prepare-watch.js";
import { releaseAdmission } from "./admission.js";
import { releaseItems } from "./limits.js";
import { chargeMarkerKey, taskKey } from "./keys.js";
import { readTask } from "./reads.js";
import { workspaceKeys } from "./workspace-location.js";
import { installStopKeepsTask, rePreparationKeepsTask, stoppedFirstPreparation } from "./install-phase.js";
import { iso } from "./support.js";

/** The failed preparation's pending prompt and workspace slot end in its result's own transaction. */
export async function preparationResultItems(deps: TaskFlowDeps, operation: OperationRecord, status: string): Promise<TransactItem[]> {
  if (operation.kind !== "prepare") return [];
  const items: TransactItem[] = [{ kind: "delete", key: prepareWatchKey(deps.companyId, operation.createdAt, operation.workspaceId) }];
  if (status === "SUCCEEDED" || installStopKeepsTask(operation, status) || rePreparationKeepsTask(operation)) return items;
  const location = await workspaceKeys(deps, operation.workspaceId);
  const pointer = await deps.store.get(location.taskPointerKey());
  if (typeof pointer?.["taskId"] !== "string") return items;
  items.push({ kind: "update", key: location.taskPointerKey(), ops: [change.remove("pendingPrompt"), change.remove("pendingWorkflowMode")], condition: when.eq("taskId", pointer["taskId"]) });
  const task = await readTask(deps, pointer["taskId"]);
  if (stoppedFirstPreparation(operation, status, task)) return items;
  if (task !== undefined && await deps.store.get(chargeMarkerKey(task.charge, task.taskId)) !== undefined) {
    items.push(...releaseItems(task.charge, task.taskId));
    items.push({ kind: "update", key: taskKey(task.taskId), ops: [change.set("releasedAt", iso(deps))], condition: when.eq("workspaceId", operation.workspaceId) });
  }
  return items;
}

/** Failed setup never used its task-start allowance; give it back through the same seam as close. */
export async function releasePreparationAdmission(deps: TaskFlowDeps, operation: OperationRecord): Promise<void> {
  if (operation.kind !== "prepare" || operation.status === "SUCCEEDED" || installStopKeepsTask(operation, operation.status) || rePreparationKeepsTask(operation)) return;
  const pointer = await deps.store.get((await workspaceKeys(deps, operation.workspaceId)).taskPointerKey());
  if (typeof pointer?.["taskId"] !== "string") return;
  const task = await readTask(deps, pointer["taskId"]);
  if (task?.companyId !== deps.companyId || task.workspaceId !== operation.workspaceId || stoppedFirstPreparation(operation, operation.status, task)) return;
  await releaseAdmission(deps, task.admissionReservationId);
  // The failed preparation gave the task's place back in its result's transaction: the oldest task the person has waiting may take it.
  await deps.afterPlaceFreed?.(task.charge);
}

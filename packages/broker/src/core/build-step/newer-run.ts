// The end of a worker's run is delivered, or processed, again when its answer was lost or its worker came back after it was marked lost (`recordOperationResult` then runs the next move once more, at any later
// time). By then the owner's Retry may have started ANOTHER run for the same code, and the task stands at the very same stage, state and candidate as before: nothing the end of the earlier run says about the
// task is true of that one, and recording it (above all, stopping the task for it) would stop a healthy run. So the end of a publication, a fix's push or a merge of the base is left alone when a NEWER run of
// the same kind exists for the same pull request. This is narrower than the workspace's fence (`isCurrentRun`): other holds of the workspace (a preparation, an install phase, a feedback review) take the next
// fence too, and a genuine late end of the current run must still be recorded.
import type { TaskFlowDeps } from "../task-flow/deps.js";
import { workspaceOperations } from "../task-flow/reads.js";
import type { OperationRecord } from "../task-flow/records.js";

/** Whether two runs are for the same piece of work: a publication of the same repository for the same candidate, or a maintenance of the same pull request and action. */
function sameWork(left: OperationRecord, right: OperationRecord): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === "publish") return left.publication !== undefined && left.publication.repository === right.publication?.repository && left.publication.candidateDigest === right.publication.candidateDigest;
  return left.maintenance !== undefined && left.maintenance.repository === right.maintenance?.repository && left.maintenance.pullRequestNumber === right.maintenance.pullRequestNumber && left.maintenance.action === right.maintenance.action;
}

/**
 * Whether a run of the same work was started after `operation` (a higher fence of the one workspace, which only ever grows). The current run itself, a genuine repeat of its end and a late end of it are never
 * "older", so they are recorded. Read from the store each time it is asked: it is asked again after every re-read of the task, never once at the start.
 */
export async function hasNewerRun(deps: Pick<TaskFlowDeps, "store" | "companyId">, operation: OperationRecord): Promise<boolean> {
  return (await workspaceOperations(deps, operation.workspaceId)).some((other) => other.id !== operation.id && other.fence > operation.fence && sameWork(operation, other));
}

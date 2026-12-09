// A task that waits on a person always gives its open-task place back (`parked-places.ts`); there is no cap on how many may. What is bounded is what idle parked tasks keep: their workspace volumes. When a person has more than
// `PARKED_VOLUMES_MAX` parked tasks that still hold a volume, the OLDEST parked task whose work is all published (its pull request is open with everything pushed, or it has nothing to publish) has its machine and volume released, the
// same way a close releases them (`WorkerMachines.releaseVolume`: destroy the machine and its volume; the allowance held for the machine and its machine slot go back). The task stays open, parked and waiting; its workspace record says
// the volume was released (`volumeReleasedAt`), and the next step that runs on it prepares it again first (`re-prepare.ts`).
//
// Never lose work: a task with anything unpublished (code not yet on a pull request, a step that stopped part way, a pull request being changed) is never released. When no parked task is safe to release the task is parked anyway and the person's
// count of held volumes is logged once a day (`task_flow.parked_over_bound`); a place is never kept for it.
import { change, when, type StoredDocument } from "@agentx/contracts";
import { releaseAdmission } from "./admission.js";
import type { TaskFlowDeps } from "./deps.js";
import { chargeRowKey, chargeRowPages } from "./charge-rows.js";
import { taskKey, type WorkspaceCharge } from "./keys.js";
import { workflowEnded } from "./finished-slots.js";
import { firstPreparationOf } from "./re-prepare.js";
import { workspaceOperations } from "./reads.js";
import { fromDocument, type TaskRecord, type WorkspaceRecord } from "./records.js";
import { iso, log } from "./support.js";
import { personWaitOf } from "./waits-on-person.js";
import { locateWorkspace, workspaceKeys } from "./workspace-location.js";
import { releaseSlot } from "../machine-queue/queue.js";

/** The most parked tasks of one person that may still hold a workspace volume. Beyond it the oldest safe one is released. */
export const PARKED_VOLUMES_MAX = 25;
export const PARKED_PREFIX = "PARKED#";
/** The most parked tasks one pass looks at while it looks for one that is safe to release (the oldest first). */
const CANDIDATES_READ_MAX = 200;
const OVER_BOUND_ROW = "PARKED_OVER_BOUND";

export const parkedRowKey = (charge: WorkspaceCharge, taskId: string) => chargeRowKey(charge, `${PARKED_PREFIX}${taskId}`);

/** Why a parked task's volume may be released: its pull request is open and holds everything, or nothing was ever built. */
export type ReleaseReason = "work_published" | "nothing_to_publish";

type Workflow = NonNullable<TaskRecord["workflow"]>;
/** Where a workflow has produced no code: planning and understanding only read. */
const READ_ONLY_STAGES: ReadonlySet<string> = new Set(["UNDERSTAND", "PLAN", "PLAN_CRITIQUE", "PLAN_REVIEW"]);

/**
 * Whether the workflow's work is all published, read from what the workflow recorded. Undefined (not safe) for anything else: code that was built and has no open pull request holding exactly it, a fix or a merge of the base being made, a
 * pull request that is not open, a stop at any step that edits.
 */
export function releaseReasonOf(workflow: Workflow): ReleaseReason | undefined {
  const requests = workflow.pullRequests ?? [];
  if (READ_ONLY_STAGES.has(workflow.stage)) {
    const builtNothing = workflow.candidate === undefined && requests.length === 0 && workflow.verification === undefined && (workflow.reviews ?? []).length === 0 && workflow.fixSource === undefined && workflow.branchSync === undefined;
    return builtNothing ? "nothing_to_publish" : undefined;
  }
  if (workflow.stage !== "WAIT_FOR_MERGE" || workflow.state !== "WAITING" || workflow.candidate === undefined || workflow.fixSource !== undefined || workflow.branchSync !== undefined || requests.length === 0) return undefined;
  const digest = workflow.candidate.digest;
  return requests.every((pullRequest) => pullRequest.state === "OPEN" && pullRequest.headSha !== undefined && pullRequest.candidateDigest === digest) ? "work_published" : undefined;
}

/** A coding, publishing or maintaining run of the workspace: nothing but planning may have run on a workspace released as having nothing to publish. */
async function builtAnything(deps: TaskFlowDeps, workspaceId: string): Promise<boolean> {
  return (await workspaceOperations(deps, workspaceId)).some((operation) => operation.kind === "publish" || operation.kind === "maintain" || (operation.kind === "task" && operation.workflowMode !== undefined && !["UNDERSTAND", "PLAN", "PLAN_CRITIQUE"].includes(operation.workflowMode) && operation.workflowMode !== "REVIEW" && operation.workflowMode !== "FEEDBACK_REVIEW"));
}

/**
 * Releases the volume of one parked task. Safe to call again and from two places at once: a released task is left as it is, and the steps (the claim on the workspace record, the destroy, the forgetting of the machine) each hold only
 * once. False when the task is not parked and open, its workspace is busy, closing or already released, its work is not all published, the adapter cannot release a volume, or a step did not hold (a later pass tries again).
 */
export async function releaseParkedVolume(deps: TaskFlowDeps, task: TaskRecord): Promise<boolean> {
  const release = deps.machines.releaseVolume?.bind(deps.machines);
  const workflow = task.workflow;
  if (release === undefined || workflow === undefined || task.companyId !== deps.companyId || task.closedAt !== undefined || task.closeOperationId !== undefined || task.queued !== undefined || task.placeParkedAt === undefined || personWaitOf(workflow) === undefined) return false;
  const reason = releaseReasonOf(workflow);
  if (reason === undefined) return false;
  const workspace = fromDocument<WorkspaceRecord>((await locateWorkspace(deps, task.workspaceId))?.workspace);
  if (workspace === undefined || workspace.companyId !== deps.companyId || workspace.status !== "READY" || workspace.activeOperationId !== null) return false;
  // Released already: nothing is left to destroy.
  if (workspace.volumeReleasedAt !== undefined && workspace.machine === undefined) return false;
  // A workspace nothing can prepare again is never released: the step that waits for it would never run.
  if (await firstPreparationOf(deps, workspace.id) === undefined) return false;
  if (reason === "nothing_to_publish" && await builtAnything(deps, workspace.id)) return false;
  const location = await workspaceKeys(deps, workspace.id);
  const at = iso(deps);
  // 1. Claim it: written BEFORE the volume is destroyed, so a step that starts meanwhile prepares the workspace again and never reaches an empty volume. Only while the task is still parked at the revision it was judged at.
  if (workspace.volumeReleasedAt === undefined) {
    const claimed = await deps.store.transact([
      { kind: "check", key: taskKey(task.taskId), condition: when.and(when.eq("companyId", deps.companyId), when.notExists("closedAt"), when.notExists("closeOperationId"), when.exists("placeParkedAt"), when.eq(["workflow", "revision"], workflow.revision)) },
      { kind: "update", key: location.workspaceKey, ops: [change.set("volumeReleasedAt", at), change.set("updatedAt", at)], condition: when.and(when.eq("status", "READY"), when.eq("activeOperationId", null), when.eq("fence", workspace.fence), when.notExists("volumeReleasedAt")) },
    ]);
    if (!claimed.applied) return false;
  }
  // 2. Destroy the machine and its volume (idempotent). A fault leaves the claim: the next pass destroys it again.
  const machineId = workspace.machine?.machineId;
  if (machineId !== undefined) {
    try {
      await release(machineId);
    } catch (error) {
      log(deps, { event: "task_flow.parked_volume_release_failed", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" });
      return false;
    }
  }
  // 3. Forget the machine and say so on the parked row (so the person's count of held volumes goes down). Fenced on the workspace as it was claimed: a step that started since has its own machine to keep.
  const done = await deps.store.transact([
    { kind: "update", key: location.workspaceKey, ops: [change.remove("machine"), change.remove("machineReservationId"), change.set("updatedAt", at)], condition: when.and(when.exists("volumeReleasedAt"), when.eq("activeOperationId", null), when.eq("fence", workspace.fence), machineId === undefined ? when.notExists("machine") : when.eq(["machine", "machineId"], machineId)) },
    { kind: "update", key: parkedRowKey(task.charge, task.taskId), ops: [change.set("volumeReleasedAt", at)], condition: when.present() },
  ]);
  if (!done.applied) return false;
  // The allowance held for the machine and the machine slot go back, as when a close releases them.
  await releaseAdmission(deps, workspace.machineReservationId);
  await releaseSlot(deps, workspace.id).catch(() => false);
  log(deps, { event: "task_flow.parked_volume_released", taskId: task.taskId, reason });
  return true;
}

const parkedTaskOf = (document: StoredDocument | undefined): TaskRecord | undefined => fromDocument<TaskRecord>(document);

/** Says once a day, per person, that parked tasks hold more volumes than the bound and none was safe to release. One row per person keeps the day last said (no expiry kind is added; the row is rewritten, never piled up). */
async function logOverBound(deps: TaskFlowDeps, charge: WorkspaceCharge, held: number, unsafe: number): Promise<void> {
  const day = iso(deps).slice(0, 10);
  const key = chargeRowKey(charge, OVER_BOUND_ROW);
  const said = (await deps.store.get(key).catch(() => undefined))?.["day"];
  if (typeof said === "string" && said >= day) return;
  const written = await deps.store.transact([{
    kind: "put", item: { ...key, entityType: "DEVELOPER_LIMIT_TASK", day },
    condition: typeof said === "string" ? when.eq("day", said) : when.absent(),
  }]).catch(() => undefined);
  if (written?.applied === true) log(deps, { event: "task_flow.parked_over_bound", parked: held, bound: PARKED_VOLUMES_MAX, unsafe, reason: "no_parked_task_safe_to_release" });
}

/** A stored field as text: a row field that is not a string reads as empty. */
const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

/**
 * Brings the volumes parked tasks hold back to the bound: while the person has more than `PARKED_VOLUMES_MAX` parked tasks that still hold a volume, the oldest one whose work is all published is released. A task whose work is not published is
 * skipped, never released. Never throws. Answers how many volumes it released.
 */
export async function boundParkedVolumes(deps: TaskFlowDeps, charge: WorkspaceCharge): Promise<number> {
  try {
    const { rows } = await chargeRowPages(deps, charge, PARKED_PREFIX);
    const holding = rows.filter((row) => typeof row["taskId"] === "string" && row["volumeReleasedAt"] === undefined).sort((a, b) => textOf(a["parkedAt"]).localeCompare(textOf(b["parkedAt"])));
    let over = holding.length - PARKED_VOLUMES_MAX;
    if (over <= 0) return 0;
    let released = 0;
    let looked = 0;
    for (const row of holding) {
      if (over <= 0 || looked >= CANDIDATES_READ_MAX) break;
      looked += 1;
      const taskId = textOf(row["taskId"]);
      const task = parkedTaskOf(await deps.store.get(taskKey(taskId)));
      // A row whose task ended holds no volume of the person's: it goes, and the bound is that much nearer.
      if (task === undefined || task.companyId !== deps.companyId || task.closedAt !== undefined || task.closeOperationId !== undefined || task.queued !== undefined || task.workflow === undefined || workflowEnded(task) || task.charge.member.pk !== charge.member.pk) {
        await deps.store.transact([{ kind: "delete", key: parkedRowKey(charge, taskId) }]);
        over -= 1;
        continue;
      }
      if (await releaseParkedVolume(deps, task)) { released += 1; over -= 1; }
    }
    if (over > 0) await logOverBound(deps, charge, holding.length - released, over);
    return released;
  } catch (error) {
    log(deps, { event: "task_flow.parked_volume_sweep_failed", error: error instanceof Error ? error.name : "unknown" });
    return 0;
  }
}

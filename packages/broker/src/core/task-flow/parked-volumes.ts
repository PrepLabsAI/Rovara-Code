// A task that waits on a person always gives its open-task place back (`parked-places.ts`); there is no cap on how many may. What is bounded is what idle parked tasks keep: their workspace volumes. When a person has more than
// `PARKED_VOLUMES_MAX` parked tasks that still hold a volume, the OLDEST parked task whose work is all published (its one pull request is open with everything pushed) has its machine and volume released, the
// same way a close releases them (`WorkerMachines.releaseVolume`: destroy the machine and its volume; the allowance held for the machine and its machine slot go back). The task stays open, parked and waiting; its workspace record says
// the volume was released (`volumeReleasedAt`), and the next step that runs on it prepares it again first: pinned to the commit the task started from and put back on its pull request's recorded head (`re-prepare.ts`). A task that is only planning is never released: nothing of it is
// published, and a plan is made against the base it started on, which a preparation made later could not give back.
//
// Never lose work: a task with anything unpublished (code not yet on a pull request, a step that stopped part way, a pull request being changed) is never released. When no parked task is safe to release the task is parked anyway and the person's
// count of held volumes is logged once a day (`task_flow.parked_over_bound`); a place is never kept for it.
import { MachineError, change, when, type DocumentKey, type StoredDocument } from "@agentx/contracts";
import { releaseAdmission } from "./admission.js";
import type { TaskFlowDeps } from "./deps.js";
import { chargeRowKey, chargeRowPages } from "./charge-rows.js";
import { taskKey, type WorkspaceCharge } from "./keys.js";
import { workflowEnded } from "./finished-slots.js";
import { firstPreparationOf, resumeAtOf } from "./re-prepare.js";
import { fromDocument, type TaskRecord, type WorkspaceRecord } from "./records.js";
import { iso, log } from "./support.js";
import { personWaitOf } from "./waits-on-person.js";
import { locateWorkspace, workspaceKeys } from "./workspace-location.js";
import { releaseSlot } from "../machine-queue/queue.js";

/** The most parked tasks of one person that may still hold a workspace volume. Beyond it the oldest safe one is released. */
export const PARKED_VOLUMES_MAX = 25;

/** The variable a BETA install sets to test the bound on ONE named test company: `beta:<company id>:<n>`. Read only by `parkedVolumesTestBoundOf`; nothing else reads it. */
export const PARKED_VOLUMES_TEST_BOUND_VARIABLE = "AGENTX_PARKED_VOLUMES_TEST_BOUND";
/** A lower bound for one named company (FX3 item 7: a way to prove the release of parked volumes on beta without parking 26 tasks). It only ever lowers the bound. */
export interface ParkedVolumesTestBound { companyId: string; bound: number }

/**
 * The test bound an install's environment names, or undefined (the default bound, for everyone). Fails closed: only the exact form `beta:<company id>:<n>` counts, with n a whole number from 1 to `PARKED_VOLUMES_MAX` - 1
 * (it lowers the bound, never raises it, and 0 would release every parked task). A value without the literal `beta:` (production never sets one), a missing or empty company id, or any other n is ignored.
 */
export function parkedVolumesTestBoundOf(env: Readonly<Record<string, string | undefined>>): ParkedVolumesTestBound | undefined {
  const parts = (env[PARKED_VOLUMES_TEST_BOUND_VARIABLE] ?? "").split(":");
  if (parts.length !== 3 || parts[0] !== "beta" || parts[1]!.trim() === "" || !/^[1-9][0-9]?$/u.test(parts[2]!)) return undefined;
  const bound = Number(parts[2]);
  return bound < PARKED_VOLUMES_MAX ? { companyId: parts[1]!, bound } : undefined;
}

/** The bound that applies to this flow's company: the named test company's lower bound, else `PARKED_VOLUMES_MAX`. */
export const parkedVolumesBoundFor = (deps: Pick<TaskFlowDeps, "companyId" | "parkedVolumesTestBound">): number =>
  deps.parkedVolumesTestBound !== undefined && deps.parkedVolumesTestBound.companyId === String(deps.companyId) ? deps.parkedVolumesTestBound.bound : PARKED_VOLUMES_MAX;
export const PARKED_PREFIX = "PARKED#";
/** The most parked tasks one pass looks at while it looks for one that is safe to release (the oldest first). */
const CANDIDATES_READ_MAX = 200;
const OVER_BOUND_ROW = "PARKED_OVER_BOUND";

export const parkedRowKey = (charge: WorkspaceCharge, taskId: string) => chargeRowKey(charge, `${PARKED_PREFIX}${taskId}`);

/** Why a parked task's volume may be released: its one pull request is open and holds everything. */
export type ReleaseReason = "work_published";

type Workflow = NonNullable<TaskRecord["workflow"]>;

/**
 * Whether the workflow's work is all published, read from what the workflow recorded. Undefined (not safe) for anything else: code that was built and has no open pull request holding exactly it, a fix or a merge of the base being made,
 * a pull request that is not open, a stop at any step that edits, and every task still planning (nothing of it is published, and its plan was made against a base a later preparation would not reproduce).
 */
export function releaseReasonOf(workflow: Workflow): ReleaseReason | undefined {
  return onePullRequestHoldsAll(workflow) ? "work_published" : undefined;
}

/**
 * Waiting for the merge with nothing being changed, and ONE open pull request holding exactly the reviewed code of a ONE-repository workspace. A re-prepared workspace is a fresh clone put back on the ONE recorded pull request head, with
 * its tree checked (`resumeAtOf` in re-prepare.ts; the worker's `resumeAt`), so a feedback review reads that head and a fix starts from it. With more pull requests or repositories there is no one head to put it back on.
 */
function onePullRequestHoldsAll(workflow: Workflow): boolean {
  if (workflow.stage !== "WAIT_FOR_MERGE" || workflow.state !== "WAITING" || workflow.fixSource !== undefined || workflow.branchSync !== undefined) return false;
  const requests = workflow.pullRequests ?? [];
  const candidate = workflow.candidate;
  if (candidate === undefined || candidate.repositories?.length !== 1 || requests.length !== 1) return false;
  const only = requests[0]!;
  return only.state === "OPEN" && only.headSha !== undefined && only.candidateDigest === candidate.digest;
}

/** Whether the workspace is still idle, released and at the fence it was claimed at. */
async function stillClaimed(deps: TaskFlowDeps, claimed: WorkspaceRecord): Promise<boolean> {
  const now = fromDocument<WorkspaceRecord>((await locateWorkspace(deps, claimed.id))?.workspace);
  return now !== undefined && now.volumeReleasedAt !== undefined && now.status === "READY" && now.activeOperationId === null && now.fence === claimed.fence;
}

/**
 * Takes the claim back after the adapter refused the release (`rejected`: a later try would be refused the same way), so the workspace never says its volume was released while it keeps its machine and volume. Fenced on the workspace as
 * it was claimed and on its machine: a step that started since holds the workspace under a newer fence and is left alone.
 */
async function unclaim(deps: TaskFlowDeps, workspaceKey: DocumentKey, workspace: WorkspaceRecord, machineId: string): Promise<void> {
  await deps.store.transact([{
    kind: "update", key: workspaceKey, ops: [change.remove("volumeReleasedAt"), change.set("updatedAt", iso(deps))],
    condition: when.and(when.exists("volumeReleasedAt"), when.eq("status", "READY"), when.eq("activeOperationId", null), when.eq("fence", workspace.fence), when.eq(["machine", "machineId"], machineId)),
  }]).catch(() => undefined);
}

/** Destroys the claimed workspace's machine and volume, only while it is still claimed. False when it is not, or the destroy failed (logged; a refusal takes the claim back). */
async function destroyed(deps: TaskFlowDeps, release: (machineId: string) => Promise<void>, workspace: WorkspaceRecord, workspaceKey: DocumentKey, machineId: string, taskId: string): Promise<boolean> {
  if (!(await stillClaimed(deps, workspace))) return false;
  try {
    await release(machineId);
    return true;
  } catch (error) {
    const code = error instanceof MachineError ? error.code : undefined;
    log(deps, { event: "task_flow.parked_volume_release_failed", taskId, error: error instanceof Error ? error.name : "unknown", ...(code === undefined ? {} : { code }) });
    if (code === "rejected") await unclaim(deps, workspaceKey, workspace, machineId);
    return false;
  }
}

/** The parked task's workflow, its idle workspace and why its volume may go; undefined when it may not (see `releaseParkedVolume`). */
async function releasableOf(deps: TaskFlowDeps, task: TaskRecord): Promise<{ workflow: Workflow; workspace: WorkspaceRecord; reason: ReleaseReason } | undefined> {
  const workflow = task.workflow;
  if (workflow === undefined || task.companyId !== deps.companyId || task.closedAt !== undefined || task.closeOperationId !== undefined || task.queued !== undefined || task.placeParkedAt === undefined || personWaitOf(workflow) === undefined) return undefined;
  const reason = releaseReasonOf(workflow);
  // The preparation made again is pinned to the commit the task started from and put back on its one pull request's head (`re-prepare.ts`): a task with no recorded base, or with more than one repository, is not released.
  // And a task whose one pull request head or tree is not known is never released: nothing could put the workspace back on it.
  if (reason === undefined || task.preparedBase?.length !== 1 || resumeAtOf(workflow) === undefined) return undefined;
  const workspace = fromDocument<WorkspaceRecord>((await locateWorkspace(deps, task.workspaceId))?.workspace);
  if (workspace === undefined || workspace.companyId !== deps.companyId || workspace.status !== "READY" || workspace.activeOperationId !== null) return undefined;
  // Released already: nothing is left to destroy.
  if (workspace.volumeReleasedAt !== undefined && workspace.machine === undefined) return undefined;
  // A workspace nothing can prepare again is never released: the step that waits for it would never run.
  if (await firstPreparationOf(deps, workspace.id) === undefined) return undefined;
  return { workflow, workspace, reason };
}

/**
 * Releases the volume of one parked task. Safe to call again and from two places at once: a released task is left as it is, and the steps (the claim on the workspace record, the destroy, the forgetting of the machine) each hold only
 * once. False when the task is not parked and open, its workspace is busy, closing or already released, its work is not all published, the adapter cannot release a volume, or a step did not hold (a later pass tries again).
 */
export async function releaseParkedVolume(deps: TaskFlowDeps, task: TaskRecord): Promise<boolean> {
  const release = deps.machines.releaseVolume?.bind(deps.machines);
  const found = release === undefined ? undefined : await releasableOf(deps, task);
  if (release === undefined || found === undefined) return false;
  const { workflow, workspace, reason } = found;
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
  // 2. Destroy the machine and its volume (idempotent). A fault leaves the claim: the next pass destroys it again. Read again first: a preparation started since the claim (a resume) holds the workspace under a newer fence, and the
  // machine id names the workspace's machine of any generation (the session adapter's id is the workspace's), so destroying it then would take the new machine from under that preparation.
  const machineId = workspace.machine?.machineId;
  if (machineId !== undefined && !(await destroyed(deps, release, workspace, location.workspaceKey, machineId, task.taskId))) return false;
  // 3. Forget the machine and say so on the parked row (so the person's count of held volumes goes down). Fenced on the workspace as it was claimed: a step that started since has its own machine to keep.
  const done = await deps.store.transact([
    { kind: "update", key: location.workspaceKey, ops: [change.remove("machine"), change.remove("machineReservationId"), ...(machineId === undefined ? [] : [change.set("releasedMachineId", machineId)]), change.set("updatedAt", at)], condition: when.and(when.exists("volumeReleasedAt"), when.eq("activeOperationId", null), when.eq("fence", workspace.fence), machineId === undefined ? when.notExists("machine") : when.eq(["machine", "machineId"], machineId)) },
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
  if (written?.applied === true) log(deps, { event: "task_flow.parked_over_bound", parked: held, bound: parkedVolumesBoundFor(deps), unsafe, reason: "no_parked_task_safe_to_release" });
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
    let over = holding.length - parkedVolumesBoundFor(deps);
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

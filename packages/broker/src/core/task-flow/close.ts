import { acceptTaskClose, closeHasDigest } from "./close-acceptance.js";
import { workspaceKeys } from "./workspace-location.js";
// Lane L6a, task flow core: closing a task, minimally: the task is closed, its workspace is closed under a new fence (so a late callback is
// refused), a job still running is ended as interrupted, the workspace slot is given back once, and the machine is terminated. Cloud's
// `developer-tasks/close.ts` also asks the worker to discard unpublished work and checks the task's pull requests first; that is a gap
// (it needs the close operation and the code host, which later lanes bring).
import { agentXError, change, when, type TransactItem } from "@agentx/contracts";
import { releaseAdmission, stageAudit } from "./admission.js";
import type { TaskCaller, TaskFlowDeps } from "./deps.js";
import { releaseItems } from "./limits.js";
import { cancelQueuedTask } from "./task-queue.js";
import { leaveLineItems } from "./task-queue-read.js";
import { chargeMarkerKey, taskIndexKey, taskKey } from "./keys.js";
import { decisionIndexCloseItems } from "./decision-index.js";
import { loadOwnedTask, readTask, taskViewOf, type TaskView } from "./reads.js";
import { isTerminalStatus, readOperation, syncTaskIndex } from "./results.js";
import type { OperationRecord, TaskRecord, WorkspaceRecord } from "./records.js";
import { readWorkspace } from "./stage-machine.js";
import { iso, log } from "./support.js";
import { flushBeforeClose } from "./money-stop.js";
import { closeSlotItems } from "../machine-queue/queue.js";
import { announceTaskEnd } from "./task-end.js";
import { closeRovaraPullRequestsWhen, forgetPullRequestsToClose, pullRequestsToCloseItems } from "./close-pull-request-retry.js";
import { DocumentStoreError } from "@agentx/contracts";

const CLOSE_ATTEMPTS = 3;
type ChangeOp = ReturnType<typeof change.set>;

/**
 * What a close may also do. `closePullRequests`: after the task closes, close the open pull requests Rovara itself opened for it (close-pull-requests.ts). Off unless asked.
 * `onlyIdleAtRevision`: an automatic close judged at this workflow revision with an idle workspace (core/stale-wait). The close commits only while BOTH still hold, in its own transaction; a person who resumed the task in between
 * keeps it (`TASK_MOVED` is thrown, nothing is written, and a running step is never interrupted).
 */
export interface CloseOptions { closePullRequests?: boolean; onlyIdleAtRevision?: number }
const moved = () => agentXError("CHANGE_STALE", "the task moved on before the close; it was not closed");
/** A step that started on the workspace (anything but the retained close inspection that holds it) is a person's resume. */
const stepRunning = (parts: Pick<CloseParts, "workspace" | "active">): boolean => parts.workspace?.activeOperationId != null && (parts.active === undefined || (parts.active.kind as string) !== "close");
/** An automatic close (`onlyIdleAtRevision`) goes on only at the revision it judged and with no step started since: a person who resumed keeps the task. */
function assertStillJudged(task: TaskRecord, parts: Pick<CloseParts, "workspace" | "active"> | undefined, guard: number | undefined): void {
  // A task already closed has nothing left to judge (the close is idempotent).
  if (guard === undefined || task.closedAt !== undefined) return;
  if (task.workflow?.revision !== guard || (parts !== undefined && stepRunning(parts))) throw moved();
}
/** Whether a close request asks for the task's pull requests to be closed too (exactly `true`; anything else is off). */
export const wantsPullRequestsClosed = (input: unknown): boolean => typeof input === "object" && input !== null && (input as { closePullRequests?: unknown }).closePullRequests === true;

/** Who closes the task, for the audit record. */
export type CloseActor = { type: "person" | "system"; id: string };

/** What closing a task writes besides the task's own `closedAt`: the task's own ops, and the items for its slot, pointer, workspace, running operation and audit. Nothing is written by building it. */
export interface CloseParts {
  taskOps: ChangeOp[];
  items: TransactItem[];
  workspace: WorkspaceRecord | undefined;
  /** The operation that was running, if any: this close ends it (no result will come). */
  active: OperationRecord | undefined;
  /** The close gives back the task's open-task place (it still held one). */
  released?: boolean;
}

export async function closeParts(deps: TaskFlowDeps, task: TaskRecord, now: string, actor: CloseActor): Promise<CloseParts> {
  const location = await workspaceKeys(deps, task.workspaceId);
  const workspace = await readWorkspace(deps, task.workspaceId);
  const active = workspace?.activeOperationId == null ? undefined : await readOperation(deps, workspace.id, workspace.activeOperationId);
  // The slot goes back once: the marker of the charge must still be there. A task with none (its slot was released, or it was charged in Cloud's
  // older form) is closed all the same, and has no slot to give back.
  const holdsSlot = task.releasedAt === undefined && await deps.store.get(chargeMarkerKey(task.charge, task.taskId)) !== undefined;
  if (!holdsSlot && task.releasedAt === undefined && task.placeFreedAt === undefined) log(deps, { event: "task_flow.close_without_slot", taskId: task.taskId });
  const items: TransactItem[] = [
    // A task read with no marker (parked, freed) must still have none when the close commits: a resume that took a place in between makes the close try again and give that place back.
    ...(holdsSlot ? releaseItems(task.charge, task.taskId) : [{ kind: "check" as const, key: chargeMarkerKey(task.charge, task.taskId), condition: when.absent() }]),
    // A resumed run still waiting for an open-task place leaves the person's line with the close (`resume-line.ts`).
    ...leaveLineItems(deps.companyId, task),
    // The machine queue: the workspace's machine slot goes back, and a run still in line leaves it, in the close's own transaction.
    ...await closeSlotItems(deps, task.workspaceId, workspace?.activeOperationId),
    { kind: "update", key: location.taskPointerKey(), ops: [change.set("cancelledAt", now), change.remove("pendingPrompt"), change.remove("pendingWorkflowMode")] },
    ...stageAudit(deps, { eventId: `task.closed:${task.taskId}`, actor, action: "task.closed", subject: { type: "task", id: task.taskId }, details: { project: task.project } }),
    // A closed task waits on no one: every owner's "waiting on you" row goes with the close.
    ...await decisionIndexCloseItems(deps, task),
  ];
  if (workspace !== undefined) {
    items.push({
      kind: "update", key: location.workspaceKey,
      ops: [change.set("status", "CLOSED"), change.set("activeOperationId", null), change.set("closedAt", now), change.set("fence", workspace.fence + 1), change.set("updatedAt", now)],
      condition: when.eq("fence", workspace.fence),
    });
  }
  if (active !== undefined && !isTerminalStatus(active.status)) {
    items.push({
      kind: "update", key: location.operationKey(active.id), ops: [change.set("status", "INTERRUPTED"), change.set("error", "the task was closed"), change.set("updatedAt", now)],
      condition: when.and(when.eq("status", active.status), when.eq("fence", active.fence)),
    });
  }
  return { taskOps: [change.set("closedAt", now), change.set("updatedAt", now), ...(holdsSlot ? [change.set("releasedAt", now)] : [])], items, workspace, active, released: holdsSlot };
}

/** After a close was committed: the task index shows it closed, and the machines and the allowances held for the task are given back. */
export async function finishClose(deps: TaskFlowDeps, task: TaskRecord, parts: Pick<CloseParts, "workspace" | "active" | "released">, now: string): Promise<void> {
  const { workspace, active } = parts;
  // The operation that was running is ended by this close (no result will come): the allowance held for its second review goes back here.
  if (active !== undefined && !isTerminalStatus(active.status)) await deps.secondReview?.operationEnded(active);
  await deps.store.update({ key: taskIndexKey(task.developerId, task.createdAt, task.taskId), ops: [change.set("status", "CLOSED"), change.set("updatedAt", now)], condition: when.present() });
  // The workspace is read again once it is closed: a dispatch may have recorded a machine after the first read, and nothing records one on a closed workspace.
  const closed = await readWorkspace(deps, task.workspaceId);
  // A workspace whose volume was released while the task waited has no machine, but its session is still marked resumable: ending that machine's session for good is what a close does for it.
  await stopMachines(deps, [workspace?.machine?.machineId, closed?.machine?.machineId, closed?.releasedMachineId], [workspace?.machineReservationId, closed?.machineReservationId, task.admissionReservationId]);
  // The host is told once: a task a merge already ended is not announced again by its close (`task-end.ts`).
  await announceTaskEnd(deps, task.taskId, "closed");
  // The place this close gave back goes to the oldest task the person has waiting.
  if (parts.released === true) await deps.afterPlaceFreed?.(task.charge);
  // What the run cost goes to the estimates of the next runs. Best effort: a cost that cannot be read now is simply not counted, and the close stands.
  try { await deps.onTaskClosed?.(task, now); } catch (error) { log(deps, { event: "task_flow.run_cost_not_recorded", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" }); }
}

export async function closeTask(deps: TaskFlowDeps, caller: TaskCaller, taskId: string, input?: unknown): Promise<TaskView> {
  // A task still waiting in the queue holds nothing: closing it cancels it, free, with no workspace to close.
  const waiting = await loadOwnedTask(deps, caller, taskId);
  if (waiting.queued !== undefined && await cancelQueuedTask(deps, waiting, caller.principal.personId)) return taskViewOf(deps, (await readTask(deps, taskId)) ?? waiting);
  if (closeHasDigest(input)) {
    await acceptTaskClose(deps, caller, taskId, input);
    const task = await readTask(deps, taskId);
    if (task === undefined) throw agentXError("TASK_NOT_FOUND", "no such task");
    return taskViewOf(deps, task);
  }
  return closeLoadedTask(deps, await loadOwnedTask(deps, caller, taskId), caller.principal.personId, "person", { closePullRequests: wantsPullRequestsClosed(input) });
}

/**
 * Closes a task the flow itself is finished with (a setup run that ended: its workspace, its machine and its slot are given back). `actorId` is who the audit names; the task's own person is
 * the one the start named. It does the same as `closeTask`, with no caller to check: the flow has just read the task's own record.
 */
/** The close's one transaction. The pull-request marker is written WITH the close (close-pull-request-retry.ts): a process that dies after it is picked up by the next stale-wait pass, and a close that never committed leaves none. */
function closeItems(deps: TaskFlowDeps, task: TaskRecord, parts: CloseParts, options: CloseOptions): TransactItem[] {
  const guard = options.onlyIdleAtRevision;
  const taskCondition = when.and(when.notExists("closedAt"), when.notExists("closeOperationId"), ...(guard === undefined ? [] : [when.eq(["workflow", "revision"], guard)]));
  return [{ kind: "update", key: taskKey(task.taskId), ops: parts.taskOps, condition: taskCondition }, ...parts.items, ...pullRequestsToCloseItems(deps, task, options.closePullRequests)];
}

/** After this call's close committed: the usual finish, and a pull-request marker some other try left goes when this close did not ask for it. */
async function finishCommittedClose(deps: TaskFlowDeps, task: TaskRecord, parts: CloseParts, now: string, options: CloseOptions): Promise<void> {
  await finishClose(deps, task, parts, now);
  if (options.closePullRequests !== true) await forgetPullRequestsToClose(deps, task.taskId);
}

export async function closeLoadedTask(deps: TaskFlowDeps, loaded: TaskRecord, actorId: string, actorType: CloseActor["type"] = "person", options: CloseOptions = {}): Promise<TaskView> {
  assertLegacyClose(loaded);
  const taskId = loaded.taskId;
  let task = loaded;
  const guard = options.onlyIdleAtRevision;
  assertStillJudged(task, undefined, guard);
  // A deployed install (money-stop.ts): a model run still going sends its usage before the close ends it. Without `moneyStop` nothing is read or written here.
  if (task.closedAt === undefined && deps.moneyStop !== undefined) await flushBeforeClose(deps, await readWorkspace(deps, task.workspaceId));
  for (let attempt = 1; task.closedAt === undefined && attempt <= CLOSE_ATTEMPTS; attempt += 1) {
    const now = iso(deps);
    const parts = await closeParts(deps, task, now, { type: actorType, id: actorId });
    assertStillJudged(task, parts, guard);
    const items = closeItems(deps, task, parts, options);
    let applied;
    try {
      applied = await deps.store.transact(items);
    } catch (error) {
      if (error instanceof DocumentStoreError && error.code === "conflict") throw agentXError("WORKSPACE_BUSY", "Rovara could not close the task just now; try again");
      throw error;
    }
    if (applied.applied) await finishCommittedClose(deps, task, parts, now, options);
    const fresh = await readTask(deps, taskId);
    if (fresh === undefined) throw agentXError("TASK_NOT_FOUND", "no such task");
    assertLegacyClose(fresh);
    task = fresh;
  }
  if (task.closedAt === undefined) throw agentXError("WORKSPACE_BUSY", "Rovara could not close the task just now; try again");
  await syncTaskIndex(deps, task.workspaceId);
  // The pull requests go after the task is closed, and a failure there never undoes the close (it is logged by the step itself).
  await closeRovaraPullRequestsWhen(deps, task, options.closePullRequests);
  return taskViewOf(deps, task);
}

/**
 * A task a merged pull request completed closes itself (TASK-QUEUE-DESIGN.md section 5): its open-task slot, its machine slot, its machine and its volume go back in the same commit path as any close, and the audit names the
 * system as who closed it. Called right after the merge is recorded and the host told. Never throws and never undoes the merge: a close that cannot be done now leaves the task open for a person's Close, as before.
 */
export async function closeAfterMerge(deps: TaskFlowDeps, taskId: string): Promise<boolean> {
  try {
    const task = await readTask(deps, taskId);
    if (task === undefined || task.companyId !== deps.companyId || task.closedAt !== undefined || task.closeOperationId !== undefined) return false;
    await closeLoadedTask(deps, task, "merge-tracking", "system");
    return true;
  } catch (error) {
    log(deps, { event: "task_flow.close_after_merge_failed", taskId, error: error instanceof Error ? error.name : "unknown" });
    return false;
  }
}

/**
 * The machine is not needed any more, and the allowances held for the task go back. Each step is tried on its own: a machine that will not terminate
 * does not keep an allowance held. A failure leaves a machine the adapter's own idle rules reap; it never reopens the task. (`Admission.settle` takes
 * tokens and cost, not machine time, so the reservations are released; the machine time actually used is a port gap.)
 */
async function stopMachines(deps: TaskFlowDeps, machineIds: ReadonlyArray<string | undefined>, reservationIds: ReadonlyArray<string | undefined>): Promise<void> {
  for (const machineId of new Set(machineIds)) {
    if (machineId === undefined) continue;
    try {
      await deps.machines.terminate(machineId);
    } catch (error) {
      log(deps, { event: "task_flow.terminate_machine_failed", error: error instanceof Error ? error.name : "unknown" });
    }
  }
  for (const reservationId of new Set(reservationIds)) await releaseAdmission(deps, reservationId);
}

function assertLegacyClose(task: TaskRecord): void {
  if (task.closeOperationId !== undefined) throw agentXError("IDEMPOTENCY_CONFLICT", "this task already has an accepted close");
}

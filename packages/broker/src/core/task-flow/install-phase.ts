// START (S2): the install phase of a task's two-phase preparation, on the broker. The clone phase (the task's first operation) leaves the workspace readable with its install pending: the worker says so in its result and the
// workspace record keeps `installPending` (set in the same transaction that releases the workspace). The reading steps (Understand, the plan, the plan check) run at once. The install phase is its own prepare-kind operation
// (`phase: "install"`), started when the plan is ready for its owner, or at the latest when a step that edits, checks or publishes is due (`acceptStep`). Nothing runs beside it: the workspace has one operation at a time.
//
// How the install phase ends (results.ts, prepare-result.ts):
//   - SUCCEEDED: `installPending` goes in the same transaction as the workspace's release; the task's `setupOutcome` is kept (stage-machine.ts `handlePrepareEnded`) and the step that waited is started.
//   - FAILED or INTERRUPTED (a lost machine, a refusal, the watch's 50 minutes): the workspace is PREPARATION_FAILED, exactly the stop a failed preparation has always been (the task reads setup failed, with the install's own words).
//   - CANCELLED (a person's Stop): the workspace is READY and the install stays pending, the task goes on; the next step that needs the install starts it again (the worker resumes: finished setup steps are skipped).
//   - A task closed meanwhile: the close interrupts the operation, closes the workspace and gives back the machine and its slot, as for any operation (close.ts).
import { INSTALL_PENDING_READING_MODES, PREPARE_BEST_EFFORT_FEATURE, PREPARE_PHASES_FEATURE, change, when, type JsonValue } from "@agentx/contracts";
import type { TaskFlowDeps } from "./deps.js";
import { buildOperation } from "./accept.js";
import { taskKey } from "./keys.js";
import { prepareWatchItem } from "./prepare-watch.js";
import { readTask } from "./reads.js";
import { fromDocument, type OperationRecord, type TaskRecord, type WorkspaceRecord } from "./records.js";
import type { StepOutcome } from "./outcome.js";
import { iso, log } from "./support.js";
import { locateWorkspace, workspaceKeys } from "./workspace-location.js";

/** The line the install operation's timeline starts with. */
export const INSTALL_STARTED_EVENT = "Installing the project's dependencies and running its setup steps";

/** The payload of the install phase: the same best-effort preparation, finishing the clone the first operation made. It carries no `meta` (the clone phase materialized it) and no pins. */
const INSTALL_PAYLOAD: Record<string, JsonValue> = { setupMode: "best_effort", phase: "install" };

/**
 * What a task's first preparation adds to its payload to be the clone phase: a workflow task whose project has no dev container (owner Q1 and Q2) and whose pinned Environment has something to install or check, or that has a
 * repository with no saved setup (G1205-246: its install lines are detected at dispatch, so the install is only known to be needed once the task moves to building; a question task, which Understand answers from a read of the
 * code, never pays for it). A project with nothing to run has no install phase to wait for: the dispatcher drops the phase again when the detected lines turn out to be none (`withoutIdleClonePhase`). Nothing for any
 * other task, which prepares in one pass. The dispatcher sends it only to a worker that lists `prepare.phases.v1`.
 */
export const clonePhaseFields = (workflow: boolean, project: { devcontainer?: unknown }, environment: { setup: readonly unknown[]; readiness: readonly unknown[]; pins?: ReadonlyArray<{ state: string }> }): Record<string, JsonValue> =>
  (workflow && project.devcontainer === undefined && (environment.setup.length + environment.readiness.length > 0 || (environment.pins ?? []).some((pin) => pin.state === "not_set_up")) ? { phase: "clone" } : {});

/** A clone phase with nothing to install after all (the worker's setup steps and readiness commands, saved and detected, are both empty) is one pass: there is no install to put off, and one pass is cheaper. Changes the payload in place. */
export function withoutIdleClonePhase(payload: Record<string, unknown>, forWorker: { setup?: unknown; readiness?: unknown }): void {
  if (payload["phase"] === "clone" && [forWorker.setup, forWorker.readiness].every((list) => Array.isArray(list) && list.length === 0)) delete payload["phase"];
}

/** Whether this operation is the install phase of a two-phase preparation. */
export const isInstallPhase = (operation: Pick<OperationRecord, "kind" | "dispatch">): boolean => operation.kind === "prepare" && operation.dispatch.payload["phase"] === "install";

/** Whether a step of this kind and mode must wait for the install: everything except the steps that only read (a plain run with no mode edits, so it waits too). */
export const stepNeedsInstall = (kind: "prepare" | "task" | "publish" | "maintain", mode: string | undefined): boolean => kind !== "task" || mode === undefined || !INSTALL_PENDING_READING_MODES.has(mode);

/** What an ended preparation does to the workspace record: the status it is released to, and the install mark (set by a clone phase that says so, removed by an install that succeeded). */
export function workspaceAfterPrepare(operation: Pick<OperationRecord, "kind" | "dispatch"> & Partial<Pick<OperationRecord, "rePrepare">>, status: string, outcome: StepOutcome | undefined): { status: "READY" | "PREPARATION_FAILED"; ops: Array<ReturnType<typeof change.set>> } {
  const install = isInstallPhase(operation);
  const released = status === "SUCCEEDED" || (install && status === "CANCELLED");
  const installMark = status !== "SUCCEEDED" ? [] : install ? [change.remove("installPending")] : outcome?.kind === "prepared" && outcome.installPending === true ? [change.set("installPending", true)] : [];
  // A preparation made again for a released volume (`re-prepare.ts`) has put the repositories on the new volume: the release mark goes with its success.
  const ops = status === "SUCCEEDED" && operation.rePrepare === true ? [...installMark, change.remove("volumeReleasedAt"), change.remove("releasedMachineId"), change.remove("rePrepareFailedRevision"), change.remove("rePrepareFailures")] : installMark;
  return { status: released ? "READY" : "PREPARATION_FAILED", ops };
}

/** A person's Stop of the install keeps the task (the install stays pending and starts again with the next step that needs it): its slot, prompt and admission are not given back. */
export const installStopKeepsTask = (operation: Pick<OperationRecord, "kind" | "dispatch">, status: string): boolean => isInstallPhase(operation) && status === "CANCELLED";

/** The stages a task's first step can be at when a Stop ends its first preparation: Understand, or the plan (a Quick task starts there), or coding. */
const FIRST_STEP_STAGES: readonly string[] = ["UNDERSTAND", "PLAN", "PLAN_CRITIQUE", "IMPLEMENT"];

/**
 * A person's Stop of the task's first preparation (while it was starting) keeps the task's place and its admission too, as the install's does: the step's Retry starts the preparation again (`startFirstPrepareAgain`) and the task goes on from its
 * first step, so nothing is given back to be asked for again. The pending prompt is still removed (the first step is the flow's own). A preparation that failed on its own gives the place back, as it always did.
 */
export const stoppedFirstPreparation = (operation: Pick<OperationRecord, "kind" | "dispatch"> & Partial<Pick<OperationRecord, "rePrepare">>, status: string, task: { workflow?: { stage: string } } | undefined): boolean =>
  // Only a task with a workflow whose first step has a Retry that prepares again keeps its place (`retryBlockedStep`, which the retry reaches for the first step whatever the path: Understand, or a Quick task's plan or coding, JOURNEY-CODE).
  // A task with no workflow, a Get ready session or a wiki build has no such Retry and is never parked: each would hold its place or its allowance until closed.
  operation.kind === "prepare" && status === "CANCELLED" && !isInstallPhase(operation) && operation.rePrepare !== true && operation.dispatch.payload["readOnly"] === undefined && task?.workflow !== undefined && FIRST_STEP_STAGES.includes(task.workflow.stage);

/**
 * A preparation made again for a released volume (`re-prepare.ts`) belongs to a task that already did its work (a pull request is open): it never held the task's start, so its failure is not the task's end. The task keeps its start allowance
 * as it was, and its place goes back the way a waiting task's does (`parked-places.ts`), or with the close; a step that was due is stopped so a person can Retry (`stopAfterFailedRePrepare`, stage-machine.ts). Writing the task's `releasedAt` here (the mark of an ended task, which every merge, tracking and
 * gateway read refuses on) made a task with a fine pull request read as closed (OP-FIX 1227). A FIRST preparation that fails is the task's end and gives everything back (`preparationResultItems`).
 */
export const rePreparationKeepsTask = (operation: Pick<OperationRecord, "kind"> & Partial<Pick<OperationRecord, "rePrepare">>): boolean => operation.kind === "prepare" && operation.rePrepare === true;

/** One request id per state of the workspace (its fence), so a repeated start of the same install is the first one's duplicate. */
const installRequestId = (workspace: Pick<WorkspaceRecord, "id" | "fence">): string => `agentx-install:${workspace.id}:${workspace.fence}`;

/**
 * Starts the install phase on an idle workspace whose install is pending: one operation, the workspace held BUSY for it under the next fence, and a watch row so a lost start or a stuck install ends as a failed preparation does.
 * Returns whether this call started it; false for a workspace that is busy, already installed, closing, or that another call just started the install of (nothing is written then).
 */
export async function startInstallPhase(deps: TaskFlowDeps, task: Pick<TaskRecord, "taskId" | "developerId" | "provider" | "closedAt" | "closeOperationId">, workspace: WorkspaceRecord): Promise<boolean> {
  if (workspace.installPending !== true || workspace.status !== "READY" || workspace.activeOperationId !== null || task.closedAt !== undefined || task.closeOperationId !== undefined) return false;
  const location = await workspaceKeys(deps, workspace.id);
  const requestId = installRequestId(workspace);
  if (await deps.store.get(location.operationRequestKey(workspace.ownerKey, requestId)) !== undefined) return false;
  const now = iso(deps);
  const built = buildOperation(deps, {
    workspace: { pk: workspace.pk, id: workspace.id, ownerKey: workspace.ownerKey, fence: workspace.fence + 1 },
    kind: "prepare", requestId, now, firstEvent: INSTALL_STARTED_EVENT,
    // A worker that does not list the phases is never sent the install (its one pass would find the manifest complete and run nothing): the dispatcher ends the operation with the "worker is too old" words.
    dispatch: { kind: "prepare", projectRevision: workspace.projectRevision, payload: { ...INSTALL_PAYLOAD }, requires: [PREPARE_BEST_EFFORT_FEATURE, PREPARE_PHASES_FEATURE] },
    requester: { personId: task.developerId, provider: task.provider },
  });
  const applied = await deps.store.transact([
    { kind: "check", key: taskKey(task.taskId), condition: when.and(when.eq("companyId", deps.companyId), when.notExists("closedAt"), when.notExists("closeOperationId")) },
    {
      kind: "update", key: location.workspaceKey,
      ops: [change.set("status", "BUSY"), change.set("activeOperationId", built.operation.id), change.set("fence", workspace.fence + 1), change.set("updatedAt", now)],
      condition: when.and(when.eq("status", "READY"), when.eq("activeOperationId", null), when.eq("fence", workspace.fence), when.eq("installPending", true)),
    },
    ...built.items,
    prepareWatchItem(deps.companyId, now, workspace.id, built.operation.id, task.taskId),
  ]);
  if (!applied.applied) return false;
  log(deps, { event: "task_flow.install_phase_started", workspaceId: workspace.id, operationId: built.operation.id });
  // Handed to its queue now; a relay from a timer does it too if this one is lost.
  await deps.outbox.relay({ companyId: deps.companyId, ids: [built.operation.id] }).catch((error: unknown) => log(deps, { event: "task_flow.relay_failed", error: error instanceof Error ? error.name : "unknown" }));
  return true;
}

/**
 * After a plan step or its check ended well: when the workflow now waits for its owner (or for the code) and nothing else holds the workspace, the install starts, so it runs while the person reads the plan. A task
 * that is closed, finished, blocked, or whose workspace is busy again (the check, a second planning run) is left alone: the next step that needs the install starts it.
 */
export async function startInstallAfterPlan(deps: TaskFlowDeps, operation: Pick<OperationRecord, "kind" | "workflowMode" | "workspaceId">, status: string): Promise<void> {
  if (operation.kind !== "task" || status !== "SUCCEEDED" || (operation.workflowMode !== "PLAN" && operation.workflowMode !== "PLAN_CRITIQUE")) return;
  const location = await locateWorkspace(deps, operation.workspaceId);
  const workspace = fromDocument<WorkspaceRecord>(location?.workspace);
  if (location === undefined || workspace?.installPending !== true || workspace.status !== "READY" || workspace.activeOperationId !== null) return;
  const taskId = (await deps.store.get(location.taskPointerKey()))?.["taskId"];
  const task = typeof taskId === "string" ? await readTask(deps, taskId) : undefined;
  const state = task?.workflow?.state;
  if (task === undefined || task.workspaceId !== workspace.id || task.workflow === undefined || state === "COMPLETE" || state === "BLOCKED") return;
  await startInstallPhase(deps, task, workspace);
}

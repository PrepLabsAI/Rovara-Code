// A task whose workspace volume was released (`parked-volumes.ts`) is prepared again before the next step runs on it. The step that needs the workspace calls `acceptStep`; when the workspace record says the volume was released, `acceptStep`
// starts this preparation instead (the same way it starts a pending install) and answers "waiting": the step is tried again when the preparation ends (`handlePrepareEnded` runs the task's due dispatch row), and by then the workspace has a machine
// with the repositories on it.
//
// The preparation is the task's own first preparation again: the same payload (the project's repositories, its meta repository, its two phases when it had them) on a new machine and a new, empty volume, pinned to the commit the task
// started from (`preparedBase`) and put back on the task's recorded pull request head (`resumeAt`). The worker clones each repository, checks it out at its pin (the base the manifest records, so the "before" reads stay there), then
// fetches the recorded head by its sha, checks it out detached and fails the preparation unless its tree is the recorded head tree. So the step that waited works on the code the pull request holds: a feedback review reads the
// working tree as it is and refuses any tree that is not the head's; a fix starts from that head. Only a merge of the base fetches the head from the code host itself. A task with no one recorded head and tree is not prepared again
// (the step is not started and the task is blocked in words that say why, `rePreparing`): never at the base in its place. The worker must list `prepare.resumeAt.v1`; an older one is refused with the plain "too old" words. Its success removes `volumeReleasedAt` (`workspaceAfterPrepare` in install-phase.ts);
// its failure is a failed preparation, and the workspace keeps the mark so the next try prepares it again. Unlike a first preparation's, it is NOT the task's end: the task keeps its start allowance and never gets `releasedAt` (`rePreparationKeepsTask`, install-phase.ts), and a step that was due is stopped with plain words (BLOCKED, so its place goes back through the park and Retry prepares again: `stopAfterFailedRePrepare`, stage-machine.ts).
import { PREPARE_PINNED_BEST_EFFORT_FEATURE, PREPARE_PINS_FEATURE, PREPARE_RESUME_AT_FEATURE, change, when, type PrepareResumeAt } from "@agentx/contracts";
import type { TaskFlowDeps } from "./deps.js";
import { buildOperation } from "./accept.js";
import { isInstallPhase } from "./install-phase.js";
import { taskKey } from "./keys.js";
import { prepareWatchItem } from "./prepare-watch.js";
import { workspaceOperations } from "./reads.js";
import { fromDocument, type OperationRecord, type TaskRecord, type WorkspaceRecord } from "./records.js";
import { iso, log } from "./support.js";
import { locateWorkspace, workspaceKeys } from "./workspace-location.js";

/** The line the preparation's timeline starts with. */
export const RE_PREPARE_STARTED_EVENT = "Preparing the workspace again: its saved copy was released while the task waited for you";

/** The task's own first preparations, oldest first: those of the workspace that are neither an install phase nor a re-preparation (a Stop of the first one, then a Retry, makes a second). */
async function firstPreparationsOf(deps: Pick<TaskFlowDeps, "store" | "companyId">, workspaceId: string): Promise<OperationRecord[]> {
  return (await workspaceOperations(deps, workspaceId))
    .filter((operation) => operation.kind === "prepare" && !isInstallPhase(operation) && operation.rePrepare !== true && operation.dispatch.payload["readOnly"] === undefined)
    .sort((a, b) => a.fence - b.fence);
}

/** The task's own first preparation: the oldest one. Undefined when it cannot be found. */
export async function firstPreparationOf(deps: Pick<TaskFlowDeps, "store" | "companyId">, workspaceId: string): Promise<OperationRecord | undefined> {
  return (await firstPreparationsOf(deps, workspaceId))[0];
}

/** One request id per state of the workspace (its fence), so a repeated start of the same preparation is the first one's duplicate. */
const requestIdOf = (workspace: Pick<WorkspaceRecord, "id" | "fence">): string => `agentx-re-prepare:${workspace.id}:${workspace.fence}`;

/**
 * Where a resumed workspace is put back: the task's ONE recorded pull request head, with the tree it holds (the recorded head tree; for a pull request recorded before its tree was kept, the reviewed tree of the candidate it holds, which
 * every transition keeps equal to it). Undefined when there is not exactly one, or its head or tree is not known: such a workspace is not prepared again (a step would run on the base and fail, or a fix be coded on it).
 */
export function resumeAtOf(workflow: TaskRecord["workflow"]): PrepareResumeAt | undefined {
  const requests = workflow?.pullRequests ?? [];
  if (requests.length !== 1) return undefined;
  const only = requests[0]!;
  const candidateTree = only.candidateDigest === workflow?.candidate?.digest ? workflow.candidate.repositories.find((repository) => repository.repositoryId === only.repositoryId)?.treeSha : undefined;
  const headTreeSha = only.headTreeSha ?? candidateTree;
  if (only.headSha === undefined || headTreeSha === undefined || !/^[a-f0-9]{40}$/u.test(only.headSha) || !/^[a-f0-9]{40}$/u.test(headTreeSha)) return undefined;
  return { repository: only.repositoryId, pullRequest: only.number, headSha: only.headSha, headTreeSha };
}

/**
 * Starts the preparation again on an idle workspace whose volume was released: one operation, the workspace held BUSY for it under the next fence, and a watch row so a lost start ends as a failed preparation does. Returns whether this
 * call started it; false for a workspace that is busy, not released, or closing, or that another call just started it on (nothing is written then).
 */
export async function startRePrepare(deps: TaskFlowDeps, task: Pick<TaskRecord, "taskId" | "developerId" | "provider" | "closedAt" | "closeOperationId" | "preparedBase" | "workflow">, workspace: WorkspaceRecord): Promise<boolean> {
  if (workspace.volumeReleasedAt === undefined || workspace.status !== "READY" || workspace.activeOperationId !== null || task.closedAt !== undefined || task.closeOperationId !== undefined) return false;
  const first = await firstPreparationOf(deps, workspace.id);
  if (first === undefined) {
    log(deps, { event: "task_flow.re_prepare_no_first_preparation", workspaceId: workspace.id });
    return false;
  }
  // The preparation is pinned to the commit the task started from (`preparedBase`, kept once by the first preparation), so the workspace is at the base its candidate, its checks and its pull request were made against, not at the
  // default branch's head of today. A task with no recorded base is never released (`parked-volumes.ts`); if one is asked here all the same, it waits rather than start from another base.
  const base = task.preparedBase;
  if (base === undefined || base.length === 0) {
    log(deps, { event: "task_flow.re_prepare_no_base", workspaceId: workspace.id });
    return false;
  }
  // And it is put back on the task's recorded pull request head (the code every step after the release works on). With no one known head and tree it waits, as a task with no base does; the base alone is never a resume.
  const resumeAt = resumeAtOf(task.workflow);
  if (resumeAt === undefined || !base.some((entry) => entry.repositoryId === resumeAt.repository)) {
    log(deps, { event: "task_flow.re_prepare_no_pull_request_head", workspaceId: workspace.id });
    return false;
  }
  const location = await workspaceKeys(deps, workspace.id);
  const requestId = requestIdOf(workspace);
  if (await deps.store.get(location.operationRequestKey(workspace.ownerKey, requestId)) !== undefined) return false;
  const now = iso(deps);
  const payload = { ...(JSON.parse(JSON.stringify(first.dispatch.payload)) as typeof first.dispatch.payload), pins: base.map((entry) => ({ repository: entry.repositoryId, commit: entry.baseCommitSha })), resumeAt: [{ ...resumeAt }] };
  const built = buildOperation(deps, {
    workspace: { pk: workspace.pk, id: workspace.id, ownerKey: workspace.ownerKey, fence: workspace.fence + 1 },
    kind: "prepare", requestId, now, firstEvent: RE_PREPARE_STARTED_EVENT, marks: { rePrepare: true, ...(task.workflow === undefined ? {} : { rePrepareFor: task.workflow.revision }) },
    dispatch: { kind: "prepare", projectRevision: first.dispatch.projectRevision, payload, requires: [...new Set([...(first.dispatch.requires ?? []), PREPARE_PINS_FEATURE, PREPARE_PINNED_BEST_EFFORT_FEATURE, PREPARE_RESUME_AT_FEATURE])] },
    requester: { personId: task.developerId, provider: task.provider },
  });
  const applied = await deps.store.transact([
    { kind: "check", key: taskKey(task.taskId), condition: when.and(when.eq("companyId", deps.companyId), when.notExists("closedAt"), when.notExists("closeOperationId")) },
    {
      kind: "update", key: location.workspaceKey,
      ops: [change.set("status", "BUSY"), change.set("activeOperationId", built.operation.id), change.set("fence", workspace.fence + 1), change.set("updatedAt", now)],
      condition: when.and(when.eq("status", "READY"), when.eq("activeOperationId", null), when.eq("fence", workspace.fence), when.exists("volumeReleasedAt")),
    },
    ...built.items,
    prepareWatchItem(deps.companyId, now, workspace.id, built.operation.id, task.taskId),
  ]);
  if (!applied.applied) return false;
  log(deps, { event: "task_flow.re_prepare_started", workspaceId: workspace.id, operationId: built.operation.id, taskId: task.taskId });
  await deps.outbox.relay({ companyId: deps.companyId, ids: [built.operation.id] }).catch((error: unknown) => log(deps, { event: "task_flow.relay_failed", error: error instanceof Error ? error.name : "unknown" }));
  return true;
}

/** The line the timeline starts with when a first preparation a person stopped is started again by their Retry. */
export const FIRST_PREPARE_AGAIN_EVENT = "Starting the workspace again: you stopped the task while it was starting";

/**
 * A Stop while the task's first preparation ran leaves the workspace PREPARATION_FAILED with the task still holding its place (`stoppedFirstPreparation`), and its first step blocked. The step's Retry starts that first preparation again: the
 * same payload as the first one (it is not pinned: the task has no base yet), one new operation under the next fence, the workspace held for it, and a watch row. The step waits for it as it did the first time and starts when it ends. The machine
 * comes from the dispatcher, as for any preparation (the same queue, capacity and money checks). Returns whether this call started it; false for a workspace that is not one a person's Stop left (a failed preparation is never started again), or
 * one another call just started.
 */
export async function startFirstPrepareAgain(deps: TaskFlowDeps, task: Pick<TaskRecord, "taskId" | "developerId" | "provider" | "closedAt" | "closeOperationId">, workspace: WorkspaceRecord): Promise<boolean> {
  if (workspace.status !== "PREPARATION_FAILED" || workspace.volumeReleasedAt !== undefined || workspace.activeOperationId !== null || task.closedAt !== undefined || task.closeOperationId !== undefined) return false;
  const preparations = await firstPreparationsOf(deps, workspace.id);
  const first = preparations[0];
  if (first === undefined || preparations.at(-1)?.status !== "CANCELLED") return false;
  const location = await workspaceKeys(deps, workspace.id);
  const requestId = `agentx-first-prepare-again:${workspace.id}:${workspace.fence}`;
  if (await deps.store.get(location.operationRequestKey(workspace.ownerKey, requestId)) !== undefined) return false;
  const now = iso(deps);
  const built = buildOperation(deps, {
    workspace: { pk: workspace.pk, id: workspace.id, ownerKey: workspace.ownerKey, fence: workspace.fence + 1 },
    kind: "prepare", requestId, now, firstEvent: FIRST_PREPARE_AGAIN_EVENT,
    dispatch: { kind: "prepare", projectRevision: first.dispatch.projectRevision, payload: JSON.parse(JSON.stringify(first.dispatch.payload)) as typeof first.dispatch.payload, ...(first.dispatch.requires === undefined ? {} : { requires: [...first.dispatch.requires] }) },
    requester: { personId: task.developerId, provider: task.provider },
  });
  const applied = await deps.store.transact([
    // The task still holds its place (the Stop kept it): a task whose place was given back (a stop from before that rule) is not started again, and its Retry says so.
    { kind: "check", key: taskKey(task.taskId), condition: when.and(when.eq("companyId", deps.companyId), when.notExists("closedAt"), when.notExists("closeOperationId"), when.notExists("releasedAt")) },
    {
      kind: "update", key: location.workspaceKey,
      ops: [change.set("status", "PREPARING"), change.set("activeOperationId", built.operation.id), change.set("fence", workspace.fence + 1), change.set("updatedAt", now)],
      condition: when.and(when.eq("status", "PREPARATION_FAILED"), when.eq("activeOperationId", null), when.eq("fence", workspace.fence), when.notExists("volumeReleasedAt")),
    },
    ...built.items,
    prepareWatchItem(deps.companyId, now, workspace.id, built.operation.id, task.taskId),
  ]);
  if (!applied.applied) return false;
  log(deps, { event: "task_flow.first_prepare_again_started", workspaceId: workspace.id, operationId: built.operation.id, taskId: task.taskId });
  await deps.outbox.relay({ companyId: deps.companyId, ids: [built.operation.id] }).catch((error: unknown) => log(deps, { event: "task_flow.relay_failed", error: error instanceof Error ? error.name : "unknown" }));
  return true;
}

/**
 * The step gate's question for an idle workspace: was its volume released while its task waited on a person? If so the preparation is started again (the step is tried again when it ends)
 * and the answer is true, so the step waits. False for any workspace that still has its volume.
 */
export async function rePreparing(deps: TaskFlowDeps, task: TaskRecord, workspace: WorkspaceRecord): Promise<boolean | typeof RE_PREPARE_NO_HEAD> {
  if (workspace.volumeReleasedAt === undefined) return false;
  // No one recorded pull request head and tree to put the workspace back on: it is never prepared again (never at the base in its place), and the step does not wait for a preparation that will not come; the caller says so.
  const resumeAt = resumeAtOf(task.workflow);
  if (resumeAt === undefined || task.preparedBase?.some((entry) => entry.repositoryId === resumeAt.repository) !== true) return RE_PREPARE_NO_HEAD;
  await startRePrepare(deps, task, workspace);
  return true;
}

/** `rePreparing`'s answer for a released workspace with no one recorded pull request head and tree: the step is not started, and the task is blocked with `RE_PREPARE_NO_HEAD_TASK`. */
export const RE_PREPARE_NO_HEAD = "no_pull_request_head" as const;
/** What a task says when its released workspace cannot be prepared again because Rovara has no one recorded pull request head to put it back on. Its work is on its pull request, which stays as it is. */
export const RE_PREPARE_NO_HEAD_TASK = "Rovara can't set up this task's workspace again: its saved copy was released, and Rovara has no one pull request head to put it back on. Its work is on its pull request, which stays as it is. Close the task, or start a new one.";

/** A task whose workspace could not be set up again after it was released while the task waited for you (it has its work on a pull request): the words its block says, and what a person's action is refused with while the workspace stays failed. */
export const REPREPARE_FAILED_TASK = "Rovara couldn't set up this task's workspace again. Try again, or close the task.";

/** A workspace whose preparation made again failed: it is PREPARATION_FAILED and still says its volume was released. */
export const rePrepareFailed = (workspace: Pick<WorkspaceRecord, "status" | "volumeReleasedAt">): boolean => workspace.status === "PREPARATION_FAILED" && workspace.volumeReleasedAt !== undefined;

/**
 * Records, when a preparation made again fails, the workflow revision of the step that waited for it (`rePrepareFor`; for a preparation that carries none, the revision the task is at), so the step that waited is dropped as a
 * failed preparation's steps are, while a step written later, or a person's action, opens the workspace to try again: `reopenFailedRePrepare`. Written once per failure: a repeated result of the same failure never moves it. A write
 * that fails is NOT swallowed: the stop of the waiting step needs the note, so the result is sent again, and the sweep that finds the step's row does it too (`stopForFailedRePrepare`, stage-machine.ts).
 */
export async function noteRePrepareFailed(deps: TaskFlowDeps, task: Pick<TaskRecord, "taskId" | "workspaceId" | "workflow">, operation: Pick<OperationRecord, "rePrepare" | "rePrepareFor">): Promise<void> {
  const revision = operation.rePrepareFor ?? task.workflow?.revision;
  if (operation.rePrepare !== true || revision === undefined) return;
  const location = await workspaceKeys(deps, task.workspaceId);
  const written = await deps.store.update({ key: location.workspaceKey, ops: [change.set("rePrepareFailedRevision", revision), change.set("updatedAt", iso(deps))], condition: when.and(when.eq("status", "PREPARATION_FAILED"), when.exists("volumeReleasedAt"), when.notExists("rePrepareFailedRevision")) });
  if (written.applied) log(deps, { event: "task_flow.re_prepare_failed", taskId: task.taskId, workspaceId: task.workspaceId });
}

/**
 * The failures in a row of the preparation made again for the merge of the base that is due for `headSha`, with the failure of `failed` counted: kept on the workspace record (`rePrepareFailures`), once per preparation (the
 * result of one failure sent again, or the sweep after it, counts it once), voided by a new head and removed by a success (`workspaceAfterPrepare`). A count left by an older broker's success (which does not remove it) is
 * voided too: a preparation made again that succeeded after the last counted failure ends the run of failures. A record that is missing or unreadable counts as none, which only means more tries. The write holds only while the
 * workspace still shows this very failure (PREPARATION_FAILED at the failed run's fence); undefined when it no longer does (the caller leaves the merge as it is: the next result or sweep reads it again). A write that fails is not
 * swallowed: the stop is tried again with the result or the sweep.
 */
export async function countRePrepareFailure(deps: TaskFlowDeps, workspace: Pick<WorkspaceRecord, "id" | "rePrepareFailures">, headSha: string, failed: Pick<OperationRecord, "id" | "fence">, max: number): Promise<number | undefined> {
  const kept = workspace.rePrepareFailures;
  const readable = kept !== undefined && kept !== null && typeof kept === "object" && kept.headSha === headSha && Number.isSafeInteger(kept.count) && kept.count >= 0;
  if (readable && kept.operationId === failed.id) return Math.min(max, kept.count);
  const succeededSince = readable && typeof kept.fence === "number" && (await workspaceOperations(deps, workspace.id)).some((operation) => operation.kind === "prepare" && operation.rePrepare === true && operation.status === "SUCCEEDED" && operation.fence > kept.fence!);
  const count = Math.min(max, (readable && !succeededSince ? kept.count : 0) + 1);
  const location = await workspaceKeys(deps, workspace.id);
  const written = await deps.store.update({
    key: location.workspaceKey, ops: [change.set("rePrepareFailures", { headSha, count, operationId: failed.id, fence: failed.fence })],
    condition: when.and(when.eq("status", "PREPARATION_FAILED"), when.eq("fence", failed.fence)),
  });
  return written.applied ? count : undefined;
}

/**
 * Opens a workspace whose preparation made again failed (READY, still released), so the next step on it prepares it again. A person's action passes no revision and always opens it; a waiting step passes the revision it was written for and
 * opens it only when that is later than the one the failure happened at (the step that waited for the failed preparation is dropped, and it never starts the preparation again by itself). Undefined when the workspace is not such a workspace, the
 * step is that old one, or the workspace changed meanwhile.
 */
export async function reopenFailedRePrepare(deps: TaskFlowDeps, workspace: WorkspaceRecord, stepRevision?: number): Promise<WorkspaceRecord | undefined> {
  if (!rePrepareFailed(workspace) || workspace.activeOperationId !== null) return undefined;
  // A step reopens it only when it is later than the failure; with no revision noted (the note failed to write) a step is never known to be later, so only a person's action opens it.
  if (stepRevision !== undefined && (workspace.rePrepareFailedRevision === undefined || stepRevision <= workspace.rePrepareFailedRevision)) return undefined;
  const location = await workspaceKeys(deps, workspace.id);
  const now = iso(deps);
  const opened = await deps.store.update({
    key: location.workspaceKey, ops: [change.set("status", "READY"), change.remove("rePrepareFailedRevision"), change.set("updatedAt", now)],
    condition: when.and(when.eq("status", "PREPARATION_FAILED"), when.eq("activeOperationId", null), when.eq("fence", workspace.fence), when.exists("volumeReleasedAt")),
  }).then((written) => written.applied, () => false);
  if (!opened) return undefined;
  log(deps, { event: "task_flow.re_prepare_reopened", workspaceId: workspace.id });
  return fromDocument<WorkspaceRecord>((await locateWorkspace(deps, workspace.id))?.workspace);
}

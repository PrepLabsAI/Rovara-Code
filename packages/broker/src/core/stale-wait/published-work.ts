// "Is anything of this task's work unpublished?", asked before the stale-wait sweep closes a task. Never closes without a POSITIVE answer; anything else is `unchecked` and the task is left to its owner (one last reminder).
//
// How the MANUAL close checks today (close-inspection.ts): the guarded close needs a retained inspection of the workspace made by a `CloseInspectionProvider` (the worker's `inspectWorkspaceForClose`: uncommitted changes, new files,
// commits or a branch not pushed). That provider is a port NOTHING WIRES on the deployed core yet (the guarded close is refused in core-host/dev-routes.ts for the same reason), and the plain close (closeLoadedTask) checks nothing.
// So this check asks, in order, the same question from every source that can answer it positively:
//   0. (PV2, owner 2026-12-23) Never `clean` for a task whose pull request is OPEN only by the merge observation's confirm fact (`confirmedOpenOnly`): its volume may be released, but it is never stale-closed.
//   1. A retained inspection, when the host wires the provider: exactly the manual path (`readCloseSnapshot`). It can say `unpublished` (never closed) as well as `clean`.
//   2. The workspace's volume was released while the task waited (`volumeReleasedAt`, core/task-flow/parked-volumes.ts): that is only ever done for a task whose work is all published, so it is published by definition.
//   3. What the workflow recorded (the same rule the volume release uses): nothing was ever built (planning and understanding only read), or ONE open pull request holds exactly the reviewed code of a one-repository workspace and
//      nothing is being changed. Both need the workspace to be idle.
// A live inspection is never started here: the close operation that would carry it exists only in the guarded close, whose provider is not wired. When it is, step 1 answers, and a stale close never closes without it saying `clean`.
import type { TaskCaller, TaskFlowDeps } from "../task-flow/deps.js";
import { readCloseSnapshot } from "../task-flow/close-inspection.js";
import { workspaceOperations } from "../task-flow/reads.js";
import type { TaskRecord } from "../task-flow/records.js";
import { readWorkspace } from "../task-flow/stage-machine.js";

export type PublishedWork = "clean" | "unpublished" | "unchecked";
/** Who the retained-inspection read names: the sweep, not a person. */
const STALE_WAIT_ACTOR = "stale-wait";

type Workflow = NonNullable<TaskRecord["workflow"]>;
/** Stages where a workflow has produced no code: planning and understanding only read. */
const READ_ONLY_STAGES: ReadonlySet<string> = new Set(["UNDERSTAND", "PLAN", "PLAN_CRITIQUE", "PLAN_REVIEW"]);
const PLANNING_MODES: ReadonlySet<string> = new Set(["UNDERSTAND", "PLAN", "PLAN_CRITIQUE", "REVIEW", "FEEDBACK_REVIEW"]);

/** Planning only: no candidate, pull request, check, review, fix or merge of the base was ever recorded. */
const builtNothing = (workflow: Workflow): boolean => workflow.candidate === undefined && (workflow.pullRequests ?? []).length === 0 && workflow.verification === undefined && (workflow.reviews ?? []).length === 0
  && workflow.fixSource === undefined && workflow.branchSync === undefined;

/** Waiting for the merge with nothing being changed, and ONE open pull request holding exactly the reviewed code of a ONE-repository workspace. */
function onePullRequestHoldsAll(workflow: Workflow): boolean {
  if (workflow.stage !== "WAIT_FOR_MERGE" || workflow.state !== "WAITING" || workflow.fixSource !== undefined || workflow.branchSync !== undefined) return false;
  const requests = workflow.pullRequests ?? [], candidate = workflow.candidate;
  if (candidate === undefined || candidate.repositories?.length !== 1 || requests.length !== 1) return false;
  const only = requests[0]!;
  return only.state === "OPEN" && only.headSha !== undefined && only.candidateDigest === candidate.digest;
}

/** Whether the workflow's own record shows all its work published (step 3). */
export function recordedAsPublished(workflow: Workflow): "nothing_to_publish" | "work_published" | undefined {
  if (READ_ONLY_STAGES.has(workflow.stage)) return builtNothing(workflow) ? "nothing_to_publish" : undefined;
  return onePullRequestHoldsAll(workflow) ? "work_published" : undefined;
}

/** A coding, publishing or maintaining run of the workspace: nothing but planning may have run on a workspace judged as having nothing to publish. */
async function builtAnything(flow: TaskFlowDeps, workspaceId: string): Promise<boolean> {
  return (await workspaceOperations(flow, workspaceId)).some((operation) => operation.kind === "publish" || operation.kind === "maintain" || (operation.kind === "task" && operation.workflowMode !== undefined && !PLANNING_MODES.has(operation.workflowMode)));
}

/** Step 1: the retained inspection, as the manual guarded close reads it. Undefined: none retained (a later step may still answer). */
async function inspected(flow: TaskFlowDeps, task: TaskRecord): Promise<"clean" | "unpublished" | undefined> {
  if (flow.closeInspection === undefined) return undefined;
  const caller: TaskCaller = { principal: { companyId: flow.companyId, personId: STALE_WAIT_ACTOR, displayName: "Rovara", roles: [], provider: "system" }, client: "system" };
  try {
    const snapshot = await readCloseSnapshot(flow, caller, task, "close");
    if (snapshot === undefined) return undefined;
    return snapshot.preview.unpublished.length > 0 || !snapshot.inspection.safeToClose ? "unpublished" : "clean";
  } catch {
    return undefined;
  }
}

/**
 * PV2 (owner 2026-12-23): the task's one pull request is OPEN only by the merge observation's confirm fact (`pullRequestOpenConfirmed`, written when the host showed a never-observed pull request open at exactly the recorded head), and
 * Rovara has not pushed to it since (its recorded head is still the confirmed one). Such a task's volume may be released, but the stale-wait close never acts on it: no "closes tomorrow" notice, no close, its pull request left open. A task
 * whose pull request Rovara pushed to after the confirm (a fix, a merge of the base: another recorded head) is published the normal way and judged as before.
 */
export function confirmedOpenOnly(task: Pick<TaskRecord, "workflow" | "pullRequestOpenConfirmed">): boolean {
  const confirmed = task.pullRequestOpenConfirmed;
  if (confirmed === undefined) return false;
  return (task.workflow?.pullRequests ?? []).some((pullRequest) => pullRequest.repositoryId === confirmed.repositoryId && pullRequest.number === confirmed.number && pullRequest.headSha === confirmed.headSha);
}

/** What the existing close check says of the task's workspace: `clean`, `unpublished`, or `unchecked` (nothing positive says the work is published). Never throws. */
export async function publishedWorkCheck(flow: TaskFlowDeps, task: TaskRecord): Promise<PublishedWork> {
  // Before every source (a released volume included): a task OPEN only by the confirm fact is never one the stale-wait close acts on (`confirmedOpenOnly`); it gets the one last reminder, as before PV2.
  if (confirmedOpenOnly(task)) return "unchecked";
  const retained = await inspected(flow, task);
  if (retained !== undefined) return retained;
  try {
    const workspace = await readWorkspace(flow, task.workspaceId);
    // A workspace that is busy, closing or gone is not one to judge from records.
    if (workspace === undefined || workspace.companyId !== flow.companyId || workspace.status !== "READY" || workspace.activeOperationId !== null) return "unchecked";
    if ((workspace as { volumeReleasedAt?: unknown }).volumeReleasedAt !== undefined) return "clean";
    const reason = task.workflow === undefined ? undefined : recordedAsPublished(task.workflow);
    if (reason === undefined) return "unchecked";
    return reason === "nothing_to_publish" && await builtAnything(flow, task.workspaceId) ? "unchecked" : "clean";
  } catch {
    return "unchecked";
  }
}

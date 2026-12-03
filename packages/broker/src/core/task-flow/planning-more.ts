// The approval of the card "Planning needs more than expected" (see `planning-allowance.ts`), kept apart from it because running the stopped step again is the Retry, which reads the stage machine.
import { agentXError, change, when } from "@agentx/contracts";
import { stageAudit } from "./admission.js";
import type { TaskFlowDeps } from "./deps.js";
import { planningMoreMicros, waitsForPlanningMore } from "./planning-allowance.js";
import { readTask } from "./reads.js";
import { retryBlockedStep } from "./retry.js";
import { taskKey } from "./keys.js";

/**
 * The approval of the card: adds one planning allowance to the task's limit (once for the stop it answers, however many times it is pressed) and runs the stopped step again. Throws a refusal in words when the task no longer waits
 * on it or the maximum leaves no room. The caller has checked who may approve. The emergency stop and the task's maximum are not touched: the added room is under the maximum, and the retry is held to the task's live cap like any Retry.
 */
export async function allowMorePlanning(deps: TaskFlowDeps, taskId: string, by: { personId: string }): Promise<void> {
  const task = await readTask(deps, taskId);
  if (task === undefined || !waitsForPlanningMore(task) || task.workflow === undefined) throw agentXError("CHANGE_STALE", "This is no longer waiting for you.");
  const revision = task.workflow.revision;
  if (task.planningMoreRevision !== revision) {
    const more = await planningMoreMicros(deps, task);
    if (more === undefined) throw agentXError("BUDGET_EXCEEDED", "This task is already at the most it may be allowed. Close it, or start a new task.", { reason: "over_limit", writes: "none" });
    const raised = await deps.store.transact([
      {
        kind: "update", key: taskKey(taskId),
        ops: [change.set("taskLimitMicros", task.taskLimitMicros! + more), change.set("planningMoreRevision", revision), change.set("updatedAt", (deps.now?.() ?? new Date()).toISOString())],
        condition: when.and(when.eq("taskLimitMicros", task.taskLimitMicros!), when.eq(["workflow", "revision"], revision), when.notExists("closedAt")),
      },
      ...stageAudit(deps, { eventId: `task.planning_more_allowed:${taskId}:${String(revision)}`, actor: { type: "person", id: by.personId }, action: "task.planning_more_allowed", subject: { type: "task", id: taskId }, details: { revision } }),
    ]);
    if (!raised.applied) throw agentXError("CHANGE_STALE", "This changed since you read it. Read the latest and try again.");
  }
  await retryBlockedStep(deps, taskId, revision, undefined, by.personId);
}

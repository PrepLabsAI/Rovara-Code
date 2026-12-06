// Continue after a spending stop (beta 2026-12-06): "Continue after a spending stop doesn't work after plan approval". Approving a plan freezes the task's limit on the task (`task-limit.ts`, `taskLimitMicros`), and the one cap every
// spend check reads (`taskCapOf`) is the LOWER of that frozen figure and the task's maximum (the install's net, the project's own task limit, the company's). The stop's words say "raise it on Spending limits; then choose Continue",
// but raising the maximum never moved the frozen figure, so the frozen one kept winning, the round check still said "used its run limit", and Continue could not work.
// The fix: a person's move on a task that a task limit stopped (`task` or `project_task`) lifts the frozen figure to the task's maximum as it is NOW, if that is higher, and the cap checks that follow read it. It lowers nothing, never
// goes past the maximum (so it is never a new ceiling), never touches a task that is not stopped by its own limit, and is written once per figure (conditioned on the frozen figure it read).
import { MAX_RUN_LIMIT_USD, change, when, workflowStopOf } from "@agentx/contracts";
import { stageAudit } from "./admission.js";
import type { TaskFlowDeps } from "./deps.js";
import { taskKey } from "./keys.js";
import { inPlanningPhase } from "./planning-allowance.js";
import type { TaskRecord } from "./records.js";

/** The stops whose figure is the task's own limit: the ones a raised Spending limit answers. */
const TASK_LIMIT_STOPS: ReadonlySet<string> = new Set(["task", "project_task"]);

/**
 * Lifts the task's frozen limit to its maximum when the task is blocked by a stop of its own limit and the maximum is higher. Never throws: a read or write that does not work leaves the figure as it was (the cap check that follows
 * then refuses as it always did). `by` is the person whose move this is, for the audit line.
 */
export async function liftFrozenLimitOnContinue(deps: TaskFlowDeps, task: TaskRecord, by?: string): Promise<boolean> {
  try {
    const frozen = task.taskLimitMicros;
    const workflow = task.workflow;
    if (frozen === undefined || workflow === undefined || task.closedAt !== undefined || deps.taskMaximumUsd === undefined || inPlanningPhase(task)) return false;
    const stop = workflowStopOf(workflow);
    if (stop === undefined || !TASK_LIMIT_STOPS.has(stop.limit)) return false;
    const maximumUsd = await deps.taskMaximumUsd(task);
    if (maximumUsd === undefined || !Number.isFinite(maximumUsd) || maximumUsd < 0) return false;
    const lifted = Math.round(Math.min(maximumUsd, MAX_RUN_LIMIT_USD) * 1_000_000);
    if (!Number.isSafeInteger(lifted) || lifted <= frozen) return false;
    // The figure is read again inside the write, so two presses (or a press and a plan change) cannot lift over one another; the plan's shown figures follow the limit, as they do where it is frozen.
    const estimate = (task as unknown as Record<string, unknown>)["runEstimate"] as Record<string, unknown> | undefined;
    const written = await deps.store.transact([
      {
        kind: "update", key: taskKey(task.taskId),
        ops: [change.set("taskLimitMicros", lifted), ...(estimate === undefined ? [] : [change.set("runEstimate", { ...estimate, runLimitUsd: lifted / 1_000_000, stopAtUsd: lifted / 1_000_000 })]), change.set("updatedAt", (deps.now?.() ?? new Date()).toISOString())],
        condition: when.and(when.eq("taskLimitMicros", frozen), when.eq(["workflow", "revision"], workflow.revision), when.notExists("closedAt")),
      },
      ...stageAudit(deps, { eventId: `task.limit_lifted:${task.taskId}:${String(workflow.revision)}`, actor: { type: "person", id: by ?? "owner" }, action: "task.limit_lifted", subject: { type: "task", id: task.taskId }, details: { fromMicros: frozen, toMicros: lifted } }),
    ]);
    return written.applied;
  } catch {
    return false;
  }
}

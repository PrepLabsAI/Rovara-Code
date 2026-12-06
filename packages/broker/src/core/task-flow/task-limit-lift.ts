// Continue after a spending stop (beta 2026-12-06): "Continue after a spending stop doesn't work after plan approval". Approving a plan freezes the task's limit on the task (`task-limit.ts`, `taskLimitMicros`), and the one cap every
// spend check reads (`taskCapOf`) is the LOWER of that frozen figure and the task's maximum (the install's net, the project's own task limit, the company's). The stop's words say "raise it on Spending limits; then choose Continue",
// but raising the maximum never moved the frozen figure, so the frozen one kept winning, the round check still said "used its run limit", and Continue could not work.
// The fix, held to the owner's rule for going on past a limit (decision 2026-12-06, "Keep going"): a person's move on a task that a task limit stopped (`task` or `project_task`) adds ONE step to the frozen figure: half the task's
// first limit (the figure without what earlier steps added), at least $5, never past the task's maximum as it is NOW nor the hard maximum. The task's owner may take it up to twice its first limit; past that only a company owner or
// admin may (an owner's press then takes what is left up to twice, or is refused in words when nothing is). It lowers nothing, never touches a task that is not stopped by its own limit, adds once per stop (the stop's workflow
// revision is kept), and every step is a `task.limit_lifted` audit record in the same write.
// The fields it keeps (`keepGoingAddedMicros`, `keepGoingRevision`) are the ones the flat-ceiling lane's "Keep going" card keeps (feat/cost-ceiling-1206), so either can follow the other; a plan approval clears them
// (`planningEndedOps`), since the approved plan's limit is a new first limit.
import { MAX_RUN_LIMIT_USD, agentXError, change, when, workflowStopOf } from "@agentx/contracts";
import { stageAudit } from "./admission.js";
import type { TaskFlowDeps } from "./deps.js";
import { taskKey } from "./keys.js";
import { inPlanningPhase } from "./planning-allowance.js";
import type { TaskRecord } from "./records.js";

/** The stops whose figure is the task's own limit: the ones a raised Spending limit answers. */
const TASK_LIMIT_STOPS: ReadonlySet<string> = new Set(["task", "project_task"]);
/** One step adds this share of the task's first limit, never less than `LIFT_MIN_MICROS`. */
export const LIFT_SHARE = 0.5;
export const LIFT_MIN_MICROS = 5_000_000;
/** The task's owner may go on until the limit reaches this many times its first limit; past it only a company owner or admin may. */
export const LIFT_OWNER_MULTIPLE = 2;

/** The words a press is refused with when only a company owner or admin may let the task go on. */
export const LIFT_NEEDS_ADMIN = "This would take the task past twice its first spending limit, so only a company owner or admin can let it go on. Ask one of them, or close the task.";

const safeMicros = (value: unknown): number | undefined => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined);

/**
 * Adds one step to the task's frozen limit when the task is blocked by a stop of its own limit and its maximum leaves room. Never throws, except the refusal in words when the step needs a company owner or admin and `by` is
 * not one (`companyAdmin`): a read or write that does not work leaves the figure as it was (the cap check that follows then refuses as it always did). `by` is the person whose move this is, for the audit line.
 */
export async function liftFrozenLimitOnContinue(deps: TaskFlowDeps, task: TaskRecord, by?: string, options: { companyAdmin?: boolean } = {}): Promise<boolean> {
  const step = await liftStepOf(deps, task).catch(() => undefined);
  if (step === undefined) return false;
  const lifted = options.companyAdmin === true ? step.wanted : Math.min(step.wanted, step.ownerMost);
  if (lifted <= step.frozen) throw agentXError("FORBIDDEN", LIFT_NEEDS_ADMIN, { writes: "none" });
  try {
    const { workflow } = step;
    // The figure and the stop are read again inside the write, so two presses (or a press and a plan change) cannot lift over one another; the plan's shown figures follow the limit, as they do where it is frozen.
    const estimate = (task as unknown as Record<string, unknown>)["runEstimate"] as Record<string, unknown> | undefined;
    const added = step.added + (lifted - step.frozen);
    const written = await deps.store.transact([
      {
        kind: "update", key: taskKey(task.taskId),
        ops: [change.set("taskLimitMicros", lifted), change.set("keepGoingAddedMicros", added), change.set("keepGoingRevision", workflow.revision),
          ...(estimate === undefined ? [] : [change.set("runEstimate", { ...estimate, runLimitUsd: lifted / 1_000_000, stopAtUsd: lifted / 1_000_000 })]), change.set("updatedAt", (deps.now?.() ?? new Date()).toISOString())],
        condition: when.and(when.eq("taskLimitMicros", step.frozen), when.eq(["workflow", "revision"], workflow.revision), when.notExists("closedAt")),
      },
      ...stageAudit(deps, { eventId: `task.limit_lifted:${task.taskId}:${String(workflow.revision)}`, actor: { type: "person", id: by ?? "owner" }, action: "task.limit_lifted", subject: { type: "task", id: task.taskId },
        details: { fromMicros: step.frozen, toMicros: lifted, addedMicros: lifted - step.frozen, firstLimitMicros: step.first, answerer: lifted > step.ownerMost ? "company_admin" : "task_owner" } }),
    ]);
    return written.applied;
  } catch {
    return false;
  }
}

/** The step one press may add, or undefined when the task is not one a press lifts (not stopped by its own limit, closed, in planning, already lifted for this stop, no maximum or no room under it). */
async function liftStepOf(deps: TaskFlowDeps, task: TaskRecord): Promise<{ frozen: number; added: number; first: number; wanted: number; ownerMost: number; workflow: NonNullable<TaskRecord["workflow"]> } | undefined> {
  const frozen = safeMicros(task.taskLimitMicros);
  const workflow = task.workflow;
  if (frozen === undefined || frozen === 0 || workflow === undefined || task.closedAt !== undefined || deps.taskMaximumUsd === undefined || inPlanningPhase(task)) return undefined;
  const stop = workflowStopOf(workflow);
  if (stop === undefined || !TASK_LIMIT_STOPS.has(stop.limit) || task.keepGoingRevision === workflow.revision) return undefined;
  const maximumUsd = await deps.taskMaximumUsd(task);
  if (maximumUsd === undefined || !Number.isFinite(maximumUsd) || maximumUsd < 0) return undefined;
  const most = Math.round(Math.min(maximumUsd, MAX_RUN_LIMIT_USD) * 1_000_000);
  const keptAdded = safeMicros(task.keepGoingAddedMicros) ?? 0;
  const added = keptAdded < frozen ? keptAdded : 0;
  const first = frozen - added;
  const wanted = Math.min(frozen + Math.max(LIFT_MIN_MICROS, Math.round(first * LIFT_SHARE)), most);
  if (!Number.isSafeInteger(wanted) || wanted <= frozen) return undefined;
  return { frozen, added, first, wanted, ownerMost: first * LIFT_OWNER_MULTIPLE, workflow };
}

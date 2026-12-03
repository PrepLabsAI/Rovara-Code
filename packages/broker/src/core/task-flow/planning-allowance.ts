// The planning allowance (owner decision 2026-12-03, "Ask to allow more"). A task starts with a limit that covers its planning (`taskLimitMicros`, one allowance: `planningAllowanceMicros`); approving the plan freezes
// a new limit from the plan (`task-limit.ts`), so the allowance only matters until then. Three things add to it before that, each by exactly one allowance and never past the task's maximum (the install's safety net, the
// project's own limit, the hard ceiling):
//   - a plan a person sends back (`reject`: another planning run is paid for);
//   - a re-plan the plan check asks for (a blocking point sends the plan back to the planner once);
//   - the decision "Planning needs more than expected: allow up to $X more?" when planning stops at its limit: the task waits on that card, whose approval adds one allowance and runs the stopped step again, and whose close ends the task.
// The stop that waits on the card has its own limit kind (`planning`), so its words name the card and never send a person to Spending limits.
import { MAX_RUN_LIMIT_USD, change, readStop, workflowStopOf, type Stop, type UpdateOp as ChangeOp } from "@agentx/contracts";
import type { TaskFlowDeps } from "./deps.js";
import type { TaskRecord } from "./records.js";

/** The steps before a plan is approved, where a task's limit is still its planning allowance. */
const PLANNING_STAGES: ReadonlySet<string> = new Set(["UNDERSTAND", "PLAN", "PLAN_CRITIQUE", "PLAN_REVIEW"]);

type Planning = Pick<TaskRecord, "taskLimitMicros" | "planningAllowanceMicros"> & { workflow?: { stage: string } | undefined };

/** Whether the task's limit is still its planning allowance: it kept one, has a limit, and its plan is not yet approved. */
export const inPlanningPhase = (task: Planning): boolean =>
  task.planningAllowanceMicros !== undefined && task.taskLimitMicros !== undefined && task.workflow !== undefined && PLANNING_STAGES.has(task.workflow.stage);

/** How much room is left under the most the task's limit may be, in micro-dollars (zero or less: none). An unreadable maximum leaves the hard ceiling alone; the spend checks still hold the task to its real cap. */
async function roomMicros(flow: Pick<TaskFlowDeps, "taskMaximumUsd">, task: TaskRecord & { taskLimitMicros: number }): Promise<number> {
  const maximumUsd = await flow.taskMaximumUsd?.(task).catch(() => undefined);
  const maximum = maximumUsd !== undefined && Number.isFinite(maximumUsd) && maximumUsd >= 0 ? Math.round(maximumUsd * 1_000_000) : Infinity;
  return Math.min(MAX_RUN_LIMIT_USD * 1_000_000, maximum) - task.taskLimitMicros;
}

/** One more planning allowance in micro-dollars: the allowance itself, or what is left under the maximum when that is less. Undefined when the task is past its planning, or the maximum leaves no room. */
export async function planningMoreMicros(flow: Pick<TaskFlowDeps, "taskMaximumUsd">, task: TaskRecord): Promise<number | undefined> {
  if (!inPlanningPhase(task)) return undefined;
  const room = await roomMicros(flow, task as TaskRecord & { taskLimitMicros: number });
  const more = Math.min(task.planningAllowanceMicros!, Math.floor(room));
  return Number.isSafeInteger(more) && more > 0 ? more : undefined;
}

/** The writes that add one planning allowance to the task's limit, for a plan sent back or a re-plan the plan check asked for. None when the task is past its planning or the maximum leaves no room. */
export async function planningAddOps(flow: Pick<TaskFlowDeps, "taskMaximumUsd">, task: TaskRecord): Promise<ChangeOp[]> {
  const more = await planningMoreMicros(flow, task);
  return more === undefined ? [] : [change.set("taskLimitMicros", task.taskLimitMicros! + more)];
}

/**
 * The stop a run that hit the task's limit before its plan was approved ends with: the planning stop, whose words name the card. Undefined (the stop stays as it was) for any other limit, a task past its planning, or a task
 * whose maximum leaves no room to allow more: that limit is the task's real cap and no card can raise it.
 */
export async function planningStopOf(flow: Pick<TaskFlowDeps, "taskMaximumUsd">, task: TaskRecord, stop: Stop | undefined): Promise<Stop | undefined> {
  if (stop?.limit !== "task" || (await planningMoreMicros(flow, task)) === undefined) return undefined;
  return readStop({ limit: "planning" });
}

/** Whether the task waits on the planning card now: open, blocked, and blocked by the planning stop's own words. */
export const waitsForPlanningMore = (task: Pick<TaskRecord, "closedAt" | "workflow">): boolean =>
  task.closedAt === undefined && task.workflow !== undefined && task.workflow.state === "BLOCKED" && workflowStopOf(task.workflow)?.limit === "planning";

/** What a run that is refused for room before its plan is approved is told: the card, never "start a new task". */
export const PLANNING_REFUSED_WORDS = "Planning used what was expected. Open the decision \"Planning needs more than expected\" to allow more, or close the task.";

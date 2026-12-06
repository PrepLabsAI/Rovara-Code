// The task limit, frozen when the plan is approved (pricing review PR 12, owner decision 2; a Full plan's limit is spent plus up-to since 2026-12-03). The plan shows the limit the task WILL have (`runEstimate.runLimitUsd`, from the estimate and the task's maximum);
// approving the plan writes it onto the task, in the approval's own transaction, as `taskLimitMicros`, and rewrites the plan's figures to the same number. From then on every spend check (`taskCapOf`) and the
// gateway's task row (the task token's `tlim`) hold the task to it, so the limit shown is the limit enforced and a later estimate or maximum cannot move it under a running task.
import { change, type UpdateOp as ChangeOp } from "@agentx/contracts";
import { frozenTaskLimit, planLimit } from "../cost/estimate.js";
import { taskSpentUsd } from "./plan-price.js";
import type { WorkflowSubjectOptions } from "../decisions/workflow-subject.js";
import type { TaskFlowDeps } from "./deps.js";
import type { TaskRecord } from "./records.js";

/** The fields an approval of a coding plan freezes on the task: nothing for any other decision, nothing when the plan carries no estimate. The maximum is read as the approval happens (a failed read freezes under no maximum: the spend checks still hold the task to it). */
export function taskLimitFreezeOps(flow: Pick<TaskFlowDeps, "taskMaximumUsd" | "taskSpendUsd">): (context: Omit<Parameters<NonNullable<WorkflowSubjectOptions["decidedTaskOps"]>>[0], "attempt">) => Promise<ChangeOp[]> {
  return async ({ task, before, after }) => {
    if (!(after.stage === "IMPLEMENT" && after.state === "READY" && before.stage !== "IMPLEMENT")) return [];
    const estimate = task["runEstimate"] as Record<string, unknown> | undefined;
    const maximum = await flow.taskMaximumUsd?.(task as unknown as TaskRecord).catch(() => undefined);
    // A plan priced from its own size (the task's `runEstimateFromPlan`) is frozen at what the task has spent by now plus its up-to figure for the work still to do; a spend that cannot be read keeps the limit the plan was shown with. Any other estimate keeps the 2x rule.
    const frozen = (task as { runEstimateFromPlan?: unknown })["runEstimateFromPlan"] === true ? await planFrozen(flow, task as unknown as TaskRecord, estimate as { highUsd: number; runLimitUsd?: number }, maximum) : frozenTaskLimit(estimate as { highUsd: number } | undefined, maximum);
    // No figure to freeze: the planning allowance the task started with must not stay as its limit for the coding that follows, so it goes and the task has its maximum, as a task with no estimate always did.
    if (estimate === undefined || frozen === undefined) return [...(task["taskLimitMicros"] === undefined ? [] : [change.remove("taskLimitMicros")]), ...planningEndedOps(task)];
    return [change.set("taskLimitMicros", frozen.micros), change.set("runEstimate", { ...estimate, runLimitUsd: frozen.usd, stopAtUsd: frozen.usd }), ...planningEndedOps(task)];
  };
}

/** The planning allowance and the mark of its last card go with the plan's approval, and so do the steps added past a spending stop (`task-limit-lift.ts`): the limit is the plan's from then on, a new first limit. */
export const planningEndedOps = (task: Record<string, unknown>): Array<ReturnType<typeof change.remove>> =>
  ["planningAllowanceMicros", "planningMoreRevision", "keepGoingAddedMicros", "keepGoingRevision"].filter((name) => task[name] !== undefined).map((name) => change.remove(name));

/** The limit of a plan priced from its own size, at the moment of approval: spent so far plus the up-to figure. */
async function planFrozen(flow: Pick<TaskFlowDeps, "taskSpendUsd">, task: TaskRecord, estimate: { highUsd: number; runLimitUsd?: number }, maximum: number | undefined): Promise<{ micros: number; usd: number } | undefined> {
  const spent = await taskSpentUsd(flow, task.taskId);
  if (spent === undefined) return typeof estimate.runLimitUsd === "number" ? frozenAsShown(estimate.runLimitUsd, maximum) : undefined;
  return planLimit({ upToUsd: estimate.highUsd, spentUsd: spent, maximumUsd: maximum });
}

/** The limit the card showed, kept as it is (still under the task's maximum now). */
function frozenAsShown(shownUsd: number, maximum: number | undefined): { micros: number; usd: number } | undefined {
  const usd = Math.min(shownUsd, maximum ?? Infinity);
  const micros = Math.round(usd * 1_000_000);
  return Number.isFinite(usd) && Number.isSafeInteger(micros) && micros > 0 ? { micros, usd } : undefined;
}

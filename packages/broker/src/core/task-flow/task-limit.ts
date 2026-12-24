// The task limit an approved plan sets (owner decision 2026-12-06, "task ceiling"). A task starts with the ceiling as its one limit (`taskLimitMicros`). The plan shows the limit the task WILL have (`runEstimate.runLimitUsd`): the limit it
// has, or twice the plan's up-to figure when that is higher, under the install's safety net. Approving the plan writes it onto the task, in the approval's own transaction, as `taskLimitMicros`, and rewrites the plan's figures to the same
// number. From then on every spend check (`taskCapOf`) and the gateway's task row (the task token's `tlim`) hold the task to it, so the limit shown is the limit enforced. The limit is only ever raised here, never lowered.
import { PLAN_CEILING_MULTIPLE, TASK_CEILING_BOOTSTRAP_USD, ceilCents, change, type UpdateOp as ChangeOp } from "@agentx/contracts";
import { cleanUsd, limitAfterApproval } from "../cost/estimate.js";
import type { WorkflowSubjectOptions } from "../decisions/workflow-subject.js";
import type { TaskFlowDeps } from "./deps.js";
import type { TaskRecord } from "./records.js";

/**
 * The limit approving a plan sets, read as the approval reads it: the task's limit now (its cap, else the stored limit, else the bootstrap ceiling) and the limit `limitAfterApproval` gives from the plan's up-to figure under the
 * maximum (a failed read of the cap leaves the stored limit, or the bootstrap, to start from; a failed read of the maximum raises under the hard maximum alone: the spend checks still hold the task to its real cap). `byPlan` is whether
 * the new limit is the plan's own twice-the-up-to figure, not the maximum that held it down. `unreadable` is whether either read failed: the approval writes the figure all the same, but the plan card, which only tells a person what
 * the limit is, says nothing for it. Undefined when the plan carries no usable estimate. The approval writes it (`taskLimitFreezeOps`) and the plan card says it before the approval (`limitRaise`): one rule, read by both.
 */
export async function limitOnApproval(flow: Pick<TaskFlowDeps, "taskMaximumUsd" | "taskCapUsd">, task: TaskRecord, estimate: { highUsd: number }): Promise<{ currentUsd: number; raised: { micros: number; usd: number }; byPlan: boolean; unreadable: boolean } | undefined> {
  let unreadable = false;
  const unread = (): undefined => { unreadable = true; return undefined; };
  const maximum = await flow.taskMaximumUsd?.(task).catch(unread);
  const stored = typeof task.taskLimitMicros === "number" ? task.taskLimitMicros / 1_000_000 : undefined;
  const current = await flow.taskCapUsd?.(task).catch(unread) ?? stored;
  const raised = limitAfterApproval(estimate, { currentLimitUsd: current, maximumUsd: maximum });
  if (raised === undefined) return undefined;
  return { currentUsd: current ?? TASK_CEILING_BOOTSTRAP_USD, raised, byPlan: raised.usd === cleanUsd(ceilCents(estimate.highUsd * PLAN_CEILING_MULTIPLE)), unreadable };
}

/**
 * The fields an approval of a coding plan writes on the task: nothing for any other decision, and for a plan with no estimate only the end of a legacy planning allowance (the limit stays what it is). The cap and the maximum are read as
 * the approval happens (`limitOnApproval`).
 */
export function taskLimitFreezeOps(flow: Pick<TaskFlowDeps, "taskMaximumUsd" | "taskCapUsd">): (context: Omit<Parameters<NonNullable<WorkflowSubjectOptions["decidedTaskOps"]>>[0], "attempt">) => Promise<ChangeOp[]> {
  return async ({ task, before, after }) => {
    if (!(after.stage === "IMPLEMENT" && after.state === "READY" && before.stage !== "IMPLEMENT")) return [];
    const estimate = task["runEstimate"] as Record<string, unknown> | undefined;
    if (estimate === undefined) return planningEndedOps(task);
    const approval = await limitOnApproval(flow, task as unknown as TaskRecord, estimate as { highUsd: number });
    if (approval === undefined) return planningEndedOps(task);
    const { raised } = approval;
    return [change.set("taskLimitMicros", raised.micros), change.set("runEstimate", { ...estimate, runLimitUsd: raised.usd, stopAtUsd: raised.usd }), ...planningEndedOps(task)];
  };
}

/** The marks of the planning allowance that came before the one ceiling, and the amounts added past a spending stop (`keep-going.ts`), go with the plan's approval: the approved plan's limit is a new first limit, from then on the task's one limit. */
export const planningEndedOps = (task: Record<string, unknown>): Array<ReturnType<typeof change.remove>> =>
  ["planningAllowanceMicros", "planningMoreRevision", "keepGoingAddedMicros", "keepGoingRevision"].filter((name) => task[name] !== undefined).map((name) => change.remove(name));

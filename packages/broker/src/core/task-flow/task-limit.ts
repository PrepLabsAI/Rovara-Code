// The task limit an approved plan sets (owner decision 2026-12-06, "task ceiling"). A task starts with the ceiling as its one limit (`taskLimitMicros`). The plan shows the limit the task WILL have (`runEstimate.runLimitUsd`): the limit it
// has, or twice the plan's up-to figure when that is higher, under the install's safety net. Approving the plan writes it onto the task, in the approval's own transaction, as `taskLimitMicros`, and rewrites the plan's figures to the same
// number. From then on every spend check (`taskCapOf`) and the gateway's task row (the task token's `tlim`) hold the task to it, so the limit shown is the limit enforced. The limit is only ever raised here, never lowered.
import { change, type UpdateOp as ChangeOp } from "@agentx/contracts";
import { limitAfterApproval } from "../cost/estimate.js";
import type { WorkflowSubjectOptions } from "../decisions/workflow-subject.js";
import type { TaskFlowDeps } from "./deps.js";
import type { TaskRecord } from "./records.js";

/**
 * The fields an approval of a coding plan writes on the task: nothing for any other decision, and for a plan with no estimate only the end of a legacy planning allowance (the limit stays what it is). The cap and the maximum are read as
 * the approval happens (a failed read of the cap leaves the stored limit, or the bootstrap, to start from; a failed read of the maximum raises under the hard maximum alone: the spend checks still hold the task to its real cap).
 */
export function taskLimitFreezeOps(flow: Pick<TaskFlowDeps, "taskMaximumUsd" | "taskCapUsd">): (context: Omit<Parameters<NonNullable<WorkflowSubjectOptions["decidedTaskOps"]>>[0], "attempt">) => Promise<ChangeOp[]> {
  return async ({ task, before, after }) => {
    if (!(after.stage === "IMPLEMENT" && after.state === "READY" && before.stage !== "IMPLEMENT")) return [];
    const estimate = task["runEstimate"] as Record<string, unknown> | undefined;
    if (estimate === undefined) return planningEndedOps(task);
    const record = task as unknown as TaskRecord;
    const maximum = await flow.taskMaximumUsd?.(record).catch(() => undefined);
    const stored = typeof record.taskLimitMicros === "number" ? record.taskLimitMicros / 1_000_000 : undefined;
    const current = await flow.taskCapUsd?.(record).catch(() => undefined) ?? stored;
    const raised = limitAfterApproval(estimate as { highUsd: number }, { currentLimitUsd: current, maximumUsd: maximum });
    if (raised === undefined) return planningEndedOps(task);
    return [change.set("taskLimitMicros", raised.micros), change.set("runEstimate", { ...estimate, runLimitUsd: raised.usd, stopAtUsd: raised.usd }), ...planningEndedOps(task)];
  };
}

/** The marks of the planning allowance that came before the one ceiling, and the amounts added past a spending stop (`keep-going.ts`), go with the plan's approval: the approved plan's limit is a new first limit, from then on the task's one limit. */
export const planningEndedOps = (task: Record<string, unknown>): Array<ReturnType<typeof change.remove>> =>
  ["planningAllowanceMicros", "planningMoreRevision", "keepGoingAddedMicros", "keepGoingRevision"].filter((name) => task[name] !== undefined).map((name) => change.remove(name));

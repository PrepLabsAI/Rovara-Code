// The task limit, frozen when the plan is approved (pricing review PR 12, owner decision 2). The plan shows the limit the task WILL have (`runEstimate.runLimitUsd`, from the estimate and the task's maximum);
// approving the plan writes it onto the task, in the approval's own transaction, as `taskLimitMicros`, and rewrites the plan's figures to the same number. From then on every spend check (`taskCapOf`) and the
// gateway's task row (the task token's `tlim`) hold the task to it, so the limit shown is the limit enforced and a later estimate or maximum cannot move it under a running task.
import { change } from "@agentx/contracts";
import { frozenTaskLimit } from "../cost/estimate.js";
import type { WorkflowSubjectOptions } from "../decisions/workflow-subject.js";
import type { TaskFlowDeps } from "./deps.js";
import type { TaskRecord } from "./records.js";

/** The fields an approval of a coding plan freezes on the task: nothing for any other decision, nothing when the plan carries no estimate. The maximum is read as the approval happens (a failed read freezes under no maximum: the spend checks still hold the task to it). */
export function taskLimitFreezeOps(flow: Pick<TaskFlowDeps, "taskMaximumUsd">): NonNullable<WorkflowSubjectOptions["decidedTaskOps"]> {
  return async ({ task, before, after }) => {
    if (!(after.stage === "IMPLEMENT" && after.state === "READY" && before.stage !== "IMPLEMENT")) return [];
    const estimate = task["runEstimate"] as Record<string, unknown> | undefined;
    const maximum = await flow.taskMaximumUsd?.(task as unknown as TaskRecord).catch(() => undefined);
    const frozen = frozenTaskLimit(estimate as { highUsd: number } | undefined, maximum);
    if (estimate === undefined || frozen === undefined) return [];
    return [change.set("taskLimitMicros", frozen.micros), change.set("runEstimate", { ...estimate, runLimitUsd: frozen.usd, stopAtUsd: frozen.usd })];
  };
}

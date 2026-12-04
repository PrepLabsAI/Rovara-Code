// A Full task's plan priced from its own plan (owner decision 2026-12-03; the pricing itself is `cost/plan-pricing.ts`). This file reads what the task flow knows and the pricing does not: what planning really used (the gateway's receipts),
// what the task has spent so far, and the models the install's stages run on now. Best effort like the run estimate: a fault here means no estimate, which is never read as a cheap one.
import { change, type PlanDocument, type RunEstimate, type WorkflowArtifact } from "@agentx/contracts";
import { loadWorkflowDocument } from "../../developer/plan-document-reader.js";
import { textReaderOf } from "../build-step/plan-input.js";
import { planEstimateOf } from "../cost/estimate.js";
import type { EstimateStages } from "../cost/estimate-service.js";
import { planSizeOf, priceRestOfTask, requestFilesNamed } from "../cost/plan-pricing.js";
import { taskStageTokens, type StageTokens } from "../cost/stage-tokens.js";
import { tickedOptions } from "../cost/start-estimates.js";
import type { TaskFlowDeps } from "./deps.js";
import type { TaskRecord } from "./records.js";

/** What the task has spent so far in dollars, or undefined when the install keeps no reading of it or it cannot be read now (it throws unless the figure is known to be complete). */
export async function taskSpentUsd(flow: Pick<TaskFlowDeps, "taskSpendUsd">, taskId: string): Promise<number | undefined> {
  if (flow.taskSpendUsd === undefined) return undefined;
  try {
    const spent = await flow.taskSpendUsd(taskId);
    return spent !== undefined && Number.isFinite(spent) && spent >= 0 ? spent : undefined;
  } catch { return undefined; }
}

/** The tokens the planning stages have used so far, from the gateway's receipts (a call whose usage is known but not final counts: this scales a price, it teaches nothing). Undefined when none can be read. */
async function planningTokensOf(deps: Pick<TaskFlowDeps, "store" | "companyId">, task: TaskRecord): Promise<StageTokens | undefined> {
  try { return (await taskStageTokens({ store: deps.store, lenient: true }, { companyId: deps.companyId, taskId: task.taskId, workspaceId: task.workspaceId }))?.tokens; } catch { return undefined; }
}

/** What planning is already known to have cost when the spend itself cannot be read: the planning up-to figure of the quote the task started with. */
function plannedSpendUsd(comparison: TaskRecord["startComparison"]): number {
  const option = comparison?.options.find((candidate) => candidate.path === comparison.selectedPath);
  return option?.range.state === "available" ? option.range.value.highMicros / 1_000_000 : 0;
}

/**
 * The estimate of a Full task's plan: the build, test and review the plan describes, priced from the plan's size, what this task's own planning used and the project's history, at the models chosen for those stages now. Its limit is
 * what is already spent (an unreadable spend is counted at the planning up-to figure the task started with) plus its up-to figure, under the task's maximum.
 */
export async function fullPlanEstimate(deps: TaskFlowDeps, task: TaskRecord, input: { plan: PlanDocument | undefined; stages: EstimateStages; maximumUsd: number | undefined; mutationCheck?: boolean | undefined }): Promise<RunEstimate> {
  const priced = await priceRestOfTask({ store: deps.store }, {
    orgId: deps.companyId, project: task.project, path: "FULL", stages: input.stages, plan: input.plan, requestText: task.requestText,
    options: tickedOptions(task.startComparison), planningTokens: await planningTokensOf(deps, task), mutationCheck: input.mutationCheck,
  });
  const spentUsd = await taskSpentUsd(deps, task.taskId) ?? plannedSpendUsd(task.startComparison);
  return planEstimateOf(priced.estimate, { spentUsd, maximumUsd: input.maximumUsd });
}

/** The plan's size, written on the task with the plan: the finished task's tokens are recorded against it, so the project's own history can be scaled to the size of a new plan. */
export const planSizeOps = (task: Pick<TaskRecord, "requestText">, plan: PlanDocument | undefined): ReturnType<typeof change.set>[] =>
  plan === undefined ? [] : [change.set("planSize", { ...planSizeOf(plan, requestFilesNamed(task.requestText)) })];

/** The plan as a document: the one the planner's answer handed on (it cites code), else read back from the stored copy. Undefined: not a structured plan, or not readable (the size then comes from the request's named files). */
export async function planDocumentOf(deps: Pick<TaskFlowDeps, "artifacts">, artifact: WorkflowArtifact, cited: PlanDocument | undefined): Promise<PlanDocument | undefined> {
  if (cited !== undefined) return cited;
  const loaded = await loadWorkflowDocument(textReaderOf(deps.artifacts), artifact, {}).catch(() => undefined);
  return loaded?.format === "structured" ? loaded.plan : undefined;
}

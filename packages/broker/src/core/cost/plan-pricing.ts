// Pricing a task from its own plan (owner decision 2026-12-03). Full mode commits at Start only to its PLANNING stages (understand, plan, plan check); once the plan exists the rest of the task (build, test, review) is priced
// from the plan itself:
//
//   plan size (files it changes, work items, checks and tests)  x  the per-unit token budget of each stage (`token-profile.ts`, or the project's own per-stage history once it has 5 receipt-backed tasks: `calibration.ts`)
//     x  a scale from what THIS task's planning stages really used, against the budget for them (the task's own tokens for this project and these models; static budgets only)
//     x  the rate of the provider and model chosen for that stage today
//     -> "This plan: usually about $Y (the median task), up to $Z (the 90th-percentile task)".
//
// The task's limit is not set here: it is the task ceiling, raised to twice the up-to figure when that is higher (estimate.ts `limitAfterApproval`), written when the plan is approved. Nothing here writes: the caller stores the figure and enforces the limit.
//
// The repository size the understand stage measured: Understand records no such measure today (its assessment carries a restatement, assumptions and a design verdict), so none is used. The planning stages' own cached-context
// tokens, which are what reading the repository costs, carry that signal in the scale below.
import { visionPictureRowsOf } from "../proof/vision-lower.js";
import { type DocumentStore, type OrgId, type PlanDocument } from "@agentx/contracts";
import { planChangedFiles, pathsIn } from "../decisions/plan-facts.js";
import { calibratedProfiles } from "./calibration.js";
import { estimateTask, modelOf, type EstimateStages, type TaskEstimate } from "./estimate-service.js";
import type { StageTokens } from "./stage-tokens.js";
import { PLANNING_CALL_STAGES, defaultProfiles, planSizeFrom, pricedFor, startSizeOf, tokenWeight, type PlanSize, type ProfilePath } from "./token-profile.js";

/** The files a request names (a path or a file name in its words), at least 1: all Start knows of how big the task is. */
export const requestFilesNamed = (requestText: string | undefined): number => Math.max(1, requestText === undefined ? 1 : pathsIn(requestText).length);

/** How big a plan is: the files it changes, its work items (the breakdown's, else one per file) and its checks and E2E scenarios. Each at least 1. With no structured plan, the request's named files stand for it. */
export function planSizeOf(plan: PlanDocument | undefined, requestFiles: number): PlanSize {
  if (plan === undefined) return startSizeOf(requestFiles);
  const files = planChangedFiles(plan).length;
  return planSizeFrom({ files, workItems: plan.workBreakdown?.items.length ?? files, checks: (plan.checks?.proposed.length ?? 0) + (plan.e2e?.scenarios.length ?? 0) });
}

/** What this task's own planning used may move the later stages' budgets this far either way, so one odd planning run never prices a task at nothing or at ten times its budget. */
export const PLANNING_SCALE_MIN = 0.25;
export const PLANNING_SCALE_MAX = 4;

/**
 * How much the planning stages that have RUN used, against the budget for them at the Start size (understand and plan; the plan check too once it has run): the factor the later stages' static budgets are scaled by.
 * Undefined when nothing was read (no receipt) or the budget is empty: the budgets then stand unscaled.
 */
export function planningScale(path: ProfilePath, requestFiles: number, actual: StageTokens | undefined, planningModel?: { provider: string; modelId: string }): number | undefined {
  if (actual === undefined) return undefined;
  const budget = defaultProfiles(path, startSizeOf(requestFiles));
  let used = 0, planned = 0;
  for (const stage of PLANNING_CALL_STAGES) {
    const tokens = actual[stage];
    if (tokens === undefined || tokens.calls === 0) continue;
    used += tokenWeight(tokens);
    planned += tokenWeight(pricedFor(budget[stage].typical, planningModel));
  }
  if (used === 0 || planned === 0) return undefined;
  return Math.min(PLANNING_SCALE_MAX, Math.max(PLANNING_SCALE_MIN, used / planned));
}

export interface PricedPlan { estimate: TaskEstimate; size: PlanSize; requestFiles: number; /** The scale from the task's own planning (static budgets only). */ scale?: number | undefined }

/**
 * The price of the work after the plan (build, test, review, and a second review or an eval when ticked at Start). `planningTokens` is what the planning stages have really used, read by the caller from the gateway's
 * receipts; `options` are the extras ticked at Start. The project's own history replaces the static budgets once it has enough completed tasks (scaled by this plan's size again); until then the static budgets are scaled by
 * what this task's own planning used.
 */
export async function priceRestOfTask(deps: { store: Pick<DocumentStore, "query"> }, input: {
  orgId: OrgId; project: string; path: ProfilePath; stages: EstimateStages; plan: PlanDocument | undefined; requestText: string | undefined;
  options?: Parameters<typeof estimateTask>[0]["options"]; planningTokens?: StageTokens | undefined; /** The project's "test the tests" setting is Auto or Always: the "up to" includes its extra builder turn. */ mutationCheck?: boolean | undefined;
}): Promise<PricedPlan> {
  const requestFiles = requestFilesNamed(input.requestText);
  const size = planSizeOf(input.plan, requestFiles);
  const profiles = await calibratedProfiles(deps, { orgId: input.orgId, project: input.project, path: input.path, size });
  const scale = profiles === undefined ? planningScale(input.path, requestFiles, input.planningTokens, modelOf(input.stages.plan)) : undefined;
  // BV9: the picture check runs on every row with pictures (always on), so its calls are in the price.
  const visionRows = visionPictureRowsOf(input.plan);
  const estimate = estimateTask({ path: input.path, scope: "rest", stages: input.stages, size, options: input.options, profiles, scale, mutationCheck: input.mutationCheck, ...(visionRows > 0 ? { visionRows } : {}) });
  return { estimate, size, requestFiles, scale };
}

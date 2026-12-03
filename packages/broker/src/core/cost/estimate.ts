// What a run is expected to cost (lane L6b, inventory B9; rebuilt by pricing review PR 10). The estimate itself is the estimate service (`estimate-service.ts`): a token profile priced at the rate of the model
// configured for each stage. This file keeps the estimate PATH words, the dollars a task's plan carries (`runEstimateOf`), and the record of what a finished run cost (`recordRunCost`, the close mark).
// Budgets, approval thresholds, top-ups and payers stay in Cloud (decision 41); in Code the allowance is the Admission seam's.
import {
  INDEX_EXPIRY_ATTRIBUTE, MAX_RUN_LIMIT_USD, ROVARA_CODE_AGENT_ID, RUN_LIMIT_MULTIPLIER, TASK_LIMIT_FLOOR_USD, runCostKey, when,
  type AgentId, type DocumentStore, type OrgId, type RunEstimate, type TransactItem,
} from "@agentx/contracts";
import type { PreviewV2, PathQuote, QuoteField, RestrictedPathQuote, StageQuote } from "@agentx/contracts";
import type { TaskEstimate } from "./estimate-service.js";
import { calibrationRow, type StageTokens } from "./stage-tokens.js";
import type { PlanSize } from "./token-profile.js";

/** The kinds of run an estimate is kept for: a workflow task by its path, a task with no workflow, and an agent-step run. */
export type EstimatePath = "QUICK" | "FULL" | "TASK" | "AGENT";

/** An amount of dollars with float noise taken off (1.5000000000000002 is 1.5). */
export const cleanUsd = (value: number): number => Math.round(value * 1e6) / 1e6;

const isCost = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

/**
 * What a task's plan carries from the estimate service: the typical figure (`lowUsd`) and the up-to figure (`highUsd`), whole cents, and the limit the task WILL have (`runLimitUsd`, and `stopAtUsd`, the same figure):
 * twice the up-to figure, never below the floor, never above the task's maximum (`maximumUsd`) nor the hard ceiling. The plan card and the plan tab show it; approving the plan FREEZES it on the task (`frozenTaskLimit`,
 * `taskLimitMicros`), and from then on every spend check and the gateway's task row enforce that same figure (owner decision 2), so the limit shown is the limit enforced. `basis` and `samples` say whether
 * the profiles were the project's own.
 */
export function runEstimateOf(estimate: TaskEstimate, maximumUsd?: number): RunEstimate {
  const lowUsd = cleanUsd(estimate.typicalMicros / 1_000_000), highUsd = cleanUsd(estimate.upToMicros / 1_000_000);
  const runLimitUsd = frozenTaskLimit({ highUsd }, maximumUsd)?.usd ?? 0;
  return { lowUsd, highUsd, runLimitUsd, stopAtUsd: runLimitUsd, basis: estimate.basis.kind, samples: estimate.basis.samples };
}

/**
 * The plan's estimate taken from the quote the task STARTED with (`task.startComparison`), so the plan card says the figure the start box said and the limit follows it (owner decision 2: the limit follows the estimate,
 * frozen at approval). Undefined when there is no usable quote for this path (none was kept, the path changed after planning, the quote has no range, or `today`'s pricing of a stage differs from the quote's):
 * the caller then prices the plan afresh and says it was updated. `today` is the estimate service's stages priced now: a stage whose model or price table (its hash) has changed since Start makes the start figure
 * stale, so a limit is never frozen from rates that no longer hold. A stage `today` could not read (the rate read failed) does not count as a change: the start figure was priced at real rates.
 */
export function runEstimateFromStart(comparison: (PreviewV2 & { selectedPath: "QUICK" | "FULL" }) | undefined, path: EstimatePath, maximumUsd?: number, today?: ReadonlyArray<Pick<StageQuote, "stage" | "included" | "model" | "price">>): RunEstimate | undefined {
  // A Full task's Start prices its planning alone: the plan is priced from its own size, never taken from the start figure (`plan-pricing.ts`).
  if (comparison === undefined || comparison.selectedPath !== path || path === "FULL") return undefined;
  const option: PathQuote | RestrictedPathQuote | undefined = comparison.options.find((candidate) => candidate.path === path);
  if (option === undefined || option.range.state !== "available") return undefined;
  if (today !== undefined && !pricedAlike("stages" in option ? option.stages : undefined, today)) return undefined;
  const { lowMicros, highMicros } = option.range.value;
  const highUsd = cleanUsd(highMicros / 1_000_000);
  const runLimitUsd = frozenTaskLimit({ highUsd }, maximumUsd)?.usd ?? 0;
  const basis = "basis" in option ? option.basis : undefined;
  return { lowUsd: cleanUsd(lowMicros / 1_000_000), highUsd, runLimitUsd, stopAtUsd: runLimitUsd, basis: basis?.kind === "default" || basis === undefined ? "default" : "history", samples: basis?.samples ?? 0 };
}

/** Both sides read and different: a stage's model or price table moved between Start and the plan. */
const moved = <T>(then: QuoteField<T>, now: QuoteField<T>, key: (value: T) => string): boolean => then.state === "available" && now.state === "available" && key(then.value) !== key(now.value);
/** The start quote's stages are priced as `today`'s are: the same model and price table for every included stage. A quote with no stages (a member's restricted copy) cannot be compared, so it does not stand. */
function pricedAlike(started: ReadonlyArray<Pick<StageQuote, "stage" | "included" | "model" | "price">> | undefined, today: ReadonlyArray<Pick<StageQuote, "stage" | "included" | "model" | "price">>): boolean {
  if (started === undefined) return false;
  return today.filter((stage) => stage.included).every((now) => {
    const then = started.find((stage) => stage.stage === now.stage);
    return then !== undefined && then.included && !moved(then.model, now.model, (model) => `${model.provider}/${model.modelId}`) && !moved(then.price, now.price, (price) => price.hash);
  });
}

/**
 * The limit a task is frozen at when its plan is APPROVED, in whole micro-dollars: from the approved plan's own up-to figure (`runEstimate.highUsd`), twice that, at least the floor, never above the task's maximum
 * at that moment. Undefined when the plan carries no estimate: the task then has its maximum and nothing is frozen. The caller writes the figure once, with the approval.
 */
export function frozenTaskLimit(estimate: { highUsd: number } | undefined, maximumUsd: number | undefined): { micros: number; usd: number } | undefined {
  if (estimate === undefined || !isCost(estimate.highUsd)) return undefined;
  const usd = cleanUsd(Math.min(MAX_RUN_LIMIT_USD, Math.max(TASK_LIMIT_FLOOR_USD, Math.ceil(cleanUsd(estimate.highUsd * RUN_LIMIT_MULTIPLIER) * 100) / 100), maximumUsd ?? Infinity));
  const micros = Math.round(usd * 1_000_000);
  return Number.isSafeInteger(micros) && micros > 0 ? { micros, usd } : undefined;
}

/**
 * The limit a Full task is frozen at when its plan is approved, in whole micro-dollars (owner decision 2026-12-03): what the task has ALREADY SPENT plus the plan's up-to figure for the work still to do, never below the floor, never
 * above the task's maximum at that moment (the install's $50 safety net, or the lower company or project figure) nor the hard ceiling. A Quick task keeps the 2x rule (`frozenTaskLimit`): its limit is sized once, at Start.
 * Undefined when a figure is not a finite amount of dollars, not less than nothing.
 */
export function planLimit(input: { upToUsd: number; spentUsd: number; maximumUsd?: number | undefined }): { micros: number; usd: number } | undefined {
  if (!isCost(input.upToUsd) || !isCost(input.spentUsd)) return undefined;
  const usd = cleanUsd(Math.min(MAX_RUN_LIMIT_USD, Math.max(TASK_LIMIT_FLOOR_USD, Math.ceil(cleanUsd(input.spentUsd + input.upToUsd) * 100 - 1e-9) / 100), input.maximumUsd ?? Infinity));
  const micros = Math.round(usd * 1_000_000);
  return Number.isSafeInteger(micros) && micros > 0 ? { micros, usd } : undefined;
}

/**
 * What a Full plan carries once it is priced from its own size (`plan-pricing.ts`): the typical and up-to figures for the work still to do (`lowUsd`, `highUsd`), and the limit the task WILL have, what is already spent plus the up-to figure
 * (`runLimitUsd`, `stopAtUsd`). Approving the plan freezes it again with the spend of that moment (`task-limit.ts`), so what is shown is the limit enforced to within what planning spent in between. The task keeps that these figures are
 * the plan's own beside the estimate (`runEstimateFromPlan`, never inside it: an older build's strict estimate has no such key), and the card then says "This plan: ..." instead of a whole-task figure.
 */
export function planEstimateOf(estimate: TaskEstimate, input: { spentUsd: number; maximumUsd?: number | undefined }): RunEstimate {
  const lowUsd = cleanUsd(estimate.typicalMicros / 1_000_000), highUsd = cleanUsd(estimate.upToMicros / 1_000_000);
  const runLimitUsd = planLimit({ upToUsd: highUsd, spentUsd: input.spentUsd, maximumUsd: input.maximumUsd })?.usd ?? 0;
  return { lowUsd, highUsd, runLimitUsd, stopAtUsd: runLimitUsd, basis: estimate.basis.kind, samples: estimate.basis.samples };
}

/**
 * The limit a task starts with, in whole micro-dollars, from the quote it started with (owner decision 2026-12-03): a Full task's planning stages (twice the planning up-to figure, never below the floor), a Quick task's whole run. The
 * quote's own `planningAllowanceMicros`, so the figure a person is told at Start is the one enforced. A task whose path Understand has yet to choose (`path` undefined) starts with the larger of the two. Undefined when no usable quote
 * was kept (the host's own default then stands) or the quote is a member's restricted copy.
 */
export function startAllowanceMicros(comparison: PreviewV2 | undefined, path: "QUICK" | "FULL" | undefined): number | undefined {
  if (comparison === undefined) return undefined;
  const figures = comparison.options.filter((option) => path === undefined || option.path === path).flatMap((option) => ("planningAllowanceMicros" in option && option.planningAllowanceMicros.state === "available" && option.planningAllowanceMicros.value > 0 ? [option.planningAllowanceMicros.value] : []));
  return figures.length === 0 ? undefined : Math.max(...figures);
}

/** The estimate path of a task: its workflow's, else a task with no workflow's. */
export const estimatePathOf = (task: { workflow?: { path?: string } | undefined }): EstimatePath => {
  const path = task.workflow?.path;
  return path === "QUICK" || path === "FULL" ? path : "TASK";
};

// ---- the cost of a finished run

/** How long a run's cost is kept; the newest twenty are read, so older ones only matter for an agent that has rarely run. */
const RUN_COST_KEPT_SECONDS = 365 * 24 * 60 * 60;

export interface RecordRunCostInput {
  /** Monotonic receipt-aware task-ledger revision. Absent preserves historical entry-once behavior. */
  chargeRevision?: number;
  orgId: OrgId;
  project: string;
  taskId: string;
  /** The agent of the run. Default Rovara Code. */
  agentId?: AgentId;
  path: EstimatePath;
  endedAt: string;
  /** What the run cost, in dollars (the cost ledger's total for the task). */
  costUsd: number;
  /** A task with a purpose (a setup draft, a diagnosis) never feeds the estimates. */
  purpose?: string | undefined;
  /** The cost is a floor (a call had no price, or the money is not in dollars): the run is marked but never teaches the estimator, which would otherwise think runs cheap. */
  partial?: true | undefined;
  /**
   * The run was COMPLETED (merged: never cancelled or abandoned) and `stageTokens` are what its gateway receipts say it used, by call stage (`stage-tokens.ts`). Only then does the row feed calibration (`calibration.ts`);
   * a row without both is a record of cost and nothing more.
   */
  completed?: true | undefined;
  stageTokens?: StageTokens | undefined;
  /** How big the task's plan was (files, work items, checks): kept with the tokens so the project's history can be scaled to a new plan's size (`calibration.ts`). */
  planSize?: PlanSize | undefined;
}

/**
 * Writes what a run that merged or finished cost, for the next estimate: the `RUN_COST` item and the task's `runCostRecordedAt` mark, in one transaction, so a run is counted once however often
 * its end is told. A run that spent nothing writes only the mark. The task is the document at `{ pk: "DEVTASK#<taskId>", sk: "META" }` (the task flow lane's record, as in the hosted product).
 */
export async function recordRunCost(deps: { store: Pick<DocumentStore, "transact" | "get"> }, input: RecordRunCostInput): Promise<"recorded" | "already_recorded" | "skipped"> {
  if (input.purpose !== undefined) return "skipped";
  if (!isCost(input.costUsd)) throw new Error("a run's cost is a finite amount of dollars, not less than nothing");
  const taskKey = { pk: `DEVTASK#${input.taskId}`, sk: "META" };
  const agentId = input.agentId ?? ROVARA_CODE_AGENT_ID;
  const earlier = input.chargeRevision === undefined ? undefined : await deps.store.get(taskKey);
  if (input.chargeRevision !== undefined && (!Number.isSafeInteger(input.chargeRevision) || input.chargeRevision < 1)) throw new Error("invalid run cost revision");
  if (earlier !== undefined && typeof earlier["runCostChargeRevision"] === "number" && earlier["runCostChargeRevision"] >= input.chargeRevision!) return "already_recorded";
  const endedAt = typeof earlier?.["runCostRecordedAt"] === "string" ? earlier["runCostRecordedAt"] : input.endedAt;
  const revised = input.chargeRevision !== undefined && earlier?.["runCostRecordedAt"] !== undefined;
  const mark: TransactItem = {
    kind: "update", key: taskKey, ops: [{ op: "set", path: ["runCostRecordedAt"], value: endedAt }, ...(input.chargeRevision === undefined ? [] : [{ op: "set" as const, path: ["runCostChargeRevision"] as const, value: input.chargeRevision }])],
    condition: when.and(when.present(), when.or(when.eq("companyId", input.orgId), when.eq("orgId", input.orgId)), ...(revised ? [when.eq("runCostRecordedAt", endedAt), earlier?.["runCostChargeRevision"] === undefined ? when.notExists("runCostChargeRevision") : when.eq("runCostChargeRevision", earlier["runCostChargeRevision"])] : [when.notExists("runCostRecordedAt")])),
  };
  const item: TransactItem = {
    kind: "put",
    item: {
      ...runCostKey(input.orgId, input.project, agentId, input.path, endedAt, input.taskId), entityType: "RUN_COST",
      orgId: input.orgId, project: input.project, agentId, path: input.path, taskId: input.taskId, endedAt, costUsd: input.partial === true || input.costUsd === 0 ? null : input.costUsd,
      ...calibrationRow(input),
      [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(Date.parse(endedAt) / 1000) + RUN_COST_KEPT_SECONDS,
    },
    ...(revised ? {} : { condition: when.absent() }),
  };
  const feeds = input.costUsd > 0 && input.partial !== true;
  const result = await deps.store.transact(feeds || revised ? [item, mark] : [mark]);
  if (result.applied) return feeds ? "recorded" : "skipped";
  // The mark is the claim: another end got there first when it is on the task now. Anything else (a task that does not exist, a lost race on the item) is for the next end to tell again.
  const fresh = await deps.store.get(taskKey);
  if (fresh?.["runCostRecordedAt"] !== undefined) return "already_recorded";
  throw new Error("the run's cost could not be recorded");
}

/** What to record for a run from the cost ledger's total: the dollars, and whether they are a floor (some call unpriced, or not in dollars). Undefined dollars (another currency) cannot feed an estimate in dollars. */
export function runCostInputOf(cost: { micros: number; currency: string | undefined; unpricedEntries: number; provisionalCalls?: number; legacyUnknownEntries?: number; chargeRevision?: number }): { costUsd: number; partial?: true; chargeRevision?: number } {
  const inDollars = cost.currency === undefined || cost.currency === "USD";
  return { costUsd: inDollars ? cost.micros / 1_000_000 : 0, ...(cost.chargeRevision === undefined ? {} : { chargeRevision: cost.chargeRevision }), ...(!inDollars || cost.unpricedEntries > 0 || (cost.provisionalCalls ?? 0) > 0 || (cost.legacyUnknownEntries ?? 0) > 0 ? { partial: true as const } : {}) };
}

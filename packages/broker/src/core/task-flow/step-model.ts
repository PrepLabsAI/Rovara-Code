// The model a task step runs on. Before a workflow step is handed to a worker, the install's model rule (`core/model-selection`) chooses its model; the choice is recorded on the operation in the same transaction that
// claims the dispatch, so a repeat delivery sends the same model, the model proxy grants a token for exactly that route, a plan check and a review are told which model they checked, and a failure that says the model
// cannot be used (not enabled for the account, not priced under a limit) teaches the next choice to leave it out.
import { workflowAutoFixCounts, type InvocationModelRoute, type ModelFallback, type ModelIdentifier, type ModelPick, type ModelSelection, type StageId, type StepUpFacts, type ThinkingLevel } from "@agentx/contracts";
import { riskTierOf } from "../decisions/risk-tier.js";
import { reportedDiffRead } from "../build-step/changed-files.js";
import { STAGE_OF_WORKFLOW_MODE, type ModelSelectionService, type StepChoice } from "../model-selection/service.js";
import { CRITIC_MODEL_ATTEMPTS_MAX, PLAN_CHECK_NO_MODEL_LEFT, planCheckFailures } from "../plan/check-retry.js";
import type { OperationRecord } from "./records.js";
import { readTask, workspaceOperations } from "./reads.js";
import type { TaskRecord } from "./records.js";
import { workspaceKeys } from "./workspace-location.js";
import type { TaskFlowDeps } from "./deps.js";

/** What the operation record keeps of the choice made for it. */
export interface OperationModelChoice {
  stage: StageId;
  model: ModelIdentifier;
  route: InvocationModelRoute;
  thinkingLevel?: ThinkingLevel;
  reason: string;
  fallback?: ModelFallback;
  /** A checking step on the same model as the step it checks (the install has one model, or nothing else was usable): the plan or the review says so. */
  sameModelAsChecked?: boolean;
  /** What the step runs on and why, when a person set it (a pin, kept from before, or a change for this task). Absent on a step nobody set. */
  pick?: ModelPick;
}

export type StepModelOutcome =
  | { ok: true; choice: OperationModelChoice; /** The model as the worker takes it (the route carries the alias; this carries the thinking level). */ selection: ModelSelection; /** False: the record already held it. */ fresh: boolean }
  /** `retry`: the rule could not check the model just now (a person's change that is not checked yet): the dispatch tries again later, a bounded number of times, before it ends the step with the sentence. */
  | { ok: false; sentence: string; retry?: true };

/** The operations whose model a checking stage checks, by workflow mode: the plan's for the plan check, the build's for the reviews. */
const CHECKED_MODES: Readonly<Partial<Record<StageId, readonly string[]>>> = { plan_check: ["PLAN", "SPEC_WRITE", "SETUP_DRAFT", "SETUP_AGENT", "WIKI_BUILD"], code_review: ["IMPLEMENT"], security_review: ["IMPLEMENT"] };

const selectionOf = (choice: OperationModelChoice): ModelSelection => ({ provider: choice.model.provider, modelId: choice.model.modelId, ...(choice.thinkingLevel === undefined ? {} : { thinkingLevel: choice.thinkingLevel }) });

/** The outcome for an operation that already holds its choice (a repeat delivery, or the other of two deliveries that raced). */
export const heldStepModel = (choice: OperationModelChoice): Extract<StepModelOutcome, { ok: true }> => ({ ok: true, choice, selection: selectionOf(choice), fresh: false });

/** The task a workspace belongs to, read from the store. A task that cannot be read is no task (nothing below then moves a model). */
async function taskOfWorkspace(deps: Pick<TaskFlowDeps, "store" | "companyId">, workspaceId: string): Promise<TaskRecord | undefined> {
  const pointer = await workspaceKeys(deps, workspaceId).then((keys) => deps.store.get(keys.taskPointerKey())).catch(() => undefined);
  const taskId = pointer?.["taskId"];
  return typeof taskId === "string" ? await readTask(deps, taskId).catch(() => undefined) : undefined;
}
/** The task this operation is of. */
const taskOf = (deps: Pick<TaskFlowDeps, "store" | "companyId">, operation: OperationRecord): Promise<TaskRecord | undefined> => taskOfWorkspace(deps, operation.workspaceId);

/** A person's change for the task this step is of (the model of one job), read from the task record. A task that cannot be read has none. */
export async function taskChangeOfWorkspace(deps: Pick<TaskFlowDeps, "store" | "companyId">, workspaceId: string): Promise<TaskModelChange | undefined> {
  return (await taskOfWorkspace(deps, workspaceId))?.modelChange;
}

/**
 * What a step-up reads of the task, each from Rovara's own records and never from a model's word or the budget:
 *   - how many times Rovara sent the work back to coding by itself since the plan was approved (the decisions, counting the round now starting);
 *   - whether the plan could not be read (the planner could not write its answer in the required format);
 *   - whether the change is High risk by the same floor the plan card uses (`riskTierOf` over the changed files); a change that cannot be read in full is NOT High here (a missing fact never spends more).
 * Read lazily: only a company whose setup has a Strong model and whose step could move asks.
 */
export function stepUpFactsFor(deps: Pick<TaskFlowDeps, "store" | "companyId" | "artifacts">, operation: OperationRecord, stage: StageId, task: TaskRecord | undefined): () => Promise<StepUpFacts> {
  return async () => {
    const autoSendBacks = workflowAutoFixCounts(task?.workflow?.decisions ?? []).sendBacksSincePlanApproval;
    const formatFailed = stage === "plan" && task?.planUnreadable !== undefined;
    let highRisk = false;
    if (stage === "code_review" || stage === "security_review") {
      const read = await reportedDiffRead(deps, operation.workspaceId).catch(() => undefined);
      if (read !== undefined && read.complete && read.files.length > 0) {
        const files = read.files.flatMap((file) => (file.renamedFrom === undefined ? [file.path] : [file.path, file.renamedFrom]));
        highRisk = riskTierOf("approve_plan", { plan: { files, untestedClaims: 0, unread: false } }).risk === "high";
      }
    }
    return { autoSendBacks, formatFailed, highRisk };
  };
}

const taskChangeOf = (deps: Pick<TaskFlowDeps, "store" | "companyId">, operation: OperationRecord): Promise<TaskModelChange | undefined> => taskChangeOfWorkspace(deps, operation.workspaceId);

/** What the operation records of the step's choice (the model, its route, why, and the pick record when somebody set the model). */
function recordedChoice(stage: StageId, step: Extract<StepChoice, { ok: true }>["step"]): OperationModelChoice {
  return {
    stage, model: step.model, route: step.route, reason: step.reason, ...(step.thinkingLevel === null ? {} : { thinkingLevel: step.thinkingLevel }),
    ...(step.fallback === undefined ? {} : { fallback: step.fallback }), ...(step.sameModelAsChecked ? { sameModelAsChecked: true } : {}), ...(step.pick === undefined ? {} : { pick: step.pick }),
  };
}

/** A refusal as the step ends with it: the sentence, and a retry when the model could not be checked just now (waiting may mend it). */
const refusedStep = (outcome: Extract<StepChoice, { ok: false }>): Extract<StepModelOutcome, { ok: false }> => ({ ok: false, sentence: outcome.words, ...(outcome.code === "MODEL_STALE" ? { retry: true as const } : {}) });

/**
 * The choice for a step of a task, or undefined when this operation has none to make (it is not a workflow step with a model, a design-review round carries its own models, or the install has no per-step rule):
 * the install's one model then stands, as it always did. An operation that already holds a choice (a repeat delivery) keeps it.
 */
export async function chooseStepModel(deps: Pick<TaskFlowDeps, "stepModels" | "store" | "companyId" | "artifacts">, operation: OperationRecord): Promise<StepModelOutcome | undefined> {
  const stepModels: Pick<ModelSelectionService, "choose"> | undefined = deps.stepModels;
  if (stepModels === undefined || operation.dispatch.kind !== "task" || operation.designReview !== undefined) return undefined;
  if (operation.modelChoice !== undefined) return heldStepModel(operation.modelChoice);
  const stage = operation.workflowMode === undefined ? undefined : STAGE_OF_WORKFLOW_MODE[operation.workflowMode];
  if (stage === undefined) return undefined;
  // A checking step is told the model of the step it checks: the newest operation of that step that recorded one.
  let reference: ModelIdentifier | undefined;
  const modes = CHECKED_MODES[stage];
  const others = modes === undefined ? [] : (await workspaceOperations(deps, operation.workspaceId)).filter((other) => other.id !== operation.id);
  if (modes !== undefined) {
    const earlier = others.filter((other) => other.workflowMode !== undefined && modes.includes(other.workflowMode) && other.modelChoice !== undefined);
    reference = earlier.at(-1)?.modelChoice?.model;
  }
  // A plan check after tries whose model could not serve this account: the models that failed are left out. Every try made: no model is left.
  let retry: { denied: ModelIdentifier[] } | undefined;
  if (stage === "plan_check") {
    const failures = planCheckFailures(others);
    if (failures.sinceLatestPlan >= CRITIC_MODEL_ATTEMPTS_MAX) return { ok: false, sentence: PLAN_CHECK_NO_MODEL_LEFT };
    if (failures.models.length > 0 || failures.sinceLatestPlan > 0) retry = { denied: failures.models };
  }
  const task = await taskOf(deps, operation);
  const change = task?.modelChange;
  const outcome = await stepModels.choose({ stage, reference, ...(change === undefined ? {} : { change }), stepUpFacts: stepUpFactsFor(deps, operation, stage, task), ...(retry === undefined ? {} : retry) });
  // No model at all (no key is set up): the step is handed over with no model route, as it always was, and the worker fails with its own reason. Any other refusal says why no model fits this step.
  if (!outcome.ok) return outcome.code === "NO_MODEL" ? undefined : refusedStep(outcome);
  const choice = recordedChoice(stage, outcome.step);
  return { ok: true, choice, selection: selectionOf(choice), fresh: true };
}

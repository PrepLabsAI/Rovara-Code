// What a step's choice says of who decided it (model system slice 4, the kept part): the record of a model a company PINNED for a job (the pin's own words) and of a model a person named for ONE task. Pure: the
// service records whatever this answers. Rovara decides no model here (there is no pick by a change's tier or a model's rating; owner decisions 2026-12-07): a step nobody set has no record.
import { PICK_RULE_VERSION, canonicalModelName, type ModelIdentifier, type ModelPick, type ModelPin, type PickJob, type PickRuleCode, type StageId, type StageModelChoice, type TaskModelChange } from "@agentx/contracts";

/** The job a pick is recorded for, by the step's name (the understand and plan steps share a job; the pull request step is written by the builder). */
export const PICK_JOB_OF: Readonly<Record<StageId, PickJob>> = { understand: "plan", plan: "plan", plan_check: "plan_check", build: "build", code_review: "code_review", security_review: "security_review", pull_request: "build" };

const same = (a: ModelIdentifier, b: ModelIdentifier): boolean => canonicalModelName(a) === canonicalModelName(b);

/** A person's change for the task, when it is for this step's job and the step is not locked by the company (a lock beats a change for one task, as it beats a project's choice). */
export function taskChangeFor(change: TaskModelChange | undefined, stage: StageId, setting: (StageModelChoice & { locked?: boolean | undefined }) | undefined): TaskModelChange | undefined {
  return change === undefined || setting?.locked === true || change.job !== PICK_JOB_OF[stage] ? undefined : change;
}

/** The record of a model a person named for this task, for a step that ran on it; undefined when the step ran on another model (a backup stood in). */
export function changeRecordFor(input: { stage: StageId; change: TaskModelChange; chosen: ModelIdentifier; source: string }): ModelPick | undefined {
  const { change, chosen } = input;
  if (!same(change.model, chosen)) return undefined;
  return {
    job: PICK_JOB_OF[input.stage], model: { provider: chosen.provider, modelId: chosen.modelId }, source: input.source, rule: "CHANGED_FOR_TASK", by: "task_override",
    who: { by: change.by, at: change.at }, ruleVersion: PICK_RULE_VERSION,
  };
}

/**
 * The record of a model a company PINNED for a job (the pin's own words), for a step that ran on the pin; undefined for any other way a model was chosen. A pin the migration kept from before says so; an owner's accept of
 * a model below the bar says that (the review gate decides whether the accept is live now, not this record); every other pin is "pinned by <person>".
 */
export function pinRecordFor(input: { stage: StageId; pin: ModelPin | undefined; chosen: ModelIdentifier; viaPin: boolean; belowTheBar: boolean }): ModelPick | undefined {
  const { pin } = input;
  if (pin?.model === undefined || !input.viaPin || !same(pin.model, input.chosen)) return undefined;
  const accepted = pin.accept !== undefined && input.belowTheBar;
  const rule: PickRuleCode = pin.keptFromBefore === true ? "KEPT_FROM_BEFORE" : accepted ? "BELOW_BAR_ACCEPTED" : "PINNED";
  const who = accepted ? { by: pin.accept!.by, at: pin.accept!.at } : { by: pin.by, at: pin.at };
  return {
    job: PICK_JOB_OF[input.stage], model: { provider: input.chosen.provider, modelId: input.chosen.modelId }, source: pin.source, rule, by: "pin",
    ...(pin.keptFromBefore === true ? {} : { who }), ruleVersion: PICK_RULE_VERSION,
  };
}

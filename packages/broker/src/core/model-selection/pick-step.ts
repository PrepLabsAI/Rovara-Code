// How a step asks the pick rule (model system slice 4): the step's job, the facts the company can use, the models a refused try or a different-company rule leaves out, and the record of a pinned model. Pure: the service
// routes whatever this answers.
import { modelCompany, type ModelIdentifier, type ModelPick, type ModelPin, type ModelRules, type PickJob, type StageId, type StageModelChoice, type TaskModelChange, canonicalModelName, type PickTier, type PickTierReason } from "@agentx/contracts";
import { pickModel, pinPick, type PickFact, type PickOutcome } from "./pick.js";

/** What the pick rule is told about the change a step is for (the dispatcher reads it from the task): its tier and why, whether it touches documents only, the pick this step already made, and a person's change for the task. */
export interface StepPickRequest { tier: PickTier; reasons: readonly PickTierReason[]; docsOnly: boolean; earlier?: ModelPick | undefined; change?: TaskModelChange | undefined }

/** The job the pick rule picks for, by the step's name (the understand and plan steps share a job; the pull request step is written by the builder). */
export const PICK_JOB_OF: Readonly<Record<StageId, PickJob>> = { understand: "plan", plan: "plan", plan_check: "plan_check", build: "build", code_review: "code_review", security_review: "security_review", pull_request: "build" };

/** A change nobody described is a standard one. */
export const STANDARD_CHANGE: StepPickRequest = { tier: "standard", reasons: [], docsOnly: false };

const same = (a: ModelIdentifier, b: ModelIdentifier): boolean => canonicalModelName(a) === canonicalModelName(b);

/** The facts a step may pick from: the models a try already failed on are refused, and a "different vendor" rule leaves out the checked step's own company (and any company that cannot be told apart). */
export function factsForStep(facts: readonly PickFact[], input: { denied: readonly ModelIdentifier[]; differentVendorFrom?: ModelIdentifier | undefined }): PickFact[] {
  const reference = input.differentVendorFrom;
  return facts.map((fact) => (input.denied.some((model) => same(model, fact.model)) ? { ...fact, refused: true as const } : fact))
    .filter((fact) => reference === undefined || (modelCompany(fact.model) !== "other" && modelCompany(reference) !== "other" && modelCompany(fact.model) !== modelCompany(reference)));
}

export interface StepPickInput {
  stage: StageId;
  setting: (StageModelChoice & { locked?: boolean | undefined }) | undefined;
  /** The facts the company can use now, and whether the pick applies to this company (its record is version 2 and the host has the facts). */
  facts: readonly PickFact[];
  picking: boolean;
  rules: ModelRules;
  /** A pin the account could not call (the pick stands in for it and says so). */
  pinRefused: boolean;
  referenceModel: ModelIdentifier | undefined;
  denied: readonly ModelIdentifier[];
  request: StepPickRequest | undefined;
  now: number;
}

/** Whether Rovara picks this step: the company's record is a saved one on a host with the facts, nothing is locked, and either nothing is pinned or the pin cannot be called. */
export const picksStep = (input: Pick<StepPickInput, "picking" | "setting" | "pinRefused">): boolean =>
  input.picking && input.setting?.locked !== true && (input.setting?.model === undefined || input.pinRefused);

/** The rule's answer for a step it picks. */
export function pickForStep(input: StepPickInput): PickOutcome {
  const checking = input.stage === "plan_check" || input.stage === "code_review" || input.stage === "security_review";
  const asked = input.request ?? STANDARD_CHANGE;
  const facts = factsForStep(input.facts, { denied: input.denied, differentVendorFrom: input.setting?.differentFrom?.level === "vendor" ? input.referenceModel : undefined });
  return pickModel({
    job: PICK_JOB_OF[input.stage], tier: asked.tier, reasons: asked.reasons, docsOnly: asked.docsOnly, rules: input.rules, candidates: facts, earlier: asked.earlier, change: asked.change, now: input.now,
    builder: checking ? input.referenceModel : undefined,
  });
}

/** The record of a model a company pinned (its own words), for a step that ran on the pin; undefined for any other way a model was chosen. */
export function pinRecordFor(input: { stage: StageId; pin: ModelPin | undefined; chosen: ModelIdentifier; viaPin: boolean; facts: readonly PickFact[]; request: StepPickRequest | undefined }): ModelPick | undefined {
  const { pin } = input;
  if (pin?.model === undefined || !input.viaPin || !same(pin.model, input.chosen)) return undefined;
  const asked = input.request ?? STANDARD_CHANGE;
  return pinPick({ job: PICK_JOB_OF[input.stage], tier: asked.tier, reasons: asked.reasons, fact: input.facts.find((fact) => same(fact.model, input.chosen)), model: input.chosen, source: pin.source, pin });
}

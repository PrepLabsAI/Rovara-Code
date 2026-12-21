// The one estimate service (pricing review 2026-12-02, section 4.2, PR 10). Start, the plan card, the plan tab and the task page all ask THIS and nobody computes an estimate of their own.
//
//   token profile of the stage (the budget per unit of plan size, or the project's own once it has history: `calibration.ts`)  x  the rate of the provider and model configured for that stage today
//     -> per stage and in all: `typicalMicros` (the median task) and `upToMicros` (the 90th-percentile task), "usually about $X, up to $Y" (owner decision 1).
//
// What it never does: return "unavailable" with no reason. A stage whose model has no rate is counted at the cautious rate and the estimate says so (`priced: false`, the stage's price is "missing_price", the basis is not
// model-priced). Every figure is in whole cents rounded UP (never promises less), so the Start quote, the plan estimate and Cloud's words show the same amount. It reads nothing and writes nothing.
import { MUTATION_EXTRA_UP_TO_CALLS, VISION_REVIEW_STAGE, visionReviewTokenProfile, type QuoteField, type QuoteModel, type QuotePrice, type QuoteSource } from "@agentx/contracts";
import {
  CALL_STAGES, CAUTIOUS_RATES, MODEL_STAGE_OF, OPTIONAL_STAGES, QUOTE_STAGES, QUOTE_STAGE_OF, defaultProfiles, mutationExtraProfile, optionalProfile, pricedFor, profileCostMicros, scaleProfile,
  type CallStage, type OptionalStage, type PlanSize, type ProfilePath, type ProfileSet, type QuoteStageName, type StageProfile, type StageRates,
} from "./token-profile.js";

const un = { state: "unavailable", reason: "not_measured" } as const;
const missingPrice = { state: "unavailable", reason: "missing_price" } as const;

/** What one stage of the install runs on today: its model, the source of its key and the price reference, and (when the gateway quoted them) its rates. */
export interface StageIdentity { model: QuoteField<QuoteModel>; source: QuoteField<QuoteSource>; price: QuoteField<QuotePrice>; rates?: StageRates | undefined }
/** The install's stages by name (the model-selection stages, and `designReview`, `secondReview`, `eval`). */
export type EstimateStages = Record<string, StageIdentity>;

export interface StageEstimate {
  stage: QuoteStageName | OptionalStage;
  optional: boolean;
  included: boolean;
  /** The stage is not priced yet because it waits for the plan (a Full task's Start prices only its planning): its figures are not a price and the quote leaves them unmeasured. */
  deferred?: true;
  typicalMicros: number;
  upToMicros: number;
  /** Every model call of the stage was priced at a real rate (false: some were counted at the cautious rate). */
  priced: boolean;
  model: QuoteField<QuoteModel>;
  source: QuoteField<QuoteSource>;
  price: QuoteField<QuotePrice>;
}

/** Where the profiles came from. `history` carries the project's completed-task count and the newest one. */
export interface ProfileBasis { kind: "default" | "history"; samples: number; newestSampleAt?: string | undefined }

export interface TaskEstimate {
  path: ProfilePath;
  stages: StageEstimate[];
  /** The sums over the included stages. */
  typicalMicros: number;
  upToMicros: number;
  /** Every included stage was priced at a real rate. */
  modelPriced: boolean;
  basis: ProfileBasis;
}

/** Which part of a task is priced: all of it, its planning stages alone (a Full task at Start), or the work after the plan (build, test and review, priced from the plan). */
export type EstimateScope = "all" | "planning" | "rest";

export interface EstimateTaskInput {
  path: ProfilePath;
  /** The part of the task to price (default all). */
  scope?: EstimateScope | undefined;
  /** How big the work is: the files the request names at Start, the plan's own size after it. Default: the smallest plan. */
  size?: PlanSize | undefined;
  /** The default budgets of the stages after planning are multiplied by this (what this task's own planning used, against its budget): `plan-pricing.ts`. Ignored for the project's own profiles. */
  scale?: number | undefined;
  stages: EstimateStages;
  options?: { designReview?: boolean | undefined; secondReview?: boolean | undefined; eval?: boolean | undefined } | undefined;
  /** The profiles to price: the project's own (`calibration.ts`), else the path's defaults. */
  profiles?: { set: ProfileSet; basis: ProfileBasis } | undefined;
  /**
   * The project's "test the tests" setting is Auto or Always: the build stage's "up to" includes one extra builder turn for planted mistakes no test caught (`mutationExtraUpToMicros`). The caller reads the setting; absent or false: the estimate is what it was.
   */
  mutationCheck?: boolean | undefined;
  /** BV9: the plan's rows with pictures (`visionPictureRowsOf`): the review stage's figures include the picture check's calls for them (`visionReviewTokenProfile`). Absent or 0: the estimate is what it was. */
  visionRows?: number | undefined;
}

/** What the automatic mutation check adds to a task's "up to": one extra builder turn at the build stage's rates (the cautious rate when none is known), in whole cents rounded up. */
export function mutationExtraUpToMicros(build: StageIdentity | undefined): number {
  return upToCent(profileCostMicros(pricedFor(mutationExtraProfile(MUTATION_EXTRA_UP_TO_CALLS).upTo, modelOf(build)), build?.rates ?? CAUTIOUS_RATES));
}

/** The model a stage runs on, when it is named. */
export const modelOf = (identity: StageIdentity | undefined): QuoteModel | undefined => (identity?.model.state === "available" ? identity.model.value : undefined);

const CENT_MICROS = 10_000;
/** Whole cents, rounded up: an estimate never promises less than its tokens cost. */
const upToCent = (micros: number): number => Math.ceil(micros / CENT_MICROS) * CENT_MICROS;

/** The one value every member shares, else "not measured" (a stage group over models that differ names no single one). */
function common<T>(values: readonly QuoteField<T>[]): QuoteField<T> {
  return values.length > 0 && values.every((value) => value.state === "available" && JSON.stringify(value) === JSON.stringify(values[0])) ? values[0]! : un;
}

interface Part { profile: StageProfile; identity: EstimateStages[string] | undefined }
type Identity = EstimateStages[string];
/** The model, source or price reference every used member shares. */
function shared<K extends "model" | "source" | "price">(used: ReadonlyArray<Identity | undefined>, key: K): Identity[K] {
  return common(used.map((identity) => identity?.[key] ?? un) as QuoteField<unknown>[]) as Identity[K];
}

function priceStage(stage: QuoteStageName | OptionalStage, optional: boolean, included: boolean, parts: readonly Part[]): StageEstimate {
  let typical = 0, upTo = 0, priced = true;
  for (const { profile, identity } of parts) {
    const rates = identity?.rates ?? CAUTIOUS_RATES;
    if (identity?.rates === undefined && (profile.typical.calls > 0 || profile.upTo.calls > 0)) priced = false;
    const model = modelOf(identity);
    typical += profileCostMicros(pricedFor(profile.typical, model), rates);
    upTo += profileCostMicros(pricedFor(profile.upTo, model), rates);
  }
  const used = parts.filter(({ profile }) => profile.typical.calls > 0 || profile.upTo.calls > 0).map(({ identity }) => identity);
  return {
    stage, optional, included,
    typicalMicros: upToCent(typical), upToMicros: Math.max(upToCent(upTo), upToCent(typical)), priced,
    model: shared(used, "model"), source: shared(used, "source"), price: priced ? shared(used, "price") : missingPrice,
  };
}

/** Whether a quote stage is priced in a scope. The optional design review is part of planning; a second review and an eval come after the plan. */
const inScope = (scope: EstimateScope, name: QuoteStageName | OptionalStage): boolean => {
  if (scope === "all") return true;
  const planning = name === "plan" || name === "designReview";
  return scope === "planning" ? planning : !planning;
};

const LATER_STAGES: ReadonlySet<string> = new Set(["build", "test", "review", "secondReview", "eval"]);

/** BV9: the picture check's calls as a stage profile (no cache use). */
function visionProfile(rows: number): StageProfile {
  const profile = visionReviewTokenProfile(rows);
  const of = (part: { calls: number; input: number; output: number }) => ({ ...part, cacheRead: 0, cacheWrite: 0 });
  return { typical: of(profile.typical), upTo: of(profile.upTo) };
}

/** What a stage carries beyond its own calls, so the stages still sum to the total. */
function extraPartsOf(name: QuoteStageName, input: EstimateTaskInput): Part[] {
  // "Test the tests": one extra builder turn, counted in the build stage's up-to only.
  if (name === "build" && input.mutationCheck === true) return [{ profile: mutationExtraProfile(MUTATION_EXTRA_UP_TO_CALLS), identity: input.stages["build"] }];
  // The picture check (BV9, always on): PCV, its calls run on its own model slot (`VISION_REVIEW_STAGE`: the code review's provider, at least Sonnet), priced in the review stage; a context that names no slot prices the code review's.
  const visionRows = input.visionRows ?? 0;
  if (name === "review" && visionRows > 0) return [{ profile: visionProfile(visionRows), identity: input.stages[VISION_REVIEW_STAGE] ?? input.stages["code_review"] }];
  return [];
}

/** The estimate of a task of this path on the install's stages as they are now. Never throws on a missing price; throws only when a figure is too large to hold. */
export function estimateTask(input: EstimateTaskInput): TaskEstimate {
  const scope = input.scope ?? "all";
  const base = input.profiles?.set ?? defaultProfiles(input.path, input.size);
  const scaled = input.profiles === undefined && input.scale !== undefined && input.scale !== 1;
  // The budgets of the stages after planning follow what this task's planning used; the planning stages' own budgets are never scaled by their own result.
  const set = scaled ? (Object.fromEntries(CALL_STAGES.map((stage) => [stage, QUOTE_STAGE_OF[stage] === "plan" ? base[stage] : { typical: scaleProfile(base[stage].typical, input.scale!), upTo: scaleProfile(base[stage].upTo, input.scale!) }])) as unknown as ProfileSet) : base;
  const basis = input.profiles?.basis ?? { kind: "default" as const, samples: 0 };
  const stages: StageEstimate[] = [];
  const deferred = (name: QuoteStageName | OptionalStage, ticked: boolean): boolean => scope === "planning" && ticked && LATER_STAGES.has(name);
  for (const name of QUOTE_STAGES) {
    const members = CALL_STAGES.filter((callStage) => QUOTE_STAGE_OF[callStage] === name);
    const parts: Part[] = [...members.map((callStage: CallStage) => ({ profile: set[callStage], identity: input.stages[MODEL_STAGE_OF[callStage]] })), ...extraPartsOf(name, input)];
    const priced = priceStage(name, false, inScope(scope, name), parts);
    stages.push(deferred(name, true) ? { ...priced, deferred: true } : priced);
  }
  for (const name of OPTIONAL_STAGES) {
    const ticked = input.options?.[name] === true;
    const priced = priceStage(name, true, ticked && inScope(scope, name), [{ profile: optionalProfile(name), identity: input.stages[name] }]);
    stages.push(deferred(name, ticked) ? { ...priced, deferred: true } : priced);
  }
  const included = stages.filter((stage) => stage.included);
  return {
    path: input.path, stages, basis,
    typicalMicros: included.reduce((sum, stage) => sum + stage.typicalMicros, 0),
    upToMicros: included.reduce((sum, stage) => sum + stage.upToMicros, 0),
    modelPriced: included.every((stage) => stage.priced),
  };
}

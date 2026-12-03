// The one estimate service (pricing review 2026-12-02, section 4.2, PR 10). Start, the plan card, the plan tab and the task page all ask THIS and nobody computes an estimate of their own.
//
//   token profile of the stage (default, or the project's own once it has history: `calibration.ts`)  x  the rate of the provider and model configured for that stage today
//     -> per stage and in all: `typicalMicros` (the median task) and `upToMicros` (the 90th-percentile task), "usually about $X, up to $Y" (owner decision 1).
//
// What it never does: return "unavailable" with no reason. A stage whose model has no rate is counted at the cautious rate and the estimate says so (`priced: false`, the stage's price is "missing_price", the basis is not
// model-priced). Every figure is in whole cents rounded UP (never promises less), so the Start quote, the plan estimate and Cloud's words show the same amount. It reads nothing and writes nothing.
import type { QuoteField, QuoteModel, QuotePrice, QuoteSource } from "@agentx/contracts";
import {
  CALL_STAGES, CAUTIOUS_RATES, MODEL_STAGE_OF, OPTIONAL_STAGES, QUOTE_STAGES, QUOTE_STAGE_OF, defaultProfiles, optionalProfile, profileCostMicros,
  type CallStage, type OptionalStage, type ProfilePath, type ProfileSet, type QuoteStageName, type StageProfile, type StageRates,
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
  typicalMicros: number;
  upToMicros: number;
  /** Every model call of the stage was priced at a real rate (false: some were counted at the cautious rate). */
  priced: boolean;
  model: QuoteField<QuoteModel>;
  source: QuoteField<QuoteSource>;
  price: QuoteField<QuotePrice>;
}

/** Where the profiles came from. `history` carries the project's completed-task count and the newest one; `install` the count of the install's own tasks (every project and company, tokens only, no time). */
export interface ProfileBasis { kind: "default" | "history" | "install"; samples: number; newestSampleAt?: string | undefined }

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

export interface EstimateTaskInput {
  path: ProfilePath;
  stages: EstimateStages;
  options?: { designReview?: boolean | undefined; secondReview?: boolean | undefined; eval?: boolean | undefined } | undefined;
  /** The profiles to price: the project's own (`calibration.ts`), else the path's defaults. */
  profiles?: { set: ProfileSet; basis: ProfileBasis } | undefined;
}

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
    typical += profileCostMicros(profile.typical, rates);
    upTo += profileCostMicros(profile.upTo, rates);
  }
  const used = parts.filter(({ profile }) => profile.typical.calls > 0 || profile.upTo.calls > 0).map(({ identity }) => identity);
  return {
    stage, optional, included,
    typicalMicros: upToCent(typical), upToMicros: Math.max(upToCent(upTo), upToCent(typical)), priced,
    model: shared(used, "model"), source: shared(used, "source"), price: priced ? shared(used, "price") : missingPrice,
  };
}

/** The estimate of a task of this path on the install's stages as they are now. Never throws on a missing price; throws only when a figure is too large to hold. */
export function estimateTask(input: EstimateTaskInput): TaskEstimate {
  const set = input.profiles?.set ?? defaultProfiles(input.path);
  const basis = input.profiles?.basis ?? { kind: "default" as const, samples: 0 };
  const stages: StageEstimate[] = [];
  for (const name of QUOTE_STAGES) {
    const members = CALL_STAGES.filter((callStage) => QUOTE_STAGE_OF[callStage] === name);
    stages.push(priceStage(name, false, true, members.map((callStage: CallStage) => ({ profile: set[callStage], identity: input.stages[MODEL_STAGE_OF[callStage]] }))));
  }
  for (const name of OPTIONAL_STAGES) stages.push(priceStage(name, true, input.options?.[name] === true, [{ profile: optionalProfile(name), identity: input.stages[name] }]));
  const included = stages.filter((stage) => stage.included);
  return {
    path: input.path, stages, basis,
    typicalMicros: included.reduce((sum, stage) => sum + stage.typicalMicros, 0),
    upToMicros: included.reduce((sum, stage) => sum + stage.upToMicros, 0),
    modelPriced: included.every((stage) => stage.priced),
  };
}

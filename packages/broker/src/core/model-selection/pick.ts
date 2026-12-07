// The pick rule (model system design 3, slice 4): which model runs each job of a task. ONE pure function. It names no model and reads only the data it is handed: the company's rules, the models on offer with their facts
// (works, ratings, price order, maker, retirement), the change tier, and, for a checking job, the builder's model. The same inputs give the same pick, whatever order the candidates come in.
//
// MONEY NEVER WEAKENS A CHECK (owner decision 2026-12-06): there is no budget in the inputs. A low monthly budget stops a task and asks (the ceiling card); it never moves a task to a cheaper model by itself.
//
// The order (design 3.3), for a job nobody pinned:
//   1. keep what the task started with (a checking job whose tier has gone up is picked again);
//   2. a person's change for this task;
//   3. (a pin is the resolver's own explicit path; `pinPick` writes its record)
//   4. raise the tier to the company's minimum;
//   5. remove what may not be used (a source or a maker the rules do not allow, a model that is not offered, has no price, does not work, was refused to this company, is retired, or is about to be);
//   6. keep the models that meet the job's bar; a check never takes the builder's own model while another is left, nor a model that scores below the builder;
//   7. choose: for a risky check the strongest group, then the cheapest for the job's own mix, then the company's own source before Rovara's AI, then the newer model, then the name;
//   8. nothing meets the bar: a check takes the best model left and runs as notes only; a doing job takes the next band down; nothing at all is no pick.
import {
  PICK_RULE_VERSION, canonicalModelName, isCheckJob, makerKeyOf,
  type ModelIdentifier, type ModelPick, type ModelPin, type ModelRules, type PickJob, type PickRuleCode, type PickTier, type PickTierReason, type RatingBand, type RatingJob, type RatingSource, type TaskModelChange, type OfferedRatingScoreSchema,
} from "@agentx/contracts";
import type { z } from "zod";

type Score = z.infer<typeof OfferedRatingScoreSchema>;
export interface PickRating { band: RatingBand; source: RatingSource; score?: Score | undefined }

/** What the rule knows of one model it may pick. Built from the gateway's offered list (`pick-facts.ts`); the rule reads nothing else about a model. */
export interface PickFact {
  model: ModelIdentifier;
  /** `rovara` for Rovara's own AI; else the company's own source. */
  source: string;
  /** Served by a key the company brought (not Rovara's AI). */
  ownKey: boolean;
  /** The provider's own word for the maker, when the list gave one. */
  maker?: string | undefined;
  /** It is offered to this company now and has answered a real call. */
  works: boolean;
  /** How cheap the model is among the offered ones for each job's own mix of tokens (0 is cheapest); undefined: it has no exact price, so it is never picked. */
  cost: { doing: number; checking: number } | undefined;
  ratings: Partial<Record<RatingJob, PickRating>>;
  /** The gateway's place in the strength order (1 the strongest), where the facts hold one. */
  strengthOrder?: number | undefined;
  /** The date the provider shuts the model off, when it has said. */
  endOfLifeAt?: string | undefined;
  /** A real call for this company was refused for this model. */
  refused?: boolean | undefined;
}

export interface PickInput {
  job: PickJob;
  tier: PickTier;
  /** The tier's own reason codes (at most three are kept on the pick). */
  reasons: readonly PickTierReason[];
  /** A small change that touches documents only: the one place the builder scales down. */
  docsOnly: boolean;
  rules: ModelRules;
  candidates: readonly PickFact[];
  /** For a checking job: the model that planned or built what is checked. */
  builder?: ModelIdentifier | undefined;
  /** The pick this task already made for this job. */
  earlier?: ModelPick | undefined;
  /** A person's change for this task. */
  change?: TaskModelChange | undefined;
  now: number;
}

export type PickOutcome = { ok: true; fact: PickFact; pick: ModelPick } | { ok: false };

const TIER_RANK: Readonly<Record<PickTier, number>> = { small: 0, standard: 1, risky: 2 };
const BAND_RANK: Readonly<Record<RatingBand | "unrated", number>> = { full: 0, light: 1, none: 2, unrated: 3 };
/** A model Rovara picks on its own is dropped this long before the provider shuts it off. */
export const PICK_RETIRING_DAYS = 7;
const DAY_MS = 86_400_000;

/** The rating that stands for a job: the job's own, else (build, plan, plan check, quick) the code-review rating from the gating test, as the design reads it until real tasks say otherwise. */
const RATING_FALLBACK: Readonly<Record<PickJob, readonly RatingJob[]>> = {
  plan: ["build", "code_review"], build: ["build", "code_review"], plan_check: ["plan_check", "code_review"], code_review: ["code_review"], security_review: ["security_review"], quick: ["quick", "code_review"],
};
export function ratingOf(fact: PickFact, job: PickJob): PickRating | undefined {
  for (const jobName of RATING_FALLBACK[job]) { const found = fact.ratings[jobName]; if (found !== undefined) return found; }
  return undefined;
}
const bandOf = (fact: PickFact, job: PickJob): RatingBand | "unrated" => ratingOf(fact, job)?.band ?? "unrated";
const same = (a: ModelIdentifier, b: ModelIdentifier): boolean => canonicalModelName(a) === canonicalModelName(b);
const versionOf = (model: ModelIdentifier): number[] => (canonicalModelName(model).match(/\d+/gu) ?? []).map(Number);

/** Negative when `a` is the stronger checker for the job: a higher score wins (more caught, then fewer wrong blocks); without scores the gateway's order; a scored model beats an unscored one; then the band. */
export function strongerFirst(a: PickFact, b: PickFact, job: PickJob): number {
  const left = ratingOf(a, job)?.score, right = ratingOf(b, job)?.score;
  if (left !== undefined && right !== undefined) return byScore(left, right);
  if (left !== undefined || right !== undefined) return left !== undefined ? -1 : 1;
  if (a.strengthOrder !== undefined && b.strengthOrder !== undefined && a.strengthOrder !== b.strengthOrder) return a.strengthOrder - b.strengthOrder;
  return BAND_RANK[bandOf(a, job)] - BAND_RANK[bandOf(b, job)];
}

/** Two scores compared as fractions (no division): more caught of what they were asked wins, then fewer wrong blocks of the correct ones. */
function byScore(left: Score, right: Score): number {
  const caught = right.caught * left.of - left.caught * right.of;
  if (caught !== 0) return caught < 0 ? -1 : 1;
  const wrong = left.wrongBlocks * right.ofCorrect - right.wrongBlocks * left.ofCorrect;
  return wrong === 0 ? 0 : wrong < 0 ? -1 : 1;
}

/** The strongest group: every model within one case of the best score (ten cases cannot rank two strong models finer than that). Models with scores lead; without any, the gateway's first place; without either, all. */
function strongestGroup(pool: readonly PickFact[], job: PickJob): PickFact[] {
  const scored = pool.filter((fact) => ratingOf(fact, job)?.score !== undefined);
  if (scored.length > 0) {
    const best = [...scored].sort((a, b) => strongerFirst(a, b, job))[0]!;
    const top = ratingOf(best, job)!.score!;
    return scored.filter((fact) => { const s = ratingOf(fact, job)!.score!; return s.caught >= top.caught - 1 && s.wrongBlocks <= top.wrongBlocks + 1; });
  }
  const placed = pool.filter((fact) => fact.strengthOrder !== undefined);
  if (placed.length > 0) { const first = Math.min(...placed.map((fact) => fact.strengthOrder!)); return placed.filter((fact) => fact.strengthOrder === first); }
  return [...pool];
}

function newerFirst(a: ModelIdentifier, b: ModelIdentifier): number {
  const left = versionOf(a), right = versionOf(b);
  for (let at = 0; at < Math.max(left.length, right.length); at += 1) { const difference = (right[at] ?? -1) - (left[at] ?? -1); if (difference !== 0) return difference; }
  return 0;
}

/** The order of choice among equals (design 3.3 step 7): the cheaper model for the job's own mix, the company's own source, the newer model, the name. Total, so the same inputs always give the same answer. */
function choiceOrder(job: PickJob): (a: PickFact, b: PickFact) => number {
  const mix = isCheckJob(job) ? "checking" : "doing";
  return (a, b) => (a.cost?.[mix] ?? 0) - (b.cost?.[mix] ?? 0) || Number(b.ownKey) - Number(a.ownKey) || newerFirst(a.model, b.model) || canonicalModelName(a.model).localeCompare(canonicalModelName(b.model)) || a.source.localeCompare(b.source);
}

/** Whether the company's rules let this model be picked: its source (Rovara's AI unless the rules say never; its own sources as listed) and its maker. */
export function ruleAllows(rules: ModelRules, fact: Pick<PickFact, "model" | "ownKey" | "source" | "maker">): boolean {
  if (fact.ownKey ? rules.sources !== "all" && !rules.sources.includes(fact.source) : rules.rovaraAi === "never") return false;
  return rules.makersAllowed === "all" || rules.makersAllowed.includes(makerKeyOf(fact.model, fact.maker));
}

/** Whether Rovara may pick the model at all: offered, working, priced, not refused to this company, allowed by the rules, and not retired or about to be. */
function usable(fact: PickFact, rules: ModelRules, now: number): boolean {
  if (!fact.works || fact.refused === true || fact.cost === undefined || !ruleAllows(rules, fact)) return false;
  if (fact.endOfLifeAt !== undefined) {
    const ends = Date.parse(fact.endOfLifeAt);
    if (Number.isFinite(ends) && ends - now <= PICK_RETIRING_DAYS * DAY_MS) return false;
  }
  return true;
}

const ratingFromOf = (fact: PickFact, job: PickJob): Pick<ModelPick, "ratingFrom"> => { const from = ratingOf(fact, job)?.source; return from === undefined ? {} : { ratingFrom: from }; };

function record(input: PickInput, fact: PickFact, rule: PickRuleCode, extra: Partial<ModelPick> = {}): ModelPick {
  return {
    job: input.job, model: { provider: fact.model.provider, modelId: fact.model.modelId }, source: fact.source, tier: input.tier, reasons: input.reasons.slice(0, 3).map((reason) => ({ ...reason })),
    rule, band: bandOf(fact, input.job), ...ratingFromOf(fact, input.job), by: "rovara", ruleVersion: PICK_RULE_VERSION, ...extra,
  };
}

/** The job's tier after the company's minimum and a person's "stronger checks": a quick answer has none. */
function tierFor(input: PickInput, changed: boolean): PickTier {
  let tier = input.tier;
  if (TIER_RANK[input.rules.minimumTier] > TIER_RANK[tier]) tier = input.rules.minimumTier;
  if (changed && isCheckJob(input.job)) tier = "risky";
  return tier;
}

/** Step 1: keep what the task started with, while the model can still be called. A check that has not started, on a task whose tier went up, is picked again; so is a job a person has since named another model for. */
function keptPick(input: PickInput): PickOutcome | undefined {
  const { earlier, change, job } = input;
  if (earlier === undefined || earlier.job !== job) return undefined;
  const renamed = change?.mode === "one_job" && change.job === job && change.model !== undefined && !same(change.model, earlier.model);
  if (renamed || (isCheckJob(job) && TIER_RANK[input.tier] > TIER_RANK[earlier.tier])) return undefined;
  const kept = input.candidates.find((fact) => same(fact.model, earlier.model) && fact.works && fact.refused !== true);
  return kept === undefined ? undefined : { ok: true, fact: kept, pick: earlier };
}

/**
 * Whether `checker`, rated "full" for a checking job (so it would block), is a WEAKER checker than the model that built or planned what it checks (owner decision 2026-12-06: checkers are stronger than the builder, everywhere:
 * the rule's own pick, a company pin and a person's change for one task). A checker below the bar is not "weaker" here: it runs as notes only anyway (the gate), unless an owner accepts it. Unknown facts are not weaker.
 */
export function weakerThanBuilder(checker: PickFact | undefined, builder: PickFact | undefined, job: PickJob): boolean {
  if (!isCheckJob(job) || checker === undefined || builder === undefined || same(checker.model, builder.model) || bandOf(checker, job) !== "full") return false;
  return strongerFirst(checker, builder, job) > 0;
}

/** Step 2: the model a person named for this job of this task, when it may be used. A check named on a model weaker than the builder is not taken: `weaker` names it, and the rule picks instead and says so. */
function namedPick(input: PickInput): PickOutcome | { weaker: ModelIdentifier } | undefined {
  const { change, job } = input;
  if (change?.mode !== "one_job" || change.job !== job || change.model === undefined) return undefined;
  const named = input.candidates.find((fact) => same(fact.model, change.model!));
  if (named === undefined || !usable(named, input.rules, input.now)) return undefined;
  const builderFact = input.builder === undefined ? undefined : input.candidates.find((fact) => same(fact.model, input.builder!));
  if (weakerThanBuilder(named, builderFact, job)) return { weaker: named.model };
  return { ok: true, fact: named, pick: record({ ...input, tier: tierFor(input, false) }, named, "CHANGED_FOR_TASK", { by: "task_override", who: { by: change.by, at: change.at } }) };
}

/** The pool a check chooses from: a model other than the builder's when there is one (else the builder's own, and the pick says so), at least as strong as the builder when any is. */
function checkPool(input: PickInput, meets: readonly PickFact[]): { pool: PickFact[]; sameAsBuilder: boolean } {
  let pool = [...meets];
  if (input.builder === undefined) return { pool, sameAsBuilder: false };
  const others = pool.filter((fact) => !same(fact.model, input.builder!));
  const sameAsBuilder = others.length === 0;
  if (!sameAsBuilder) pool = others;
  const builderFact = input.candidates.find((fact) => same(fact.model, input.builder!));
  if (builderFact !== undefined && !sameAsBuilder) {
    const atLeast = pool.filter((fact) => strongerFirst(fact, builderFact, input.job) <= 0);
    if (atLeast.length > 0) pool = atLeast;
  }
  return { pool, sameAsBuilder };
}

/** The ONE rule code of a pick made among models that meet the bar. */
function ruleOfMet(input: PickInput, chosen: PickFact, how: { fallback: boolean; sameAsBuilder: boolean; tier: PickTier }): PickRuleCode {
  const checking = isCheckJob(input.job);
  const builderFact = input.builder === undefined ? undefined : input.candidates.find((fact) => same(fact.model, input.builder!));
  if (how.fallback) return "ROVARA_AI_FALLBACK";
  if (checking && how.sameAsBuilder) return "SAME_AS_BUILDER";
  if (checking && how.tier === "risky") return "STRONGEST_RISKY";
  if (checking && builderFact !== undefined && strongerFirst(chosen, builderFact, input.job) < 0) return "STRONGER_THAN_BUILDER";
  if (input.job === "build" && how.tier === "small" && input.docsOnly) return "LOWER_COST_SMALL";
  return "LOWEST_COST_RATED";
}

/** Step 8: nothing meets the bar. A check runs as notes only on the best model left; a doing job takes the next band down. */
function belowBarPick(input: PickInput, withTier: PickInput, eligible: readonly PickFact[], finish: (pick: ModelPick) => ModelPick): PickOutcome {
  const { job } = input;
  const order = choiceOrder(job);
  const byBand = (a: PickFact, b: PickFact): number => BAND_RANK[bandOf(a, job)] - BAND_RANK[bandOf(b, job)];
  if (!isCheckJob(job)) {
    const next = [...eligible].sort((a, b) => byBand(a, b) || order(a, b))[0]!;
    return { ok: true, fact: next, pick: finish(record(withTier, next, "NEXT_BEST_DOING")) };
  }
  // The best model left runs as notes only (the gate reads its rating; an owner's accept is the one way it may block).
  const others = input.builder === undefined ? [...eligible] : eligible.filter((fact) => !same(fact.model, input.builder!));
  const left = others.length > 0 ? others : [...eligible];
  const best = left.sort((a, b) => byBand(a, b) || strongerFirst(a, b, job) || order(a, b))[0]!;
  return { ok: true, fact: best, pick: finish(record(withTier, best, "NOTES_ONLY_NO_RATED")) };
}

export function pickModel(input: PickInput): PickOutcome {
  const kept = keptPick(input);
  if (kept !== undefined) return kept;
  const named = namedPick(input);
  if (named !== undefined && "ok" in named) return named;
  const outcome = ruledPick(input);
  // A person named a checker weaker than the builder: the rule's own pick stands in, and the task says which model was not used and why (unless the rule's own pick is that very model: no other is left).
  return named === undefined || !outcome.ok || same(outcome.fact.model, named.weaker) ? outcome : { ...outcome, pick: { ...outcome.pick, insteadOf: { model: `${named.weaker.provider}/${named.weaker.modelId}`.slice(0, 200), why: "weaker_than_builder" } } };
}

/** Steps 4 to 8: the rule's own pick (with a person's "stronger checks" or "lower cost" for the task). */
function ruledPick(input: PickInput): PickOutcome {
  const { job, candidates, rules, now, change } = input;
  const checking = isCheckJob(job);
  // 4. The company's minimum tier, and "stronger checks" for this task.
  const mode = change?.mode;
  const lowerCost = mode === "lower_cost" && job === "build";
  const applied = change !== undefined && ((mode === "stronger_checks" && checking) || lowerCost);
  const withTier: PickInput = { ...input, tier: job === "quick" ? input.tier : tierFor(input, applied && mode === "stronger_checks") };
  const tier = withTier.tier;
  const finish = (pick: ModelPick): ModelPick => (!applied ? pick : { ...pick, rule: "CHANGED_FOR_TASK", by: "task_override", who: { by: change.by, at: change.at } });
  // 5. Remove what may not be used.
  const eligible = candidates.filter((fact) => usable(fact, rules, now));
  if (eligible.length === 0) return { ok: false };
  // 6. The models that meet the job's bar: a check needs "full"; a doing job needs "full" too, except the one place the builder scales down (a documents-only small change, a quick answer, a person's lower-cost change).
  const lightOk = job === "quick" || (job === "build" && ((tier === "small" && input.docsOnly) || lowerCost));
  const meets = eligible.filter((fact) => BAND_RANK[bandOf(fact, job)] <= (lightOk ? 1 : 0));
  if (meets.length === 0) return belowBarPick(input, withTier, eligible, finish);
  return pickAmongMeets(input, withTier, { eligible, meets }, finish);
}

/** Step 7: among the models that meet the bar, the pick (the pool a check chooses from, the strongest group when risky, then the order of choice) and its one rule code. */
function pickAmongMeets(input: PickInput, withTier: PickInput, models: { eligible: readonly PickFact[]; meets: readonly PickFact[] }, finish: (pick: ModelPick) => ModelPick): PickOutcome {
  const { tier, job } = withTier;
  const checking = isCheckJob(job);
  const { pool: candidatesPool, sameAsBuilder } = checking ? checkPool(input, models.meets) : { pool: [...models.meets], sameAsBuilder: false };
  const pool = checking && tier === "risky" ? strongestGroup(candidatesPool, job) : candidatesPool;
  const chosen = [...pool].sort(choiceOrder(job))[0]!;
  // The company has working models of its own but none is rated for this job: Rovara's AI stands in, and the pick says so.
  const ownEligible = models.eligible.filter((fact) => fact.ownKey);
  const fallback = !chosen.ownKey && ownEligible.length > 0 && !models.meets.some((fact) => fact.ownKey);
  const rule = ruleOfMet(input, chosen, { fallback, sameAsBuilder, tier });
  return { ok: true, fact: chosen, pick: finish(record(withTier, chosen, rule, fallback ? { ownSource: ownEligible[0]!.source } : {})) };
}

/**
 * The record of a model a company PINNED for a job (the resolver's explicit path): the pin's own words. A pin the migration kept from before says so; an owner's accept of a model below the bar says that (and the pick
 * still runs as notes only if the accept is no longer live: the gate decides, not this record); every other pin is "pinned by <person>".
 */
export function pinPick(input: { job: PickJob; tier: PickTier; reasons: readonly PickTierReason[]; fact: PickFact | undefined; model: ModelIdentifier; source: string; pin: Pick<ModelPin, "by" | "at" | "keptFromBefore" | "accept"> }): ModelPick {
  const { pin, fact } = input;
  const band = fact === undefined ? "unrated" : bandOf(fact, input.job);
  const accepted = pin.accept !== undefined && isCheckJob(input.job) && band !== "full";
  const rule: PickRuleCode = pin.keptFromBefore === true ? "KEPT_FROM_BEFORE" : accepted ? "BELOW_BAR_ACCEPTED" : "PINNED";
  const who = accepted ? { by: pin.accept!.by, at: pin.accept!.at } : { by: pin.by, at: pin.at };
  const from = fact === undefined ? undefined : ratingOf(fact, input.job)?.source;
  return {
    job: input.job, model: { provider: input.model.provider, modelId: input.model.modelId }, source: input.source, tier: input.tier, reasons: input.reasons.slice(0, 3).map((reason) => ({ ...reason })),
    rule, band, ...(from === undefined ? {} : { ratingFrom: from }), by: "pin", ...(pin.keptFromBefore === true ? {} : { who }), ruleVersion: PICK_RULE_VERSION,
  };
}

// What a task is expected to use, in TOKENS (pricing review 2026-12-02, section 4.2 step 1, PR 10; per-plan pricing 2026-12-03). A profile is a count of model calls and the tokens they send and read, by class; the estimate
// service multiplies it by the rate of the provider and model configured for that stage today, so a model switch changes the estimate at once. Tokens, not dollars: tokens carry over across a model change far better than
// dollars do.
//
// The DEFAULT budgets are the last fallback, and they are budgets PER UNIT OF PLAN SIZE, never one flat figure: a stage's calls are a base plus so many per file, per work item and per check the plan names (`UnitCalls`),
// so a plan that touches one file is priced below a plan that touches ten. The planning stages (understand, plan, plan check) are sized by the files the REQUEST names, because that is all Start knows; the stages after the
// plan (build, checks, reviews, pull request) are sized by the plan itself (`PlanSize`). One per-call token mix serves every stage until real runs say otherwise. Once a project has completed tasks, `calibration.ts`
// replaces these with the project's own per-stage tokens, scaled by plan size again; `plan-pricing.ts` also scales them by what this task's own planning stages used.

/** The tokens of one or more calls, by class: `input` is the uncached input, the cache classes are counted apart (as the gateway's receipts count them). */
export interface TokenProfile { calls: number; input: number; output: number; cacheRead: number; cacheWrite: number }

/** Dollars per million tokens as whole micro-dollars, by class (a gateway rate quote's base rates; the cache write is the 5-minute write rate). */
export interface TokenRates { input: number; output: number; cacheRead: number; cacheWrite: number }
/** A model's rates, with the dearer rates a very long request is charged (a band applies when the call's whole input is above its `aboveInputTokens`). */
export interface StageRates extends TokenRates { longContext?: ReadonlyArray<{ aboveInputTokens: number; rates: TokenRates }> | undefined }

/**
 * What a stage with no known price is counted at, per million tokens: a top-tier frontier model's list price (the broker's own `UNKNOWN_MODEL_PRICE`, $15 in and $75 out). High on purpose: an estimate for a model nothing
 * prices is never cheap, and it says so (the stage's price is "missing_price", the quote's `modelPriced` is false).
 */
export const CAUTIOUS_RATES: TokenRates = Object.freeze({ input: 15_000_000, output: 75_000_000, cacheRead: 1_500_000, cacheWrite: 18_750_000 });

/** The kinds of model call a task makes, named as the model-selection stages are (`checks` runs commands and has no model of its own: the build model stands). */
export const CALL_STAGES = ["understand", "plan", "plan_check", "build", "checks", "code_review", "security_review", "pull_request"] as const;
export type CallStage = (typeof CALL_STAGES)[number];
/** The model whose rate prices a call stage (the context's stage key). */
export const MODEL_STAGE_OF: Readonly<Record<CallStage, CallStage>> = { understand: "understand", plan: "plan", plan_check: "plan_check", build: "build", checks: "build", code_review: "code_review", security_review: "security_review", pull_request: "pull_request" };
/** The four stage names a quote shows (Cloud already labels these: Planning, Building, Testing, Review). */
export const QUOTE_STAGES = ["plan", "build", "test", "review"] as const;
export type QuoteStageName = (typeof QUOTE_STAGES)[number];
export const QUOTE_STAGE_OF: Readonly<Record<CallStage, QuoteStageName>> = { understand: "plan", plan: "plan", plan_check: "plan", build: "build", pull_request: "build", checks: "test", code_review: "review", security_review: "review" };

/** Work a person may tick at Start. Each has its own profile, so ticking one adds a number instead of blanking the estimate. */
export const OPTIONAL_STAGES = ["designReview", "secondReview", "eval"] as const;
export type OptionalStage = (typeof OPTIONAL_STAGES)[number];

/** The kinds of run an estimate is kept for (the same words as `EstimatePath` in estimate.ts). */
export type ProfilePath = "QUICK" | "FULL" | "TASK" | "AGENT";

/** A stage's typical (median) and up-to (90th percentile) token use. */
export interface StageProfile { typical: TokenProfile; upTo: TokenProfile }
export type ProfileSet = Readonly<Record<CallStage, StageProfile>>;

/**
 * The default per-call token mix of a model WITH a prompt cache (Claude): a coding step reads a long cached context and writes an answer. A model with none is priced by `pricedFor` below, which counts the cached share as plain input. The input side is the same for every stage; the OUTPUT is the stage's own (G1206-277: one flat 1,200 tokens a call priced a
 * 12-06 one-line change at up to $1.10 when it cost $1.29, because a plan document, a diff and a review write several times what a classification does, and a reasoning model also writes the thinking it is billed for).
 * Output per call by stage, in tokens: the plan document and the build's edits are the largest, a review's findings next, a pull request's description and a plain check the smallest. At Sonnet's list price one default
 * call is about $0.06 to $0.12.
 */
export const CALL_OUTPUT_TOKENS: Readonly<Record<CallStage, number>> = Object.freeze({
  understand: 1_400, plan: 3_200, plan_check: 1_800, build: 2_200, checks: 600, code_review: 1_800, security_review: 1_500, pull_request: 700,
});
export const CALL_MIX = { input: 4_000, cacheRead: 40_000, cacheWrite: 4_000, output: 1_200 } as const;
const callsOf = (calls: number, output: number = CALL_MIX.output): TokenProfile => {
  const n = Math.ceil(calls - 1e-9);
  return { calls: n, input: Math.ceil(calls * CALL_MIX.input - 1e-9), output: Math.ceil(calls * output - 1e-9), cacheRead: Math.ceil(calls * CALL_MIX.cacheRead - 1e-9), cacheWrite: Math.ceil(calls * CALL_MIX.cacheWrite - 1e-9) };
};

/** How big a plan is, as the units the budgets are per: the files it changes, its work items and its checks and tests (each at least 1: a plan is never smaller than one of each). */
export interface PlanSize { files: number; workItems: number; checks: number }
/** One file, one work item, one check: the smallest plan, and what a stage with no size known is priced at. */
export const SMALLEST_PLAN: PlanSize = Object.freeze({ files: 1, workItems: 1, checks: 1 });
/** A size from counts: each at least 1 and a whole number. */
export const planSizeFrom = (counts: { files: number; workItems: number; checks: number }): PlanSize => ({ files: Math.max(1, Math.floor(counts.files)), workItems: Math.max(1, Math.floor(counts.workItems)), checks: Math.max(1, Math.floor(counts.checks)) });

/** A stage's model calls: a base, plus so many per file, per work item and per check. */
export interface UnitCalls { base: number; perFile: number; perItem: number; perCheck: number }
const unit = (base: number, perFile = 0, perItem = 0, perCheck = 0): UnitCalls => ({ base, perFile, perItem, perCheck });
const callsFor = (u: UnitCalls, size: PlanSize): number => u.base + u.perFile * size.files + u.perItem * size.workItems + u.perCheck * size.checks;

type StageUnits = Readonly<Record<CallStage, { typical: UnitCalls; upTo: UnitCalls }>>;
const stageUnits = (rows: Readonly<Record<CallStage, [UnitCalls, UnitCalls]>>): StageUnits =>
  Object.fromEntries(CALL_STAGES.map((stage) => [stage, { typical: rows[stage][0], upTo: rows[stage][1] }])) as unknown as StageUnits;

/** The stages that run before a plan exists, sized by the files the request names (the rest are sized by the plan). */
export const PLANNING_CALL_STAGES: readonly CallStage[] = ["understand", "plan", "plan_check"];
const isPlanning = (stage: CallStage): boolean => PLANNING_CALL_STAGES.includes(stage);

/**
 * Call budgets per stage, typical (the median task) and up to (the 90th-percentile task), by path.
 * G1206-277: every "up to" of a path that builds and reviews carries ONE review-fix round (a review finds something, the builder fixes it, the checks and the review run again): one more build call, one more review call and half
 * a checks call on top of what it was, so a task that needed that round is inside the range as worded.
 * G1204-110: "typical" is the median task, which has no plan-format retry and one review round; the retries and extra rounds of a less ordinary task are what "up to" is for (the plan's up-to is three calls against one typical, the code review's two
 * against one, the build's about three times). A task that costs between the two, as a Full task with two format retries did ($0.75 between $0.35 and $1.00), is inside the estimate as worded. The figures are not moved for one task: a project's own
 * history replaces these defaults (`calibration.ts`) once it has completed tasks, which is where retries that really happen are counted. The plan-format retries themselves are rarer now (`tolerantPlanObject` reads the harmless shapes).
 */
const UNIT_CALLS: Readonly<Record<ProfilePath, StageUnits>> = {
  FULL: stageUnits({
    understand: [unit(1, 0.25), unit(2, 0.75)], plan: [unit(1, 0.5), unit(3, 1)], plan_check: [unit(1, 0.25), unit(2, 0.5)],
    build: [unit(1, 0.5, 2), unit(4, 1.5, 5)], checks: [unit(0.5, 0, 0, 0.5), unit(1.5, 0, 0, 1.5)], code_review: [unit(1, 0.25, 0.25), unit(3, 0.75, 0.5)],
    security_review: [unit(0.25, 0.1), unit(1, 0.25)], pull_request: [unit(1), unit(2)],
  }),
  QUICK: stageUnits({
    understand: [unit(0.75, 0.25), unit(2, 0.5)], plan: [unit(1, 0.5), unit(3, 1)], plan_check: [unit(0.5), unit(2)],
    build: [unit(1, 0.5, 1.5), unit(4, 1, 3)], checks: [unit(0.5, 0, 0, 0.5), unit(1.5, 0, 0, 1)], code_review: [unit(0.5, 0.25, 0.25), unit(2.5, 0.5, 0.5)],
    security_review: [unit(0, 0.1), unit(0.5, 0.25)], pull_request: [unit(0.5), unit(1)],
  }),
  // A task with no workflow and an agent-step run have no plan to size: their budgets are a base only.
  TASK: stageUnits({
    understand: [unit(1), unit(3)], plan: [unit(3), unit(7)], plan_check: [unit(2), unit(5)], build: [unit(11), unit(28)], checks: [unit(1), unit(3)],
    code_review: [unit(3), unit(7)], security_review: [unit(1), unit(3)], pull_request: [unit(1), unit(3)],
  }),
  AGENT: stageUnits({
    understand: [unit(0), unit(1)], plan: [unit(1), unit(3)], plan_check: [unit(0), unit(2)], build: [unit(4), unit(12)], checks: [unit(0), unit(1)],
    code_review: [unit(1), unit(2)], security_review: [unit(0), unit(1)], pull_request: [unit(0), unit(1)],
  }),
};

/**
 * The size a path is priced at when no plan exists yet: the request's named files stand for the plan's files and work items (one work item per file), and one check. `files` is what the request names.
 */
export const startSizeOf = (files: number): PlanSize => planSizeFrom({ files, workItems: files, checks: 1 });

/** The static call count of one stage at a size (the driver `calibration.ts` scales a project's own history by): typical. */
export const stageDriverCalls = (path: ProfilePath, stage: CallStage, size: PlanSize): number => callsFor(UNIT_CALLS[path][stage].typical, isPlanning(stage) ? { ...SMALLEST_PLAN, files: size.files, workItems: 0, checks: 0 } : size);

/**
 * The default profile of every call stage for a path at a plan size: each stage's calls are its base plus its per-file, per-work-item and per-check budgets. The planning stages are sized by `size.files` alone (the
 * request's named files, or the plan's files once it exists); the later stages by the whole size. Default (no size): the smallest plan.
 */
export function defaultProfiles(path: ProfilePath, size: PlanSize = SMALLEST_PLAN): ProfileSet {
  const table = UNIT_CALLS[path];
  const sized = (stage: CallStage): PlanSize => (isPlanning(stage) ? { files: size.files, workItems: 0, checks: 0 } : size);
  return Object.fromEntries(CALL_STAGES.map((stage) => [stage, { typical: callsOf(callsFor(table[stage].typical, sized(stage)), CALL_OUTPUT_TOKENS[stage]), upTo: callsOf(callsFor(table[stage].upTo, sized(stage)), CALL_OUTPUT_TOKENS[stage]) }])) as unknown as ProfileSet;
}

/** A profile with every token count multiplied by `factor` (rounded up; a profile with no calls stays empty): a stage's tokens scaled to a bigger or smaller plan, or to what this task's planning really used. */
export function scaleProfile(profile: TokenProfile, factor: number): TokenProfile {
  if (profile.calls === 0 || factor === 1) return profile;
  const up = (n: number): number => Math.ceil(n * factor - 1e-9);
  return { calls: Math.max(1, up(profile.calls)), input: up(profile.input), output: up(profile.output), cacheRead: up(profile.cacheRead), cacheWrite: up(profile.cacheWrite) };
}

/** Relative cost of a token class at a reference price (Sonnet's list price, doubled to stay whole): only the ORDER or the RATIO of token loads matters, never a dollar figure. */
export const tokenWeight = (t: TokenProfile): number => t.input * 20 + t.output * 100 + t.cacheRead * 2 + t.cacheWrite * 25;

/** The default profile of optional work (design review, second review, eval): typical and up to calls on a reviewer's model. */
const OPTIONAL_CALLS: Readonly<Record<OptionalStage, { typical: number; upTo: number }>> = {
  designReview: { typical: 4, upTo: 8 },
  secondReview: { typical: 3, upTo: 6 },
  eval: { typical: 6, upTo: 20 },
};
const OPTIONAL_OUTPUT: Readonly<Record<OptionalStage, number>> = { designReview: CALL_OUTPUT_TOKENS.plan_check, secondReview: CALL_OUTPUT_TOKENS.code_review, eval: CALL_MIX.output };
export const optionalProfile = (stage: OptionalStage): StageProfile => ({ typical: callsOf(OPTIONAL_CALLS[stage].typical, OPTIONAL_OUTPUT[stage]), upTo: callsOf(OPTIONAL_CALLS[stage].upTo, OPTIONAL_OUTPUT[stage]) });

/**
 * The extra cost of the automatic mutation check ("test the tests"), counted in the Start quote's "up to" when the project's setting is Auto or Always: at most one extra builder turn, as `calls` model calls at the build
 * stage's rates. Up-to only (a typical task's tests catch the planted mistakes and need no extra turn). The test runs are compute, not model spend, so they add nothing here.
 */
export const mutationExtraProfile = (calls: number): StageProfile => ({ typical: callsOf(0), upTo: callsOf(calls, CALL_OUTPUT_TOKENS.build) });

const MILLION = 1_000_000n;

/** The rates a profile is priced at: the highest long-context band the call's average whole input is above, else the base rates. */
function ratesFor(profile: TokenProfile, rates: StageRates): TokenRates {
  const perCall = Math.floor((profile.input + profile.cacheRead + profile.cacheWrite) / Math.max(1, profile.calls));
  let chosen: TokenRates = rates;
  for (const band of rates.longContext ?? []) if (perCall > band.aboveInputTokens) chosen = band.rates;
  return chosen;
}

/**
 * Whether calls to this model carry a prompt cache. Only Claude does (the Anthropic key, or Bedrock InvokeModel): every other model goes through Converse or Chat Completions, which drop the cache markers
 * (model-gateway `rovara-ai-call.ts` `converseCall`, `server.ts`), so a call on one reads nothing from a cache.
 */
export const modelHasPromptCache = (model: { provider: string; modelId: string }): boolean => /^(?:anthropic|amazon-bedrock)$/iu.test(model.provider) && /(?:^|\.)claude-/iu.test(model.modelId);

/**
 * The profile as the named model is billed: the one per-model cache rule. A model with no prompt cache pays full input price for what a cached model reads or writes, so its cached share is folded into plain input
 * (the default mix and a project's own history from Claude runs alike). A model not named (no rate known, priced at the cautious rate) or with a cache keeps the profile as it is.
 */
export function pricedFor(profile: TokenProfile, model: { provider: string; modelId: string } | undefined): TokenProfile {
  if (model === undefined || modelHasPromptCache(model) || (profile.cacheRead === 0 && profile.cacheWrite === 0)) return profile;
  return { calls: profile.calls, input: profile.input + profile.cacheRead + profile.cacheWrite, output: profile.output, cacheRead: 0, cacheWrite: 0 };
}

/** What a profile costs at a model's rates, in whole micro-dollars rounded UP (an estimate is never below what its tokens cost). BigInt, so a large count at a large rate loses nothing. */
export function profileCostMicros(profile: TokenProfile, rates: StageRates): number {
  const r = ratesFor(profile, rates);
  const product = BigInt(profile.input) * BigInt(r.input) + BigInt(profile.output) * BigInt(r.output) + BigInt(profile.cacheRead) * BigInt(r.cacheRead) + BigInt(profile.cacheWrite) * BigInt(r.cacheWrite);
  const micros = (product + MILLION - 1n) / MILLION;
  if (micros > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("the estimate is too large to hold");
  return Number(micros);
}

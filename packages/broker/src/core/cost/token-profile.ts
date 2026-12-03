// What a task is expected to use, in TOKENS (pricing review 2026-12-02, section 4.2 step 1, PR 10). A profile is a count of model calls and the tokens they send and read, by class; the estimate service multiplies it by the
// rate of the provider and model configured for that stage today, so a model switch changes the estimate at once. Tokens, not dollars: tokens carry over across a model change far better than dollars do.
//
// Where the DEFAULT profiles come from: there is no measured token history of Rovara's own runs yet (PR 8 starts recording estimate versus actual), so the call counts below are the old fixed dollar defaults
// ($1 to $3 for a quick task, $4 to $10 for a full one, ...) turned back into calls at Claude Sonnet's list price. A default therefore reproduces the old numbers on a Sonnet-priced model and moves with the price of
// any other (the unit test pins that). One per-call token mix serves every stage until real runs say otherwise. Once a project has completed tasks, `calibration.ts` replaces these with the project's own.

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

/** The default per-call token mix: a coding step reads a long cached context and writes a short answer. */
const CALL_MIX = { input: 8_000, output: 1_500, cacheRead: 60_000, cacheWrite: 6_000 } as const;
const callsOf = (calls: number): TokenProfile => ({ calls, input: calls * CALL_MIX.input, output: calls * CALL_MIX.output, cacheRead: calls * CALL_MIX.cacheRead, cacheWrite: calls * CALL_MIX.cacheWrite });

type Calls = Readonly<Record<CallStage, number>>;
const calls = (understand: number, plan: number, planCheck: number, build: number, checks: number, codeReview: number, securityReview: number, pullRequest: number): Calls =>
  ({ understand, plan, plan_check: planCheck, build, checks, code_review: codeReview, security_review: securityReview, pull_request: pullRequest });

/** Call counts per stage, typical and up to, by path. At Sonnet's list price one default call is about $0.087, so these total about the old dollar defaults. */
const DEFAULT_CALLS: Readonly<Record<ProfilePath, { typical: Calls; upTo: Calls }>> = {
  QUICK: { typical: calls(1, 2, 1, 5, 1, 1, 0, 0), upTo: calls(3, 5, 3, 14, 2, 4, 2, 1) },
  FULL: { typical: calls(3, 5, 4, 22, 2, 5, 3, 2), upTo: calls(8, 12, 10, 55, 5, 12, 8, 5) },
  TASK: { typical: calls(1, 3, 2, 11, 1, 3, 1, 1), upTo: calls(3, 7, 5, 27, 3, 6, 3, 3) },
  AGENT: { typical: calls(0, 1, 0, 4, 0, 1, 0, 0), upTo: calls(1, 3, 2, 12, 1, 2, 1, 1) },
};

/** The default profile of every call stage for a path. */
export function defaultProfiles(path: ProfilePath): ProfileSet {
  const table = DEFAULT_CALLS[path];
  return Object.fromEntries(CALL_STAGES.map((stage) => [stage, { typical: callsOf(table.typical[stage]), upTo: callsOf(table.upTo[stage]) }])) as unknown as ProfileSet;
}

/** The default profile of optional work (design review, second review, eval): typical and up to calls on a reviewer's model. */
const OPTIONAL_CALLS: Readonly<Record<OptionalStage, { typical: number; upTo: number }>> = {
  designReview: { typical: 4, upTo: 8 },
  secondReview: { typical: 3, upTo: 6 },
  eval: { typical: 6, upTo: 20 },
};
export const optionalProfile = (stage: OptionalStage): StageProfile => ({ typical: callsOf(OPTIONAL_CALLS[stage].typical), upTo: callsOf(OPTIONAL_CALLS[stage].upTo) });

const MILLION = 1_000_000n;

/** The rates a profile is priced at: the highest long-context band the call's average whole input is above, else the base rates. */
function ratesFor(profile: TokenProfile, rates: StageRates): TokenRates {
  const perCall = Math.floor((profile.input + profile.cacheRead + profile.cacheWrite) / Math.max(1, profile.calls));
  let chosen: TokenRates = rates;
  for (const band of rates.longContext ?? []) if (perCall > band.aboveInputTokens) chosen = band.rates;
  return chosen;
}

/** What a profile costs at a model's rates, in whole micro-dollars rounded UP (an estimate is never below what its tokens cost). BigInt, so a large count at a large rate loses nothing. */
export function profileCostMicros(profile: TokenProfile, rates: StageRates): number {
  const r = ratesFor(profile, rates);
  const product = BigInt(profile.input) * BigInt(r.input) + BigInt(profile.output) * BigInt(r.output) + BigInt(profile.cacheRead) * BigInt(r.cacheRead) + BigInt(profile.cacheWrite) * BigInt(r.cacheWrite);
  const micros = (product + MILLION - 1n) / MILLION;
  if (micros > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("the estimate is too large to hold");
  return Number(micros);
}

// One model's measurement: each job's cases through the reviewer request, one call per case, scored against the bars. A result within one case of a bar is run a second time and the lower result stands.
// A model whose run hits a cap, or whose calls cannot be made, gets NO rating from this run (a partial run proves nothing); the old rating, if any, stays as it was.
import { createHash } from "node:crypto";
import { canonicalModelName } from "@agentx/contracts";
import { bandOf, isBorderline, lowerResult, scoreOutcomes, type CaseOutcome, type JobResult, type Score } from "./bands.js";
import { costMicros, estimateTokens, type CapName, type ModelBudget, type Prices } from "./budget.js";
import { casesOfJob, isCompleteFor, GATING_JOBS, type GatingCase, type GatingJob } from "./cases.js";
import { gatingRequest, outcomeOf, type GatingMessagesBody } from "./request.js";
import type { GatingRating } from "./ratings.js";

export interface ModelUnderTest extends Prices {
  /** The name the agent route takes. */
  name: string;
  provider: string;
  modelId: string;
  /** The provider's version of the model: a new one makes the old rating stale. */
  version: string;
}

export interface CallResult { content: unknown; inputTokens: number; outputTokens: number }
/** One request to the agent route as Rovara's own payer. Throws when the call cannot be made; the error's text is never logged. */
export interface ReviewCaller { call(model: string, body: GatingMessagesBody): Promise<CallResult> }

/** Everything the run may say. Fixed words, numbers, and the operator's own model names: never a case's text, id or diff, and never a provider's answer. */
export type GatingEvent =
  | { event: "run_started"; runId: string; trigger: string; models: number }
  | { event: "model_skipped"; model: string; reason: "unchanged" | "already_measured" }
  | { event: "call_done"; model: string; job: GatingJob; n: number; inputTokens: number; outputTokens: number }
  | { event: "call_failed"; model: string; job: GatingJob; n: number }
  | { event: "job_rerun"; model: string; job: GatingJob }
  | { event: "model_capped"; model: string; cap: CapName }
  | { event: "model_failed"; model: string }
  | { event: "job_rated"; model: string; job: GatingJob; band: string; caught: number; planted: number; wrongBlocks: number; correct: number; rerun: boolean }
  | { event: "run_ended"; runId: string; costMicros: number };
export type GatingLog = (event: GatingEvent) => void;

export interface Identity { runId: string; measuredAt: string; requestDigest: string; casesDigest: string }
export const fingerprintOf = (model: Pick<ModelUnderTest, "name" | "version">, requestDigest: string, casesDigest: string): string =>
  createHash("sha256").update(JSON.stringify([model.name, model.version, requestDigest, casesDigest])).digest("hex");

export type ModelMeasurement =
  | { status: "rated"; ratings: GatingRating[]; calls: number; costMicros: number }
  | { status: "capped"; cap: CapName; calls: number; costMicros: number }
  | { status: "failed"; calls: number; costMicros: number };

type Stop = { stop: "capped"; cap: CapName } | { stop: "failed" };
type JobRun = { ok: true; score: Score } | ({ ok: false } & Stop);

interface Context { model: ModelUnderTest; cases: readonly GatingCase[]; caller: ReviewCaller; budget: ModelBudget; log: GatingLog; calls: number }

/** One pass over a job's cases. */
async function runJob(context: Context, job: GatingJob): Promise<JobRun> {
  const outcomes: CaseOutcome[] = [];
  for (const [index, entry] of casesOfJob(job, context.cases).entries()) {
    const request = gatingRequest(job, entry);
    const worst = costMicros(context.model, estimateTokens(Buffer.byteLength(JSON.stringify(request.body))), request.body.max_tokens);
    const attempt = await callTwice(context, job, index, request.body, worst);
    if (!attempt.ok) return attempt;
    context.log({ event: "call_done", model: context.model.name, job, n: index, inputTokens: attempt.result.inputTokens, outputTokens: attempt.result.outputTokens });
    outcomes.push(outcomeOf(job, entry, attempt.result.content, request));
  }
  return { ok: true, score: scoreOutcomes(outcomes) };
}

type Attempt = { ok: true; result: CallResult } | ({ ok: false } & Stop);

/**
 * A call that fails is made once more; a second failure ends the model's run (a provider that is down says nothing about the model). EVERY attempt is checked against the caps before it is sent and counted as a call:
 * a failed attempt may still have been billed, and its use is unknown, so it is charged at its worst-case estimate; an answered one is charged at what it used.
 */
async function callTwice(context: Context, job: GatingJob, n: number, body: GatingMessagesBody, worst: number): Promise<Attempt> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const broken = context.budget.breaks(worst);
    if (broken !== undefined) { context.log({ event: "model_capped", model: context.model.name, cap: broken }); return { ok: false, stop: "capped", cap: broken }; }
    context.calls += 1;
    try {
      const result = await context.caller.call(context.model.name, body);
      context.budget.charge(costMicros(context.model, result.inputTokens, result.outputTokens));
      return { ok: true, result };
    } catch {
      context.budget.charge(worst);
      context.log({ event: "call_failed", model: context.model.name, job, n });
    }
  }
  context.log({ event: "model_failed", model: context.model.name });
  return { ok: false, stop: "failed" };
}

type Measured = { ok: true; result: JobResult; rerun: boolean } | ({ ok: false } & Stop);

async function measureJob(context: Context, job: GatingJob): Promise<Measured> {
  const first = await runJob(context, job);
  if (!first.ok) return first;
  if (!isBorderline(job, first.score)) return { ok: true, result: { band: bandOf(job, first.score), score: first.score }, rerun: false };
  context.log({ event: "job_rerun", model: context.model.name, job });
  const second = await runJob(context, job);
  if (!second.ok) return second;
  return { ok: true, result: lowerResult(job, first.score, second.score), rerun: true };
}

/** Measures one model on every job. */
export async function measureModel(input: { model: ModelUnderTest; cases: readonly GatingCase[]; caller: ReviewCaller; budget: ModelBudget; log: GatingLog; identity: Identity }): Promise<ModelMeasurement> {
  const context: Context = { model: input.model, cases: input.cases, caller: input.caller, budget: input.budget, log: input.log, calls: 0 };
  const fingerprint = fingerprintOf(input.model, input.identity.requestDigest, input.identity.casesDigest);
  const canonical = canonicalModelName({ provider: input.model.provider, modelId: input.model.modelId });
  const ratings: GatingRating[] = [];
  for (const job of GATING_JOBS) {
    const measured = await measureJob(context, job);
    if (!measured.ok) return measured.stop === "capped" ? { status: "capped", cap: measured.cap, calls: context.calls, costMicros: input.budget.modelSpent } : { status: "failed", calls: context.calls, costMicros: input.budget.modelSpent };
    const { result } = measured;
    input.log({ event: "job_rated", model: input.model.name, job, band: result.band, ...result.score, rerun: measured.rerun });
    const base = { model: input.model.name, canonical, version: input.model.version, band: result.band, gateRating: result.band === "full" ? "full" as const : "notes only" as const, score: result.score, rerun: measured.rerun, runId: input.identity.runId, measuredAt: input.identity.measuredAt, requestDigest: input.identity.requestDigest, casesDigest: input.identity.casesDigest, fingerprint };
    const complete = isCompleteFor(job, input.cases);
    ratings.push({ ...base, job, complete });
    // The plan check has no cases of its own until plan cases exist: it takes the code-review result (5.2).
    if (job === "code_review") ratings.push({ ...base, job: "plan_check", derivedFrom: "code_review", complete });
  }
  return { status: "rated", ratings, calls: context.calls, costMicros: input.budget.modelSpent };
}

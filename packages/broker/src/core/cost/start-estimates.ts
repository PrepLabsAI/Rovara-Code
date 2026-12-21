import { createHash } from "node:crypto";
import { SETUP_PATTERNS, STAGE_IDS, TASK_CEILING_BOOTSTRAP_USD, VISION_REVIEW_STAGE, patternStageModels, visionModelFor, type DocumentStore, type ModelIdentifier, type OrgId, type SetupPattern, type SetupSlots } from "@agentx/contracts";
import { parsePreviewV2, type EstimateBasis, type PathQuote, type PreviewRequestV2, type PreviewV2, type QuoteField, type QuoteLimit, type StageQuote } from "@agentx/contracts";
import { calibratedProfiles } from "./calibration.js";
import { estimateTask, type EstimateStages, type StageIdentity, type TaskEstimate } from "./estimate-service.js";
import { requestFilesNamed } from "./plan-pricing.js";
import { startSizeOf } from "./token-profile.js";
const av = <T>(value: T): QuoteField<T> => ({ state: "available", value });
const un = { state: "unavailable", reason: "not_measured" } as const;
/** The version of the default token profiles a quote on defaults names (token-profile.ts). */
export const DEFAULT_PROFILE_VERSION = "token-profile-v1";
/** What Start prices of each path: a Full task's planning alone, a Quick task's whole run. */
const startScopeOf = (path: "QUICK" | "FULL"): "planning" | "all" => (path === "FULL" ? "planning" : "all");
/** What a task may spend before anyone is asked for more (owner decision 2026-12-06): the task ceiling, the project's own setting or the company's default or the bootstrap, whatever the estimate says. */
const allowanceOf = (context: Pick<PreviewContext, "taskCeilingMicros">): number => context.taskCeilingMicros ?? TASK_CEILING_BOOTSTRAP_USD * 1_000_000;
/** What a path's range is called to a caller: a Full range prices planning alone, said only to a caller that asked for the labels (any other reads the option as it always did, the whole task). */
const scopeOf = (path: "QUICK" | "FULL", request: PreviewRequestV2): PathQuote["scope"] => (path === "FULL" && request.scopeLabels === true ? "planning" : "whole_task");
/** The labelled quote is another answer to the same words, so it is another quote (another digest). */
const scopeLabelKey = (request: PreviewRequestV2): { scopeLabels?: true } => (request.scopeLabels === true ? { scopeLabels: true } : {});
export interface PreviewContext { /** The task ceiling a task of this project starts with, in micro-dollars (the project's setting, else the company's default, else the bootstrap), already under the install's task cap. Absent: the bootstrap. */ taskCeilingMicros?: number; /** The project's "test the tests" setting is Auto or Always: the quotes' "up to" include its extra builder turn. */ mutationCheck?: boolean; expiresAt?: string; workflowVersion?: string; policyRevision: string; stages: EstimateStages; limits: QuoteLimit[]; initialHoldCeilingMicros?: number }
const digest = (v: unknown): string => createHash("sha256").update(JSON.stringify(v)).digest("hex");

/** How sure the figure is: a default is low; a project's own history is medium, and high once it has the full window. */
const confidenceOf = (estimate: TaskEstimate): EstimateBasis["confidence"] => estimate.basis.kind === "default" || estimate.basis.samples < 5 ? "low" : estimate.basis.samples < 20 ? "medium" : "high";
/** Typical is the median and up to the 90th percentile of the profile it prices (owner decision 1), whichever profile that is. */
const INTERVAL = av({ lowQuantile: 0.5, highQuantile: 0.9, targetCoverage: 0.9, observedCoverage: un, validationSamples: 0 });
export function basisOf(estimate: TaskEstimate): EstimateBasis {
 const history = estimate.basis.kind === "history";
 return {
  kind: estimate.basis.kind, defaultVersion: history ? { state: "unavailable", reason: "not_applicable" } : av(DEFAULT_PROFILE_VERSION), samples: estimate.basis.samples, effectiveSamples: history ? estimate.basis.samples : 0,
  newestSampleAt: estimate.basis.newestSampleAt === undefined ? un : av(estimate.basis.newestSampleAt), modelPriced: estimate.modelPriced, confidence: confidenceOf(estimate), interval: INTERVAL,
 };
}
/** The quote's stages: each stage's typical and up-to figures summed to the whole task's, so the stages and the total can never disagree. */
const stagesOf = (estimate: TaskEstimate, basis: EstimateBasis): StageQuote[] => estimate.stages.map((s) => ({
 stage: s.stage, optional: s.optional, included: s.included, range: s.deferred === true ? un : av({ lowMicros: s.typicalMicros, highMicros: s.upToMicros }), basis, model: s.model, source: s.source, price: s.price,
}));
/** The optional work a person ticked at Start, read back from the comparison the task kept (a member's restricted quote carries no stages: nothing is read from it). */
export function tickedOptions(comparison: { selectedPath: string; options: ReadonlyArray<{ path: string; stages?: ReadonlyArray<{ stage: string; optional: boolean; included: boolean }> }> } | undefined): NonNullable<PreviewRequestV2["options"]> {
 const stages = comparison?.options.find((option) => option.path === comparison.selectedPath)?.stages ?? [];
 return Object.fromEntries(stages.filter((stage) => stage.optional && stage.included).map((stage) => [stage.stage, true]));
}
/** Read-only capabilities by construction: no admission, writable store or model transport. */
export async function startEstimates(deps: { store: Pick<DocumentStore, "query"> }, input: { orgId: OrgId; project: string; request: PreviewRequestV2; asOf: string; context: PreviewContext }): Promise<Omit<PreviewV2, "options"> & { options: [PathQuote & { path: "QUICK" }, PathQuote & { path: "FULL" }] }> {
 const { orgId, project, request, asOf, context } = input;
 const options: PathQuote[] = [];
 for (const path of ["QUICK", "FULL"] as const) {
  // Priced from the request itself (owner decision 2026-12-03): a Full task commits at Start only to its planning stages (understand, plan, plan check), so its range is the planning price, and build, test and review are priced
  // from the plan once it exists (plan-pricing.ts). A Quick task has no plan approval and is priced whole, from the files its request names. The project's own completed tasks replace the static budgets once there are enough (calibration.ts).
  const size = startSizeOf(requestFilesNamed(request.inputText));
  const estimate = estimateTask({ path, scope: startScopeOf(path), size, stages: context.stages, options: request.options, mutationCheck: context.mutationCheck, profiles: await calibratedProfiles(deps, { orgId, project, path, size }) });
  const basis = basisOf(estimate);
  const range: PathQuote["range"] = av({ lowMicros: estimate.typicalMicros, highMicros: estimate.upToMicros });
  const stages = stagesOf(estimate, basis);
  // What the task may spend before anyone is asked for more: the ceiling, whatever the estimate says, so the limit a person is told at Start is the limit the task starts with.
  const allowance = allowanceOf(context);
  const initialHoldMicros = context.initialHoldCeilingMicros === undefined ? un : av(Math.min(allowance, context.initialHoldCeilingMicros));
  const limits = structuredClone(context.limits);
  const candidates = limits.filter(l => l.availableMicros.state === "available");
  const required = (l: QuoteLimit): QuoteField<number> => l.scope === "engine_task" || l.scope === "project_task" || l.scope === "engine_day" ? initialHoldMicros : un;
  // Enforcement order is supplied by the admission reader; first blocker wins, else tightest room.
  const blocks = (l: QuoteLimit): boolean => l.availableMicros.state === "available" && ((l.scope === "engine_task" || l.scope === "project_task") && l.availableMicros.value === 0 || required(l).state === "available" && (required(l) as { value: number }).value > l.availableMicros.value);
  const blocked = candidates.find(blocks);
  const tightest = blocked ?? candidates.reduce<QuoteLimit | undefined>((a, b) => a === undefined || (b.availableMicros as { value: number }).value < (a.availableMicros as { value: number }).value ? b : a, undefined);
  const firstBindingLimit: PathQuote["firstBindingLimit"] = tightest === undefined ? un : av({ scope: tightest.scope, appliesAt: required(tightest).state === "available" ? "start" : "next_call", requiredMicros: required(tightest), availableMicros: (tightest.availableMicros as { value: number }).value, blocked: required(tightest).state === "available" ? blocks(tightest) : null, reason: blocked !== undefined ? ((tightest.availableMicros as { value: number }).value === 0 ? "exhausted" : tightest.heldMicros.state === "available" && tightest.heldMicros.value > 0 ? "held" : "overrun") : "tightest_known" });
  options.push({ path, scope: scopeOf(path, request), range, basis, stages, planningAllowanceMicros: av(allowance), initialHoldMicros, limits, limitCoverage: "partial", firstBindingLimit, notices: ["path_may_escalate", "compute_excluded", "limits_partial"] });
 }
 const { expiresAt: rateExpiresAt, ...identityContext } = context;
 const inputsDigest = digest({ orgId, project, inputText: request.inputText ?? "", ...scopeLabelKey(request), options: { designReview: request.options?.designReview ?? false, secondReview: request.options?.secondReview ?? false, eval: request.options?.eval ?? false }, context: identityContext, paths: ["QUICK", "FULL"] });
 const quote = parsePreviewV2({ quoteVersion: 2, kind: "comparison", orgId, project, quoteId: digest({ inputsDigest, asOf, options }), asOf, expiresAt: new Date(Math.min(Date.parse(asOf) + 60_000, rateExpiresAt === undefined ? Infinity : Date.parse(rateExpiresAt))).toISOString(), inputsDigest, policyRevision: context.policyRevision, currency: "USD", options });
 if (quote === undefined) throw new Error("start estimate could not be read");
 return quote as Omit<PreviewV2, "options"> & { options: [PathQuote & { path: "QUICK" }, PathQuote & { path: "FULL" }] };
}

// ---- What a pattern costs (owner decision D12, section 7A of the 2026-12-07 design) ----
//
// The price a pattern is shown at, before it is chosen, is the SAME function the start estimate uses: `estimateTask` over the project's own history (`calibratedProfiles`) or the default token profile, with every step on
// the model its slot gives it. The stage identities are built the way `hostedPreviewContext` builds them (one model, its source and price reference, its quoted rates), so a pattern's shown price and the start estimate of a
// task run under that setup are the same figure to the cent. A change of 1 file is "small", one of 5 files is "standard" (the sizes Start would read from a request naming that many files).
export const PATTERN_PRICE_FILES = { small: 1, standard: 5 } as const;
export interface PatternPriceRange { typicalMicros: number; upToMicros: number }
export interface PatternPrice {
  pattern: SetupPattern;
  small: PatternPriceRange;
  standard: PatternPriceRange;
  /** Every stage was priced at a quoted rate (false: some stage was counted at the cautious rate and the figure is an upper guess). */
  priced: boolean;
  /** Where the token budgets came from: the project's own completed tasks, or the default profile. */
  basis: "history" | "default";
}

/** The install's stages when each model-selection stage runs on `models[stage]`: its identity is `identityOf(model)`, or an unpriced one when no rate is known. The optional stages are not priced here (nobody ticked them). */
export function patternEstimateStages(models: Readonly<Record<string, ModelIdentifier>>, identityOf: (model: ModelIdentifier) => StageIdentity | undefined): EstimateStages {
 const missing: StageIdentity = { model: un, source: un, price: { state: "unavailable", reason: "missing_price" } };
 const stages: EstimateStages = {};
 for (const stage of STAGE_IDS) { const model = models[stage]; stages[stage] = (model === undefined ? undefined : identityOf(model)) ?? missing; }
 // PCV: the picture check's own slot, on the code review's provider (`visionModelFor`), priced at its own model's rate.
 const vision = visionModelFor(models["code_review"]).model;
 stages[VISION_REVIEW_STAGE] = (vision === undefined ? undefined : identityOf(vision)) ?? missing;
 stages["designReview"] = { model: un, source: un, price: un }; stages["secondReview"] = { model: un, source: un, price: un }; stages["eval"] = { model: un, source: un, price: un };
 return stages;
}

/**
 * Each pattern's price for these two models. `project` absent: the default profile (a company-wide setup screen has no project of its own). Never throws on a missing rate; an unreadable history is the default profile.
 * `mutationCheck`: the project's "test the tests" setting is Auto or Always (`mutationQuoteExtra`), so the figure's "up to" holds the check's extra builder turn, exactly as the Start estimate's does.
 */
export async function patternPrices(deps: { store: Pick<DocumentStore, "query"> }, input: { orgId: OrgId; project?: string | undefined; slots: SetupSlots; identityOf: (model: ModelIdentifier) => StageIdentity | undefined; mutationCheck?: boolean | undefined }): Promise<PatternPrice[]> {
 const out: PatternPrice[] = [];
 for (const pattern of SETUP_PATTERNS) {
  const stages = patternEstimateStages(patternStageModels(pattern, input.slots), input.identityOf);
  const at = async (files: number): Promise<TaskEstimate> => {
   const size = startSizeOf(files);
   const profiles = input.project === undefined ? undefined : await calibratedProfiles(deps, { orgId: input.orgId, project: input.project, path: "QUICK", size });
   return estimateTask({ path: "QUICK", scope: startScopeOf("QUICK"), size, stages, mutationCheck: input.mutationCheck, profiles });
  };
  const small = await at(PATTERN_PRICE_FILES.small), standard = await at(PATTERN_PRICE_FILES.standard);
  out.push({
   pattern, small: { typicalMicros: small.typicalMicros, upToMicros: small.upToMicros }, standard: { typicalMicros: standard.typicalMicros, upToMicros: standard.upToMicros },
   priced: small.modelPriced && standard.modelPriced, basis: small.basis.kind,
  });
 }
 return out;
}

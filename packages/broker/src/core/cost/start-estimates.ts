import { createHash } from "node:crypto";
import { DEFAULT_PLANNING_LIMIT_USD, type DocumentStore, type OrgId } from "@agentx/contracts";
import { parsePreviewV2, type EstimateBasis, type PathQuote, type PreviewRequestV2, type PreviewV2, type QuoteField, type QuoteLimit, type StageQuote } from "@agentx/contracts";
import { calibratedProfiles } from "./calibration.js";
import { estimateTask, type EstimateStages, type TaskEstimate } from "./estimate-service.js";
const av = <T>(value: T): QuoteField<T> => ({ state: "available", value });
const un = { state: "unavailable", reason: "not_measured" } as const;
/** The version of the default token profiles a quote on defaults names (token-profile.ts). */
export const DEFAULT_PROFILE_VERSION = "token-profile-v1";
export interface PreviewContext { expiresAt?: string; workflowVersion?: string; policyRevision: string; stages: EstimateStages; limits: QuoteLimit[]; initialHoldCeilingMicros?: number }
const digest = (v: unknown): string => createHash("sha256").update(JSON.stringify(v)).digest("hex");

/** How sure the figure is: a default is low; a project's own history is medium, and high once it has the full window; the install's pooled history is never better than medium (it is not this project's own). */
const confidenceOf = (estimate: TaskEstimate): EstimateBasis["confidence"] => estimate.basis.kind === "default" || estimate.basis.samples < 5 ? "low" : estimate.basis.kind === "install" || estimate.basis.samples < 20 ? "medium" : "high";
/** Typical is the median and up to the 90th percentile of the profile it prices (owner decision 1), whichever profile that is. */
const INTERVAL = av({ lowQuantile: 0.5, highQuantile: 0.9, targetCoverage: 0.9, observedCoverage: un, validationSamples: 0 });
export function basisOf(estimate: TaskEstimate): EstimateBasis {
 const history = estimate.basis.kind !== "default";
 // The quote's "blended" is the install's pooled token history (neither this project's own nor the defaults).
 return {
  kind: estimate.basis.kind === "install" ? "blended" : estimate.basis.kind, defaultVersion: history ? { state: "unavailable", reason: "not_applicable" } : av(DEFAULT_PROFILE_VERSION), samples: estimate.basis.samples, effectiveSamples: history ? estimate.basis.samples : 0,
  newestSampleAt: estimate.basis.newestSampleAt === undefined ? un : av(estimate.basis.newestSampleAt), modelPriced: estimate.modelPriced, confidence: confidenceOf(estimate), interval: INTERVAL,
 };
}
/** The quote's stages: each stage's typical and up-to figures summed to the whole task's, so the stages and the total can never disagree. */
const stagesOf = (estimate: TaskEstimate, basis: EstimateBasis): StageQuote[] => estimate.stages.map((s) => ({
 stage: s.stage, optional: s.optional, included: s.included, range: av({ lowMicros: s.typicalMicros, highMicros: s.upToMicros }), basis, model: s.model, source: s.source, price: s.price,
}));
/** The optional work a person ticked at Start, read back from the comparison the task kept (a member's restricted quote carries no stages: nothing is read from it). */
export function tickedOptions(comparison: { selectedPath: string; options: ReadonlyArray<{ path: string; stages?: ReadonlyArray<{ stage: string; optional: boolean; included: boolean }> }> } | undefined): NonNullable<PreviewRequestV2["options"]> {
 const stages = comparison?.options.find((option) => option.path === comparison.selectedPath)?.stages ?? [];
 return Object.fromEntries(stages.filter((stage) => stage.optional && stage.included).map((stage) => [stage.stage, true]));
}
/** Read-only capabilities by construction: no admission, writable store or model transport. */
export async function startEstimates(deps: { store: Pick<DocumentStore, "query"> & Partial<Pick<DocumentStore, "queryIndex">> }, input: { orgId: OrgId; project: string; request: PreviewRequestV2; asOf: string; context: PreviewContext }): Promise<Omit<PreviewV2, "options"> & { options: [PathQuote & { path: "QUICK" }, PathQuote & { path: "FULL" }] }> {
 const { orgId, project, request, asOf, context } = input;
 const options: PathQuote[] = [];
 for (const path of ["QUICK", "FULL"] as const) {
  // The project's own completed tasks replace the default profiles once there are enough (calibration.ts); the default profiles stand until then.
  const estimate = estimateTask({ path, stages: context.stages, options: request.options, profiles: await calibratedProfiles(deps, { orgId, project, path }) });
  const basis = basisOf(estimate);
  const range: PathQuote["range"] = av({ lowMicros: estimate.typicalMicros, highMicros: estimate.upToMicros });
  const stages = stagesOf(estimate, basis);
  const allowance = DEFAULT_PLANNING_LIMIT_USD[path] * 1_000_000;
  const initialHoldMicros = context.initialHoldCeilingMicros === undefined ? un : av(Math.min(allowance, context.initialHoldCeilingMicros));
  const limits = structuredClone(context.limits);
  const candidates = limits.filter(l => l.availableMicros.state === "available");
  const required = (l: QuoteLimit): QuoteField<number> => l.scope === "engine_task" || l.scope === "project_task" || l.scope === "engine_day" ? initialHoldMicros : un;
  // Enforcement order is supplied by the admission reader; first blocker wins, else tightest room.
  const blocks = (l: QuoteLimit): boolean => l.availableMicros.state === "available" && ((l.scope === "engine_task" || l.scope === "project_task") && l.availableMicros.value === 0 || required(l).state === "available" && (required(l) as { value: number }).value > l.availableMicros.value);
  const blocked = candidates.find(blocks);
  const tightest = blocked ?? candidates.reduce<QuoteLimit | undefined>((a, b) => a === undefined || (b.availableMicros as { value: number }).value < (a.availableMicros as { value: number }).value ? b : a, undefined);
  const firstBindingLimit: PathQuote["firstBindingLimit"] = tightest === undefined ? un : av({ scope: tightest.scope, appliesAt: required(tightest).state === "available" ? "start" : "next_call", requiredMicros: required(tightest), availableMicros: (tightest.availableMicros as { value: number }).value, blocked: required(tightest).state === "available" ? blocks(tightest) : null, reason: blocked !== undefined ? ((tightest.availableMicros as { value: number }).value === 0 ? "exhausted" : tightest.heldMicros.state === "available" && tightest.heldMicros.value > 0 ? "held" : "overrun") : "tightest_known" });
  options.push({ path, scope: "whole_task", range, basis, stages, planningAllowanceMicros: av(allowance), initialHoldMicros, limits, limitCoverage: "partial", firstBindingLimit, notices: ["path_may_escalate", "compute_excluded", "limits_partial"] });
 }
 const { expiresAt: rateExpiresAt, ...identityContext } = context;
 const inputsDigest = digest({ orgId, project, inputText: request.inputText ?? "", options: { designReview: request.options?.designReview ?? false, secondReview: request.options?.secondReview ?? false, eval: request.options?.eval ?? false }, context: identityContext, paths: ["QUICK", "FULL"] });
 const quote = parsePreviewV2({ quoteVersion: 2, kind: "comparison", orgId, project, quoteId: digest({ inputsDigest, asOf, options }), asOf, expiresAt: new Date(Math.min(Date.parse(asOf) + 60_000, rateExpiresAt === undefined ? Infinity : Date.parse(rateExpiresAt))).toISOString(), inputsDigest, policyRevision: context.policyRevision, currency: "USD", options });
 if (quote === undefined) throw new Error("start estimate could not be read");
 return quote as Omit<PreviewV2, "options"> & { options: [PathQuote & { path: "QUICK" }, PathQuote & { path: "FULL" }] };
}

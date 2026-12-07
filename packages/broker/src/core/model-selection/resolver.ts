// One choice function. Callers supply server-read policy and source evidence, never browser attestations.
// There is no "different AI company" default for a checking step nobody set (owner decision 2026-12-07): what is left of a default in this file is the install's own model and, for a checking step that only carries a
// rule (not a model), the first independent model in the gateway's strength order.
import { StageModelChoiceSchema, canonicalModelName, forbiddenModelMatcher, modelCompany, sameModelOrUnrecognised, strengthOrderFor, type ModelSelection, type ModelIdentifier, type StageId, type StageModelChoice, type StageModelRefusalCode, type ModelFallback, type ThinkingLevel } from "@agentx/contracts";

export { STAGE_OPERATION_MAPPING, STAGE_EDIT_GROUPS, STAGE_EDIT_RULES } from "@agentx/contracts";
export interface SourceModelEvidence {
  orgId: string;
  sourcesRevision: number;
  kind: "rovara_catalog" | "tested_bedrock_role" | "stored_key" | "qualified_endpoint" | "chatgpt_connection";
  payerDeveloperId?: string;
  connectionRevision?: string;
}
export interface VerifiedStageCandidate {
  model: ModelIdentifier;
  sourceId: string;
  enabled: boolean;
  inEffectiveOrder: boolean;
  evidence?: SourceModelEvidence | undefined;
  /** The kind of the company source the candidate came from, set from the live record. `qualified_endpoint` evidence counts only for an `endpoint` source. */
  sourceKind?: string | undefined;
  /** Owner decision 2026-11-03: the account is known not to be able to call this model now (an Amazon Bedrock model it has not enabled). A default choice prefers any other candidate; an explicit choice still stands. See `resolveStageModel`. */
  accountCannotUse?: true | undefined;
}
export interface StageModelInput {
  orgId: string;
  stage: StageId;
  sourcesRevision: number;
  payerDeveloperId?: string | undefined;
  connectionRevision?: string | undefined;
  candidates: readonly VerifiedStageCandidate[];
  forbidden: readonly ModelIdentifier[];
  approved?: readonly ModelIdentifier[] | undefined;
  companyLock?: StageModelChoice | undefined;
  projectChoice?: StageModelChoice | undefined;
  companyDefault?: StageModelChoice | undefined;
  /** Provenance of a model inherited below partial company metadata. Server-only. */
  companyDefaultOrigin?: "recipe" | undefined;
  projectSelection?: ModelSelection | undefined;
  projectDefault?: ModelSelection | undefined;
  builtinDefault?: ModelIdentifier | undefined;
  defaultFallbacks?: readonly ModelIdentifier[] | undefined;
  /** Verified server-selected default preference (for example the payer's personal plan). */
  defaultPreferred?: ModelIdentifier | undefined;
  referenceModel?: ModelIdentifier | undefined;
  /** Default-only historical reviewer/critic fallback, never set for an explicit stage choice. */
  allowLegacyDefaultFallback?: boolean | undefined;
  requireDifferentVendor?: boolean | undefined;
  deniedModels?: readonly ModelIdentifier[] | undefined;
  /** Only an approval validated against the task's frozen recipe and pinned policy may populate this input. */
  sameModelApproval?: { model: ModelIdentifier; referenceModel: ModelIdentifier } | undefined;
}
export type StageDecisionReason = "COMPANY_LOCK" | "PROJECT_CHOICE" | "COMPANY_DEFAULT" | "PROJECT_SELECTION" | "PROJECT_DEFAULT" | "BUILTIN_DEFAULT" | "PERSONAL_PLAN_DEFAULT" | "RECIPE_DEFAULT" | "APPROVED_SAME_MODEL";
export type StageModelResult = { kind: "refusal"; code: StageModelRefusalCode } | {
  kind: "resolved"; model: ModelIdentifier; sourceId: string; thinkingLevel: ThinkingLevel | null;
  reason: StageDecisionReason; locked: boolean; fallback?: ModelFallback;
};
const same = (a: ModelIdentifier, b: ModelIdentifier): boolean => canonicalModelName(a) === canonicalModelName(b);
const label = (model: ModelIdentifier): string => `${model.provider}/${model.modelId}`;
const checking = (stage: StageId): boolean => stage === "plan_check" || stage === "code_review" || stage === "security_review";

/** Evidence proves source-level access per the owner's v1.1 rule, not a per-model successful test or future provider availability. */
export function stageCandidateVerified(input: StageModelInput, candidate: VerifiedStageCandidate): boolean {
  const evidence = candidate.evidence;
  if (!candidate.enabled || !candidate.inEffectiveOrder || evidence === undefined || evidence.orgId !== input.orgId || evidence.sourcesRevision !== input.sourcesRevision) return false;
  if ((input.deniedModels ?? []).some((model) => same(model, candidate.model))) return false;
  if (candidate.sourceId === "personal-chatgpt") return evidence.kind === "chatgpt_connection" && input.payerDeveloperId !== undefined && evidence.payerDeveloperId === input.payerDeveloperId && input.connectionRevision !== undefined && evidence.connectionRevision === input.connectionRevision;
  if (candidate.sourceId === "rovara") return evidence.kind === "rovara_catalog";
  if (!/^src_[a-z0-9]{20}$/u.test(candidate.sourceId)) return false;
  if (evidence.kind === "qualified_endpoint") return candidate.sourceKind === "endpoint";
  // The other company-source proofs are never a company endpoint's.
  return (evidence.kind === "tested_bedrock_role" || evidence.kind === "stored_key") && candidate.sourceKind !== "endpoint";
}

const projectDefaultChoice=(model:ModelSelection)=>StageModelChoiceSchema.safeParse({model:{provider:model.provider,modelId:model.modelId},...(model.thinkingLevel===undefined?{}:{thinkingLevel:model.thinkingLevel})});

/**
 * Owner decision 2026-11-03: Rovara picks only models the account can actually call. When some candidates are marked `accountCannotUse`, the choice is made without them first; if that finds a model it is the answer,
 * recorded as a fallback from the model the choice would have been (so the task says why: the default model was not usable), and if it finds none (nothing else is usable, or a choice somebody made explicitly or locked
 * names only an unusable model) the choice is made exactly as before, with them. So this never refuses what was accepted before, and never overrides what a person chose.
 */
export function resolveStageModel(input: StageModelInput): StageModelResult {
  if (!input.candidates.some((candidate) => candidate.accountCannotUse === true)) return resolveStageModelOnce(input);
  const usable = resolveStageModelOnce({ ...input, candidates: input.candidates.filter((candidate) => candidate.accountCannotUse !== true) });
  const preferred = resolveStageModelOnce(input);
  if (usable.kind === "refusal") return preferred;
  if (preferred.kind === "refusal" || (same(usable.model, preferred.model) && usable.sourceId === preferred.sourceId)) return usable;
  // The same model on a different source (one source cannot serve it, another can) is not a different model: the note then names none, never the model that ran as the one that was unavailable.
  const wanted = same(preferred.model, usable.model) ? null : label(preferred.model);
  // A fallback that already names what was asked for keeps it. One that names nothing (the model that ran was the only one left) is told the model the choice would have been, so the note says which model was unavailable.
  if (usable.fallback !== undefined) return usable.fallback.wanted === null ? { ...usable, fallback: { ...usable.fallback, wanted } } : usable;
  return { ...usable, fallback: { stage: input.stage, used: label(usable.model), wanted, reasonCode: "DEFAULT_MODEL_UNAVAILABLE" } };
}

function resolveStageModelOnce(input: StageModelInput): StageModelResult {
  const locked = input.companyLock !== undefined;
  const candidates = input.candidates.filter((candidate) => stageCandidateVerified(input, candidate));
  const permitted = (model: ModelIdentifier): StageModelRefusalCode | undefined => {
    if (forbiddenModelMatcher(input.forbidden)(model)) return "MODEL_FORBIDDEN";
    if (input.approved !== undefined && !input.approved.some((allowed) => same(model, allowed))) return "MODEL_NOT_ALLOWED_IN_PROJECT";
    return undefined;
  };
  const eligible = candidates.filter((candidate) => permitted(candidate.model) === undefined);
  const independent = (model: ModelIdentifier): boolean => {
    if (!checking(input.stage)) return true;
    const reference = input.referenceModel;
    if (reference === undefined) return false;
    if (input.requireDifferentVendor === true || choice?.differentFrom?.level === "vendor") {
      const own = modelCompany(model), prior = modelCompany(reference);
      return own !== "other" && prior !== "other" && own !== prior;
    }
    if (!sameModelOrUnrecognised(model, reference)) return true;
    // A model a person set on purpose may check its own step (owner decision D14, 2026-12-07): the check runs in a separate session and is labelled "same model". Only a rule that says "different" refuses it.
    if (explicit && choice?.model !== undefined && same(choice.model, model) && choice.differentFrom === undefined) return true;
    const approval = input.sameModelApproval;
    return approval !== undefined && same(approval.model, model) && same(approval.referenceModel, reference);
  };
  const refusal = (code: StageModelRefusalCode): StageModelResult => ({ kind: "refusal", code: locked ? "LOCK_UNSATISFIABLE" : code });
  const finish = (candidate: VerifiedStageCandidate, choice: StageModelChoice, reason: StageDecisionReason, wanted?: ModelIdentifier, fallbackCode?: ModelFallback["reasonCode"]): Extract<StageModelResult, { kind: "resolved" }> => ({
    kind: "resolved", model: candidate.model, sourceId: candidate.sourceId, thinkingLevel: choice.thinkingLevel ?? null, locked,
    reason: fallbackCode !== "DEFAULT_MODEL_UNAVAILABLE" && checking(input.stage) && input.referenceModel !== undefined && input.sameModelApproval !== undefined && same(candidate.model, input.referenceModel) && same(input.sameModelApproval.model, candidate.model) && same(input.sameModelApproval.referenceModel, input.referenceModel) ? "APPROVED_SAME_MODEL" : reason,
    // A fallback never names the model that ran as the one that was asked for (the legacy same-model default passes the step's reference model, which is the model that runs): that reads "Used X because X was unavailable".
    ...(fallbackCode === undefined ? {} : { fallback: { stage: input.stage, used: label(candidate.model), wanted: wanted === undefined || same(wanted, candidate.model) ? null : label(wanted), reasonCode: fallbackCode } }),
  });
  let choice: StageModelChoice | undefined;
  let reason: StageDecisionReason = "BUILTIN_DEFAULT";
  let explicit = false;
  if (input.companyLock !== undefined) { choice = input.companyLock; reason = "COMPANY_LOCK"; explicit = true; }
  else if (input.projectChoice?.model !== undefined) { choice = input.projectChoice; reason = "PROJECT_CHOICE"; explicit = true; }
  else if (input.companyDefault?.model !== undefined) { choice = input.companyDefault; reason = input.companyDefaultOrigin === "recipe" ? "RECIPE_DEFAULT" : "COMPANY_DEFAULT"; explicit = true; }
  else if (!checking(input.stage) && input.projectSelection !== undefined) { const parsed=projectDefaultChoice(input.projectSelection);if(!parsed.success)return refusal("MODEL_NOT_VERIFIED");choice=parsed.data; reason = "PROJECT_SELECTION"; }
  else if (!checking(input.stage) && input.defaultPreferred !== undefined) { choice = { model: input.defaultPreferred }; reason = "PERSONAL_PLAN_DEFAULT"; }
  else if (!checking(input.stage) && input.projectDefault !== undefined) { const parsed=projectDefaultChoice(input.projectDefault);if(!parsed.success)return refusal("MODEL_NOT_VERIFIED");choice=parsed.data; reason = "PROJECT_DEFAULT"; }
  else if (!checking(input.stage) && input.builtinDefault !== undefined) choice = { model: input.builtinDefault };

  // Model precedence and field inheritance are separate: metadata-only settings still apply.
  // Undefined inherits; null explicitly resets effort to the model default. A lock freezes the tuple.
  if (!locked) {
    const inherited: StageModelChoice = { ...choice };
    for (const layer of [input.companyDefault, input.projectChoice]) {
      if (layer === undefined) continue;
      if (layer.thinkingLevel !== undefined) inherited.thinkingLevel = layer.thinkingLevel;
      if (layer.fallbackModel !== undefined) inherited.fallbackModel = layer.fallbackModel;
      if (layer.differentFrom !== undefined) inherited.differentFrom = layer.differentFrom;
    }
    choice = inherited;
  }
  if (checking(input.stage) && input.referenceModel === undefined) return refusal("MODEL_NOT_VERIFIED");
  const wanted = choice?.model;
  if (wanted !== undefined) {
    const problem = permitted(wanted);
    const found = eligible.find((candidate) => candidate.model.provider === wanted.provider && candidate.model.modelId === wanted.modelId);
    if (problem === undefined && found !== undefined && independent(found.model)) return finish(found, choice ?? {}, reason);
    const fallback = choice?.fallbackModel;
    if (fallback !== undefined) {
      const next = eligible.find((candidate) => candidate.model.provider === fallback.provider && candidate.model.modelId === fallback.modelId && independent(candidate.model));
      if (next !== undefined) return finish(next, choice ?? {}, reason, wanted, "CONFIGURED_FALLBACK");
    }
    if (explicit) return refusal(problem ?? (found !== undefined ? "DIFFERENT_FROM_UNSATISFIABLE" : "MODEL_NOT_VERIFIED"));
  }
  if (checking(input.stage)) {
    // A checking step that carries a rule but no model (a "different from" rule on a step nobody pinned): the first model that is independent of the step it checks, the gateway's strongest first, then by name.
    const place = (candidate: VerifiedStageCandidate): number => strengthOrderFor(candidate.model) ?? Number.MAX_SAFE_INTEGER;
    const byStrength = (left: VerifiedStageCandidate, right: VerifiedStageCandidate): number => place(left) - place(right) || canonicalModelName(left.model).localeCompare(canonicalModelName(right.model));
    const chosen = eligible.filter((candidate) => independent(candidate.model)).sort(byStrength)[0];
    if (chosen !== undefined) return finish(chosen, choice ?? {}, reason);
    // Only the reference's own model is usable: with the fallback on (a step that runs, not one being validated) it runs on it and says so.
    const own = input.referenceModel === undefined ? undefined : eligible.find((candidate) => same(candidate.model, input.referenceModel!));
    if (!explicit && own !== undefined && input.allowLegacyDefaultFallback === true && input.requireDifferentVendor !== true && choice?.differentFrom?.level !== "vendor") return finish(own, choice ?? {}, reason, input.referenceModel, "DEFAULT_MODEL_UNAVAILABLE");
    return refusal(eligible.length === 0 ? "NO_VERIFIED_CANDIDATE" : "DIFFERENT_FROM_UNSATISFIABLE");
  }
  for (const fallback of input.defaultFallbacks ?? []) {
    const candidate = eligible.find((entry) => entry.model.provider === fallback.provider && entry.model.modelId === fallback.modelId);
    if (candidate !== undefined) return finish(candidate, choice ?? {}, reason, wanted, "DEFAULT_MODEL_UNAVAILABLE");
  }
  return refusal("NO_VERIFIED_CANDIDATE");
}

export { classifyStageChoiceChange } from "./classify.js";

import { isDeepStrictEqual } from "node:util";
// ANSWER-3: broker validation lives on the existing company MODEL_SELECTION_POLICY row in State.
// No signing/HTTP capability or sign-in-table grant is needed by the dispatcher. DocumentStore.get is strongly consistent.
import { z } from "zod";
import { AGENT_MODEL_NAME, OfferedAgentModelsSchema, StageModelOverridesSchema, agentModelIdentity, agentModelName, canonicalModelName, when,
  type DocumentStore, type InvocationModelRoute, type OrgId, type StoredDocument } from "@agentx/contracts";
import { createModelSelection, type ModelSelectionService, type StepChoice } from "../core/model-selection/service.js";
import { modelSelectionPolicyKey, policyViewRow, readModelSelectionPolicy } from "../core/model-selection/policy-store.js";
import { GATE_RATINGS } from "../core/model-selection/ratings.js";
import { StoredPickFactsSchema, factsOfStored, storedFactsOf } from "../core/model-selection/pick-facts.js";
import type { PickFact } from "../core/model-selection/pick.js";
import { noLongerOfferedNote, pinsWithoutUnofferedModels, tellOnce, withoutUnofferedModels } from "./unoffered-step-models.js";

export const STORED_MODEL_CHOICE_UNAVAILABLE = "The company's validated model choice could not be read just now, so this step cannot run.";
const VALIDATION_TTL_MS = 60_000;
// `reviewDefault` is no longer a setting of the company (model system slice 3): a validation written before it still reads (it lives 60 seconds) and the value is ignored.
const Choice = z.object({ revision: z.number().int().min(0), stepOverrides: StageModelOverridesSchema,
  reviewDefault: z.enum(["install-model", "different-company"]).optional(), defaultModel: z.string().regex(AGENT_MODEL_NAME) }).strict();
const Validation = z.object({ choice: Choice, offered: OfferedAgentModelsSchema,
  validatedAt: z.number().int().nonnegative(), expiresAt: z.number().int().nonnegative() }).strict();
const refused = () => ({ ok: false as const, code: "MODEL_STALE" as const, words: STORED_MODEL_CHOICE_UNAVAILABLE });

/** Publish only after the broker has checked every saved choice (and its fallback) against this company's list. Fence concurrent policy changes. */
export async function publishAgentModelChoice(input: { store: Pick<DocumentStore, "get" | "put" | "transact">; companyId: OrgId; offered: unknown; defaultModel: string; now: () => number; /** The facts the pick rule reads (kept beside the validated copy, for the dispatcher); absent: none are kept. */ facts?: readonly PickFact[] | undefined }): Promise<void> {
  // DEC 254zzz96 (2): a model's list price is for the page only, never stored: the stored copy holds names, connection identities and reviewer attestation, with no display tariff. Legacy rows without connection identity still read.
  const parsed = OfferedAgentModelsSchema.parse(input.offered);
  const offered = { ...parsed, models: parsed.models.map(({ model, identity }) => ({ model, ...(identity === undefined ? {} : { identity }) })) };
  const policy = await readModelSelectionPolicy(input.store, input.companyId);
  const names = new Set(offered.models.map((model) => model.model));
  if (!names.has(input.defaultModel)) throw new Error(STORED_MODEL_CHOICE_UNAVAILABLE);
  // A saved step model the company's sources no longer offer is left out of the validated choice (its step runs on the source's default); the saved setting itself is not changed. Never a refusal.
  const { overrides: stepOverrides } = withoutUnofferedModels(policy.stepOverrides, names);
  const key = modelSelectionPolicyKey(input.companyId);
  const row = await input.store.get(key);
  if (row !== undefined && (row["orgId"] !== input.companyId || row["entityType"] !== "MODEL_SELECTION_POLICY" || row["revision"] !== policy.revision)) throw new Error(STORED_MODEL_CHOICE_UNAVAILABLE);
  const at = input.now();
  const validation = Validation.parse({ choice: { revision: policy.revision, stepOverrides, defaultModel: input.defaultModel }, offered, validatedAt: at, expiresAt: at + VALIDATION_TTL_MS });
  // A company with no row yet gets a version 1 placeholder at revision 0 (never a version 2 one: the first Save writes version 2 and folds the old engine-model row into pins, which a version 2 placeholder would hide).
  const placeholder = { ...key, entityType: "MODEL_SELECTION_POLICY", orgId: input.companyId, version: 1, revision: 0, rankingVersion: "g3-v1", stepOverrides: {} };
  // The facts live in a sibling attribute of the same row (written in the same put, so they are for this revision and no other): an older dispatcher reads the validated copy strictly and never sees them.
  const picks = input.facts === undefined ? undefined : StoredPickFactsSchema.parse({ revision: policy.revision, facts: storedFactsOf(input.facts), validatedAt: at, expiresAt: at + VALIDATION_TTL_MS });
  const { agentPickFacts: _earlier, ...kept } = (row ?? placeholder) as Record<string, unknown>;
  void _earlier;
  const item = JSON.parse(JSON.stringify({ ...kept, agentModelValidation: validation, ...(picks === undefined ? {} : { agentPickFacts: picks }) })) as StoredDocument;
  const result = await input.store.transact([{ kind: "put", item, condition: row === undefined ? when.absent() : when.eq("revision", policy.revision) }]);
  if (!result.applied) throw new Error(STORED_MODEL_CHOICE_UNAVAILABLE);
}

/** Re-read on EVERY choice. No cached success outlives its TTL or a company policy edit. Never calls the offered-models route. */
export function storedAgentModelChoice(input: { store: Pick<DocumentStore, "get">; companyId: OrgId; now: () => number }): Pick<ModelSelectionService, "choose"> {
  return { async choose(request) {
    try {
      const key = modelSelectionPolicyKey(input.companyId);
      const row = await input.store.get(key);
      if (row === undefined || row.pk !== key.pk || row.sk !== key.sk || row["orgId"] !== input.companyId || row["entityType"] !== "MODEL_SELECTION_POLICY") return refused();
      const parsed = Validation.safeParse(row["agentModelValidation"]);
      if (!parsed.success) return refused();
      const { choice, offered, validatedAt, expiresAt } = parsed.data;
      const now = input.now();
      const policy = await readModelSelectionPolicy(input.store, input.companyId);
      if (validatedAt > now || expiresAt <= now || expiresAt <= validatedAt || expiresAt - validatedAt > VALIDATION_TTL_MS || policy.revision !== choice.revision) return refused();
      const names = new Set(offered.models.map((model) => model.model));
      // The validated choice holds the steps' settings without the models the sources no longer offered; the saved record must be exactly that plus those models.
      const left = withoutUnofferedModels(policy.stepOverrides, names);
      if (!isDeepStrictEqual(left.overrides, choice.stepOverrides)) return refused();
      if (!names.has(choice.defaultModel) || Object.values(choice.stepOverrides).some((setting) => [setting?.model, setting?.fallbackModel].some((model) => model !== undefined && !names.has(agentModelName(model) ?? "")))) return refused();
      const storedFacts = StoredPickFactsSchema.safeParse(row["agentPickFacts"]);
      // The facts count only for a company that has saved its record (the view below is always a version 2 copy, which must not make a company that never saved one picked), for this revision and while fresh, like the validated copy; otherwise the rule has none and does not pick.
      const facts = policy.stored === "v2" && storedFacts.success && storedFacts.data.revision === choice.revision && storedFacts.data.expiresAt > now && storedFacts.data.validatedAt <= now ? factsOfStored(storedFacts.data.facts) : undefined;
      const viewed = policyViewRow(input.companyId, policy, pinsWithoutUnofferedModels(policy.pins, names).pins);
      const service = createModelSelection({ companyId: input.companyId, store: { get: async () => viewed, put: async () => { throw new Error("read only"); }, transact: async () => { throw new Error("read only"); } },
        audit: { stage: () => [], record: async () => undefined }, approvers: { requirement: async () => { throw new Error("read only"); }, verify: async () => { throw new Error("read only"); } },
        now: input.now, capApplies: () => false, ratings: GATE_RATINGS, prices: { find: () => undefined, findCap: () => undefined }, usable: { unusable: async () => new Set<string>(), markUnusable: async () => undefined },
        seams: { ...(facts === undefined ? {} : { pickFacts: async () => facts }), servable: async () => offered.models.map((entry) => agentModelIdentity(entry.model)), installModel: async () => agentModelIdentity(choice.defaultModel),
          canServe: async (model) => names.has(agentModelName(model) ?? ""), route: async (model) => { const name = agentModelName(model); return name === undefined || !names.has(name) ? undefined : { alias: name, api: "anthropic-messages", catalog: name, ...(offered.models.find(entry => entry.model === name)?.identity === undefined ? {} : { identity: offered.models.find(entry => entry.model === name)!.identity! }) }; } },
      });
      const chosen = await service.choose(request);
      if (!chosen.ok) return refused();
      const dropped = left.dropped.find((entry) => entry.stage === request.stage);
      if (dropped === undefined || chosen.step.fallback !== undefined) return chosen;
      return { ...chosen, step: { ...chosen.step, fallback: noLongerOfferedNote(request.stage, dropped.wanted, chosen.step.model) } };
    } catch { return refused(); }
  } };
}

/**
 * The company's list as the broker last validated it (the copy on the policy row, whatever its age): the dispatcher has no way to ask the gateway, and uses it only to say which model a company that chose none runs on
 * when its sources do not offer the install default (`companyEngineModelRoute`'s `defaultList`), so both roots resolve the same default. Throws when there is no readable copy (the install default then stands).
 */
export function storedOfferedList(input: { store: Pick<DocumentStore, "get">; companyId: OrgId }): (companyId: OrgId) => Promise<unknown> {
  return async (companyId) => {
    const key = modelSelectionPolicyKey(input.companyId);
    const row = await input.store.get(key);
    if (companyId !== input.companyId || row === undefined || row["orgId"] !== input.companyId || row["entityType"] !== "MODEL_SELECTION_POLICY") throw new Error("no stored list");
    return Validation.parse(row["agentModelValidation"]).offered;
  };
}

/** Dispatcher policy: only absence or expiry uses the install's configured default; malformed and off-list state still refuses. */
export function dispatcherStoredAgentModelChoice(input: { store: Pick<DocumentStore, "get">; companyId: OrgId; now: () => number; defaultRoute: () => Promise<InvocationModelRoute | undefined>; log: (entry: Record<string, unknown>) => void }): Pick<ModelSelectionService, "choose"> {
  const validated = storedAgentModelChoice(input);
  return { async choose(request) {
    try {
    const key = modelSelectionPolicyKey(input.companyId);
    const row = await input.store.get(key);
    if (row === undefined || row.pk !== key.pk || row.sk !== key.sk || row["orgId"] !== input.companyId || row["entityType"] !== "MODEL_SELECTION_POLICY") {
      if (row !== undefined) return refused();
      return dispatcherDefault(input.defaultRoute, request);
    }
    // A company's model rule without a validated choice (the broker's model choice is off, or never published): no stored choice, so the default model.
    if (row["agentModelValidation"] === undefined) return dispatcherDefault(input.defaultRoute, request);
    const parsed = Validation.safeParse(row["agentModelValidation"]);
    if (!parsed.success) return refused();
    const { choice, offered, validatedAt, expiresAt } = parsed.data;
    const now = input.now();
    const names = new Set(offered.models.map((model) => model.model));
    const policy = await readModelSelectionPolicy(input.store, input.companyId);
    const left = withoutUnofferedModels(policy.stepOverrides, names);
    if (policy.revision !== choice.revision || !isDeepStrictEqual(left.overrides, choice.stepOverrides)
      || !names.has(choice.defaultModel) || Object.values(choice.stepOverrides).some((setting) => [setting?.model, setting?.fallbackModel].some((model) => model !== undefined && !names.has(agentModelName(model) ?? "")))) return refused();
    if (expiresAt <= now && expiresAt > validatedAt && expiresAt - validatedAt <= VALIDATION_TTL_MS) {
      input.log({ component: "dispatcher", event: "core_engine.model_choice_expired" });
      return dispatcherDefault(input.defaultRoute, request);
    }
    const chosen = await validated.choose(request);
    // The step's saved model is no longer offered: it ran on the source's default, which is said once in the log (the step's own record carries the fallback note).
    const dropped = left.dropped.find((entry) => entry.stage === request.stage);
    if (chosen.ok && dropped !== undefined) tellOnce(input.log, input.companyId, dropped, `${chosen.step.model.provider}/${chosen.step.model.modelId}`);
    return chosen;
    } catch { return refused(); }
  } };
}

/** The checking steps (as model-selection/service.ts): they compare their model with the one whose work they check. */
const CHECKING_STAGES: ReadonlySet<string> = new Set(["plan_check", "code_review", "security_review"]);

/** The install's default model. A checking step on it is the same model as the work it checks when that work's model is unknown (it ran on the same default too) or is that model. */
async function dispatcherDefault(defaultRoute: () => Promise<InvocationModelRoute | undefined>, request: Parameters<ModelSelectionService["choose"]>[0]): Promise<StepChoice> {
  const route = await defaultRoute();
  if (route === undefined) return refused();
  const model = agentModelIdentity(route.alias);
  const reference = request.reference;
  const sameModelAsChecked = CHECKING_STAGES.has(request.stage) && (reference === undefined || canonicalModelName(reference) === canonicalModelName(model));
  return { ok: true, step: { model, thinkingLevel: null, reason: "INSTALL_MODEL", sameModelAsChecked, route } };
}

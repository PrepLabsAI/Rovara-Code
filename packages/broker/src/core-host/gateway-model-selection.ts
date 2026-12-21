import { publishAgentModelChoice } from "./stored-agent-model-choice.js";
// Agents can pick the models Rovara's AI serves (DEC 243c, DEC 236j, DEC 240). The core engine's agents call AI through Cloud's model gateway, which names every model it serves a company by the exact
// id it calls (a Claude engine name, or a Bedrock id for every other model). This is the per-company model choice on that list:
//
//   - the LIST is the gateway's (`OfferedModelsReader`, one company at a time; Code holds no copy). A list that cannot be read, or is malformed, is no list: nothing is offered and nothing is chosen.
//   - the CHOICE is the company's per-step model setting (`core/model-selection`, the same service and policy row the laptop uses), made on the web page only. A model is accepted only if it is on the list now,
//     and a model that is saved but no longer on the list is not refused: its step runs on the source's default (the first model the list offers when the install default is not on it), the saved setting is left as it
//     is, and the step says so (`effective.fallback`, DEFAULT_MODEL_UNAVAILABLE). A LOCKED setting that is no longer offered still refuses.
//   - the ROUTE of a chosen model is always the gateway's agent route (Anthropic Messages) under the model's own name as the alias: the core never reaches a model any other way.
//   - with no setting, every step runs on the install's default model (ROVARA_CORE_AGENT_MODEL), as it did before this existed, when that model is on the list.
//
// Nothing here is built without a reader: a deployment without one keeps the single-model route of L2b (gateway-model-access.ts), byte for byte.
import {
  OfferedAgentModelsSchema, agentModelIdentity, agentModelName, canonicalModelName, modelDisplayName,
  type AuditSink, type Approvers, type DocumentStore, type InvocationModelRoute, type ModelIdentifier, type ModelSelectionState, type MutationCheckSetting, type OfferedAgentModel, type OfferedSourceGroup, type OrgId, type SetupSlots,
} from "@agentx/contracts";
import { createModelSelection, type ModelSelectionSeams, type ModelSelectionService } from "../core/model-selection/service.js";
import { modelSelectionPolicyKey, policyViewRow, readModelSelectionPolicy } from "../core/model-selection/policy-store.js";
import { GATE_RATINGS } from "../core/model-selection/ratings.js";
import { usePersonNames } from "../core/model-selection/person-names.js";
import { noLongerOfferedNote, pinsWithoutUnofferedModels, tellOnce, type DroppedStepModel } from "./unoffered-step-models.js";
import { patternPrices, type PatternPrice } from "../core/cost/start-estimates.js";
import { mutationQuoteExtra } from "../core/cost/mutation-quote.js";
import { identityOfQuote } from "./start-estimates.js";
import { quoteOfRead, type PreviewRateReader } from "./start-estimates-rate-read.js";

/** Reads the models the gateway offers ONE company's agents, as the contract's `OfferedAgentModels` (a wrong shape is refused here, never trusted). */
export interface OfferedModelsReader {
  offered(companyId: OrgId): Promise<unknown>;
}

/** Fixed words: the list could not be read (the reader failed, timed out or answered something that is not the contract). Never the cause. */
export const OFFERED_MODELS_UNAVAILABLE = "The models Rovara's AI offers this company could not be read just now, so no model was chosen.";
/** The longest a read of the list may take. */
export const OFFERED_MODELS_TIMEOUT_MS = 5_000;
/** How long one read of the list is reused: a model removed from the list is refused again within this time. */
export const OFFERED_MODELS_TTL_MS = 5_000;

export class OfferedModelsUnavailable extends Error {
  constructor() { super(OFFERED_MODELS_UNAVAILABLE); this.name = "OfferedModelsUnavailable"; }
}

/**
 * Whether a gateway list says the company is on its own key: true when it attests at least one model it may use for a review and every one is served by a key of its own; false when it attests one served by Rovara;
 * "unknown" when it attests none (an older gateway, or no reviewer row). The migration reads "unknown" as own key ("never"): an own-key company is never moved onto Rovara's AI by a missing field (design 2.4).
 * The company's source order is the real signal; the record reads it when the company's setup lands.
 */
export const onOwnKeyOf = (list: { reviewerAccess?: { models: ReadonlyArray<{ ownKey?: true | undefined }> } | undefined }): boolean | "unknown" =>
  list.reviewerAccess === undefined || list.reviewerAccess.models.length === 0 ? "unknown" : list.reviewerAccess.models.every((entry) => entry.ownKey === true);

export interface OfferedModelsView {
  /** The list now. Throws OfferedModelsUnavailable (fixed words) when it cannot be read. */
  list(): Promise<readonly OfferedAgentModel[]>;
  /** Whether the same list says the company is on its own key (`onOwnKeyOf`). Throws as `list` does. Absent: not known. */
  onOwnKey?(): Promise<boolean | "unknown">;
  /** Which source offers which model, in the company's saved order, from the same read as `list` (the gateway's `sources`). Undefined: a gateway older than the groups sent none. Throws as `list` does. */
  groups?(): Promise<readonly OfferedSourceGroup[] | undefined>;
}

/** One company's list, read through the reader once per TTL, bounded in time, checked against the contract, and never reused after a failure. */
export function createOfferedModelsView(input: { reader: OfferedModelsReader; companyId: OrgId; now: () => number; ttlMs?: number; timeoutMs?: number }): OfferedModelsView & Required<Pick<OfferedModelsView, "groups">> {
  let held: { at: number; models: readonly OfferedAgentModel[]; ownKey: boolean | "unknown"; groups: readonly OfferedSourceGroup[] | undefined } | undefined;
  const ttl = input.ttlMs ?? OFFERED_MODELS_TTL_MS;
  const view: OfferedModelsView & Required<Pick<OfferedModelsView, "groups">> = {
    async onOwnKey() { await view.list(); return held?.ownKey ?? "unknown"; },
    async groups() { await view.list(); return held?.groups; },
    async list() {
      const now = input.now();
      if (held !== undefined && now >= held.at && now - held.at < ttl) return held.models;
      held = undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const answer = await Promise.race([
          input.reader.offered(input.companyId),
          new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("timeout")), input.timeoutMs ?? OFFERED_MODELS_TIMEOUT_MS); }),
        ]);
        const parsed = OfferedAgentModelsSchema.safeParse(answer);
        if (!parsed.success) throw new Error("shape");
        // Every offered model has a name people read: the gateway's own (Code API 1.31), else Code's reading of the id (a gateway older than 1.31 sends none).
        held = { at: now, ownKey: onOwnKeyOf(parsed.data), groups: parsed.data.sources, models: Object.freeze(parsed.data.models.map((entry) => Object.freeze({ ...entry, displayName: modelDisplayName(entry.model, entry.displayName) }))) };
        return held.models;
      } catch { throw new OfferedModelsUnavailable(); }
      finally { if (timer !== undefined) clearTimeout(timer); }
    },
  };
  return view;
}

/** The route of a model the gateway offers: its agent route (Anthropic Messages), the model's own name as the alias and as the catalog entry its limits and usage are read from. */
export const gatewayRouteOf = (name: string, entry?: OfferedAgentModel): InvocationModelRoute => ({ alias: name, api: "anthropic-messages", catalog: name, ...(entry?.identity === undefined ? {} : { identity: entry.identity }) });

/**
 * The per-step rule's seams over the gateway's list. A model is servable, callable and routable only if its name is on the list now; the install's own model is the deployment's default (it is
 * refused too, when the list no longer has it). A list that cannot be read makes nothing servable.
 */
export function gatewayModelSelectionSeams(input: { offered: OfferedModelsView; defaultModel: () => Promise<string> }): ModelSelectionSeams {
  const onList = async (model: ModelIdentifier): Promise<string | undefined> => {
    const name = agentModelName(model);
    if (name === undefined) return undefined;
    return (await input.offered.list()).some((entry) => entry.model === name) ? name : undefined;
  };
  return {
    async servable() { return (await input.offered.list()).map((entry) => agentModelIdentity(entry.model)); },
    async canServe(model) { try { return (await onList(model)) !== undefined; } catch { return false; } },
    async listUnreadable() { try { await input.offered.list(); return false; } catch { return true; } },
    async installModel() { return agentModelIdentity(await input.defaultModel()); },
    async route(model) { try { const name = await onList(model); return name === undefined ? undefined : gatewayRouteOf(name, (await input.offered.list()).find(entry => entry.model === name)); } catch { return undefined; } },
    // Always answered on the hosted core (Rovara's AI exists here): a view that cannot say is "not known", which the migration reads as own key, never as a yes to Rovara's AI.
    async onOwnKey() { return input.offered.onOwnKey === undefined ? "unknown" : input.offered.onOwnKey(); },
  };
}

/** The words of the hosted page: the models are the gateway's, not a computer's. */
export const HOSTED_MODEL_WORDS = {
  refusals: {
    MODEL_NOT_VERIFIED: "The model set for this step is not offered to this company by Rovara's AI now.",
    MODEL_STALE: "The model set for this step could not be checked just now.",
    NO_VERIFIED_CANDIDATE: "No model Rovara's AI offers this company can run this step.",
    LOCK_UNSATISFIABLE: "This step's locked model is not offered to this company by Rovara's AI now.",
    NO_MODEL: "Rovara's AI has no model to run this step.",
  },
  unavailable: (label: string): string => `${label} is not offered to this company by Rovara's AI now, or the list of offered models could not be read just now.`,
} as const;

/** What the deployed core hands the pages and the engine for one company. */
export interface AgentModelChoice {
  /** The per-step rule the engine chooses a step's model with (`TaskFlowDeps.stepModels`): `choose` only. */
  readonly stepModels: Pick<ModelSelectionService, "choose" | "offers">;
  /** The rule for one page request (reads, and the company's change when the page proved a fresh sign-in): the audit sink names the caller it came through. */
  service(audit?: AuditSink): ModelSelectionService;
  /** Every model the gateway offers the company now (the picker's whole list). Throws OfferedModelsUnavailable. */
  offered(): Promise<readonly OfferedAgentModel[]>;
  /** Which source offers which model (the gateway's `sources`, from the same read as `offered`), or undefined from a gateway that sends none. Throws OfferedModelsUnavailable like `offered`. */
  offeredGroups?(): Promise<readonly OfferedSourceGroup[] | undefined>;
  /**
   * What each pattern costs for two models (a small change and a standard one), priced the way the start estimate prices a task: the gateway's own rate quotes and the project's own history (`project`) or the default profile.
   * Absent where no rate reader is wired: the setup's pattern cards then carry no price.
   */
  priceSetup?: ((slots: SetupSlots, project?: string) => Promise<PatternPrice[]>) | undefined;
}

export interface AgentModelChoiceInputs {
  store: Pick<DocumentStore, "get" | "put" | "transact">;
  companyId: OrgId;
  audit: AuditSink;
  approvers: Approvers;
  reader: OfferedModelsReader;
  /** The install's default model's gateway name (ROVARA_CORE_AGENT_MODEL): what a step runs on while the company has chosen none. */
  defaultModel: () => Promise<string>;
  /** Whether `defaultModel` is the company's own engine model (`rovara company model set`) rather than the install's. Absent: it is the install's. */
  companyModelSet?: () => Promise<boolean>;
  now: () => number;
  /** How long a read of the list may take (default OFFERED_MODELS_TIMEOUT_MS). */
  readTimeoutMs?: number;
  /** Told once per company, step and model when a saved step model that is no longer offered runs on the default instead. */
  log?: (entry: Record<string, unknown>) => void;
  /** The gateway's rate quote of a model (the same reader the start estimate prices with): what the pattern cards' prices are worked out at. Absent: no price on the cards. */
  rateQuote?: PreviewRateReader | undefined;
  /** The company's finished tasks (for the project's own token history behind a price). Absent: the default profile. */
  history?: Pick<DocumentStore, "query"> | undefined;
  /** The project's "test the tests" setting (the code settings' record), read as the Start estimate reads it: Auto or Always puts its extra builder turn into a pattern's "up to" too. Absent: an install with no code settings, priced without it. */
  mutationCheck?: ((project: string) => Promise<MutationCheckSetting | undefined>) | undefined;
  /** The name the company shows for a person: told to the pick lines, so a pin is said by name in the task and the pull request, never by id. */
  personName?: (personId: string) => Promise<string | undefined>;
}

const NO_PRICES = { find: () => undefined, findCap: () => undefined };
// The gateway enforces the company's one combined budget and meters what a model costs; a model's price is not the engine's to decide, and no failed call is learned here (the gateway's refusal ends the step).
const NO_USABILITY = { async unusable(): Promise<ReadonlySet<string>> { return new Set<string>(); }, async markUnusable(): Promise<void> {} };

const CHECKING_STAGES: ReadonlySet<string> = new Set(["plan_check", "code_review", "security_review"]);

/**
 * #1713: the page's view of the setting on the deployed core (`GET /v1/app/agent-models`). The choice itself is unchanged; two things are named as they are here:
 *   - a step that runs on the company's own model (it set one) because nothing else was set says so (INSTALL_MODEL, "your company's model"), not "Rovara's default";
 *   - each model shows the list price the gateway's offered list carries for it, where it carries one (display only: the gateway meters and holds the budget).
 */
export function hostedStateView(state: ModelSelectionState, input: { offered: readonly OfferedAgentModel[]; companyModelSet: boolean }): ModelSelectionState {
  const priceOf = (model: ModelIdentifier) => {
    const name = agentModelName(model);
    const price = name === undefined ? undefined : input.offered.find((entry) => entry.model === name)?.price;
    return price === undefined ? undefined : { input: price.inputUsdPerMillion, output: price.outputUsdPerMillion, source: "catalog" as const };
  };
  const nameOf = (model: ModelIdentifier): string => {
    const name = agentModelName(model);
    return modelDisplayName(model.modelId, name === undefined ? undefined : input.offered.find((entry) => entry.model === name)?.displayName);
  };
  const install = state.install;
  const companyModel = (model: ModelIdentifier): boolean => input.companyModelSet && install !== null && canonicalModelName(model) === canonicalModelName(install);
  const steps = state.steps.map((step) => {
    if (step.effective === undefined) return step;
    const price = step.effective.priceUsdPerMillion ?? priceOf(step.effective.model);
    // A checking step's BUILTIN_DEFAULT is Rovara's own pick (a model of another AI company, or the same company's when none is usable): it keeps its words.
    const reason = step.effective.reason === "BUILTIN_DEFAULT" && !CHECKING_STAGES.has(step.stage) && companyModel(step.effective.model) ? "INSTALL_MODEL" as const : step.effective.reason;
    return { ...step, effective: { ...step.effective, reason, displayName: nameOf(step.effective.model), ...(price === undefined ? {} : { priceUsdPerMillion: price }) } };
  });
  const models = state.models.map((entry) => {
    const price = entry.priceUsdPerMillion ?? priceOf(entry.model);
    const named = { ...entry, displayName: nameOf(entry.model) };
    return price === undefined ? named : { ...named, priced: true, priceUsdPerMillion: price };
  });
  return { ...state, steps, models };
}

export function createAgentModelChoice(inputs: AgentModelChoiceInputs): AgentModelChoice {
  const view = createOfferedModelsView({ reader: inputs.reader, companyId: inputs.companyId, now: inputs.now, ...(inputs.readTimeoutMs === undefined ? {} : { timeoutMs: inputs.readTimeoutMs }) });
  const seams = gatewayModelSelectionSeams({ offered: view, defaultModel: inputs.defaultModel });
  usePersonNames(inputs.companyId, inputs.personName);
  const build = (audit: AuditSink): ModelSelectionService => createModelSelection({
    store: inputs.store, companyId: inputs.companyId, audit, approvers: inputs.approvers, seams, prices: NO_PRICES, usable: NO_USABILITY,
    capApplies: () => false, now: inputs.now, words: HOSTED_MODEL_WORDS, ratings: GATE_RATINGS,
  });
  const base = build(inputs.audit);
  const policyKey = modelSelectionPolicyKey(inputs.companyId);
  /** The saved steps whose model is not on the list now (empty when the list or the setting cannot be read: the rule's own refusals then stand as before). */
  const unoffered = async (): Promise<DroppedStepModel[]> => {
    try {
      const names = new Set((await view.list()).map((entry) => entry.model));
      return pinsWithoutUnofferedModels((await readModelSelectionPolicy(inputs.store, inputs.companyId)).pins, names).dropped;
    } catch { return []; }
  };
  /** The rule READ through the list: the saved policy row with the models no longer offered left out. Only for choosing and showing; a change is always made on the real row (`base`). */
  const throughList: ModelSelectionService = createModelSelection({
    store: { get: async (key) => {
      const row = await inputs.store.get(key);
      if (key.pk !== policyKey.pk || key.sk !== policyKey.sk || (row !== undefined && (row["orgId"] !== inputs.companyId || row["entityType"] !== "MODEL_SELECTION_POLICY"))) return row;
      let names: Set<string>;
      try { names = new Set((await view.list()).map((entry) => entry.model)); } catch { return row; }
      // The record read through the list: its pins with the models no longer offered left out, as a version 2 copy (which never looks for the old engine-model row again).
      const policy = await readModelSelectionPolicy({ get: async (at) => (at.pk === policyKey.pk && at.sk === policyKey.sk ? row : inputs.store.get(at)) }, inputs.companyId);
      if (policy.stored === "none") return row;
      return policyViewRow(inputs.companyId, policy, pinsWithoutUnofferedModels(policy.pins, names).pins);
    }, put: async (...args) => inputs.store.put(...args), transact: async (...args) => inputs.store.transact(...args) },
    companyId: inputs.companyId, audit: inputs.audit, approvers: inputs.approvers, seams, prices: NO_PRICES, usable: NO_USABILITY, capApplies: () => false, now: inputs.now, words: HOSTED_MODEL_WORDS, ratings: GATE_RATINGS,
  });
  let publishing: Promise<void> | undefined;
  const publish = (): Promise<void> => {
    publishing ??= (async () => publishAgentModelChoice({ store: inputs.store, companyId: inputs.companyId, offered: { version: 1, models: await view.list() }, defaultModel: await inputs.defaultModel(), now: inputs.now }))().finally(() => { publishing = undefined; });
    return publishing;
  };
  const service = (audit?: AuditSink): ModelSelectionService => {
    const underlying = audit === undefined ? base : build(audit);
    return { ...underlying,
      async state() {
        const saved = await underlying.state();
        await publish().catch(() => undefined);
        // A step whose saved model is no longer offered shows what it runs on now (the default) with the fallback note; its saved setting is shown as saved.
        const gone = await unoffered();
        const state = gone.length === 0 ? saved : await (async () => {
          const shown = await throughList.state();
          return { ...saved, steps: saved.steps.map((step) => {
            const dropped = gone.find((entry) => entry.stage === step.stage);
            const now = shown.steps.find((entry) => entry.stage === step.stage);
            if (dropped === undefined || now === undefined) return step;
            const { refusal: _refusal, effective: _effective, ...rest } = step;
            void _refusal; void _effective;
            return { ...rest, ...(now.effective === undefined ? (now.refusal === undefined ? {} : { refusal: now.refusal }) : { effective: { ...now.effective, fallback: now.effective.fallback ?? noLongerOfferedNote(step.stage, dropped.wanted, now.effective.model) } }) };
          }) };
        })();
        // The list was just read for the state (reused within its TTL); a list or setting that cannot be read now only leaves the prices and the words as they were.
        const [offered, companyModelSet] = await Promise.all([view.list().catch(() => []), (inputs.companyModelSet?.() ?? Promise.resolve(false)).catch(() => false)]);
        return hostedStateView(state, { offered, companyModelSet });
      },
      async apply(...args) { const result = await underlying.apply(...args); if (result.ok) await publish(); return result; },
      async save(...args) { const result = await underlying.save(...args); if (result.ok) await publish(); return result; },
    };
  };
  /** The step's model: the rule read through the list picks it, and the validated choice is published (a choice that cannot be published is stale). */
  const choose: AgentModelChoice["stepModels"]["choose"] = async (input) => {
    const result = await throughList.choose(input);
    if (!result.ok) return result;
    const dropped = (await unoffered()).find((entry) => entry.stage === input.stage);
    // The step's saved model is no longer offered: it runs on the default instead, said once in the log and in the step's fallback note.
    if (dropped !== undefined) tellOnce(inputs.log, inputs.companyId, dropped, `${result.step.model.provider}/${result.step.model.modelId}`);
    const chosen = dropped === undefined || result.step.fallback !== undefined ? result : { ...result, step: { ...result.step, fallback: noLongerOfferedNote(input.stage, dropped.wanted, result.step.model) } };
    try { await publish(); } catch { return { ok: false, code: "MODEL_STALE", words: HOSTED_MODEL_WORDS.refusals.MODEL_STALE }; }
    return chosen;
  };
  const rateQuote = inputs.rateQuote;
  const history = inputs.history;
  const priceSetup: AgentModelChoice["priceSetup"] = rateQuote === undefined || history === undefined ? undefined : async (slots, project) => {
    const read = (model: ModelIdentifier) => { const name = agentModelName(model); return name === undefined ? Promise.resolve(undefined) : rateQuote(inputs.companyId, name).then(quoteOfRead, () => undefined); };
    const [strong, fast] = await Promise.all([read(slots.strong), read(slots.fast)]);
    const quoteOf = (model: ModelIdentifier) => (canonicalModelName(model) === canonicalModelName(slots.strong) ? strong : canonicalModelName(model) === canonicalModelName(slots.fast) ? fast : undefined);
    // The same "test the tests" reading the Start estimate takes (`mutationQuoteExtra`), so the figure shown is the figure Start shows. A screen with no project of its own reads the default, Auto.
    const mutation = inputs.mutationCheck === undefined ? {} : await mutationQuoteExtra(project === undefined ? async () => undefined : inputs.mutationCheck, project ?? "");
    return patternPrices({ store: history }, { orgId: inputs.companyId, project, slots, mutationCheck: mutation.mutationCheck, identityOf: (model) => { const quote = quoteOf(model); return quote === undefined ? undefined : identityOfQuote(quote); } });
  };
  return { stepModels: { choose, offers: (model) => throughList.offers(model) }, service, offered: () => view.list(), offeredGroups: () => view.groups(), ...(priceSetup === undefined ? {} : { priceSetup }) };
}

/**
 * The broker's company step rule over its registry: undefined without a reader, so a deployment without one
 * keeps its declared route and nothing here is built. The install's default model is the route the deployment declared (ROVARA_CORE_AGENT_MODEL), read when a step is chosen.
 */
export function agentModelChoiceFromRegistry(input: {
  registry: { require(point: "storage"): DocumentStore; require(point: "audit-sink"): AuditSink; require(point: "approvers"): Approvers };
  companyId: OrgId;
  reader: OfferedModelsReader | undefined;
  modelAccess: { route(): Promise<InvocationModelRoute | undefined>; isCompanyModel?(): Promise<boolean> };
  now: () => number;
  log?: (entry: Record<string, unknown>) => void;
  personName?: (personId: string) => Promise<string | undefined>;
  rateQuote?: PreviewRateReader | undefined;
  mutationCheck?: ((project: string) => Promise<MutationCheckSetting | undefined>) | undefined;
}): AgentModelChoice | undefined {
  if (input.reader === undefined) return undefined;
  return createAgentModelChoice({
    store: input.registry.require("storage"), companyId: input.companyId, audit: input.registry.require("audit-sink"), approvers: input.registry.require("approvers"), reader: input.reader, now: input.now, history: input.registry.require("storage"), ...(input.rateQuote === undefined ? {} : { rateQuote: input.rateQuote }), ...(input.mutationCheck === undefined ? {} : { mutationCheck: input.mutationCheck }), ...(input.personName === undefined ? {} : { personName: input.personName }), ...(input.log === undefined ? {} : { log: input.log }),
    defaultModel: async () => {
      const declared = await input.modelAccess.route();
      if (declared === undefined) throw new OfferedModelsUnavailable();
      return declared.alias;
    },
    ...(input.modelAccess.isCompanyModel === undefined ? {} : { companyModelSet: () => input.modelAccess.isCompanyModel!() }),
  });
}

/**
 * Every company's step rule in one deployment root (the broker's): one rule per company, built on its own registry and kept for that company's page routes, so the engine and the page of a
 * company always read the same rule and no company ever reaches another's.
 */
export function createCompanyModelChoices(input: { reader: OfferedModelsReader | undefined; rateQuote?: PreviewRateReader | undefined; /** The company's project setting "test the tests", for a pattern's price (as Start reads it). */ mutationCheck?: ((companyId: string, project: string) => Promise<MutationCheckSetting | undefined>) | undefined; now: () => number; log?: ((entry: Record<string, unknown>) => void) | undefined; personName?: ((personId: string) => Promise<string | undefined>) | undefined }): {
  /** The flow options of a company's runtime: the gateway wiring's own object while no reader is wired (nothing changes), else a copy with the company's step rule. */
  flowOptionsFor<O extends { modelAccess: { route(): Promise<InvocationModelRoute | undefined> } }>(registry: Parameters<typeof agentModelChoiceFromRegistry>[0]["registry"], companyId: OrgId, options: O): O & { stepModels?: AgentModelChoice["stepModels"] };
  /** The company's rule for its page's routes (undefined until its runtime was built, and without a reader). */
  choiceFor(companyId: string): AgentModelChoice | undefined;
} {
  const choices = new Map<string, AgentModelChoice>();
  return {
    flowOptionsFor(registry, companyId, options) {
      const choice = agentModelChoiceFromRegistry({ registry, companyId, reader: input.reader, modelAccess: options.modelAccess, now: input.now, ...(input.rateQuote === undefined ? {} : { rateQuote: input.rateQuote }), ...(input.mutationCheck === undefined ? {} : { mutationCheck: (project: string) => input.mutationCheck!(companyId, project) }), ...(input.log === undefined ? {} : { log: input.log }), ...(input.personName === undefined ? {} : { personName: input.personName }) });
      if (choice === undefined) return options;
      choices.set(companyId, choice);
      return { ...options, stepModels: choice.stepModels };
    },
    choiceFor: (companyId) => choices.get(companyId),
  };
}

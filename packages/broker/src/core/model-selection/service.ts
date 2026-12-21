// The model each step uses. One service, over the ports, that answers two questions and takes one change:
//   - `choose`: the model a step of a task runs on, with the reason, the thinking level and any fallback (the choice function is the hosted product's, `resolver.ts`, unchanged);
//   - `state`: what the owner's page, the CLI and the MCP tool read: the setting, what each step would use now, and the models a step could be set to;
//   - `apply`: the owner's change of one step, made on the local page only (a token reads, never writes). DEPRECATED shape: it edits the company record like any other change (Cloud follow-up: the web moves to `preview`/`save`);
//   - `preview` and `save`: the company record of design 2.4 (rules and pins, one revision, one Save). `preview` returns before, after and what the change does in fixed words; `save` makes the same plan, refuses a stale
//     revision, and writes it (and the migration of the old settings, on the first write) with an audit event holding before and after.
// Code runs as one company whose owner decides, so the hosted product's company policy row is the owner's setting (`policy-store.ts`). What stays the hosted product's: locks, per-project choices, the sources a
// company brings (its own keys, endpoints, AWS role), a person's own plan, the second-person confirmation of a less-safe change and the preview of a change across projects.
// A model's price decides one thing here: where a cap applies (a run limit is held on the model proxy), a model with no price is not a candidate, exactly as the proxy would refuse it (`model_not_priced`).
import { createHash } from "node:crypto";
import {
  ACCEPT_WORDS_VERSION, ModelPolicyDraftSchema, ModelSelectionBodySchema, NO_STEP_UP_FACTS, STAGE_EDIT_GROUPS, STAGE_IDS, STAGE_REFERENCE, StageModelOverridesSchema, canonicalModelName, effectiveModelRules, modelCompany, modelDisplayName, patternSlot, setupViewOf, stepUpFor, strengthOrderFor,
  type ModelPick, type ModelSetup, type ModelSetupInput, type SetupSlot, type SetupSlots, type StepUpFacts, type StepUpTrigger, type TaskModelChange,
  type ApprovalRequest, type Approvers, type AuditSink, type InvocationModelRoute, type ModelChoiceView, type ModelFallback, type ModelIdentifier, type ModelPin, type ModelPinInput, type ModelPins, type ModelPolicyChange,
  type ModelPolicyCurrent, type ModelPolicyPreview, type ModelRules, type ModelSelectionState, type ModelStepView, type OrgId, type Principal, type StageId, type StageModelChoice, type StageModelRefusalCode, type DocumentStore, type ThinkingLevel,
} from "@agentx/contracts";
import { USE_AI_FROM_INVALID, sourcesSaveable } from "@agentx/contracts";
import { usdPerMillion, type ModelPrices } from "../cost/price-table.js";
import { stagedAudit } from "../second-review/mode.js";
import { classifyStageChoiceChange } from "./classify.js";
import { migrateRecord, type MigrationFacts } from "./migration.js";
import { DEFAULT_PIN_SOURCE, PolicyUnreadable, pinsToOverrides, policyWrite, readModelSelectionPolicy, type ModelSelectionPolicy, type StepOverrides } from "./policy-store.js";
import { newAccepts, viewJson } from "./policy-audit.js";
import { describeChanges, ruleLessSafe, sameChoice, type RecordView } from "./policy-words.js";
import { TASK_CHANGE_SOURCE_OFF, modelsInUse, offSlotOf, setupLessSafe, sourcesLessSafe, turnedOffBy, turnedOffWords } from "./use-rules.js";
import { belowTheBar, type CheckingJob, type ModelRatingsReader } from "./ratings.js";
import { changeRecordFor, pinRecordFor, setupRecordFor, stepUpRecordFor, taskChangeFor } from "./pick-record.js";
import { resolveStageModel, type StageDecisionReason, type StageModelInput, type VerifiedStageCandidate } from "./resolver.js";
import type { UsableModels } from "./usable-models.js";

/** The most models the pool of a choice holds (the models a setting names, the install's own, and the strongest the install could serve). */
export const STAGE_POOL_MAX = 23;
const SLOT_NAME: Readonly<Record<SetupSlot, string>> = { strong: "The Strong", fast: "The Fast" };
const poolKey = (model: ModelIdentifier): string => canonicalModelName(model);

/** What the install answers for the service (the core knows no provider): which models it can call, which is its own, and how a call to one is routed. */
export interface ModelSelectionSeams {
  /** The models the install could offer for a step: those of its providers that have a sign-in, of a known maker. Not a promise any one is callable (`canServe` is). */
  servable(): Promise<ModelIdentifier[]>;
  /** Whether a call to this model can be made now: its provider has a sign-in on this computer and speaks a format. */
  canServe(model: ModelIdentifier): Promise<boolean>;
  /** Asked only after `canServe` said no: whether the list of models could not be read (so the model may well be offered) rather than read and not holding it. Absent: the model is not offered. */
  listUnreadable?(): Promise<boolean>;
  /** The model the install runs its steps on when nothing is set (the owner's `model` setting, else the first provider with a key). */
  installModel(): Promise<ModelIdentifier | undefined>;
  /** How a call to the model reaches it (the proxy alias and the request format). Undefined: it cannot be routed. */
  route(model: ModelIdentifier): Promise<InvocationModelRoute | undefined>;
  /** Whether the company is on its own key today (nothing of its code has gone to Rovara's AI): the migration then starts it on `rovaraAi: "never"`, as it does for "unknown" (and for a seam that throws).
   * Only `false` (known to run on Rovara's AI already) starts it on "fallback". Absent: a laptop, which has no Rovara AI to fall back to, so false. */
  onOwnKey?(): Promise<boolean | "unknown">;
}

export interface ModelSelectionDependencies {
  store: Pick<DocumentStore, "get" | "put" | "transact">;
  companyId: OrgId;
  audit: AuditSink;
  approvers: Approvers;
  seams: ModelSelectionSeams;
  prices: ModelPrices;
  usable: UsableModels;
  /** What the models are rated for as checkers. Required: every host gives GATE_RATINGS (`ratings.ts`, the review gate's own ratings), so the accept, the words and the less-safe check never run without them. */
  ratings: ModelRatingsReader;
  /** Whether a run limit is held on the model proxy (a model with no price then cannot be used). Read at each choice. */
  capApplies(): boolean;
  now(): number;
  /** The words of a host whose "this computer" and "sign-in" are not the laptop's (the hosted core's models are the gateway's offered list). Absent: the laptop's words. */
  words?: ModelSelectionWords | undefined;
}

/** What a host may say in its own words: the refusals of a choice, the model that cannot be called, and the page that needs a fresh sign-in. */
export interface ModelSelectionWords {
  refusals?: Partial<Record<StageModelRefusalCode | "NO_MODEL", string>>;
  /** The words for a model named in a change that cannot be called now. */
  unavailable?: (label: string, capApplies: boolean) => string;
  reauth?: string;
}

/** The stage a workflow operation runs under, from the hosted product's mapping. CHECKS runs commands and has no model of its own: the install's model stands. */
export const STAGE_OF_WORKFLOW_MODE: Readonly<Record<string, StageId | undefined>> = {
  UNDERSTAND: "understand", SETUP_DRAFT: "plan", SETUP_AGENT: "plan", WIKI_BUILD: "plan", SPEC_WRITE: "plan", PLAN: "plan", PLAN_CRITIQUE: "plan_check", IMPLEMENT: "build", REVIEW: "code_review", FEEDBACK_REVIEW: "pull_request",
};

export interface StepModel {
  model: ModelIdentifier;
  thinkingLevel: ThinkingLevel | null;
  reason: StageDecisionReason | "INSTALL_MODEL";
  fallback?: ModelFallback | undefined;
  /** A checking step on the same model as the step it checks. */
  sameModelAsChecked: boolean;
  route: InvocationModelRoute;
  /** What the step runs on and why, when a person or the setup set it (a pin, kept from before, a change for this task, the company's setup, or a step-up on evidence). Absent: nobody set it (the install's one model ran it). */
  pick?: ModelPick | undefined;
}

/** Why a person's change for one task is refused: the model is of an AI company the company does not allow, or is not offered to the company. */
export type TaskChangeRefusalCode = "maker_not_allowed" | "model_not_offered";
/** `retry`: the refusal is only that a person's change for the task could not be checked just now (waiting may mend it); every other refusal is final for the step. */
export type StepChoice = { ok: true; step: StepModel } | { ok: false; code: StageModelRefusalCode | "NO_MODEL" | TaskChangeRefusalCode; words: string; retry?: true };

export type ChangeFailure = "reauth_required" | "stale" | "invalid" | "model_unavailable" | "second_person_required" | "approval_unavailable" | "settings_unreadable" | "accept_needs_owner" | "maker_not_allowed";
/** `cause` (only on `model_unavailable`, and only when the model could not be called at all): `not_offered` (the list was read and the model is not on it) or `list_unreadable` (it could not be read). */
export type ModelUnavailableCause = "not_offered" | "list_unreadable";
/** Said once `canServe` has said no: the list could not be read, or it was read and the model is not on it (a seam that cannot tell says the latter). */
async function unavailable(deps: ModelSelectionDependencies, ctx: { capApplies: boolean }, model: ModelIdentifier, callable: boolean): Promise<ChangeRefused> {
  const cause = callable ? undefined : await whyNotCallable(deps.seams);
  const words = deps.words?.unavailable?.(label(model), ctx.capApplies) ?? `${label(model)} cannot be called on this computer now: its provider has no sign-in here${ctx.capApplies ? ", or it has no price while a run limit is held" : ""}.`;
  return { ok: false, code: "model_unavailable", ...(cause === undefined ? {} : { cause }), words };
}
async function whyNotCallable(seams: ModelSelectionSeams): Promise<ModelUnavailableCause> {
  const unreadable = await (seams.listUnreadable?.() ?? Promise.resolve(false)).catch(() => true);
  return unreadable ? "list_unreadable" : "not_offered";
}
type ChangeRefused = { ok: false; code: ChangeFailure; words: string; cause?: ModelUnavailableCause };
export type ChangeResult = { ok: true; revision: number; lessSafe: string[] } | ChangeRefused;
export type SaveResult = { ok: true; revision: number; lessSafe: string[]; changes: ModelPolicyChange[] } | ChangeRefused;
export type PreviewResult = { ok: true; preview: ModelPolicyPreview; lessSafe: string[] } | ChangeRefused;
export type RecordResult = { ok: true; current: ModelPolicyCurrent } | ChangeRefused;

export interface ModelSelectionService {
  choose(input: {
    stage: StageId;
    /** The model of the step this one checks (a checking step only). Absent: it is worked out from the setting now. */
    reference?: ModelIdentifier | undefined;
    /** Models this task's earlier tries of the step found the account could not use: none of them is chosen, whoever set it. */
    denied?: readonly ModelIdentifier[] | undefined;
    /** A person's change for the task this step is of (the model of one job). Absent: none. */
    change?: TaskModelChange | undefined;
    /**
     * What the broker knows of the task that can move a step to the company's Strong model (`stepUpFor`): read only when the company has a setup with a Strong model and the step could move, so a company without one
     * never pays for the read. Absent, or a read that fails: no step-up (a missing fact is never a reason to spend more).
     */
    stepUpFacts?: (() => Promise<StepUpFacts>) | undefined;
  }): Promise<StepChoice>;
  /**
   * PCV review (owner 12-20): whether the company may use this model and its account offers it now: no model rule of the company turns it off (`turnedOffBy`, as a person's change for a task is checked) and a source can serve
   * it (`canServe`). Read only; a read that fails is false (never a model the company did not allow).
   */
  offers(model: ModelIdentifier): Promise<boolean>;
  state(): Promise<ModelSelectionState>;
  apply(owner: Principal, body: unknown, context: { fresh: boolean }): Promise<ChangeResult>;
  /** What a change to the company record would do: the record before and after, and each change with its effects in fixed words. Changes nothing; a token may read it. */
  /** `as`: the person the page is open for (their roles decide whether an accept in the draft stands); absent, a person with no say, so a token sees what a non-owner's Save would do. */
  preview(body: unknown, as?: Principal): Promise<PreviewResult>;
  /** The record as it reads now, the one a page draws and drafts against: the stored version 2 record, or (before the first Save) what the first Save's migration would write. Changes nothing; any member, or a token, may read it. */
  record(): Promise<RecordResult>;
  /** The Save: the same plan as `preview`, refused when the revision is stale, written with the migration of the old settings on the first write and an audit event holding before and after. The owner's own act on a fresh page. */
  save(owner: Principal, body: unknown, context: { fresh: boolean }): Promise<SaveResult>;
  /** What the installed prices say for a model (the picker and a page show it). */
  priceOf: ModelPrices["find"];
}

/** Said when a person's change for one task names a model the company's sources do not offer. */
export const TASK_CHANGE_NOT_OFFERED = "The model chosen for this task is not offered to this company, so this task cannot run on it. Choose another model for this task, or go back to the company's settings.";
/** Said when a person's change for one task names a model from an AI company the company does not allow. */
export const TASK_CHANGE_MAKER_NOT_ALLOWED = "The model chosen for this task is from an AI company this company does not allow. Choose another model, or ask an owner or admin to allow it in the rules.";
const CHECKING: ReadonlySet<StageId> = new Set<StageId>(["plan_check", "code_review", "security_review"]);
/** The reasons a step runs on the install default: what the migration keeps. */
const KEPT_REASONS: ReadonlySet<string> = new Set(["INSTALL_MODEL", "BUILTIN_DEFAULT"]);
const same = (a: ModelIdentifier, b: ModelIdentifier): boolean => canonicalModelName(a) === canonicalModelName(b);
const label = (model: ModelIdentifier): string => `${model.provider}/${model.modelId}`;
const groupOf = (stage: StageId): readonly StageId[] => STAGE_EDIT_GROUPS.find((group) => (group as readonly StageId[]).includes(stage)) as readonly StageId[];

/** What the page's view says for a refusal: the two refusals of a person's change for one task (never in a view of the company's own steps) read as "not verified". */
const viewCodeOf = (code: Extract<StepChoice, { ok: false }>["code"]): StageModelRefusalCode | "NO_MODEL" => (code === "maker_not_allowed" || code === "model_not_offered" ? "MODEL_NOT_VERIFIED" : code);

const WORDS: Record<StageModelRefusalCode | "NO_MODEL", string> = {
  MODEL_NOT_VERIFIED: "The model set for this step cannot be called on this computer now: its provider has no sign-in here, or it has no price while a run limit is held.",
  MODEL_STALE: "The model set for this step could not be checked just now.",
  MODEL_FORBIDDEN: "The model set for this step is not allowed.",
  MODEL_NOT_ALLOWED_IN_PROJECT: "The model set for this step is not allowed in this project.",
  STAGE_LOCKED: "This step's model is locked.",
  DIFFERENT_FROM_UNSATISFIABLE: "This step is set to use a different model or company than the step it checks, and no other model that can be called here fits.",
  LOCK_UNSATISFIABLE: "This step's locked model cannot be called here.",
  NO_VERIFIED_CANDIDATE: "No model can be called on this computer for this step: set a model key, or give the models you use a price.",
  POLICY_STALE: "The model setting changed; reload and try again.",
  DRAFT_STALE: "The model setting changed; reload and try again.",
  NEEDS_CONFIRMATION: "This change needs a confirmation that this install cannot give.",
  NO_MODEL: "No model can be called on this computer: set ANTHROPIC_API_KEY, OPENAI_API_KEY or OPENROUTER_API_KEY, or add a model provider.",
};

export function createModelSelection(deps: ModelSelectionDependencies): ModelSelectionService {
  const orgId = deps.companyId;
  const ratings = deps.ratings;
  const wordsFor = (code: StageModelRefusalCode | "NO_MODEL"): string => deps.words?.refusals?.[code] ?? WORDS[code];
  /** Whether a cap can be held to this model: it has a price in DOLLARS (the budget is in dollars, so a price in another currency is no price to it: the proxy would refuse every call). */
  const pricedInDollars = (model: ModelIdentifier): boolean => usdPerMillion(deps.prices.findCap(model)) !== undefined;

  /** Everything one choice reads, taken once so the steps of one answer agree with each other. */
  /**
   * `wide`: also ask the install which models it could serve across ALL its providers (the page and the state read do, to offer them). Without it only the
   * providers the setting and the install's own model name are asked for a credential: a provider that is installed but not chosen is never asked (an AWS role is not resolved for a task that does not use it).
   * `named`: a model a person named for this one task; it is in the pool, so it is checked like any model a setting names.
   */
  async function context(wide: boolean, named?: ModelIdentifier): Promise<{ policy: ModelSelectionPolicy; unusable: ReadonlySet<string>; install: ModelIdentifier | undefined; servable: ModelIdentifier[]; candidates: VerifiedStageCandidate[]; capApplies: boolean }> {
    const policy = await readModelSelectionPolicy(deps.store, orgId);
    // A rule that a step differ from the step it checks needs other models to draw from.
    const reach = wide || Object.values(policy.stepOverrides).some((override) => override?.differentFrom !== undefined);
    const [unusable, install, servable] = await Promise.all([deps.usable.unusable(), deps.seams.installModel(), reach ? deps.seams.servable().catch(() => [] as ModelIdentifier[]) : Promise.resolve([] as ModelIdentifier[])]);
    const capApplies = deps.capApplies();
    // The pool: the models the setting names, the install's own, and (within the pool's limit) the models the install could serve, the gateway's strongest first, so a page can offer them.
    const pool = new Map<string, ModelIdentifier>();
    const add = (model: ModelIdentifier | undefined): void => { if (model !== undefined) pool.set(`${model.provider}\0${model.modelId}`, { provider: model.provider, modelId: model.modelId }); };
    for (const override of Object.values(policy.stepOverrides)) { add(override?.model); add(override?.fallbackModel); }
    add(policy.setup?.slots?.strong); add(policy.setup?.slots?.fast);
    add(install);
    add(named);
    const have = new Set([...pool.values()].map(poolKey));
    const place = (model: ModelIdentifier): number => strengthOrderFor(model) ?? Number.MAX_SAFE_INTEGER;
    const extras = [...servable].filter((model) => !have.has(poolKey(model))).sort((a, b) => place(a) - place(b) || poolKey(a).localeCompare(poolKey(b))).slice(0, Math.max(0, STAGE_POOL_MAX - pool.size));
    for (const extra of extras) add(extra);
    if (pool.size > STAGE_POOL_MAX) throw new PolicyUnreadable();
    const candidates: VerifiedStageCandidate[] = [];
    // A company with a saved setup runs under its "Use AI from" choice (the one derivation the Preview and the Save read too): a model of a source or an AI company the choice does not use is not a candidate, and nothing stands in for it.
    const use = effectiveModelRules(policy.rules, policy.setup);
    for (const model of pool.values()) {
      const callable = await deps.seams.canServe(model).catch(() => false);
      // Where a cap applies, a model with no price cannot be held to it: it is not a candidate (the proxy would refuse every call to it).
      const enabled = callable && (!capApplies || pricedInDollars(model)) && (!use.fromSources || turnedOffBy(use, model) === undefined);
      candidates.push({
        model, sourceId: "rovara", enabled, inEffectiveOrder: true,
        evidence: { orgId, sourcesRevision: 0, kind: "rovara_catalog" },
        ...(unusable.has(canonicalModelName(model)) ? { accountCannotUse: true as const } : {}),
      });
    }
    return { policy, unusable, install, servable, candidates, capApplies };
  }

  type Context = Awaited<ReturnType<typeof context>>;

  /** The words for a refusal. Where a limit is held and a model that could be called has no price, they name it: that is the one thing the owner can fix at once. */
  function refusalWords(code: StageModelRefusalCode, ctx: Context, via?: { kind: "setup"; setup: ModelSetup; slot: SetupSlot } | { kind: "step_up"; setup: ModelSetup }): string {
    // A model of the company's setup that cannot be called now: say which slot and where to change it. Rovara never swaps it by itself (a company that chose one provider stays on it).
    if (via !== undefined && (code === "MODEL_NOT_VERIFIED" || code === "LOCK_UNSATISFIABLE" || code === "NO_VERIFIED_CANDIDATE")) {
      const slot: SetupSlot = via.kind === "setup" ? via.slot : "strong";
      const model = via.setup.slots?.[slot];
      return `${SLOT_NAME[slot]} model of your model setup${model === undefined ? "" : `, ${modelDisplayName(model.modelId)},`} cannot be used now. Choose another model for it in your model setup.`;
    }
    if (deps.words?.refusals?.[code] !== undefined) return deps.words.refusals[code];
    const unpriced = ctx.capApplies && (code === "NO_VERIFIED_CANDIDATE" || code === "MODEL_NOT_VERIFIED") ? ctx.candidates.find((entry) => !pricedInDollars(entry.model)) : undefined;
    return unpriced === undefined ? WORDS[code] : `${label(unpriced.model)} has no price, and a run limit is held, so it cannot be used: add its price to its model provider, or set ROVARA_RUN_LIMIT=0 to run without a limit.`;
  }

  const settingOf = (policy: ModelSelectionPolicy, stage: StageId): StepOverrides[StageId] => policy.stepOverrides[stage];
  /** What a view shows of a stored setting: the owner's choice without the lock flag (an install of one owner holds no locks). */
  const choiceOf = (setting: StepOverrides[StageId]): StageModelChoice | null => {
    if (setting === undefined) return null;
    const { locked: _locked, ...choice } = setting;
    void _locked;
    return choice;
  };

  async function routed(model: ModelIdentifier, found: Omit<StepModel, "route" | "model">): Promise<StepChoice> {
    const route = await deps.seams.route(model);
    if (route === undefined) return { ok: false, code: "MODEL_NOT_VERIFIED", words: wordsFor("MODEL_NOT_VERIFIED") };
    return { ok: true, step: { ...found, model, route } };
  }

  /** A model known to cost more than another (both priced); an unpriced one is never called dearer. */
  const dearerThan = (a: ModelIdentifier, b: ModelIdentifier): boolean => {
    const x = viewOfPrice(a), y = viewOfPrice(b);
    return x !== undefined && y !== undefined && x.input + x.output > y.input + y.output;
  };

  type Tries = { denied?: readonly ModelIdentifier[] | undefined; change?: TaskModelChange | undefined; facts?: (() => Promise<StepUpFacts>) | undefined };
  const noModel = (code: "NO_MODEL" | "NO_VERIFIED_CANDIDATE" | "MODEL_NOT_VERIFIED"): StepChoice => ({ ok: false, code, words: wordsFor(code) });

  /** The model a checking step is told it checks: the step it checks, chosen as it would run now, else the install's own model. */
  async function checkedModel(ctx: Context, stage: StageId, reference: ModelIdentifier | undefined, depth: number, change: TaskModelChange | undefined, facts: Tries["facts"]): Promise<ModelIdentifier | undefined> {
    if (!CHECKING.has(stage) || reference !== undefined || depth !== 0) return reference;
    // The step it checks is chosen as it would run for this task, step-up included (a checking step must never land on the model a stepped-up build ran on).
    const checked = await choose(ctx, STAGE_REFERENCE[stage as keyof typeof STAGE_REFERENCE], undefined, 1, { change, facts });
    return checked.ok ? checked.step.model : ctx.install;
  }

  /** What a laptop always did: the install's one model, and a checking step says it is the same one as the step it checks. */
  function installOnly(ctx: Context, denied: readonly ModelIdentifier[], referenceModel: ModelIdentifier | undefined): Promise<StepChoice> {
    if (ctx.install === undefined) return Promise.resolve(noModel("NO_MODEL"));
    const candidate = ctx.candidates.find((entry) => same(entry.model, ctx.install!));
    // The install's one model already failed this step for this account: there is no other model to try.
    if (candidate !== undefined && denied.some((model) => same(model, candidate.model))) return Promise.resolve(noModel("NO_VERIFIED_CANDIDATE"));
    if (candidate === undefined || !candidate.enabled) return Promise.resolve(noModel("MODEL_NOT_VERIFIED"));
    return routed(candidate.model, { thinkingLevel: null, reason: "INSTALL_MODEL", sameModelAsChecked: referenceModel !== undefined && same(candidate.model, referenceModel) });
  }

  /** The task's facts a step-up reads, once per choice; a read that fails is no facts (never a reason to spend more). */
  async function factsOf(tries: Tries): Promise<StepUpFacts> {
    if (tries.facts === undefined) return NO_STEP_UP_FACTS;
    return tries.facts().catch(() => NO_STEP_UP_FACTS);
  }

  /** How a model came to be a step's: the company's pin (the default), a slot of its setup, or a step-up of one step to its Strong model. */
  type Via = { kind: "setup"; setup: ModelSetup; slot: SetupSlot; highRisk: boolean } | { kind: "step_up"; setup: ModelSetup; trigger: StepUpTrigger };

  /** Why a person's change for one task cannot run: a maker the company does not allow (as a Save of that pin is refused), or a model its sources do not offer. Undefined: it can. */
  async function refuseTaskChange(ctx: Context, change: TaskModelChange): Promise<StepChoice | undefined> {
    const off = turnedOffBy(effectiveModelRules(ctx.policy.rules, ctx.policy.setup), change.model);
    if (off !== undefined) return { ok: false, code: "maker_not_allowed", words: off === "maker" ? TASK_CHANGE_MAKER_NOT_ALLOWED : TASK_CHANGE_SOURCE_OFF };
    if (await deps.seams.canServe(change.model).catch(() => false)) return undefined;
    // The list could not be read: it may well be offered, so the step says it could not be checked (never "not offered").
    if ((await whyNotCallable(deps.seams)) === "list_unreadable") return { ok: false, code: "MODEL_STALE", words: wordsFor("MODEL_STALE"), retry: true };
    return { ok: false, code: "model_not_offered", words: TASK_CHANGE_NOT_OFFERED };
  }

  /**
   * The setup a step may move under to the company's Strong model on evidence, or undefined when it may not: the company has a setup with two models and step-up on; nobody changed the step for this task and it is not locked; it is not on Strong already.
   * In Customize a step moves only when it is unpinned or pinned to the Fast slot's model: a model a person chose for the step is never replaced, and one dearer than Strong is never moved down. A checking step is never moved
   * onto the model of the step it checks.
   */
  function stepUpSetup(input: { setup: ModelSetup | undefined; setting: StepOverrides[StageId]; change: TaskModelChange | undefined; effective: StepOverrides[StageId]; checking: boolean; referenceModel: ModelIdentifier | undefined }): (ModelSetup & { slots: SetupSlots }) | undefined {
    const { setup, setting, change, effective, checking, referenceModel } = input;
    if (change !== undefined || setting?.locked === true || setup?.slots === undefined || !setup.stepUp) return undefined;
    const { strong, fast } = setup.slots;
    const model = effective?.model;
    if (model !== undefined && same(model, strong)) return undefined;
    if (setup.pattern === "customize" && model !== undefined && !(same(model, fast) && !dearerThan(model, strong))) return undefined;
    if (checking && referenceModel !== undefined && same(referenceModel, strong)) return undefined;
    return { ...setup, slots: setup.slots };
  }

  async function choose(ctx: Context, stage: StageId, reference?: ModelIdentifier, depth = 0, tries: Tries = {}): Promise<StepChoice> {
    const denied = tries.denied ?? [];
    const setting = settingOf(ctx.policy, stage);
    const checking = CHECKING.has(stage);
    // A person's change for this task names the model of one job: it stands where a company pin would (a company lock still beats it).
    const change = taskChangeFor(tries.change, stage, setting);
    // A person's change for one task never goes past the company's rules, and never names a model nobody can call: it is refused with the reason, never run and never quietly swapped.
    const refused = change === undefined ? undefined : await refuseTaskChange(ctx, change);
    if (refused !== undefined) return refused;
    // The company's setup decides a step nobody changed for this task: a pattern gives the step the model of a slot (the per-step pins wait while a pattern is chosen; Customize reads the pins).
    const setup = ctx.policy.setup;
    const patterned = change === undefined && setting?.locked !== true && setup !== undefined && setup.pattern !== "customize" && setup.slots !== undefined;
    let via: Via | undefined;
    let effective = change === undefined ? setting : { ...setting, model: change.model, thinkingLevel: null, locked: false };
    if (patterned && setup.slots !== undefined && setup.pattern !== "customize") {
      const highRisk = setup.pattern === "lowest_cost" && stage === "security_review" ? (await factsOf(tries)).highRisk : false;
      const slot = patternSlot(setup.pattern, stage, { highRisk });
      via = { kind: "setup", setup, slot, highRisk };
      effective = { model: setup.slots[slot], locked: false };
    }
    // Nothing set for this step and the install has no model at all (no key): there is no model to choose.
    if (ctx.install === undefined && effective?.model === undefined) return noModel("NO_MODEL");
    const referenceModel = await checkedModel(ctx, stage, reference, depth, tries.change, tries.facts);
    // One step moves to the company's Strong model on evidence (never for a job a person changed for this task by hand (that job only; the task's other jobs can still move), never for a locked step, never because of money).
    const mover = stepUpSetup({ setup, setting, change, effective, checking, referenceModel });
    if (mover !== undefined) {
      const trigger = stepUpFor(stage, await factsOf(tries));
      if (trigger !== undefined) {
        const moved = await resolvedStep(ctx, { stage, setting: { model: mover.slots.strong, locked: false }, referenceModel, denied, change: undefined, via: { kind: "step_up", setup: mover, trigger } });
        // The Strong model cannot be called now: the step stays where it was (the company's own source is never left for it).
        if (moved.ok) return moved;
      }
    }
    // A checking step nobody set, on an install that keeps one model for everything: the install's model.
    if (checking && effective?.model === undefined && effective?.differentFrom === undefined) return installOnly(ctx, denied, referenceModel);
    return resolvedStep(ctx, { stage, setting: effective, referenceModel, denied, change, via });
  }

  /** What somebody SET (a lock, a project's choice, a company pin, a slot of the company's setup, a person's change for this task) and the rules on them, by the resolver; the model is recorded with who or what set it. */
  async function resolvedStep(ctx: Context, own: { stage: StageId; setting: StepOverrides[StageId]; referenceModel: ModelIdentifier | undefined; denied: readonly ModelIdentifier[]; change: TaskModelChange | undefined; via?: Via | undefined }): Promise<StepChoice> {
    const { stage, setting, referenceModel, denied } = own;
    const input: StageModelInput = {
      orgId, stage, sourcesRevision: 0, candidates: ctx.candidates, forbidden: [],
      ...(setting?.locked === true ? { companyLock: setting } : setting === undefined ? {} : { companyDefault: setting }),
      ...(ctx.install === undefined ? {} : { builtinDefault: ctx.install }),
      ...(referenceModel === undefined ? {} : { referenceModel }),
      // Where nothing else than the reference's own model is left, the step runs on it and says so.
      allowLegacyDefaultFallback: true,
      ...(denied.length === 0 ? {} : { deniedModels: denied }),
    };
    const result = resolveStageModel(input);
    if (result.kind === "refusal") return { ok: false, code: result.code, words: refusalWords(result.code, ctx, own.via) };
    // A model somebody set is recorded with who set it: a step-up, a slot of the setup, a person's change for this task, else the company's pin (the pin's own words: pinned by, kept from before).
    const viaPin = result.reason === "COMPANY_DEFAULT" || result.reason === "COMPANY_LOCK";
    const via = own.via;
    const pinRecord = via?.kind === "step_up" ? stepUpRecordFor({ stage, setup: via.setup, trigger: via.trigger, chosen: result.model, source: result.sourceId })
      : via?.kind === "setup" ? setupRecordFor({ stage, setup: via.setup, slot: via.slot, chosen: result.model, source: result.sourceId, highRisk: via.highRisk })
      : own.change === undefined
        ? pinRecordFor({ stage, pin: ctx.policy.pins[stage], chosen: result.model, viaPin })
        : changeRecordFor({ stage, change: own.change, chosen: result.model, source: result.sourceId });
    return routed(result.model, {
      thinkingLevel: result.thinkingLevel, reason: result.reason, ...(result.fallback === undefined ? {} : { fallback: result.fallback }),
      sameModelAsChecked: CHECKING.has(stage) && referenceModel !== undefined && same(result.model, referenceModel), ...(pinRecord === undefined ? {} : { pick: pinRecord }),
    });
  }

  const viewOfPrice = (model: ModelIdentifier): { input: number; output: number; source: "provider" | "catalog" | "built-in" } | undefined => {
    const found = deps.prices.find(model);
    const usd = usdPerMillion(found);
    return found === undefined || usd === undefined ? undefined : { input: usd.input, output: usd.output, source: found.origin };
  };

  async function state(): Promise<ModelSelectionState> {
    const ctx = await context(true);
    const steps: ModelStepView[] = [];
    for (const stage of STAGE_IDS) {
      // A pin the migration kept from before is the install default written down, and a pin of the old engine-model setting is "the company's model": to a reader of this (older) answer neither is a setting of the step, and the step says it runs on the default.
      const kept = ctx.policy.pins[stage]?.keptFromBefore === true || ctx.policy.pins[stage]?.via === "engine-model";
      const setting = kept ? undefined : settingOf(ctx.policy, stage);
      const outcome = await choose(ctx, stage);
      const price = outcome.ok ? viewOfPrice(outcome.step.model) : undefined;
      steps.push({
        stage, setting: choiceOf(setting),
        ...(outcome.ok
          ? { effective: {
            model: outcome.step.model, displayName: modelDisplayName(outcome.step.model.modelId), thinkingLevel: outcome.step.thinkingLevel, reason: kept && outcome.step.reason === "COMPANY_DEFAULT" ? "BUILTIN_DEFAULT" : outcome.step.reason, sameModelAsChecked: outcome.step.sameModelAsChecked,
            ...(outcome.step.fallback === undefined ? {} : { fallback: outcome.step.fallback }), ...(outcome.step.pick === undefined ? {} : { pick: outcome.step.pick }), ...(price === undefined ? {} : { priceUsdPerMillion: price }),
          } }
          : { refusal: { code: viewCodeOf(outcome.code), words: outcome.words } }),
      });
    }
    const unpricedNow = new Set(ctx.candidates.filter((entry) => !pricedInDollars(entry.model)).map((entry) => poolKey(entry.model)));
    const models: ModelChoiceView[] = ctx.candidates.map((entry) => {
      const price = viewOfPrice(entry.model);
      return {
        model: entry.model, displayName: modelDisplayName(entry.model.modelId), company: modelCompany(entry.model), label: label(entry.model).slice(0, 100), priced: !unpricedNow.has(poolKey(entry.model)),
        ...(price === undefined ? {} : { priceUsdPerMillion: price }), usable: entry.accountCannotUse !== true,
      };
    });
    const hasPersonPins = Object.values(personPins(ctx.policy.pins)).some((pin) => pin !== undefined);
    return { version: 1, revision: ctx.policy.revision, reviewDefault: "install-model", runLimit: { enforced: ctx.capApplies }, install: ctx.install ?? null, steps, setup: setupViewOf(ctx.policy.setup, hasPersonPins), models };
  }

  const refuse = (code: ChangeFailure, words: string): ChangeRefused => ({ ok: false, code, words });
  const STALE = "The model setting changed since this page was drawn. Reload it and try again.";
  /** The pins a person made: a pin the migration kept from before is the install default written down, not a setting anyone chose, so it counts as nothing set where a change is judged. */
  const personPins = (pins: ModelPins): ModelPins => Object.fromEntries(Object.entries(pins).filter(([, pin]) => pin?.keptFromBefore !== true));
  const samePin = (a: ModelPin | undefined, b: ModelPin | undefined): boolean => (a === undefined || b === undefined ? a === b : sameChoice(a, b) && JSON.stringify(a.accept) === JSON.stringify(b.accept));

  /** The approval request a less-safe change is asked under, bound to exactly this change (the stages and the setting they get, and the rules). */
  function approvalRequest(next: StepOverrides, rules: ModelRules, setup: ModelSetup | undefined, revision: number, owner: Principal): ApprovalRequest {
    const digest = createHash("sha256").update(JSON.stringify(setup === undefined ? ["model-selection", revision, next, rules] : ["model-selection", revision, next, rules, setup.pattern, setup.slots, setup.stepUp, setup.replaced])).digest("hex");
    return { companyId: orgId, requestId: `model-selection:${digest.slice(0, 32)}`, kind: "setting", subject: { type: "model-selection", id: "company" }, revision, artifactDigest: digest, requestedBy: owner, risk: "high" };
  }

  /** The jobs that run today through the install default, found by the choice function with nothing changed: what the migration keeps. A job with a saved setting, a rule or a fallback is not one; a check on the very model of the step it checks is a rule. */
  async function migrationFacts(ctx: Context): Promise<MigrationFacts> {
    const installDefault: MigrationFacts["installDefault"] = {};
    for (const stage of STAGE_IDS) {
      if (ctx.policy.pins[stage] !== undefined) continue;
      const found = await choose(ctx, stage);
      if (!found.ok || found.step.fallback !== undefined || !KEPT_REASONS.has(found.step.reason)) continue;
      if (CHECKING.has(stage) && found.step.sameModelAsChecked) continue;
      installDefault[stage] = found.step.model;
    }
    // Not known is never a yes to Rovara's AI: a seam that fails reads as "unknown", and the migration starts the company on "never".
    const onOwnKey = await (deps.seams.onOwnKey?.() ?? Promise.resolve(false)).catch((): "unknown" => "unknown");
    return { installDefault, onOwnKey };
  }

  /** A pin the person's draft names: the pin it already was when nothing about the choice changed, else a new one made by this person now. An accept is an owner's, for a checker the ratings put below the bar. */
  function pinFrom(stage: StageId, input: ModelPinInput, prior: ModelPin | undefined, owner: Principal, at: string): ModelPin | ChangeRefused {
    const { accept, ...choice } = input;
    const candidate: ModelPin = { ...choice, source: prior?.source ?? DEFAULT_PIN_SOURCE, by: owner.personId, at };
    const kept = prior !== undefined && sameChoice(prior, candidate) ? prior : candidate;
    if (accept === undefined) return kept;
    if (!owner.roles.includes("owner")) return refuse("accept_needs_owner", "Only an owner can let a model that is not rated for a job block in it.");
    if (kept.model === undefined || !CHECKING.has(stage) || !belowTheBar(ratings, kept.model, stage as CheckingJob)) return refuse("invalid", "An accept is for a checking job's model that Rovara has not rated for it.");
    if (kept === prior && kept.accept !== undefined) return kept;
    return { ...kept, accept: { by: owner.personId, at, wordsVersion: ACCEPT_WORDS_VERSION } };
  }

  /** Everything one change is checked against and says, made once so `preview` and `save` agree word for word. */
  interface Planned {
    ctx: Context; at: string; migrated: boolean; legacyEngine: ModelSelectionPolicy["legacyEngine"];
    base: RecordView; next: RecordView; nextOverrides: StepOverrides; changes: ModelPolicyChange[]; personChanges: number; lessSafe: Set<string>;
    /** The first slot of the setup this change leaves on a model the "Use AI from" choice turns off: a Preview shows it, a Save refuses it. */
    offSlot?: ReturnType<typeof offSlotOf>;
  }
  /** A change, MERGED onto the current record: no `rules` keeps them; a job not named keeps its pin as it is (a pin kept from before stays kept); a job named `null` is "Let Rovara pick" (its pin goes). */
  type Draft = { rules?: ModelRules | undefined; pins: Partial<Record<StageId, ModelPinInput | null>>; setup?: ModelSetupInput | undefined };

  /** The record as the first write would make it: the migration of 2.4 when the row is not version 2 yet (what a company saved is already a pin; the install-default jobs are kept; an own-key or unknown company
   * starts on "never"), else the stored record as it is. Reads only. */
  async function migratedBase(ctx: Context, at: string): Promise<RecordView> {
    const policy = ctx.policy;
    const migration = migrateRecord(policy, policy.stored === "v2" ? { installDefault: {}, onOwnKey: false } : await migrationFacts(ctx), at);
    return { rules: migration.rules, pins: migration.pins, ...(policy.setup === undefined ? {} : { setup: policy.setup }) };
  }

  /** The draft's pins merged onto the current ones. A job not named keeps its pin exactly as it is (who made it, when, kept from before, an accept); only an explicit null clears it. */
  function mergedPins(drafted: Draft, base: RecordView, owner: Principal, at: string): ModelPins | ChangeRefused {
    const pins: ModelPins = {};
    for (const stage of STAGE_IDS) {
      const input = drafted.pins[stage];
      const made = input === undefined ? base.pins[stage] : input === null ? undefined : pinFrom(stage, input, base.pins[stage], owner, at);
      if (made !== undefined && "ok" in made) return made;
      if (made !== undefined) pins[stage] = made;
    }
    return pins;
  }

  /** The setup a draft names, made by this person now: the one already saved when nothing about it changed (who and when kept), else a new one. Its two models are checked like any model a setting names. */
  async function setupFrom(input: ModelSetupInput | undefined, prior: ModelSetup | undefined, rules: ModelRules, ctx: Context, owner: Principal, at: string): Promise<ModelSetup | undefined | ChangeRefused> {
    if (input === undefined) return prior;
    const candidate: ModelSetup = {
      pattern: input.pattern, stepUp: input.stepUp ?? prior?.stepUp ?? true, by: owner.personId, at,
      ...(input.slots === undefined ? {} : { slots: input.slots }), ...(input.replaced === undefined ? {} : { replaced: input.replaced }),
    };
    const unchanged = prior !== undefined && JSON.stringify([prior.pattern, prior.slots, prior.stepUp, prior.replaced]) === JSON.stringify([candidate.pattern, candidate.slots, candidate.stepUp, candidate.replaced]);
    if (unchanged) return prior;
    for (const model of [candidate.slots?.strong, candidate.slots?.fast]) {
      if (model === undefined) continue;
      const callable = await deps.seams.canServe(model).catch(() => false);
      if (!callable || (ctx.capApplies && !pricedInDollars(model))) return await unavailable(deps, ctx, model, callable);
      const off = turnedOffBy(effectiveModelRules(rules, candidate), model);
      if (off !== undefined) return refuse("maker_not_allowed", turnedOffWords(model, off));
    }
    return candidate;
  }

  async function plan(owner: Principal, expectedRevision: number, edit: (base: RecordView) => Draft | ChangeRefused): Promise<{ ok: true; planned: Planned } | ChangeRefused> {
    let ctx: Context;
    try { ctx = await context(true); } catch { return refuse("settings_unreadable", "The model setting could not be read, so it was not changed."); }
    const policy = ctx.policy;
    if (expectedRevision !== policy.revision) return refuse("stale", STALE);
    const at = new Date(deps.now()).toISOString();
    const stored: RecordView = { rules: policy.rules, pins: policy.pins };
    const base = await migratedBase(ctx, at);
    const drafted = edit(base);
    if ("ok" in drafted) return drafted;
    const pins = mergedPins(drafted, base, owner, at);
    if ("ok" in pins) return pins;
    const rulesNext = drafted.rules ?? base.rules;
    // The "Use AI from" list a Save writes is one the choice can hold (known sources, each once, in order); a list that did not change is let through.
    if (!sourcesSaveable(rulesNext.sources, base.rules.sources)) return refuse("invalid", USE_AI_FROM_INVALID);
    const setupNext = await setupFrom(drafted.setup, base.setup, rulesNext, ctx, owner, at);
    if (setupNext !== undefined && "ok" in setupNext) return setupNext;
    const next: RecordView = { rules: rulesNext, pins, ...(setupNext === undefined ? {} : { setup: setupNext }) };
    // A setup is never SAVED standing on a model the "Use AI from" choice turns off (the choice and the two models change together, or the Save says which model to change). A Preview of such a draft is answered, with the
    // slot marked and the proposal that replaces it (the page's "Was X"), so a person can see what to change.
    const offSlot = drafted.setup !== undefined || drafted.rules !== undefined ? offSlotOf(next.rules, next.setup) : undefined;
    const changed = new Set(STAGE_IDS.filter((stage) => !samePin(base.pins[stage], pins[stage])));
    for (const stage of STAGE_IDS) {
      const pin = pins[stage];
      if (!changed.has(stage) || pin === undefined) continue;
      for (const model of [pin.model, pin.fallbackModel].filter((entry): entry is ModelIdentifier => entry !== undefined)) {
        const callable = await deps.seams.canServe(model).catch(() => false);
        if (!callable || (ctx.capApplies && !pricedInDollars(model))) return await unavailable(deps, ctx, model, callable);
      }
      const off = pin.model === undefined ? undefined : turnedOffBy(effectiveModelRules(next.rules, next.setup), pin.model);
      if (pin.model !== undefined && off !== undefined) return refuse("maker_not_allowed", turnedOffWords(pin.model, off));
    }
    const checkedOverrides = StageModelOverridesSchema.safeParse(pinsToOverrides(pins));
    if (!checkedOverrides.success) return refuse("invalid", "That setting is not valid for these steps.");
    const nextOverrides: StepOverrides = checkedOverrides.data;
    // A checking step set to the same model as the step it checks is a normal choice, not a refusal (owner decision D14, 2026-12-07): the check runs in a separate session, the task and the pull request say "same model",
    // and the page shows a caution beside the step. Nothing about it is judged here, and no guessed rating decides a Save: the Save asks for approval only where data goes to a new AI company (below).
    const lessSafe = new Set(classifyStageChoiceChange({ kind: "company", before: pinsToOverrides(personPins(base.pins)), after: nextOverrides }, ratings, { judgeModelQuality: false }));
    // The rules as the steps run under them (the one derivation of the "Use AI from" choice): what is less safe, and what is told, is judged on those, so the Preview, the Save and the resolver agree.
    const [useBefore, useAfter] = [effectiveModelRules(base.rules, base.setup), effectiveModelRules(next.rules, next.setup)];
    for (const found of setupLessSafe(base.setup, next.setup, modelsInUse(base.pins, ctx.install))) lessSafe.add(found);
    for (const found of [...ruleLessSafe(useBefore.rules, useAfter.rules), ...sourcesLessSafe(useBefore, useAfter)]) lessSafe.add(found);
    const words = { ratings, servable: ctx.servable };
    const personChanges = describeChanges({ before: { ...base, rules: useBefore.rules }, after: { ...next, rules: useAfter.rules }, ...words });
    const migrationChanges = policy.stored === "v2" ? [] : describeChanges({ before: stored, after: base, ...words });
    return { ok: true, planned: { ctx, at, migrated: policy.stored !== "v2", legacyEngine: policy.legacyEngine, base, next, nextOverrides, changes: [...migrationChanges, ...personChanges], personChanges: personChanges.length, lessSafe, ...(offSlot === undefined ? {} : { offSlot }) } };
  }

  async function commit(owner: Principal, planned: Planned): Promise<SaveResult> {
    const { ctx, base, next, nextOverrides, lessSafe, changes } = planned;
    const policy = ctx.policy;
    // Nothing the person changed: nothing is written (the migration waits for the first change).
    if (planned.personChanges === 0) return { ok: true, revision: policy.revision, lessSafe: [], changes: [] };
    if (lessSafe.size > 0) {
      // A less-safe change (a weaker model for a check, a new AI company, the same model as the step it checks, more of Rovara's AI) is made only when this install's approval rules let the owner approve their own change; rules that
      // need a different person cannot be met on a laptop, and the change is not made.
      try {
        const requirement = await deps.approvers.requirement(approvalRequest(nextOverrides, next.rules, next.setup, policy.revision, owner));
        if (requirement.minApprovers > 1 || !requirement.selfApprovalAllowed) return refuse("second_person_required", "This change needs a different person to confirm it, and this install has no second person. It was not made.");
      } catch { return refuse("approval_unavailable", "The approval rules could not be read, so the change was not made."); }
    }
    const atMs = deps.now();
    const items = [
      ...policyWrite({ orgId, seenRevision: policy.revision, rules: next.rules, pins: next.pins, setup: next.setup, by: owner.personId, at: new Date(atMs).toISOString(), legacyEngine: policy.legacyEngine }),
      ...stagedAudit({ audit: deps.audit, companyId: orgId }, {
        action: "model.policy.changed", subject: { type: "company", id: orgId.slice(0, 100) },
        details: {
          revision: policy.revision + 1, before: viewJson(base), after: viewJson(next), changes: changes.map((change) => ({ what: change.what, before: change.before, after: change.after })),
          accepts: newAccepts(base, next), migrated: planned.migrated, lessSafe: lessSafe.size,
          policyDigest: createHash("sha256").update(JSON.stringify(nextOverrides)).digest("hex"), previousDigest: createHash("sha256").update(JSON.stringify(pinsToOverrides(base.pins))).digest("hex"),
        },
      }, owner.personId, atMs),
    ];
    const committed = await deps.store.transact(items);
    if (!committed.applied) return refuse("stale", STALE);
    return { ok: true, revision: policy.revision + 1, lessSafe: [...lessSafe], changes };
  }

  const NOT_A_CHANGE = "That is not a change the model setting offers.";
  const REAUTH = (): ChangeRefused => refuse("reauth_required", deps.words?.reauth ?? "That change needs a recent sign-in. Sign in to Rovara again, then make the change within ten minutes.");
  /** A person with no say, for a preview asked by a token: it shows what a Save by someone who is not an owner would do. */
  const READER: Principal = { companyId: orgId, personId: "reader", displayName: "reader", roles: [], provider: "reader" };

  async function preview(body: unknown, as?: Principal): Promise<PreviewResult> {
    const parsed = ModelPolicyDraftSchema.safeParse(body);
    if (!parsed.success) return refuse("invalid", NOT_A_CHANGE);
    const planned = await plan(as ?? READER, parsed.data.expectedRevision, () => parsed.data);
    if (!planned.ok) return planned;
    const { ctx, base, next, changes, personChanges, lessSafe } = planned.planned;
    const revision = ctx.policy.revision;
    return { ok: true, lessSafe: [...lessSafe], preview: { revision, before: { revision, ...base }, after: { revision: revision + (personChanges === 0 ? 0 : 1), ...next }, changes } };
  }

  async function record(): Promise<RecordResult> {
    let ctx: Context;
    try { ctx = await context(true); } catch { return refuse("settings_unreadable", "The model setting could not be read just now."); }
    const base = await migratedBase(ctx, new Date(deps.now()).toISOString());
    return { ok: true, current: { revision: ctx.policy.revision, rules: base.rules, pins: base.pins, ...(base.setup === undefined ? {} : { setup: base.setup }), migratesOnSave: ctx.policy.stored !== "v2" } };
  }

  async function save(owner: Principal, body: unknown, ctxIn: { fresh: boolean }): Promise<SaveResult> {
    const parsed = ModelPolicyDraftSchema.safeParse(body);
    if (!parsed.success) return refuse("invalid", NOT_A_CHANGE);
    // Every change is the owner's own act in a page session opened within ten minutes, never a token's.
    if (!ctxIn.fresh) return REAUTH();
    const planned = await plan(owner, parsed.data.expectedRevision, () => parsed.data);
    if (!planned.ok) return planned;
    const off = planned.planned.offSlot;
    if (off !== undefined) return refuse("maker_not_allowed", `The ${off.slot === "strong" ? "Strong" : "Fast"} model of the setup: ${turnedOffWords(off.model, off.off)}`);
    return commit(owner, planned.planned);
  }

  /** The old one-step change (`set` or `clear` of a step), as an edit of the company record. DEPRECATED with its callers (the prod web card and the CLI); see the Cloud follow-up. */
  async function apply(owner: Principal, rawBody: unknown, ctxIn: { fresh: boolean }): Promise<ChangeResult> {
    const parsed = ModelSelectionBodySchema.safeParse(rawBody);
    if (!parsed.success) return refuse("invalid", NOT_A_CHANGE);
    const body = parsed.data;
    if (!ctxIn.fresh) return REAUTH();
    // A choice that sets nothing is not a setting: clearing a step is its own action.
    if (body.action === "set" && Object.values(body.choice).every((value) => value === undefined)) return refuse("invalid", "Choose a model, a thinking level, a backup or a rule for the step; to go back to the default, clear it.");
    const planned = await plan(owner, body.expectedRevision, () => {
      // A group of steps shares one setting (the plan and understand steps): the change is made to the whole group. Every other job keeps its pin (the draft is a merge).
      const pins: Draft["pins"] = {};
      for (const member of groupOf(body.stage)) pins[member] = body.action === "clear" ? null : { ...body.choice };
      return { pins };
    });
    if (!planned.ok) return planned;
    const saved = await commit(owner, planned.planned);
    return saved.ok ? { ok: true, revision: saved.revision, lessSafe: saved.lessSafe } : saved;
  }
  return {
    async offers(model) {
      try {
        const policy = await readModelSelectionPolicy(deps.store, orgId);
        if (turnedOffBy(effectiveModelRules(policy.rules, policy.setup), model) !== undefined) return false;
        return await deps.seams.canServe(model);
      } catch {
        return false;
      }
    },
    async choose(input) {
      let ctx: Context;
      try { ctx = await context(false, input.change?.model); } catch { return { ok: false, code: "MODEL_STALE", words: wordsFor("MODEL_STALE") }; }
      // The facts are read once for this choice, though the step it checks is chosen with them too.
      const read = input.stepUpFacts;
      let held: Promise<StepUpFacts> | undefined;
      return choose(ctx, input.stage, input.reference, 0, { denied: input.denied, change: input.change, facts: read === undefined ? undefined : () => (held ??= read()) });
    },
    state,
    apply,
    preview,
    record,
    save,
    priceOf: (model) => deps.prices.find(model),
  };
}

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
  ACCEPT_WORDS_VERSION, ModelPolicyDraftSchema, ModelSelectionBodySchema, STAGE_EDIT_GROUPS, STAGE_IDS, STAGE_REFERENCE, StageModelOverridesSchema, canonicalModelName, modelCompany, modelDisplayName, sameModelOrUnrecognised, strengthOrderFor,
  type ModelPick, type TaskModelChange,
  type ApprovalRequest, type Approvers, type AuditSink, type InvocationModelRoute, type ModelChoiceView, type ModelFallback, type ModelIdentifier, type ModelPin, type ModelPinInput, type ModelPins, type ModelPolicyChange,
  type ModelPolicyCurrent, type ModelPolicyPreview, type ModelRules, type ModelSelectionState, type ModelStepView, type OrgId, type Principal, type StageId, type StageModelChoice, type StageModelRefusalCode, type DocumentStore, type ThinkingLevel,
} from "@agentx/contracts";
import { usdPerMillion, type ModelPrices } from "../cost/price-table.js";
import { stagedAudit } from "../second-review/mode.js";
import { classifyStageChoiceChange, weakerChecker } from "./classify.js";
import { migrateRecord, type MigrationFacts } from "./migration.js";
import { DEFAULT_PIN_SOURCE, PolicyUnreadable, pinsToOverrides, policyWrite, readModelSelectionPolicy, type ModelSelectionPolicy, type StepOverrides } from "./policy-store.js";
import { newAccepts, viewJson } from "./policy-audit.js";
import { describeChanges, ruleLessSafe, sameChoice, type RecordView } from "./policy-words.js";
import { belowTheBar, type CheckingJob, type ModelRatingsReader } from "./ratings.js";
import { changeRecordFor, pinRecordFor, taskChangeFor } from "./pick-record.js";
import { resolveStageModel, type StageDecisionReason, type StageModelInput, type VerifiedStageCandidate } from "./resolver.js";
import type { UsableModels } from "./usable-models.js";

/** The most models the pool of a choice holds (the models a setting names, the install's own, and the strongest the install could serve). */
export const STAGE_POOL_MAX = 23;
const poolKey = (model: ModelIdentifier): string => canonicalModelName(model);
/** The wire's word for how a step nobody pinned is decided: `install-model` (the install's one model). `different-company` is the word of a rule that no longer exists (owner decision 2026-12-07); the wire keeps it so older readers parse it. */
export type ReviewDefault = "install-model" | "different-company";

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
  /** What the step runs on and why, when a person set it (a pin, kept from before, or a change for this task). Absent: nobody set it (the install's one model ran it). */
  pick?: ModelPick | undefined;
}

/** Why a person's change for one task is refused: the model is of an AI company the company does not allow, or is not offered to the company. */
export type TaskChangeRefusalCode = "maker_not_allowed" | "model_not_offered";
/** `retry`: the refusal is only that a person's change for the task could not be checked just now (waiting may mend it); every other refusal is final for the step. */
export type StepChoice = { ok: true; step: StepModel } | { ok: false; code: StageModelRefusalCode | "NO_MODEL" | TaskChangeRefusalCode; words: string; retry?: true };

export type ChangeFailure = "reauth_required" | "stale" | "invalid" | "model_unavailable" | "same_model" | "second_person_required" | "approval_unavailable" | "settings_unreadable" | "accept_needs_owner" | "maker_not_allowed";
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
  }): Promise<StepChoice>;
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
const CHECKING_STAGES = ["plan_check", "code_review", "security_review"] as const;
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
    add(install);
    add(named);
    const have = new Set([...pool.values()].map(poolKey));
    const place = (model: ModelIdentifier): number => strengthOrderFor(model) ?? Number.MAX_SAFE_INTEGER;
    const extras = [...servable].filter((model) => !have.has(poolKey(model))).sort((a, b) => place(a) - place(b) || poolKey(a).localeCompare(poolKey(b))).slice(0, Math.max(0, STAGE_POOL_MAX - pool.size));
    for (const extra of extras) add(extra);
    if (pool.size > STAGE_POOL_MAX) throw new PolicyUnreadable();
    const candidates: VerifiedStageCandidate[] = [];
    for (const model of pool.values()) {
      const callable = await deps.seams.canServe(model).catch(() => false);
      // Where a cap applies, a model with no price cannot be held to it: it is not a candidate (the proxy would refuse every call to it).
      const enabled = callable && (!capApplies || pricedInDollars(model));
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
  function refusalWords(code: StageModelRefusalCode, ctx: Context): string {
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

  type Tries = { denied?: readonly ModelIdentifier[] | undefined; change?: TaskModelChange | undefined };
  const noModel = (code: "NO_MODEL" | "NO_VERIFIED_CANDIDATE" | "MODEL_NOT_VERIFIED"): StepChoice => ({ ok: false, code, words: wordsFor(code) });

  /** The model a checking step is told it checks: the step it checks, chosen as it would run now, else the install's own model. */
  async function checkedModel(ctx: Context, stage: StageId, reference: ModelIdentifier | undefined, depth: number, change: TaskModelChange | undefined): Promise<ModelIdentifier | undefined> {
    if (!CHECKING.has(stage) || reference !== undefined || depth !== 0) return reference;
    const checked = await choose(ctx, STAGE_REFERENCE[stage as keyof typeof STAGE_REFERENCE], undefined, 1, { change });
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

  /** Why a person's change for one task cannot run: a maker the company does not allow (as a Save of that pin is refused), or a model its sources do not offer. Undefined: it can. */
  async function refuseTaskChange(ctx: Context, change: TaskModelChange): Promise<StepChoice | undefined> {
    if (ctx.policy.rules.makersAllowed !== "all" && !ctx.policy.rules.makersAllowed.includes(modelCompany(change.model))) return { ok: false, code: "maker_not_allowed", words: TASK_CHANGE_MAKER_NOT_ALLOWED };
    if (await deps.seams.canServe(change.model).catch(() => false)) return undefined;
    // The list could not be read: it may well be offered, so the step says it could not be checked (never "not offered").
    if ((await whyNotCallable(deps.seams)) === "list_unreadable") return { ok: false, code: "MODEL_STALE", words: wordsFor("MODEL_STALE"), retry: true };
    return { ok: false, code: "model_not_offered", words: TASK_CHANGE_NOT_OFFERED };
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
    const effective = change === undefined ? setting : { ...setting, model: change.model, thinkingLevel: null, locked: false };
    // Nothing set for this step and the install has no model at all (no key): there is no model to choose.
    if (ctx.install === undefined && effective?.model === undefined) return noModel("NO_MODEL");
    const referenceModel = await checkedModel(ctx, stage, reference, depth, tries.change);
    // A checking step nobody set, on an install that keeps one model for everything: the install's model.
    if (checking && effective?.model === undefined && effective?.differentFrom === undefined) return installOnly(ctx, denied, referenceModel);
    return resolvedStep(ctx, { stage, setting: effective, referenceModel, denied, change });
  }

  /** What somebody SET (a lock, a project's choice, a company pin, a person's change for this task) and the rules on them, by the resolver; a pinned model is recorded as its pin. */
  async function resolvedStep(ctx: Context, own: { stage: StageId; setting: StepOverrides[StageId]; referenceModel: ModelIdentifier | undefined; denied: readonly ModelIdentifier[]; change: TaskModelChange | undefined }): Promise<StepChoice> {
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
    if (result.kind === "refusal") return { ok: false, code: result.code, words: refusalWords(result.code, ctx) };
    // A model somebody set is recorded with who set it: a person's change for this task, else the company's pin (the pin's own words: pinned by, or kept from before).
    const viaPin = result.reason === "COMPANY_DEFAULT" || result.reason === "COMPANY_LOCK";
    const pinRecord = own.change === undefined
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
    return { version: 1, revision: ctx.policy.revision, reviewDefault: "install-model", runLimit: { enforced: ctx.capApplies }, install: ctx.install ?? null, steps, models };
  }

  const refuse = (code: ChangeFailure, words: string): ChangeRefused => ({ ok: false, code, words });
  const STALE = "The model setting changed since this page was drawn. Reload it and try again.";
  const makerAllowed = (rules: ModelRules, model: ModelIdentifier): boolean => rules.makersAllowed === "all" || rules.makersAllowed.includes(modelCompany(model));
  /** The pins a person made: a pin the migration kept from before is the install default written down, not a setting anyone chose, so it counts as nothing set where a change is judged. */
  const personPins = (pins: ModelPins): ModelPins => Object.fromEntries(Object.entries(pins).filter(([, pin]) => pin?.keptFromBefore !== true));
  const samePin = (a: ModelPin | undefined, b: ModelPin | undefined): boolean => (a === undefined || b === undefined ? a === b : sameChoice(a, b) && JSON.stringify(a.accept) === JSON.stringify(b.accept));

  /** The approval request a less-safe change is asked under, bound to exactly this change (the stages and the setting they get, and the rules). */
  function approvalRequest(next: StepOverrides, rules: ModelRules, revision: number, owner: Principal): ApprovalRequest {
    const digest = createHash("sha256").update(JSON.stringify(["model-selection", revision, next, rules])).digest("hex");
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
  }
  /** A change, MERGED onto the current record: no `rules` keeps them; a job not named keeps its pin as it is (a pin kept from before stays kept); a job named `null` is "Let Rovara pick" (its pin goes). */
  type Draft = { rules?: ModelRules | undefined; pins: Partial<Record<StageId, ModelPinInput | null>> };

  /** The record as the first write would make it: the migration of 2.4 when the row is not version 2 yet (what a company saved is already a pin; the install-default jobs are kept; an own-key or unknown company
   * starts on "never"), else the stored record as it is. Reads only. */
  async function migratedBase(ctx: Context, at: string): Promise<RecordView> {
    const policy = ctx.policy;
    const migration = migrateRecord(policy, policy.stored === "v2" ? { installDefault: {}, onOwnKey: false } : await migrationFacts(ctx), at);
    return { rules: migration.rules, pins: migration.pins };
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
    const next: RecordView = { rules: drafted.rules ?? base.rules, pins };
    const changed = new Set(STAGE_IDS.filter((stage) => !samePin(base.pins[stage], pins[stage])));
    for (const stage of STAGE_IDS) {
      const pin = pins[stage];
      if (!changed.has(stage) || pin === undefined) continue;
      for (const model of [pin.model, pin.fallbackModel].filter((entry): entry is ModelIdentifier => entry !== undefined)) {
        const callable = await deps.seams.canServe(model).catch(() => false);
        if (!callable || (ctx.capApplies && !pricedInDollars(model))) return await unavailable(deps, ctx, model, callable);
      }
      if (pin.model !== undefined && !makerAllowed(next.rules, pin.model)) return refuse("maker_not_allowed", `${modelDisplayName(pin.model.modelId)} is from an AI company this company does not allow. Allow it in the rules first.`);
    }
    const checkedOverrides = StageModelOverridesSchema.safeParse(pinsToOverrides(pins));
    if (!checkedOverrides.success) return refuse("invalid", "That setting is not valid for these steps.");
    const nextOverrides: StepOverrides = checkedOverrides.data;
    // A checking step is set to a model other than the one that writes what it checks: the plan check against the plan, the reviews against the build. The step it checks is read as it would run under the new
    // setting (an unset step runs on the install's model), so a check cannot be saved that the dispatch would refuse every time.
    const nextCtx: Context = { ...ctx, policy: { ...policy, rules: next.rules, pins, stepOverrides: nextOverrides } };
    for (const stage of CHECKING_STAGES) {
      const named = [pins[stage]?.model, pins[stage]?.fallbackModel].filter((model): model is ModelIdentifier => model !== undefined);
      if (named.length === 0 || (!changed.has(stage) && !changed.has(STAGE_REFERENCE[stage]))) continue;
      const checked = await choose(nextCtx, STAGE_REFERENCE[stage], undefined, 1);
      const reference = checked.ok ? checked.step.model : pins[STAGE_REFERENCE[stage]]?.model;
      if (reference !== undefined && named.some((model) => sameModelOrUnrecognised(model, reference))) return refuse("same_model", "A checking step must use a different model than the step it checks. Choose another model.");
    }
    const lessSafe = new Set(classifyStageChoiceChange({ kind: "company", before: pinsToOverrides(personPins(base.pins)), after: nextOverrides }, ratings));
    // A weaker model for a check that had none set (it ran on whatever the default chose), which the classifier cannot see from the settings alone.
    for (const stage of CHECKING_STAGES) {
      const now = pins[stage]?.model;
      if (now === undefined || personPins(base.pins)[stage]?.model !== undefined) continue;
      const was = await choose(ctx, stage, undefined, 0);
      if (was.ok && weakerChecker(now, was.step.model, stage, ratings)) lessSafe.add(`Moves the company ${stage} default to a weaker model`);
    }
    for (const found of ruleLessSafe(base.rules, next.rules)) lessSafe.add(found);
    const words = { ratings, servable: ctx.servable };
    const personChanges = describeChanges({ before: base, after: next, ...words });
    const migrationChanges = policy.stored === "v2" ? [] : describeChanges({ before: stored, after: base, ...words });
    return { ok: true, planned: { ctx, at, migrated: policy.stored !== "v2", legacyEngine: policy.legacyEngine, base, next, nextOverrides, changes: [...migrationChanges, ...personChanges], personChanges: personChanges.length, lessSafe } };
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
        const requirement = await deps.approvers.requirement(approvalRequest(nextOverrides, next.rules, policy.revision, owner));
        if (requirement.minApprovers > 1 || !requirement.selfApprovalAllowed) return refuse("second_person_required", "This change needs a different person to confirm it, and this install has no second person. It was not made.");
      } catch { return refuse("approval_unavailable", "The approval rules could not be read, so the change was not made."); }
    }
    const atMs = deps.now();
    const items = [
      ...policyWrite({ orgId, seenRevision: policy.revision, rules: next.rules, pins: next.pins, by: owner.personId, at: new Date(atMs).toISOString(), legacyEngine: policy.legacyEngine }),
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
    return { ok: true, current: { revision: ctx.policy.revision, rules: base.rules, pins: base.pins, migratesOnSave: ctx.policy.stored !== "v2" } };
  }

  async function save(owner: Principal, body: unknown, ctxIn: { fresh: boolean }): Promise<SaveResult> {
    const parsed = ModelPolicyDraftSchema.safeParse(body);
    if (!parsed.success) return refuse("invalid", NOT_A_CHANGE);
    // Every change is the owner's own act in a page session opened within ten minutes, never a token's.
    if (!ctxIn.fresh) return REAUTH();
    const planned = await plan(owner, parsed.data.expectedRevision, () => parsed.data);
    return planned.ok ? commit(owner, planned.planned) : planned;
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
    async choose(input) {
      let ctx: Context;
      try { ctx = await context(false, input.change?.model); } catch { return { ok: false, code: "MODEL_STALE", words: wordsFor("MODEL_STALE") }; }
      return choose(ctx, input.stage, input.reference, 0, { denied: input.denied, change: input.change });
    },
    state,
    apply,
    preview,
    record,
    save,
    priceOf: (model) => deps.prices.find(model),
  };
}

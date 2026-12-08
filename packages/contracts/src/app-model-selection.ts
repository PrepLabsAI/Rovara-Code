// The model each step uses: what the local page, the CLI and the MCP tool read of the owner's per-step model setting (`GET /v1/dev/model-selection`). A strict shape for what the page sends, a forward-compatible
// reader for what a tool reads. Words, ids, counts and prices; never a model's output. The setting itself is written on the local page only (a tool with the API token reads it and cannot change it).
import { z } from "zod";
import { forwardReader } from "./forward-reader.js";
import { ModelDisplayNameSchema } from "./model-display-name.js";
import { ModelIdentifierSchema, ThinkingLevelSchema } from "./models.js";
import { StageIdSchema, ModelFallbackSchema, STAGE_MODEL_REFUSAL_CODES } from "./stage-model-shared.js";
import { StageModelChoiceSchema } from "./stage-models.js";
import { ModelPickSchema } from "./model-pick.js";
import { ModelSetupInputSchema, ModelSetupSchema, ModelSetupViewSchema } from "./model-setup.js";

const Line = z.string().min(1).max(400);

/** What decided the model a step uses (the hosted product's reasons, plus the install's own default). */
export const MODEL_STEP_REASONS = ["COMPANY_LOCK", "PROJECT_CHOICE", "COMPANY_DEFAULT", "PROJECT_SELECTION", "PROJECT_DEFAULT", "BUILTIN_DEFAULT", "PERSONAL_PLAN_DEFAULT", "RECIPE_DEFAULT", "APPROVED_SAME_MODEL", "DEFAULT_DIFFERENT_COMPANY", "INSTALL_MODEL"] as const;

export const ModelStepViewSchema = z.object({
  stage: StageIdSchema,
  /** What the owner set for this step (and, for a group of steps that share one setting, for the group); null when nothing is set. */
  setting: StageModelChoiceSchema.nullable(),
  /** The model the step would run on now. Absent when none can be chosen (`refusal` says why). */
  effective: z.object({
    model: ModelIdentifierSchema,
    /** Code API 1.31: the name people read for `model` (the id stays the key). */
    displayName: ModelDisplayNameSchema.optional(),
    thinkingLevel: ThinkingLevelSchema.nullable(),
    reason: z.enum(MODEL_STEP_REASONS),
    /** A checking step that runs on the same model as the step it checks (the install has one model, or nothing else was usable). */
    sameModelAsChecked: z.boolean(),
    /** A fallback was used: the model that was asked for was not usable (the words are Rovara's). */
    fallback: ModelFallbackSchema.optional(),
    /**
     * What the step runs on and why, when a person set it (a pin of the company, kept from before, or a change for this one task): the pick record. Additive and tolerant both ways: every older reader ignores it (the CLI reads
     * through `ModelSelectionStateReaderSchema`, the Cloud projects `effective` by the keys it knows), and a record this build cannot read reads as no pick rather than failing the whole answer.
     */
    pick: ModelPickSchema.optional().catch(undefined),
    /** The step's price per million tokens in US dollars, when it has one. */
    priceUsdPerMillion: z.object({ input: z.number().min(0), output: z.number().min(0), source: z.enum(["provider", "catalog", "built-in"]) }).strict().optional(),
  }).strict().optional(),
  refusal: z.object({ code: z.enum([...STAGE_MODEL_REFUSAL_CODES, "NO_MODEL"]), words: Line }).strict().optional(),
}).strict();
export type ModelStepView = z.infer<typeof ModelStepViewSchema>;

export const ModelChoiceViewSchema = z.object({
  model: ModelIdentifierSchema,
  /** Code API 1.31: the name people read for `model` (the provider's own, else a prettified id); `label` stays the raw `provider/id`. */
  displayName: ModelDisplayNameSchema.optional(),
  /** The maker, a fixed word (`anthropic`, `openai`, ...; `other` when unknown). */
  company: z.string().min(1).max(64),
  label: z.string().min(1).max(100),
  /** False: no price in the provider's table or the catalog. Where a run limit applies it cannot be used. */
  priced: z.boolean(),
  priceUsdPerMillion: z.object({ input: z.number().min(0), output: z.number().min(0), source: z.enum(["provider", "catalog", "built-in"]) }).strict().optional(),
  /** False: a call to it was refused lately (not enabled for the account, or not priced under a limit); a default choice leaves it out for a while. */
  usable: z.boolean(),
}).strict();
export type ModelChoiceView = z.infer<typeof ModelChoiceViewSchema>;

export const ModelSelectionStateSchema = z.object({
  version: z.literal(1),
  /** The setting's revision (0: nothing was ever set). A change must name the revision it was made against. */
  revision: z.number().int().min(0),
  /**
   * DEPRECATED (model system slice 3): no longer a setting of the company. It says what the HOST's rule is for a checking step nobody pinned (a laptop: the install's one model; the hosted product used to name a different AI company's model; that default no longer exists, owner decision 2026-12-07, so a host now says `install-model`),
   * read from the host, never saved. Kept so the prod web (v0.13.109) and the CLI keep reading the answer they read before; a later setup replaces it. Cloud follow-up: stop reading it.
   */
  reviewDefault: z.enum(["install-model", "different-company"]),
  /** Whether a run limit is held (a model with no price cannot then be used). */
  runLimit: z.object({ enforced: z.boolean() }).strict(),
  install: ModelIdentifierSchema.nullable(),
  steps: z.array(ModelStepViewSchema).max(7),
  /** The company's setup (two models and a pattern, or Customize): what the record holds, or a Customize setup standing for the company's own pins. Additive: an older reader ignores it. */
  setup: ModelSetupViewSchema.optional(),
  /** The models a step could be set to: what this install can call now, at most 23. */
  models: z.array(ModelChoiceViewSchema).max(23),
}).strict();
export type ModelSelectionState = z.infer<typeof ModelSelectionStateSchema>;
export const ModelSelectionStateReaderSchema = forwardReader(ModelSelectionStateSchema);

/** What the local page sends. The server decides whether it may apply; a refusal comes back in its own words. */
export const ModelSelectionBodySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("set"), stage: StageIdSchema, choice: StageModelChoiceSchema, expectedRevision: z.number().int().min(0) }).strict(),
  z.object({ action: z.literal("clear"), stage: StageIdSchema, expectedRevision: z.number().int().min(0) }).strict(),
]);
export type ModelSelectionBody = z.infer<typeof ModelSelectionBodySchema>;

// ---- The company record, version 2 (model system slice 3): limits, rules and pins in one row, changed by one Save ----
const Person = z.string().min(1).max(200);
const Instant = z.string().datetime();
const Revision = z.number().int().min(0);
const Name = z.string().min(1).max(64);

/** How strong the checks of a change are: a small change may get a lower-cost builder, a risky one always gets the strongest checks. */
export const MODEL_TIERS = ["small", "standard", "risky"] as const;
export const ModelTierSchema = z.enum(MODEL_TIERS);

/** The rules a company holds. `sources`/`makersAllowed` are "all" (nothing narrowed) or the names allowed; `rovaraAi: "never"` is "only our own keys". */
export const ModelRulesSchema = z.object({
  sources: z.union([z.literal("all"), z.array(Name).max(16)]),
  rovaraAi: z.enum(["fallback", "never"]),
  makersAllowed: z.union([z.literal("all"), z.array(Name).max(32)]),
  minimumTier: ModelTierSchema,
}).strict();
export type ModelRules = z.infer<typeof ModelRulesSchema>;
/** What a company that has never saved reads as: every source and maker allowed, no minimum above small, Rovara's AI as a fallback. (An own-key company starts on "never": the migration says so.) */
export const DEFAULT_MODEL_RULES: ModelRules = { sources: "all", rovaraAi: "fallback", makersAllowed: "all", minimumTier: "small" };

/** The version of the words an owner accepts when a model below the bar is allowed to block. A new wording is a new version, so an old accept is never read as a yes to new words. */
export const ACCEPT_WORDS_VERSION = 1;
export const ModelAcceptSchema = z.object({ by: Person, at: Instant, wordsVersion: z.number().int().min(1) }).strict();

/**
 * One job's pin: the model and where it runs, who pinned it and when. `keptFromBefore` is written by the migration, not by a person. `accept` is an owner's yes to a model below the bar blocking.
 * The settings an old step setting carried (thinking level, backup, "different from") travel on the pin so nothing a company set is lost.
 */
export const ModelPinSchema = StageModelChoiceSchema.extend({
  source: Name, by: Person, at: Instant,
  keptFromBefore: z.literal(true).optional(), accept: ModelAcceptSchema.optional(), locked: z.boolean().optional(),
  /** DEPRECATED: written by the old company engine-model route (or folded from its row): older readers show such a pin as "the step follows the company's model", not as a setting of the step. Goes with that route. */
  via: z.literal("engine-model").optional(),
}).strict();
export type ModelPin = z.infer<typeof ModelPinSchema>;
export const ModelPinsSchema = z.partialRecord(StageIdSchema, ModelPinSchema);
export type ModelPins = z.infer<typeof ModelPinsSchema>;

/** The company record as the broker keeps it (`ORG#<company>#SETTINGS` / `MODEL_SELECTION_POLICY`, version 2). */
export const ModelPolicyRecordSchema = z.object({ version: z.literal(2), revision: Revision, rules: ModelRulesSchema, pins: ModelPinsSchema, /** The company's setup (two models and a pattern); absent until a person saves one. Additive to version 2. */ setup: ModelSetupSchema.optional() }).strict();
export type ModelPolicyRecord = z.infer<typeof ModelPolicyRecordSchema>;

/**
 * What the Save bar sends, against the revision it was drawn from. A MERGE onto the current record: `rules` absent keeps the rules as they are; a job absent from `pins` keeps its pin as it is (a pin kept from before
 * stays kept); a job set to `null` is the explicit "Let Rovara pick" (its pin is removed). A pin that names the same choice as the current one keeps who made it; `accept: true` is an owner's accept.
 */
export const ModelPinInputSchema = StageModelChoiceSchema.extend({ accept: z.literal(true).optional() }).strict();
export type ModelPinInput = z.infer<typeof ModelPinInputSchema>;
export const ModelPolicyDraftSchema = z.object({ expectedRevision: Revision, rules: ModelRulesSchema.optional(), pins: z.partialRecord(StageIdSchema, ModelPinInputSchema.nullable()), /** The company's setup: absent keeps it as it is. Who and when are written by the server. */ setup: ModelSetupInputSchema.optional() }).strict();
export type ModelPolicyDraft = z.infer<typeof ModelPolicyDraftSchema>;

/** What a record reads as to a person: the rules and, per job, the pinned model. */
export const ModelPolicyViewSchema = z.object({ revision: Revision, rules: ModelRulesSchema, pins: ModelPinsSchema, setup: ModelSetupSchema.optional() }).strict();
export type ModelPolicyView = z.infer<typeof ModelPolicyViewSchema>;
/** `GET /v1/dev/company/model-policy`: the record as it reads now (what the page draws and drafts against). `migratesOnSave`: the stored row is not version 2 yet, so the pins kept from before and the rules shown are
 * what the first Save will write (the migration of design 2.4); nothing is written by the read. */
export const ModelPolicyCurrentSchema = ModelPolicyViewSchema.extend({ migratesOnSave: z.boolean() }).strict();
export type ModelPolicyCurrent = z.infer<typeof ModelPolicyCurrentSchema>;

/** One thing a Save changes, in fixed words: what it is, what it was, what it becomes, and what that does. The same words are shown by Preview and kept by Save. */
export const ModelPolicyChangeSchema = z.object({ what: Line, before: Line, after: Line, effects: z.array(Line).max(8) }).strict();
export type ModelPolicyChange = z.infer<typeof ModelPolicyChangeSchema>;
export const ModelPolicyPreviewSchema = z.object({ revision: Revision, before: ModelPolicyViewSchema, after: ModelPolicyViewSchema, changes: z.array(ModelPolicyChangeSchema).max(32) }).strict();
export type ModelPolicyPreview = z.infer<typeof ModelPolicyPreviewSchema>;

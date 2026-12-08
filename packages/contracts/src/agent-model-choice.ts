// Agents can pick the models Rovara's AI serves (DEC 243c, DEC 236j). Cloud's model gateway names every model it serves a company's agents
// exactly by the id it calls: an engine model name for Claude (`claude-sonnet-5-5`) and the Bedrock model or profile id for every other model
// (`qwen.qwen3-coder-480b-a35b-v1:0`, `us.amazon.nova-2-lite-v1:0`). The gateway publishes the list it offers one company as OfferedAgentModels;
// Code reads it, offers exactly those models on the company's page, and refuses any model that is not on it.
//
// No gateway API publishes this yet: Code defines the shape here and reads it through the `OfferedModelsReader` port (docs/architecture/agent-model-choice.md
// says what Cloud's side must answer).
import { z } from "zod";
import { GatewayModelIdentitySchema } from "./gateway-model-identity.js";
import { ModelDisplayNameSchema } from "./model-display-name.js";
import { OfferedLifecycleSchema, OfferedRatingsSchema, OfferedStatusSchema } from "./model-ratings.js";
import { ModelSelectionStateSchema } from "./app-model-selection.js";
import { OrgIdSchema } from "./company-scope.js";
import { GATEWAY_AGENT_SOURCES } from "./model-gateway-token.js";
import type { ModelIdentifier } from "./models-node.js";

/** A gateway model name: legacy Claude/Bedrock names or an exact OpenRouter vendor/model ID. No URL, spaces or separators. */
export const AGENT_MODEL_NAME = /^(?:[A-Za-z0-9][A-Za-z0-9._:-]{0,127}|[a-z0-9][a-z0-9._-]{0,62}\/[a-z0-9][a-z0-9._-]{0,62}(?::[a-z0-9][a-z0-9._-]{0,31})?)$/u;
/** The most models one company's list may hold: OpenRouter's live list is several hundred. */
export const OFFERED_AGENT_MODELS_MAX = 512;
/**
 * The most bytes the offered list's JSON may take, from the schema's own worst case: one entry is at most about 2.7 KiB (a 160-character model and identity id, two 512-character identity
 * strings, every optional fact, five job ratings with their scores), so 512 entries plus 64 reviewer rows and the envelope fit under this. The readers (broker, CLI) read up to it and a test builds the worst case.
 */
export const OFFERED_AGENT_MODELS_BODY_MAX_BYTES = 512 * 3_072 + 64 * 512 + 4_096;
/**
 * The request header a reader sends to ask the gateway for the model facts (maker, strengthOrder, ratings, lifecycle, status) and the larger body they need. OPT-IN because the offered entry is
 * `.strict()`: a broker older than these fields (prod Code before slice 1, a beta broker the gateway was deployed ahead of) refuses an entry with a member it does not know, and a refused list makes no
 * model servable. A gateway sends the facts only to a reader that asks, and answers every other reader the shape and size it always took (OFFERED_AGENT_MODELS_BODY_MAX_BYTES_WITHOUT_FACTS).
 */
export const OFFERED_FACTS_HEADER = "x-rovara-offered-facts";
export const OFFERED_FACTS_HEADER_VALUE = "1";
/**
 * The request header a reader sends to ask the gateway to say, beside the flat list, which source offers which model (`sources`, below). OPT-IN for the same reason as the facts: the list is `.strict()`, so a broker older than
 * `sources` refuses an answer that carries it. A gateway sends the groups only to a reader that asks and answers every other reader exactly as before.
 */
export const OFFERED_GROUPS_HEADER = "x-rovara-offered-groups";
export const OFFERED_GROUPS_HEADER_VALUE = "1";
/** The body limit of a reader that does not ask for the facts (every reader before slice 1): the gateway keeps an answer without facts under it. */
export const OFFERED_AGENT_MODELS_BODY_MAX_BYTES_WITHOUT_FACTS = 512 * 2_048 + 64 * 512 + 4_096;
/** The most hosted reviewer models one list may name (a review reserves its whole ceiling up front, so this stays the short curated cap). */
export const REVIEWER_ACCESS_MODELS_MAX = 64;

/** The most a model's list price may be, in US dollars per million tokens. */
export const OFFERED_PRICE_USD_MAX = 10_000;
const UsdPerMillion = z.number().finite().min(0).max(OFFERED_PRICE_USD_MAX);
/**
 * DEC 254zzz96 (2): the gateway may say a model's list price (US dollars per million input and output tokens), for display on the company's
 * step models card only. Optional: a gateway that does not publish prices answers exactly as before. Nothing in the engine chooses or limits by it,
 * and the broker never stores it (stored-agent-model-choice.ts keeps the names only).
 */
export const OfferedModelPriceSchema = z.object({ inputUsdPerMillion: UsdPerMillion, outputUsdPerMillion: UsdPerMillion }).strict();
/** The model's own limits, from the live OpenRouter list: its context window and its longest answer, in tokens. Code prefers them to its built-in guesses for a model it does not know. */
export const OfferedModelLimitsSchema = z.object({ contextWindow: z.number().int().min(1).max(10_000_000), maxOutputTokens: z.number().int().min(1).max(10_000_000) }).strict();
/**
 * A model's retirement, as data from its provider (a list's lifecycle dates, or one dated entry an operator made from the vendor's own page): the first day the provider no longer serves it (`YYYY-MM-DD`, UTC)
 * and the replacement the provider named, a model name. On an offered model it is a warning (the model still works until the day); in `retired` it is a model already shut down.
 */
export const ModelRetirementDaySchema = z.string().regex(/^20\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/u);
export const OfferedModelRetirementSchema = z.object({ on: ModelRetirementDaySchema, replacement: z.string().regex(AGENT_MODEL_NAME).optional() }).strict();
export const RetiredAgentModelSchema = z.object({ model: z.string().regex(AGENT_MODEL_NAME), on: ModelRetirementDaySchema, replacement: z.string().regex(AGENT_MODEL_NAME).optional() }).strict();
export type RetiredAgentModel = z.infer<typeof RetiredAgentModelSchema>;
/**
 * Optional facts about a live OpenRouter model (all additive; a gateway that sends none answers exactly as before): `priceKnown: false` in place of `price` (OpenRouter lists no price, as for a router),
 * `free` (a `:free` model: rate-limited, and the provider may keep prompts), `tested` (one of the models Rovara proved by hand), `limits`.
 */
export const OfferedAgentModelSchema = z.object({
  /** Code API 1.31: the name people read (the provider's own, else a prettified id), beside the id. Display only; `model` stays the key. Absent from a gateway older than 1.31: Code names the model itself (`modelDisplayName`). */
  displayName: ModelDisplayNameSchema.optional(),
  model: z.string().regex(AGENT_MODEL_NAME), price: OfferedModelPriceSchema.optional(), identity: GatewayModelIdentitySchema.optional(),
  priceKnown: z.literal(false).optional(), free: z.literal(true).optional(), tested: z.literal(true).optional(), limits: OfferedModelLimitsSchema.optional(),
  /**
   * The facts the gateway holds about the model (model-ratings.ts), all additive: `maker` (the provider's own word), `strengthOrder` (1 the strongest checker), `ratings` (per job: band, source, date), `lifecycle` (active, or
   * retiring with dates) and `status` (the real result of the model's check: ok, waiting_for_check, failed_check with the reason; it replaces the " (waiting for check)" the display name used to carry). The price above is the cost. A gateway older than
   * this sends none and answers as before; the Cloud web reads only `model` and `price`.
   */
  maker: z.string().min(1).max(64).optional(), strengthOrder: z.number().int().min(1).max(10_000).optional(), ratings: OfferedRatingsSchema.optional(), lifecycle: OfferedLifecycleSchema.optional(), status: OfferedStatusSchema.optional(),
  /** The provider will stop serving this model on this day (it is offered until then, never as a default). Absent: no date is known. */
  retiring: OfferedModelRetirementSchema.optional(),
}).strict().superRefine((entry, context) => {
  if (entry.model.includes("/") ? entry.identity === undefined || entry.identity.modelId !== entry.model : entry.identity !== undefined) context.addIssue({ code: "custom", path: ["identity"], message: "a routed model requires its exact connected identity" });
  if (entry.priceKnown === false && entry.price !== undefined) context.addIssue({ code: "custom", path: ["priceKnown"], message: "a model has a price or an unknown price, not both" });
});
export type OfferedAgentModel = z.infer<typeof OfferedAgentModelSchema>;

/** The plain label of each source's group, as a word the apps look up (never prose from the gateway): "Your Bedrock", "Rovara's AI", "Your OpenAI key", "Your OpenRouter key", "Your endpoint", "Your Anthropic key". */
export const OFFERED_SOURCE_LABEL_KEYS = { rovara: "rovara_ai", anthropic_key: "own_anthropic_key", bedrock_byo: "own_bedrock", openai_key: "own_openai_key", openrouter_key: "own_openrouter_key", custom_endpoint: "own_endpoint" } as const;
/**
 * One source's models of the company's list, as the gateway's answer groups them (`sources`): the source that would run and pay for each model. The groups are in the company's saved source order and a model is in the FIRST
 * source that offers it (the one the agent route admits a call on); a later source that also offers it does not repeat it. Only names of the flat list.
 */
export const OfferedSourceGroupSchema = z.object({
  source: z.enum(GATEWAY_AGENT_SOURCES),
  labelKey: z.enum(["rovara_ai", "own_anthropic_key", "own_bedrock", "own_openai_key", "own_openrouter_key", "own_endpoint"]),
  models: z.array(z.string().regex(AGENT_MODEL_NAME)).min(1).max(OFFERED_AGENT_MODELS_MAX),
}).strict().superRefine((group, context) => {
  if (OFFERED_SOURCE_LABEL_KEYS[group.source] !== group.labelKey) context.addIssue({ code: "custom", path: ["labelKey"], message: "the label is the source's own" });
});
export type OfferedSourceGroup = z.infer<typeof OfferedSourceGroupSchema>;

/** What the gateway offers one company's agents. Never empty (a gateway that offers none answers a refusal instead), and a model is listed once. */
export const OfferedAgentModelsSchema = z.object({
  version: z.literal(1),
  models: z.array(OfferedAgentModelSchema).min(1).max(OFFERED_AGENT_MODELS_MAX),
  /** Which source offers which model, in the company's saved source order (one group per usable source that offers any). Absent: a gateway older than this, or a reader that did not ask (OFFERED_GROUPS_HEADER); the flat `models` list is then all there is. */
  sources: z.array(OfferedSourceGroupSchema).min(1).max(GATEWAY_AGENT_SOURCES.length).optional(),
  /** Models of the sources this company can use that their provider shut down lately, newest first, so a company still set to one is told what happened and what to switch to. Absent: none. */
  retired: z.array(RetiredAgentModelSchema).max(32).optional(),
  /** Gateway attestation from this company's connected providers and existing company budget. Absent: no hosted reviewer authority. */
  reviewerAccess: z.object({
    companyId: OrgIdSchema,
    companyLimitUsd: z.number().finite().min(0).max(1_000_000),
    models: z.array(z.object({ model: z.string().regex(AGENT_MODEL_NAME), provider: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u), ownKey: z.literal(true).optional() }).strict()).max(REVIEWER_ACCESS_MODELS_MAX),
  }).strict().optional(),
}).strict().superRefine((list, context) => {
  if (new Set(list.models.map((entry) => entry.model)).size !== list.models.length) context.addIssue({ code: "custom", path: ["models"], message: "a model is listed once" });
  if (list.sources !== undefined) {
    const listed = new Set(list.models.map((entry) => entry.model)), placed = new Set<string>();
    if (new Set(list.sources.map((group) => group.source)).size !== list.sources.length) context.addIssue({ code: "custom", path: ["sources"], message: "a source is grouped once" });
    for (const name of list.sources.flatMap((group) => group.models)) {
      if (!listed.has(name) || placed.has(name)) context.addIssue({ code: "custom", path: ["sources"], message: "a grouped model is a listed model, in one group only" });
      placed.add(name);
    }
  }
  if (list.reviewerAccess !== undefined && (new Set(list.reviewerAccess.models.map((entry) => entry.model)).size !== list.reviewerAccess.models.length || list.reviewerAccess.models.some((entry) => !list.models.some((offered) => offered.model === entry.model)))) context.addIssue({ code: "custom", path: ["reviewerAccess"], message: "connected models must be distinct offered models" });
});
export type OfferedAgentModels = z.infer<typeof OfferedAgentModelsSchema>;

/** Claude uses its engine name; slash IDs are OpenRouter; OpenAI's own names are a company's OpenAI key; the remaining legacy names are Bedrock IDs. */
export const isClaudeAgentModel = (name: string): boolean => name.startsWith("claude-");
/**
 * #1389: an OpenAI model by OpenAI's own name (`gpt-5`, `gpt-5.4-mini`, `o4-mini`), which the gateway serves only on a company's own OpenAI key
 * (its `openai_key` source, through Chat Completions). A Bedrock id is never one: Bedrock names a vendor first (`openai.gpt-oss-120b-1:0`).
 */
export const isOpenAiAgentModel = (name: string): boolean => /^(?:gpt-[0-9]|o[1-9])[a-z0-9.-]*$/u.test(name);

/** The model identity Code's model catalog and per-step rule know a gateway name by. */
export function agentModelIdentity(name: string): ModelIdentifier {
  if (name.includes("/")) return { provider: "openrouter", modelId: name };
  if (isClaudeAgentModel(name)) return { provider: "anthropic", modelId: name };
  return isOpenAiAgentModel(name) ? { provider: "openai", modelId: name } : { provider: "amazon-bedrock", modelId: name };
}

/** The gateway name of a model identity, or undefined when the identity is not one the gateway names (another provider, or a name that is not valid). */
export function agentModelName(model: ModelIdentifier): string | undefined {
  if (!AGENT_MODEL_NAME.test(model.modelId)) return undefined;
  // The providers are told apart by the name alone, so one name is one model: a Claude name under Bedrock (or a Bedrock id under Anthropic, or any other provider's model) is not on the list.
  return agentModelIdentity(model.modelId).provider === model.provider ? model.modelId : undefined;
}

/** What the company's page reads: its per-step model setting, and every model the gateway offers it now (the picker's whole list). */
export const AgentModelPageSchema = z.object({ state: ModelSelectionStateSchema, offered: OfferedAgentModelsSchema }).strict();
export type AgentModelPage = z.infer<typeof AgentModelPageSchema>;

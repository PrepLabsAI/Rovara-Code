// Discovery: what each provider's own list API shows, as catalog candidates. Pure over the parsed answers (the calls themselves are model-catalog-ports.ts); it spends nothing.
//
//   Bedrock   ListFoundationModels (text out, streaming, ACTIVE or LEGACY: a legacy model is retiring, still offered, never a new default) + ListInferenceProfiles (SYSTEM_DEFINED, ACTIVE), for the gateway's own Region and its geography (`us.` from a US Region).
//             Only the providers Rovara AI's IAM names (ROVARA_AI_ALLOWED_PROVIDERS): the same list the CDK pattern grants, so a discovered id can always be called.
//   OpenAI    GET /v1/models, kept to the families the agent route calls on Chat Completions (`gpt-N...`, `oN...`), no snapshots, no audio, image, search, codex or embedding models.
//   Anthropic GET /v1/models (paged), `claude-*`.
//   OpenRouter the public list (no key), already fetched by the price job (openrouter-catalog.ts): only the models Rovara has decided to try (`chosen`: one in use, or the same model as one another
//             source offers), each with the list's own `expiration_date` as its end of life.
// Lifecycle dates are read as data wherever a list gives them: Bedrock `modelLifecycle.legacyTime` and `endOfLifeTime`, OpenRouter `expiration_date`. OpenAI's and Anthropic's lists give none (an operator enters
// one from the vendor's page: model-catalog-operator.ts `retire`).
import { BEDROCK_CLAUDE_ID } from "./bedrock-transport.js";
import { BEDROCK_CONVERSE_ID } from "./bedrock-converse.js";
import { geographiesOf } from "./bedrock-byo.js";
import { parseRovaraAiModels } from "./agent-ai.js";
import { record } from "./model-gateway-token.js";
import { discoveredDisplayName, makerOf, type DiscoveredModel } from "./gateway-model-catalog.js";
import type { OpenRouterCatalogEntry } from "./openrouter-catalog.js";

/**
 * The Bedrock providers (the id's vendor word) Rovara AI may call and how each is reached: through a `<geo>.` profile, directly in this Region, or both. infra/lib/model-gateway.ts repeats this map as
 * its IAM patterns (a contract test holds the two equal): a provider or a way added here needs a deploy that grants it, and one named only in the CDK is never discovered. Claude is reached through
 * `us.` profiles only (DEC 243).
 */
export type RovaraAiAccess = "profile" | "direct";
export const ROVARA_AI_PROVIDER_ACCESS: Readonly<Record<string, readonly RovaraAiAccess[]>> = Object.freeze({
  amazon: ["profile"], anthropic: ["profile"], deepseek: ["direct"], minimax: ["direct"], mistral: ["direct"], moonshot: ["direct"], moonshotai: ["profile", "direct"], openai: ["profile", "direct"], qwen: ["direct"], xai: ["profile"], zai: ["profile", "direct"],
});
export const ROVARA_AI_ALLOWED_PROVIDERS: readonly string[] = Object.freeze(Object.keys(ROVARA_AI_PROVIDER_ACCESS));
const reachedBy = (provider: string, access: RovaraAiAccess): boolean => ROVARA_AI_PROVIDER_ACCESS[provider]?.includes(access) === true;

const BEDROCK_MODEL_ID = /^([a-z][a-z0-9-]{1,30})\.([a-z0-9][a-z0-9.-]{0,100}(?::\d{1,2})?)$/u;
const AGENT_CLAUDE_NAME = /^claude-[a-z0-9-]{1,80}$/u;
/** A Claude profile's agent name: the id without its vendor word, its `-v1:0` suffix and its date (`anthropic.claude-haiku-4-5-20251001-v1:0` is `claude-haiku-4-5`). */
export const bedrockClaudeName = (modelId: string): string => modelId.replace(/^anthropic\./u, "").replace(/-v\d+(?::\d+)?$/u, "").replace(/-\d{8}$/u, "");

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);
function listed(answer: unknown, key: string): Record<string, unknown>[] {
  const rows = record(answer)?.[key];
  return Array.isArray(rows) ? rows.map(record).filter((r): r is Record<string, unknown> => r !== undefined) : [];
}
/** One Bedrock summary the gateway could serve at all: text out only, streaming, active, an allowed provider and a plain id. */
type BedrockCandidate = { modelId: string; provider: string; onDemand: boolean; retiring: boolean; modelName?: unknown; providerName?: unknown; legacyAt?: number; endOfLifeAt?: number };
/**
 * A lifecycle time as ms (UTC): a number is epoch seconds (what Bedrock's REST answer carries) or, when it is already ms-sized, ms; a string is an ISO date. Anything else (null, an unreadable value, a
 * date before 2000 or after 2100) is no date.
 */
export function lifecycleTime(value: unknown): number | undefined {
  const ms = typeof value === "number" && Number.isFinite(value) ? (value < 100_000_000_000 ? value * 1000 : value) : typeof value === "string" && /^\d{4}-\d{2}-\d{2}(?:T[0-9:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/u.test(value) ? Date.parse(value) : Number.NaN;
  return Number.isSafeInteger(ms) && ms >= Date.UTC(2000, 0, 1) && ms <= Date.UTC(2100, 0, 1) ? ms : undefined;
}
function bedrockCandidate(row: Record<string, unknown>): BedrockCandidate | undefined {
  const modelId = row.modelId;
  const parts = typeof modelId === "string" ? BEDROCK_MODEL_ID.exec(modelId) : null;
  if (parts === null || typeof modelId !== "string" || !ROVARA_AI_ALLOWED_PROVIDERS.includes(parts[1]!)) return undefined;
  const out = strings(row.outputModalities);
  if (out.length !== 1 || out[0] !== "TEXT" || row.responseStreamingSupported !== true) return undefined;
  const life = record(row.modelLifecycle);
  const lifecycle = life?.status;
  if (lifecycle !== "ACTIVE" && lifecycle !== "LEGACY") return undefined;
  const legacyAt = lifecycleTime(life?.legacyTime); const endOfLifeAt = lifecycleTime(life?.endOfLifeTime);
  return { modelId, provider: parts[1]!, onDemand: strings(row.inferenceTypesSupported).includes("ON_DEMAND"), retiring: lifecycle === "LEGACY", modelName: row.modelName, providerName: row.providerName, ...(legacyAt === undefined ? {} : { legacyAt }), ...(endOfLifeAt === undefined ? {} : { endOfLifeAt }) };
}
/** The Bedrock id and agent name to call a candidate by, or undefined when there is no way the gateway may (Claude only through a profile; others in-Region or through a profile). */
function bedrockRoute(c: BedrockCandidate, profiles: ReadonlyMap<string, unknown>, geo: string): DiscoveredModel | undefined {
  const profile = `${geo}.${c.modelId}`;
  if (c.provider === "anthropic") {
    const name = bedrockClaudeName(c.modelId);
    return profiles.has(profile) && AGENT_CLAUDE_NAME.test(name) && BEDROCK_CLAUDE_ID.test(profile) ? { name, id: profile, version: profile, ...retiringOf(c), ...factsOf(c), displayName: bedrockDisplayName(profile, c.modelName, profiles.get(profile)) } : undefined;
  }
  // Only a way the grant allows: a direct id for a provider granted directly, a profile for one granted through profiles (a model reachable only the other way is not offered).
  const id = c.onDemand && reachedBy(c.provider, "direct") ? c.modelId : profiles.has(profile) && reachedBy(c.provider, "profile") ? profile : undefined;
  return id === undefined || !BEDROCK_CONVERSE_ID.test(id) ? undefined : { name: id, id, version: id, ...retiringOf(c), ...factsOf(c), displayName: bedrockDisplayName(id, c.modelName, profiles.get(profile)) };
}
const retiringOf = (c: BedrockCandidate): Pick<DiscoveredModel, "retiring" | "legacyAt" | "endOfLifeAt"> => ({ ...(c.retiring ? { retiring: true as const } : {}), ...(c.legacyAt === undefined ? {} : { legacyAt: c.legacyAt }), ...(c.endOfLifeAt === undefined ? {} : { endOfLifeAt: c.endOfLifeAt }) });
/** The maker (Bedrock's `providerName`), when the list gives a usable one. */
function factsOf(c: BedrockCandidate): Pick<DiscoveredModel, "maker"> {
  const maker = makerOf(c.providerName);
  return maker === undefined ? {} : { maker };
}
/** A routing profile's name carries the geography as a word (`US Anthropic Claude Haiku 4.5`); the model's own `modelName` is the better name, the profile's (without that word) the next. */
const PROFILE_GEOGRAPHY = /^(?:US|EU|APAC|JP|AU|CA|Global|US-GOV)\s+/u;
function bedrockDisplayName(id: string, modelName: unknown, profileName: unknown): string {
  if (typeof modelName === "string" && modelName.trim() !== "") return discoveredDisplayName(id, modelName);
  return discoveredDisplayName(id, typeof profileName === "string" ? profileName.replace(PROFILE_GEOGRAPHY, "") : undefined);
}
/** Whether the gateway's own allow-list parser takes the pair (the same check the seed list passes). */
function parses(model: DiscoveredModel, region: string): boolean {
  try { parseRovaraAiModels(`${model.name}=${model.id}`, region); return true; } catch { return false; }
}

/** Bedrock's models for this Region, as Rovara AI would call them. Sorted by id so a run is repeatable; one candidate per name. */
export function discoverBedrock(modelsAnswer: unknown, profilesAnswer: unknown, region: string): DiscoveredModel[] {
  const geo = geographiesOf(region)[0];
  if (geo === undefined) return [];
  // Each active system profile's id, with the name Bedrock gives it.
  const profiles = new Map(listed(profilesAnswer, "inferenceProfileSummaries").filter((p) => p.status === "ACTIVE" && p.type === "SYSTEM_DEFINED").flatMap((p): Array<[string, unknown]> => (typeof p.inferenceProfileId === "string" ? [[p.inferenceProfileId, p.inferenceProfileName]] : [])));
  const found = new Map<string, DiscoveredModel>();
  for (const row of listed(modelsAnswer, "modelSummaries")) {
    const candidate = bedrockCandidate(row);
    const route = candidate === undefined ? undefined : bedrockRoute(candidate, profiles, geo);
    if (route !== undefined && parses(route, region) && !found.has(route.name)) found.set(route.name, route);
  }
  return [...found.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** The OpenAI families the agent route calls on Chat Completions. */
const OPENAI_FAMILY = /^(?:gpt-\d|o\d)[A-Za-z0-9._-]{0,80}$/u;
/** Not an agent model: audio, image, search, realtime, speech, embedding, moderation, computer-use, Responses-only codex, deep-research and `-pro` models, a dated snapshot of an alias that is listed too. */
const OPENAI_NOT_AGENT = /(?:audio|realtime|transcribe|tts|image|search|embed|moderation|computer-use|codex|deep-research|-pro(?:-|$)|instruct|chat-latest|-\d{4}-\d{2}-\d{2}$|-\d{4}$)/u;
/** The maker word of each key provider's own list: the provider is the maker of every model it lists. */
const OPENAI_MAKER = "OpenAI";
const ANTHROPIC_MAKER = "Anthropic";
export function discoverOpenAi(answer: unknown): DiscoveredModel[] {
  const found = new Map<string, DiscoveredModel>();
  for (const row of listed(answer, "data")) {
    const id = row.id;
    if (typeof id !== "string" || !OPENAI_FAMILY.test(id) || OPENAI_NOT_AGENT.test(id) || found.has(id)) continue;
    found.set(id, { name: id, id, version: typeof row.created === "number" && Number.isSafeInteger(row.created) ? `${id}@${String(row.created)}` : id, displayName: discoveredDisplayName(id, undefined), maker: OPENAI_MAKER });
  }
  return [...found.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

const ANTHROPIC_ID = /^claude-[a-z0-9-]{1,80}$/u;
export function discoverAnthropic(answer: unknown): DiscoveredModel[] {
  const found = new Map<string, DiscoveredModel>();
  for (const row of listed(answer, "data")) {
    const id = row.id;
    if (typeof id !== "string" || !ANTHROPIC_ID.test(id) || found.has(id)) continue;
    found.set(id, { name: id, id, version: typeof row.created_at === "string" ? `${id}@${row.created_at}` : id, displayName: discoveredDisplayName(id, row.display_name), maker: ANTHROPIC_MAKER });
  }
  return [...found.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
/** A discovered Anthropic id that is only the dated form of a name already offered (`claude-haiku-4-5-20251001` for `claude-haiku-4-5`) is the same model, not a new one. */
export const withoutDatedTwins = (found: readonly DiscoveredModel[], seeds: ReadonlyMap<string, string>): DiscoveredModel[] =>
  found.filter((m) => !seeds.has(m.name.replace(/-\d{8}$/u, "")) || seeds.has(m.name));

/**
 * OpenRouter's models Rovara has decided to try, from the public list (`entries`): only the ids in `chosen`. The name is OpenRouter's own `vendor/model` id; the version stamp is its canonical slug (which
 * carries a model's dated version) else the id; the list's `expiration_date` is the model's end of life. Sorted by id so a run is repeatable.
 */
export function discoverOpenRouter(entries: readonly OpenRouterCatalogEntry[], chosen: ReadonlySet<string>): DiscoveredModel[] {
  const found = new Map<string, DiscoveredModel>();
  for (const entry of entries) {
    if (!chosen.has(entry.id) || found.has(entry.id)) continue;
    const endOfLifeAt = entry.expirationDate === null ? undefined : lifecycleTime(entry.expirationDate);
    found.set(entry.id, { name: entry.id, id: entry.id, version: entry.canonicalSlug ?? entry.id, displayName: discoveredDisplayName(entry.id, entry.name), ...(endOfLifeAt === undefined ? {} : { endOfLifeAt }) });
  }
  return [...found.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * The name two sources share for one model: lowercase, no geography or vendor word (`us.`, `anthropic.`, `anthropic/`), no `:variant` or Bedrock `-vN:N` suffix, no date, dots and underscores as hyphens
 * (`anthropic/claude-sonnet-5.5` and `claude-sonnet-5-5` are one model; so are `qwen/qwen3-coder-480b-a35b` and `qwen.qwen3-coder-480b-a35b-v1:0`).
 */
export function sameModelKey(name: string): string {
  let rest = name.toLowerCase().replace(/^(?:us|eu|apac|jp|au|ca|global)\./u, "");
  // The vendor word: before the first `/` (OpenRouter), or the leading word of a Bedrock id when it names one of Rovara AI's providers (never the dot inside `gpt-6.2-sol`).
  const slash = rest.indexOf("/");
  if (slash > 0) rest = rest.slice(slash + 1);
  else { const dot = rest.indexOf("."); if (dot > 0 && ROVARA_AI_ALLOWED_PROVIDERS.includes(rest.slice(0, dot))) rest = rest.slice(dot + 1); }
  return rest.replace(/-v\d+(?::\d+)?$/u, "").replace(/:[a-z0-9._-]+$/u, "").replace(/-\d{8}$/u, "").replace(/[._]/gu, "-");
}
/** The OpenRouter ids whose model another source already offers (the same model by `sameModelKey`): one of the two ways a model joins the OpenRouter catalog. */
export function openRouterTwins(entries: readonly OpenRouterCatalogEntry[], otherSourceNames: Iterable<string>): Set<string> {
  const keys = new Set([...otherSourceNames].map(sameModelKey));
  return new Set(entries.filter((entry) => keys.has(sameModelKey(entry.id))).map((entry) => entry.id));
}

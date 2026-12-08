// What each source's own list says a COMPANY can reach, as snapshot rows (C-DISCOVER). Pure over the parsed answers: no call, no key, no clock but the one given. The calls themselves are
// reachable-models-calls.ts; prices are attached by reachable-models-refresh.ts from the gateway's price source (the model's own list price), or here where the source's answer carries one (OpenRouter).
//
//   OpenAI      GET /v1/models with the company's key: the models that key may use (a project key lists only its project's).
//   Anthropic   GET /v1/models with the company's key.
//   OpenRouter  GET /api/v1/models/user: the models this key may use after the company's own provider and privacy settings; GET /api/v1/models/{author}/{slug}/endpoints for the dearest provider's price.
//   Bedrock     ListFoundationModels + ListInferenceProfiles + GetFoundationModelAvailability with the company's own Rovara role: what the account has, the Region and routing it is reached by, and why a model is not usable.
//   Endpoint    the models the company registered on its own endpoint, kept to those the endpoint's own list shows.
//
// Every row starts with the tool-use and structured-output facts "unchecked"; the company probe (reachable-models-probe.ts) fills them.
import { reachableMessage, type ReachableAvailability, type ReachableModel, type ReachablePrices, type ReachableReason } from "@preplabsai/rovara-gateway-client/reachable-models";
import { BEDROCK_CLAUDE_ID, BEDROCK_GLOBAL_CONVERSE_ID } from "@preplabsai/rovara-gateway-client/bedrock-model-ids";
import { geographiesOf } from "@preplabsai/rovara-gateway-client/bedrock-byo";
import { normalizeBedrockModel } from "@preplabsai/rovara-gateway-client/price-identity";
import { BEDROCK_CONVERSE_ID } from "./bedrock-converse.js";
import { bedrockClaudeName, discoverAnthropic, discoverOpenAi, lifecycleTime, sameModelKey } from "./model-catalog-discovery.js";
import type { DiscoveredModel } from "./gateway-model-catalog.js";
import { record, whole } from "./model-gateway-token.js";
import { catalogFromModels, type OpenRouterCatalogEntry } from "./openrouter-catalog.js";
import { openRouterEntryPolicy, openRouterRates, type OpenRouterPolicy } from "./openrouter-policy.js";
import { gatewayDisplayName } from "./model-display-name.js";

const UNCHECKED = { toolUse: "unchecked", structuredOutput: "unchecked" } as const;
const READY: ReachableAvailability = Object.freeze({ state: "ready" });

// ---- Makers ----------------------------------------------------------------------------------------------------------------------
/** The maker words two lists spell differently (`meta-llama` and `Meta`, `mistralai` and `Mistral AI`), as one key. */
const MAKER_ALIASES: Readonly<Record<string, string>> = Object.freeze({ metallama: "meta", mistralai: "mistral", moonshotai: "moonshot", xai: "xai", zai: "zai", zhipu: "zai", googleai: "google", amazonnova: "amazon" });
/** A maker as a canonical lower-case key (`Anthropic` and `anthropic` are `anthropic`), or undefined when the list gives none usable. */
export function makerKey(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const key = value.toLowerCase().replaceAll(/[^a-z0-9]/gu, "");
  if (key === "" || key.length > 40) return undefined;
  return MAKER_ALIASES[key] ?? key;
}

const row = (fields: Pick<ReachableModel, "source" | "name" | "id"> & Partial<ReachableModel>): ReachableModel => ({
  identity: sameModelKey(fields.name), availability: READY, ...UNCHECKED, ...fields,
});
const dated = (discovered: DiscoveredModel): Partial<ReachableModel> => ({
  ...(discovered.maker === undefined ? {} : { maker: makerKey(discovered.maker)! }),
  ...(discovered.endOfLifeAt === undefined ? {} : { shutsDownAt: discovered.endOfLifeAt }),
});

// ---- Key providers ----------------------------------------------------------------------------------------------------------------
/** The OpenAI models this key lists (the families the agent route calls), each reachable now. */
export function openAiReachable(answer: unknown): ReachableModel[] {
  return discoverOpenAi(answer).map((d) => row({ source: "openai", name: d.name, id: d.id, displayName: d.displayName ?? d.name, ...dated(d) }));
}
/** The Anthropic models this key lists. */
export function anthropicReachable(answer: unknown): ReachableModel[] {
  return discoverAnthropic(answer).map((d) => row({ source: "anthropic", name: d.name, id: d.id, displayName: d.displayName ?? d.name, ...dated(d) }));
}

// ---- OpenRouter -------------------------------------------------------------------------------------------------------------------
const rowsOf = (answer: unknown): Record<string, unknown>[] => {
  const data = Array.isArray(answer) ? answer : record(answer)?.data;
  return Array.isArray(data) ? data.map(record).filter((r): r is Record<string, unknown> => r !== undefined) : [];
};
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);
/** What a row's own parameter list says about tools and structured output, or undefined when it lists no parameters at all. */
function parameterFacts(raw: Record<string, unknown> | undefined): { tools: boolean; structured: boolean; textOnly: boolean } | undefined {
  if (raw === undefined) return undefined;
  const parameters = Array.isArray(raw.supported_parameters) ? strings(raw.supported_parameters) : undefined;
  const out = strings(record(raw.architecture)?.output_modalities);
  const textOnly = out.length === 0 || (out.length === 1 && out[0] === "text");
  return parameters === undefined ? { tools: true, structured: false, textOnly } : { tools: parameters.includes("tools"), structured: parameters.includes("structured_outputs"), textOnly };
}
/** The wire's price ceiling (micro-dollars per million tokens: $1,000,000 a million tokens). A rate above it is no price: the stored snapshot would not read back. */
export const RATE_MAX_MICROS_PER_MTOK = 1_000_000_000_000;
const perMTok = (value: number): number | undefined => (whole(value) && value >= 1 && value <= RATE_MAX_MICROS_PER_MTOK ? value : undefined);
function listPrices(entry: Parameters<typeof openRouterEntryPolicy>[0]): ReachablePrices | undefined {
  const policy = openRouterEntryPolicy(entry);
  if (policy === undefined || policy.class !== "priced") return undefined;
  const rates = openRouterRates(policy);
  const input = perMTok(rates.inputMicrosPerMTok); const output = perMTok(rates.outputMicrosPerMTok);
  if (input === undefined || output === undefined) return undefined;
  const read = perMTok(rates.cacheReadMicrosPerMTok); const write = perMTok(rates.cacheWrite5mMicrosPerMTok);
  return { inputMicrosPerMTok: input, outputMicrosPerMTok: output, basis: "list", ...(read === undefined ? {} : { cacheReadMicrosPerMTok: read }), ...(write === undefined ? {} : { cacheWriteMicrosPerMTok: write }) };
}
/** One OpenRouter list entry as a row, or undefined when it is not one (a variant, not text-out, unpriced). */
function openRouterRow(entry: OpenRouterCatalogEntry, raw: Record<string, unknown> | undefined): ReachableModel | undefined {
  if (entry.id.includes(":")) return undefined;
  const facts = parameterFacts(raw);
  if (facts?.textOnly === false) return undefined;
  const prices = listPrices(entry);
  if (prices === undefined) return undefined;
  const maker = makerKey(entry.id.slice(0, entry.id.indexOf("/")));
  const shuts = entry.expirationDate === null ? undefined : lifecycleTime(entry.expirationDate);
  return row({
    source: "openrouter", name: entry.id, id: entry.id, displayName: gatewayDisplayName(entry.id, entry.name), prices, contextTokens: entry.contextLength,
    ...(entry.maxCompletion === null ? {} : { maxOutputTokens: entry.maxCompletion }), ...(maker === undefined ? {} : { maker }), ...(shuts === undefined ? {} : { shutsDownAt: shuts }),
    ...(facts?.tools === false ? { toolUse: "failed" as const } : {}), ...(facts?.structured === true ? { structuredOutput: "strict" as const } : {}),
  });
}
/**
 * The models OpenRouter's per-key list (`/models/user`) shows, text out, priced, with no variant suffix: each with its dearest listed price (the list's own worst case over its conditions). A model the list says
 * takes no tools is marked `failed` (its maker says so: nothing is spent to find out); one that lists `structured_outputs` starts as `strict`. A router, a free model and an unpriced one are left out (no price, no proposal).
 */
export function openRouterReachable(answer: unknown, nowMs: number): { models: ReachableModel[]; policies: ReadonlyMap<string, OpenRouterPolicy> } {
  const made = catalogFromModels(answer, nowMs, { minModels: 1 });
  const policies = new Map<string, OpenRouterPolicy>();
  if (!made.ok) return { models: [], policies };
  const raws = new Map(rowsOf(answer).flatMap((r): Array<[string, Record<string, unknown>]> => (typeof r.id === "string" ? [[r.id, r]] : [])));
  const out: ReachableModel[] = [];
  for (const entry of made.entries) {
    const made1 = openRouterRow(entry, raws.get(entry.id));
    if (made1 === undefined) continue;
    const policy = openRouterEntryPolicy(entry);
    if (policy !== undefined) policies.set(entry.id, policy);
    out.push(made1);
  }
  return { models: out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)), policies };
}
/**
 * One OpenRouter model's endpoints (its providers): the dearest price of each class over the endpoints that serve it (the price a call may be billed at when OpenRouter picks the provider), and whether any endpoint
 * lists tools. undefined: not a readable endpoints answer.
 */
export function openRouterEndpointFacts(answer: unknown): { prices?: ReachablePrices; tools: boolean; endpoints: number; /** An endpoint's price is over the wire's ceiling: the model has no usable price (the adapter leaves it unpriced). */ absurd?: true } | undefined {
  const endpoints = record(record(answer)?.data)?.endpoints;
  if (!Array.isArray(endpoints)) return undefined;
  let input = 0; let output = 0; let read = 0; let write = 0; let tools = false; let priced = 0; let absurd = false;
  for (const each of endpoints) {
    const e = record(each); const p = record(e?.pricing);
    if (e === undefined || p === undefined) continue;
    // A rate over the wire's ceiling is no price at all: the dearest endpoint is the price a call may be billed at, so one absurd endpoint leaves the model unpriced.
    const cost = (key: string): number => {
      const v = p[key]; const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : Number.NaN;
      // A rate that overflows to Infinity ("1e400") is as absurd as one over the ceiling, never a zero that lets the cheaper list price stand.
      if (n === Number.POSITIVE_INFINITY) { absurd = true; return 0; }
      if (!Number.isFinite(n) || n < 0) return 0;
      const micros = Math.ceil(n * 1e12);
      if (micros > RATE_MAX_MICROS_PER_MTOK) absurd = true;
      return micros;
    };
    input = Math.max(input, cost("prompt")); output = Math.max(output, cost("completion")); read = Math.max(read, cost("input_cache_read")); write = Math.max(write, cost("input_cache_write")); priced++;
    if (strings(e.supported_parameters).includes("tools")) tools = true;
  }
  const prices = priced > 0 && !absurd && perMTok(input) !== undefined && perMTok(output) !== undefined
    ? { inputMicrosPerMTok: input, outputMicrosPerMTok: output, basis: "endpoint_dearest" as const, ...(perMTok(read) === undefined ? {} : { cacheReadMicrosPerMTok: read }), ...(perMTok(write) === undefined ? {} : { cacheWriteMicrosPerMTok: write }) }
    : undefined;
  return { ...(prices === undefined ? {} : { prices }), tools, endpoints: endpoints.length, ...(absurd ? { absurd: true as const } : {}) };
}

// ---- Bedrock ----------------------------------------------------------------------------------------------------------------------
/** One foundation model the account lists, with the ids a call may use for it in the company's Region, in order of preference. */
export interface BedrockCandidate {
  foundationId: string; maker?: string; displayName: string; claude: boolean;
  /** The ids a call may use (the geography's profile, the direct id, a `global.` profile only when the connection allows global routing), best first. */
  routes: string[];
  /** The model is reached only through a `global.` profile and the connection does not allow it. */
  globalOnly: boolean;
  retiring: boolean; shutsDownAt?: number;
}
const FOUNDATION_ID = /^([a-z][a-z0-9-]{1,30})\.([a-z0-9][a-z0-9.-]{0,100}(?::\d{1,2})?)$/u;
function listed(answer: unknown, key: string): Record<string, unknown>[] {
  const rows = record(answer)?.[key];
  return Array.isArray(rows) ? rows.map(record).filter((r): r is Record<string, unknown> => r !== undefined) : [];
}
export const BEDROCK_CANDIDATES_MAX = 120;
/** The ids a call may use for one foundation model in the company's Region, best first: the geography's profile, the direct id when it is on demand, a `global.` profile only when allowed. */
function routesOf(id: string, summary: Record<string, unknown>, profiles: ReadonlyMap<string, string>, geo: string | undefined, allowGlobal: boolean): { routes: string[]; hasGlobal: boolean } {
  const routes: string[] = [];
  if (geo !== undefined && profiles.has(`${geo}.${id}`)) routes.push(`${geo}.${id}`);
  if (strings(summary.inferenceTypesSupported).includes("ON_DEMAND")) routes.push(id);
  const hasGlobal = profiles.has(`global.${id}`);
  if (allowGlobal && hasGlobal) routes.push(`global.${id}`);
  return { routes, hasGlobal };
}
/** One ListFoundationModels summary as a candidate, or undefined when it is not a text model a call may use here. */
function bedrockCandidateOf(summary: Record<string, unknown>, profiles: ReadonlyMap<string, string>, geo: string | undefined, allowGlobal: boolean): BedrockCandidate | undefined {
  const id = summary.modelId;
  if (typeof id !== "string" || !FOUNDATION_ID.test(id)) return undefined;
  const out = strings(summary.outputModalities);
  if (out.length !== 1 || out[0] !== "TEXT" || summary.responseStreamingSupported !== true) return undefined;
  const life = record(summary.modelLifecycle);
  if (life?.status !== "ACTIVE" && life?.status !== "LEGACY") return undefined;
  const provider = FOUNDATION_ID.exec(id)![1]!;
  const claude = provider === "anthropic";
  const { routes, hasGlobal } = routesOf(id, summary, profiles, geo, allowGlobal);
  const usable = routes.filter((r) => (claude ? BEDROCK_CLAUDE_ID.test(r) : BEDROCK_CONVERSE_ID.test(r) || BEDROCK_GLOBAL_CONVERSE_ID.test(r)));
  if (usable.length === 0 && !(hasGlobal && !allowGlobal)) return undefined;
  const modelName = typeof summary.modelName === "string" && summary.modelName.trim() !== "" ? summary.modelName : undefined;
  const maker = makerKey(summary.providerName) ?? makerKey(provider);
  const end = lifecycleTime(life?.endOfLifeTime);
  return {
    foundationId: id, displayName: gatewayDisplayName(usable[0] ?? id, modelName), claude, routes: usable, globalOnly: usable.length === 0, retiring: life?.status === "LEGACY",
    ...(maker === undefined ? {} : { maker }), ...(end === undefined ? {} : { shutsDownAt: end }),
  };
}
/**
 * The most capable-looking order is not guessed: candidates are sorted by id so a run is repeatable. A model the company's role already allows (`roleIds`: the ids it may call) comes first, so the cut at
 * BEDROCK_CANDIDATES_MAX can never drop a model the company chose in favour of one it has not.
 */
export function bedrockCandidates(modelsAnswer: unknown, profilesAnswer: unknown, region: string, allowGlobal: boolean, roleIds?: ReadonlyMap<string, string>): BedrockCandidate[] {
  const geo = geographiesOf(region)[0];
  const profiles = new Map(listed(profilesAnswer, "inferenceProfileSummaries").filter((p) => p.status === "ACTIVE" && p.type === "SYSTEM_DEFINED").flatMap((p): Array<[string, string]> => (typeof p.inferenceProfileId === "string" ? [[p.inferenceProfileId, typeof p.inferenceProfileName === "string" ? p.inferenceProfileName : ""]] : [])));
  const found = new Map<string, BedrockCandidate>();
  for (const summary of listed(modelsAnswer, "modelSummaries")) {
    const candidate = bedrockCandidateOf(summary, profiles, geo, allowGlobal);
    if (candidate !== undefined && !found.has(candidate.foundationId)) found.set(candidate.foundationId, candidate);
  }
  const allowed = (c: BedrockCandidate): number => (roleIds !== undefined && c.routes.some((r) => roleIds.has(r)) ? 0 : 1);
  return [...found.values()].sort((a, b) => allowed(a) - allowed(b) || (a.foundationId < b.foundationId ? -1 : a.foundationId > b.foundationId ? 1 : 0)).slice(0, BEDROCK_CANDIDATES_MAX);
}

/** What GetFoundationModelAvailability says of one model, in a fixed word. `unknown`: no answer to read (the role may not list it, the call was throttled): nothing is claimed. */
export type BedrockAccess = { ready: true } | { ready: false; reason: ReachableReason } | { unknown: true };
/**
 * The answer read: agreement (subscription), entitlement (the account's right), authorization (the account's rules) and the Region. AWS says `agreementAvailability.status` AVAILABLE | PENDING | NOT_AVAILABLE | ERROR,
 * `authorizationStatus` AUTHORIZED | NOT_AUTHORIZED, `entitlementAvailability` AVAILABLE | NOT_AVAILABLE, `regionAvailability` AVAILABLE | NOT_AVAILABLE. Only these words are read; provider text (`errorMessage`) never reaches the snapshot.
 */
export function bedrockAccessOf(answer: unknown): BedrockAccess {
  const a = record(answer);
  if (a === undefined) return { unknown: true };
  const agreement = record(a.agreementAvailability)?.status;
  const region = a.regionAvailability; const authorization = a.authorizationStatus; const entitlement = a.entitlementAvailability;
  if (region === "NOT_AVAILABLE") return { ready: false, reason: "not_in_region" };
  if (authorization === "NOT_AUTHORIZED") return { ready: false, reason: "blocked_by_account" };
  if (entitlement === "NOT_AVAILABLE") return { ready: false, reason: "limited_access" };
  if (agreement === "NOT_AVAILABLE" || agreement === "PENDING") return { ready: false, reason: "not_switched_on" };
  if (agreement === "ERROR") return { ready: false, reason: "needs_account_setting" };
  return agreement === "AVAILABLE" && authorization === "AUTHORIZED" && region === "AVAILABLE" && entitlement !== undefined ? { ready: true } : { unknown: true };
}

export interface BedrockReachableInput {
  candidates: readonly BedrockCandidate[];
  /** What the availability call said of each foundation model (absent: not asked or no answer). */
  access: ReadonlyMap<string, BedrockAccess>;
  /** The ids the company's role allows, each with the agent name the connection gives it (the role's list: connection.models and productModels). Undefined: the role's list is not known. */
  roleIds: ReadonlyMap<string, string> | undefined;
  region: string;
}
const lowerName = (candidate: BedrockCandidate, route: string): string => (candidate.claude ? bedrockClaudeName(route.replace(/^(?:[a-z]{2,4}|global)\./u, "")) : route);
/**
 * The Bedrock rows: each model the account lists and a call may use, with its state. A model is `ready` when the account has it (availability says so, or says nothing: the call itself then settles it) AND the role
 * allows an id for it; the role's own list decides the name (the connection's agent name), else Claude's agent name or the id. A model the account has but the role does not allow is `not_in_role`.
 */
export function bedrockReachable(input: BedrockReachableInput): ReachableModel[] {
  return input.candidates.map((c) => bedrockRow(c, input));
}
/** One candidate as a row: unavailable with its reason when the Region, the account or the role stops it, else ready (or unchecked when nothing says so). */
function bedrockRow(c: BedrockCandidate, input: BedrockReachableInput): ReachableModel {
  const allowedRoute = input.roleIds === undefined ? undefined : c.routes.find((r) => input.roleIds!.has(r));
  const route = allowedRoute ?? c.routes[0] ?? `global.${c.foundationId}`;
  const name = allowedRoute === undefined ? lowerName(c, route) : input.roleIds!.get(allowedRoute) ?? lowerName(c, route);
  const access = input.access.get(c.foundationId);
  // The routing the id carries: `global`, a geography (`us`), or none for the direct id.
  const routing = route === c.foundationId ? {} : { routing: route.slice(0, route.indexOf(".")) };
  const base = { source: "bedrock" as const, name, id: route, identity: sameModelKey(c.foundationId), displayName: c.displayName, ...(c.maker === undefined ? {} : { maker: c.maker }), ...(c.shutsDownAt === undefined ? {} : { shutsDownAt: c.shutsDownAt }) };
  const unusable = (reason: ReachableReason): ReachableModel => row({ ...base, ...routing, availability: { state: "unavailable", reason, message: reachableMessage(reason, { model: c.displayName, region: input.region }) } });
  if (c.globalOnly) return unusable("not_in_region");
  if (access !== undefined && "ready" in access && !access.ready) return unusable(access.reason);
  if (input.roleIds !== undefined && allowedRoute === undefined) return unusable("not_in_role");
  return row({ ...base, ...routing, availability: (access !== undefined && "ready" in access) || input.roleIds !== undefined ? READY : { state: "unchecked" } });
}
/** Whether a name the connection gives an id is the one the BYO connection parser accepts for it (Claude: the same model, any other: the id itself). Kept here so the snapshot never offers a name the route would refuse. */
export function connectionNameFits(name: string, id: string): boolean {
  return BEDROCK_CLAUDE_ID.test(id) ? normalizeBedrockModel(name) === normalizeBedrockModel(id) : name === id;
}

// ---- Endpoint ---------------------------------------------------------------------------------------------------------------------
export interface EndpointReachableInput {
  /** The models the company registered on its endpoint, with the price the ladder gave each (undefined: none). */
  registered: ReadonlyArray<{ name: string; prices?: ReachablePrices; maxOutputTokens?: number }>;
  /** The endpoint's own list of names (lower-cased served keys), or undefined when it could not be read. */
  listed: ReadonlySet<string> | undefined;
}
/** The company's registered endpoint models: `ready` when the endpoint lists them, `unavailable` when its list is read and does not, `unchecked` when the list could not be read. */
export function endpointReachable(input: EndpointReachableInput): ReachableModel[] {
  return input.registered.map((m) => {
    const here = input.listed === undefined ? undefined : input.listed.has(m.name.trim().toLowerCase());
    const availability: ReachableAvailability = here === undefined ? { state: "unchecked" } : here ? READY : { state: "unavailable", reason: "key_cannot_use", message: reachableMessage("key_cannot_use", { model: m.name }) };
    return row({ source: "endpoint", name: m.name, id: m.name, displayName: m.name, availability, ...(m.prices === undefined ? {} : { prices: m.prices }), ...(m.maxOutputTokens === undefined ? {} : { maxOutputTokens: m.maxOutputTokens }) });
  });
}

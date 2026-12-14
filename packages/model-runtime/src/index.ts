import { MissingProviderSecret, type ModelRole } from "./config.js";
import { pinnedOriginFetch } from "./pinned-origin-fetch.js";
import { openRouterRouting, readProviderKey, requireKeyedModel } from "./config.js";
import { ROUTE_PROVIDER, bedrockClaudeModelIds, catalogModel, catalogModelByName, proxyGeographyOfModelId } from "./catalog.js";
import { gatewayModelCost } from "./gateway-cost.js";
export { ROUTE_PROVIDER };
/** PROMPT-CHECKS review 1213: the AI behaviour checks' judge prices its calls at the gateway's own stated rates and reaches the gateway's internal entrance with its certificate authority. */
export { gatewayModelCost, type GatewayModelCost } from "./gateway-cost.js";
export { pinnedOriginFetch } from "./pinned-origin-fetch.js";
import { TRANSPORTS, carriesUnsignedReasoning, gatewayAnthropicCompat, requestCompat } from "./transport.js";
import { TOOL_DECLARATIONS_MISSING_WORDS, toolBlocksWithoutTools } from "./tool-history.js";
import { transcriptSentTo } from "./thinking-binding.js";
import { ModelBudgetExhaustedError, ModelNotAllowedError, budgetExhaustedMarker, budgetFiguresOfProxyBody, budgetOverOfProxyBody, budgetScopeOfProxyBody, modelNotAllowedMarker, type ModelBudgetScope, type TaskFiguresRead } from "./budget.js";
export { CallLimitGuard, type TaskCallLimit, type TaskCallLimitReader } from "./call-limit.js";
export { ModelBudgetExhaustedError, ModelNotAllowedError, budgetExhaustedFromMarker, modelNotAllowedFromMarker, type ModelBudgetScope } from "./budget.js";
import { markFailedBeforeResponse } from "./failed-before-response.js";
import { CallLimitGuard, thinkingBudgetLevel, thinkingBudgetOf, type CallOutputCap, type TaskCallLimitReader } from "./call-limit.js";
export { MODEL_CALL_FAILED_BEFORE_RESPONSE, failedBeforeResponse, type FailedBeforeResponse } from "./failed-before-response.js";
export { readOpenRouterKey, readProviderKey, openRouterRouting, openRouterModel, requireKeyedModel } from "./config.js";
// The governed e2e model route (M1.4): its own surface, never reached through the coding-task fallback above.
export * from "./e2e-route.js";
export { DEFERRED_TOOLS_NOTE, MAX_LOADED_DEFERRED_TOOLS, MAX_SEARCH_LIMIT, PI_BUILT_IN_TOOL_NAMES, TOOL_SEARCH_TOOL_NAME, excludeUnselectedBuiltIns, planToolExposure, toolSearchExtension } from "./deferred-tools.js";
export type { ToolExposure, ToolExposureOptions } from "./deferred-tools.js";
export { createE2EProviderInvoke } from "./e2e-provider-invoke.js";
export type { E2EProviderInvoke, E2EProviderInvokeDependencies } from "./e2e-provider-invoke.js";
export * from "./e2e-environment-guard.js";
export * from "./e2e-route-derive.js";
export { classifyProviderFailure, isNetworkCode, signalPattern, BEDROCK_SIGNAL_PATTERN, KEYED_SIGNAL_PATTERN, MODEL_NOT_ENABLED_SIGNAL, MODEL_NOT_OFFERED_SIGNAL, RUN_PRICE_REFUSED_CODE, RUN_PRICE_REFUSED_MESSAGE, RUN_PRICE_REFUSED_SIGNAL, runPriceRefusedBody, runPriceRoseBody, runPriceRefusalOf, COMPANY_LIMIT_NOT_SET_CODE, COMPANY_LIMIT_NOT_SET_SIGNAL, companyLimitNotSetBody, gatewayStopBody, GATEWAY_QUOTA_ANSWERS, MODEL_QUOTA_DETAIL, MODEL_QUOTA_SIGNAL, gatewayQuotaBody, gatewayProviderRefusedBody } from "./provider-failure.js";
import { MODEL_QUOTA_DETAIL as QUOTA_DETAIL, gatewayProviderRefusedBody, gatewayQuotaBody, gatewayStopBody, runPriceRefusalOf } from "./provider-failure.js";
export type { ProviderFailureFacts } from "./provider-failure.js";
import { CHATGPT_PLAN_LIMIT_ERROR, PROVIDER_REFUSED_DETAIL, GATEWAY_STOPS, KEYED_MODEL_PROVIDERS, isGatewayStopStatus, MODEL_FALLBACK_NONE, MODEL_FALLBACK_PATTERN, ROVARA_AI_PAUSED_MESSAGE, isRovaraAiPaused, agentXError, isClaudeAgentModel, isKeyedModelProvider, isOpenAiAgentModel, type RunPrice, type RateQuoteV1 as RateQuote, type InvocationModelRoute, type GatewayStopCode, type KeyedModelProvider, type ModelIdentifier, type ThinkingLevel } from "@agentx/contracts";
import { InMemoryCredentialStore, createAssistantMessageEventStream, type Api, type Model, type SimpleStreamOptions, type TranscriptContext, type AssistantMessage, type AssistantMessageEvent, type AssistantMessageEventStream, type OpenAICompletionsCompat } from "@earendil-works/pi-ai";
import { streamSimple as openAICompletionsStream } from "@earendil-works/pi-ai/api/openai-completions";
import { streamSimple as anthropicMessagesStream } from "@earendil-works/pi-ai/api/anthropic-messages";
import { streamSimple as openAIResponsesStream } from "@earendil-works/pi-ai/api/openai-responses";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

export interface AuthorizedModelFallback {model:ModelIdentifier&{thinkingLevel?:ThinkingLevel};proxy?:ModelProxyOptions}

export interface ModelRuntimeOptions {
  environment?: NodeJS.ProcessEnv;
  readSecret?: (arn: string) => Promise<string | undefined>;
  fetch?: typeof fetch;
  onUsage?: (record: Record<string, unknown>) => void;
  /**
   * Sign in with ChatGPT (#341): the OpenAI credential is the task owner's ChatGPT access token, asked for before every
   * request (it lasts an hour, and a task can run longer) instead of read from the OpenAI secret. OpenAI models only.
   */
  apiKey?: () => Promise<string>;
  /**
   * #342: where a ChatGPT task's requests go once its plan cannot serve them (its limit, a refused connection, a model
   * it no longer allows). The request that found it goes there before Pi sees anything, and so does every later one.
   */
  chatgptFallback?: ChatGptFallback;
  /** MODEL3: told when a missing provider secret sent the work to the installation's chosen fallback model. */
  onFallback?: (notice: ModelFallbackNotice) => void;
  /** Optional server authority gate before constructing a missing-key replacement runtime. */
  authorizeFallback?: (notice: ModelFallbackNotice) => Promise<void|AuthorizedModelFallback>;
  /**
   * The model proxy (ruling R29): every request goes to `baseUrl` with a per-task proxy key, and no provider secret is read.
   * Only the Claude models the proxy serves (Bedrock's, under the catalog's own ids) are available; any other model is refused.
   * `apiKey` may be a function, asked before every request, because a task's key lasts an hour and a task can run longer.
   * A ChatGPT plan (`apiKey` above) stays direct and ignores this.
   */
  proxy?: ModelProxyOptions;
}

export interface ModelProxyOptions {
  /** The same model-access answer used for this proxy's URL/key; internal worker preflight only. */
  runPrice?: () => Promise<RunPrice | undefined>;
  /**
   * What the gateway states a call costs for THIS run (task cost truth): its rate quote (base rates and every band) and the accepted run price. A routed model is priced from it, so the usage Pi reports is
   * what the gateway settles; without it the catalog row of the model's name stands (a laptop run, an older broker).
   */
  gatewayPricing?: () => Promise<{ rateQuote?: RateQuote | undefined; runPrice?: RunPrice | undefined } | undefined>;
  /** LIMIT-001: the limit the task is held to, from the same model-access answer: every call is checked against it BEFORE it is made (call-limit.ts). Absent: no check here (the gateway and the broker still hold the task). */
  taskLimit?: TaskCallLimitReader;
  /** Set only by the local worker launcher path, never task payloads. */
  localCatalogPricing?: boolean;
  /** The proxy's origin, without a path: Pi adds /v1/messages. */
  baseUrl: string;
  /**
   * #1690: the certificate authority of `baseUrl`'s own certificate, when the install issued it (the model gateway's internal entrance). Requests to that origin trust it
   * alone (pinned-origin-fetch.ts). Set with `baseUrl` by the key source (`apiKey` below), from the same model-access answer.
   */
  caCertificate?: string;
  apiKey: string | (() => Promise<string>);
  /**
   * The model the broker chose for this work (Task 27): one model under `route.alias`, spoken in `route.api`, whatever model was
   * asked for. Without it the proxy serves its Bedrock Claude models as it always has. A ChatGPT plan's own requests ignore it.
   */
  route?: InvocationModelRoute;
}

/**
 * Whether a routed model reasons: the catalog entry it names says so, and a model the catalogs do not know (a company's own) does not.
 * The thinking level a project chose was chosen for another model, so a routed model without reasoning runs with it off.
 */
export function routeSupportsReasoning(route: InvocationModelRoute): boolean {
  if (isGatewayChatModel(route)) return false;
  return catalogModelByName(route.catalog)?.model.reasoning ?? UNLISTED_ROUTED_MODEL.reasoning;
}

/**
 * #1389: an OpenAI model on the gateway's Anthropic Messages route runs on the company's own OpenAI key, which the gateway reaches by translating the request to
 * Chat Completions. That translation refuses a whole request carrying extended thinking or an image, so such a model is sent neither: it runs with Anthropic
 * thinking off (OpenAI still applies the model's own default reasoning) and text-only input (Pi puts its placeholder where an image would go).
 * The company's own OpenRouter key takes the same Chat Completions path (`vendor/model` names), so a route whose provider identity is OpenRouter (its own, else the
 * catalog entry the route names; never the shape of the name) is held to the same rule. Without it Pi sends thinking for a catalog row that reasons, clamps "off" up to
 * "low" when the row does not allow off, and the gateway refuses the whole request.
 */
export function isGatewayChatModel(route: InvocationModelRoute): boolean {
  return route.api === "anthropic-messages" && (isOpenAiAgentModel(route.catalog) || routeUsageIdentity(route).provider === "openrouter");
}

/** The thinking level a routed model runs with: the one asked for if the model reasons, else off; absent stays absent. */
export function routedThinkingLevel<L extends string>(route: InvocationModelRoute, requested: L | undefined): L | "off" | undefined {
  return requested === undefined || routeSupportsReasoning(route) ? requested : "off";
}

/**
 * Who a routed model's usage is reported under: the catalog entry the route names (its provider and id, which price lists and
 * usage records know), or `rovara-route` and the catalog name for a model the installed catalogs do not know.
 */
export function routeUsageIdentity(route: InvocationModelRoute): ModelIdentifier {
  return route.identity === undefined ? catalogModelByName(route.catalog)?.identity ?? { provider: ROUTE_PROVIDER, modelId: route.catalog } : { provider: route.identity.provider, modelId: route.identity.modelId };
}

/** Why a ChatGPT task stopped using its plan (#342). */
export type ChatGptFallbackReason = "limit" | "revoked" | "model";

export interface ChatGptFallback {
  /**
   * Why the task stopped using its plan, set at the first request that fell back. Kept here, not per runtime, so every
   * session of the task (its turn, its reviews) goes straight to the fallback once one request found it.
   */
  reason?: ChatGptFallbackReason;
  /** The same request, on the install's default model. Options carry no ChatGPT key. */
  stream(context: TranscriptContext, options: SimpleStreamOptions | undefined): Promise<AssistantMessageEventStream>;
  /** Optional server authority gate. A rejection must prevent the replacement call, not become telemetry. */
  authorize?(reason: ChatGptFallbackReason): Promise<void>;
  /** Told once, at the first request that fell back. */
  onFallback(reason: ChatGptFallbackReason): void;
}

// Shared by every runtime/session using the same task fallback.
const fallbackAuthorizations = new WeakMap<ChatGptFallback, Promise<void>>();

/** A ChatGPT task's plan: its token, and where its requests go once it cannot serve them. */
interface ChatGptPlan { apiKey: () => Promise<string>; fallback?: ChatGptFallback }

/** OpenAI's words for a ChatGPT plan that no longer allows the model (the spike of 2026-10-11). */
const CHATGPT_MODEL_REFUSAL = /not supported when using (?:Codex with )?a ChatGPT account/u;

/** Why OpenAI refused a ChatGPT request, from its status and body, or undefined for a refusal a fallback does not fix. */
function chatGptRefusal(status: number, body: string): ChatGptFallbackReason | undefined {
  if (body.includes(CHATGPT_PLAN_LIMIT_ERROR)) return "limit";
  if (status === 401 || status === 403) return "revoked";
  if ((status === 400 || status === 404) && CHATGPT_MODEL_REFUSAL.test(body)) return "model";
  return undefined;
}

/** The environment variable that carries the installation's chosen fallback model (`none`, unset, or a Bedrock model id of the pinned catalog). */
export const MODEL_FALLBACK_VARIABLE = "AGENTX_MODEL_FALLBACK";

/** Told, once per runtime, that work ran on the chosen fallback because a provider's key secret is missing (MODEL3). `text` is the sentence for the task page and Slack. */
export interface ModelFallbackNotice {
  role: ModelRole;
  reason: string;
  requested: { provider: string; modelId: string };
  effective: { provider: "amazon-bedrock"; modelId: string };
  text: string;
}

/** The chosen fallback as a model, or undefined for `none`, an unset or malformed setting, and an id the pinned Bedrock catalog does not know. */
export function modelFallbackModel(value: string | undefined): { provider: "amazon-bedrock"; modelId: string } | undefined {
  const id = value?.trim();
  if (id === undefined || id === "" || id === MODEL_FALLBACK_NONE || !MODEL_FALLBACK_PATTERN.test(id)) return undefined;
  return catalogModel({ provider: "amazon-bedrock", modelId: id }) === undefined ? undefined : { provider: "amazon-bedrock", modelId: id };
}

const FALLBACK_COMMAND = "`agentx --env <env> config set models.fallback <bedrock model id>`";

/**
 * Resolve a missing provider secret before creating a session, so its model and usage agree. There is no default fallback (MODEL3): with no chosen fallback the call fails by name, and with
 * one it runs on that model and says so, in the log, in the result and through `options.onFallback`.
 */
export async function createModelRuntimeWithFallback<T extends ModelIdentifier>(selected: T, role: ModelRole, options: ModelRuntimeOptions = {}) {
  const route = options.apiKey === undefined ? options.proxy?.route : undefined;
  // A routed task runs the route's model whatever was configured, so what it reports is the route's, not the configured model.
  if (route !== undefined) {
    const { thinkingLevel, ...rest } = selected as T & { thinkingLevel?: ThinkingLevel };
    const level = routedThinkingLevel(route, thinkingLevel);
    return { runtime: await createConfiguredModelRuntime(selected, options), model: { ...rest, provider: ROUTE_PROVIDER, modelId: route.alias, ...(level === undefined ? {} : { thinkingLevel: level }) } };
  }
  try {
    return { runtime: await createConfiguredModelRuntime(selected, options), model: selected };
  } catch (error) {
    if (!(error instanceof MissingProviderSecret)) throw error;
    const label = KEYED_MODEL_PROVIDERS[error.provider].label;
    const chosen = ((options.environment ?? process.env)[MODEL_FALLBACK_VARIABLE] ?? "").trim();
    const model = modelFallbackModel(chosen);
    if (model === undefined) {
      const named = MODEL_FALLBACK_PATTERN.test(chosen) && chosen !== MODEL_FALLBACK_NONE;
      throw agentXError("CONFIG_INVALID", named
        ? `The ${label} key secret is missing, and the fallback model ${chosen} is not a Bedrock model in this Rovara's model catalog. Add or restore the key, or choose another fallback with ${FALLBACK_COMMAND}`
        : `The ${label} key secret is missing, and no fallback model was chosen. Add or restore the key, or choose a fallback with ${FALLBACK_COMMAND}`);
    }
    const reason = `${error.provider}_secret_missing`;
    const notice: ModelFallbackNotice = {
      role, reason, requested: { provider: selected.provider, modelId: selected.modelId }, effective: model,
      text: `ran on Amazon Bedrock \`${model.modelId}\` because the ${label} key secret is missing`,
    };
    const authorized=await options.authorizeFallback?.(notice);
    if(authorized!==undefined){
      const approvedOptions={...options};
      delete approvedOptions.apiKey;delete approvedOptions.chatgptFallback;delete approvedOptions.proxy;
      if(authorized.proxy!==undefined)approvedOptions.proxy=authorized.proxy;
      // The broker already recorded governed history/audit; construct only its approved replacement.
      return {runtime:await createConfiguredModelRuntime(authorized.model,approvedOptions),model:authorized.model};
    }
    console.info(JSON.stringify({ event: "model_fallback", role, reason, requested: notice.requested, effective: model }));
    try { options.onFallback?.(notice); } catch { /* Reporting must not fail the run it is about. */ }
    return { runtime: await createConfiguredModelRuntime(model, options), model, fallback: notice };
  }
}

/**
 * Construct fresh credentials per session so secrets never enter Pi's file-backed auth store. The
 * key goes into an in-memory store, never into ANTHROPIC_API_KEY, OPENAI_API_KEY or any other
 * environment variable, and the stored key wins over those variables if they are set.
 */
export async function createConfiguredModelRuntime(selected: ModelIdentifier & { thinkingLevel?: string }, options: ModelRuntimeOptions = {}): Promise<ModelRuntime> {
  if (options.proxy?.route !== undefined && options.apiKey === undefined) return createRoutedModelRuntime(selected, options, options.proxy, options.proxy.route);
  if (options.proxy !== undefined && options.apiKey === undefined) return createProxiedModelRuntime(selected, options, options.proxy);
  if (!isKeyedModelProvider(selected.provider)) return ModelRuntime.create({ refreshOnCreate: false });
  const provider = selected.provider;
  const { label, secretArnVariable } = KEYED_MODEL_PROVIDERS[provider];
  const environment = options.environment ?? process.env;
  const routing = provider === "openrouter" ? openRouterRouting(environment) : undefined;
  const runtime = await ModelRuntime.create({ refreshOnCreate: false, modelsPath: null, credentials: new InMemoryCredentialStore() });
  const model = requireKeyedModel(provider, selected.modelId);
  if (!model.reasoning && selected.thinkingLevel && selected.thinkingLevel !== "off") throw agentXError("CONFIG_INVALID", "the selected model does not support reasoning; set thinkingLevel to off");
  if (options.apiKey !== undefined && provider !== "openai") throw agentXError("CONFIG_INVALID", "a ChatGPT plan can run only OpenAI models");
  const key = options.apiKey === undefined ? await readProviderKey(provider, environment[secretArnVariable] ?? "", options.readSecret) : await options.apiKey();
  const { api, baseUrl } = TRANSPORTS[provider];
  const plan: ChatGptPlan | undefined = options.apiKey === undefined ? undefined
    : { apiKey: options.apiKey, ...(options.chatgptFallback === undefined ? {} : { fallback: options.chatgptFallback }) };
  runtime.registerProvider(provider, {
    baseUrl, api,
    models: runtime.getModels(provider).map((entry) => ({ ...entry, api, baseUrl, compat: requestCompat(provider, entry.compat) })),
    streamSimple: (entry, context, streamOptions) => safeProviderStream(provider, entry, context, streamOptions, routing, options.fetch, options.onUsage, plan),
  });
  try { await runtime.setRuntimeApiKey(provider, key); }
  catch { throw agentXError("RUNTIME_UNAVAILABLE", `${label} credentials could not be initialized`); }
  return runtime;
}

/**
 * DR-KEY-1: why the proxy key could not be obtained, kept on the error. Only an AgentXError's own words are kept (the worker's key source writes fixed words: the HTTP status and the control plane's
 * refusal code), bounded and printable; any other error (a transport's, whose text can name hosts or addresses) adds its name only. The key itself is never in either.
 */
function proxyKeyUnavailable(error: unknown): Error {
  // By shape, not class: the key source may be built against another copy of the contracts.
  const code = error instanceof Error && error.name === "AgentXError" ? (error as { code?: unknown }).code : undefined;
  const reason = typeof code === "string" && error instanceof Error && error.message.startsWith(`${code}: `) ? error.message.slice(code.length + 2) : error instanceof Error ? error.name : "unknown";
  const safe = reason.replace(/[^\x20-\x7e]/gu, " ").trim().slice(0, 160);
  return agentXError("RUNTIME_UNAVAILABLE", `the model proxy key could not be obtained${safe === "" ? "" : `: ${safe}`}`);
}

/**
 * A runtime whose models are the Claude models the proxy serves (rulings R21 and R29). Pi's own Bedrock transport
 * is replaced by `anthropic-messages` against the proxy, because that is the one route verified end to end; the
 * models keep Pi's Bedrock catalog ids, which the proxy's model list names exactly. The key is the task's proxy key.
 */
async function createProxiedModelRuntime(selected: ModelIdentifier & { thinkingLevel?: string }, options: ModelRuntimeOptions, proxy: ModelProxyOptions): Promise<ModelRuntime> {
  // The geography the model names (the proxy of an eu install serves eu.* profiles); a bare id is judged against the us profiles.
  const served = new Set(bedrockClaudeModelIds(proxyGeographyOfModelId(selected.modelId) ?? "us"));
  if (selected.provider !== "amazon-bedrock" || !served.has(selected.modelId)) {
    throw agentXError("CONFIG_INVALID", `model ${selected.modelId} is not available on this install`);
  }
  const runtime = await ModelRuntime.create({ refreshOnCreate: false, modelsPath: null, credentials: new InMemoryCredentialStore() });
  const model = runtime.getModel(selected.provider, selected.modelId);
  if (model === undefined) throw agentXError("CONFIG_INVALID", `model ${selected.modelId} is not available on this install`);
  if (!model.reasoning && selected.thinkingLevel && selected.thinkingLevel !== "off") throw agentXError("CONFIG_INVALID", "the selected model does not support reasoning; set thinkingLevel to off");
  const requestKey = typeof proxy.apiKey === "function" ? () => (proxy.apiKey as () => Promise<string>).call(proxy) : undefined;
  const initialKey = requestKey === undefined ? proxy.apiKey as string : await requestKey().catch((error: unknown) => {
    // A spent budget is the task's to end on, not a proxy fault.
    if (error instanceof ModelBudgetExhaustedError || error instanceof ModelNotAllowedError) throw error;
    throw proxyKeyUnavailable(error);
  });
  const api = "anthropic-messages";
  const guard = proxy.taskLimit === undefined ? undefined : new CallLimitGuard(proxy.taskLimit);
  runtime.registerProvider(selected.provider, {
    baseUrl: proxy.baseUrl, api,
    models: runtime.getModels(selected.provider).filter((entry) => served.has(entry.id))
      .map((entry) => ({ ...entry, api, baseUrl: proxy.baseUrl, compat: gatewayAnthropicCompat(undefined) })),
    streamSimple: (entry, context, streamOptions) => safeProviderStream("anthropic", entry, context, streamOptions, undefined, options.fetch, options.onUsage, undefined, proxyRequestKey(proxy), undefined, guard, true),
  });
  try { await runtime.setRuntimeApiKey(selected.provider, initialKey); }
  catch { throw agentXError("RUNTIME_UNAVAILABLE", "the model proxy key could not be initialized"); }
  return runtime;
}

/** Resolve the existing proxy key method against a request-local receiver; never mix a refreshed key with another answer's URL. */
function proxyRequestKey(proxy: ModelProxyOptions, api?: InvocationModelRoute["api"]): ((model: Model<Api>) => Promise<ProxyRequestKey>) | undefined {
  if (typeof proxy.apiKey !== "function") return undefined;
  const key = proxy.apiKey;
  return async (model) => {
    const request = { ...proxy };
    const apiKey = await key.call(request);
    model.baseUrl = api === undefined || api === "anthropic-messages" ? request.baseUrl : `${request.baseUrl.replace(/\/+$/u, "")}/v1`;
    // #1690: the address's own certificate authority, from the same answer as the address and the key.
    return { apiKey, ...(request.caCertificate === undefined ? {} : { caCertificate: request.caCertificate }) };
  };
}
/** One request's proxy credential, and (#1690) the authority of the address it goes to when the install issued that address's certificate. */
interface ProxyRequestKey { apiKey: string; caCertificate?: string }

/**
 * DEC 254f/254g: the most output tokens a routed call to a model other than Claude on the Anthropic Messages route (the model gateway's agent route, which translates it to Bedrock
 * Converse) may ask for. The gateway holds every non-Anthropic model name to its default output limit (64,000) unless it knows the model's own, and Pi asks for the catalog's whole limit
 * (zai.glm-5: 131,072). The gateway's offered-models answer carries no output limit (OfferedAgentModels is a list of names), so this default stands; a lower catalog limit stays. Claude
 * and every route on another API keep their catalog limit.
 */
export const GATEWAY_CONVERSE_MAX_OUTPUT_TOKENS = 64_000;
/** Claude by any of its names: the engine name (`claude-...`) or a Bedrock id or profile (`anthropic.claude-...`, `us.anthropic.claude-...`). Claude keeps its catalog limit on every route. */
const isClaudeFamilyCatalog = (catalog: string): boolean => isClaudeAgentModel(catalog) || /(?:^|[./])claude-/u.test(catalog);

/** What a model the installed catalogs do not know (a company's own) is given: no reasoning, no images, a modest window. */
const UNLISTED_ROUTED_MODEL = { reasoning: false, input: ["text"] as ("text" | "image")[], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128_000, maxTokens: 16_384 };

/**
 * The cost a routed model's usage is priced at: the gateway's own rates for this run (rate quote, else the signed run price), so Pi's usage figure is what the gateway settles. The catalog row is kept when the
 * gateway states nothing (a laptop run, an older broker) and for a company's own endpoint model, which the catalog does not know. A run priced from the pooled run price alone (no rate quote, no base band: a model with no band, or a band dropped on the way) is logged `hosted_cost_pooled`:
 * every call is then counted at the dearest rates (never below the gateway).
 */
async function gatewayRoutedCost(proxy: ModelProxyOptions, route: InvocationModelRoute, catalogCost: Model<Api>["cost"]): Promise<Model<Api>["cost"]> {
  if (proxy.localCatalogPricing === true || proxy.gatewayPricing === undefined) return catalogCost;
  try {
    const stated = await proxy.gatewayPricing();
    const found = stated === undefined ? undefined : gatewayModelCost({ rateQuote: stated.rateQuote, runPrice: stated.runPrice, now: Date.now() });
    if (found === undefined) return catalogCost;
    if (found.basis === "run_price_pooled") console.error(JSON.stringify({ event: "hosted_cost_pooled", model: route.alias }));
    return found.cost;
  } catch { return catalogCost; }
}

/**
 * A runtime whose one model is the route's (Task 27): the proxy alias, spoken in the route's API, with the limits of the
 * catalog entry the route names. Pi sends the alias as the request model and the proxy's key as the credential; the usage
 * record names the catalog entry, so a price list and the spend reports see the model and not the company's alias.
 */
async function createRoutedModelRuntime(selected: ModelIdentifier & { thinkingLevel?: string }, options: ModelRuntimeOptions, proxy: ModelProxyOptions, route: InvocationModelRoute): Promise<ModelRuntime> {
  const catalog = route.identity === undefined ? catalogModelByName(route.catalog)?.model : catalogModel(route.identity);
  const runtime = await ModelRuntime.create({ refreshOnCreate: false, modelsPath: null, credentials: new InMemoryCredentialStore() });
  const requestKey = typeof proxy.apiKey === "function" ? () => (proxy.apiKey as () => Promise<string>).call(proxy) : undefined;
  const initialKey = requestKey === undefined ? proxy.apiKey as string : await requestKey().catch((error: unknown) => {
    if (error instanceof ModelBudgetExhaustedError || error instanceof ModelNotAllowedError) throw error;
    throw proxyKeyUnavailable(error);
  });
  const origin = proxy.baseUrl.replace(/\/+$/u, "");
  const guard = proxy.taskLimit === undefined ? undefined : new CallLimitGuard(proxy.taskLimit);
  // Pi's Anthropic client adds /v1/messages itself; the OpenAI clients add /responses and /chat/completions to a base that ends in /v1.
  const baseUrl = route.api === "anthropic-messages" ? proxy.baseUrl : `${origin}/v1`;
  const identity = routeUsageIdentity(route);
  // A model no catalog knows takes the limits the gateway published for it (its live list row), else the modest guess.
  const base = catalog ?? (route.limits === undefined ? UNLISTED_ROUTED_MODEL : { ...UNLISTED_ROUTED_MODEL, contextWindow: route.limits.contextWindow, maxTokens: route.limits.maxOutputTokens });
  const cost = await gatewayRoutedCost(proxy, route, base.cost);
  runtime.registerProvider(ROUTE_PROVIDER, {
    baseUrl, api: route.api,
    models: [{
      id: route.alias, name: route.alias, api: route.api, baseUrl,
      reasoning: isGatewayChatModel(route) ? false : base.reasoning, input: isGatewayChatModel(route) ? ["text"] : base.input, cost, contextWindow: base.contextWindow,
      maxTokens: route.api === "anthropic-messages" && !isClaudeFamilyCatalog(route.catalog) ? Math.min(base.maxTokens, GATEWAY_CONVERSE_MAX_OUTPUT_TOKENS) : base.maxTokens,
      ...(catalog?.thinkingLevelMap === undefined ? {} : { thinkingLevelMap: catalog.thinkingLevelMap }),
      ...(catalog?.promptCache === undefined ? {} : { promptCache: catalog.promptCache }),
      compat: routeCompat(route.api, catalog?.api === route.api ? catalog.compat : undefined, route.catalog),
    }],
    streamSimple: (entry, context, streamOptions) => safeProviderStream(route.api === "anthropic-messages" ? "anthropic" : "openai", entry, context, streamOptions, undefined, options.fetch, options.onUsage, undefined, proxyRequestKey(proxy, route.api), { api: route.api, identity, pinnedToSource: () => isPinnedToQuotedSource(proxy) }, guard, true),
  });
  try { await runtime.setRuntimeApiKey(ROUTE_PROVIDER, initialKey); }
  catch { throw agentXError("RUNTIME_UNAVAILABLE", "the model proxy key could not be initialized"); }
  return runtime;
}

/**
 * The request a routed model gets: the shared rules of requestCompat, and no session-affinity header for a company's endpoint. A routed Anthropic-format model that
 * needs its earlier reasoning sent back (carriesUnsignedReasoning) also keeps its unsigned thinking blocks as thinking blocks. An Anthropic-format route is told not to manage effort per turn (gatewayAnthropicCompat).
 */
function routeCompat(api: InvocationModelRoute["api"], compat: unknown, catalogName: string) {
  // Every anthropic-messages route goes through the gateway, whose guard refuses Pi's managed-effort betas (CLAUDE-BETA-1207), so managed effort is off for all of them. That also covers a gateway chat model
  // (an Anthropic model listed under OpenRouter, which never thinks): a catalog row that manages effort per turn made Pi send `thinking: adaptive` even with reasoning off.
  if (api === "anthropic-messages") return { ...gatewayAnthropicCompat(compat), ...(carriesUnsignedReasoning(catalogName) ? { allowEmptySignature: true } : {}) };
  if (api === "openai-responses") return requestCompat("openai", compat);
  return { ...(compat as OpenAICompletionsCompat | undefined), sendSessionAffinityHeaders: false, supportsMidConvoSystemMessages: false };
}

function upstreamStream(provider: KeyedModelProvider, model: Model<Api>, context: TranscriptContext, options: SimpleStreamOptions, routing: Record<string, unknown> | undefined): AssistantMessageEventStream {
  if (provider === "anthropic") return anthropicMessagesStream(model as Model<"anthropic-messages">, context, options);
  if (provider === "openai") return openAIResponsesStream(model as Model<"openai-responses">, context, options);
  return openAICompletionsStream(model as Model<"openai-completions">, context, {
    ...options, maxRetries: 0,
    onPayload: async (payload, selected) => {
      const transformed = await options.onPayload?.(payload, selected) ?? payload;
      const request = { ...(transformed as Record<string, unknown>), model: model.id, provider: routing };
      // Caller hooks cannot opt into automatic model escalation.
      delete (request as Record<string, unknown>).models;
      delete (request as Record<string, unknown>).route;
      return request;
    },
  });
}

/** The model an SSE event says served the request: OpenRouter and OpenAI chunks, Anthropic's message_start, OpenAI's response events. */
function eventModel(data: { model?: unknown; message?: { model?: unknown }; response?: { model?: unknown } }): unknown {
  return data.model ?? data.message?.model ?? data.response?.model;
}

/** A call, on ANY source, that got no answer and no status (the gateway cut it, or the connection broke) and is not proven unsent (`connectionNeverMade`): not sent again, so it is never charged twice. It ends with these plain words, which Pi's retry list does not match. */
export const CUT_BEFORE_ANSWER_WORDS = "The connection to the model was cut before it answered. Nothing was lost; retry the step.";

/**
 * Whether this run's calls are pinned to ONE source, read from what pays for the run (the quote's source), never from the model's name. The gateway settles a 5xx at zero on EVERY source (Rovara AI, a company's own Anthropic, Bedrock, OpenAI or
 * OpenRouter key, an endpoint: RETRY-PARITY-1204), so who pays no longer decides whether a send is safe. What still decides is the signed run price: only a run price for the same source and provider pins every call to the quoted source (the gateway
 * refuses a call admitted on any other, `runPriceDenial`); without one a company's saved fallback could put a send on another key or source. A run price that is missing or partial, or a quote that is present and does not match it, is not a yes (see `transientGatewayFault`).
 */
async function isPinnedToQuotedSource(proxy: ModelProxyOptions): Promise<boolean> {
  try {
    const stated = await proxy.gatewayPricing?.();
    const source = stated?.rateQuote?.source;
    const grant = stated?.runPrice;
    // The signed run price is what pins the run: the gateway refuses a call admitted on any other source (`runPriceDenial`). The quote is a second witness, not a second condition: a run with NO quote (its read failed, or the
    // model has none) is still pinned by its run price, so a transient provider answer is not turned into a blocked task by a missing quote (PROVIDER-RETRY-1208). A quote that IS there must agree with the run price.
    if (grant === undefined || typeof grant.sourceId !== "string" || grant.sourceId === "" || typeof grant.provider !== "string" || grant.provider === "") return false;
    if (stated?.rateQuote === undefined) return true;
    if (source === undefined || typeof source.id !== "string" || grant.sourceId !== source.id || typeof source.provider !== "string" || grant.provider !== source.provider) return false;
    return source.kind === "rovara_ai" || source.kind === "company_key";
  } catch { return false; }
}

/** A call through the model proxy that failed before ANY response: no status, no stream begun, and not stopped by the caller (the gateway cut it, or the connection broke). */
function cutBeforeAnswerOf(reason: string, viaProxy: boolean, status: number | undefined, began: boolean): boolean {
  return viaProxy && reason !== "aborted" && status === undefined && !began;
}

/**
 * NOSTATUS-FAILSAFE-1204: the system errors that prove the connection to the gateway was NEVER MADE, so not one byte of the request left this process and nothing can have reached the provider: DNS did not answer (`ENOTFOUND`,
 * `EAI_AGAIN`), the connect was refused or the network or host is unreachable (`ECONNREFUSED`, `ENETUNREACH`, `EHOSTUNREACH`; all come from `connect()` itself), or undici's connect timed out (`UND_ERR_CONNECT_TIMEOUT`, which covers the
 * TCP and TLS handshake, before any request is written). A reset, a closed socket, a headers or body timeout, `ETIMEDOUT` (also a live connection's), a TLS error and an unknown error are NOT here: the request may have been sent.
 */
const CONNECTION_NEVER_MADE_CODES: ReadonlySet<string> = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);
/** The system calls that can only fail before a connection exists (Node sets `syscall` on the error: `connect`, or `getaddrinfo` for DNS). */
const NEVER_MADE_SYSCALLS: ReadonlySet<string> = new Set(["connect", "getaddrinfo"]);
/**
 * Whether a fetch error proves the connection was never made (see CONNECTION_NEVER_MADE_CODES), read from its `code`, then its `cause` chain (Node's `fetch failed` carries the system error as `cause`). A set of attempts (an
 * `AggregateError`, from trying several addresses) counts only when EVERY attempt is such an error. It fails closed: no code, an unknown code or a chain too deep to read is false.
 */
function connectionNeverMade(error: unknown, depth = 0): boolean {
  if (depth > 4 || error === null || typeof error !== "object") return false;
  const { errors, code, cause } = error as { errors?: unknown; code?: unknown; cause?: unknown };
  if (Array.isArray(errors)) return errors.length > 0 && errors.every((one) => connectionNeverMade(one, depth + 1));
  if (typeof code === "string") {
    if (!CONNECTION_NEVER_MADE_CODES.has(code)) return false;
    // A system error counts only when it came from `connect()` or the name lookup: `EHOSTUNREACH` or `ECONNREFUSED` can also be raised by a read or write on a connection that was already made (syscall `read`, `write`). A missing syscall is not proof.
    return code === "UND_ERR_CONNECT_TIMEOUT" || NEVER_MADE_SYSCALLS.has((error as { syscall?: unknown }).syscall as string);
  }
  return connectionNeverMade(cause, depth + 1);
}

/**
 * Two bounded retries, one function, and the rule for each.
 *
 * NOSTATUS-FAILSAFE-1204: a call that failed with NO HTTP status (a reset, a timeout, DNS, or the gateway cutting a call whose run price expired) is sent again ONLY when the fetch error itself proves the connection was never made
 * (`connectionNeverMade`: DNS, refused, unreachable, connect timeout), so not a byte of the request left and nothing can have reached the provider or been held. The stream is opened and its FIRST event read; when that is such an error
 * `retryable` accepts (nothing reached Pi), it is opened ONCE more on a fresh key and price. Every other no-status failure is one send, on every source alike (the company's own key included: the first call may have been billed, and a
 * second would bill twice), and ends in the plain CUT_BEFORE_ANSWER_WORDS. It once retried a cut call on a company's own key (INFRA-BETA-1202); a reset says nothing about whether the first call was billed, so that retry is gone.
 *
 * G1204-87: a gateway 5xx (500, 502, 503, 504: one Bedrock 500 came back as `provider_error` 502 and failed a whole planning step) is tried again, at most `GATEWAY_5XX_RETRY.retriesMax` more times, waiting `GATEWAY_5XX_RETRY.delaysMs` before each (a test shortens the waits).
 * `transientGatewayFault` holds that rule. A 4xx (a refused key, a budget stop, a refusal of the request), a model the gateway does not offer, a 429 and anything after the answer began are never sent again here.
 */
async function openWithRetry(
  open: () => Promise<AssistantMessageEventStream>,
  retryable: (event: AssistantMessageEvent, retried: number) => boolean | Promise<boolean>,
  pause: (retried: number) => Promise<void> = async () => undefined,
): Promise<{ upstream: AssistantMessageEventStream; events: AsyncIterator<AssistantMessageEvent>; first: IteratorResult<AssistantMessageEvent> }> {
  let upstream = await open();
  let events = upstream[Symbol.asyncIterator]();
  let first = await events.next();
  for (let retried = 0; first.done !== true && await retryable(first.value, retried); retried += 1) {
    await pause(retried);
    upstream = await open();
    events = upstream[Symbol.asyncIterator]();
    first = await events.next();
  }
  return { upstream, events, first };
}

/** G1204-87: the most times a gateway 5xx is sent again, and the wait before each (short: the planning deadline and the stall limit bound the whole step). */
/** The model gateway marks its own 502 for a call it had sent and could not finish before any head (model-gateway/server.ts CHARGED_FAULT_HEADER; a test pins the two names equal). */
export const CHARGED_FAULT_HEADER = "x-rovara-call-charged";
/** The model gateway marks a 5xx that left nothing charged (model-gateway/server.ts RELEASED_FAULT_HEADER; a test pins the two names equal). Only a 5xx with this mark is sent again: one without it may come from a load balancer in front of the gateway, or be a call that was sent and charged. */
export const RELEASED_FAULT_HEADER = "x-rovara-call-released";
/**
 * PLATFORM-SAFETY (finding 8/9): a busy provider failed a step after about three seconds (two tries, no jitter), so a Bedrock throttle across many tasks failed them all together. Now five more tries with a doubling wait, each wait
 * jittered to between half and all of its length (so tasks that were throttled together do not come back together), at most about 30 seconds in all. The caller's own signal and deadline still cut any wait short.
 */
export const GATEWAY_5XX_RETRY: { readonly retriesMax: number; delaysMs: readonly number[] } = { retriesMax: 5, delaysMs: [1_000, 2_000, 4_000, 8_000, 15_000] };
/**
 * BUSY-RETRY-1209: the gateway marks its OWN overrun-busy 429 ("one overrun-capable call in flight per company", model-gateway/server.ts OVERRUN_BUSY_HEADER; a test pins the two names equal). That call was refused before any hold, key or provider
 * byte: nothing was reserved, sent or charged, so the same request is sent once more after `OVERRUN_BUSY_RETRY.delayMs`. A provider's 429 never carries the mark and keeps its own rules (PROVIDER_ERROR_HEADER). The wait is the one the caller's own
 * deadline (the Slack router's 4 s cap) and stop signal bound.
 */
export const OVERRUN_BUSY_HEADER = "x-rovara-overrun-busy";
export const OVERRUN_BUSY_RETRY: { readonly retriesMax: number; delayMs: number } = { retriesMax: 1, delayMs: 1_000 };
/** The server faults of the gateway or the provider behind it that are worth another try: Bedrock's 500 comes back as the gateway's 502, an outage as 503 or 504. */
const TRANSIENT_GATEWAY_STATUSES: readonly number[] = Object.freeze([500, 502, 503, 504]);
/**
 * PROVIDER-RETRY-1208: the gateway tells a provider's error answer apart by ONE fixed header (model-gateway/server.ts PROVIDER_ERROR_HEADER; a test pins the two names equal). `transient`: the provider answered a busy or
 * failing head (a 500/502/503/504/529, or a 429 throttle on any source that is not a spent quota) and nothing was charged. `rejected`: the provider answered any other error head (a 400 it refused, a refused key): the same request is refused again, and a
 * gateway 502 of that kind is NEVER sent again. No header: not a provider answer (the gateway's own fault), and the released mark alone decides. The header carries no provider text.
 */
export const PROVIDER_ERROR_HEADER = "x-rovara-provider-error";
/** The statuses a `transient` provider answer reaches the caller as: the gateway's 502 (a provider 5xx, or an Anthropic, OpenAI, OpenRouter or endpoint throttle), its own 503, and a Bedrock throttle's 429. */
const TRANSIENT_PROVIDER_ANSWER_STATUSES: readonly number[] = Object.freeze([429, 500, 502, 503, 504]);
/** The plain words after the retries ran out on a busy provider (the UI maps the monitor's `provider-outage ProviderBusy` for it). It does not match Pi's own retry list, so Pi never sends the step again on top. */
export const PROVIDER_BUSY_WORDS = "The AI provider was busy. Retry the step.";
/** The stable token the model-call note carries for those words (letters only, so it passes the failure-signal allow-list): class `provider-outage`, signal `ProviderBusy`. */
export const PROVIDER_BUSY_SIGNAL = "ProviderBusy";

/**
 * Whether a failed call is a transient gateway fault to send again. Only an answer with one of `TRANSIENT_GATEWAY_STATUSES`, on the hosted gateway route (not a ChatGPT plan, not a direct provider key), before any of the answer began.
 * COST: a call that failed with a 5xx has no output and nothing was used, so a second send adds no spend. The gateway releases the hold of a 5xx on EVERY source alike: Rovara AI (`rovaraProviderFailure`, model-gateway/rovara-ai-call.ts), a
 * company's own Bedrock connection, OpenAI key, OpenRouter key, endpoint and own Anthropic key (`providerFailure` in model-gateway/server.ts; the own Anthropic key was the one source that booked its hold before RETRY-PARITY-1204). So the rule is
 * the same for every source; the only source check left is that the run is pinned to the one source its quote names (`isPinnedToQuotedSource`), so a retry never moves the call to another key or source, and it fails closed: a quote or run price
 * that is missing or does not match is one send. A failure AFTER any token or tool call came (`began`) is never sent again: its reported usage is counted once by the gateway.
 * FAIL-SAFE: only a 5xx the gateway marked released (RELEASED_FAULT_HEADER: nothing sent, or an error head whose hold it released) is sent again; an unmarked 5xx (a load balancer's, or a charged one) is one send.
 */
async function transientGatewayFault(input: { routed: { pinnedToSource?: () => Promise<boolean> } | undefined; plan: boolean; status: number | undefined; began: boolean; charged: boolean; released: boolean; providerError?: string | undefined }): Promise<boolean> {
  if (input.routed === undefined || input.plan || input.began || input.charged || input.status === undefined) return false;
  // PROVIDER-RETRY-1208: a provider's error answer is judged by what the gateway said of it. `rejected` (a 400 it refused, a refused key) is never sent again, whatever status it was passed on as; `transient` (busy, failing,
  // throttled; nothing charged: the gateway marks nothing else) is sent again. Without the header the old rule stands: only a 5xx the gateway marked released (its own fault, nothing sent).
  if (input.providerError === "rejected") return false;
  if (input.providerError === "transient" ? !TRANSIENT_PROVIDER_ANSWER_STATUSES.includes(input.status) : !input.released || !TRANSIENT_GATEWAY_STATUSES.includes(input.status)) return false;
  return await input.routed.pinnedToSource?.() === true;
}

/** Whether an answer is the hosted gateway's own overrun-busy 429 (its fixed mark, on a 429). `trusted`: the call went to Rovara's gateway; a provider or proxy reached with the company's own key is never believed. */
function isOverrunBusy(response: Response, trusted: boolean): boolean {
  return trusted && response.status === 429 && response.headers.get(OVERRUN_BUSY_HEADER) === "1";
}

/** A wait between half its length and all of it (equal jitter): never longer than the schedule says, so the bound stands. */
export function jittered(delayMs: number, random: () => number = Math.random): number {
  return Math.round(delayMs * (0.5 + 0.5 * random()));
}

/** The wait before a send again: the busy answer's own short wait, else the 5xx backoff. */
function retryWaitMs(overrunBusy: boolean, retried: number): number {
  return overrunBusy ? OVERRUN_BUSY_RETRY.delayMs : jittered(GATEWAY_5XX_RETRY.delaysMs[retried] ?? 0);
}

/** Whether the overrun-busy answer is sent once more: the answer was the gateway's mark, before any output, uncharged, and the one retry is not yet used. */
function overrunBusyRetryDue(input: { busy: boolean; retried: number; began: boolean; charged: boolean }): boolean {
  return input.busy && input.retried < OVERRUN_BUSY_RETRY.retriesMax && !input.began && !input.charged;
}

/** What the gateway said of a provider's error answer (PROVIDER_ERROR_HEADER): `transient`, `rejected`, or nothing (a word it does not know is nothing). */
function providerErrorOf(response: Response): "transient" | "rejected" | undefined {
  const said = response.headers.get(PROVIDER_ERROR_HEADER);
  return said === "transient" || said === "rejected" ? said : undefined;
}

/** Whether the call ended on a provider the gateway called busy (`transient`) before any output: a throttle the gateway worded as a used-up quota keeps the quota words. */
function stayedBusy(providerError: string | undefined, began: boolean, status: number | undefined, quotaUsedUp: boolean): boolean {
  return providerError === "transient" && !began && status !== undefined && (status >= 500 || !quotaUsedUp);
}

/** Waits `ms` or until the caller stops the call, whichever is first. */
const waitUnlessStopped = (ms: number, signal: AbortSignal | undefined): Promise<void> => new Promise((resolve) => {
  if (signal?.aborted === true) { resolve(); return; }
  const timer = setTimeout(() => { signal?.removeEventListener("abort", stop); resolve(); }, ms);
  const stop = () => { clearTimeout(timer); resolve(); };
  signal?.addEventListener("abort", stop, { once: true });
});

/** An iterator's first step, already taken, followed by the rest. */
async function* replayed<T>(first: IteratorResult<T>, rest: AsyncIterator<T>): AsyncGenerator<T> {
  if (first.done === true) return;
  try {
    yield first.value;
    for (let next = await rest.next(); next.done !== true; next = await rest.next()) yield next.value;
  } finally {
    await rest.return?.();
  }
}

/** A routed call that holds tool calls or results and declares no tools (tool-history.ts). Never sent. */
class ToolDeclarationsMissing extends Error {}

/** Whether a hosted-gateway 502 (the gateway route, not a ChatGPT plan) is its fixed "the AI provider refused this request" answer (read, matched whole, never kept). */
async function providerRefusedOf(response: Response, api: string | undefined, plan: unknown): Promise<boolean> {
  return api === "anthropic-messages" && plan === undefined && response.status === 502 && gatewayProviderRefusedBody((await response.clone().text().catch(() => "")).slice(0, 65_536));
}

/** What the failed call is called in its fixed sentences: a routed model is a company's source, whichever API it speaks, so it is not named after a provider it may not be. */
const sourceLabel = (provider: KeyedModelProvider, routed: boolean): string => routed ? "Model source" : KEYED_MODEL_PROVIDERS[provider].label;

async function installPauseOf(response: Response, routed: boolean, chatgpt: boolean): Promise<boolean> {
  if (response.status !== 403 || !routed || chatgpt) return false;
  return isRovaraAiPaused(response.status, (await response.clone().text().catch(() => "")).slice(0, 65_536));
}

/**
 * LIMIT-001: the thinking budget Pi ADDS to `max_tokens` for this call: an Anthropic Messages call with a reasoning level on a model without adaptive thinking (pi-ai anthropic-messages `streamSimple`, which only
 * looks at `options.reasoning` and the model's `forceAdaptiveThinking`). Adaptive thinking and the OpenAI APIs count reasoning inside `max_tokens`: none.
 */
function budgetThinkingOf(provider: KeyedModelProvider, model: Model<Api>, options: SimpleStreamOptions | undefined): number | undefined {
  if (provider !== "anthropic" || !options?.reasoning || (model.compat as { forceAdaptiveThinking?: unknown } | undefined)?.forceAdaptiveThinking === true) return undefined;
  return thinkingBudgetOf(options.reasoning, options.thinkingBudgets);
}
/**
 * LIMIT-001: the request with its output cap tightened to the room the task's limit leaves (a call with room to spare is left as it is). With budget-based thinking the cap is split: the budget gets `thinkingTokens` and
 * the request asks for the rest, so the `max_tokens` Pi sends (their sum) is the cap, never the cap plus a budget.
 */
function withOutputCap(options: SimpleStreamOptions | undefined, cap: CallOutputCap | undefined): SimpleStreamOptions | undefined {
  if (cap?.limited !== true) return options;
  const level = cap.thinkingTokens === undefined ? undefined : thinkingBudgetLevel(options?.reasoning);
  if (level === undefined || cap.thinkingTokens === undefined) return { ...options, maxTokens: cap.maxTokens };
  return { ...options, maxTokens: cap.maxTokens - cap.thinkingTokens, thinkingBudgets: { ...options?.thinkingBudgets, [level]: cap.thinkingTokens } };
}
/** The cap's figures for the usage record, when the limit tightened it. */
const cappedRecord = (cap: CallOutputCap | undefined): { outputCap?: { maxTokens: number; wantedMaxTokens: number } } =>
  cap?.limited === true ? { outputCap: { maxTokens: cap.maxTokens, wantedMaxTokens: cap.wantedMaxTokens } } : {};
/** An answer cut short by the cap the limit set is marked on its message, so the worker writes it into the task's events (evidence); one cut by the model's own maximum is not marked. */
function markOutputCapped(message: AssistantMessage, cap: CallOutputCap | undefined): void {
  if (cap?.limited === true && message.stopReason === "length") (message as { outputCappedByLimit?: { maxTokens: number; wantedMaxTokens: number } }).outputCappedByLimit = { maxTokens: cap.maxTokens, wantedMaxTokens: cap.wantedMaxTokens };
}
function safeProviderStream(provider: KeyedModelProvider, model: Model<Api>, context: TranscriptContext, options: SimpleStreamOptions | undefined, routing: Record<string, unknown> | undefined, transport: typeof fetch = fetch, onUsage = (record: Record<string, unknown>) => console.info(JSON.stringify(record)), plan?: ChatGptPlan, proxyKey?: (model: Model<Api>) => Promise<ProxyRequestKey>,
  /** A routed model (Task 27): its API, which picks the client, and the catalog identity its usage is reported under. */
  route?: { api: InvocationModelRoute["api"]; identity: ModelIdentifier; /** Whether the gateway settles a 5xx of this run at zero (see isPinnedToQuotedSource). */ pinnedToSource?: () => Promise<boolean> },
  /** LIMIT-001: the task limit, checked before every call (call-limit.ts); only a proxied runtime has one. */ guard?: CallLimitGuard,
  /** The call goes to Rovara's model gateway (a proxied or routed runtime), not to a provider with the company's own key. */ viaGateway?: boolean) {
  model = { ...model };
  const output = createAssistantMessageEventStream();
  const chatgpt = plan !== undefined;
  let failureStatus: number | undefined;
  // The gateway's own 502 for a call it had sent and could not finish before any head (it settled that call at the hold or an estimate): never sent again (CHARGED_FAULT_HEADER).
  let failureCharged = false;
  // The gateway said this 5xx left nothing charged (RELEASED_FAULT_HEADER): the only 5xx that is sent again.
  let failureReleased = false;
  // What the gateway said of a provider's error answer (PROVIDER_ERROR_HEADER): `transient`, `rejected`, or nothing.
  let failureProviderError: string | undefined;
  // BUSY-RETRY-1209: the latest answer is the gateway's own overrun-busy 429 (OVERRUN_BUSY_HEADER): refused before any hold, so nothing was charged. Read only on a call to Rovara's gateway (`viaGateway`, no plan): a provider or
  // proxy reached with the company's own key could send the same header, and is never trusted for it.
  let failureOverrunBusy = false;
  const trustsBusyMark = viaGateway === true && !chatgpt;
  // The fetch to the gateway threw an error that proves the connection was never made (connectionNeverMade): nothing was sent, so the call is sent once more.
  let failureNeverSent = false;
  // Set when the proxy answered 422 budget_exceeded. The response is returned to Pi untouched rather than thrown: the
  // Anthropic client retries a thrown fetch error but never a 422, and Pi then reports an error, which safeError words.
  let exhausted: ModelBudgetScope | undefined;
  // By how much the call passed that limit, when the gateway said so (a call on the customer's own key is checked after it runs).
  let exhaustedOver: number | undefined;
  let exhaustedFigures: TaskFiguresRead | undefined;
  let refusal: ChatGptFallbackReason | undefined;
  // Set when the model proxy answered 403 because Amazon Bedrock refused the model for this account (not a key or permission problem): the error then says so in its own fixed words.
  let notEnabled = false;
  // Set when the model gateway answered 400 because it does not offer the routed model (DEC 254g).
  let notOffered = false;
  // Set when the model gateway answered 429 in its fixed quota sentence (a Bedrock throttle: the model's AWS quota is used up or set to 0).
  let quotaUsedUp = false;
  // Set while the latest answer is the model gateway's 502 in its fixed "the AI provider refused this request" sentence (the provider called the request itself invalid). It only words the end of the call; whether a send is
  // sent again is decided elsewhere (what the gateway says of a provider error answer, see `transientGatewayFault`), never by this.
  let providerRefused = false;
  let installPaused = false;
  // Set once a response whose stream may carry content was handed on (an OK answer with a body). An error before it is a call that failed BEFORE any response: the provider returned nothing, with or
  // without an HTTP status, and the failed message says so by a stable code (`markFailedBeforeResponse`), never by its words.
  let streamBegan = false;
  // Set when the model gateway answered 409 `run_price_authorization_required`: the run's price authorization no longer fits the call. A stop, never a retry (see observedFetch).
  let runPriceRefused: string | undefined;
  // Set when the model gateway answered one of its fixed company stops (GATEWAY_STOPS; today 403 `company_limit_not_set`, DEC 254zzz491). A stop, never a retry, in Code's fixed sentence (never the gateway's body).
  let gatewayStop: GatewayStopCode | undefined;
  const errorText = (ordinary: string): string => installPaused ? ROVARA_AI_PAUSED_MESSAGE : runPriceRefused ?? (gatewayStop !== undefined ? GATEWAY_STOPS[gatewayStop].message : providerRefused && failureStatus === 502 && options?.signal?.aborted !== true ? `${sourceLabel(provider, route !== undefined)} request failed; ${PROVIDER_REFUSED_DETAIL}` : ordinary);
  let returnedModel: string | undefined;
  let returnedProvider: string | undefined;
  // #1690: set per request from the proxy key's answer: the address's origin, trusting only its own authority. Otherwise the ordinary transport.
  let pinned: typeof fetch | undefined;
  const observedFetch: typeof fetch = async (input, init) => {
    let response: Response;
    try { response = await (pinned ?? transport)(input, init); } catch (error) { failureNeverSent = connectionNeverMade(error); throw error; }
    installPaused = await installPauseOf(response, route !== undefined, plan !== undefined);
    if (!response.ok) { failureStatus = response.status; failureCharged = response.headers.get(CHARGED_FAULT_HEADER) === "1"; failureReleased = response.headers.get(RELEASED_FAULT_HEADER) === "1"; failureProviderError = providerErrorOf(response); failureOverrunBusy = isOverrunBusy(response, trustsBusyMark); }
    // The proxy's body is read for a 422 only (never a stream), classified and dropped.
    if (response.status === 422) ({ scope: exhausted, over: exhaustedOver, figures: exhaustedFigures } = await readBudgetRefusal(response, exhausted, exhaustedOver, exhaustedFigures));
    // A ChatGPT refusal is told apart by its body, which is read here and never kept, logged or shown.
    if (!response.ok && plan?.fallback !== undefined) refusal = chatGptRefusal(response.status, (await response.clone().text().catch(() => "")).slice(0, 65_536));
    // DR-KEY-1 (B): the model proxy's 403 body is read (matched, never kept) to tell a model the account cannot use from a refused key.
    if (response.status === 403 && proxyKey !== undefined && plan === undefined) notEnabled = modelNotEnabledBody((await response.clone().text().catch(() => "")).slice(0, 65_536)) || notEnabled;
    // DEC 254g: the model gateway is the authority on which models it offers. Its 400 for a model it does not offer is read (matched against its fixed words, never kept) so the step fails as "model not offered".
    if (response.status === 400 && route?.api === "anthropic-messages" && plan === undefined) notOffered = gatewayModelNotOfferedBody((await response.clone().text().catch(() => "")).slice(0, 65_536)) || notOffered;
    // The gateway's fixed 429 quota answer is read (matched against its exact words, never kept) on the hosted gateway route only; any other 429 stays the generic rate limit.
    if (response.status === 429 && route?.api === "anthropic-messages" && plan === undefined) quotaUsedUp = gatewayQuotaBody((await response.clone().text().catch(() => "")).slice(0, 65_536)) || quotaUsedUp;
    // The gateway's fixed 502 for a request the provider refused as invalid is read (matched against its exact words, never kept) on the hosted gateway route only; any other 502 stays an outage.
    providerRefused = await providerRefusedOf(response, route?.api, plan);
    // The gateway's 409 for a run whose price authorization no longer fits the call is a STOP: the same grant is refused again. The body is matched (never kept) on the hosted gateway route only. The
    // answer is handed on with `x-should-retry: false` so the Anthropic client does not retry it, and its error text is the fixed sentence, which Pi's retry list does not match: one call, no retry.
    runPriceRefused = await runPriceRefusalOf(response, route !== undefined && plan === undefined);
    // The gateway's 403 for a company with no monthly AI limit is a STOP too (matched, never kept, hosted gateway route only), handed on the same way so the client does not retry it. Any other 403 is unchanged.
    gatewayStop = isGatewayStopStatus(response.status) && route !== undefined && plan === undefined && !installPaused ? gatewayStopBody(response.status, (await response.clone().text().catch(() => "")).slice(0, 65_536)) : undefined;
    if (runPriceRefused !== undefined || gatewayStop !== undefined) {
      const headers = new Headers(response.headers);
      headers.set("x-should-retry", "false");
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    }
    if (!response.ok || !response.body) return response;
    streamBegan = true;
    // Observe only the serving model and router provider identifiers; never record request/response bodies.
    const decoder = new TextDecoder();
    let pending = "";
    const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        pending += decoder.decode(chunk, { stream: true });
        const lines = pending.split("\n");
        pending = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.startsWith("data: ") || line.includes("[DONE]")) continue;
          try {
            const data = JSON.parse(line.slice(6)) as { provider?: unknown; model?: unknown; message?: { model?: unknown }; response?: { model?: unknown } };
            const served = eventModel(data);
            if (typeof served === "string" && /^[A-Za-z0-9._:/@+=-]{1,256}$/.test(served)) returnedModel = served;
            if (provider === "openrouter" && typeof data.provider === "string" && /^[A-Za-z0-9 ._:/-]{1,128}$/.test(data.provider)) returnedProvider = data.provider;
          } catch { /* Incomplete or non-JSON events are handled by Pi. */ }
        }
        if (pending.length > 1_048_576) pending = "";
        controller.enqueue(chunk);
      },
    }));
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
  /** The rest of this request, and every later one, on the fallback; told once, with why. */
  const fallBack = async (fallback: ChatGptFallback, reason: ChatGptFallbackReason) => {
    if (fallback.reason === undefined) {
      let authorization = fallbackAuthorizations.get(fallback);
      if (authorization === undefined) {
        authorization = (async () => {
          await fallback.authorize?.(reason);
          fallback.reason = reason;
          try { fallback.onFallback(reason); } catch { /* Reporting must not fail the request it is about. */ }
        })();
        fallbackAuthorizations.set(fallback, authorization);
      }
      try { await authorization; } catch (error) {
        if (fallbackAuthorizations.get(fallback) === authorization) fallbackAuthorizations.delete(fallback);
        throw error;
      }
    }
    const rest = { ...options };
    delete rest.apiKey;
    const replacement = await fallback.stream(context, rest);
    for await (const event of replacement) output.push(event);
    output.end(await replacement.result());
  };
  void (async () => {
    try {
      // DEC 243c: a routed model may be served through Converse, which refuses tool calls and results without declared tools. Such a call is refused here, before a key is asked for or anything is sent.
      if (route !== undefined && toolBlocksWithoutTools(context)) throw new ToolDeclarationsMissing();
      // LIMIT-001: before a key is asked for or anything is sent, a call that could carry the task past its limit is refused with the limit's own stop (a limit smaller than one call makes no call).
      const outputCap = await guard?.check({ rates: model.cost, maxTokens: options?.maxTokens, modelMaxTokens: model.maxTokens, context, thinkingBudget: budgetThinkingOf(provider, model, options) });
      // Near the limit the call's output is capped to the room left, so what it can cost is within the room (never above what the call would have had).
      options = withOutputCap(options, outputCap);
      if (plan?.fallback?.reason !== undefined) return await fallBack(plan.fallback, plan.fallback.reason);
      // A ChatGPT task's token is asked for each time, so a refreshed one replaces an expiring one. A token the
      // control plane will not give (the connection was revoked) sends the request to the fallback.
      let key: { apiKey?: string } = {};
      if (plan !== undefined) {
        try { key = { apiKey: await plan.apiKey() }; }
        catch (error) {
          if (plan.fallback === undefined) throw error;
          return await fallBack(plan.fallback, "revoked");
        }
      }
      // BEDROCK-BUILD-400-1207: an Anthropic-format call to the model gateway of a model that checks thinking blocks (Claude 5.5 and later) sends a thinking block only under the prompt and tools it was made under (thinking-binding.ts); the stored transcript is not changed.
      const sentTranscript = transcriptSentTo(provider, viaGateway, route, model, context);
      const open = async () => {
        // Each send starts with no failure status: a retry that answers must not carry the status of the send before it.
        failureStatus = undefined; failureCharged = false; failureReleased = false; failureProviderError = undefined; failureOverrunBusy = false; failureNeverSent = false;
        // A proxy key is asked for each time too: it is minted for an hour, and a task can run longer.
        if (proxyKey !== undefined) {
          const proxied = await proxyKey(model);
          key = { apiKey: proxied.apiKey };
          pinned = proxied.caCertificate === undefined ? undefined : pinnedOriginFetch(model.baseUrl, proxied.caCertificate, transport);
        }
        // ChatGPT requests are not retried here: a plan's limit does not lift in seconds, and the fallback is ready. Pi asks the provider's client for no retry of its own, so a gateway 5xx is sent again only by `openWithRetry` below, counted and bounded.
        // Pi 1.4+ hands each request an identity: a detailed User-Agent and, while install telemetry is on, attribution to Pi (OpenRouter's HTTP-Referer and X-OpenRouter-Title, and the like). Rovara's settings turn
        // telemetry off, and the attribution is dropped here as well, so no request announces Pi whatever a caller's settings say.
        const upstreamOptions = { ...options, ...key, ...(plan === undefined ? {} : { maxRetries: 0 }), identity: { ...options?.identity, attribution: null }, fetch: observedFetch };
        return route?.api === "openai-completions" ? openAICompletionsStream(model as Model<"openai-completions">, context, upstreamOptions)
          : upstreamStream(provider, model, sentTranscript, upstreamOptions, routing);
      };
      // NOSTATUS-FAILSAFE-1204 (comment at openWithRetry): a call with no status is tried once more only when its connection was provably never made; any other is one send (CUT_BEFORE_ANSWER_WORDS), on every source.
      // G1204-87: a gateway 5xx is tried again, at most GATEWAY_5XX_RETRY.retriesMax times, after a short wait (it costs nothing: see transientGatewayFault).
      const stopped = () => options?.signal?.aborted === true;
      const { upstream, first, events } = await openWithRetry(open, async (event, retried) => {
        if (event.type !== "error" || stopped()) return false;
        // BUSY-RETRY-1209: the gateway's own overrun-busy 429 (nothing held, sent or charged) is sent once more after a short wait, on every source: it is refused before the source is read, so no pin is needed.
        if (overrunBusyRetryDue({ busy: failureOverrunBusy, retried, began: streamBegan, charged: failureCharged })) return true;
        if (retried < GATEWAY_5XX_RETRY.retriesMax && await transientGatewayFault({ routed: route, plan: plan !== undefined, status: failureStatus, began: streamBegan, charged: failureCharged, released: failureReleased, providerError: failureProviderError })) return true;
        return retried === 0 && failureNeverSent && cutBeforeAnswerOf(event.reason, proxyKey !== undefined && plan === undefined, failureStatus, streamBegan);
      }, async (retried) => {
        await waitUnlessStopped(retryWaitMs(failureOverrunBusy, retried), options?.signal);
        // Stopped during the wait: nothing more is asked for or sent (the catch below ends the call as stopped).
        if (stopped()) throw new Error("the call was stopped");
      });
      let started = false;
      for await (const event of replayed(first, events)) {
        // Pi's first event comes only once OpenAI accepted the request, so an error first means nothing reached Pi yet.
        if (!started && event.type === "error" && refusal !== undefined && plan?.fallback !== undefined && event.reason !== "aborted") {
          return await fallBack(plan.fallback, refusal);
        }
        started = true;
        if (event.type === "error") {
          const cutBeforeAnswer = cutBeforeAnswerOf(event.reason, proxyKey !== undefined && plan === undefined, failureStatus, streamBegan);
          event.error.errorMessage = errorText(cutBeforeAnswer ? CUT_BEFORE_ANSWER_WORDS : safeError(provider, event.reason === "aborted", failureStatus, chatgpt, exhausted, route !== undefined, notEnabled, notOffered, quotaUsedUp, exhaustedOver, exhaustedFigures, stayedBusy(failureProviderError, streamBegan, failureStatus, quotaUsedUp)));
          if (event.reason !== "aborted" && !streamBegan) markFailedBeforeResponse(event.error, failureStatus);
        }
        if (event.type === "done" || event.type === "error") {
          const message = event.type === "done" ? event.message : event.error;
          guard?.observe(message.usage);
          // Output the limit cut short is recorded on the message (the worker writes it into the task's events as evidence): the cap sent, and what the call would have had.
          markOutputCapped(message, outputCap);
          // Pi retains the response in the transcript. This record also identifies the serving model
          // and, through OpenRouter, the upstream provider, without treating catalog prices as billed cost.
          const priced = message.usage.cost.total > 0;
          const reported = route === undefined ? { provider, modelId: model.id } : route.identity;
          try { onUsage({ event: "model_request_usage", provider: reported.provider, requestedModel: reported.modelId,
            returnedModel: returnedModel ?? null, returnedProvider: returnedProvider ?? null,
            tokens: { input: message.usage.input, output: message.usage.output, cacheRead: message.usage.cacheRead, cacheWrite: message.usage.cacheWrite },
            costUsd: priced ? message.usage.cost.total : null,
            ...cappedRecord(outputCap),
            costSource: !priced ? "unknown" : reported.provider === "openrouter" ? (message.usage.cost.totalFromProvider === true ? "billed" : "estimated") : "list-price", outcome: message.stopReason,
          }); } catch { /* Telemetry must not turn a completed model response into a failed turn. */ }
        }
        output.push(event);
      }
      output.end(await upstream.result());
    } catch (error) {
      const aborted = options?.signal?.aborted === true;
      const message: AssistantMessage = { role: "assistant", api: model.api, provider, model: model.id,
        content: [], timestamp: Date.now(), stopReason: aborted ? "aborted" : "error", errorMessage: errorText(error instanceof ToolDeclarationsMissing ? TOOL_DECLARATIONS_MISSING_WORDS : error instanceof ModelNotAllowedError && !aborted ? modelNotAllowedMarker(error.text) : safeError(provider, aborted, failureStatus, chatgpt, exhausted ?? (error instanceof ModelBudgetExhaustedError ? error.scope : undefined), route !== undefined, notEnabled, notOffered, quotaUsedUp, overOf(exhaustedOver, error), figuresOf(exhaustedFigures, error))),
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      if (!aborted && !streamBegan) markFailedBeforeResponse(message, failureStatus);
      output.push({ type: "error", reason: aborted ? "aborted" : "error", error: message });
      output.end(message);
    }
  })();
  return output;
}

/**
 * A model the ACCOUNT may not use (its access, agreement or entitlement is not in place, e.g. a cross-region profile reaching a region the account is not entitled in), as the model proxy passes Amazon Bedrock's refusal on in
 * its 403 body: the error CLASS (LiteLLM's PermissionDeniedError, Bedrock's AccessDeniedException) and the shape of Bedrock's words for an unentitled model. A refused key or a missing IAM permission has another class or other
 * words ("is not authorized to perform", "invalid api key") and stays a refused key.
 */
const MODEL_NOT_ENABLED_CLASS = /\b(?:PermissionDeniedError|AccessDeniedException)\b/u;
const MODEL_NOT_ENABLED_SHAPE = [
  /\bis not available for this account\b/iu,
  /\byou don't have access to the model with the specified model id\b/iu,
  /\bmodel use case details have not been submitted for this account\b/iu,
];
/**
 * The model proxy's own 403 for a model it has no price for, on a budgeted key (`model_not_priced`). The model cannot be used on this install any more than one Bedrock refused, so it is read the same way and the broker
 * learns it. Only the error TYPE token counts, as a JSON member (on the Anthropic route it sits inside an escaped message, hence the optional backslashes).
 */
const MODEL_NOT_PRICED_TYPE = /\\?"type\\?"\s*:\s*\\?"model_not_priced\\?"/u;
/** Whether a proxy 403 body says the account cannot use the model. Only matched; nothing of the body is kept. */
export function modelNotEnabledBody(body: string): boolean {
  return (MODEL_NOT_ENABLED_CLASS.test(body) && MODEL_NOT_ENABLED_SHAPE.some((pattern) => pattern.test(body))) || MODEL_NOT_PRICED_TYPE.test(body);
}

/** The fixed sentence for a model the account cannot use (the worker reads it as `key-rejected ModelNotEnabled`, which the broker learns from). */
export const MODEL_NOT_ENABLED_DETAIL = "the model is not available for this account";

/**
 * DEC 254g: the model gateway's own fixed refusals of a model it does not offer the company (Cloud model-gateway ROVARA_AI_MODEL and BYO_BEDROCK_MODEL), as the `error.message` of its
 * 400 JSON answer. Matched whole, never kept.
 */
export const GATEWAY_MODEL_NOT_OFFERED_ANSWERS: readonly string[] = Object.freeze(["This model is not offered on Rovara's AI.", "This model is not one your company picked for its Bedrock connection."]);
/** Whether a gateway 400 body says it does not offer the model: exactly `{ error: { message: <one of its fixed sentences>, ... } }`. Only matched; nothing of the body is kept. */
export function gatewayModelNotOfferedBody(body: string): boolean {
  let parsed: unknown;
  try { parsed = JSON.parse(body); } catch { return false; }
  const error = parsed !== null && typeof parsed === "object" ? (parsed as { error?: unknown }).error : undefined;
  const message = error !== null && typeof error === "object" ? (error as { message?: unknown }).message : undefined;
  return typeof message === "string" && GATEWAY_MODEL_NOT_OFFERED_ANSWERS.includes(message);
}
/** The fixed sentence for a model the gateway does not offer (the worker reads it as `model-not-found ModelNotOffered`). */
export const MODEL_NOT_OFFERED_DETAIL = "the model gateway does not offer this model";

/** The fixed words for a failure whose body the gateway (or the model proxy) worded in a sentence Code recognises whole; undefined for every other answer. */
function gatewayDetail(status: number | undefined, notEnabled: boolean, notOffered: boolean, quotaUsedUp: boolean): string | undefined {
  if (status === 403 && notEnabled) return MODEL_NOT_ENABLED_DETAIL;
  if (status === 400 && notOffered) return MODEL_NOT_OFFERED_DETAIL;
  return status === 429 && quotaUsedUp ? QUOTA_DETAIL : undefined;
}

/** The ordinary words for a status. */
function statusDetail(provider: KeyedModelProvider, status: number | undefined): string {
  return status === 401 ? "the API key was refused; check that it is valid and has not expired"
    : status === 403 ? "check the API key and its permissions"
    : status === 402 ? "check the key's credit balance and spending limit"
    : status === 404 ? (provider === "openrouter" ? "check model availability and the provider allowlist" : "check the model ID and that the key's organization can use it")
    : status === 429 ? (provider === "openrouter" ? "rate limited; wait before retrying" : "rate limited or out of credits; check the key's usage limits before retrying")
    : status === 529 ? "the provider is overloaded; wait before retrying"
    : status !== undefined && status >= 500 ? "upstream unavailable; check provider status before retrying"
    : status === 400 || status === 413 ? "the request was refused; check the model's context and output limits"
    : "check credentials, model availability, rate limits and provider status";
}

/** The proxy's 422 body, read once and dropped: the limit it names and (a call checked after it ran) by how much it was passed; what an earlier refusal said stays when this one says nothing. */
async function readBudgetRefusal(response: Response, scope: ModelBudgetScope | undefined, over: number | undefined, figures: TaskFiguresRead | undefined): Promise<{ scope: ModelBudgetScope | undefined; over: number | undefined; figures: TaskFiguresRead | undefined }> {
  const text = (await response.clone().text().catch(() => "")).slice(0, 65_536);
  return { scope: budgetScopeOfProxyBody(422, text) ?? scope, over: budgetOverOfProxyBody(422, text) ?? over, figures: budgetFiguresOfProxyBody(422, text) ?? figures };
}
/** What the task had spent and its limit: what the gateway said, else what the budget error being reported already carries. */
const figuresOf = (figures: TaskFiguresRead | undefined, error: unknown): TaskFiguresRead | undefined => {
  if (figures !== undefined) return figures;
  const stop = error instanceof ModelBudgetExhaustedError ? error.stop : undefined;
  return stop?.spentMicros === undefined || stop.limitMicros === undefined ? undefined : { spentMicros: stop.spentMicros, limitMicros: stop.limitMicros, ...(stop.nextMicros === undefined ? {} : { nextMicros: stop.nextMicros }) };
};
/** By how much the stopped call passed its limit: what the gateway said, else what the budget error being reported already carries. */
const overOf = (over: number | undefined, error: unknown): number | undefined => over ?? (error instanceof ModelBudgetExhaustedError ? error.stop.overMicros : undefined);
/** A diagnostic chosen from the HTTP status alone, so provider error bodies (which can echo prompts) never surface. */
function safeError(provider: KeyedModelProvider, aborted: boolean, status?: number, chatgpt = false, exhausted?: ModelBudgetScope, routed = false, notEnabled = false, notOffered = false, quotaUsedUp = false, exhaustedOverMicros?: number, exhaustedFigures?: TaskFiguresRead, busy = false): string {
  // A routed model is a company's source, whichever API it speaks: it is not named after a provider it may not be.
  const label = sourceLabel(provider, routed);
  if (aborted) return `${label} request cancelled`;
  // The proxy's budget refusal: the worker ends the task on this text (see budgetExhaustedFromMarker).
  if (exhausted !== undefined) return budgetExhaustedMarker(exhausted, exhaustedOverMicros, exhaustedFigures);
  // PROVIDER-RETRY-1208: a provider that stayed busy through every try ends in plain words.
  if (busy) return PROVIDER_BUSY_WORDS;
  // A ChatGPT plan has no API key or credit balance: its refusals are the plan's.
  if (chatgpt && (status === 401 || status === 403)) return "ChatGPT request failed; the ChatGPT connection was refused, so connect ChatGPT again";
  if (chatgpt && status === 429) return "ChatGPT request failed; your ChatGPT plan's usage limit may be reached, see https://chatgpt.com/settings/usage";
  if (chatgpt && (status === 400 || status === 404)) return "ChatGPT request failed; your ChatGPT plan may not allow this model";
  // 401 is a key the provider does not accept (invalid, expired, not yet live); 403 is a key that may not use this model or call. Told apart so a person can be sent to the right place (QA6-14).
  // A 403 that Bedrock words as unentitled is MODEL_NOT_ENABLED (DR-KEY-1).
  const detail = gatewayDetail(status, notEnabled, notOffered, quotaUsedUp) ?? statusDetail(provider, status);
  return `${label} request failed; ${detail}`;
}

import { createEndpointHostsHandler, ENDPOINT_HOSTS_PATH, ENDPOINT_HOSTS_TOKEN_KIND } from "./endpoint-hosts.js";
import { createRateQuoteHandler, RATE_QUOTE_PATH, RATE_QUOTE_TOKEN_KIND } from "./rate-quote.js";
import { REACHABLE_MODELS_PATH } from "./reachable-models-route.js";
import { reachableService } from "./reachable-models-service.js";
import type { ModelDenied } from "./model-denied.js";
import { randomUUID } from "node:crypto";
import http, { type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { credentialsFromEnvironment, type CredentialSource } from "./aws.js";
import type { CapsSource } from "./caps.js";
import { publicFunding } from "./public-funding.js";
import { CompanyAnswersLimits, CompanyBudgetCaps, CompanyRovaraAllowance, allowanceSettings, type AllowanceFallback, CompanyLessonsSwitch, CompanyUpkeepLimits, StaticBudgetCaps, type StaticBudgetCapsConfig } from "./company-caps.js";
import type { UpkeepLimits } from "./upkeep-cap.js";
import { createLearningRoutes, type LearningKeySource, type LearningRouteOptions, type LessonsSwitch } from "./learning-route.js";
import { createAnswersRoutes, type AnswersLimits } from "./answers-route.js";
import { createChatTransport } from "./agent-openai.js";
import { endpointTarget, type EndpointTarget } from "./endpoint-guard.js";
import { createEndpointTransport, createProductEndpointTransport, getEndpointJson, parseEndpointConnect, productResolveLimiter } from "./endpoint-source.js";
import { createGeminiTransport } from "./product-gemini.js";
import { createVertexTransport } from "./product-vertex.js";
import { runCorrections, runExpirySweep } from "./correction.js";
import { awsKms } from "./aws-kms.js";
import { CompanyAgentAiSource, parseAiSourceKinds, parseRovaraAiExempt, parseRovaraAiModels, standaloneBedrockModels, storedBedrock, type AgentAiSource, type AgentAiSourceReader, type ByoBedrock, type RovaraAi } from "./agent-ai.js";
import { InstallRovaraAi } from "./rovara-ai-stop.js";
import { BedrockExternalIds, type MacGenerator } from "./bedrock-byo.js";
import { BedrockSessions } from "./bedrock-byo-sessions.js";
import { createBedrockTransport } from "./bedrock-transport.js";
import { createBedrockProductTransport } from "./product-bedrock.js";
import { GATEWAY_AGENT_KEY_MODES, GATEWAY_ANSWERS_ENV, GATEWAY_COMPANY_BUDGET_MAX, GATEWAY_ENV, GATEWAY_LEARNING_ENV, GATEWAY_LOG_EVENTS, GATEWAY_MODES, GATEWAY_PRODUCT_ENV, GATEWAY_STANDALONE_ENV, GATEWAY_STANDALONE_PROVIDERS, type GatewayAgentKeyMode, type GatewayStandaloneProvider } from "./deploy.js";
import { DynamoEvalStageStore } from "./dynamo-eval-stages.js";
import { DynamoProductKeyTable } from "./dynamo-product-keys.js";
import { DynamoProductOverrunTasks } from "./dynamo-product-overrun.js";
import { storedEvalApprovals, storedEvalBudget } from "./eval-approvals.js";
import { createPlanApprovalVerifier } from "./plan-approval-claim.js";
import { storedLearningKeys } from "./learning-keys.js";
import { createTokenHttp, VertexTokens, type TokenHttp } from "./product-vertex-token.js";
import { ProductKeyStore } from "./product-keys.js";
import { createProductRoutes, productModelLimitsFrom, type ProductRouteOptions } from "./product-route.js";
import { kmsProductKeyService, ProductKeySealer, type KmsLike, type ProductKeyFingerprinter } from "./product-seal.js";
import { createSignedTokenVerifier } from "./token.js";
import { createEvalAuthorityHandler, EVAL_AUTHORITY_PATH, EVAL_AUTHORITY_TOKEN_KIND } from "./eval-authority.js";
import { createEvalCapHandler, EVAL_CAP_PATH, EVAL_CAP_TOKEN_KIND } from "./eval-cap.js";
import { createTaskEndedHandler, TASK_ENDED_PATH, TASK_ENDED_TOKEN_KIND } from "./task-ended-notice.js";
import { COMPANY_RECORDS_PATH, COMPANY_RECORDS_TOKEN_KIND, createCompanyRecordsHandler } from "./company-records-route.js";
import { CompanyRecords } from "./company-records.js";
import { COMPANY_INSTRUCTIONS_PATH, COMPANY_INSTRUCTIONS_TOKEN_KIND, CompanyStoredInstructions, createCompanyInstructionsHandler, type CompanyInstructionsSource } from "./company-instructions.js";
import { catalogJobEntry, liveCatalogOf, maxNamesOf, readRovaraAiModelsMax, rovaraSharedModels, runCatalogIfConfigured, type CatalogJobSettings } from "./model-catalog-wiring.js";
import type { CatalogLive } from "./model-catalog-view.js";
import { DynamoModelTestAudit, DynamoModelUse } from "./model-catalog-store.js";
import { createTestModelHandler, TEST_MODEL_PATH, TEST_MODEL_TOKEN_KIND } from "./test-model-route.js";
import { jsonFetcher } from "./model-catalog-ports.js";
import { createOfferedModelsHandler, offeredDisplayName, offeredFacts, offeredModelPrice, OFFERED_MODELS_PATH, parseDisabledAgentModels, SERVICE_TOKEN_KIND } from "./offered-models.js";
import { companyCapReadHandler, createInstallTaskCapReadHandler, isCompanyCapReadPath } from "./task-cap-read.js";
import { createUpkeepCapReadHandler, UPKEEP_CAP_READ_TOKEN_KIND } from "./upkeep-cap-read.js";
import { createRunChargesHandler, RUN_CHARGES_PATH, RUN_CHARGES_TOKEN_KIND } from "./run-charges-read.js";
import { createBedrockServiceHandlers, createVertexCheckHandler } from "./service-call.js";
import { BEDROCK_CHECK_PATH, BEDROCK_SETUP_PATH, VERTEX_CHECK_PATH, type MacVerifier } from "@preplabsai/rovara-gateway-client/service-call-wire";
import { Dynamo } from "./dynamo.js";
import { DynamoEndedTasks, DynamoMeter } from "./dynamo-meter.js";
import { DynamoPriceSnapshotStore } from "./dynamo-prices.js";
import type { ModelLimitsSource } from "./guard.js";
import type { Meter } from "./meter.js";
import { ProductEvalStages } from "./product-eval.js";
import { createJwksReader, StaticInstallRegistry } from "./installs.js";
import { SnapshotPriceSource } from "./price-index.js";
import { PriceRefresher } from "./price-refresh.js";
import { fetchAWS, fetchLiteLLM, fetchOpenRouterCatalog, fetchTransport } from "./price-sources.js";
import { DynamoOpenRouterCatalogStore, OpenRouterCatalogSource, refreshOpenRouterCatalog } from "./openrouter-catalog.js";
import type { OpenRouterRows } from "./openrouter-policy.js";
import { CALL_HARD_CEILING_MS, createAnthropicTransport, type ProviderKeys, type ProviderTransport } from "./provider.js";
import { companyRoomMicros, DynamoReviewerGrants } from "./reviewer-grants.js";
import { createSecretsManagerKeys, createStandaloneKeySource, ProviderKeyUnavailable, SECRET_ARN } from "./secrets.js";
import { createGatewayHandler, type GatewayDependencies, type ProductRouteResolver } from "./server.js";
import { createTaskTokenVerifier } from "./token.js";

/**
 * The gateway process (the image's entry, main.ts): GATEWAY_MODE=serve runs the HTTP service behind the load balancer,
 * GATEWAY_MODE=price-fetch runs the daily price fetch once and exits. Settings come from deploy.ts's environment names; a
 * provider key comes from Secrets Manager by ARN, never from the environment.
 */

export type GatewayEnv = Readonly<Record<string, string | undefined>>;
export interface InstallConfig { issuer: string; jwksUrl: string; taskKids: string[] }
/** The product route's deployed settings (deploy.ts GATEWAY_PRODUCT_ENV): all set, or the route is off. */
export interface ProductConfig { keysTable: string; keysKeyArn: string; meter: string; ledger: string; markers: string; stages: string; vertexFederationRoleArn?: string; /** Cloud's Vertex connection test (service-call.ts), only with the Vertex role. */ macKeyArn?: string }
/**
 * The learning route's meter tables (GATEWAY_LEARNING_ENV): with the product route, whose key store holds the company's account, or on a
 * standalone install, whose own source serves a company with no key of its own (#1685).
 */
export interface LearningConfig { meter: string; ledger: string; markers: string }
/** The answers route's meter tables (GATEWAY_ANSWERS_ENV), with the same key sources as the learning route's. */
export type AnswersConfig = LearningConfig;
export interface ServeConfig {
  mode: "serve";
  region: string;
  port: number;
  install: InstallConfig;
  tables: { meter: string; ledger: string; markers: string; prices: string; companies?: string; records?: string };
  anthropicKeySecret?: string;
  openaiKeySecret?: string;
  openrouterKeySecret?: string;
  /** Static budget caps used in standalone (self-hosted) mode when GATEWAY_COMPANY_TABLE is absent. */
  defaultCaps?: StaticBudgetCapsConfig;
  /** Primary provider in standalone (self-hosted) mode. */
  standaloneProvider?: GatewayStandaloneProvider;
  /** Seed the Prices table on cold start when empty. */
  seedPricesOnStart?: true;
  product?: ProductConfig;
  learning?: LearningConfig;
  answers?: AnswersConfig;
  /** DEC 236. Absent: "install". */
  agentKeys?: GatewayAgentKeyMode;
  /** DEC 240, with agentKeys "company" or standalone mode. Absent: Rovara's AI / Bedrock is off. */
  rovaraAi?: RovaraAiConfig;
  /** DEC 238, only with agentKeys "company" and the product MAC key. Absent: a company's own Bedrock is refused. */
  bedrockByo?: BedrockByoConfig;
  /** DEC 254t, only with agentKeys "company" or standalone mode: the switched-on company AI source kinds. Absent: none. */
  aiSourceKinds?: ReadonlySet<string>;
  /** Models left off every company's offered list on Rovara's AI (offered-models.ts). Absent: the default list (empty in standalone mode). */
  agentModelsDisabled?: ReadonlySet<string>;
  /** DEC 254zzz96 (2): publish list prices on the offered list. Absent: off. */
  offeredPrices?: true;
  /** AI-ALLOWANCE 1214: the rule for a company with no allowance item (company-caps.ts AllowanceFallback). Absent: the default ($50 from GATEWAY_ROVARA_AI_ALLOWANCE_SINCE_DEFAULT). */
  allowanceFallback?: AllowanceFallback;
}
/** Bring your own Bedrock (DEC 238): Rovara's broker role and the KMS HMAC key the companies' external ids come from. */
export interface BedrockByoConfig { brokerRoleArn: string; externalIdKeyArn: string }
/** Rovara's AI (DEC 240): the allow-list (agent model to Bedrock id, the gateway's own region's geography) and the exempt companies. */
export interface RovaraAiConfig { sourceId?: string; models: ReadonlyMap<string, string>; exempt: ReadonlySet<string>; /** The most allow-list pairs, and the most names one source offers (GATEWAY_ROVARA_AI_MODELS_MAX). Absent: ROVARA_AI_MODELS_MAX. */ max?: number }
/** `openRouterList`: fetch OpenRouter's public model list too. Set only when the install switched `openrouter` on (GATEWAY_AI_SOURCE_KINDS), so an install that has not (production) stays quiet. */
export interface PriceFetchConfig { mode: "price-fetch"; region: string; tables: { prices: string }; openRouterList?: true; /** The live model catalog job (model-catalog-job.ts). Absent: none. */ catalog?: CatalogJobSettings }
export type GatewayConfig = ServeConfig | PriceFetchConfig;

/** A setting is missing or malformed. The message names the variable (a name, never a value). */
export class GatewayConfigError extends Error {
  constructor(readonly variable: string) { super(`gateway setting missing or invalid: ${variable}`); this.name = "GatewayConfigError"; }
}

const TABLE = /^[A-Za-z0-9_.-]{3,255}$/u;
const KID = /^[A-Za-z0-9_-]{16}$/u;
export const JWKS_PATH = "/.well-known/jwks.json";

type NeedEnv = (name: string, valid: (value: string) => boolean) => string;

function readStandaloneDefaults(env: GatewayEnv, need: NeedEnv, standalone: boolean): StaticBudgetCapsConfig | undefined {
  if (!standalone) return undefined;
  const parseMicros = (name: string): number => Number(need(name, (value) =>
    /^[1-9]\d{0,15}$/u.test(value) && Number.isSafeInteger(Number(value)) && Number(value) >= 1 && Number(value) <= GATEWAY_COMPANY_BUDGET_MAX));
  const companyMonth = parseMicros(GATEWAY_STANDALONE_ENV.defaultCompanyCapMicros);
  const projectMonth = env[GATEWAY_STANDALONE_ENV.defaultProjectCapMicros] === undefined ? undefined : parseMicros(GATEWAY_STANDALONE_ENV.defaultProjectCapMicros);
  const task = env[GATEWAY_STANDALONE_ENV.defaultTaskCapMicros] === undefined ? undefined : parseMicros(GATEWAY_STANDALONE_ENV.defaultTaskCapMicros);
  return { companyMonth, ...(projectMonth === undefined ? {} : { projectMonth }), ...(task === undefined ? {} : { task }) };
}

function readOptionalSecretArn(env: GatewayEnv, need: NeedEnv, name: string): string | undefined {
  return env[name] === undefined ? undefined : need(name, (value) => SECRET_ARN.test(value));
}

function readRovaraAiConfig(env: GatewayEnv, need: NeedEnv, region: string, standalone: boolean, agentKeys: GatewayAgentKeyMode | undefined): RovaraAiConfig | undefined {
  if (env[GATEWAY_ENV.rovaraAiModels] === undefined) {
    if (env[GATEWAY_ENV.rovaraAiExempt] !== undefined) throw new GatewayConfigError(GATEWAY_ENV.rovaraAiModels);
    return undefined;
  }
  if (!standalone && agentKeys !== "company") throw new GatewayConfigError(GATEWAY_ENV.agentKeys);
  const rawModels = need(GATEWAY_ENV.rovaraAiModels, () => true);
  const max = readRovaraAiModelsMax(env, (variable) => { throw new GatewayConfigError(variable); });
  let models: Map<string, string>;
  try {
    models = standalone && rawModels === "on" ? standaloneBedrockModels(region, max) : parseRovaraAiModels(rawModels, region, max);
    if (models.size === 0) throw new Error("no bedrock models for region");
  } catch { throw new GatewayConfigError(GATEWAY_ENV.rovaraAiModels); }
  let exempt: Set<string>;
  try { exempt = parseRovaraAiExempt(env[GATEWAY_ENV.rovaraAiExempt]); } catch { throw new GatewayConfigError(GATEWAY_ENV.rovaraAiExempt); }
  const defaultSourceId = standalone ? `standalone-bedrock@${region}` : undefined;
  const validSourceId = (value: string) =>
    (/^arn:aws(?:-us-gov|-cn)?:iam::[0-9]{12}:role\/[A-Za-z0-9+=,.@_/-]+@[a-z0-9-]+$/u.test(value) || (standalone && value === `standalone-bedrock@${region}`))
    && value.endsWith(`@${region}`) && value.length <= 512;
  const sourceId = env[GATEWAY_ENV.rovaraAiSourceId] === undefined ? defaultSourceId : need(GATEWAY_ENV.rovaraAiSourceId, validSourceId);
  return { models, exempt, max, ...(sourceId === undefined ? {} : { sourceId }) };
}

function readStandaloneProvider(
  env: GatewayEnv,
  need: NeedEnv,
  standalone: boolean,
  providers: { rovaraAi: RovaraAiConfig | undefined; anthropic: string | undefined; openai: string | undefined; openrouter: string | undefined },
): GatewayStandaloneProvider | undefined {
  let provider: GatewayStandaloneProvider | undefined;
  if (env[GATEWAY_STANDALONE_ENV.standaloneProvider] !== undefined) {
    if (!standalone) throw new GatewayConfigError(GATEWAY_STANDALONE_ENV.standaloneProvider);
    provider = need(GATEWAY_STANDALONE_ENV.standaloneProvider, (value) => (GATEWAY_STANDALONE_PROVIDERS as readonly string[]).includes(value)) as GatewayStandaloneProvider;
  }
  if (!standalone) return provider;
  const hasAny = providers.rovaraAi !== undefined || providers.anthropic !== undefined || providers.openai !== undefined || providers.openrouter !== undefined;
  if (!hasAny) throw new GatewayConfigError(GATEWAY_ENV.anthropicKeySecret);
  const requiredEnv: Record<GatewayStandaloneProvider, { ok: boolean; env: string }> = {
    bedrock: { ok: providers.rovaraAi !== undefined, env: GATEWAY_ENV.rovaraAiModels },
    anthropic: { ok: providers.anthropic !== undefined, env: GATEWAY_ENV.anthropicKeySecret },
    openai: { ok: providers.openai !== undefined, env: GATEWAY_STANDALONE_ENV.openaiKeySecret },
    openrouter: { ok: providers.openrouter !== undefined, env: GATEWAY_STANDALONE_ENV.openrouterKeySecret },
  };
  if (provider !== undefined && !requiredEnv[provider].ok) throw new GatewayConfigError(requiredEnv[provider].env);
  return provider;
}

/**
 * The learning or answers route's meter tables (GATEWAY_LEARNING_ENV, GATEWAY_ANSWERS_ENV): all three or none. The route needs a key
 * source (`keySource`): the product key store (a company's own account) or a standalone install's own source (#1685). Neither is a
 * broken deploy, refused by name.
 */
function readRouteTables(env: GatewayEnv, names: readonly [string, string, string], table: (name: string) => string, keySource: boolean): LearningConfig | undefined {
  if (!names.some((name) => env[name] !== undefined)) return undefined;
  const missing = names.find((name) => env[name] === undefined);
  if (missing !== undefined) throw new GatewayConfigError(missing);
  if (!keySource) throw new GatewayConfigError(GATEWAY_ENV.productKeysTable);
  const [meter, ledger, markers] = names;
  return { meter: table(meter), ledger: table(ledger), markers: table(markers) };
}

/** The service whose path pattern matches the url (the ones that carry a company id in the path), or undefined when none does or that service is not switched on here. */
function serviceByPattern(services: ReadonlyArray<readonly [RegExp, ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | undefined]>, url: string): ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | undefined {
  return services.find(([pattern]) => pattern.test(url))?.[1];
}
/** "Test this model": a company's own key tried on one model, only after the cost was shown and confirmed (test-model-route.ts); audited before the call. Only where company keys are served. */
function testModelService(input: { companyKeys: LearningKeySource | undefined; standalone: boolean; config: ServeConfig; install: ServeConfig["install"]; fetchFn: typeof fetch; db: Dynamo; prices: SnapshotPriceSource; openRouter: OpenRouterRows; now: () => number }): ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | undefined {
  if (input.companyKeys === undefined || input.standalone) return undefined;
  const audit = new DynamoModelTestAudit(input.db, input.config.tables.prices, input.now);
  return createTestModelHandler({
    verify: createSignedTokenVerifier({ registry: new StaticInstallRegistry([input.install]), readJwks: createJwksReader(input.fetchFn), now: input.now }, TEST_MODEL_TOKEN_KIND),
    keys: input.companyKeys, prices: input.prices, openRouter: input.openRouter, http: jsonFetcher(input.fetchFn), audit: (row) => audit.record(row), consume: (jti) => audit.consume(jti), now: input.now,
  });
}

/** The price job's settings: it also fetches OpenRouter's public model list only when the install names the `openrouter` source kind. */
function priceFetchConfig(env: GatewayEnv, region: string, prices: string): PriceFetchConfig {
  let kinds: ReadonlySet<string>;
  try { kinds = parseAiSourceKinds(env[GATEWAY_ENV.aiSourceKinds]); } catch { throw new GatewayConfigError(GATEWAY_ENV.aiSourceKinds); }
  const catalog = catalogJobEntry(env, region, (variable) => { throw new GatewayConfigError(variable); });
  // OpenRouter's list is public: the live catalog (which lists OpenRouter with no key) needs it fetched whether or not a company source kind is switched on.
  const catalogOpenRouter = catalog.catalog?.sources.includes("openrouter") === true;
  return { mode: "price-fetch", region, tables: { prices }, ...(kinds.has("openrouter") || catalogOpenRouter ? { openRouterList: true as const } : {}), ...catalog };
}

export function readGatewayConfig(env: GatewayEnv): GatewayConfig {
  const need: NeedEnv = (name, valid) => {
    const value = env[name];
    if (value === undefined || value.length > 2048 || !valid(value)) throw new GatewayConfigError(name);
    return value;
  };
  const mode = need(GATEWAY_ENV.mode, (value) => (GATEWAY_MODES as readonly string[]).includes(value)) as GatewayConfig["mode"];
  const regionName = env.AWS_REGION !== undefined ? "AWS_REGION" : "AWS_DEFAULT_REGION";
  const region = need(regionName, (value) => /^[a-z]{2}(?:-gov)?-[a-z]+-\d$/u.test(value));
  const prices = need(GATEWAY_ENV.pricesTable, (value) => TABLE.test(value));
  if (mode === "price-fetch") return priceFetchConfig(env, region, prices);
  const port = Number(need(GATEWAY_ENV.port, (value) => /^\d{1,5}$/u.test(value) && Number(value) >= 1 && Number(value) <= 65535));
  const issuer = need(GATEWAY_ENV.installIssuer, (value) => { try { const url = new URL(value); return url.protocol === "https:" && url.username === "" && url.password === "" && url.search === "" && url.hash === "" && url.href === value && !value.endsWith("/"); } catch { return false; } });
  // Pinned beside the issuer (TC-1: <iss>/.well-known/jwks.json), never another host.
  const jwksUrl = need(GATEWAY_ENV.installJwksUrl, (value) => value === `${issuer}${JWKS_PATH}`);
  const taskKids = need(GATEWAY_ENV.installTaskKids, (value) => { const kids = value.split(","); return kids.length >= 1 && kids.length <= 2 && kids.every((kid) => KID.test(kid)) && new Set(kids).size === kids.length; }).split(",");
  const table = (name: string) => need(name, (value) => TABLE.test(value));
  const hasCompanyTable = env[GATEWAY_ENV.companyTable] !== undefined;
  const standalone = !hasCompanyTable;
  const defaultCaps = readStandaloneDefaults(env, need, standalone);
  const anthropicKeySecret = standalone
    ? readOptionalSecretArn(env, need, GATEWAY_ENV.anthropicKeySecret)
    : need(GATEWAY_ENV.anthropicKeySecret, (value) => SECRET_ARN.test(value));
  const openaiKeySecret = readOptionalSecretArn(env, need, GATEWAY_STANDALONE_ENV.openaiKeySecret);
  const openrouterKeySecret = readOptionalSecretArn(env, need, GATEWAY_STANDALONE_ENV.openrouterKeySecret);
  const tables: ServeConfig["tables"] = {
    meter: table(GATEWAY_ENV.meterTable),
    ledger: table(GATEWAY_ENV.ledgerTable),
    markers: table(GATEWAY_ENV.markersTable),
    prices,
    ...(hasCompanyTable ? { companies: table(GATEWAY_ENV.companyTable) } : {}),
    ...(env[GATEWAY_ENV.companyRecordsTable] === undefined ? {} : { records: table(GATEWAY_ENV.companyRecordsTable) }),
  };
  // Off unless configured: the product settings all set or none (a partial set is a broken deploy, refused by name).
  const productSet = GATEWAY_PRODUCT_ENV.filter((name) => env[name] !== undefined);
  let product: ProductConfig | undefined;
  if (productSet.length > 0) {
    const missing = GATEWAY_PRODUCT_ENV.find((name) => env[name] === undefined);
    if (missing !== undefined) throw new GatewayConfigError(missing);
    product = {
      keysTable: table(GATEWAY_ENV.productKeysTable),
      keysKeyArn: need(GATEWAY_ENV.productKeysKey, (value) => /^arn:aws[a-z-]*:kms:[a-z0-9-]+:\d{12}:key\/[0-9a-f-]{36}$/u.test(value)),
      meter: table(GATEWAY_ENV.productMeterTable), ledger: table(GATEWAY_ENV.productLedgerTable), markers: table(GATEWAY_ENV.productMarkersTable), stages: table(GATEWAY_ENV.evalStagesTable),
      ...(env[GATEWAY_ENV.vertexFederationRole] === undefined ? {} : { vertexFederationRoleArn: need(GATEWAY_ENV.vertexFederationRole, (value) => /^arn:aws[a-z-]*:iam::\d{12}:role\/[A-Za-z0-9+=,.@_/-]{1,128}$/u.test(value)) }),
      ...(env[GATEWAY_ENV.productMacKey] === undefined ? {} : { macKeyArn: need(GATEWAY_ENV.productMacKey, (value) => env[GATEWAY_ENV.vertexFederationRole] !== undefined && /^arn:aws[a-z-]*:kms:[a-z0-9-]+:\d{12}:key\/[0-9a-f-]{36}$/u.test(value)) }),
    };
  } else if (env[GATEWAY_ENV.vertexFederationRole] !== undefined || env[GATEWAY_ENV.productMacKey] !== undefined) {
    // Vertex is part of the product route: never on its own.
    throw new GatewayConfigError(GATEWAY_ENV.productKeysTable);
  }
  // #1685: a company's own account lives in the product key store; with no store, a standalone install's own source serves the route.
  const learning = readRouteTables(env, GATEWAY_LEARNING_ENV, table, product !== undefined || standalone);
  const answers: AnswersConfig | undefined = readRouteTables(env, GATEWAY_ANSWERS_ENV, table, product !== undefined || standalone);
  // DEC 236: whose key the agent route sends. "company" needs the product key store (the company's connected key lives there).
  let agentKeys: GatewayAgentKeyMode | undefined;
  if (env[GATEWAY_ENV.agentKeys] !== undefined) {
    agentKeys = need(GATEWAY_ENV.agentKeys, (value) => (GATEWAY_AGENT_KEY_MODES as readonly string[]).includes(value)) as GatewayAgentKeyMode;
    if (agentKeys === "company" && product === undefined) throw new GatewayConfigError(GATEWAY_ENV.productKeysTable);
  }
  // DEC 240: Rovara's AI, in company-key mode or standalone mode. The exempt list never on its own.
  const rovaraAi = readRovaraAiConfig(env, need, region, standalone, agentKeys);
  const standaloneProvider = readStandaloneProvider(env, need, standalone, {
    rovaraAi, anthropic: anthropicKeySecret, openai: openaiKeySecret, openrouter: openrouterKeySecret,
  });
  // DEC 238: both settings or neither; only in company-key mode (the company picks its agents' source there) and with the product
  // MAC key (Cloud's signed set-up and connection test calls, service-call.ts).
  let bedrockByo: BedrockByoConfig | undefined;
  if (env[GATEWAY_ENV.bedrockBrokerRole] !== undefined || env[GATEWAY_ENV.bedrockExternalIdKey] !== undefined) {
    const brokerRoleArn = need(GATEWAY_ENV.bedrockBrokerRole, (value) => /^arn:aws:iam::\d{12}:role\/RovaraBedrockBroker-[a-z0-9-]{1,32}$/u.test(value));
    const externalIdKeyArn = need(GATEWAY_ENV.bedrockExternalIdKey, (value) => /^arn:aws:kms:[a-z0-9-]+:\d{12}:key\/[0-9a-f-]{36}$/u.test(value));
    if (agentKeys !== "company") throw new GatewayConfigError(GATEWAY_ENV.agentKeys);
    if (product?.macKeyArn === undefined) throw new GatewayConfigError(GATEWAY_ENV.productMacKey);
    bedrockByo = { brokerRoleArn, externalIdKeyArn };
  }
  let agentModelsDisabled: ReadonlySet<string> | undefined;
  if (env[GATEWAY_ENV.agentModelsDisabled] !== undefined) {
    if (!standalone && agentKeys !== "company") throw new GatewayConfigError(GATEWAY_ENV.agentKeys);
    try { agentModelsDisabled = parseDisabledAgentModels(env[GATEWAY_ENV.agentModelsDisabled]); } catch { throw new GatewayConfigError(GATEWAY_ENV.agentModelsDisabled); }
  }
  // DEC 254t: the switched-on company AI source kinds, only in company-key mode (where a company picks its agents' source) or standalone mode.
  // DEC 254zzz96 (2): "on" only; any other value is a broken setting (never read as off or on by guess).
  const pricesSetting = env[GATEWAY_ENV.offeredPrices];
  if (pricesSetting !== undefined && pricesSetting !== "on") throw new GatewayConfigError(GATEWAY_ENV.offeredPrices);
  const seedSetting = env[GATEWAY_STANDALONE_ENV.seedPricesOnStart];
  if (seedSetting !== undefined && seedSetting !== "on") throw new GatewayConfigError(GATEWAY_STANDALONE_ENV.seedPricesOnStart);
  let aiSourceKinds: ReadonlySet<string> | undefined;
  if (env[GATEWAY_ENV.aiSourceKinds] !== undefined) {
    if (!standalone && agentKeys !== "company") throw new GatewayConfigError(GATEWAY_ENV.agentKeys);
    try { aiSourceKinds = parseAiSourceKinds(env[GATEWAY_ENV.aiSourceKinds]); } catch { throw new GatewayConfigError(GATEWAY_ENV.aiSourceKinds); }
  }
  // AI-ALLOWANCE 1214: the rule for a company with no allowance item (fail closed), only where the Cloud Companies table is read. A setting that does not read is refused by name.
  const allowance = allowanceSettings(env, standalone, (name) => new GatewayConfigError(name));
  // Every table distinct: no two meters, stores or the stage table may share rows.
  const all = [tables.meter, tables.ledger, tables.markers, tables.prices, ...(tables.companies === undefined ? [] : [tables.companies]), ...(tables.records === undefined ? [] : [tables.records]), ...(product === undefined ? [] : [product.keysTable, product.meter, product.ledger, product.markers, product.stages]), ...(learning === undefined ? [] : [learning.meter, learning.ledger, learning.markers]), ...(answers === undefined ? [] : [answers.meter, answers.ledger, answers.markers])];
  if (new Set(all).size !== all.length) throw new GatewayConfigError(product === undefined ? GATEWAY_ENV.meterTable : learning === undefined ? GATEWAY_ENV.productMeterTable : answers === undefined ? GATEWAY_ENV.learningMeterTable : GATEWAY_ENV.answersMeterTable);
  return {
    mode, region, port, install: { issuer, jwksUrl, taskKids }, tables,
    ...(anthropicKeySecret === undefined ? {} : { anthropicKeySecret }),
    ...(openaiKeySecret === undefined ? {} : { openaiKeySecret }),
    ...(openrouterKeySecret === undefined ? {} : { openrouterKeySecret }),
    ...(defaultCaps === undefined ? {} : { defaultCaps }),
    ...(standaloneProvider === undefined ? {} : { standaloneProvider }),
    ...(seedSetting === "on" ? { seedPricesOnStart: true as const } : {}),
    ...(product === undefined ? {} : { product }),
    ...(learning === undefined ? {} : { learning }),
    ...(answers === undefined ? {} : { answers }),
    ...(agentKeys === undefined ? {} : { agentKeys }),
    ...(rovaraAi === undefined ? {} : { rovaraAi }),
    ...(bedrockByo === undefined ? {} : { bedrockByo }),
    ...(agentModelsDisabled === undefined ? {} : { agentModelsDisabled }),
    ...(aiSourceKinds === undefined ? {} : { aiSourceKinds }),
    ...(pricesSetting === "on" ? { offeredPrices: true as const } : {}),
    ...allowance,
  };
}

/** One JSON object per line on stdout, with an `event` field the alarms' metric filters count (deploy.ts GATEWAY_LOG_EVENTS). */
export type GatewayLog = (line: { event: string } & Record<string, string | number | boolean>) => void;
export function jsonLog(write: (text: string) => void = (text) => { process.stdout.write(text); }, now: () => number = Date.now): GatewayLog {
  return (line) => {
    try { write(`${JSON.stringify({ ...line, time: new Date(now()).toISOString() })}\n`); } catch { /* Logging never stops a call. */ }
  };
}

/**
 * For a model no price row gives a ceiling for (a model newer than the last price fetch): the most output tokens a request may
 * ask for, and what a request that names none is held at. Every model with a row uses the row's own max_output_tokens
 * (DEC 165/180: "the row's default max output").
 */
export const DEFAULT_MAX_OUTPUT_TOKENS = 64_000;
export function modelLimitsFrom(rows: { maxOutputTokens(provider: string, model: string): number | undefined }): ModelLimitsSource {
  return { maxOutputTokens: (provider, model) => provider !== "anthropic" ? undefined : (rows.maxOutputTokens(provider, model) ?? DEFAULT_MAX_OUTPUT_TOKENS) };
}

/** A release drains a task for as long as one call may last (the load balancer's deregistration delay is the same hour). */
export const GATEWAY_DRAIN_MS = CALL_HARD_CEILING_MS;
/** Every five minutes: reload the prices table, then a bounded correction run and expiry sweep. */
export const MAINTENANCE_MS = 5 * 60_000;
/** Open holds closed per maintenance pass (bounded; the rest wait for the next pass). */
export const HOLD_SWEEP_PER_PASS = 50;

export interface ServeDependencies {
  /** OpenRouter's public model list as the gateway holds it (default: read from the prices table). Loaded at start and every maintenance pass; OpenRouter models are priced, held, admitted and offered from it. */
  openRouterCatalog?: Pick<OpenRouterCatalogSource, "reload"> & OpenRouterRows;
  /** The live model catalog and operator overlay (model-catalog-view.ts); a test gives its own. Default: read from the prices table. */
  catalogLive?: CatalogLive;
  /** The KMS client the deployed product key store opens keys with (default: aws-kms.ts with the task's credentials). */
  kms?: KmsLike & Partial<MacVerifier> & Partial<MacGenerator>;
  /** The HTTP the Bedrock broker and customer AssumeRole calls use (default: product-vertex-token.ts createTokenHttp, AWS STS hosts only). */
  bedrockHttp?: TokenHttp;
  /** DEC 238 slice 2: the product route's Bedrock transport for a connection's Region (default: product-bedrock.ts createBedrockProductTransport). */
  bedrockProductTransport?: (region: string, credentials: CredentialSource) => ProviderTransport;
  /** DEC 238: the company's own Bedrock for the agent route (default: built from config.bedrockByo over the product key store). */
  byoBedrock?: ByoBedrock;
  /** The HTTP the Vertex token minting uses (default: product-vertex-token.ts createTokenHttp, Google's and AWS's token hosts). */
  vertexHttp?: TokenHttp;
  /** The deployed product route's Gemini transport (default: product-gemini.ts createGeminiTransport over HTTPS). */
  geminiTransport?: ProviderTransport;
  /** Test seam: the product route's OpenAI, OpenRouter and Anthropic transports (default: the fixed-host ones; never the agent route's). */
  productChatTransports?: { openai?: ProviderTransport; openrouter?: ProviderTransport; anthropic?: ProviderTransport };
  env?: GatewayEnv; log?: GatewayLog; credentials?: CredentialSource; db?: Dynamo;
  fetch?: typeof fetch; transport?: ProviderTransport; keys?: ProviderKeys; caps?: CapsSource; modelLimits?: ModelLimitsSource;
  /** #1583: the wait between the shared Prices table reads after a cold-start seed that left no prices (default SEED_RELOAD_DELAY_MS; tests: 0). */
  seedReloadDelayMs?: number;
  /**
   * The product-AI route (docs/model-gateway-product-ai.md): its resolver, its OWN meter (separate tables, combined with the agent
   * meter's company row and in-flight marker: DynamoMeterOptions.combinedCompany, DEC 228c) and its caps. Absent: every product path is 404. Its open holds, expiry and corrections run in
   * the same maintenance pass as the agent meter's.
   */
  product?: { routes: ProductRouteResolver; meter: Meter & Pick<DynamoMeter, "sweepOpenHolds">; caps: CapsSource; /** Eval stages (product-eval.ts): expired ones are released in the maintenance pass. */ stages?: Pick<ProductEvalStages, "sweep"> };
  /**
   * The learning route (DEC 226, learning-route.ts): the company's OWN provider account (`keys`, never the install key above), its
   * OWN meter combined with the agent meter's company row (DEC 228c), the company backend's budgets and lessons switch (the
   * Companies table). Absent: the learning path is 404. Its holds, expiry and corrections run in the same maintenance pass.
   */
  learning?: { keys: LearningKeySource; meter: Meter & Pick<DynamoMeter, "sweepOpenHolds">; monthCeilingMicros?: number /** Only for a company whose settings carry no learning cap (an older row); a company's own cap replaces it. */; /** The other providers' transports (default: the fixed Gemini, Vertex and OpenAI ones). */ transports?: NonNullable<LearningRouteOptions["transports"]> };
  /**
   * The answers route (L4-E, answers-route.ts): the company's OWN provider account (`keys`, the same source as learning's), its OWN meter combined with the agent
   * meter's company row (DEC 228c) and the company's answers limit (the Companies table). Absent: the answers path is 404. Its holds, expiry and corrections run in the
   * same maintenance pass.
   */
  answers?: { keys: LearningKeySource; meter: Meter & Pick<DynamoMeter, "sweepOpenHolds">; monthDefaultMicros?: number; transports?: NonNullable<LearningRouteOptions["transports"]> };
  /** Nightly upkeep's per-project limits and the company's answers limit (default: the Companies table, company-caps.ts). */
  upkeepLimits?: UpkeepLimits; answersLimits?: AnswersLimits;
  /** L4-HW3c: the company's approved rules for Code's hosted broker (company-instructions.ts). Default: Cloud's Companies table. */
  companyInstructions?: CompanyInstructionsSource;
  /**
   * DEC 236, with config.agentKeys "company": the company's OWN connected key for the agent route (default: the company source of the
   * product key store, the one the learning route reads). Never the install key (`keys`), which is then not read at all.
   */
  agentKeys?: LearningKeySource;
  /** DEC 240 in company-key mode: the companies' agent AI choices (default: Cloud's Companies table) and Bedrock (default: the fixed transport on the task role). */
  agentAiSources?: AgentAiSourceReader; bedrockTransport?: ProviderTransport;
  /** DEC 254t (A2): the own-key Chat Completions transports (default: agent-openai.ts createChatTransport, fixed hosts). */
  openaiAgentTransport?: ProviderTransport; openrouterAgentTransport?: ProviderTransport;
  /** DEC 254t (A3): the endpoint transport per checked target (default: endpoint-source.ts createEndpointTransport). */
  endpointTransport?: (target: EndpointTarget, onRefused: (reason: "address" | "busy") => void, company: string) => ProviderTransport;
  /** AI-STORES V3-3: the same for a PROJECT's own OpenAI-compatible address (default: createEndpointTransport with the answer passed through). Never the agent route's. */
  productEndpointTransport?: (target: EndpointTarget, onRefused: (reason: "address" | "busy") => void, company: string, project: string) => ProviderTransport;
  /** GATEWAY-PRICING-1: one read (GET) of a fixed path of a project's own address (default: endpoint-source.ts getEndpointJson, through the same address guard); the model list is read with it. */
  productEndpointRead?: EndpointRead;
  now?: () => number; host?: string; port?: number; /** false: no listener (tests drive the server's request event). */ listen?: boolean; drainMs?: number; maintenanceMs?: number;
}
export interface RunningGateway { server: Server; port: number; draining(): boolean; drain(): Promise<void>; maintain(): Promise<void> }

const UNAVAILABLE = JSON.stringify({ error: { type: "unavailable", message: "model access unavailable" } });

/** PRODUCT-AI S2: the product meter shares the agent meter's overrun marker and source stops and takes none of its company row (its spend is its own cap). */
function productMeterProblem(meter: { combinedCompany?: boolean; combinedCompanyRow?: boolean } | undefined): string | undefined {
  if (meter === undefined) return undefined;
  if (meter.combinedCompany !== true) return "product meter must share the overrun marker with the agent meter";
  return meter.combinedCompanyRow === false ? undefined : "product meter must take none of the agent meter's company row";
}
const notCombinedWords = (name: "product" | "learning" | "answers"): string => name === "product" ? "product meter must share the overrun marker with the agent meter" : `${name} meter must combine the company cap with the agent meter`;
/** DEC 228c: refuse to start with a product or learning meter that does not combine with THIS agent meter, or shares its tables. */
function checkMeters(config: ServeConfig, deps: ServeDependencies): void {
  // DEC 228c: one company monthly cap over the agent, learning and answers routes. A learning or answers meter that does not take the agent meter's company
  // row would let each route's spend reach the cap on its own: refuse to start rather than run it. (The product route is its own cap, below.)
  type TableView = { combinedTables?: () => { meter: string; markers: string } | undefined; ownTables?: () => { meter: string; ledger: string; markers: string } };
  // PRODUCT-AI S2 (owner 2026-11-29): app-test AI is its own cap. The product meter shares the agent meter's overrun marker and source stops, but takes no
  // row of the agent meter's company month: refuse to start with one that does (product spend would count toward coding) or that shares nothing.
  const productProblem = productMeterProblem(deps.product?.meter);
  if (productProblem !== undefined) throw new Error(productProblem);
  if (deps.learning !== undefined && deps.learning.meter.combinedCompany !== true) throw new Error("learning meter must combine the company cap with the agent meter");
  if (deps.answers !== undefined && deps.answers.meter.combinedCompany !== true) throw new Error("answers meter must combine the company cap with the agent meter");
  // ...and the checks below need to SEE a meter's tables: a meter that cannot say which tables it combines with and owns (anything
  // but a DynamoMeter) would pass them unchecked, so a wired route's meter must expose both views (DEFERRED GATEWAY-LEARNING-FOLLOWUPS-2).
  const views = (name: "product" | "learning" | "answers", meter: unknown) => {
    const view = meter as TableView;
    const combined = typeof view.combinedTables === "function" ? view.combinedTables() : undefined;
    const own = typeof view.ownTables === "function" ? view.ownTables() : undefined;
    if (combined === undefined || own === undefined) throw new Error(`${name} meter must expose its tables`);
    // Combined with THIS agent meter's tables...
    if (combined.meter !== config.tables.meter || combined.markers !== config.tables.markers) throw new Error(notCombinedWords(name));
    return own;
  };
  const productOwn = deps.product === undefined ? undefined : views("product", deps.product.meter);
  const learningOwn = deps.learning === undefined ? undefined : views("learning", deps.learning.meter);
  const answersOwn = deps.answers === undefined ? undefined : views("answers", deps.answers.meter);
  // ...and on tables of its own: never the agent's, and never another route's rows, holds or ledger.
  const agentTables = new Set([config.tables.meter, config.tables.ledger, config.tables.markers]);
  if (productOwn !== undefined && [productOwn.meter, productOwn.ledger, productOwn.markers].some((table) => agentTables.has(table))) throw new Error("product meter must have tables of its own");
  if (learningOwn !== undefined) {
    const taken = new Set([...agentTables, ...(productOwn === undefined ? [] : [productOwn.meter, productOwn.ledger, productOwn.markers])]);
    if ([learningOwn.meter, learningOwn.ledger, learningOwn.markers].some((table) => taken.has(table))) throw new Error("learning meter must have tables of its own");
  }
  if (answersOwn !== undefined) {
    const taken = new Set([...agentTables, ...(productOwn === undefined ? [] : [productOwn.meter, productOwn.ledger, productOwn.markers]), ...(learningOwn === undefined ? [] : [learningOwn.meter, learningOwn.ledger, learningOwn.markers])]);
    if ([answersOwn.meter, answersOwn.ledger, answersOwn.markers].some((table) => taken.has(table))) throw new Error("answers meter must have tables of its own");
  }
}

async function seedPricesIfEmpty(input: {
  prices: SnapshotPriceSource;
  priceStore: DynamoPriceSnapshotStore;
  fetchFn: typeof fetch;
  now: () => number;
  log: GatewayLog;
}): Promise<void> {
  const health = input.prices.health();
  if (health.litellm.count > 0 || health.aws.count > 0) return;
  const priceHttp = fetchTransport(input.fetchFn);
  const refresher = new PriceRefresher({
    store: input.priceStore, prices: input.prices,
    litellm: (previous) => fetchLiteLLM(priceHttp, { previous }),
    aws: (previous) => fetchAWS(priceHttp, { previous }),
    log: (line) => input.log({ ...line }),
  });
  const result = await refresher.run(input.now());
  if (result.ok) input.log({ event: GATEWAY_LOG_EVENTS.priceFetched, gained: result.gained });
  else input.log({ event: GATEWAY_LOG_EVENTS.priceFetchFailed });
}

/** How many times, and how far apart, a task whose own cold-start seed left it with no prices reads the shared Prices table again (#1583). */
export const SEED_RELOAD_ATTEMPTS = 6;
export const SEED_RELOAD_DELAY_MS = 2_000;

const hasPrices = (prices: SnapshotPriceSource): boolean => {
  const health = prices.health();
  return health.litellm.count > 0 || health.aws.count > 0;
};

async function maybeSeedPrices(input: {
  enabled: boolean;
  prices: SnapshotPriceSource;
  priceStore: DynamoPriceSnapshotStore;
  fetchFn: typeof fetch;
  now: () => number;
  log: GatewayLog;
  reloadDelayMs: number;
  sleep: (ms: number) => Promise<void>;
}): Promise<void> {
  if (!input.enabled) return;
  try { await seedPricesIfEmpty(input); } catch { input.log({ event: GATEWAY_LOG_EVENTS.priceFetchFailed }); }
  // #1583: a self-hosted gateway runs two tasks, and both seed an empty table at the same moment: one writes the prices, the other's seed can fail
  // (seen live: 14 ms later). That task served with no prices until the five-minute reload, and /healthz answered 200 for it, so half of the install's
  // readiness checks failed. Read the shared table again at once, and a few more times while it is still empty.
  for (let attempt = 0; attempt < SEED_RELOAD_ATTEMPTS && !hasPrices(input.prices); attempt += 1) {
    if (attempt > 0) await input.sleep(input.reloadDelayMs);
    try { await input.prices.reload(); } catch { /* the next attempt, or the five-minute maintenance reload, reads it again */ }
    if (hasPrices(input.prices)) input.log({ event: "price_reloaded_after_seed", attempt: attempt + 1 });
  }
}

function buildStandaloneKeys(config: ServeConfig, credentials: NonNullable<ServeDependencies["credentials"]>, now: () => number): LearningKeySource {
  return createStandaloneKeySource({
    region: config.region, credentials, now,
    secretArns: {
      ...(config.anthropicKeySecret === undefined ? {} : { anthropic: config.anthropicKeySecret }),
      ...(config.openaiKeySecret === undefined ? {} : { openai: config.openaiKeySecret }),
      ...(config.openrouterKeySecret === undefined ? {} : { openrouter: config.openrouterKeySecret }),
    },
  });
}

function buildStandaloneSourceReader(config: ServeConfig): AgentAiSourceReader {
  const providerMap: Record<GatewayStandaloneProvider, AgentAiSource> = {
    bedrock: "rovara", anthropic: "anthropic_key", openai: "openai_key", openrouter: "openrouter_key",
  };
  const configured: AgentAiSource[] = [
    ...(config.rovaraAi === undefined ? [] : ["rovara" as const]),
    ...(config.anthropicKeySecret === undefined ? [] : ["anthropic_key" as const]),
    ...(config.openaiKeySecret === undefined ? [] : ["openai_key" as const]),
    ...(config.openrouterKeySecret === undefined ? [] : ["openrouter_key" as const]),
  ];
  const primary: AgentAiSource = config.standaloneProvider !== undefined ? providerMap[config.standaloneProvider] : (configured[0] ?? "rovara");
  const fallback = configured.filter((source) => source !== primary);
  return {
    sourceFor: async () => primary,
    ...(fallback.length > 0 ? { orderFor: async () => ({ source: primary, fallback }) } : {}),
  };
}

function buildSwitchedOn(config: ServeConfig, standalone: boolean): Set<string> {
  const switchedOn = new Set<string>(config.aiSourceKinds ?? []);
  if (!standalone) return switchedOn;
  if (config.anthropicKeySecret !== undefined || config.standaloneProvider === "anthropic") switchedOn.add("anthropic");
  if (config.openaiKeySecret !== undefined || config.standaloneProvider === "openai") switchedOn.add("openai");
  if (config.openrouterKeySecret !== undefined || config.standaloneProvider === "openrouter") switchedOn.add("openrouter");
  return switchedOn;
}

function buildAgentAiDependencies(input: {
  config: ServeConfig;
  deps: ServeDependencies;
  companyKeys: LearningKeySource | undefined;
  agentAiSources: AgentAiSourceReader;
  rovaraBedrock: RovaraAi | undefined;
  switchedOn: ReadonlySet<string>;
  rovaraDisabled: ReadonlySet<string>;
  prices: SnapshotPriceSource;
  /** C-DISCOVER: a call to one model on the company's own source was refused for that model (set once the reachable-models store exists). */
  modelDenied?: ModelDenied;
}): Partial<Pick<GatewayDependencies, "agentKeys" | "reviewerGrants" | "agentAi" | "runPriceReady">> {
  if (input.companyKeys === undefined) return {};
  return {
    runPriceReady: () => input.prices.runPriceSnapshotVersion(),
    agentKeys: input.companyKeys,
    agentAi: {
      sources: input.agentAiSources,
      ...(input.rovaraBedrock === undefined ? {} : { rovara: input.rovaraBedrock }),
      ...(input.config.bedrockByo === undefined || input.deps.byoBedrock === undefined ? {} : { byo: input.deps.byoBedrock }),
      switchedOn: input.switchedOn,
      rovaraDisabled: input.rovaraDisabled,
      ...(input.modelDenied === undefined ? {} : { modelDenied: input.modelDenied }),
      openai: { transport: input.deps.openaiAgentTransport ?? createChatTransport("openai", { translate: true }), maxOutputTokens: (model: string) => input.prices.maxOutputTokens("openai", model) },
      openrouter: { transport: input.deps.openrouterAgentTransport ?? createChatTransport("openrouter", { translate: true }), maxOutputTokens: (model: string) => input.prices.maxOutputTokens("openrouter", model) },
      endpoint: { transport: input.deps.endpointTransport ?? ((target, onRefused, company) => createEndpointTransport(target, { onRefused, company })), maxOutputTokens: (provider: string, model: string) => input.prices.maxOutputTokens(provider, model) },
    },
  };
}

/** The product route's OpenAI, OpenRouter and Anthropic transports: the fixed-host ones unless a test gives its own. Never the agent route's source. */
function productChatTransports(given: ServeDependencies["productChatTransports"]): Required<NonNullable<ServeDependencies["productChatTransports"]>> {
  return { openai: given?.openai ?? createChatTransport("openai", { translate: false, responses: true }), openrouter: given?.openrouter ?? createChatTransport("openrouter", { translate: false }), anthropic: given?.anthropic ?? createAnthropicTransport() };
}
/** GATEWAY-PRICING-1: one read (GET) of a fixed path of a project's own address, through the address guard, counted on that project's own resolve limiter (never the coding one). */
type EndpointRead = NonNullable<NonNullable<ProductRouteOptions["endpoint"]>["read"]>;
const productEndpointReader = (given: EndpointRead | undefined): EndpointRead => given ?? ((target, path, key, company, project, signal) => getEndpointJson(target, path, key, signal, { limiter: productResolveLimiter, company: JSON.stringify([company, project]) }));
/** AI-STORES V3-3: a project's own OpenAI-compatible address: the endpoint transport with the answer passed through, unless a test gives its own. Never the agent route's (that one translates). */
function productEndpointTransport(given: ServeDependencies["productEndpointTransport"]): NonNullable<ServeDependencies["productEndpointTransport"]> {
  return given ?? ((target, onRefused, company, project) => createProductEndpointTransport(target, { onRefused, company, project }));
}
/** The gateway's copy of OpenRouter's model list: the one a test gives, else the one read from the prices table. */
const openRouterCatalogOf = (deps: ServeDependencies, store: DynamoOpenRouterCatalogStore, now: () => number): Pick<OpenRouterCatalogSource, "reload"> & OpenRouterRows => deps.openRouterCatalog ?? new OpenRouterCatalogSource(store, { now });

export async function startServe(config: ServeConfig, deps: ServeDependencies = {}): Promise<RunningGateway> {
  const log = deps.log ?? jsonLog();
  const now = deps.now ?? Date.now;
  const credentials = deps.credentials ?? credentialsFromEnvironment(deps.env ?? process.env);
  const db = deps.db ?? new Dynamo({ region: config.region, credentials });
  // Given meters are checked before anything is read; the deployed ones, built from the configured tables, again after.
  checkMeters(config, deps);
  const priceStore = new DynamoPriceSnapshotStore(db, config.tables.prices);
  // The live model catalog and the operator's hide overlay (model-catalog-view.ts): read from the prices table; nothing read (or a failed read) serves exactly the hard-coded seeds.
  const catalogLive: CatalogLive = liveCatalogOf(deps.catalogLive, db, config.tables.prices, now);
  const openRouterSource = openRouterCatalogOf(deps, new DynamoOpenRouterCatalogStore(db, config.tables.prices), now);
  const openRouterCatalog = catalogLive.openRouterRows(openRouterSource);
  const prices = new SnapshotPriceSource(priceStore, { now, openRouter: openRouterCatalog });
  await prices.reload();
  // A list that cannot be read never stops the gateway: OpenRouter models are simply not served until one reads, and the last good list stays.
  await openRouterSource.reload().catch(() => undefined);
  await catalogLive.reload();
  const runSeedIfEmpty = () => maybeSeedPrices({
    enabled: config.seedPricesOnStart === true, prices, priceStore, fetchFn: deps.fetch ?? fetch, now, log,
    reloadDelayMs: deps.seedReloadDelayMs ?? SEED_RELOAD_DELAY_MS, sleep: (ms) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }),
  });
  await runSeedIfEmpty();
  const standalone = config.tables.companies === undefined;
  const funding = standalone ? undefined : publicFunding(db, config.tables.companies!, config.tables.meter);
  const caps = deps.caps ?? (standalone ? new StaticBudgetCaps(config.defaultCaps!) : new CompanyBudgetCaps(db, config.tables.companies!));
  // The deployed product and learning routes, from the configured tables (deps.product / deps.learning still win: tests).
  const built = deployedRoutes(config, deps, { db, credentials, now, prices, caps, openRouter: openRouterCatalog });
  deps = { ...deps, ...(built.product === undefined ? {} : { product: built.product }), ...(built.learning === undefined ? {} : { learning: built.learning }), ...(built.answers === undefined ? {} : { answers: built.answers }), ...(built.agentKeys === undefined ? {} : { agentKeys: built.agentKeys }), ...(built.byo === undefined ? {} : { byoBedrock: built.byo.agent }) };
  // Company-key mode never starts without the company key source (no silent fallback to the install key).
  const companyKeys = standalone ? (deps.agentKeys ?? buildStandaloneKeys(config, credentials, now)) : (config.agentKeys === "company" ? deps.agentKeys : undefined);
  if (config.agentKeys === "company" && companyKeys === undefined) throw new Error("company-key mode needs the company key store");
  deps = { ...deps, ...installSourceRoutes(config, deps, { db, now, keys: companyKeys }) };
  checkMeters(config, deps);
  const meter = new DynamoMeter({ db, tables: config.tables, now });
  const modelLimits = deps.modelLimits ?? modelLimitsFrom(prices);
  const transport = deps.transport ?? createAnthropicTransport();
  // DEC 254zzz312: company-billed Rovara AI for learning and answers too; only configured exempt companies are free.
  const agentAiSources = deps.agentAiSources ?? (standalone ? buildStandaloneSourceReader(config) : new CompanyAgentAiSource(db, config.tables.companies!));
  const switchedOn = buildSwitchedOn(config, standalone);
  // The deploy's disabled list is the seed of the live one: an operator's hide adds to it and an unhide takes a name off it (model-catalog-view.ts).
  const rovaraDisabled = catalogLive.disabled(config.agentModelsDisabled ?? new Set<string>());
  // The allow-list is the seeds (the deploy's pairs) plus the models the catalog offers; one object the routes all hold, replaced under them on each refresh.
  const rovaraRef = rovaraSharedModels(config.rovaraAi, catalogLive);
  const rovaraModels = rovaraRef?.models;
  const rovaraBedrock: RovaraAi | undefined = rovaraRef === undefined ? undefined : {
    ...rovaraRef,
    transport: deps.bedrockTransport ?? createBedrockTransport({ region: config.region, credentials, now }), maxOutputTokens: (id: string) => prices.maxOutputTokens("bedrock", id),
  };
  const rovaraDefault = companyKeys === undefined || rovaraBedrock === undefined ? {} : { rovaraDefault: { ai: rovaraBedrock, sources: agentAiSources, disabled: rovaraDisabled, switchedOn } };
  const learning = deps.learning === undefined ? undefined : createLearningRoutes({
    ...rovaraDefault,
    keys: deps.learning.keys, meter: deps.learning.meter, companyCaps: caps, lessons: lessonsSwitch(db, config.tables.companies), transport,
    // Anthropic keeps the agent route's ceilings; the other providers' guards read their own price rows (and fall back to their own defaults).
    modelLimits: { maxOutputTokens: (provider, model) => provider === "anthropic" ? modelLimits.maxOutputTokens(provider, model) : prices.maxOutputTokens(provider, model) },
    transports: deps.learning.transports ?? { gemini: createGeminiTransport(), vertex: createVertexTransport(), openai: createChatTransport("openai", { translate: false }) },
    ...(deps.learning.monthCeilingMicros === undefined ? {} : { monthCeilingMicros: deps.learning.monthCeilingMicros }),
  });
  const upkeepLimits: UpkeepLimits = deps.upkeepLimits ?? (standalone ? { limitFor: async () => undefined } : new CompanyUpkeepLimits(db, config.tables.companies!));
  // A company that chose its own Bedrock is answered on it, as its agents are (the same connection, role and sessions); only where the agent route offers own Bedrock (company-key mode with BYO built).
  const answersByo = companyKeys === undefined || config.bedrockByo === undefined || deps.byoBedrock === undefined ? {} : { byoSource: { byo: deps.byoBedrock, sources: agentAiSources, switchedOn, prices } };
  const answers = deps.answers === undefined ? undefined : createAnswersRoutes({
    ...rovaraDefault, ...answersByo,
    keys: deps.answers.keys, meter: deps.answers.meter, companyCaps: caps, limits: deps.answersLimits ?? answersLimits(db, config.tables.companies), transport,
    modelLimits: { maxOutputTokens: (provider, model) => provider === "anthropic" ? modelLimits.maxOutputTokens(provider, model) : prices.maxOutputTokens(provider, model) },
    transports: deps.answers.transports ?? { gemini: createGeminiTransport(), vertex: createVertexTransport(), openai: createChatTransport("openai", { translate: false }) },
    ...(deps.answers.monthDefaultMicros === undefined ? {} : { monthDefaultMicros: deps.answers.monthDefaultMicros }),
  });
  // The ended-task record: the server reads it on every agent call; the task-ended notice (task-ended-notice.ts) is the only writer.
  const endedTasks = new DynamoEndedTasks(db, config.tables.markers, now);
  // C-DISCOVER: set below once the reachable-models store exists; the agent route calls it when a model on the company's own source is refused.
  const reachableDenied: { hook?: ModelDenied | undefined } = {};
  const handlerDeps: GatewayDependencies = {
    catalog: catalogLive, modelUse: new DynamoModelUse(db, config.tables.prices, now),
    ...(standalone ? {} : { publicFunding: funding, rovaraAiSetting: new InstallRovaraAi(db, config.tables.companies!, now), rovaraAllowance: new CompanyRovaraAllowance(db, config.tables.companies!, config.allowanceFallback) }),
    // Only the route's admitted, revision-bound source can produce a receipt. Older adapters
    // without that evidence keep legacy provisional settlement; nothing is inferred from a token.
    chargeReceipts: { source: (_claims, _model, resolved) => resolved },
    verifyToken: createTaskTokenVerifier({ registry: new StaticInstallRegistry([config.install]), readJwks: createJwksReader(deps.fetch ?? fetch), now }),
    ended: endedTasks, meter, caps, prices, now, openRouter: openRouterCatalog,
    // The busy answer is counted from its log line (overrun_busy); the process needs no metrics permission.
    metrics: { overrunBusy: () => undefined },
    modelLimits,
    // Company-key mode / standalone mode: the install key is never read (a call goes out through `agentKeys` / `agentAi`).
    keys: companyKeys !== undefined ? NO_INSTALL_KEY : deps.keys ?? createSecretsManagerKeys({ region: config.region, credentials, secretArns: { anthropic: config.anthropicKeySecret! }, now }),
    // DEC 254zzz41: reviewer grants are claimed once, durably, in the markers table (company keys, TTL): company-key mode only.
    ...(companyKeys === undefined ? {} : { reviewerGrants: new DynamoReviewerGrants(db, config.tables.markers, now) }),
    ...buildAgentAiDependencies({ config, deps, companyKeys, agentAiSources, rovaraBedrock, switchedOn, rovaraDisabled, prices, modelDenied: (iss, cid, source, model, why) => { reachableDenied.hook?.(iss, cid, source, model, why); } }),
    transport,
    log: (event) => log({ ...event }),
    ...(deps.product === undefined ? {} : { product: deps.product.routes }),
    ...(learning === undefined ? {} : { learning }),
    ...(answers === undefined ? {} : { answers }),
    upkeep: upkeepLimits,
  };
  const handler = createGatewayHandler(handlerDeps);
  // Cloud's Vertex connection test (PRODUCT-VERTEX-CLOUD-CONNECT): only with Vertex, the MAC key and a KMS that can verify.
  const vertexCheck = built.vertex === undefined || built.verifier === undefined || config.product?.macKeyArn === undefined ? undefined
    : createVertexCheckHandler({ issuer: config.install.issuer, kms: built.verifier, macKeyId: config.product.macKeyArn, vertex: built.vertex, now });
  // DEC 238: Cloud's Bedrock set-up and connection test, only with BYO Bedrock built and a KMS that can verify Cloud's MAC.
  const bedrockCalls = built.byo?.service;
  // The models one company's agents may use (offered-models.ts), signed by the install's broker with its task key: company-key or standalone mode.
  const offeredModels = companyKeys === undefined || handlerDeps.agentAi === undefined ? undefined : createOfferedModelsHandler({
    verify: createSignedTokenVerifier({ registry: new StaticInstallRegistry([config.install]), readJwks: createJwksReader(deps.fetch ?? fetch), now }, SERVICE_TOKEN_KIND),
    sources: handlerDeps.agentAi.sources, disabled: rovaraDisabled, catalog: catalogLive,
    ...maxNamesOf(config.rovaraAi),
    keys: companyKeys,
    ...(rovaraRef === undefined ? {} : { rovara: rovaraRef }),
    ...(config.bedrockByo === undefined || deps.byoBedrock === undefined ? {} : { byo: deps.byoBedrock }), now,
    switchedOn, chat: { openai: true, openrouter: true }, openRouter: openRouterCatalog, log: (event) => log({ ...event }),
    // DEC 254zzz96 (2): list prices on the offered list: to every reader only when switched on (display only), and always to a reader that asked for the facts (the price shown beside each offered model).
    displayNameOf: (model: string, source: AgentAiSource | undefined) => offeredDisplayName(catalogLive, openRouterCatalog, model, source),
    // The facts of each model (maker, strength order, ratings with their source, lifecycle, the check's result), from the catalog's records and the ratings (model-rating-view.ts); sent only where the catalog is on, as the names are.
    factsOf: (model: string, source: AgentAiSource | undefined) => offeredFacts(catalogLive, model, source),
    priceOf: (model: string, source: AgentAiSource | undefined, byoModels?: ReadonlyMap<string, string>) => offeredModelPrice(prices, model, source, rovaraModels, byoModels), ...(config.offeredPrices === true ? {} : { pricesOnlyToFactsReaders: true }),
    // DEC 254zzz41: what reviews may use, from the company's real connections and the room left in its one company cap (the agent meter's company row).
    reviewer: { keys: companyKeys, companyLimitMicros: (iss: string, cid: string) => companyRoomMicros(caps, meter, iss, cid) },
    // The endpoint's registered model names, from the company's sealed endpoint account (this company only).
    endpointModels: async (iss: string, cid: string) => { const text = await companyKeys.keyFor(iss, cid, "endpoint"); const c = text === undefined ? undefined : parseEndpointConnect(text, { project: false }); // An endpoint whose address the agent route's guard refuses offers nothing (the route would refuse it: review 1, Low 1).
      return c === undefined || endpointTarget(c.baseUrl) === undefined ? undefined : c.models.map((m) => m.name); },
  });
  // DEC 253k: Code's eval spend authority (eval-authority.ts), answered from the product route's eval stages (the stored approval,
  // the approver's role and the project's own key connection), signed by the install's broker with its task key. Only where the
  // product route holds eval stages; otherwise the path is the product route's 404.
  const authorityStages = (deps.product?.routes as { evalStages?: ProductEvalStages } | undefined)?.evalStages;
  const evalAuthority = authorityStages === undefined ? undefined : createEvalAuthorityHandler({
    verify: createSignedTokenVerifier({ registry: new StaticInstallRegistry([config.install]), readJwks: createJwksReader(deps.fetch ?? fetch), now }, EVAL_AUTHORITY_TOKEN_KIND),
    stages: authorityStages, now,
  });
  // DEC 253q (c): Code's eval monthly cap (eval-cap.ts), min(company, project) monthly cap from the company budget source the agent
  // calls read (`caps`: CompanyBudgetCaps over Cloud's Companies table unless a test gives its own), signed with the task key.
  const evalCap = createEvalCapHandler({
    verify: createSignedTokenVerifier({ registry: new StaticInstallRegistry([config.install]), readJwks: createJwksReader(deps.fetch ?? fetch), now }, EVAL_CAP_TOKEN_KIND),
    caps, now,
    // L4-T3: the project's own key connection, from the same stages the authority is answered from (absent where the route holds none: the answer then has no `connected`).
    ...(authorityStages === undefined ? {} : { connection: authorityStages }),
  });
  // L4-CAPR: Code's read of one project's nightly upkeep cap (upkeep-cap-read.ts), over the SAME limits the agent route enforces and the agent meter, signed with the task key.
  const upkeepCapRead = createUpkeepCapReadHandler({
    verify: createSignedTokenVerifier({ registry: new StaticInstallRegistry([config.install]), readJwks: createJwksReader(deps.fetch ?? fetch), now }, UPKEEP_CAP_READ_TOKEN_KIND),
    limits: upkeepLimits, meter, now,
  });
  // GATEWAY-RUN-CHARGES-ROUTE: Code's read of one run's actual charges (run-charges-read.ts), from the agent meter's receipts, signed with the task key.
  const runCharges = createRunChargesHandler({
    verify: createSignedTokenVerifier({ registry: new StaticInstallRegistry([config.install]), readJwks: createJwksReader(deps.fetch ?? fetch), now }, RUN_CHARGES_TOKEN_KIND),
    meter, now,
  });
  // PRICING PR 12 (F2): Code's read of the company's per-task cap (task-cap-read.ts), over the SAME caps the agent route enforces, signed with the task key: the limit Code shows is never above it.
  const taskCapRead = createInstallTaskCapReadHandler({ funding, install: config.install, fetch: deps.fetch, caps, now });
  const companyCapRead = companyCapReadHandler(upkeepCapRead, taskCapRead);
  const rateQuote = companyKeys === undefined ? undefined : createRateQuoteHandler({
    verify: createSignedTokenVerifier({ registry: new StaticInstallRegistry([config.install]), readJwks: createJwksReader(deps.fetch ?? fetch), now }, RATE_QUOTE_TOKEN_KIND),
    sources: agentAiSources, keys: companyKeys, prices, region: config.region, now, disabled: rovaraDisabled, switchedOn, openRouter: openRouterCatalog, catalog: catalogLive,
    offeredProviders: new Set(["anthropic", ...(companyKeys === undefined ? [] : ["openai", "openrouter"]), ...(config.rovaraAi === undefined && (config.bedrockByo === undefined || handlerDeps.agentAi?.byo === undefined) ? [] : ["bedrock"])]),
    ...(rovaraRef === undefined ? {} : { rovara: rovaraRef }),
    ...(handlerDeps.agentAi?.byo === undefined ? {} : { byo: handlerDeps.agentAi.byo }),
    // RATE-QUOTE-WHY: each quote that is not given says why (a fixed reason code), so a refused key mint can be traced to its cause.
    log: (event) => log({ ...event }),
  });
  // C-DISCOVER: Code's broker reads (and refreshes) the models one company can reach through its OWN connected sources (reachable-models-route.ts), signed with the task key.
  const reachable = reachableService({ keys: companyKeys, records: config.tables.records, db, prices, now, install: config.install, fetchFn: deps.fetch ?? fetch, ...(handlerDeps.agentAi?.byo === undefined ? {} : { byo: handlerDeps.agentAi.byo }), log: (event) => log({ ...event }) });
  reachableDenied.hook = reachable?.denied;
  const reachableModels = reachable?.handler;
  const testModel = testModelService({ companyKeys, standalone, config, install: config.install, fetchFn: deps.fetch ?? fetch, db, prices, openRouter: openRouterCatalog, now });
  // L4-HW3c: the company's approved rules for Code's hosted broker (company-instructions.ts), from Cloud's Companies table (the same read-only grant as the budgets), signed with the task key.
  const companyInstructions = createCompanyInstructionsHandler({
    verify: createSignedTokenVerifier({ registry: new StaticInstallRegistry([config.install]), readJwks: createJwksReader(deps.fetch ?? fetch), now }, COMPANY_INSTRUCTIONS_TOKEN_KIND),
    rules: deps.companyInstructions ?? (standalone ? { read: async () => undefined } : new CompanyStoredInstructions(db, config.tables.companies!)), now,
  });
  // COMPANY-MOVE: Code's broker reads and writes the company's limits, AI choice and lessons switch (company-records-route.ts), signed with the task key. Only where the records table is configured.
  const companyRecords = config.tables.records === undefined ? undefined : createCompanyRecordsHandler({
    verify: createSignedTokenVerifier({ registry: new StaticInstallRegistry([config.install]), readJwks: createJwksReader(deps.fetch ?? fetch), now }, COMPANY_RECORDS_TOKEN_KIND),
    records: new CompanyRecords(db, config.tables.records, now), spend: meter, sourceStops: meter, now,
  });
  // Code tells the gateway a task ended (closed or merged): the record above, written once and never undone (task-ended-notice.ts), signed with the task key.
  const taskEnded = createTaskEndedHandler({
    verify: createSignedTokenVerifier({ registry: new StaticInstallRegistry([config.install]), readJwks: createJwksReader(deps.fetch ?? fetch), now }, TASK_ENDED_TOKEN_KIND),
    ended: endedTasks, log: (line) => log({ ...line }), now,
  });
  const endpointHosts = endpointHostsService(built.hostKeys, config, deps, now);
  const exactServices = new Map<string, (req: IncomingMessage, res: ServerResponse) => Promise<void>>([
    [COMPANY_INSTRUCTIONS_PATH, companyInstructions], [TASK_ENDED_PATH, taskEnded], [EVAL_CAP_PATH, evalCap], ...(companyRecords === undefined ? [] : [[COMPANY_RECORDS_PATH, companyRecords] as const]),
  ]);
  const inFlight = new Set<Promise<void>>();
  let draining = false;
  const refuse = (res: ServerResponse) => { res.writeHead(503, { "content-type": "application/json", "cache-control": "no-store", connection: "close" }); res.end(UNAVAILABLE); };
  const server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    // Once draining, the health check fails and a new request (on a kept-alive connection) is refused; open calls finish.
    if (draining) { refuse(res); return; }
    const path = (req.url ?? "").split("?", 1)[0];
    const service = vertexCheck !== undefined && path === VERTEX_CHECK_PATH ? vertexCheck
      : bedrockCalls !== undefined && (path === BEDROCK_SETUP_PATH || path === BEDROCK_CHECK_PATH) ? bedrockCalls[path]
      : offeredModels !== undefined && OFFERED_MODELS_PATH.test(req.url ?? "") ? offeredModels
      : reachableModels !== undefined && REACHABLE_MODELS_PATH.test(req.url ?? "") ? reachableModels
      : isCompanyCapReadPath(req.url ?? "") ? companyCapRead
      : RUN_CHARGES_PATH.test(path ?? "") ? runCharges
      : evalAuthority !== undefined && path === EVAL_AUTHORITY_PATH ? evalAuthority
      : serviceByPattern([[RATE_QUOTE_PATH, rateQuote], [TEST_MODEL_PATH, testModel]], req.url ?? "") ?? serviceAt(exactServices, endpointHosts, path ?? "");
    const running = (service !== undefined ? service(req, res) : handler(req, res)).catch(() => { if (!res.headersSent) refuse(res); else res.destroy(); });
    inFlight.add(running); void running.finally(() => inFlight.delete(running));
  });
  // The load balancer keeps idle connections for up to an hour; the target must keep them at least as long, or it would cut
  // a connection the balancer is about to reuse (a 502). A request's own time is bounded by handleGateway's deadline.
  server.keepAliveTimeout = (GATEWAY_DRAIN_MS / 1000 + 5) * 1000;
  server.headersTimeout = server.keepAliveTimeout + 1000;
  server.requestTimeout = 0;
  server.timeout = 0;
  if (deps.listen !== false) await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(deps.port ?? config.port, deps.host ?? "0.0.0.0", () => { server.off("error", reject); resolve(); }); });

  let maintaining: Promise<void> | undefined;
  const maintain = (): Promise<void> => {
    maintaining ??= (async () => {
      try {
        await prices.reload();
        await openRouterSource.reload().catch(() => undefined);
        await catalogLive.reload();
        await runSeedIfEmpty();
        const runId = randomUUID();
        const expiry = await runExpirySweep({ meter, now: now(), runId, log: (line) => log({ ...line }) });
        const corrections = await runCorrections({ meter, prices, caps, now: now(), runId, log: (line) => log({ ...line }) });
        // Holds whose settle never landed are closed at their estimate (never $0); a swept hold is logged, not alarmed.
        const holds = await meter.sweepOpenHolds(now(), HOLD_SWEEP_PER_PASS);
        if (holds.swept + holds.failed > 0) log({ event: "holds_swept", swept: holds.swept, failed: holds.failed, more: holds.more });
        if (deps.product !== undefined) {
          // The product meter: the same sweep, expiry and corrections, with the product caps. A failure here never stops the agent pass above.
          try {
            const p = deps.product;
            // Expired eval stages first (released at their own spend; a call still open keeps the whole hold), then the meter's
            // open holds: a stage hold is swept there only after its own end (ReserveInput.sweepAfter).
            // The stages the product route holds, also when only the route was given them (createProductRoutes evalStages).
            const routeStages = (p.routes as { evalStages?: Pick<ProductEvalStages, "sweep"> }).evalStages;
            for (const productStages of new Set([p.stages, routeStages])) {
              if (productStages === undefined) continue;
              const stages = await productStages.sweep(now());
              if (stages.released + stages.failed > 0) log({ event: "eval_stages_released", route: "product", released: stages.released, failed: stages.failed });
            }
            const productHolds = await p.meter.sweepOpenHolds(now(), HOLD_SWEEP_PER_PASS);
            if (productHolds.swept + productHolds.failed > 0) log({ event: "holds_swept", route: "product", swept: productHolds.swept, failed: productHolds.failed, more: productHolds.more });
            await runExpirySweep({ meter: p.meter, now: now(), runId, log: (line) => log({ ...line, route: "product" }) });
            await runCorrections({ meter: p.meter, prices, caps: p.caps, now: now(), runId, log: (line) => log({ ...line, route: "product" }) });
          } catch { log({ event: "maintenance_failed", route: "product" }); }
        }
        if (deps.learning !== undefined && learning !== undefined) {
          // The learning meter: the same sweep, expiry and corrections, with the learning caps. A failure never stops the passes above.
          try {
            const m = deps.learning.meter;
            const learningHolds = await m.sweepOpenHolds(now(), HOLD_SWEEP_PER_PASS);
            if (learningHolds.swept + learningHolds.failed > 0) log({ event: "holds_swept", route: "learning", swept: learningHolds.swept, failed: learningHolds.failed, more: learningHolds.more });
            await runExpirySweep({ meter: m, now: now(), runId, log: (line) => log({ ...line, route: "learning" }) });
            await runCorrections({ meter: m, prices, caps: learning.caps, now: now(), runId, log: (line) => log({ ...line, route: "learning" }) });
          } catch { log({ event: "maintenance_failed", route: "learning" }); }
        }
        if (deps.answers !== undefined && answers !== undefined) {
          // The answers meter: the same sweep, expiry and corrections, with the answers caps. A failure never stops the passes above.
          try {
            const m = deps.answers.meter;
            const answersHolds = await m.sweepOpenHolds(now(), HOLD_SWEEP_PER_PASS);
            if (answersHolds.swept + answersHolds.failed > 0) log({ event: "holds_swept", route: "answers", swept: answersHolds.swept, failed: answersHolds.failed, more: answersHolds.more });
            await runExpirySweep({ meter: m, now: now(), runId, log: (line) => log({ ...line, route: "answers" }) });
            await runCorrections({ meter: m, prices, caps: answers.caps, now: now(), runId, log: (line) => log({ ...line, route: "answers" }) });
          } catch { log({ event: "maintenance_failed", route: "answers" }); }
        }
        log({ event: "maintenance", corrected: corrections.corrected, skipped: corrections.skipped + expiry.skipped, expired: expiry.expired, unknown: corrections.unknown + expiry.unknown, more: corrections.more || expiry.more });
      } catch { log({ event: "maintenance_failed" }); }
      finally { maintaining = undefined; }
    })();
    return maintaining;
  };
  const timer = setInterval(() => { void maintain(); }, deps.maintenanceMs ?? MAINTENANCE_MS);
  timer.unref();
  // A hide must reach every task within seconds, not a maintenance pass: the catalog view refreshes on its own short timer.
  const catalogRefresh = catalogLive.start();

  let drained: Promise<void> | undefined;
  const drain = (): Promise<void> => {
    drained ??= (async () => {
      draining = true; clearInterval(timer); catalogRefresh.stop();
      log({ event: "draining", open: inFlight.size });
      const closed = new Promise<void>((resolve) => { server.close(() => resolve()); });
      server.closeIdleConnections();
      const limit = setTimeout(() => { log({ event: "drain_timeout", open: inFlight.size }); server.closeAllConnections(); }, deps.drainMs ?? GATEWAY_DRAIN_MS);
      // Every open call ends (and settles: the settle runs in handleGateway's finally) before the process may exit.
      while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
      server.closeIdleConnections();
      await closed;
      clearTimeout(limit);
      await maintaining?.catch(() => undefined);
      log({ event: "stopped" });
    })();
    return drained;
  };
  const port = deps.listen === false ? 0 : (server.address() as AddressInfo).port;
  log({ event: "started", mode: "serve", port });
  return { server, port, draining: () => draining, drain, maintain };
}

/**
 * #1685: with no product key store (a standalone install), the learning and answers routes run on the install's own source, the one
 * the agent route uses (`keys`: its configured provider keys; Rovara's AI here is the install's own Bedrock, given to the routes as
 * `rovaraDefault`). Each route keeps its OWN meter, combined with the agent meter's company row, so its spend counts against the same
 * company cap. Nothing is built for routes whose tables are not configured, or that the caller gave (tests).
 */
function installSourceRoutes(config: ServeConfig, deps: ServeDependencies, shared: { db: Dynamo; now: () => number; keys: LearningKeySource | undefined }): Pick<ServeDependencies, "learning" | "answers"> {
  const keys = shared.keys;
  if (config.product !== undefined || keys === undefined) return {};
  const combinedCompany = { meter: config.tables.meter, markers: config.tables.markers };
  const route = (tables: LearningConfig | undefined, given: unknown) => tables === undefined || given !== undefined ? undefined
    : { keys, meter: new DynamoMeter({ db: shared.db, tables: { meter: tables.meter, ledger: tables.ledger, markers: tables.markers }, now: shared.now, combinedCompany }) };
  const learning = route(config.learning, deps.learning);
  const answers = route(config.answers, deps.answers);
  return { ...(learning === undefined ? {} : { learning }), ...(answers === undefined ? {} : { answers }) };
}

/** An install without Cloud's Companies table has no per-company lessons switch: Code decides when a lesson is learned. */
const LESSONS_ALWAYS_ON: LessonsSwitch = { isOn: async () => true };
const lessonsSwitch = (db: Dynamo, companies: string | undefined): LessonsSwitch => companies === undefined ? LESSONS_ALWAYS_ON : new CompanyLessonsSwitch(db, companies);
/** ...nor a company's own answers limit: every company gets the answers default (ANSWERS_DEFAULT_MONTH_MICROS), within its company cap. */
const NO_OWN_ANSWERS_LIMIT: AnswersLimits = { limitFor: async () => undefined };
const answersLimits = (db: Dynamo, companies: string | undefined): AnswersLimits => companies === undefined ? NO_OWN_ANSWERS_LIMIT : new CompanyAnswersLimits(db, companies);

/** Company-key mode's install key: refuses every read (the agent route never asks it there; this is the second lock). */
const NO_INSTALL_KEY: ProviderKeys = { keyFor: async () => { throw new ProviderKeyUnavailable(); } };

/** The product key store's writes run in Cloud's settings routes; the gateway only reads keys and records warnings (no fingerprint). */
const READ_ONLY_FINGERPRINT: ProductKeyFingerprinter = async () => { throw new Error("the gateway does not change product keys"); };

/**
 * The deployed product route (key store over the product key table with its own KMS key, the product meter combined with the
 * agent meter's company row, the shared eval stage table, the production eval approvals and budgets, DynamoDB overrun marks,
 * Gemini over HTTPS with media prices) and the learning route (the company's own account from the same key store, its own meter
 * combined the same way). Nothing is built for settings that are absent.
 */
function deployedRoutes(config: ServeConfig, deps: ServeDependencies, shared: { db: Dynamo; credentials: CredentialSource; now: () => number; prices: SnapshotPriceSource; caps: CapsSource; openRouter: OpenRouterRows }): { product?: NonNullable<ServeDependencies["product"]>; learning?: NonNullable<ServeDependencies["learning"]>; answers?: NonNullable<ServeDependencies["answers"]>; vertex?: VertexTokens; verifier?: MacVerifier; agentKeys?: LearningKeySource; hostKeys?: ProductKeyStore; byo?: { agent: ByoBedrock; service?: ReturnType<typeof createBedrockServiceHandlers> } } {
  const p = config.product;
  const wantsAgentKeys = config.agentKeys === "company" && deps.agentKeys === undefined;
  const wantsByo = config.bedrockByo !== undefined && deps.byoBedrock === undefined;
  if (p === undefined || (deps.product !== undefined && (config.learning === undefined || deps.learning !== undefined) && (config.answers === undefined || deps.answers !== undefined) && !wantsAgentKeys && !wantsByo)) return {};
  const { db, now, prices, caps } = shared;
  const kms: KmsLike & Partial<MacVerifier> & Partial<MacGenerator> = deps.kms ?? awsKms({ region: config.region, credentials: shared.credentials, now });
  const verifier: MacVerifier | undefined = typeof kms.verifyMac === "function" ? { verifyMac: (input) => kms.verifyMac!(input) } : undefined;
  const store = new ProductKeyStore({ table: new DynamoProductKeyTable(db, p.keysTable), sealer: new ProductKeySealer(kmsProductKeyService(kms, p.keysKeyArn)), fingerprint: READ_ONLY_FINGERPRINT, now });
  const combinedCompany = { meter: config.tables.meter, markers: config.tables.markers };
  // DEC 238: the companies' own Bedrock: external ids from the gateway's own HMAC key, sessions through the broker role. The same
  // sessions serve the agent route and the product route (slice 2).
  let bedrockSessions: BedrockSessions | undefined; let bedrockExternalIds: BedrockExternalIds | undefined;
  if (config.bedrockByo !== undefined && (wantsByo || deps.product === undefined)) {
    if (typeof kms.generateMac !== "function") throw new Error("bring your own Bedrock needs a KMS that can make MACs");
    bedrockExternalIds = new BedrockExternalIds({ generateMac: (input) => kms.generateMac!(input) }, config.bedrockByo.externalIdKeyArn);
    bedrockSessions = new BedrockSessions({ http: deps.bedrockHttp ?? createTokenHttp(), aws: shared.credentials, brokerRoleArn: config.bedrockByo.brokerRoleArn, awsRegion: config.region, issuer: config.install.issuer, externalIds: bedrockExternalIds, now, log: deps.log });
  }
  let product: NonNullable<ServeDependencies["product"]> | undefined;
  let vertexTokens: VertexTokens | undefined;
  if (deps.product === undefined) {
    // The product meter is its own cap (owner 2026-11-29): it shares the agent meter's overrun marker and source stops but takes none of its company row.
    const productMeter = new DynamoMeter({ db, tables: { meter: p.meter, ledger: p.ledger, markers: p.markers }, now, combinedCompany, combinedCompanyRow: false });
    // PLAN-APPROVAL-CLAIM: a plan-keyed hold is approved by the broker's signed plan-approval claim (the install's task key, pinned like every service token), never by the stored spend approval.
    const planVerify = createPlanApprovalVerifier(config.install, deps.fetch, now);
    const evalStages = new ProductEvalStages({ approvals: storedEvalApprovals(store, now, { verify: planVerify }), budget: storedEvalBudget(store), now, store: new DynamoEvalStageStore(db, p.stages) });
    // Vertex (DEC 229b), only when the federation role is configured: tokens minted with this task's own credentials.
    const vertex = p.vertexFederationRoleArn === undefined ? undefined : new VertexTokens({ http: deps.vertexHttp ?? createTokenHttp(), aws: shared.credentials, federationRoleArn: p.vertexFederationRoleArn, awsRegion: config.region, now });
    const routes = createProductRoutes({
      keys: store, meter: productMeter, modelLimits: productModelLimitsFrom(prices), media: prices,
      // The project's own OpenAI, OpenRouter and Anthropic keys (PRODUCT-AI S2): the one chat transport, byte for byte, and the Anthropic one. Never the agent route's source.
      transports: { gemini: deps.geminiTransport ?? createGeminiTransport(), ...(vertex === undefined ? {} : { vertex: createVertexTransport() }), ...productChatTransports(deps.productChatTransports) },
      openRouter: shared.openRouter,
      ...(vertex === undefined ? {} : { vertex: { tokens: vertex } }),
      // Slice 2: the project's own role, or the company's it links to, through the same sessions as the agents' (the fixed Bedrock transport).
      ...(bedrockSessions === undefined ? {} : { bedrock: { sessions: bedrockSessions, transport: (region: string, credentials: CredentialSource) => deps.bedrockProductTransport?.(region, credentials) ?? createBedrockProductTransport({ region, credentials, now }) } }),
      endpoint: { transport: productEndpointTransport(deps.productEndpointTransport), read: productEndpointReader(deps.productEndpointRead) },
      overrun: new DynamoProductOverrunTasks(db, p.markers, now), companyCaps: caps, evalStages,
    });
    product = { routes, meter: productMeter, caps: routes.caps };
    vertexTokens = vertex;
  }
  let learning: NonNullable<ServeDependencies["learning"]> | undefined;
  if (config.learning !== undefined && deps.learning === undefined) {
    const l = config.learning;
    learning = { keys: storedLearningKeys(store), meter: new DynamoMeter({ db, tables: { meter: l.meter, ledger: l.ledger, markers: l.markers }, now, combinedCompany }) };
  }
  let answers: NonNullable<ServeDependencies["answers"]> | undefined;
  if (config.answers !== undefined && deps.answers === undefined) {
    const a = config.answers;
    answers = { keys: storedLearningKeys(store), meter: new DynamoMeter({ db, tables: { meter: a.meter, ledger: a.ledger, markers: a.markers }, now, combinedCompany }) };
  }
  // DEC 236: the agent route's company key is the same company-level source the learning route reads (provider "anthropic").
  const agentKeys = wantsAgentKeys ? storedLearningKeys(store) : undefined;
  // DEC 238: the companies' own Bedrock: external ids from the gateway's own HMAC key, sessions through the broker role.
  let byo: { agent: ByoBedrock; service?: ReturnType<typeof createBedrockServiceHandlers> } | undefined;
  if (wantsByo && config.bedrockByo !== undefined && bedrockSessions !== undefined && bedrockExternalIds !== undefined) {
    const externalIds = bedrockExternalIds; const sessions = bedrockSessions;
    byo = {
      agent: storedBedrock(store, sessions),
      ...(verifier === undefined || p.macKeyArn === undefined ? {} : { service: createBedrockServiceHandlers({ issuer: config.install.issuer, kms: verifier, macKeyId: p.macKeyArn, now, brokerRoleArn: config.bedrockByo.brokerRoleArn, externalIds, bedrock: sessions }) }),
    };
  }
  return {
    hostKeys: store,
    ...(byo === undefined ? {} : { byo }), ...(product === undefined ? {} : { product }), ...(learning === undefined ? {} : { learning }), ...(answers === undefined ? {} : { answers }), ...(vertexTokens === undefined ? {} : { vertex: vertexTokens }), ...(verifier === undefined ? {} : { verifier }), ...(agentKeys === undefined ? {} : { agentKeys }) };
}

/** The service handler of an exact path, else the endpoint hosts read's (a pattern path). */
function serviceAt<H>(exact: ReadonlyMap<string, H>, hosts: (path: string) => H | undefined, path: string): H | undefined {
  return exact.get(path) ?? hosts(path);
}
/**
 * AI-STORES V3-4 round 4: Code's broker reads the host names of a project's own address and the company's Coding AI address (endpoint-hosts.ts), to refuse them to the project's sandboxes, signed with the task key. Names only.
 * Answers the handler for a request path that is its own, or undefined.
 */
function endpointHostsService(keys: ProductKeyStore | undefined, config: ServeConfig, deps: ServeDependencies, now: () => number): (path: string) => ReturnType<typeof createEndpointHostsHandler> | undefined {
  if (keys === undefined) return () => undefined;
  const handler = createEndpointHostsHandler({
    verify: createSignedTokenVerifier({ registry: new StaticInstallRegistry([config.install]), readJwks: createJwksReader(deps.fetch ?? fetch), now }, ENDPOINT_HOSTS_TOKEN_KIND), keys, now,
  });
  return (path) => (ENDPOINT_HOSTS_PATH.test(path) ? handler : undefined);
}

export interface PriceFetchDependencies { env?: GatewayEnv; log?: GatewayLog; credentials?: CredentialSource; db?: Dynamo; fetch?: typeof fetch; now?: () => number }

/** The price job's second step: OpenRouter's public model list, only where `openrouter` is switched on (true when there is nothing to do). Never throws. */
async function fetchOpenRouterList(config: PriceFetchConfig, db: Dynamo, transport: ReturnType<typeof fetchTransport>, now: () => number, log: GatewayLog): Promise<boolean> {
  if (config.openRouterList !== true) return true;
  const at = now();
  const result = await refreshOpenRouterCatalog({
    store: new DynamoOpenRouterCatalogStore(db, config.tables.prices), now: at,
    fetch: (previous) => fetchOpenRouterCatalog(transport, { now: at, ...(previous === undefined ? {} : { previous: previous.entries }) }),
  });
  log(result.ok ? { event: GATEWAY_LOG_EVENTS.openRouterCatalogFetched, models: result.count } : { event: GATEWAY_LOG_EVENTS.openRouterCatalogFetchFailed });
  return result.ok;
}

/**
 * One price fetch (the EventBridge rule's task). Writes only the prices table. Two fetches that never fail each other: the prices (LiteLLM and AWS, the price snapshot) and OpenRouter's public
 * model list (its own item, no key). Returns the process exit code: 0 only when both saved.
 */
export async function runPriceFetch(config: PriceFetchConfig, deps: PriceFetchDependencies = {}): Promise<number> {
  const log = deps.log ?? jsonLog();
  let db: Dynamo;
  try { db = deps.db ?? new Dynamo({ region: config.region, credentials: deps.credentials ?? credentialsFromEnvironment(deps.env ?? process.env) }); }
  catch { log({ event: GATEWAY_LOG_EVENTS.priceFetchFailed }); log({ event: GATEWAY_LOG_EVENTS.openRouterCatalogFetchFailed }); return 1; }
  const now = deps.now ?? Date.now;
  const transport = fetchTransport(deps.fetch ?? fetch);
  const prices = await (async (): Promise<boolean> => {
    try {
      const store = new DynamoPriceSnapshotStore(db, config.tables.prices);
      const source = new SnapshotPriceSource(store, deps.now === undefined ? {} : { now: deps.now });
      await source.reload();
      const refresher = new PriceRefresher({
        store, prices: source,
        litellm: (previous) => fetchLiteLLM(transport, { previous }),
        aws: (previous) => fetchAWS(transport, { previous }),
        log: (line) => log({ ...line }),
      });
      const result = await refresher.run(now());
      if (!result.ok) { log({ event: GATEWAY_LOG_EVENTS.priceFetchFailed }); return false; }
      log({ event: GATEWAY_LOG_EVENTS.priceFetched, gained: result.gained });
      return true;
    } catch { log({ event: GATEWAY_LOG_EVENTS.priceFetchFailed }); return false; }
  })();
  const catalog = await fetchOpenRouterList(config, db, transport, now, log);
  // The model catalog (discovery, price gate, tool probe) runs on the fresh prices and never changes the exit code: the last good catalog keeps serving.
  await runCatalogIfConfigured(config.catalog, { db, table: config.tables.prices, log }, deps);
  return prices && catalog ? 0 : 1;
}

export interface ProcessHooks { onSignal(signal: "SIGTERM" | "SIGINT", handler: () => void): void; exit(code: number): void }

/** The whole process: read the settings, run the mode, drain on SIGTERM. A bad setting exits 2 with the variable's name logged. */
export async function runGateway(env: GatewayEnv, hooks: ProcessHooks, deps: ServeDependencies & PriceFetchDependencies = {}): Promise<RunningGateway | undefined> {
  const log = deps.log ?? jsonLog();
  let config: GatewayConfig;
  try { config = readGatewayConfig(env); }
  catch (error) { log({ event: "config_invalid", variable: error instanceof GatewayConfigError ? error.variable : "unknown" }); hooks.exit(2); return undefined; }
  if (config.mode === "price-fetch") { hooks.exit(await runPriceFetch(config, { ...deps, env, log })); return undefined; }
  let running: RunningGateway;
  try { running = await startServe(config, { ...deps, env, log }); }
  catch { log({ event: "start_failed" }); hooks.exit(1); return undefined; }
  const stop = () => { void running.drain().then(() => hooks.exit(0), () => hooks.exit(1)); };
  hooks.onSignal("SIGTERM", stop);
  hooks.onSignal("SIGINT", stop);
  return running;
}


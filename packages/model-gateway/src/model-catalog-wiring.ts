// How the catalog is wired into the two processes (process.ts calls these; each is small so process.ts stays one reading):
//   the price job   readCatalogJobConfig (its settings) and runCatalogAfterPrices (the catalog job, after the prices are fresh; never changes the job's exit code)
//   the serving     buildCatalogLive (the live view the routes read), and readRovaraAiModelsMax (the allow-list's size limit)
import { credentialsFromEnvironment, type CredentialSource } from "./aws.js";
import { parseRovaraAiModels, ROVARA_AI_MODELS_MAX, ROVARA_AI_MODELS_MAX_CEILING } from "./agent-ai.js";
import { GATEWAY_ENV } from "./deploy.js";
import type { Dynamo } from "./dynamo.js";
import { DynamoPriceSnapshotStore } from "./dynamo-prices.js";
import { DynamoOpenRouterCatalogStore, OpenRouterCatalogSource } from "./openrouter-catalog.js";
import { CATALOG_SOURCES, isCatalogSource } from "./gateway-model-catalog.js";
import { runCatalogJob, type CatalogJobConfig, type CatalogJobPorts } from "./model-catalog-job.js";
import { bedrockControl, bedrockQuotaList, jsonFetcher } from "./model-catalog-ports.js";
import { availabilityOf, quotaRowsOf } from "./model-catalog-access.js";
import { CatalogLive } from "./model-catalog-view.js";
import { ratingReader } from "./model-rating-store.js";
import { DynamoCatalogOperatorStore, DynamoCatalogRequests, DynamoCatalogRetirements, DynamoCatalogStore, DynamoModelUse, DynamoProbeSpend } from "./model-catalog-store.js";
import { SnapshotPriceSource } from "./price-index.js";
import { ProviderKeyAbsent, secretReader, SECRET_ARN } from "./secrets.js";

/** The catalog job's settings from the price job's environment; absent GATEWAY_CATALOG_SOURCES: no catalog work. */
export interface CatalogJobSettings extends CatalogJobConfig { keySecrets: Partial<Record<"openai" | "anthropic" | "openrouter", string>> }
type EnvReader = Readonly<Record<string, string | undefined>>;
type Fail = (variable: string) => never;

export function readCatalogJobConfig(env: EnvReader, region: string, fail: Fail): CatalogJobSettings | undefined {
  const raw = env[GATEWAY_ENV.catalogSources];
  if (raw === undefined) return undefined;
  const sources = raw.split(",").map((s) => s.trim());
  if (sources.length === 0 || sources.length > CATALOG_SOURCES.length || new Set(sources).size !== sources.length || !sources.every(isCatalogSource)) return fail(GATEWAY_ENV.catalogSources);
  const max = readRovaraAiModelsMax(env, fail);
  let rovaraSeeds: ReadonlyMap<string, string> = new Map();
  if (sources.includes("rovara")) {
    try { rovaraSeeds = parseRovaraAiModels(env[GATEWAY_ENV.rovaraAiModels] ?? "", region, max); } catch { return fail(GATEWAY_ENV.rovaraAiModels); }
  }
  const cap = env[GATEWAY_ENV.catalogProbeDailyCapMicros];
  if (cap !== undefined && (!/^\d{1,12}$/u.test(cap) || Number(cap) < 1)) return fail(GATEWAY_ENV.catalogProbeDailyCapMicros);
  const keySecrets = readKeySecrets(env, fail);
  return { sources, region, rovaraSeeds, ...(cap === undefined ? {} : { dailyCapMicros: Number(cap) }), keySecrets };
}

/** The name the stack gives a discovery key (infra/lib/model-gateway.ts catalogKeySecretName): inside the environment's own prefix, one of the three providers. A bare word, such as a key pasted by mistake, is never taken for a name. */
const CATALOG_KEY_SECRET_NAME = /^rovara-cloud\/[a-z0-9-]{1,64}\/catalog\/(?:openai|anthropic|openrouter)-key$/u;

/** One named secret per key provider (never a wildcard, never the key itself). Every one is optional: a provider without one is skipped (OpenAI, Anthropic) or listed but not probed (OpenRouter). */
function readKeySecrets(env: EnvReader, fail: Fail): CatalogJobSettings["keySecrets"] {
  const keySecrets: CatalogJobSettings["keySecrets"] = {};
  for (const [provider, name] of [["openai", GATEWAY_ENV.catalogOpenAiKeySecret], ["anthropic", GATEWAY_ENV.catalogAnthropicKeySecret], ["openrouter", GATEWAY_ENV.catalogOpenRouterKeySecret]] as const) {
    const arn = env[name];
    if (arn === undefined) continue;
    if (!SECRET_ARN.test(arn) && !CATALOG_KEY_SECRET_NAME.test(arn)) return fail(name);
    keySecrets[provider] = arn;
  }
  return keySecrets;
}

/** The price job's settings as an optional config entry (absent GATEWAY_CATALOG_SOURCES: no entry, no catalog work). */
export function catalogJobEntry(env: EnvReader, region: string, fail: Fail): { catalog?: CatalogJobSettings } {
  const catalog = readCatalogJobConfig(env, region, fail);
  return catalog === undefined ? {} : { catalog };
}

/** The serving process's catalog view: a test's own, or one read from the prices table. */
export function liveCatalogOf(given: CatalogLive | undefined, db: Dynamo, table: string, now: () => number): CatalogLive {
  return given ?? buildCatalogLive(db, table, now);
}

/** Rovara AI's allow-list as the three routes share it (the seeds plus the catalog's offered models, one live object), with its exempt companies and source id; undefined when Rovara AI is off. */
export function rovaraSharedModels(config: { models: ReadonlyMap<string, string>; exempt: ReadonlySet<string>; sourceId?: string } | undefined, live: CatalogLive): { models: ReadonlyMap<string, string>; exempt: ReadonlySet<string>; sourceId?: string } | undefined {
  if (config === undefined) return undefined;
  return { models: live.rovaraModels(config.models), exempt: config.exempt, ...(config.sourceId === undefined ? {} : { sourceId: config.sourceId }) };
}

/** The offered-models handler's size limit when the install sets one (GATEWAY_ROVARA_AI_MODELS_MAX). */
export function maxNamesOf(config: { max?: number } | undefined): { maxNames?: number } {
  return config?.max === undefined ? {} : { maxNames: config.max };
}

/** The catalog job after the prices are fresh, when this install runs one. Never throws. */
export async function runCatalogIfConfigured(settings: CatalogJobSettings | undefined, base: { db: Dynamo; table: string; log: CatalogJobPorts["log"] }, deps: { fetch?: typeof fetch; now?: () => number; credentials?: CredentialSource; env?: EnvReader }): Promise<void> {
  if (settings === undefined) return;
  await runCatalogAfterPrices(settings, { ...base, ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }), ...(deps.now === undefined ? {} : { now: deps.now }), ...(deps.credentials === undefined ? {} : { credentials: deps.credentials }), ...(deps.env === undefined ? {} : { env: deps.env }) });
}

/** GATEWAY_ROVARA_AI_MODELS_MAX: how many allow-list pairs and offered names one source may hold. Default ROVARA_AI_MODELS_MAX; at most the whole list's own limit. */
export function readRovaraAiModelsMax(env: EnvReader, fail: Fail): number {
  const raw = env[GATEWAY_ENV.rovaraAiModelsMax];
  if (raw === undefined) return ROVARA_AI_MODELS_MAX;
  const value = Number(raw);
  if (!/^\d{1,3}$/u.test(raw) || value < 1 || value > ROVARA_AI_MODELS_MAX_CEILING) return fail(GATEWAY_ENV.rovaraAiModelsMax);
  return value;
}

export interface CatalogRunDependencies { db: Dynamo; table: string; credentials?: CredentialSource; fetch?: typeof fetch; now?: () => number; env?: EnvReader; log: CatalogJobPorts["log"]; http?: CatalogJobPorts["http"] }

/** The catalog job after the prices are fresh. Never throws and never changes the price job's exit code: a catalog that cannot run is logged and the last good one keeps serving. */
export async function runCatalogAfterPrices(settings: CatalogJobSettings, deps: CatalogRunDependencies): Promise<void> {
  try {
    const now = deps.now ?? Date.now;
    const credentials = deps.credentials ?? credentialsFromEnvironment(deps.env ?? process.env);
    // OpenRouter's public list is the price job's own item (no key, no second fetch): the catalog reads it, and prices an OpenRouter model from it.
    const openRouterList = new OpenRouterCatalogSource(new DynamoOpenRouterCatalogStore(deps.db, deps.table), { now });
    const prices = new SnapshotPriceSource(new DynamoPriceSnapshotStore(deps.db, deps.table), { ...(deps.now === undefined ? {} : { now: deps.now }), openRouter: openRouterList });
    await prices.reload();
    await openRouterList.reload();
    const key = async (arn: string | undefined) => (arn === undefined ? undefined : keyReaderOrAbsent(secretReader({ region: settings.region, credentials, arn, allowName: true, now })));
    const stores = Object.fromEntries(CATALOG_SOURCES.map((s) => [s, new DynamoCatalogStore(deps.db, deps.table, s)])) as unknown as CatalogJobPorts["stores"];
    const [openai, anthropic, openrouter] = await Promise.all([key(settings.keySecrets.openai), key(settings.keySecrets.anthropic), key(settings.keySecrets.openrouter)]);
    const use = new DynamoModelUse(deps.db, deps.table, now);
    const http = deps.http ?? jsonFetcher(deps.fetch ?? fetch);
    const control = bedrockControl({ region: settings.region, credentials, http, now });
    const quotaList = bedrockQuotaList({ region: settings.region, credentials, http, now });
    await runCatalogJob(settings, {
      access: { availability: async (id) => availabilityOf(await control.availability(id)), quotas: async () => quotaRowsOf(await quotaList()) },
      stores, requests: new DynamoCatalogRequests(deps.db, deps.table, now), spend: new DynamoProbeSpend(deps.db, deps.table, now), prices,
      http, credentials, now, log: deps.log,
      keys: { ...(openai === undefined ? {} : { openai }), ...(anthropic === undefined ? {} : { anthropic }), ...(openrouter === undefined ? {} : { openrouter }) },
      openRouterList: async () => { const entries = openRouterList.entries(); return entries.length === 0 ? undefined : entries; },
      openRouterInUse: () => use.recent("openrouter", 30), retirements: () => new DynamoCatalogRetirements(deps.db, deps.table).all(),
    });
  } catch { deps.log({ event: "catalog_run_failed" }); }
}

/**
 * A discovery key the stack names whose secret does not exist yet (Secrets Manager's ResourceNotFoundException) is no key: that provider is skipped as `no_key`, exactly as one the stack did not name. Any other failure keeps
 * the key (it is read again by the run, which reports it), so a secret that exists but cannot be read is never hidden as "no key".
 */
export async function keyReaderOrAbsent(reader: { get(): Promise<{ value: string }> }): Promise<(() => Promise<string>) | undefined> {
  try { await reader.get(); } catch (error) { if (error instanceof ProviderKeyAbsent) return undefined; }
  return async () => (await reader.get()).value;
}

/** The serving gateway's live catalog view over the prices table (reads only). */
export function buildCatalogLive(db: Dynamo, table: string, now: () => number): CatalogLive {
  const catalog = Object.fromEntries(CATALOG_SOURCES.map((s) => [s, new DynamoCatalogStore(db, table, s)])) as unknown as ConstructorParameters<typeof CatalogLive>[0]["catalog"];
  return new CatalogLive({ catalog, overlay: new DynamoCatalogOperatorStore(db, table, now), retirements: new DynamoCatalogRetirements(db, table), ratings: ratingReader(db, table, now) }, now);
}

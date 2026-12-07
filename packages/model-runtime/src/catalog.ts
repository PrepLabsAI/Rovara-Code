import type { Api, Model } from "@earendil-works/pi-ai";
import { amazonBedrockProvider } from "@earendil-works/pi-ai/providers/amazon-bedrock";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { BEDROCK_REGION_PREFIXES, canonicalModelName, type ModelIdentifier } from "@agentx/contracts";

/**
 * The provider name a routed model is registered under. Here, not in index.ts: the package root loads the whole coding-agent runtime (which reads `import.meta.url` when it loads and cannot be bundled into a
 * CommonJS Lambda), so the control plane imports this from `@agentx/model-runtime/catalog`.
 */
export const ROUTE_PROVIDER = "rovara-route";

let catalogs: Map<string, ReadonlyMap<string, Model<Api>>> | undefined;

/** A Bedrock cross-region inference profile names its model with a geography prefix the catalog omits. */
const INFERENCE_PROFILE = new RegExp(`^(?:${BEDROCK_REGION_PREFIXES.join("|")})\\.`);

/** The installed Pi catalogs' entry for a model, which the runtime resolves models from; undefined when neither knows it. */
export function catalogModel(model: ModelIdentifier): Model<Api> | undefined {
  return loadCatalogs().get(model.provider)?.get(model.modelId);
}

function loadCatalogs(): Map<string, ReadonlyMap<string, Model<Api>>> {
  catalogs ??= new Map([
    ["openrouter", new Map(openrouterProvider().getModels().map((entry) => [entry.id, entry as Model<Api>]))],
    ["amazon-bedrock", new Map(amazonBedrockProvider().getModels().map((entry) => [entry.id, entry as Model<Api>]))],
    ["anthropic", new Map(anthropicProvider().getModels().map((entry) => [entry.id, entry as Model<Api>]))],
    ["openai", new Map(openaiProvider().getModels().map((entry) => [entry.id, entry as Model<Api>]))],
  ]);
  return catalogs;
}

/** The ids of the models the installed Pi catalog lists for one provider (`anthropic`, `openai`, `openrouter`, `amazon-bedrock`); none for a provider it does not know. For choosing among the models an install could call. */
export function catalogModelIds(provider: string): string[] {
  return [...(loadCatalogs().get(provider)?.keys() ?? [])];
}

/** The provider whose entry names a routed model, first: the model's own maker, then Bedrock's profiles, then the aggregator. */
const ROUTE_CATALOG_ORDER = ["anthropic", "openai", "amazon-bedrock", "openrouter"] as const;
let canonicalIndex: Map<string, { identity: ModelIdentifier; model: Model<Api> }> | undefined;

/**
 * The catalog entry a route's `catalog` names: an entry whose id is exactly that (a Bedrock inference-profile id, say), else
 * the one whose canonical name is (`gpt-5-4` for `gpt-5.4`). Undefined when the installed catalogs do not know the model,
 * as for a company's own model.
 */
export function catalogModelByName(name: string): { identity: ModelIdentifier; model: Model<Api> } | undefined {
  const all = loadCatalogs();
  for (const provider of ROUTE_CATALOG_ORDER) {
    const model = all.get(provider)?.get(name);
    if (model !== undefined) return { identity: { provider, modelId: name }, model };
  }
  if (canonicalIndex === undefined) {
    canonicalIndex = new Map();
    for (const provider of ROUTE_CATALOG_ORDER) {
      for (const [modelId, model] of all.get(provider) ?? []) {
        const key = canonicalModelName({ provider, modelId });
        if (!canonicalIndex.has(key)) canonicalIndex.set(key, { identity: { provider, modelId }, model });
      }
    }
  }
  return canonicalIndex.get(canonicalModelName({ provider: "anthropic", modelId: name }));
}

/**
 * Models Rovara's AI offers that the installed Pi catalogs do not list yet, priced at the rates the model gateway settles them at (USD per million tokens). The broker prices a booking or a cap from
 * `listPricesPerMillion`, so without a row here the model would fall to the broker's cautious fixed price (an Opus-rate guess). Exact ids only (a profile's geography changes its price), and a test
 * (tests/unit/broker-offered-model-prices.test.ts) holds every row equal to the gateway's own price and every offered model priced. Amazon Ergo 1.0, US profile: AWS's published US cross-Region
 * rates (input $1.10, output $3.30, cache read $0.033, cache write 30 minutes $1.375).
 */
export const GATEWAY_OFFERED_EXTRA_PRICES: Readonly<Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }>> = Object.freeze({
  "us.amazon.ergo-1.0": Object.freeze({ input: 1.1, output: 3.3, cacheRead: 0.033, cacheWrite: 1.375 }),
  // OpenAI's GPT-6 models on Bedrock, US profile: the US rate is 10% above the Global one (AWS Marketplace offers read 2026-12-07, standard tier, per million tokens, cache write 30 minutes).
  "us.openai.gpt-6.1-terra": Object.freeze({ input: 1.1, output: 5.5, cacheRead: 0.055, cacheWrite: 1.375 }),
  "us.openai.gpt-6.2-sol": Object.freeze({ input: 2.2, output: 11, cacheRead: 0.11, cacheWrite: 2.75 }),
  "us.openai.gpt-6-luna": Object.freeze({ input: 0.11, output: 0.55, cacheRead: 0.011, cacheWrite: 0.1375 }),
});
const EXTRA_PRICE_PROVIDERS: ReadonlySet<string> = new Set(["amazon-bedrock", ROUTE_PROVIDER]);

/** List prices in USD per million tokens, as the catalog records them; undefined for a model it does not know. */
export function listPricesPerMillion(model: ModelIdentifier): { input: number; output: number; cacheRead: number; cacheWrite: number } | undefined {
  // An exact id with a gateway row is priced from that row first: a `us.` profile can cost more than the catalog's price for the same model (OpenAI's GPT-6 models are 10% dearer on the US profile).
  if (EXTRA_PRICE_PROVIDERS.has(model.provider) && Object.hasOwn(GATEWAY_OFFERED_EXTRA_PRICES, model.modelId)) return { ...GATEWAY_OFFERED_EXTRA_PRICES[model.modelId]! };
  // A Bedrock inference profile is billed at its model's prices.
  const known = catalogModel(model)
    ?? (model.provider === "amazon-bedrock" ? catalogModel({ provider: model.provider, modelId: model.modelId.replace(INFERENCE_PROFILE, "") }) : undefined);
  if (known === undefined) return EXTRA_PRICE_PROVIDERS.has(model.provider) && Object.hasOwn(GATEWAY_OFFERED_EXTRA_PRICES, model.modelId) ? { ...GATEWAY_OFFERED_EXTRA_PRICES[model.modelId]! } : undefined;
  const { input, output, cacheRead, cacheWrite } = known.cost;
  return { input, output, cacheRead, cacheWrite };
}

/**
 * Claude models Amazon Bedrock serves through a geography's inference profiles (ids like
 * us.anthropic.claude-sonnet-4-6), as the installed Pi catalog names them. The model proxy serves
 * exactly these, because Pi sends the catalog id as the request model.
 */
export function bedrockClaudeModelIds(geography = "us"): string[] {
  const prefix = `${geography}.anthropic.claude-`;
  return amazonBedrockProvider().getModels().map((entry) => entry.id)
    .filter((id) => id.startsWith(prefix) && !RETIRED_BEDROCK_CLAUDE_MODELS.has(id.slice(geography.length + 1))).sort();
}

/**
 * Claude models the installed Pi catalog still names but Amazon Bedrock has retired, so the proxy must not offer them.
 * Found on the 2026-10-20 staging check: the us. profile answered ResourceNotFoundException (end of life).
 */
export const RETIRED_BEDROCK_CLAUDE_MODELS: ReadonlySet<string> = new Set(["anthropic.claude-sonnet-4-20250514-v1:0"]);

/** The Bedrock inference-profile geographies the model proxy can serve (ruling R52). */
export type ProxyGeography = "us" | "eu" | "apac";

/**
 * The geography whose inference profiles an install in this region calls: us-* is "us", eu-* is "eu", ap-* is "apac" (ruling R52).
 * Any other region has no profile the proxy knows, so it is refused here, naming the region.
 */
export function proxyGeographyForRegion(region: string): ProxyGeography {
  if (region.startsWith("us-")) return "us";
  if (region.startsWith("eu-")) return "eu";
  if (region.startsWith("ap-")) return "apac";
  throw new Error(`the model proxy has no Amazon Bedrock inference profile for region ${region}; install in a us-*, eu-* or ap-* region`);
}

/** The geography a Bedrock model id names (us.anthropic.claude-...), or undefined for an id with none the proxy serves. */
export function proxyGeographyOfModelId(modelId: string): ProxyGeography | undefined {
  const prefix = /^(us|eu|apac)\./.exec(modelId)?.[1];
  return prefix === "us" || prefix === "eu" || prefix === "apac" ? prefix : undefined;
}

export * from "./gateway-cost.js";

/**
 * The list price of the geography profile (`us.`) of a Claude model, by its canonical name (`claude-haiku-4-5` and `claude-haiku-4-5-20251001` both name `us.anthropic.claude-haiku-4-5-20251001-v1:0`), as the
 * installed Bedrock catalog records it (a regional profile is dearer than the direct row). Undefined for a model with no such profile. Used only where a CAP must not assume less than a gateway-served call can cost.
 */
export function bedrockProfileListPrice(model: ModelIdentifier, geography = "us"): { input: number; output: number; cacheRead: number; cacheWrite: number } | undefined {
  const wanted = canonicalModelName({ provider: "anthropic", modelId: model.modelId.replace(INFERENCE_PROFILE, "").replace(/^anthropic\./u, "") });
  for (const entry of amazonBedrockProvider().getModels()) {
    if (!entry.id.startsWith(`${geography}.anthropic.claude-`)) continue;
    if (canonicalModelName({ provider: "anthropic", modelId: entry.id.slice(geography.length + 1).replace(/^anthropic\./u, "") }) !== wanted) continue;
    const { input, output, cacheRead, cacheWrite } = entry.cost;
    return { input, output, cacheRead, cacheWrite };
  }
  return undefined;
}

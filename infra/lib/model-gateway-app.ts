/**
 * The model gateway's CDK app branch, moved from Rovara Cloud's infra/lib/app.ts (#1478). `-c rovaraModelGateway=<env>` makes the
 * gateway's two stacks and nothing of Code's: its image repository first, then the service that runs an image from it. The stacks
 * keep Cloud's names and construct ids, so Code deploys the same CloudFormation stacks Cloud did; nothing is renamed or replaced.
 */
import { Aspects, Tags, type App } from "aws-cdk-lib";
import { RequireCloudBoundary } from "./model-gateway-boundary.js";
import { ENVIRONMENT_TAG_KEY, parseSourceKindsSwitch } from "./model-gateway-contracts.js";
import {
  MODEL_GATEWAY_CONTEXT_KEY,
  MODEL_GATEWAY_OFFERED_PRICES_CONTEXT_KEY,
  MODEL_GATEWAY_PRODUCT_CONTEXT_KEY,
  MODEL_GATEWAY_PROVIDER_SECRET_NAMES_CONTEXT_KEY,
  MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY,
  MODEL_GATEWAY_ROVARA_AI_DISABLED_CONTEXT_KEY,
  MODEL_GATEWAY_ROVARA_AI_MODELS_MAX_CONTEXT_KEY,
  MODEL_GATEWAY_ROVARA_AI_CATALOG_CONTEXT_KEY,
  MODEL_GATEWAY_CATALOG_OPENAI_SECRET_CONTEXT_KEY,
  MODEL_GATEWAY_CATALOG_ANTHROPIC_SECRET_CONTEXT_KEY,
  MODEL_GATEWAY_CATALOG_PROBE_CAP_CONTEXT_KEY,
  MODEL_GATEWAY_ROVARA_AI_EXEMPT_CONTEXT_KEY,
  ModelGatewayImagesStack,
  CloudModelGatewayStack,
  modelGatewayImagesStackName,
  modelGatewayStackName,
  providerSecretNamesMode,
} from "./model-gateway.js";

/**
 * `-c rovaraAiSourceKinds=<kind>,...` names the company AI source kinds the owner switched on after each one's real-key check passed.
 * The same value goes to Cloud (CLOUD_AI_SOURCE_KINDS) and to the gateway (GATEWAY_AI_SOURCE_KINDS). Absent: none switched on.
 */
export const AI_SOURCE_KINDS_CONTEXT_KEY = "rovaraAiSourceKinds";
/** Absent: nothing. A string: the checked list (a bad value stops the synth). Anything else is refused. */
export function aiSourceKindsContext(value: unknown): { aiSourceKinds?: string } {
  if (value === undefined) return {};
  if (typeof value !== "string") throw new Error(`${AI_SOURCE_KINDS_CONTEXT_KEY} must be AI source kinds, comma-separated`);
  try { parseSourceKindsSwitch(value); } catch { throw new Error(`${AI_SOURCE_KINDS_CONTEXT_KEY} must be AI source kinds, comma-separated (anthropic, openai, openrouter, bedrock, endpoint)`); }
  return { aiSourceKinds: value };
}

/** The catalog's optional settings from CDK context (each absent is not set; the switch must be exactly "on"). */
export function rovaraAiCatalogContext(app: { node: { tryGetContext: (key: string) => unknown } }): { catalog?: CatalogSettings } {
  const on = app.node.tryGetContext(MODEL_GATEWAY_ROVARA_AI_CATALOG_CONTEXT_KEY);
  if (on === undefined) return {};
  if (on !== "on") throw new Error(`${MODEL_GATEWAY_ROVARA_AI_CATALOG_CONTEXT_KEY} must be "on" or absent`);
  const text = (v: unknown, key: string): string | undefined => { if (v !== undefined && typeof v !== "string") throw new Error(`${key} must be text`); return v; };
  const cap = app.node.tryGetContext(MODEL_GATEWAY_CATALOG_PROBE_CAP_CONTEXT_KEY);
  const capNumber = cap === undefined ? undefined : Number(cap);
  const openAi = text(app.node.tryGetContext(MODEL_GATEWAY_CATALOG_OPENAI_SECRET_CONTEXT_KEY), MODEL_GATEWAY_CATALOG_OPENAI_SECRET_CONTEXT_KEY);
  const anthropic = text(app.node.tryGetContext(MODEL_GATEWAY_CATALOG_ANTHROPIC_SECRET_CONTEXT_KEY), MODEL_GATEWAY_CATALOG_ANTHROPIC_SECRET_CONTEXT_KEY);
  return { catalog: { ...(openAi === undefined ? {} : { openAiKeySecretArn: openAi }), ...(anthropic === undefined ? {} : { anthropicKeySecretArn: anthropic }), ...(capNumber === undefined ? {} : { probeDailyCapMicros: capNumber }) } };
}

type CatalogSettings = { openAiKeySecretArn?: string; anthropicKeySecretArn?: string; probeDailyCapMicros?: number };
type RovaraAiSettings = { models: string; exempt?: string; disabled?: string; modelsMax?: number; catalog?: CatalogSettings };

/** The exempt, disabled, size-limit and catalog settings never stand without the allow-list. */
function refuseWithoutModels(exempt: unknown, disabled: unknown, extra: { modelsMax?: unknown; catalog?: CatalogSettings }): void {
  if (exempt !== undefined) throw new Error(`${MODEL_GATEWAY_ROVARA_AI_EXEMPT_CONTEXT_KEY} needs ${MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY}`);
  if (disabled !== undefined) throw new Error(`${MODEL_GATEWAY_ROVARA_AI_DISABLED_CONTEXT_KEY} needs ${MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY}`);
  if (extra.modelsMax !== undefined || extra.catalog !== undefined) throw new Error(`${MODEL_GATEWAY_ROVARA_AI_MODELS_MAX_CONTEXT_KEY} and ${MODEL_GATEWAY_ROVARA_AI_CATALOG_CONTEXT_KEY} need ${MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY}`);
}
/** The size limit from context: absent stays absent; anything but a whole number is refused. */
function modelsMaxOf(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  const max = Number(value);
  if (!Number.isInteger(max) || max < 1) throw new Error(`${MODEL_GATEWAY_ROVARA_AI_MODELS_MAX_CONTEXT_KEY} must be a whole number`);
  return max;
}

/** Rovara's AI for agents: absent is off; a non-empty string is the allow-list; the exempt, disabled, size-limit and catalog settings never alone. */
export function rovaraAiContext(models: unknown, exempt: unknown, disabled?: unknown, extra: { modelsMax?: unknown; catalog?: CatalogSettings } = {}): { rovaraAi?: RovaraAiSettings } {
  if (models === undefined) { refuseWithoutModels(exempt, disabled, extra); return {}; }
  if (typeof models !== "string" || models === "") throw new Error(`${MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY} must be <agent model>=<bedrock id> pairs`);
  if (exempt !== undefined && typeof exempt !== "string") throw new Error(`${MODEL_GATEWAY_ROVARA_AI_EXEMPT_CONTEXT_KEY} must be company ids`);
  if (disabled !== undefined && typeof disabled !== "string") throw new Error(`${MODEL_GATEWAY_ROVARA_AI_DISABLED_CONTEXT_KEY} must be model names`);
  const max = modelsMaxOf(extra.modelsMax);
  return { rovaraAi: { models, ...(exempt === undefined || exempt === "" ? {} : { exempt }), ...(disabled === undefined ? {} : { disabled }), ...(max === undefined ? {} : { modelsMax: max }), ...(extra.catalog === undefined ? {} : { catalog: extra.catalog }) } };
}

/** An opt-in switch read from CDK context: absent is off, "on" is on, anything else is refused (never guessed). */
export function productAiOn(value: unknown, name: string): boolean {
  if (value === undefined) return false;
  if (value === "on") return true;
  throw new Error(`${name} must be "on" or absent`);
}

/** Adds the gateway's stacks when `-c rovaraModelGateway=<env>` is set and says whether it did; unset, the app is untouched. */
export function maybeModelGateway(app: App): boolean {
  const gatewayEnv = app.node.tryGetContext(MODEL_GATEWAY_CONTEXT_KEY) as unknown;
  if (gatewayEnv === undefined) return false;
  if (typeof gatewayEnv !== "string" || gatewayEnv === "") throw new Error(`${MODEL_GATEWAY_CONTEXT_KEY} must name the Rovara Cloud environment, for example staging`);
  // Every role of the gateway's stacks carries the environment's permissions boundary (model-gateway-boundary.ts); a stack that forgets it fails here.
  Aspects.of(app).add(new RequireCloudBoundary());
  const env = { region: (app.node.tryGetContext("agentxRegion") as string | undefined) ?? "us-east-1" };
  const images = new ModelGatewayImagesStack(app, "RovaraModelGatewayImages", {
    description: `Rovara Cloud ${gatewayEnv}: the model gateway's image repository`,
    stackName: modelGatewayImagesStackName(gatewayEnv),
    env,
    environmentName: gatewayEnv,
  });
  Tags.of(images).add(ENVIRONMENT_TAG_KEY, gatewayEnv);
  const gateway = new CloudModelGatewayStack(app, "RovaraModelGateway", {
    description: `Rovara Cloud ${gatewayEnv}: the model gateway (two Fargate tasks behind HTTPS), its meter, ledger and price tables, and alarms`,
    stackName: modelGatewayStackName(gatewayEnv),
    env,
    environmentName: gatewayEnv,
    repository: images.repository,
    ...(productAiOn(app.node.tryGetContext(MODEL_GATEWAY_PRODUCT_CONTEXT_KEY), MODEL_GATEWAY_PRODUCT_CONTEXT_KEY) ? { productAi: true } : {}),
    ...rovaraAiContext(app.node.tryGetContext(MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY), app.node.tryGetContext(MODEL_GATEWAY_ROVARA_AI_EXEMPT_CONTEXT_KEY), app.node.tryGetContext(MODEL_GATEWAY_ROVARA_AI_DISABLED_CONTEXT_KEY), { modelsMax: app.node.tryGetContext(MODEL_GATEWAY_ROVARA_AI_MODELS_MAX_CONTEXT_KEY), ...rovaraAiCatalogContext(app) }),
    ...aiSourceKindsContext(app.node.tryGetContext(AI_SOURCE_KINDS_CONTEXT_KEY)),
    ...(productAiOn(app.node.tryGetContext(MODEL_GATEWAY_OFFERED_PRICES_CONTEXT_KEY), MODEL_GATEWAY_OFFERED_PRICES_CONTEXT_KEY) ? { offeredPrices: true } : {}),
    providerSecretNames: providerSecretNamesMode(app.node.tryGetContext(MODEL_GATEWAY_PROVIDER_SECRET_NAMES_CONTEXT_KEY)),
  });
  Tags.of(gateway).add(ENVIRONMENT_TAG_KEY, gatewayEnv);
  return true;
}

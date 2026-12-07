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
  MODEL_GATEWAY_CATALOG_KEYS_CONTEXT_KEY,
  MODEL_GATEWAY_OFFERED_PRICES_CONTEXT_KEY,
  MODEL_GATEWAY_PRODUCT_CONTEXT_KEY,
  MODEL_GATEWAY_PROVIDER_SECRET_NAMES_CONTEXT_KEY,
  MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY,
  MODEL_GATEWAY_ROVARA_AI_DISABLED_CONTEXT_KEY,
  MODEL_GATEWAY_ROVARA_AI_EXEMPT_CONTEXT_KEY,
  ModelGatewayImagesStack,
  type RovaraAiCatalogProps,
  type RovaraAiProps,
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

/** The value of MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY that means the built-in lists WITH the live catalog (price job lists Bedrock and probes within its caps); no other context key exists for the catalog. */
export const ROVARA_AI_CATALOG_VALUE = "catalog";

/** The exempt and disabled lists never stand without the allow-list. */
function refuseWithoutModels(exempt: unknown, disabled: unknown): void {
  if (exempt !== undefined) throw new Error(`${MODEL_GATEWAY_ROVARA_AI_EXEMPT_CONTEXT_KEY} needs ${MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY}`);
  if (disabled !== undefined) throw new Error(`${MODEL_GATEWAY_ROVARA_AI_DISABLED_CONTEXT_KEY} needs ${MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY}`);
}

const CATALOG_KEY_NAMES = ["openAiKeySecretArn", "anthropicKeySecretArn", "openRouterKeySecretArn"] as const;
/** Absent (or empty): no discovery key, as before. Otherwise a JSON object of those three names to strings; the ARN itself is checked where the grant is made (rovaraAiCatalog: one secret, no wildcard). */
export function catalogKeysContext(value: unknown): Pick<RovaraAiCatalogProps, (typeof CATALOG_KEY_NAMES)[number]> | undefined {
  if (value === undefined || value === "") return undefined;
  const bad = new Error(`${MODEL_GATEWAY_CATALOG_KEYS_CONTEXT_KEY} must be a JSON object of secret ARNs (${CATALOG_KEY_NAMES.join(", ")})`);
  let parsed: unknown;
  try { parsed = typeof value === "string" ? JSON.parse(value) : value; } catch { throw bad; }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw bad;
  const out: Record<string, string> = {};
  for (const [name, arn] of Object.entries(parsed)) {
    if (!(CATALOG_KEY_NAMES as readonly string[]).includes(name) || typeof arn !== "string" || arn === "") throw bad;
    out[name] = arn;
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

/**
 * Rovara's AI for agents: absent is off; a non-empty string is the allow-list; `catalog` is the built-in lists with the live model catalog on the price job (the catalog's settings, the size
 * limit and the probe cap are stack properties with defaults in code, not context; the discovery keys come in as one release-filled context value, MODEL_GATEWAY_CATALOG_KEYS_CONTEXT_KEY: a deploy-time flag read by hand is a setting with no row, settings-lints.ts).
 */
export function rovaraAiContext(models: unknown, exempt: unknown, disabled?: unknown, catalogKeys?: unknown): { rovaraAi?: RovaraAiProps } {
  const keys = catalogKeysContext(catalogKeys);
  if (keys !== undefined && models !== ROVARA_AI_CATALOG_VALUE) throw new Error(`${MODEL_GATEWAY_CATALOG_KEYS_CONTEXT_KEY} needs ${MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY}=${ROVARA_AI_CATALOG_VALUE}`);
  if (models === undefined) { refuseWithoutModels(exempt, disabled); return {}; }
  if (typeof models !== "string" || models === "") throw new Error(`${MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY} must be <agent model>=<bedrock id> pairs`);
  if (exempt !== undefined && typeof exempt !== "string") throw new Error(`${MODEL_GATEWAY_ROVARA_AI_EXEMPT_CONTEXT_KEY} must be company ids`);
  if (disabled !== undefined && typeof disabled !== "string") throw new Error(`${MODEL_GATEWAY_ROVARA_AI_DISABLED_CONTEXT_KEY} must be model names`);
  const catalog = models === ROVARA_AI_CATALOG_VALUE;
  return { rovaraAi: { models: catalog ? "on" : models, ...(exempt === undefined || exempt === "" ? {} : { exempt }), ...(disabled === undefined ? {} : { disabled }), ...(catalog ? { catalog: keys ?? {} } : {}) } };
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
    ...rovaraAiContext(app.node.tryGetContext(MODEL_GATEWAY_ROVARA_AI_CONTEXT_KEY), app.node.tryGetContext(MODEL_GATEWAY_ROVARA_AI_EXEMPT_CONTEXT_KEY), app.node.tryGetContext(MODEL_GATEWAY_ROVARA_AI_DISABLED_CONTEXT_KEY), app.node.tryGetContext(MODEL_GATEWAY_CATALOG_KEYS_CONTEXT_KEY)),
    ...aiSourceKindsContext(app.node.tryGetContext(AI_SOURCE_KINDS_CONTEXT_KEY)),
    ...(productAiOn(app.node.tryGetContext(MODEL_GATEWAY_OFFERED_PRICES_CONTEXT_KEY), MODEL_GATEWAY_OFFERED_PRICES_CONTEXT_KEY) ? { offeredPrices: true } : {}),
    providerSecretNames: providerSecretNamesMode(app.node.tryGetContext(MODEL_GATEWAY_PROVIDER_SECRET_NAMES_CONTEXT_KEY)),
  });
  Tags.of(gateway).add(ENVIRONMENT_TAG_KEY, gatewayEnv);
  return true;
}

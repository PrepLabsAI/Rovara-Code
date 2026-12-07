// Environment layout and CDK context for Code's model gateway release steps (#1578).
// Keeps the existing gateway stack names (`rovara-cloud-<env>-gateway*`) so nothing is renamed or replaced,
// while storing Code's own last-good record in the release account under `/agentx/release/model-gateway-last-good/<env>`.
import { gatewayAiSourceKinds } from "../../infra/lib/model-gateway-switches.js";
import type { PipelineEnv, Ports } from "./types.js";

export const MODEL_GATEWAY_ENVIRONMENTS: readonly PipelineEnv[] = ["beta", "production"];
export const MODEL_GATEWAY_STACK_ID = "RovaraModelGateway";
export const CDK_BOOTSTRAP_QUALIFIER = "hnb659fds";
export const MODEL_GATEWAY_DEFAULT_REGION = "us-east-1";
export const CONTROL_PLANE_STACK_NAME = "AgentXControlPlane";

/** Code's own gateway last-good SSM parameter in the release account (beside code-released and code-history). */
export const MODEL_GATEWAY_LAST_GOOD_PARAMETER: Readonly<Record<PipelineEnv, string>> = Object.freeze({
  beta: "/agentx/release/model-gateway-last-good/beta",
  production: "/agentx/release/model-gateway-last-good/production",
});

/** Legacy Cloud last-good SSM parameter in the target account, read-only during one-time adoption handover. */
export function legacyLastGoodParameter(env: PipelineEnv): string {
  return `/rovara-cloud/${env}/release/last-good`;
}

export function modelGatewayStackName(env: PipelineEnv): string {
  return `rovara-cloud-${env}-gateway`;
}

export function modelGatewayImagesStackName(env: PipelineEnv): string {
  return `rovara-cloud-${env}-gateway-images`;
}

export function changeSetNameFor(exec8: string): string {
  return `rovara-pipeline-${exec8}`;
}

/**
 * Rovara AI per environment: beta runs the live model catalog (`catalog`: the built-in lists, plus the price job listing Bedrock and probing newly priced models within its daily cap, infra/lib/model-gateway.ts);
 * production keeps `on` (the built-in lists only, no catalog job) until the owner's production go moves it here. Production's release transition is disabled, so a merge deploys beta alone.
 */
export const MODEL_GATEWAY_ROVARA_AI: Readonly<Record<PipelineEnv, "on" | "catalog">> = Object.freeze({ beta: "catalog", production: "on" });

/**
 * Rovara AI models held back from agents (GATEWAY_AGENT_MODELS_DISABLED, via the CDK context key `rovaraModelGatewayRovaraAiDisabled`) per environment.
 * Beta is "" (none held back): Claude Sonnet 5.5, Opus 5.5 and Fable 5.2 are offered there, because the owner accepted the Bedrock Marketplace agreements on beta on 2026-12-06.
 * Production holds those three back, written out here: the gateway no longer carries a typed default list (a model its account cannot call fails its probe and is not offered where the catalog runs), and
 * production runs `on` with no catalog, so nothing else would hold them. Until the same agreements are accepted there and the owner says go, production offers exactly what it offered before.
 */
export const MODEL_GATEWAY_ROVARA_AI_DISABLED: Readonly<Record<PipelineEnv, string | undefined>> = Object.freeze({ beta: "", production: "claude-sonnet-5-5,claude-opus-5-5,claude-fable-5-2" });

/**
 * Rovara's own catalog discovery keys (infra/lib/model-gateway.ts RovaraAiCatalogProps): where the operator puts each key's secret ARN. One String parameter per key in the TARGET account (the account the gateway deploys into),
 * read by the deploy step; no ARN or account id is written in this repository. A parameter that does not exist is a key that is skipped (the catalog_daily line says `no_key`), exactly as before. Only a `catalog` environment reads them.
 */
export const MODEL_GATEWAY_CATALOG_KEY_PARAMETERS: Readonly<Record<"openAiKeySecretArn" | "anthropicKeySecretArn" | "openRouterKeySecretArn", (env: PipelineEnv) => string>> = Object.freeze({
  openAiKeySecretArn: (env: PipelineEnv) => `/rovara-cloud/${env}/gateway/catalog-key/openai`,
  anthropicKeySecretArn: (env: PipelineEnv) => `/rovara-cloud/${env}/gateway/catalog-key/anthropic`,
  openRouterKeySecretArn: (env: PipelineEnv) => `/rovara-cloud/${env}/gateway/catalog-key/openrouter`,
});

/** The catalog keys the target account names, as the one context value the CDK app reads (`rovaraModelGatewayCatalogKeys`), or undefined when none is named or the environment runs no catalog. Read only (ssm get-parameter). */
export async function catalogKeysContextValue(ports: Pick<Ports, "ssm">, env: PipelineEnv): Promise<string | undefined> {
  if (MODEL_GATEWAY_ROVARA_AI[env] !== "catalog") return undefined;
  const found: Record<string, string> = {};
  for (const [name, parameter] of Object.entries(MODEL_GATEWAY_CATALOG_KEY_PARAMETERS)) {
    const value = (await ports.ssm.get(parameter(env)))?.trim();
    if (value !== undefined && value !== "") found[name] = value;
  }
  return Object.keys(found).length === 0 ? undefined : JSON.stringify(found);
}

export function modelGatewayCdkContext(env: PipelineEnv, region: string, codeSha: string, catalogKeys?: string): Record<string, string> {
  const disabled = MODEL_GATEWAY_ROVARA_AI_DISABLED[env];
  return {
    rovaraModelGateway: env,
    agentxRegion: region,
    rovaraModelGatewayProductAi: "on",
    rovaraModelGatewayRovaraAi: MODEL_GATEWAY_ROVARA_AI[env],
    ...(disabled === undefined ? {} : { rovaraModelGatewayRovaraAiDisabled: disabled }),
    rovaraAiSourceKinds: gatewayAiSourceKinds(env),
    rovaraModelGatewayOfferedPrices: "on",
    ...(catalogKeys === undefined ? {} : { rovaraModelGatewayCatalogKeys: catalogKeys }),
    rovaraCodeSha: codeSha,
  };
}

// Environment layout and CDK context for Code's model gateway release steps (#1578).
// Keeps the existing gateway stack names (`rovara-cloud-<env>-gateway*`) so nothing is renamed or replaced,
// while storing Code's own last-good record in the release account under `/agentx/release/model-gateway-last-good/<env>`.
import { gatewayAiSourceKinds } from "../../infra/lib/model-gateway-switches.js";
import type { PipelineEnv } from "./types.js";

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
 * Both environments hold back OpenAI's GPT 6.1 Terra, GPT 6.2 Sol and GPT 6 Luna (`us.openai.gpt-*`). A model is listed only after a real two-turn tool call on Converse passes, and AWS refuses these three on beta today.
 * Their seed entries stay in the built-in list (agent-ai.ts, infra/lib/model-gateway.ts), so turning them on later is a one-line change here: take the three ids out of beta's value after a passing two-turn Converse tool call on beta.
 * Beta also holds back Claude Fable 5.2 (owner, 2026-12-07): it needs an account-wide data-retention opt-in that is not approved. Everything else the built-in lists name is offered where it passes its probe:
 * Claude Opus 5.5, Sonnet 5.5 and Haiku 5.5, Amazon Ergo 1.0 and Kimi K3.1.
 * Production also holds back the three Marketplace-gated Claude models, written out here: the gateway no longer carries a typed default list (a model its account cannot call fails its probe and is
 * not offered where the catalog runs), and production runs `on` with no catalog, so nothing else would hold them. Until the same agreements are accepted there and the owner says go, production offers exactly what it offered before.
 */
export const MODEL_GATEWAY_ROVARA_AI_DISABLED: Readonly<Record<PipelineEnv, string | undefined>> = Object.freeze({
  beta: "claude-fable-5-2,us.openai.gpt-6.1-terra,us.openai.gpt-6.2-sol,us.openai.gpt-6-luna",
  production: "claude-sonnet-5-5,claude-opus-5-5,claude-fable-5-2,us.openai.gpt-6.1-terra,us.openai.gpt-6.2-sol,us.openai.gpt-6-luna",
});

export function modelGatewayCdkContext(env: PipelineEnv, region: string, codeSha: string): Record<string, string> {
  const disabled = MODEL_GATEWAY_ROVARA_AI_DISABLED[env];
  return {
    rovaraModelGateway: env,
    agentxRegion: region,
    rovaraModelGatewayProductAi: "on",
    rovaraModelGatewayRovaraAi: MODEL_GATEWAY_ROVARA_AI[env],
    ...(disabled === undefined ? {} : { rovaraModelGatewayRovaraAiDisabled: disabled }),
    rovaraAiSourceKinds: gatewayAiSourceKinds(env),
    rovaraModelGatewayOfferedPrices: "on",
    rovaraCodeSha: codeSha,
  };
}

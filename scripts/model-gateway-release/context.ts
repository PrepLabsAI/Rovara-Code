// Environment layout and CDK context for Code's model gateway release steps (#1578).
// Keeps the existing gateway stack names (`rovara-cloud-<env>-gateway*`) so nothing is renamed or replaced,
// while storing Code's own last-good record in the release account under `/agentx/release/model-gateway-last-good/<env>`.
import { gatewayAiSourceKinds } from "../../infra/lib/model-gateway-switches.js";
import { heldModelList, loadModelRegister } from "../release-data/model-register.js";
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
 * The value is DERIVED from the model register (packages/contracts/src/release-model-register.ts, plan M5a): a model with `offered: false` on an environment is held there, and its row names why.
 * Turning a held model on is a change to its register row (and the register's own rules), never an edit here. Today both environments hold back Claude Fable 5.2 (data-retention opt-in not
 * approved) and OpenAI's GPT 6.1 Terra, GPT 6.2 Sol and GPT 6 Luna (AWS refuses them on a Converse tool call). Their seed entries stay in the built-in list (agent-ai.ts, infra/lib/model-gateway.ts).
 * Production offers Claude Opus 5.5 and Sonnet 5.5 (owner go, 2026-12-10).
 */
const REGISTER = loadModelRegister();
export const MODEL_GATEWAY_ROVARA_AI_DISABLED: Readonly<Record<PipelineEnv, string | undefined>> = Object.freeze({
  beta: heldModelList("beta", REGISTER),
  production: heldModelList("production", REGISTER),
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

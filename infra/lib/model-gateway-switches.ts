/**
 * The company AI source kinds each environment's gateway deploy is run with (`-c rovaraAiSourceKinds=<kinds>`, model-gateway-app.ts),
 * kept here until the gateway deploys from Code (#1478, phase 2). The value must equal the one the website stack of the same
 * environment is deployed with: the gateway's own-Bedrock source for agents and the website's connect screen read the same list.
 *
 * - beta: `openai,bedrock,openrouter`: company-key OpenAI, the company's own Bedrock and the company's own OpenRouter key for its
 *   agents (DEC 254zzz524 for bedrock; OpenRouter switched on by owner go 2026-12-03).
 * - production: `openai,bedrock,openrouter`, the same as beta: company-key OpenAI, OpenRouter (owner go 2026-12-03) and the company's own Bedrock for its agents (owner go 2026-12-12;
 *   PRODUCTION_SOURCE_KINDS allows it; PRODUCTION_SOURCE_KINDS_NAMED_REFUSAL makes a production deploy name its kinds).
 * Cloud's ops/pipeline/switches.json carries the same string for each environment, character for character.
 */
export type GatewaySwitchesEnvironment = "beta" | "production";

export interface GatewaySwitchesRow {
  readonly aiSourceKinds: string;
}

export interface GatewaySwitches {
  readonly environments: Readonly<Record<GatewaySwitchesEnvironment, GatewaySwitchesRow>>;
}

const SWITCHES: GatewaySwitches = Object.freeze({
  environments: Object.freeze({
    beta: Object.freeze({ aiSourceKinds: "openai,bedrock,openrouter" }),
    production: Object.freeze({ aiSourceKinds: "openai,bedrock,openrouter" }),
  }),
});

/** The per-environment gateway settings (the same shape the gateway's route tests read the source kinds from). */
export function loadSwitches(): GatewaySwitches {
  return SWITCHES;
}

/** The `-c rovaraAiSourceKinds` value an environment's gateway deploy passes. */
export function gatewayAiSourceKinds(environment: GatewaySwitchesEnvironment): string {
  return SWITCHES.environments[environment].aiSourceKinds;
}

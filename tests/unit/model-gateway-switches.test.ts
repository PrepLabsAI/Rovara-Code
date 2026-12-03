import { describe, expect, it } from "vitest";
import { PRODUCTION_SOURCE_KINDS, PRODUCTION_SOURCE_KINDS_REFUSAL, parseSourceKindsSwitch, productionSourceKindsAllowed } from "../../infra/lib/model-gateway-contracts.js";
import { gatewayAiSourceKinds, loadSwitches } from "../../infra/lib/model-gateway-switches.js";
import { agentSourceSwitchedOn, parseAiSourceKinds } from "../../packages/model-gateway/src/agent-ai.js";

// Owner go 2026-12-03: OpenRouter is switched on for beta and production. Cloud's ops/pipeline/switches.json must carry these very strings.
describe("gateway source-kind switches (owner go 2026-12-03: OpenRouter on)", () => {
  it("pins each environment's string, and the deploy reads the same", () => {
    expect(loadSwitches().environments.beta.aiSourceKinds).toBe("openai,bedrock,openrouter");
    expect(loadSwitches().environments.production.aiSourceKinds).toBe("openai,openrouter");
    expect(gatewayAiSourceKinds("beta")).toBe("openai,bedrock,openrouter");
    expect(gatewayAiSourceKinds("production")).toBe("openai,openrouter");
  });

  it("production allows its own row, and the contract list names openrouter", () => {
    expect(PRODUCTION_SOURCE_KINDS).toContain("openrouter");
    expect(productionSourceKindsAllowed(gatewayAiSourceKinds("production"))).toBe(true);
    expect(productionSourceKindsAllowed(gatewayAiSourceKinds("beta"))).toBe(true);
    expect(PRODUCTION_SOURCE_KINDS_REFUSAL).toContain("openrouter");
  });

  it("production still refuses the kinds that are not switched on", () => {
    for (const kind of ["anthropic", "endpoint"]) expect(productionSourceKindsAllowed(`openai,${kind}`)).toBe(false);
  });

  it("each row parses in the contracts and in the gateway, and lets the OpenRouter agent source through", () => {
    for (const env of ["beta", "production"] as const) {
      const value = gatewayAiSourceKinds(env);
      expect(parseSourceKindsSwitch(value)).toContain("openrouter");
      const switchedOn = parseAiSourceKinds(value);
      expect(switchedOn.has("openrouter")).toBe(true);
      expect(agentSourceSwitchedOn("openrouter_key", switchedOn)).toBe(true);
      expect(agentSourceSwitchedOn("openai_key", switchedOn)).toBe(true);
    }
    expect(agentSourceSwitchedOn("bedrock_byo", parseAiSourceKinds(gatewayAiSourceKinds("production")))).toBe(false);
  });
});

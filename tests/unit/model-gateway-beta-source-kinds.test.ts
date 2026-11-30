import { describe, expect, it } from "vitest";
import { parseSourceKindsSwitch, productionSourceKindsAllowed } from "../../infra/lib/model-gateway-contracts.js";
import { gatewayAiSourceKinds } from "../../infra/lib/model-gateway-switches.js";
import { modelGatewayCdkContext } from "../../scripts/model-gateway-release/context.js";

describe("the beta gateway's source kinds (owner 2026-11-30: every ready provider on beta; openrouter deploys last)", () => {
  it("beta names openai, bedrock and openrouter", () => {
    expect(gatewayAiSourceKinds("beta").split(",")).toEqual(["openai", "bedrock", "openrouter"]);
  });
  it("the row parses, and openrouter is for beta only: the production rule still refuses it", () => {
    expect(() => parseSourceKindsSwitch(gatewayAiSourceKinds("beta"))).not.toThrow();
    expect(productionSourceKindsAllowed(gatewayAiSourceKinds("beta"))).toBe(false);
    expect(productionSourceKindsAllowed("openai,openrouter")).toBe(false);
  });
  it("the beta release deploy passes the row as -c rovaraAiSourceKinds", () => {
    expect(modelGatewayCdkContext("beta", "us-east-1", "abc").rovaraAiSourceKinds).toBe("openai,bedrock,openrouter");
  });
});

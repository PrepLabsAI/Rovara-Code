// CoreAgentModelChoice was retired once every install's model gateway served offered-models in both company-key and standalone modes.
// Per-company agent model choice is always active whenever the model gateway and task tokens are configured; packed code `mx` is reserved.
import { App, Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { BROKER_SETTINGS, RESERVED_PACKED_CODES } from "@agentx/contracts";
import { buildAgentXApp } from "../../infra/lib/app.js";
import { ControlPlaneStack } from "../../infra/lib/control-plane.js";
import { CONFIG_KEYS } from "../../packages/cli/src/config/keys.js";
import { OPERATOR_PARAMETERS } from "../../packages/cli/src/deploy/parameters.js";
import { packedPiecesOf } from "../support/broker-environment-template.js";
import { skipLambdaBundling } from "../support/skip-bundling.js";

skipLambdaBundling();

type Resource = { Type: string; Properties: Record<string, unknown> };
type Json = { Parameters: Record<string, Record<string, unknown>>; Conditions?: Record<string, unknown>; Resources: Record<string, Resource> };
const named = (() => {
  const stacks = buildAgentXApp({ agentxEnv: "staging" }).node.children.filter((child): child is Stack => Stack.isStack(child));
  return Template.fromStack(stacks.find((candidate) => candidate.stackName === "agentx-staging-control-plane")!).toJSON() as Json;
})();
const legacy = Template.fromStack(new ControlPlaneStack(new App(), "LiveSwitchLegacyControlPlane")).toJSON() as Json;
const functionVariables = (template: Json, pattern: RegExp): Record<string, unknown> => {
  const found = Object.entries(template.Resources).filter(([id, resource]) => pattern.test(id) && resource.Type === "AWS::Lambda::Function");
  expect(found, String(pattern)).toHaveLength(1);
  return (found[0]![1].Properties.Environment as { Variables: Record<string, unknown> }).Variables;
};
function packed(variables: Record<string, unknown>): Map<string, unknown> {
  return packedPiecesOf(variables.AGENTX_SETTINGS);
}

describe("the per-company agent model choice switch (CoreAgentModelChoice) is retired", () => {
  it("is absent from both named and legacy templates, packed broker settings, CLI config keys, and OPERATOR_PARAMETERS, and reserves packed code mx", () => {
    expect(named.Parameters).not.toHaveProperty("CoreAgentModelChoice");
    expect(legacy.Parameters).not.toHaveProperty("CoreAgentModelChoice");
    expect(BROKER_SETTINGS).not.toHaveProperty("coreAgentModelChoice");
    expect(RESERVED_PACKED_CODES).toHaveProperty("mx");
    expect(OPERATOR_PARAMETERS["control-plane"]).not.toContain("CoreAgentModelChoice");
    expect(CONFIG_KEYS.map((entry) => entry.key)).not.toContain("coreEngine.agentModelChoice");
    const broker = functionVariables(named, /^Broker[0-9A-F]{8}$/u);
    expect(packed(broker).has("mx")).toBe(false);
    expect(broker).not.toHaveProperty("ROVARA_CORE_AGENT_MODEL_CHOICE");
    const dispatcher = functionVariables(named, /^Dispatcher[0-9A-F]{8}$/u);
    expect(packed(dispatcher).has("mx")).toBe(false);
    expect(dispatcher).not.toHaveProperty("ROVARA_CORE_AGENT_MODEL_CHOICE");
  });
});

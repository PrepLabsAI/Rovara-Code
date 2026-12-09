// BROKER-OPERATOR-SETTINGS (owner approval 2026-12-04, beta first): the broker's memory and SDK tracing are operator parameters of the control plane, in both layouts. What must hold:
//   1. the defaults are today's behaviour: BrokerMemoryMb "512" (a template with the two parameters taken out has the broker's literal 512, so every recorded pin holds), BrokerSdkTracing "false";
//   2. the parameters flow: MemorySize is the parameter (any of 512, 1024, 1536, 1769, 2048, nothing else), and the broker's packed settings carry the tracing parameter as `bt`, on the broker only;
//   3. both are kept on upgrade (OPERATOR_PARAMETERS), and every other function's memory is as it was.
import { Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { buildAgentXApp } from "../../infra/lib/app.js";
import { BROKER_MEMORY_MB_DEFAULT, BROKER_MEMORY_MB_VALUES } from "../../infra/lib/broker-operator-settings.js";
import { OPERATOR_PARAMETERS } from "../../packages/cli/src/deploy/parameters.js";
import { INSTALL_ROWS } from "@agentx/contracts";
import { packedPiecesOf } from "../support/broker-environment-template.js";
import { BROKER_OPERATOR_PARAMETERS, withoutBrokerOperatorSettings } from "../support/broker-operator-settings-template.js";
import { skipLambdaBundling } from "../support/skip-bundling.js";

skipLambdaBundling();

type Json = { Parameters: Record<string, Record<string, unknown>>; Resources: Record<string, { Type: string; Properties: Record<string, unknown> }> };
const controlPlane = (context: Record<string, unknown>, name: string): Json => {
  const stack = buildAgentXApp(context).node.children.find((child): child is Stack => Stack.isStack(child) && child.stackName === name);
  if (stack === undefined) throw new Error(`no stack ${name}`);
  return JSON.parse(JSON.stringify(Template.fromStack(stack).toJSON())) as Json;
};
const layouts = [
  { layout: "named", template: () => controlPlane({ agentxEnv: "staging", CoreModelGatewayHost: "gateway.example" }, "agentx-staging-control-plane") },
  { layout: "legacy", template: () => controlPlane({}, "AgentXControlPlane") },
] as const;
const functionsOf = (template: Json, prefix: string) => Object.entries(template.Resources).filter(([id, resource]) => resource.Type === "AWS::Lambda::Function" && id.startsWith(prefix));
const brokerOf = (template: Json) => {
  const brokers = Object.entries(template.Resources).filter(([id, resource]) => /^Broker[0-9A-F]{8}$/u.test(id) && resource.Type === "AWS::Lambda::Function");
  expect(brokers).toHaveLength(1);
  return brokers[0]![1];
};

describe.each(layouts)("the broker's operator settings ($layout control plane)", ({ template: synthesise }) => {
  const template = synthesise();

  it("declares BrokerMemoryMb (default 512, five sizes) and BrokerSdkTracing (default false, true or false)", () => {
    expect(template.Parameters["BrokerMemoryMb"]).toMatchObject({ Type: "String", Default: "512", AllowedValues: ["512", "1024", "1536", "1769", "2048"] });
    expect(template.Parameters["BrokerSdkTracing"]).toMatchObject({ Type: "String", Default: "false", AllowedValues: ["true", "false"] });
    expect(BROKER_MEMORY_MB_DEFAULT).toBe("512");
    expect([...BROKER_MEMORY_MB_VALUES]).toEqual(["512", "1024", "1536", "1769", "2048"]);
  });

  it("gives the broker its memory from the parameter and the tracing setting as the packed piece bt, and nothing else changes", () => {
    const broker = brokerOf(template);
    expect(broker.Properties["MemorySize"]).toEqual({ Ref: "BrokerMemoryMb" });
    const variables = (broker.Properties["Environment"] as { Variables: Record<string, unknown> }).Variables;
    expect(packedPiecesOf(variables["AGENTX_SETTINGS"]).get("bt")).toEqual({ Ref: "BrokerSdkTracing" });
    expect(JSON.stringify(variables)).not.toContain("BrokerMemoryMb");
  });

  it("keeps today's template for the broker's memory at the defaults: with the two additions taken out the broker has the literal 512", () => {
    const before = withoutBrokerOperatorSettings(structuredClone(template));
    expect(before.Parameters).not.toHaveProperty("BrokerMemoryMb");
    expect(before.Parameters).not.toHaveProperty("BrokerSdkTracing");
    expect(brokerOf(before).Properties["MemorySize"]).toBe(512);
    expect(JSON.stringify(brokerOf(before))).not.toContain("BrokerSdkTracing");
    // Only those two parameters, the broker's MemorySize and its packed piece differ.
    const after = structuredClone(template);
    delete after.Parameters["BrokerMemoryMb"];
    delete after.Parameters["BrokerSdkTracing"];
    expect(Object.keys(before.Parameters)).toEqual(Object.keys(after.Parameters));
  });

  it("leaves every other function's memory alone, and the broker the only function that names the tracing parameter", () => {
    for (const [id, fn] of Object.entries(template.Resources).filter(([, resource]) => resource.Type === "AWS::Lambda::Function")) {
      if (/^Broker[0-9A-F]{8}$/u.test(id)) continue;
      expect(fn.Properties["MemorySize"], id).not.toEqual({ Ref: "BrokerMemoryMb" });
      expect(JSON.stringify(fn.Properties), id).not.toContain("BrokerSdkTracing");
    }
    expect(functionsOf(template, "Broker").filter(([id]) => /^Broker[0-9A-F]{8}$/u.test(id))).toHaveLength(1);
  });
});

describe("the broker's operator settings as install rows", () => {
  const rows = INSTALL_ROWS.filter((row) => row.install.parameter === "BrokerMemoryMb" || row.install.parameter === "BrokerSdkTracing");

  it("are operator rows in both layouts, kept on upgrade, with the defaults of the template", () => {
    expect(rows.map((row) => row.install.parameter).sort()).toEqual(["BrokerMemoryMb", "BrokerSdkTracing"]);
    for (const row of rows) {
      expect(row.install).toMatchObject({ part: "control-plane", class: "operator", declaredIn: "both", carriedBy: ["operator-kept"] });
      expect(row.install.kept).toBeGreaterThan(0);
    }
    expect(rows.find((row) => row.install.parameter === "BrokerMemoryMb")).toMatchObject({ default: "512", type: { kind: "choice", values: ["512", "1024", "1536", "1769", "2048"] } });
    expect(rows.find((row) => row.install.parameter === "BrokerSdkTracing")).toMatchObject({ default: "false", type: { kind: "choice", values: ["true", "false"] }, install: { packed: { key: "brokerSdkTracing", code: "bt", variable: "ROVARA_BROKER_SDK_TRACING" } } });
    expect(BROKER_OPERATOR_PARAMETERS.BrokerMemoryMb.Default).toBe("512");
  });

  it("an upgrade keeps both deployed values (control plane only)", () => {
    expect(OPERATOR_PARAMETERS["control-plane"]).toEqual(expect.arrayContaining(["BrokerMemoryMb", "BrokerSdkTracing"]));
    for (const part of ["access", "foundation", "identity", "gateway", "runtime", "slack"] as const) expect(OPERATOR_PARAMETERS[part]).not.toEqual(expect.arrayContaining(["BrokerMemoryMb"]));
  });
});

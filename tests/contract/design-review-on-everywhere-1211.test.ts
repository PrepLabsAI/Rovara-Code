// Design review is ON the same way on every environment (owner 2026-12-11): the infrastructure sets DESIGN_REVIEW_ENABLED to exactly 1 on the broker of every install, beta and production alike, as a constant of the
// template (the packed setting `dr`). No parameter, no config key, no operator choice, and no other function carries it. The company allows or forbids it, and each project chooses Off, Auto or Always.
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { BROKER_SETTINGS, CORE_DESIGN_REVIEW_ON, CORE_DESIGN_REVIEW_VARIABLE } from "@agentx/contracts";
import { ControlPlaneStack } from "../../infra/lib/control-plane.js";
import { environmentNaming } from "../../infra/lib/naming.js";
import { OPERATOR_PARAMETERS } from "../../packages/cli/src/deploy/parameters.js";
import { CONFIG_KEYS } from "../../packages/cli/src/config/keys.js";
import { DESIGN_REVIEW_SWITCH, designReviewEnabled } from "../../packages/broker/src/core/design-review/switch.js";
import { packedPiecesOf, unpackedBrokerVariables } from "../support/broker-environment-template.js";
import { skipLambdaBundling } from "../support/skip-bundling.js";

skipLambdaBundling();

type Resource = { Type: string; Properties: Record<string, unknown> };
type Json = { Parameters: Record<string, unknown>; Resources: Record<string, Resource> };

const installs: Array<[string, () => Template]> = [
  ["a named environment (staging)", () => Template.fromStack(new ControlPlaneStack(new App(), "DrStaging", { naming: environmentNaming("staging") }))],
  ["a named environment with another name (beta-like)", () => Template.fromStack(new ControlPlaneStack(new App(), "DrBeta", { naming: environmentNaming("beta") }))],
  ["the legacy install (production)", () => Template.fromStack(new ControlPlaneStack(new App(), "DrLegacy"))],
];

describe("DESIGN_REVIEW_ENABLED is 1 on every install", () => {
  it("is a constant of the template: the contracts name it, and the broker's switch reads exactly that variable", () => {
    expect([CORE_DESIGN_REVIEW_VARIABLE, CORE_DESIGN_REVIEW_ON]).toEqual(["DESIGN_REVIEW_ENABLED", "1"]);
    expect(DESIGN_REVIEW_SWITCH).toBe(CORE_DESIGN_REVIEW_VARIABLE);
    expect(BROKER_SETTINGS.coreDesignReview).toMatchObject({ code: "dr", variable: "DESIGN_REVIEW_ENABLED" });
    expect(designReviewEnabled({ [CORE_DESIGN_REVIEW_VARIABLE]: CORE_DESIGN_REVIEW_ON })).toBe(true);
  });

  for (const [label, synth] of installs) {
    describe(label, () => {
      const template = synth();
      const json = template.toJSON() as Json;
      const lambdas = Object.entries(json.Resources).filter(([, resource]) => resource.Type === "AWS::Lambda::Function");
      const variablesOf = (resource: Resource): Record<string, unknown> => (resource.Properties.Environment as { Variables?: Record<string, unknown> } | undefined)?.Variables ?? {};

      it("packs `dr` as exactly the literal 1 on the broker, never as a variable of its own, and the broker reads the switch on", () => {
        const broker = lambdas.find(([id]) => /^Broker[0-9A-F]{8}$/u.test(id))!;
        const variables = variablesOf(broker[1]);
        expect(packedPiecesOf(variables["AGENTX_SETTINGS"]).get("dr")).toBe(CORE_DESIGN_REVIEW_ON);
        expect(variables).not.toHaveProperty(CORE_DESIGN_REVIEW_VARIABLE);
        const read = unpackedBrokerVariables(variables, json as never);
        expect(read[CORE_DESIGN_REVIEW_VARIABLE]).toBe("1");
        expect(designReviewEnabled(read as NodeJS.ProcessEnv)).toBe(true);
      });

      it("is on the broker alone: no other function carries it", () => {
        for (const [id, resource] of lambdas) {
          if (/^Broker[0-9A-F]{8}$/u.test(id)) continue;
          const variables = variablesOf(resource);
          expect(variables, id).not.toHaveProperty(CORE_DESIGN_REVIEW_VARIABLE);
          if (variables["AGENTX_SETTINGS"] !== undefined) expect(packedPiecesOf(variables["AGENTX_SETTINGS"]).has("dr"), id).toBe(false);
        }
      });

      it("is not an operator choice: no stack parameter, no kept-on-upgrade name, no config key", () => {
        expect(Object.keys(json.Parameters).filter((name) => /design.?review/iu.test(name))).toEqual([]);
        expect(OPERATOR_PARAMETERS["control-plane"].filter((name) => /design.?review/iu.test(name))).toEqual([]);
        expect(Object.keys(CONFIG_KEYS).filter((key) => /design.?review/iu.test(key))).toEqual([]);
      });
    });
  }

  it("is the same on every install: the broker's packed piece is identical across all of them", () => {
    const pieces = installs.map(([, synth]) => {
      const json = synth().toJSON() as Json;
      const broker = Object.entries(json.Resources).find(([id, resource]) => /^Broker[0-9A-F]{8}$/u.test(id) && resource.Type === "AWS::Lambda::Function")!;
      return packedPiecesOf((broker[1].Properties.Environment as { Variables: Record<string, unknown> }).Variables["AGENTX_SETTINGS"]).get("dr");
    });
    expect(new Set(pieces)).toEqual(new Set(["1"]));
  });
});

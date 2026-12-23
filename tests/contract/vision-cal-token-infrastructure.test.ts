// BV9 calibration (12-22, owner choice (c)): the BETA stack makes the one empty secret the broker writes a short-lived gateway token into, and gives the broker `PutSecretValue` on that one secret and nothing else; PRODUCTION (and a
// self-hosted deploy, and a template without the release context) gets none of it: no secret, no grant, no variable, so the broker's route is not served there. No IAM role policy, KMS key policy or role trust changes anywhere.
// Synth only: nothing here deploys or diffs against an account.
import { Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { beforeAll, describe, expect, it } from "vitest";
import { buildAgentXApp } from "../../infra/lib/app.js";
import { RELEASE_ENVIRONMENT_VARIABLE } from "../../infra/lib/release-environment.js";
import { BROKER_SETTINGS, CODE_SETTING_ROWS, VISION_CAL_SECRET_NAME as INFRA_SECRET_NAME, VISION_CAL_TOKEN_SECRET_ARN_VARIABLE } from "@agentx/contracts";
import { VISION_CAL_SECRET_NAME as ROUTE_SECRET_NAME } from "../../infra/lib/vision-cal-secret.js";
import { packedPiecesOf, removePackedPieces } from "../support/broker-environment-template.js";
import { skipLambdaBundling } from "../support/skip-bundling.js";

skipLambdaBundling();

type Resource = { Type: string; Properties?: Record<string, unknown> & { Environment?: { Variables?: Record<string, unknown> } } };
type TemplateJson = { Resources: Record<string, Resource> };
const controlPlane = (context: Record<string, unknown>, stackName = "AgentXControlPlane"): TemplateJson => {
  const app = buildAgentXApp(context);
  const stack = app.node.children.find((child): child is Stack => Stack.isStack(child) && child.stackName === stackName)!;
  return Template.fromStack(stack).toJSON() as TemplateJson;
};
const ofType = (template: TemplateJson, type: string) => Object.entries(template.Resources).filter(([, resource]) => resource.Type === type);
const brokerOf = (template: TemplateJson) => ofType(template, "AWS::Lambda::Function").filter(([id]) => /^Broker[0-9A-F]{8}$/u.test(id));
const mentionsVisionCal = (template: TemplateJson): boolean => /vision-cal|VisionCal|VISION_CAL/u.test(JSON.stringify(template));
/** The broker's packed settings (AGENTX_SETTINGS) by code. */
const settingsOf = (fn: Resource): Map<string, unknown> => packedPiecesOf(fn.Properties?.Environment?.Variables?.["AGENTX_SETTINGS"]);

describe("the beta stack's calibration secret", () => {
  const layouts: Array<[string, Record<string, unknown>, string]> = [
    ["the legacy deployment (the beta account's layout)", {}, "AgentXControlPlane"],
    ["a named environment", { agentxEnv: "staging" }, "agentx-staging-control-plane"],
  ];
  let templates: Array<{ name: string; beta: TemplateJson; production: TemplateJson; none: TemplateJson }>;
  beforeAll(() => {
    templates = layouts.map(([name, context, stackName]) => ({
      name,
      beta: controlPlane({ ...context, agentxReleaseEnvironment: "beta" }, stackName),
      production: controlPlane({ ...context, agentxReleaseEnvironment: "production" }, stackName),
      none: controlPlane(context, stackName),
    }));
  }, 300_000);

  it("declares the broker's setting as a row (the declared-settings registry), packed as `vc` and read as VISION_CAL_TOKEN_SECRET_ARN", () => {
    expect(INFRA_SECRET_NAME).toBe("rovara/vision-cal/gateway-token");
    expect(ROUTE_SECRET_NAME).toBe(INFRA_SECRET_NAME);
    expect(VISION_CAL_TOKEN_SECRET_ARN_VARIABLE).toBe("VISION_CAL_TOKEN_SECRET_ARN");
    const row = CODE_SETTING_ROWS.find((each) => each.key === "core.visionCalTokenSecret")!;
    expect(row).toBeDefined();
    expect(row).toMatchObject({ reader: "broker", store: "stack-parameter", default: "", who: "install-operator", install: { part: "control-plane", class: "internal", declaredIn: "neither", carriedBy: ["none"] } });
    expect(row.install?.parameter).toBeUndefined();
    expect(row.install?.packed).toMatchObject({ key: "visionCalTokenSecret", code: "vc", variable: VISION_CAL_TOKEN_SECRET_ARN_VARIABLE });
    expect(BROKER_SETTINGS.visionCalTokenSecret).toMatchObject({ code: "vc", variable: VISION_CAL_TOKEN_SECRET_ARN_VARIABLE });
  });

  it("makes ONE empty secret in the beta stack (no value, no generated value), and tells the broker its ARN", () => {
    for (const { name, beta } of templates) {
      const secrets = ofType(beta, "AWS::SecretsManager::Secret").filter(([, secret]) => secret.Properties?.["Name"] === INFRA_SECRET_NAME);
      expect(secrets, name).toHaveLength(1);
      const [id, secret] = secrets[0]!;
      // A named environment's tags may ride along; a value never does.
      expect(Object.keys(secret.Properties!).filter((key) => key !== "Tags").sort(), name).toEqual(["Description", "Name"]);
      expect(secret.Properties, name).not.toHaveProperty("SecretString");
      expect(secret.Properties, name).not.toHaveProperty("GenerateSecretString");
      expect(String(secret.Properties!["Description"]), name).not.toMatch(/—/u);
      const brokers = brokerOf(beta);
      expect(brokers, name).toHaveLength(1);
      // The broker is told the ARN as its packed setting `vc` (the secret's Ref is its ARN), and no function holds it as a plain variable.
      expect(settingsOf(brokers[0]![1]).get("vc"), name).toStrictEqual({ Ref: id });
      // Only the broker carries it.
      const holders = ofType(beta, "AWS::Lambda::Function").filter(([, fn]) => settingsOf(fn).has("vc"));
      expect(holders.map(([holder]) => holder), name).toEqual([brokers[0]![0]]);
      for (const [, fn] of ofType(beta, "AWS::Lambda::Function")) expect(fn.Properties?.Environment?.Variables ?? {}, name).not.toHaveProperty(VISION_CAL_TOKEN_SECRET_ARN_VARIABLE);
    }
  });

  it("gives the broker's role PutSecretValue on that one secret through the secret's own policy, and nothing else", () => {
    for (const { name, beta } of templates) {
      const [secretId] = ofType(beta, "AWS::SecretsManager::Secret").find(([, secret]) => secret.Properties?.["Name"] === INFRA_SECRET_NAME)!;
      const policies = ofType(beta, "AWS::SecretsManager::ResourcePolicy").filter(([, policy]) => JSON.stringify(policy.Properties!["SecretId"]) === JSON.stringify({ Ref: secretId }));
      expect(policies, name).toHaveLength(1);
      const statements = (policies[0]![1].Properties!["ResourcePolicy"] as { Statement: Array<Record<string, unknown>> }).Statement;
      expect(statements, name).toHaveLength(1);
      const [statement] = statements;
      expect(statement).toMatchObject({ Effect: "Allow", Action: "secretsmanager:PutSecretValue", Resource: "*" });
      const brokerRole = (brokerOf(beta)[0]![1].Properties!["Role"] as { "Fn::GetAtt": [string, string] })["Fn::GetAtt"][0];
      expect(statement!["Principal"], name).toStrictEqual({ AWS: { "Fn::GetAtt": [brokerRole, "Arn"] } });
    }
  });

  it("changes no IAM role policy, key policy or role trust: nothing but the secret, its policy and the broker's variable differs from production's template", () => {
    for (const { name, beta, production } of templates) {
      const rest = JSON.parse(JSON.stringify(beta)) as TemplateJson;
      for (const [id] of [...ofType(rest, "AWS::SecretsManager::Secret"), ...ofType(rest, "AWS::SecretsManager::ResourcePolicy")].filter(([, resource]) => JSON.stringify(resource).includes("VisionCal") || JSON.stringify(resource).includes(INFRA_SECRET_NAME))) delete rest.Resources[id];
      for (const [, fn] of brokerOf(rest)) removePackedPieces(fn.Properties!.Environment!.Variables!, "AGENTX_SETTINGS", ["vc"]);
      // The release context's own variable differs by design (beta, production): normalise it.
      const normalise = (template: TemplateJson) => JSON.parse(JSON.stringify(template).replace(new RegExp(`"${RELEASE_ENVIRONMENT_VARIABLE}":"(?:beta|production)"`, "gu"), `"${RELEASE_ENVIRONMENT_VARIABLE}":"x"`)) as unknown;
      expect(normalise(rest), name).toEqual(normalise(production));
      // And no IAM policy, key policy or trust anywhere mentions the secret or its name.
      for (const [id, resource] of Object.entries(beta.Resources)) {
        if (["AWS::IAM::Policy", "AWS::IAM::ManagedPolicy", "AWS::IAM::Role", "AWS::KMS::Key"].includes(resource.Type)) expect(JSON.stringify(resource), `${name} ${id}`).not.toMatch(/vision-cal|VisionCal/u);
      }
    }
  });

  it("makes none of it in production, in a self-hosted template or when the release names no environment: no secret, no grant, no variable", () => {
    for (const { name, production, none } of templates) {
      for (const [which, template] of [["production", production], ["no release context", none]] as const) {
        expect(mentionsVisionCal(template), `${name}, ${which}`).toBe(false);
        expect(ofType(template, "AWS::SecretsManager::Secret").filter(([, secret]) => secret.Properties?.["Name"] === INFRA_SECRET_NAME), `${name}, ${which}`).toEqual([]);
        for (const [, fn] of ofType(template, "AWS::Lambda::Function")) {
          expect(fn.Properties?.Environment?.Variables ?? {}, `${name}, ${which}`).not.toHaveProperty(VISION_CAL_TOKEN_SECRET_ARN_VARIABLE);
          expect(settingsOf(fn).has("vc"), `${name}, ${which}`).toBe(false);
        }
      }
    }
  });
});

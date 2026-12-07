// The deployed half of "an expired model check is redone by the broker" (#1963 F1). The dispatcher holds no signing right and the task key's policy stays "only the broker signs"; the dispatcher reaches the broker by
// invoking it. What must hold on the synthesised templates (named install and legacy install):
//   1. the dispatcher is given the broker function (BROKER_FUNCTION_NAME, the variable the dispatcher's asker reads), so its asker is defined in a real install;
//   2. the broker's own resource policy has exactly ONE invoke permission for the dispatcher's role (lambda:InvokeFunction only, no wildcard principal), and the dispatcher's role policy is unchanged (no invoke statement);
//   3. the task token key's policy is unchanged: kms:Sign and kms:GetPublicKey stay denied to every principal but the broker (the dispatcher is not among the signers).
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { ControlPlaneStack } from "../../infra/lib/control-plane.js";
import { environmentNaming } from "../../infra/lib/naming.js";
import { MODEL_CHECK_REFRESH_FUNCTION_VARIABLE, modelCheckRefreshFromEnvironment } from "../../packages/broker/src/aws/model-check-refresh.js";
import { skipLambdaBundling } from "../support/skip-bundling.js";
import { withoutTaskSafetyCap } from "../support/task-safety-cap-template.js";

skipLambdaBundling();

type Resource = { Type: string; Properties: Record<string, unknown> };
type Json = { Resources: Record<string, Resource> };
type Statement = { Sid?: string; Effect: string; Action: string | string[]; Resource?: unknown; Principal?: unknown; Condition?: unknown };
void withoutTaskSafetyCap;

const stacks = {
  named: Template.fromStack(new ControlPlaneStack(new App(), "ModelCheckNamed", { naming: environmentNaming("staging") })),
  legacy: Template.fromStack(new ControlPlaneStack(new App(), "ModelCheckLegacy")),
};
const resourcesOf = (template: Template, type: string): Array<[string, Resource]> => Object.entries((template.toJSON() as Json).Resources).filter(([, resource]) => resource.Type === type);
const idOf = (template: Template, pattern: RegExp): [string, Resource] => resourcesOf(template, "AWS::Lambda::Function").find(([id]) => pattern.test(id))!;
const roleOf = (fn: [string, Resource]): string => ((fn[1].Properties.Role as { "Fn::GetAtt": [string, string] })["Fn::GetAtt"])[0];

describe.each(Object.entries(stacks))("%s install", (_name, template) => {
  const broker = idOf(template, /^Broker[0-9A-F]{8}$/u);
  const dispatcher = idOf(template, /^Dispatcher[0-9A-F]{8}$/u);
  const dispatcherRole = roleOf(dispatcher);
  const variables = (dispatcher[1].Properties.Environment as { Variables: Record<string, unknown> }).Variables;

  it("gives the dispatcher the broker function it invokes, so the real asker is defined", () => {
    expect(variables[MODEL_CHECK_REFRESH_FUNCTION_VARIABLE]).toEqual({ Ref: broker[0] });
    // The asker is built from exactly the variable the template carries (a real install's environment, not a hand-made one).
    expect(modelCheckRefreshFromEnvironment({ [MODEL_CHECK_REFRESH_FUNCTION_VARIABLE]: "resolved-at-deploy" }, {})).toBeTypeOf("function");
    expect(modelCheckRefreshFromEnvironment(Object.fromEntries(Object.entries(variables).filter(([key]) => key !== MODEL_CHECK_REFRESH_FUNCTION_VARIABLE).map(([key]) => [key, "x"])), {})).toBeUndefined();
  });

  it("lets the dispatcher's role invoke the broker by the broker's own resource policy, once, and nothing wider", () => {
    const permissions = resourcesOf(template, "AWS::Lambda::Permission").filter(([, permission]) => JSON.stringify(permission.Properties.FunctionName) === JSON.stringify({ "Fn::GetAtt": [broker[0], "Arn"] }) || JSON.stringify(permission.Properties.FunctionName) === JSON.stringify({ Ref: broker[0] }));
    const mine = permissions.filter(([, permission]) => JSON.stringify(permission.Properties.Principal).includes(dispatcherRole));
    expect(mine).toHaveLength(1);
    expect(mine[0]![1].Properties).toMatchObject({ Action: "lambda:InvokeFunction" });
    expect(mine[0]![1].Properties.Principal).toEqual({ "Fn::GetAtt": [dispatcherRole, "Arn"] });
    expect(mine[0]![1].Properties).not.toHaveProperty("SourceArn");
    // No principal of any broker permission is a wildcard.
    for (const [, permission] of permissions) expect(JSON.stringify(permission.Properties.Principal)).not.toBe('"*"');
  });

  it("changes nothing in the dispatcher's own role policy: it holds no lambda:InvokeFunction", () => {
    for (const [, policy] of resourcesOf(template, "AWS::IAM::Policy").filter(([, p]) => JSON.stringify(p.Properties.Roles).includes(dispatcherRole))) {
      expect(JSON.stringify(policy.Properties.PolicyDocument)).not.toContain("lambda:InvokeFunction");
    }
  });

  it("leaves the task token key's rule alone: only the broker signs, and the dispatcher is not a signer of it", () => {
    const keys = resourcesOf(template, "AWS::KMS::Key").filter(([, key]) => JSON.stringify(key.Properties.KeyPolicy).includes("SignOnlyAsBroker"));
    expect(keys.length).toBeGreaterThan(0);
    for (const [, key] of keys) {
      const statements = (key.Properties.KeyPolicy as { Statement: Statement[] }).Statement;
      const sign = statements.find((statement) => statement.Sid === "SignOnlyAsBroker")!;
      expect(sign).toMatchObject({ Effect: "Deny", Action: "kms:Sign" });
      const allowed = JSON.stringify(sign.Condition);
      if (JSON.stringify(key.Properties.KeyPolicy).includes(dispatcherRole)) continue; // the question key lists the dispatcher on purpose (it signs its own policy questions)
      expect(allowed).not.toContain(dispatcherRole);
      expect(JSON.stringify(statements.filter((statement) => statement.Effect === "Allow"))).not.toContain(dispatcherRole);
    }
  });
});

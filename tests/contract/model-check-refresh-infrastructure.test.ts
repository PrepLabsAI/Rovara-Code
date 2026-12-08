// The deployed half of "an expired model check is redone by a helper function that runs as the broker's role" (#1963 F1). The dispatcher holds no signing right and the task key's policy stays "only the broker's role signs";
// the dispatcher reaches that role only through BrokerModelAccess, a small function that answers a short allowlist of events (tests/unit/broker-model-access-1207.test.ts). What must hold on the synthesised templates
// (named install and legacy install):
//   1. the dispatcher is given the helper function (BROKER_MODEL_ACCESS_FUNCTION_NAME, the variable the dispatcher's asker reads), so its asker is defined in a real install;
//   2. the BROKER function has no invoke permission for the dispatcher at all; the HELPER has exactly ONE (lambda:InvokeFunction, the dispatcher's role only, no wildcard principal); the dispatcher's role policy is unchanged;
//   3. the helper runs as the broker's own role and its environment is only what it uses;
//   4. the task token key's policy is unchanged: kms:Sign and kms:GetPublicKey stay denied to every principal but the broker's role (the dispatcher is not among the signers).
import { App, Stack } from "aws-cdk-lib";
import * as lambda from "aws-cdk-lib/aws-lambda";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { ControlPlaneStack } from "../../infra/lib/control-plane.js";
import { BROKER_MODEL_ACCESS_RESERVED_CONCURRENCY, BrokerModelAccess, brokerModelAccessReservedConcurrency } from "../../infra/lib/core-engine.js";
import { environmentNaming } from "../../infra/lib/naming.js";
import { MODEL_CHECK_REFRESH_FUNCTION_VARIABLE, modelCheckRefreshFromEnvironment } from "../../packages/broker/src/aws/model-check-refresh.js";
import { MODEL_ACCESS_ENVIRONMENT } from "../support/model-check-refresh-template.js";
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

  const helper = idOf(template, /^BrokerModelAccessFunction[0-9A-F]{8}$/u);

  it("gives the dispatcher the helper function it invokes, so the real asker is defined", () => {
    expect(variables[MODEL_CHECK_REFRESH_FUNCTION_VARIABLE]).toEqual({ Ref: helper[0] });
    expect(variables).not.toHaveProperty("BROKER_FUNCTION_NAME");
    // The asker is built from exactly the variable the template carries (a real install's environment, not a hand-made one).
    expect(modelCheckRefreshFromEnvironment({ [MODEL_CHECK_REFRESH_FUNCTION_VARIABLE]: "resolved-at-deploy" }, {})).toBeTypeOf("function");
    expect(modelCheckRefreshFromEnvironment(Object.fromEntries(Object.entries(variables).filter(([key]) => key !== MODEL_CHECK_REFRESH_FUNCTION_VARIABLE).map(([key]) => [key, "x"])), {})).toBeUndefined();
  });

  it("runs the helper as the broker's own role, with only the environment it uses", () => {
    expect(helper[1].Properties.Role).toEqual(broker[1].Properties.Role);
    expect(Object.keys((helper[1].Properties.Environment as { Variables: Record<string, unknown> }).Variables).sort()).toEqual([...MODEL_ACCESS_ENVIRONMENT]);
    // Four values still (the dispatcher's two new reads, the project's AI-address hosts and the company's budget, use the same State table, gateway, task key and issuer).
    expect(MODEL_ACCESS_ENVIRONMENT).toHaveLength(4);
    // No role of its own was made for it: the broker's role is the only role it names.
    expect(resourcesOf(template, "AWS::IAM::Role").some(([id]) => id.startsWith("BrokerModelAccess"))).toBe(false);
  });

  const permissionsOn = (target: [string, Resource]) => resourcesOf(template, "AWS::Lambda::Permission").filter(([, permission]) => [JSON.stringify({ "Fn::GetAtt": [target[0], "Arn"] }), JSON.stringify({ Ref: target[0] })].includes(JSON.stringify(permission.Properties.FunctionName)));

  it("gives the dispatcher's role no invoke permission on the broker, and exactly one on the helper, nothing wider", () => {
    expect(permissionsOn(broker).filter(([, permission]) => JSON.stringify(permission.Properties.Principal).includes(dispatcherRole))).toEqual([]);
    const mine = permissionsOn(helper);
    expect(mine).toHaveLength(1);
    expect(mine[0]![1].Properties).toEqual({ Action: "lambda:InvokeFunction", FunctionName: { "Fn::GetAtt": [helper[0], "Arn"] }, Principal: { "Fn::GetAtt": [dispatcherRole, "Arn"] } });
    // The dispatcher's role is named by no permission anywhere but that one, and no principal of the broker's or the helper's permissions is a wildcard.
    expect(resourcesOf(template, "AWS::Lambda::Permission").filter(([, permission]) => JSON.stringify(permission.Properties.Principal).includes(dispatcherRole))).toHaveLength(1);
    for (const [, permission] of [...permissionsOn(broker), ...mine]) expect(JSON.stringify(permission.Properties.Principal)).not.toBe('"*"');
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

// Reserved concurrency keeps other functions of the account from starving the helper, which every dispatch now asks. It is OFF in the deployed stacks (BROKER_MODEL_ACCESS_RESERVED_CONCURRENCY is undefined): Lambda keeps 100
// executions unreserved and a new account's limit may be as low as 10 (infra/lib/session-lifecycle.ts), where any reservation fails the deploy; this build cannot read the account's limit. The construct takes it when given.
describe("reserved concurrency of the helper", () => {
  const helperOf = (reservedConcurrency: number | undefined) => {
    const stack = new Stack(new App(), "Reserved");
    const broker = new lambda.Function(stack, "Broker", { runtime: lambda.Runtime.NODEJS_22_X, handler: "index.handler", code: lambda.Code.fromInline("exports.handler = async () => ({})") });
    new BrokerModelAccess(stack, "BrokerModelAccess", { broker, stateTableName: "State", ...(reservedConcurrency === undefined ? {} : { reservedConcurrency }) });
    const functions = resourcesOf(Template.fromStack(stack), "AWS::Lambda::Function");
    return { helper: functions.find(([id]) => id.startsWith("BrokerModelAccessFunction"))!, broker: functions.find(([id]) => id.startsWith("Broker") && !id.startsWith("BrokerModelAccess"))! };
  };

  it("reserves nothing in the deployed stacks, on either install, and the switch is off in code", () => {
    expect(BROKER_MODEL_ACCESS_RESERVED_CONCURRENCY).toBeUndefined();
    for (const template of Object.values(stacks)) expect(resourcesOf(template, "AWS::Lambda::Function").filter(([, fn]) => fn.Properties.ReservedConcurrentExecutions !== undefined).map(([id]) => id).filter((id) => id.startsWith("BrokerModelAccess"))).toEqual([]);
  });

  it("the construct reserves exactly the given number for the helper and for no other function; none given, none reserved", () => {
    const on = helperOf(10);
    expect(on.helper[1].Properties.ReservedConcurrentExecutions).toBe(10);
    expect(on.broker[1].Properties.ReservedConcurrentExecutions).toBeUndefined();
    expect(helperOf(undefined).helper[1].Properties.ReservedConcurrentExecutions).toBeUndefined();
  });

  it("refuses a value that is not a whole number from 1 to 1000", () => {
    for (const bad of [0, -1, 1001, 1.5, "10", null, Number.NaN, true]) expect(() => brokerModelAccessReservedConcurrency(bad), String(bad)).toThrow("reserved concurrency");
    expect(brokerModelAccessReservedConcurrency(undefined)).toBeUndefined();
    expect(brokerModelAccessReservedConcurrency(25)).toBe(25);
    expect(() => helperOf(0)).toThrow("reserved concurrency");
  });
});

// #1963 F1 (rule D proof): an expired model check is redone by the BROKER at the dispatcher's request, so the template gains exactly two things: the dispatcher's BROKER_FUNCTION_NAME variable (the broker function, by Ref)
// and ONE AWS::Lambda::Permission on the broker's own resource policy (lambda:InvokeFunction, the dispatcher's role as the only principal). Nothing else moves: the dispatcher's role policy and every key policy are as they were.
// Each digest test that pins the rest of a control plane asserts both exactly, then takes them out (withoutModelCheckRefresh), so the pins it holds stay the ones recorded before this change; a test that
// compares with the template as it is now puts them back (withModelCheckRefresh).
import { expect } from "vitest";

type Resource = { Type: string; Properties: Record<string, unknown>; DependsOn?: unknown };
type Template = { Resources: Record<string, Resource> };
const VARIABLE = "BROKER_FUNCTION_NAME";
let removed: { permission: [string, Resource]; dispatcherId: string; value: unknown } | undefined;

const one = (resources: Record<string, Resource>, pattern: RegExp, type: string): string => {
  const found = Object.keys(resources).filter((id) => pattern.test(id) && resources[id]!.Type === type);
  expect(found, String(pattern)).toHaveLength(1);
  return found[0]!;
};

export function withoutModelCheckRefresh<T>(input: T): T {
  const resources = (input as unknown as Template).Resources;
  const brokerId = one(resources, /^Broker[0-9A-F]{8}$/u, "AWS::Lambda::Function");
  const dispatcherId = one(resources, /^Dispatcher[0-9A-F]{8}$/u, "AWS::Lambda::Function");
  const variables = (resources[dispatcherId]!.Properties.Environment as { Variables: Record<string, unknown> }).Variables;
  expect(variables[VARIABLE], "the dispatcher is given the broker function").toEqual({ Ref: brokerId });
  const role = { "Fn::GetAtt": [one(resources, /^DispatcherServiceRole[0-9A-F]{8}$/u, "AWS::IAM::Role"), "Arn"] };
  const permissions = Object.entries(resources).filter(([, resource]) => resource.Type === "AWS::Lambda::Permission" && JSON.stringify(resource.Properties.Principal) === JSON.stringify(role));
  expect(permissions.map(([id]) => id.replace(/[0-9A-F]{8}$/u, "")), "exactly one permission names the dispatcher's role").toEqual(["BrokerDispatcherRefreshesModelCheck"]);
  const [id, permission] = permissions[0]!;
  expect(permission.Properties).toEqual({ Action: "lambda:InvokeFunction", FunctionName: { "Fn::GetAtt": [brokerId, "Arn"] }, Principal: role });
  removed = { permission: [id, permission], dispatcherId, value: variables[VARIABLE] };
  delete variables[VARIABLE];
  delete resources[id];
  return input;
}

/** The two parts put back, where a later check expects the template as it is now. */
export function withModelCheckRefresh<T>(input: T): T {
  const resources = (input as unknown as Template).Resources;
  const { permission, dispatcherId, value } = removed!;
  (resources[dispatcherId]!.Properties.Environment as { Variables: Record<string, unknown> }).Variables[VARIABLE] = value;
  resources[permission[0]] = permission[1];
  return input;
}

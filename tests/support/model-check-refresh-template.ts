// #1963 F1 (rule D proof): an expired model check is redone by a small HELPER function (BrokerModelAccess) that runs as the BROKER's own role, so the template gains exactly four things: the helper function (its role is the
// broker's role, by Ref to the same role), its log group, the dispatcher's BROKER_MODEL_ACCESS_FUNCTION_NAME variable (the helper, by Ref) and ONE AWS::Lambda::Permission on the HELPER's resource policy
// (lambda:InvokeFunction, the dispatcher's role as the only principal). The broker function has no permission of its own for the dispatcher; the dispatcher's role policy and every key policy are as they were.
// Each digest test that pins the rest of a control plane asserts all of it exactly, then takes it out (withoutModelCheckRefresh), so the pins it holds stay the ones recorded before this change; a test that
// compares with the template as it is now puts it back (withModelCheckRefresh).
import { expect } from "vitest";

type Resource = { Type: string; Properties: Record<string, unknown>; DependsOn?: unknown };
type Template = { Resources: Record<string, Resource> };
const VARIABLE = "BROKER_MODEL_ACCESS_FUNCTION_NAME";
/** The only variables the helper's environment may hold: what it uses (the State table, the packed settings, the task key and its issuer). */
export const MODEL_ACCESS_ENVIRONMENT = ["AGENTX_SETTINGS", "DEVELOPER_TOKEN_ISSUER", "STATE_TABLE_NAME", "TASK_TOKEN_KEY_ARN"] as const;
let removed: { entries: Array<[string, Resource]>; dispatcherId: string; value: unknown } | undefined;

const one = (resources: Record<string, Resource>, pattern: RegExp, type: string): string => {
  const found = Object.keys(resources).filter((id) => pattern.test(id) && resources[id]!.Type === type);
  expect(found, String(pattern)).toHaveLength(1);
  return found[0]!;
};

export function withoutModelCheckRefresh<T>(input: T): T {
  const resources = (input as unknown as Template).Resources;
  const brokerId = one(resources, /^Broker[0-9A-F]{8}$/u, "AWS::Lambda::Function");
  const helperId = one(resources, /^BrokerModelAccessFunction[0-9A-F]{8}$/u, "AWS::Lambda::Function");
  const logsId = one(resources, /^BrokerModelAccessFunctionLogs[0-9A-F]{8}$/u, "AWS::Logs::LogGroup");
  const dispatcherId = one(resources, /^Dispatcher[0-9A-F]{8}$/u, "AWS::Lambda::Function");
  expect(resources[helperId]!.Properties.Role, "the helper runs as the broker's own role").toEqual(resources[brokerId]!.Properties.Role);
  expect(Object.keys((resources[helperId]!.Properties.Environment as { Variables: Record<string, unknown> }).Variables).sort(), "the helper's environment is only what it uses").toEqual([...MODEL_ACCESS_ENVIRONMENT]);
  const variables = (resources[dispatcherId]!.Properties.Environment as { Variables: Record<string, unknown> }).Variables;
  expect(variables[VARIABLE], "the dispatcher is given the helper function").toEqual({ Ref: helperId });
  const role = { "Fn::GetAtt": [one(resources, /^DispatcherServiceRole[0-9A-F]{8}$/u, "AWS::IAM::Role"), "Arn"] };
  const permissions = Object.entries(resources).filter(([, resource]) => resource.Type === "AWS::Lambda::Permission" && JSON.stringify(resource.Properties.Principal) === JSON.stringify(role));
  expect(permissions.map(([id]) => id.replace(/[0-9A-F]{8}$/u, "")), "exactly one permission names the dispatcher's role").toEqual(["BrokerModelAccessFunctionDispatcherInvokesModelAccess"]);
  const [permissionId, permission] = permissions[0]!;
  expect(permission.Properties, "the one permission is on the helper, not the broker").toEqual({ Action: "lambda:InvokeFunction", FunctionName: { "Fn::GetAtt": [helperId, "Arn"] }, Principal: role });
  removed = { entries: [helperId, logsId, permissionId].map((id) => [id, resources[id]!] as [string, Resource]), dispatcherId, value: variables[VARIABLE] };
  delete variables[VARIABLE];
  for (const id of [helperId, logsId, permissionId]) delete resources[id];
  return input;
}

/** The parts put back, where a later check expects the template as it is now. */
export function withModelCheckRefresh<T>(input: T): T {
  const resources = (input as unknown as Template).Resources;
  const { entries, dispatcherId, value } = removed!;
  (resources[dispatcherId]!.Properties.Environment as { Variables: Record<string, unknown> }).Variables[VARIABLE] = value;
  for (const [id, resource] of entries) resources[id] = resource;
  return input;
}

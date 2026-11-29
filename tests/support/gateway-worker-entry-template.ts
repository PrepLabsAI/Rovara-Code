// #1690 (Rule D): a named control plane's broker gains exactly two resources in its one ssm:GetParameters statement, its install gateway's worker entrance and that gateway's
// certificate authority (infra/lib/control-plane.ts), placed just before the broker names parameter (which stays the statement's last resource). This asserts exactly those
// two, in that place and shape, and takes them out, so every template pin recorded before it still holds. Anything else is a failure, never a silent no-op.
import { modelGatewayCaCertParameterName, modelGatewayWorkerEntryParameterName } from "../../packages/contracts/src/index.js";

type Resources = Record<string, { Type: string; Properties?: Record<string, unknown> }>;
type Statement = { Action: unknown; Resource: unknown };

const parameterArn = (name: string) => ({ "Fn::Join": ["", ["arn:", { Ref: "AWS::Partition" }, ":ssm:", { Ref: "AWS::Region" }, ":", { Ref: "AWS::AccountId" }, `:parameter${name}`]] });

export function withoutGatewayWorkerEntryRead<T>(template: T, env: string): T {
  const fail = (what: string): never => { throw new Error(`#1690 gateway worker entrance read: ${what}`); };
  const resources = (template as unknown as { Resources: Resources }).Resources;
  const policies = Object.entries(resources).filter(([id, resource]) => resource.Type === "AWS::IAM::Policy" && /^BrokerServiceRoleDefaultPolicy[0-9A-F]{8}$/u.test(id));
  if (policies.length !== 1) fail("expected the broker's one default policy");
  const statements = (policies[0]![1].Properties!.PolicyDocument as { Statement: Statement[] }).Statement.filter((statement) => statement.Action === "ssm:GetParameters");
  if (statements.length !== 1) fail("expected the broker's one GetParameters statement");
  const list = statements[0]!.Resource;
  if (!Array.isArray(list)) fail("the GetParameters statement has no resource list");
  const expected = [parameterArn(modelGatewayWorkerEntryParameterName(env)), parameterArn(modelGatewayCaCertParameterName(env))].map((arn) => JSON.stringify(arn));
  const texts = (list as unknown[]).map((resource) => JSON.stringify(resource));
  const at = texts.indexOf(expected[0]!);
  if (at < 0 || texts[at + 1] !== expected[1] || at + 2 !== texts.length - 1) fail("expected exactly the entrance and the authority, just before the broker names parameter");
  if (texts.filter((text) => text.includes("/gateway/")).length !== 2) fail("expected no other gateway parameter");
  (list as unknown[]).splice(at, 2);
  return template;
}

// Slack plain mentions on the legacy deployment (the stack named AgentXControlPlane): the channel API's Slack router now has shared tasks on there too (control-plane.ts: `sharedTasks: true`),
// as the Slack Lambda there already does, instead of only in named environments. The template changes in exactly two places, both in place (no resource is added, replaced or removed):
// the channel API ingress function's SHARED_TASKS variable goes "disabled" -> "enabled", and its one read of the state table by key gains the `SHARED_TASK#*` key.
// Rule D: this asserts exactly those two and puts them back to what they were, so every legacy full-template pin and snapshot recorded before holds as recorded.
import { expect } from "vitest";

const BEFORE = ["CHANNEL_ADAPTERS", "BINDING#*", "CHANNEL_LINK#*"];
type Statement = { Action?: unknown; Condition?: Record<string, Record<string, unknown>> };
type Template = {
  Resources: Record<string, { Type: string; Properties?: { Environment?: { Variables?: Record<string, unknown> }; PolicyDocument?: { Statement?: Statement[] } } }>;
};

export function withoutLegacySharedTasks<T>(input: T): T {
  const resources = (input as unknown as Template).Resources;
  const ingress = Object.entries(resources).filter(([id, resource]) => resource.Type === "AWS::Lambda::Function" && id.replace(/[0-9A-F]{8}$/u, "") === "ChannelApiIngress");
  expect(ingress, "exactly one channel API ingress function").toHaveLength(1);
  const variables = ingress[0]![1].Properties!.Environment!.Variables!;
  expect(variables.SHARED_TASKS, "the channel API ingress has shared tasks on").toBe("enabled");
  variables.SHARED_TASKS = "disabled";
  const reads = Object.values(resources).filter((resource) => resource.Type === "AWS::IAM::Policy")
    .flatMap((resource) => resource.Properties?.PolicyDocument?.Statement ?? [])
    .filter((statement) => statement.Action === "dynamodb:GetItem" && JSON.stringify(statement.Condition?.["ForAllValues:StringLike"]?.["dynamodb:LeadingKeys"]) === JSON.stringify([...BEFORE, "SHARED_TASK#*"]));
  expect(reads, "exactly one by-key read names the adapters, bindings, links and shared task threads").toHaveLength(1);
  reads[0]!.Condition!["ForAllValues:StringLike"]!["dynamodb:LeadingKeys"] = [...BEFORE];
  return input;
}

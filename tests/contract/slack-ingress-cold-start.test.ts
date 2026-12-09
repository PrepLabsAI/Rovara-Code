// COLDSTART-1208: the Slack ingress Lambda cold-started with an Init Duration of 1.8 to 2.3 s in beta (83 cold starts, median 2.26 s), and Slack wants its acknowledgement within 3 s. Init is module loading on one thread:
// the contracts' zod schemas and the AWS clients are most of the bundle's run time, and the schemas the event path needs pull in nearly all of the rest (measured with esbuild's metafile: any one schema reaches 110 or more
// contracts modules, so loading the button half later inside the same bundle saved nothing). The CPU share (Lambda ties it to memory) did not fix it either: at 1769 MB, a full vCPU, init was still 1.7 to 2.2 s.
// What does is that the acknowledgement needs no schema: the Lambda's entry (slack-ack-handler.ts) checks Slack's signature and hands the signed event to an asynchronous invoke of this same Lambda, which loads the
// whole ingress. This pins the entry, the memory, and what the hand-off needs of the template, so a later cleanup does not bring the cold start back. (The entry's module graph: slack-ack-handler.test.ts.)
import { readFileSync } from "node:fs";
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { ControlPlaneStack, SLACK_INGRESS_MEMORY_MB } from "../../infra/lib/control-plane.js";
import { environmentNaming } from "../../infra/lib/naming.js";
import { skipLambdaBundling } from "../support/skip-bundling.js";

skipLambdaBundling();

type LambdaResource = { Properties: { MemorySize?: number; Timeout?: number; ReservedConcurrentExecutions?: number } };
const ingressOf = (template: Template): LambdaResource[] => Object.entries(template.findResources("AWS::Lambda::Function")).filter(([id]) => /^SlackIngress[0-9A-F]{8}$/u.test(id)).map(([, resource]) => resource as LambdaResource);

describe("the Slack ingress Lambda's cold start (COLDSTART-1208)", () => {
  it("runs on a full vCPU: memory 1769 MB, the point where a single thread has all the CPU it can use (512 MB is 0.29 vCPU)", () => {
    expect(SLACK_INGRESS_MEMORY_MB).toBe(1769);
    const named = Template.fromStack(new ControlPlaneStack(new App(), "ColdStartNamed", { naming: environmentNaming("coldstart1208") }));
    const legacy = Template.fromStack(new ControlPlaneStack(new App(), "ColdStartLegacy"));
    for (const template of [named, legacy]) {
      const found = ingressOf(template);
      expect(found).toHaveLength(1);
      expect(found[0]!.Properties.MemorySize).toBe(SLACK_INGRESS_MEMORY_MB);
    }
  });

  it("is built from the acknowledging entry, not from the whole ingress", () => {
    const source = readFileSync(new URL("../../infra/lib/control-plane.ts", import.meta.url), "utf8");
    expect(source).toMatch(/"SlackIngress",\s*"packages\/broker\/src\/aws\/slack-ack-handler\.ts"/u);
  });

  it("may invoke itself asynchronously, with a failure destination, because the entry hands every event on that way", () => {
    for (const template of [
      Template.fromStack(new ControlPlaneStack(new App(), "ColdStartHandOffNamed", { naming: environmentNaming("coldstart1208") })),
      Template.fromStack(new ControlPlaneStack(new App(), "ColdStartHandOffLegacy")),
    ]) {
      const [ingressId] = Object.keys(template.findResources("AWS::Lambda::Function")).filter((id) => /^SlackIngress[0-9A-F]{8}$/u.test(id));
      const policies = Object.values(template.findResources("AWS::IAM::Policy")) as Array<{ Properties: { PolicyName?: string; Roles?: Array<{ Ref?: string }>; PolicyDocument: { Statement: Array<{ Action?: string | string[]; Resource?: unknown }> } } }>;
      const selfInvoke = policies.filter((policy) => policy.Properties.PolicyName?.startsWith("SlackIngressSelfInvoke") === true && (policy.Properties.Roles ?? []).some((role) => role.Ref?.startsWith("SlackIngressServiceRole") === true) && policy.Properties.PolicyDocument.Statement.some((statement) => statement.Action === "lambda:InvokeFunction" && JSON.stringify(statement.Resource) === JSON.stringify({ "Fn::GetAtt": [ingressId, "Arn"] })));
      expect(selfInvoke).toHaveLength(1);
      const configs = Object.values(template.findResources("AWS::Lambda::EventInvokeConfig")) as Array<{ Properties: { FunctionName: { Ref: string }; DestinationConfig?: { OnFailure?: unknown } } }>;
      expect(configs.filter((config) => config.Properties.FunctionName.Ref === ingressId && config.Properties.DestinationConfig?.OnFailure !== undefined)).toHaveLength(1);
    }
  });

  it("is not made fast by keeping anything running: no reserved or provisioned concurrency on it (the owner's decision)", () => {
    const template = Template.fromStack(new ControlPlaneStack(new App(), "ColdStartNoProvisioned", { naming: environmentNaming("coldstart1208") }));
    const [ingress] = ingressOf(template);
    expect(ingress!.Properties.ReservedConcurrentExecutions).toBeUndefined();
    expect(Object.keys(template.findResources("AWS::Lambda::Version"))).toEqual([]);
    expect(Object.keys(template.findResources("AWS::Lambda::Alias"))).toEqual([]);
    expect(Object.keys(template.findResources("AWS::ApplicationAutoScaling::ScalableTarget")).filter((id) => /Slack/u.test(id))).toEqual([]);
  });
});

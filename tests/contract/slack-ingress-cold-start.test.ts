// COLDSTART-1208: the Slack ingress Lambda cold-started with an Init Duration of 1.8 to 2.3 s in beta (83 cold starts, median 2.26 s), and Slack wants its acknowledgement within 3 s. Init is module loading on one thread:
// the contracts' zod schemas and the AWS clients are most of the bundle's run time, and nothing in the bundle can be left unloaded for the events, because the schemas the event path needs pull in nearly all of the rest (measured
// with esbuild's metafile: any one schema reaches 110 or more contracts modules, so loading the button half later inside the same bundle saved nothing). What shortens the init is the CPU share, which Lambda ties to memory.
// This pins that choice and the way it is made, so a later cleanup of "unused" memory does not bring the cold start back.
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

  it("is not made fast by keeping anything running: no reserved or provisioned concurrency on it (the owner's decision)", () => {
    const template = Template.fromStack(new ControlPlaneStack(new App(), "ColdStartNoProvisioned", { naming: environmentNaming("coldstart1208") }));
    const [ingress] = ingressOf(template);
    expect(ingress!.Properties.ReservedConcurrentExecutions).toBeUndefined();
    expect(Object.keys(template.findResources("AWS::Lambda::Version"))).toEqual([]);
    expect(Object.keys(template.findResources("AWS::Lambda::Alias"))).toEqual([]);
    expect(Object.keys(template.findResources("AWS::ApplicationAutoScaling::ScalableTarget")).filter((id) => /Slack/u.test(id))).toEqual([]);
  });
});

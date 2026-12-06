// The gating test's schedule: two rules, off unless the stack is given the property, never reachable from CDK context (so absent on production), and giving the property fails synth until a gating-test task
// image is configured. Nothing is deployed: these read the synthesized template.
import { App, Stack, aws_ec2 as ec2, aws_ecs as ecs } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { GATING_TEST_NEW_MODEL_SCHEDULE, GATING_TEST_NOT_READY, GATING_TEST_TASK_IMAGE, GATING_TEST_WEEKLY_SCHEDULE, addGatingTestSchedules, gatingTestCommand } from "../../infra/lib/gating-test-schedule.js";
import { rovaraAiContext } from "../../infra/lib/model-gateway-app.js";
import { CloudModelGatewayStack, ModelGatewayImagesStack, type RovaraAiProps } from "../../infra/lib/model-gateway.js";

type Resource = { Type: string; Properties: Record<string, unknown> };
const synth = (rovaraAi: RovaraAiProps) => {
  const app = new App();
  const images = new ModelGatewayImagesStack(app, "RovaraModelGatewayImages", { env: { region: "us-west-2", account: "111111111111" }, environmentName: "staging" });
  const stack = new CloudModelGatewayStack(app, "RovaraModelGateway", { env: { region: "us-west-2", account: "111111111111" }, environmentName: "staging", repository: images.repository, productAi: true, rovaraAi });
  return Template.fromStack(stack).toJSON() as { Resources: Record<string, Resource> };
};
const rules = (t: ReturnType<typeof synth>) => Object.values(t.Resources).filter((r) => r.Type === "AWS::Events::Rule");

describe("the gating test schedule", () => {
  it("is weekly, and a daily new-model check after the 06:00 catalog job", () => {
    expect(GATING_TEST_WEEKLY_SCHEDULE).toBe("cron(0 7 ? * MON *)");
    expect(GATING_TEST_NEW_MODEL_SCHEDULE).toBe("cron(30 6 * * ? *)");
    expect(gatingTestCommand("new-model")).toEqual(["node", "--import", "tsx", "scripts/gating-test/run.ts", "--trigger", "new-model", "--live"]);
  });

  it("adds nothing by default: the catalog alone has the one daily price rule", () => {
    const t = synth({ models: "on", catalog: {} });
    expect(rules(t).map((r) => r.Properties.ScheduleExpression)).toEqual(["cron(0 6 * * ? *)"]);
  });

  it("with the property, synth fails with what turning it on needs while no gating-test task image is configured", () => {
    expect(GATING_TEST_TASK_IMAGE).toBeUndefined();
    expect(() => synth({ models: "on", catalog: { gatingTest: {} } })).toThrow(GATING_TEST_NOT_READY);
    for (const need of ["task image", "scripts/gating-test", "payer token", "GATING_TEST_ROVARA_COMPANIES", "slice 1's store"]) expect(GATING_TEST_NOT_READY).toContain(need);
  });

  it("the two rules, once allowed, each start the task with its own trigger", () => {
    const stack = new Stack(new App(), "RuleShape", { env: { region: "us-west-2", account: "111111111111" } });
    const vpc = new ec2.Vpc(stack, "Vpc", { maxAzs: 1, natGateways: 0, subnetConfiguration: [{ name: "public", subnetType: ec2.SubnetType.PUBLIC }] }) as ec2.IVpc;
    const fargate = new ecs.FargateTaskDefinition(stack, "Task");
    fargate.addContainer("task", { containerName: "gating-test", image: ecs.ContainerImage.fromRegistry("example.invalid/gating-test:sample") });
    addGatingTestSchedules(stack, { env: "staging", cluster: new ecs.Cluster(stack, "Cluster", { vpc }) as ecs.ICluster, taskDefinition: fargate as ecs.ITaskDefinition, containerName: "gating-test", securityGroup: new ec2.SecurityGroup(stack, "Group", { vpc }) });
    const t = Template.fromStack(stack).toJSON() as { Resources: Record<string, Resource> };
    expect(rules(t).map((r) => r.Properties.ScheduleExpression).sort()).toEqual([GATING_TEST_NEW_MODEL_SCHEDULE, GATING_TEST_WEEKLY_SCHEDULE].sort());
    const overrides = rules(t).flatMap((r) => (r.Properties.Targets as Array<{ Input: string }>).map((target) => JSON.parse(target.Input) as { containerOverrides: Array<{ name: string; command: string[] }> }));
    expect(overrides.map((o) => o.containerOverrides[0]!.command[5]).sort()).toEqual(["new-model", "weekly"]);
    expect(overrides.every((o) => o.containerOverrides[0]!.name === "gating-test")).toBe(true);
  });

  it("is not reachable from CDK context: the catalog's context value never sets it", () => {
    expect(rovaraAiContext("catalog", undefined)).toEqual({ rovaraAi: { models: "on", catalog: {} } });
  });
});

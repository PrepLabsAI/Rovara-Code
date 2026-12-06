// The gating test's schedule: two rules, off unless the stack is given the property, never reachable from CDK context (so absent on production). Nothing is deployed: these read the synthesized template.
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { GATING_TEST_NEW_MODEL_SCHEDULE, GATING_TEST_WEEKLY_SCHEDULE, gatingTestCommand } from "../../infra/lib/gating-test-schedule.js";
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

  it("with the property it adds the two rules, each starting the task with its own trigger", () => {
    const t = synth({ models: "on", catalog: { gatingTest: {} } });
    expect(rules(t).map((r) => r.Properties.ScheduleExpression).sort()).toEqual([GATING_TEST_NEW_MODEL_SCHEDULE, GATING_TEST_WEEKLY_SCHEDULE, "cron(0 6 * * ? *)"].sort());
    const overrides = rules(t).flatMap((r) => (r.Properties.Targets as Array<{ Input: string }>).map((target) => JSON.parse(target.Input) as { containerOverrides?: Array<{ name: string; command: string[] }> })).filter((input) => input.containerOverrides !== undefined);
    expect(overrides.map((o) => o.containerOverrides![0]!.command[5]).sort()).toEqual(["new-model", "weekly"]);
    expect(overrides.every((o) => o.containerOverrides![0]!.name === "price-fetch")).toBe(true);
  });

  it("is not reachable from CDK context: the catalog's context value never sets it", () => {
    expect(rovaraAiContext("catalog", undefined)).toEqual({ rovaraAi: { models: "on", catalog: {} } });
  });
});

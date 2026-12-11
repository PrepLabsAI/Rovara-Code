// COLD-START (owner pick 9, row 183): two five-minute schedules ping the broker and the sign-in function. The same in a named environment and in the legacy install (beta and production run it), with no switch.
import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { ControlPlaneStack } from "../../infra/lib/control-plane.js";
import { environmentNaming } from "../../infra/lib/naming.js";
import { WARM_UP_EVENT } from "../../infra/lib/warm-up.js";
import { skipLambdaBundling } from "../support/skip-bundling.js";
import { withoutApiWarmUp } from "../support/api-warm-up-template.js";

skipLambdaBundling();

describe("the API warm-up ping", () => {
  const named = Template.fromStack(new ControlPlaneStack(new App(), "WarmUpControlPlane", { naming: environmentNaming("staging") }));
  const legacy = Template.fromStack(new ControlPlaneStack(new App(), "WarmUpLegacyControlPlane"));

  for (const [name, template] of [["a named environment", named], ["the legacy install", legacy]] as const) {
    it(`is two five-minute schedules with the one ping event, aimed at the broker and the sign-in function, in ${name}`, () => {
      const schedules = Object.values(template.findResources("AWS::Scheduler::Schedule", { Properties: { ScheduleExpression: "rate(5 minutes)", Description: Match.stringLikeRegexp("^Keeps one container of this API Lambda loaded") } })).map((resource) => resource.Properties as { State: string; FlexibleTimeWindow: { Mode: string }; Target: { Input: string; Arn: unknown; RetryPolicy: { MaximumRetryAttempts: number } } });
      expect(schedules).toHaveLength(2);
      for (const schedule of schedules) {
        expect(schedule.State).toBe("ENABLED");
        expect(schedule.FlexibleTimeWindow.Mode).toBe("OFF");
        expect(JSON.parse(schedule.Target.Input)).toEqual(WARM_UP_EVENT);
        expect(schedule.Target.RetryPolicy.MaximumRetryAttempts).toBe(0);
      }
      const arns = schedules.map((schedule) => JSON.stringify(schedule.Target.Arn));
      expect(arns.filter((arn) => arn.includes("Broker"))).toHaveLength(1);
      expect(arns.filter((arn) => arn.includes("DeveloperSignIn"))).toHaveLength(1);
    });

    it(`lets the schedules' role invoke those two functions and nothing else, in ${name}`, () => {
      const json = structuredClone(template.toJSON()) as { Resources: Record<string, { Type: string; Properties: Record<string, unknown> }> };
      const role = Object.entries(json.Resources).find(([, resource]) => resource.Type === "AWS::IAM::Role" && resource.Properties["Description"] === "EventBridge Scheduler pings the API Lambdas every five minutes (warm-up)");
      expect(role).toBeDefined();
      const policy = Object.values(json.Resources).find((resource) => resource.Type === "AWS::IAM::Policy" && JSON.stringify(resource.Properties["Roles"]).includes(role![0]));
      const statements = (policy!.Properties["PolicyDocument"] as { Statement: Array<{ Action: string; Resource: unknown }> }).Statement;
      expect(statements).toHaveLength(2);
      for (const statement of statements) expect(statement.Action).toBe("lambda:InvokeFunction");
      expect(statements.map((statement) => JSON.stringify(statement.Resource)).filter((resource) => resource.includes("Broker")).length).toBe(1);
      expect(statements.map((statement) => JSON.stringify(statement.Resource)).filter((resource) => resource.includes("DeveloperSignIn")).length).toBe(1);
    });

    it(`adds only the group, the role with its policy and the two schedules in ${name}`, () => {
      const json = structuredClone(template.toJSON()) as { Resources: Record<string, { Type: string }> };
      const before = Object.keys(json.Resources).length;
      withoutApiWarmUp(json);
      expect(before - Object.keys(json.Resources).length).toBe(5);
    });
  }
});

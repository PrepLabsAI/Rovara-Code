// CONNECTORS J2 and J4 (rule D proof): the control plane gains exactly the source connectors' infrastructure (infra/lib/sources-poll.ts), in both layouts:
//   - JiraBellRoute: one unauthenticated AWS::ApiGatewayV2::Route (`POST /v1/sources/jira/events`) to the broker's own integration (the broker verifies Jira's signature under the company's secret), and its stage throttle (one RouteSettings
//     entry in the `$default` stage, which waits for the route);
//   - SourcesPollSchedule: one AWS::Scheduler::Schedule, once a minute, in the API warm-up's schedule group and with the warm-up's invoke role (which may already invoke the broker), that invokes the BROKER with the fixed tick event and
//     no retry. No new role, no new permission, no EventBridge rule (the named deploy role has no events permission).
// Each digest test that pins the rest of a control plane asserts all of it exactly here, then takes it out (withoutSourcesPoll), so the pins it holds stay the ones recorded before this change.
import { expect } from "vitest";
import { JIRA_BELL_ROUTE, JIRA_BELL_THROTTLE, SOURCES_POLL_EVENT } from "../../infra/lib/sources-poll.js";

type Resource = { Type: string; Properties: Record<string, unknown>; DependsOn?: string | string[] };
type Template = { Resources: Record<string, Resource> };

const one = (resources: Record<string, Resource>, pattern: RegExp, type: string): string => {
  const found = Object.keys(resources).filter((id) => pattern.test(id) && resources[id]!.Type === type);
  expect(found, String(pattern)).toHaveLength(1);
  return found[0]!;
};

export function withoutSourcesPoll<T>(input: T): T {
  const resources = (input as unknown as Template).Resources;
  const proxy = resources["ProxyRoute"]!;
  expect(resources["JiraBellRoute"]).toStrictEqual({
    Type: "AWS::ApiGatewayV2::Route",
    Properties: { ApiId: proxy.Properties["ApiId"], AuthorizationType: "NONE", RouteKey: JIRA_BELL_ROUTE, Target: proxy.Properties["Target"] },
  });
  const stageId = one(resources, /./u, "AWS::ApiGatewayV2::Stage");
  const stage = resources[stageId]!;
  const settings = stage.Properties.RouteSettings as Record<string, unknown>;
  expect(settings[JIRA_BELL_ROUTE]).toEqual(JIRA_BELL_THROTTLE);
  delete settings[JIRA_BELL_ROUTE];
  const dependsOn = [stage.DependsOn].flat().filter((id): id is string => id !== undefined);
  expect(dependsOn).toContain("JiraBellRoute");
  const remaining = dependsOn.filter((id) => id !== "JiraBellRoute");
  if (remaining.length === 0) delete stage.DependsOn;
  else stage.DependsOn = Array.isArray(stage.DependsOn) ? remaining : remaining[0]!;

  const brokerId = one(resources, /^Broker[0-9A-F]{8}$/u, "AWS::Lambda::Function");
  const groupId = one(resources, /^ApiWarmUpGroup[0-9A-F]{8}$/u, "AWS::Scheduler::ScheduleGroup");
  const roleId = one(resources, /^ApiWarmUpInvokeRole[0-9A-F]{8}$/u, "AWS::IAM::Role");
  expect(resources["SourcesPollSchedule"]).toStrictEqual({
    Type: "AWS::Scheduler::Schedule",
    Properties: {
      Description: "Rovara: the source poll tick (Jira sources and comments), once a minute", GroupName: { Ref: groupId }, ScheduleExpression: "rate(1 minute)", FlexibleTimeWindow: { Mode: "OFF" }, State: "ENABLED",
      Target: { Arn: { "Fn::GetAtt": [brokerId, "Arn"] }, RoleArn: { "Fn::GetAtt": [roleId, "Arn"] }, Input: JSON.stringify(SOURCES_POLL_EVENT), RetryPolicy: { MaximumRetryAttempts: 0, MaximumEventAgeInSeconds: 60 } },
    },
  });
  for (const id of ["JiraBellRoute", "SourcesPollSchedule"]) delete resources[id];
  return input;
}

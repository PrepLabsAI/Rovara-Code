// API-THROTTLE (2026-12-08): the user-facing API routes' throttle is set by design (50 requests a second, bursts of 200, per route) and is a prop of the stack, and an alarm says when more
// than 1 percent of the API's calls are answered 429. Beta hit 15 percent 429s from the old 20 / 50 throttle while a few tabs polled. These tests pin, for BOTH layouts (the legacy install that
// beta and production run, and a named environment): the throttle values, that the webhook routes keep their own guard, the alarm's exact arithmetic and where it sends, and the
// two metric filters it reads. The numbers are owner-approved; a change to any of them should fail here first.
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { HEALTH_ALARM_SUFFIXES } from "@agentx/contracts";
import { DEFAULT_API_THROTTLE } from "../../infra/lib/api-throttle.js";
import { ControlPlaneStack } from "../../infra/lib/control-plane.js";
import { GITHUB_WEBHOOK_ROUTE } from "../../infra/lib/github-webhook.js";
import { LINEAR_WEBHOOK_ROUTE } from "../../infra/lib/linear-webhook.js";
import { environmentNaming, legacyNaming } from "../../infra/lib/naming.js";
import { skipLambdaBundling } from "../support/skip-bundling.js";

skipLambdaBundling();

type Resource = { Type: string; Properties: Record<string, unknown> };
type Json = { Resources: Record<string, Resource> };
const ofType = (template: Json, type: string) => Object.entries(template.Resources).filter(([, resource]) => resource.Type === type);

const USER_ROUTES = ["ANY /v1/auth/{proxy+}", "ANY /v1/dev/{proxy+}", "ANY /review/{proxy+}", "ANY /v1/app/{proxy+}"];
const WEBHOOK_GUARD = { ThrottlingBurstLimit: 100, ThrottlingRateLimit: 20, DetailedMetricsEnabled: true };

const synth = (id: string, props: ConstructorParameters<typeof ControlPlaneStack>[2]) => Template.fromStack(new ControlPlaneStack(new App(), id, props)).toJSON() as Json;
const layouts = {
  legacy: { template: synth("ThrottleLegacy", { naming: legacyNaming() }), naming: legacyNaming(), alarmName: "AgentXApiThrottled", namespace: "AgentX", logGroup: "/aws/vendedlogs/agentx/production/control-plane-api-access" },
  named: { template: synth("ThrottleNamed", { naming: environmentNaming("beta") }), naming: environmentNaming("beta"), alarmName: "agentx-beta-ApiThrottled", namespace: "AgentX/beta", logGroup: "/aws/vendedlogs/agentx/beta/control-plane-api-access" },
};

const routeSettings = (template: Json) => {
  const stages = ofType(template, "AWS::ApiGatewayV2::Stage");
  expect(stages).toHaveLength(1);
  return stages[0]![1].Properties.RouteSettings as Record<string, unknown>;
};

describe.each(Object.entries(layouts))("the API throttle and its 429 alarm (%s layout)", (_name, layout) => {
  it("throttles each user-facing route at 50 requests a second, bursts of 200, and leaves the webhook guards alone", () => {
    const settings = routeSettings(layout.template);
    expect(Object.keys(settings).sort()).toEqual([...USER_ROUTES, GITHUB_WEBHOOK_ROUTE, LINEAR_WEBHOOK_ROUTE].sort());
    for (const route of USER_ROUTES) expect(settings[route], route).toEqual({ ThrottlingBurstLimit: 200, ThrottlingRateLimit: 50 });
    expect(settings[GITHUB_WEBHOOK_ROUTE]).toEqual(WEBHOOK_GUARD);
    expect(settings[LINEAR_WEBHOOK_ROUTE]).toEqual(WEBHOOK_GUARD);
  });

  it("counts every access-log line and every 429 line with two metric filters on the stage's access log", () => {
    const filters = ofType(layout.template, "AWS::Logs::MetricFilter").filter(([, f]) => (f.Properties.MetricTransformations as Array<{ MetricName: string }>)[0]!.MetricName.startsWith("Api"));
    const accessLogRef = expect.stringMatching(/^ApiAccessLogs/u) as string;
    expect(filters.map(([, f]) => f.Properties)).toEqual(expect.arrayContaining([
      { FilterPattern: '{ $.requestId = "*" }', LogGroupName: { Ref: accessLogRef }, MetricTransformations: [{ MetricName: "ApiRequests", MetricNamespace: layout.namespace, MetricValue: "1" }] },
      { FilterPattern: '{ $.status = "429" }', LogGroupName: { Ref: accessLogRef }, MetricTransformations: [{ MetricName: "ApiThrottled", MetricNamespace: layout.namespace, MetricValue: "1" }] },
    ]));
    expect(filters).toHaveLength(2);
    // The group the filters read is the access log group of this layout.
    const group = ofType(layout.template, "AWS::Logs::LogGroup").find(([id]) => id.startsWith("ApiAccessLogs"))!;
    expect(group[1].Properties.LogGroupName).toBe(layout.logGroup);
  });

  it("alarms when more than 1 percent of calls are 429 over 5 minutes, in 2 of 3 periods, to the operator alerts topic", () => {
    const alarms = ofType(layout.template, "AWS::CloudWatch::Alarm").filter(([, a]) => a.Properties.AlarmName === layout.alarmName);
    expect(alarms).toHaveLength(1);
    const props = alarms[0]![1].Properties;
    expect(props).toMatchObject({
      ComparisonOperator: "GreaterThanThreshold", Threshold: 1, EvaluationPeriods: 3, DatapointsToAlarm: 2, TreatMissingData: "notBreaching",
    });
    const metrics = props.Metrics as Array<{ Id: string; Expression?: string; ReturnData?: boolean; MetricStat?: { Metric: { MetricName: string; Namespace: string; Dimensions?: unknown }; Period: number; Stat: string } }>;
    const expression = metrics.find((m) => m.Expression !== undefined)!;
    expect(expression.Expression).toBe("100 * FILL(throttled, 0) / requests");
    expect(expression.ReturnData).toBe(true);
    const inputs = metrics.filter((m) => m.MetricStat !== undefined);
    expect(inputs.map((m) => [m.Id, m.MetricStat!.Metric.MetricName, m.MetricStat!.Metric.Namespace, m.MetricStat!.Period, m.MetricStat!.Stat, m.MetricStat!.Metric.Dimensions, m.ReturnData]).sort()).toEqual([
      ["requests", "ApiRequests", layout.namespace, 300, "Sum", undefined, false],
      ["throttled", "ApiThrottled", layout.namespace, 300, "Sum", undefined, false],
    ]);
    // The same topic every other alarm of the stack sends to.
    const topic = ofType(layout.template, "AWS::SNS::Topic").find(([id]) => id.startsWith("OperatorAlerts"))![0];
    expect(props.AlarmActions).toEqual([{ Ref: topic }]);
    const github = ofType(layout.template, "AWS::CloudWatch::Alarm").find(([, a]) => String(a.Properties.AlarmName).endsWith("GithubWebhookRejected"))![1];
    expect(github.Properties.AlarmActions).toEqual(props.AlarmActions);
  });
});

describe("the throttle is a prop of the stack, so environments can differ", () => {
  it("takes the prop for every user-facing route and leaves the webhook guards and the alarm as they are", () => {
    const custom = synth("ThrottleCustom", { naming: legacyNaming(), apiThrottle: { rateLimit: 10, burstLimit: 30 } });
    const settings = routeSettings(custom);
    for (const route of USER_ROUTES) expect(settings[route], route).toEqual({ ThrottlingBurstLimit: 30, ThrottlingRateLimit: 10 });
    expect(settings[GITHUB_WEBHOOK_ROUTE]).toEqual(WEBHOOK_GUARD);
    expect(ofType(custom, "AWS::CloudWatch::Alarm").filter(([, a]) => a.Properties.AlarmName === "AgentXApiThrottled")).toHaveLength(1);
  });

  it("is 50 and 200 when the prop is absent, in the legacy and the named layout alike", () => {
    expect(DEFAULT_API_THROTTLE).toEqual({ rateLimit: 50, burstLimit: 200 });
    for (const layout of Object.values(layouts)) expect(routeSettings(layout.template)["ANY /v1/dev/{proxy+}"]).toEqual({ ThrottlingBurstLimit: 200, ThrottlingRateLimit: 50 });
  });
});

describe("the alarm is on the admin health probe's list", () => {
  it("lists ApiThrottled, so the health route reads it (issue 206)", () => {
    expect(HEALTH_ALARM_SUFFIXES).toContain("ApiThrottled");
  });
});

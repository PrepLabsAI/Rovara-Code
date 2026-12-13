// API-THROTTLE (2026-12-08): the user-facing API routes' throttle is set by design (50 requests a second, bursts of 200, per route) and is a prop of the stack, and an alarm says when more
// than 1 percent of the API's calls are throttled by the gateway (only counted in a period of more than 100 calls). API-ALARMS (2026-12-09): a second alarm, ApiVolumeHigh, says when the API
// gets more than 1,500 calls in 5 minutes (3 x the busiest normal period on beta, floored), in 2 of 3 periods; its line is a prop too. Beta hit 15 percent 429s from the old 20 / 50 throttle while a few tabs polled. These tests pin, for BOTH layouts (the legacy install that
// beta and production run, and a named environment): the throttle values, that the webhook routes keep their own guard, the alarm's exact arithmetic and where it sends, and the
// two metric filters it reads. The numbers are owner-approved; a change to any of them should fail here first.
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { HEALTH_ALARM_SUFFIXES } from "@agentx/contracts";
import { API_ACCESS_LOG_FIELDS } from "../../infra/lib/api-access-log.js";
import { API_THROTTLED_MIN_REQUESTS, DEFAULT_API_THROTTLE, DEFAULT_API_VOLUME_ALARM_THRESHOLD } from "../../infra/lib/api-throttle.js";
import { ControlPlaneStack } from "../../infra/lib/control-plane.js";
import { GITHUB_WEBHOOK_ROUTE } from "../../infra/lib/github-webhook.js";
import { LINEAR_WEBHOOK_ROUTE } from "../../infra/lib/linear-webhook.js";
import { JIRA_BELL_ROUTE } from "../../infra/lib/sources-poll.js";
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
  legacy: { template: synth("ThrottleLegacy", { naming: legacyNaming() }), naming: legacyNaming(), alarmName: "AgentXApiThrottled", volumeAlarmName: "AgentXApiVolumeHigh", namespace: "AgentX", logGroup: "/aws/vendedlogs/agentx/production/control-plane-api-access" },
  named: { template: synth("ThrottleNamed", { naming: environmentNaming("beta") }), naming: environmentNaming("beta"), alarmName: "agentx-beta-ApiThrottled", volumeAlarmName: "agentx-beta-ApiVolumeHigh", namespace: "AgentX/beta", logGroup: "/aws/vendedlogs/agentx/beta/control-plane-api-access" },
};

const routeSettings = (template: Json) => {
  const stages = ofType(template, "AWS::ApiGatewayV2::Stage");
  expect(stages).toHaveLength(1);
  return stages[0]![1].Properties.RouteSettings as Record<string, unknown>;
};

const alarmsNamed = (template: Json, name: string) => ofType(template, "AWS::CloudWatch::Alarm").filter(([, a]) => a.Properties.AlarmName === name);
type MetricQuery = { Id: string; Expression?: string; ReturnData?: boolean; MetricStat?: { Metric: { MetricName: string; Namespace: string; Dimensions?: unknown }; Period: number; Stat: string } };

describe.each(Object.entries(layouts))("the API throttle and its alarms (%s layout)", (_name, layout) => {
  it("throttles each user-facing route at 50 requests a second, bursts of 200, and leaves the webhook guards alone", () => {
    const settings = routeSettings(layout.template);
    expect(Object.keys(settings).sort()).toEqual([...USER_ROUTES, GITHUB_WEBHOOK_ROUTE, LINEAR_WEBHOOK_ROUTE, JIRA_BELL_ROUTE].sort());
    for (const route of USER_ROUTES) expect(settings[route], route).toEqual({ ThrottlingBurstLimit: 200, ThrottlingRateLimit: 50 });
    expect(settings[GITHUB_WEBHOOK_ROUTE]).toEqual(WEBHOOK_GUARD);
    expect(settings[LINEAR_WEBHOOK_ROUTE]).toEqual(WEBHOOK_GUARD);
    // CONNECTORS J4: the public Jira bell opens a sealed secret before its signature is judged, so it is throttled at the stage too.
    expect(settings[JIRA_BELL_ROUTE]).toEqual({ ThrottlingBurstLimit: 50, ThrottlingRateLimit: 10, DetailedMetricsEnabled: true });
  });

  it("counts every access-log line and every gateway-throttled line with two metric filters on the stage's access log", () => {
    const filters = ofType(layout.template, "AWS::Logs::MetricFilter").filter(([, f]) => (f.Properties.MetricTransformations as Array<{ MetricName: string }>)[0]!.MetricName.startsWith("Api"));
    const accessLogRef = expect.stringMatching(/^ApiAccessLogs/u) as string;
    expect(filters.map(([, f]) => f.Properties)).toEqual(expect.arrayContaining([
      { FilterPattern: '{ $.requestId = "*" }', LogGroupName: { Ref: accessLogRef }, MetricTransformations: [{ MetricName: "ApiRequests", MetricNamespace: layout.namespace, MetricValue: "1" }] },
      { FilterPattern: '{ $.errorResponseType = "THROTTLED" }', LogGroupName: { Ref: accessLogRef }, MetricTransformations: [{ MetricName: "ApiThrottled", MetricNamespace: layout.namespace, MetricValue: "1" }] },
    ]));
    expect(filters).toHaveLength(2);
    // The field the throttled filter reads is in the access log format, and is the gateway's own error type.
    expect(API_ACCESS_LOG_FIELDS.errorResponseType).toBe("$context.error.responseType");
    // The group the filters read is the access log group of this layout.
    const group = ofType(layout.template, "AWS::Logs::LogGroup").find(([id]) => id.startsWith("ApiAccessLogs"))!;
    expect(group[1].Properties.LogGroupName).toBe(layout.logGroup);
  });

  it("alarms when more than 1 percent of calls are throttled over 5 minutes, only in a period of more than 100 calls, in 2 of 3 periods, to the operator alerts topic", () => {
    const alarms = alarmsNamed(layout.template, layout.alarmName);
    expect(alarms).toHaveLength(1);
    const props = alarms[0]![1].Properties;
    expect(props).toMatchObject({
      ComparisonOperator: "GreaterThanThreshold", Threshold: 1, EvaluationPeriods: 3, DatapointsToAlarm: 2, TreatMissingData: "notBreaching",
    });
    const metrics = props.Metrics as MetricQuery[];
    const expression = metrics.find((m) => m.Expression !== undefined)!;
    expect(API_THROTTLED_MIN_REQUESTS).toBe(100);
    expect(expression.Expression).toBe("IF(requests > 100, 100 * FILL(throttled, 0) / requests, 0)");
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

  it("does not count the filters twice: the throttle alarm and the volume alarm read the one ApiRequests series", () => {
    const filters = ofType(layout.template, "AWS::Logs::MetricFilter").filter(([, f]) => (f.Properties.MetricTransformations as Array<{ MetricName: string }>)[0]!.MetricName === "ApiRequests");
    expect(filters).toHaveLength(1);
  });

  it("alarms on ApiVolumeHigh when API calls in 5 minutes stay above 1500, in 2 of 3 periods, missing data fine, to the operator alerts topic", () => {
    expect(DEFAULT_API_VOLUME_ALARM_THRESHOLD).toBe(1500);
    const alarms = alarmsNamed(layout.template, layout.volumeAlarmName);
    expect(alarms).toHaveLength(1);
    const props = alarms[0]![1].Properties;
    expect(props).toMatchObject({
      ComparisonOperator: "GreaterThanThreshold", Threshold: 1500, EvaluationPeriods: 3, DatapointsToAlarm: 2, TreatMissingData: "notBreaching", MetricName: "ApiRequests", Namespace: layout.namespace, Period: 300, Statistic: "Sum",
    });
    expect(props.Dimensions).toBeUndefined();
    const topic = ofType(layout.template, "AWS::SNS::Topic").find(([id]) => id.startsWith("OperatorAlerts"))![0];
    expect(props.AlarmActions).toEqual([{ Ref: topic }]);
    expect(props.AlarmActions).toEqual(alarmsNamed(layout.template, layout.alarmName)[0]![1].Properties.AlarmActions);
  });
});

describe("the throttle is a prop of the stack, so environments can differ", () => {
  it("takes the prop for every user-facing route and leaves the webhook guards and the alarm as they are", () => {
    const custom = synth("ThrottleCustom", { naming: legacyNaming(), apiThrottle: { rateLimit: 10, burstLimit: 30 } });
    const settings = routeSettings(custom);
    for (const route of USER_ROUTES) expect(settings[route], route).toEqual({ ThrottlingBurstLimit: 30, ThrottlingRateLimit: 10 });
    expect(settings[GITHUB_WEBHOOK_ROUTE]).toEqual(WEBHOOK_GUARD);
    expect(alarmsNamed(custom, "AgentXApiThrottled")).toHaveLength(1);
    expect(alarmsNamed(custom, "AgentXApiVolumeHigh")[0]![1].Properties.Threshold).toBe(1500);
  });

  it("takes the volume line as a prop, in both layouts, and leaves the throttle alarm as it is", () => {
    const legacy = synth("VolumeLegacy", { naming: legacyNaming(), apiVolumeAlarmThreshold: 4000 });
    const named = synth("VolumeNamed", { naming: environmentNaming("beta"), apiVolumeAlarmThreshold: 2500 });
    expect(alarmsNamed(legacy, "AgentXApiVolumeHigh")[0]![1].Properties.Threshold).toBe(4000);
    expect(alarmsNamed(named, "agentx-beta-ApiVolumeHigh")[0]![1].Properties.Threshold).toBe(2500);
    expect(alarmsNamed(legacy, "AgentXApiThrottled")[0]![1].Properties.Threshold).toBe(1);
  });

  it("is 50 and 200 when the prop is absent, in the legacy and the named layout alike", () => {
    expect(DEFAULT_API_THROTTLE).toEqual({ rateLimit: 50, burstLimit: 200 });
    for (const layout of Object.values(layouts)) expect(routeSettings(layout.template)["ANY /v1/dev/{proxy+}"]).toEqual({ ThrottlingBurstLimit: 200, ThrottlingRateLimit: 50 });
  });
});

describe("the alarm is on the admin health probe's list", () => {
  it("lists ApiThrottled and ApiVolumeHigh, so the health route reads them (issue 206)", () => {
    expect(HEALTH_ALARM_SUFFIXES).toContain("ApiThrottled");
    expect(HEALTH_ALARM_SUFFIXES).toContain("ApiVolumeHigh");
  });
});

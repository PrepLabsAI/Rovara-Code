import { expect } from "vitest";
import { withoutApiWarmUp } from "./api-warm-up-template.js";

type Resource = { Type: string; Properties: Record<string, unknown>; DependsOn?: string | string[] };

const USER_ROUTES = ["ANY /v1/auth/{proxy+}", "ANY /v1/dev/{proxy+}", "ANY /review/{proxy+}", "ANY /v1/app/{proxy+}"];

/**
 * API-THROTTLE (2026-12-08): the control plane's templates (both layouts) gain, and ONLY gain, this, and change only this:
 *  - the user-facing routes' stage throttle moves from 20 requests a second, bursts of 50, to 50 and 200 (a value change in the `$default` stage's RouteSettings, never a new route);
 *  - two metric filters on the API access log (every line, and the gateway-throttled lines) and two alarms built from them (the share throttled, and the call volume).
 * Each is pinned exactly here (the full contract is tests/contract/api-throttle.test.ts) and then put back to the old state in `input` itself (like the other withoutX helpers), so every earlier
 * pin and snapshot holds as recorded. Clone first to keep the original. Removes no other filter, alarm or route setting.
 */
export function withoutApiThrottle<T>(input: T): T {
  // COLD-START (owner pick 9): the newest addition to the control plane's templates is stripped here too, first, so every recorded pin below it holds as before (the two helpers always ran together: both are outermost in every chain).
  withoutApiWarmUp(input);
  const resources = (input as { Resources: Record<string, Resource> }).Resources;
  const idsOf = (type: string, matches: (resource: Resource) => boolean) => Object.keys(resources).filter((id) => resources[id]!.Type === type && matches(resource(id)));
  const resource = (id: string) => resources[id]!;

  const filters = idsOf("AWS::Logs::MetricFilter", (r) => /^Api(Requests|Throttled)$/u.test((r.Properties.MetricTransformations as Array<{ MetricName: string }>)[0]!.MetricName));
  expect(filters).toHaveLength(2);
  expect(filters.map((id) => resource(id).Properties.FilterPattern).sort()).toEqual(['{ $.errorResponseType = "THROTTLED" }', '{ $.requestId = "*" }']);
  for (const id of filters) delete resources[id];

  const alarms = idsOf("AWS::CloudWatch::Alarm", (r) => /Api(Throttled|VolumeHigh)$/u.test(String(r.Properties.AlarmName)));
  expect(alarms).toHaveLength(2);
  const byName = (suffix: string) => alarms.find((id) => String(resource(id).Properties.AlarmName).endsWith(suffix))!;
  expect(resource(byName("ApiThrottled")).Properties).toMatchObject({ Threshold: 1, EvaluationPeriods: 3, DatapointsToAlarm: 2, ComparisonOperator: "GreaterThanThreshold", TreatMissingData: "notBreaching" });
  expect(resource(byName("ApiVolumeHigh")).Properties).toMatchObject({ Threshold: 1500, EvaluationPeriods: 3, DatapointsToAlarm: 2, ComparisonOperator: "GreaterThanThreshold", TreatMissingData: "notBreaching" });
  for (const id of alarms) delete resources[id];

  const stages = idsOf("AWS::ApiGatewayV2::Stage", () => true);
  expect(stages).toHaveLength(1);
  const settings = resource(stages[0]!).Properties.RouteSettings as Record<string, unknown>;
  for (const route of USER_ROUTES) {
    if (settings[route] === undefined) continue; // /v1/app/* exists only with developer tasks
    expect(settings[route], route).toEqual({ ThrottlingBurstLimit: 200, ThrottlingRateLimit: 50 });
    settings[route] = { ThrottlingBurstLimit: 50, ThrottlingRateLimit: 20 };
  }
  return input;
}

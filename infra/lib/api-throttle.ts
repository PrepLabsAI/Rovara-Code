// The API's user-facing throttle and the alarm that says when it is turning real callers away. Kept out of control-plane.ts (its complexity ratchet).
//
// WHY (2026-12-08, beta): the web app's open tabs polled the API, and the user-facing routes' old stage throttle (20 requests a second, bursts of 50, per route, across ALL callers) turned
// about a third of a day's calls into 429s (CloudWatch: Count 396,990, 4xx 130,957 over 24 hours, and the access log's 429 lines were all on the /v1/dev route). The limit is now set by
// design: one open tab's measured calls x the planned number of people using the app at once, with headroom. That is 50 requests a second on average with bursts of 200, per route
// (the owner-approved figures). It is a prop of the stack (ControlPlaneStackProps.apiThrottle; absent means DEFAULT_API_THROTTLE), so beta and production can differ later by passing a different value where app.ts builds the stack; both are 50 / 200 now. It is a prop, not a deploy-time setting or a CDK context key: the settings ratchet (scripts/settings-growth-check.ts, scripts/settings-lints.ts) refuses new knobs.
//
// Two alarms read the stage's access log (addApiAlarms): the share of calls the GATEWAY throttled (only when there were more than 100 calls in the period), and the plain call VOLUME (ApiVolumeHigh,
// a runaway caller). The volume line is a prop too (ControlPlaneStackProps.apiVolumeAlarmThreshold, default DEFAULT_API_VOLUME_ALARM_THRESHOLD), never a context key.
//
// The public webhook routes (GitHub, Linear) keep their own, stricter flood guard (github-webhook.ts, linear-webhook.ts): they carry no signed-in person's polling.
import { Duration } from "aws-cdk-lib";
import { aws_cloudwatch as cloudwatch, aws_logs as logs } from "aws-cdk-lib";
import type { aws_cloudwatch_actions as cloudwatchActions } from "aws-cdk-lib";
import type { Construct } from "constructs";
import type { AgentXNaming } from "./naming.js";
import type { RouteSetting } from "./route-settings.js";

/** The throttle of the routes a signed-in person's browser calls, per route and across all callers. */
export interface ApiThrottle {
  /** Requests a second on average (API Gateway's ThrottlingRateLimit). */
  readonly rateLimit: number;
  /** Requests at once (API Gateway's ThrottlingBurstLimit, the token bucket's size). */
  readonly burstLimit: number;
}

/** The owner-approved figures (2026-12-08): about 50 requests a second, bursts of 200. */
export const DEFAULT_API_THROTTLE: ApiThrottle = { rateLimit: 50, burstLimit: 200 };

/** The alarm's share of 429s: more than 1 percent of the API's calls. */
export const API_THROTTLED_PERCENT_THRESHOLD = 1;

/** The throttle alarm speaks only when the period had MORE than this many calls: a handful of calls with one 429 is not a share worth a page. */
export const API_THROTTLED_MIN_REQUESTS = 100;

/**
 * The volume alarm's line: API calls in one 5-minute period (ApiVolumeHigh). WHY 1500 (beta, read-only Logs Insights on the stage access log, 2026-12-09): after the runaway polling ended
 * (about 2026-12-08 20:10 UTC) the busiest 5-minute period up to 03:47 UTC next day was 115 calls (3,594 calls in 7.6 hours); 3 x 115 = 345, below the 1,500 floor, so the floor is the line.
 * The runaway itself ran 2,900 to 3,250 calls per 5 minutes (156 periods above 1,500 on 2026-12-08), so this line would have paged within two periods. A prop of the stack
 * (ControlPlaneStackProps.apiVolumeAlarmThreshold), not a CDK context key (the settings ratchet refuses new knobs).
 */
export const DEFAULT_API_VOLUME_ALARM_THRESHOLD = 1500;

/** The stack's own throttle, if its props name one. (A helper so control-plane.ts, under its complexity ratchet, gains no branch.) */
export function apiThrottleOf(props: { readonly apiThrottle?: ApiThrottle } | undefined): ApiThrottle | undefined {
  return props?.apiThrottle;
}

/** The stack's own volume line, if its props name one. (A helper so control-plane.ts, under its complexity ratchet, gains no branch.) */
export function apiVolumeAlarmThresholdOf(props: { readonly apiVolumeAlarmThreshold?: number } | undefined): number {
  return props?.apiVolumeAlarmThreshold ?? DEFAULT_API_VOLUME_ALARM_THRESHOLD;
}

/** The stage route setting for one user-facing route: the given throttle, else DEFAULT_API_THROTTLE. */
export function userRouteThrottle(throttle: ApiThrottle | undefined): RouteSetting {
  const { rateLimit, burstLimit } = throttle ?? DEFAULT_API_THROTTLE;
  return { ThrottlingBurstLimit: burstLimit, ThrottlingRateLimit: rateLimit };
}

const sumMetric = (naming: AgentXNaming, metricName: string) => new cloudwatch.Metric({ namespace: naming.metricsNamespace, metricName, statistic: "Sum", period: Duration.minutes(5) });

/**
 * The API's two alarms and the two metric filters they read, both on the stage's access log, both to the operator topic. Called once per stack.
 * Why not the 4xx metric: an HTTP API publishes only Count, 4xx, 5xx, Latency, IntegrationLatency and DataProcessed, with no per-status series. The access log (api-access-log.ts) carries
 * each call, so a filter counts ALL calls (ApiRequests) and another the calls the gateway throttled (ApiThrottled): both from the SAME source, so the numerator and the denominator cannot
 * disagree about which calls were logged.
 */
export function addApiAlarms(scope: Construct, naming: AgentXNaming, accessLogGroup: logs.ILogGroup, notifyOperator: cloudwatchActions.SnsAction, props?: { readonly apiVolumeAlarmThreshold?: number }): void {
  new logs.MetricFilter(scope, "ApiRequestsMetric", {
    logGroup: accessLogGroup,
    filterPattern: logs.FilterPattern.exists("$.requestId"),
    metricNamespace: naming.metricsNamespace,
    metricName: "ApiRequests",
    metricValue: "1",
  });
  new logs.MetricFilter(scope, "ApiThrottledMetric", {
    logGroup: accessLogGroup,
    // The gateway's own throttle only (errorResponseType, verified on beta 429 lines): a 429 the broker Lambda itself answers (its own limits) is not a throttle of this stage.
    filterPattern: logs.FilterPattern.stringValue("$.errorResponseType", "=", "THROTTLED"),
    metricNamespace: naming.metricsNamespace,
    metricName: "ApiThrottled",
    metricValue: "1",
  });
  addApiThrottledAlarm(scope, naming, notifyOperator);
  addApiVolumeAlarm(scope, naming, notifyOperator, apiVolumeAlarmThresholdOf(props));
}

/**
 * ApiThrottled: more than 1 percent of the API's calls throttled by the gateway, over 5 minutes, in 2 of the last 3 periods, counting only periods with more than 100 calls (below that
 * the share is 0, whatever happened). A period with no calls has no datapoint and is treated as fine; a period with calls and no throttles counts as 0 percent.
 * Both counts are the whole API, not one route: the share the signed-in people feel.
 */
function addApiThrottledAlarm(scope: Construct, naming: AgentXNaming, notifyOperator: cloudwatchActions.SnsAction): cloudwatch.Alarm {
  const alarm = new cloudwatch.Alarm(scope, "ApiThrottledAlarm", {
    alarmName: naming.alarmName("ApiThrottled"),
    alarmDescription: "More than 1 percent of the API's calls (in a 5-minute period with more than 100 calls) were throttled by the API gateway, in 2 of the last 3 periods. Callers (the web app's open tabs, polling) are being turned away. Find the route in the API access log group (errorResponseType THROTTLED, routeKey), check for a polling loop or a flood, then decide whether the stage throttle (ControlPlaneStack apiThrottle, 50 a second, bursts of 200) should rise.",
    metric: new cloudwatch.MathExpression({
      expression: `IF(requests > ${API_THROTTLED_MIN_REQUESTS}, 100 * FILL(throttled, 0) / requests, 0)`,
      usingMetrics: { throttled: sumMetric(naming, "ApiThrottled"), requests: sumMetric(naming, "ApiRequests") },
      period: Duration.minutes(5),
      label: "Percent of API calls throttled by the gateway",
    }),
    threshold: API_THROTTLED_PERCENT_THRESHOLD,
    evaluationPeriods: 3,
    datapointsToAlarm: 2,
    comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
    treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
  });
  alarm.addAlarmAction(notifyOperator);
  return alarm;
}

/** ApiVolumeHigh: more API calls than the line in a 5-minute period, in 2 of the last 3 periods: a runaway caller (a polling loop, a stuck retry) even when the throttle absorbs it. */
function addApiVolumeAlarm(scope: Construct, naming: AgentXNaming, notifyOperator: cloudwatchActions.SnsAction, threshold: number): cloudwatch.Alarm {
  const alarm = new cloudwatch.Alarm(scope, "ApiVolumeHighAlarm", {
    alarmName: naming.alarmName("ApiVolumeHigh"),
    alarmDescription: `More than ${threshold} API calls in a 5-minute period, in 2 of the last 3 periods (normal busiest period on beta: about 115). Something is calling the API in a loop. Find the route in the API access log group (stats count(*) by routeKey, bin(5m)), then the caller (a web app tab, a worker, a webhook sender) and stop it. The line is a prop of the stack (ControlPlaneStack apiVolumeAlarmThreshold).`,
    metric: sumMetric(naming, "ApiRequests"),
    threshold,
    evaluationPeriods: 3,
    datapointsToAlarm: 2,
    comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
    treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
  });
  alarm.addAlarmAction(notifyOperator);
  return alarm;
}

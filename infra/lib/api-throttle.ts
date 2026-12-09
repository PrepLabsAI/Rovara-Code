// The API's user-facing throttle and the alarm that says when it is turning real callers away. Kept out of control-plane.ts (its complexity ratchet).
//
// WHY (2026-12-08, beta): the web app's open tabs polled the API, and the user-facing routes' old stage throttle (20 requests a second, bursts of 50, per route, across ALL callers) turned
// about a third of a day's calls into 429s (CloudWatch: Count 396,990, 4xx 130,957 over 24 hours, and the access log's 429 lines were all on the /v1/dev route). The limit is now set by
// design: one open tab's measured calls x the planned number of people using the app at once, with headroom. That is 50 requests a second on average with bursts of 200, per route
// (the owner-approved figures). It is a prop of the stack (ControlPlaneStackProps.apiThrottle; absent means DEFAULT_API_THROTTLE), so beta and production can differ later by passing a different value where app.ts builds the stack; both are 50 / 200 now. It is a prop, not a deploy-time setting or a CDK context key: the settings ratchet (scripts/settings-growth-check.ts, scripts/settings-lints.ts) refuses new knobs.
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

/** The stack's own throttle, if its props name one. (A helper so control-plane.ts, under its complexity ratchet, gains no branch.) */
export function apiThrottleOf(props: { readonly apiThrottle?: ApiThrottle } | undefined): ApiThrottle | undefined {
  return props?.apiThrottle;
}

/** The stage route setting for one user-facing route: the given throttle, else DEFAULT_API_THROTTLE. */
export function userRouteThrottle(throttle: ApiThrottle | undefined): RouteSetting {
  const { rateLimit, burstLimit } = throttle ?? DEFAULT_API_THROTTLE;
  return { ThrottlingBurstLimit: burstLimit, ThrottlingRateLimit: rateLimit };
}

/**
 * The alarm: more than 1 percent of the API's calls answered 429, over 5 minutes, in 2 of the last 3 periods.
 *
 * Why not the 4xx metric: an HTTP API publishes only Count, 4xx, 5xx, Latency, IntegrationLatency and DataProcessed, with no per-status series. 4xx is every client error (a 401 from an expired
 * sign-in, a 404, a 403 from a bad webhook signature), so a 4xx share would page on those as well and could not tell a throttle from an expired sign-in. The stage's access log
 * (api-access-log.ts) carries each call's exact `status`, so two metric filters on it count the 429s and ALL calls from the SAME source (the numerator and the denominator cannot disagree
 * about which calls were logged). The throttled calls are logged too (verified on beta: errorResponseType THROTTLED, status 429). A period with no calls has no datapoint and is treated as
 * fine; a period with calls and no 429 counts as 0 percent.
 * Both counts are the whole API, not one route: the share the signed-in people feel.
 */
export function addApiThrottledAlarm(scope: Construct, naming: AgentXNaming, accessLogGroup: logs.ILogGroup, notifyOperator: cloudwatchActions.SnsAction): cloudwatch.Alarm {
  const requests = "ApiRequests";
  const throttled = "ApiThrottled";
  new logs.MetricFilter(scope, "ApiRequestsMetric", {
    logGroup: accessLogGroup,
    filterPattern: logs.FilterPattern.exists("$.requestId"),
    metricNamespace: naming.metricsNamespace,
    metricName: requests,
    metricValue: "1",
  });
  new logs.MetricFilter(scope, "ApiThrottledMetric", {
    logGroup: accessLogGroup,
    filterPattern: logs.FilterPattern.stringValue("$.status", "=", "429"),
    metricNamespace: naming.metricsNamespace,
    metricName: throttled,
    metricValue: "1",
  });
  const sum = (metricName: string) => new cloudwatch.Metric({ namespace: naming.metricsNamespace, metricName, statistic: "Sum", period: Duration.minutes(5) });
  const alarm = new cloudwatch.Alarm(scope, "ApiThrottledAlarm", {
    alarmName: naming.alarmName("ApiThrottled"),
    alarmDescription: "More than 1 percent of the API's calls were answered 429 (throttled) over 5 minutes, in 2 of the last 3 periods. Callers (the web app's open tabs, polling) are being turned away. Find the route in the API access log group (status 429, routeKey), check for a polling loop or a flood, then decide whether the stage throttle (ControlPlaneStack apiThrottle, 50 a second, bursts of 200) should rise.",
    metric: new cloudwatch.MathExpression({
      expression: "100 * FILL(throttled, 0) / requests",
      usingMetrics: { throttled: sum(throttled), requests: sum(requests) },
      period: Duration.minutes(5),
      label: "Percent of API calls answered 429",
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

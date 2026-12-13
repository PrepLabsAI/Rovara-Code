// CONNECTORS J2 and J4: the two pieces of infrastructure Jira (and every later ticket source with no webhook of ours) needs.
//   - the scheduled tick: an EventBridge SCHEDULER schedule that invokes the broker once a minute with a fixed event (`{ source: "agentx.sources-poll", action: "tick" }`). The broker reads every due Jira source of every company that has a
//     working connection (inside the poll's own caps: 60 reads an hour a source, 20 sources a tick, 15 seconds a tick) and then the new comments on tickets that have a Rovara task (10 seconds a tick). An event from the schedule has no API
//     request context, so a request from outside can never be one (`isSourcesPollEvent`). A tick that finds nothing due does almost nothing.
//     Scheduler, not an EventBridge rule (as `warm-up.ts` says): the named environments' deploy role may create schedules and has no events permission, which this must not widen. It rides in the API warm-up's schedule group with its invoke
//     role, which may already invoke the broker and nothing more: no new role, no new permission.
//   - the bell: Jira's webhook for a connected company posts to this public route; the broker verifies Jira's own signature under THAT company's secret and the delivery only ever means "look now" (`core/sources/jira-bell.ts`).
import { aws_scheduler as scheduler } from "aws-cdk-lib";
import type { aws_apigatewayv2 as apigwv2, aws_iam as iam, aws_lambda as lambda } from "aws-cdk-lib";
import type { Construct } from "constructs";
import { addRouteSettings, type RouteSetting } from "./route-settings.js";

/** The public Jira bell route. */
export const JIRA_BELL_ROUTE = "POST /v1/sources/jira/events";
export const SOURCES_POLL_EVENT = { source: "agentx.sources-poll", action: "tick" } as const;
/** One tick a minute: the poll's own source intervals (2 minutes by default) decide what is actually read. */
export const SOURCES_POLL_RATE = "rate(1 minute)";

/** The tick's schedule, in the warm-up's group and with its invoke role (which may invoke the broker: `ApiWarmUp.add("Broker", ...)` must come first). No retry: a missed tick is the next minute's. */
export function addSourcesPollSchedule(scope: Construct, warmUp: { group: scheduler.CfnScheduleGroup; invokeRole: iam.Role }, broker: lambda.IFunction): scheduler.CfnSchedule {
  return new scheduler.CfnSchedule(scope, "SourcesPollSchedule", {
    description: "Rovara: the source poll tick (Jira sources and comments), once a minute",
    groupName: warmUp.group.ref,
    scheduleExpression: SOURCES_POLL_RATE,
    flexibleTimeWindow: { mode: "OFF" },
    state: "ENABLED",
    target: { arn: broker.functionArn, roleArn: warmUp.invokeRole.roleArn, input: JSON.stringify(SOURCES_POLL_EVENT), retryPolicy: { maximumRetryAttempts: 0, maximumEventAgeInSeconds: 60 } },
  });
}

/**
 * The public Jira bell route is throttled at the stage, like the Linear and GitHub webhook routes: 10 requests a second, bursts of 50, ACROSS ALL CALLERS (a flood guard, not a per-company limit). Each bell reads the company's
 * connection and opens its sealed signing secret (KMS, the same key Linear's tokens open with) BEFORE the signature can be judged, so an unthrottled flood of forged bells would spend that key's quota. Jira retries a failed delivery, and
 * the bell only means "look now": the minute's poll still reads everything a throttled bell would have rung for.
 */
export const JIRA_BELL_THROTTLE: RouteSetting = { ThrottlingBurstLimit: 50, ThrottlingRateLimit: 10, DetailedMetricsEnabled: true };
export function guardJiraBellRoute(stage: apigwv2.CfnStage, route: apigwv2.CfnRoute): void {
  addRouteSettings(stage, [route], { [JIRA_BELL_ROUTE]: JIRA_BELL_THROTTLE });
}

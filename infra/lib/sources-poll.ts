// CONNECTORS J2 and J4: the two pieces of infrastructure Jira (and every later ticket source with no webhook of ours) needs.
//   - the scheduled tick: an EventBridge rule that invokes the broker once a minute with a fixed event (`{ source: "agentx.sources-poll", action: "tick" }`). The broker reads every due Jira source of every company that has a working
//     connection (inside the poll's own caps: 60 reads an hour a source, 20 sources a tick, 15 seconds a tick) and then the new comments on tickets that have a Rovara task. An event from the rule has no API request context, so a request from outside
//     can never be one (`isSourcesPollEvent`). A tick that finds nothing due does almost nothing.
//   - the bell: Jira's webhook for a connected company posts to this public route; the broker verifies Jira's own signature under THAT company's secret and the delivery only ever means "look now" (`core/sources/jira-bell.ts`).
import { Duration, aws_events as events, aws_events_targets as targets } from "aws-cdk-lib";
import type { aws_lambda as lambda } from "aws-cdk-lib";
import type { Construct } from "constructs";

/** The public Jira bell route. */
export const JIRA_BELL_ROUTE = "POST /v1/sources/jira/events";
export const SOURCES_POLL_EVENT = { source: "agentx.sources-poll", action: "tick" } as const;
/** One tick a minute: the poll's own source intervals (2 minutes by default) decide what is actually read. */
export const SOURCES_POLL_RATE = Duration.minutes(1);

export function addSourcesPollRule(scope: Construct, broker: lambda.IFunction): events.Rule {
  return new events.Rule(scope, "SourcesPollRule", {
    description: "Rovara: the source poll tick (Jira sources and comments), once a minute",
    schedule: events.Schedule.rate(SOURCES_POLL_RATE),
    targets: [new targets.LambdaFunction(broker, { event: events.RuleTargetInput.fromObject(SOURCES_POLL_EVENT), retryAttempts: 0 })],
  });
}

import { aws_iam as iam, aws_scheduler as scheduler, type Stack, type aws_lambda as lambda } from "aws-cdk-lib";
import { Construct } from "constructs";

/**
 * COLD-START (owner pick 9, 2026-12-11; FABLE-GAP-TRIAGE row 183): the API Lambdas keep one loaded container through a ping every five minutes. The same on beta and production, one construct, no switch.
 * A person's first call after a quiet spell goes API Gateway, the broker, and (for sign-in) the identity function, and each hop used to pay its cold start (Init Duration, measured in beta: a median of
 * 2.26 s for a 512 MB function, see COLDSTART-1208 in control-plane.ts). The ping makes the handler load what a real request needs and answer at once (packages/broker/src/aws/warm-up.ts).
 * It is not provisioned concurrency: it keeps ONE container loaded, so two calls at the same moment can still meet a cold one.
 *
 * EventBridge Scheduler, not an EventBridge rule: the named environments' deploy role may create schedules (scheduler is in SERVICE_ROLE_SERVICES, as the core engine's jobs use) and has no events permission,
 * which this must not widen.
 */
export const WARM_UP_RATE = "rate(5 minutes)";
/** The event the schedule sends (the handlers read the same key: packages/broker/src/aws/warm-up.ts, pinned by tests/unit/warm-up.test.ts). */
export const WARM_UP_EVENT = { rovaraWarmUp: true } as const;

/** The schedule group, its one invoke role, and one schedule per API function. */
export class ApiWarmUp extends Construct {
  readonly group: scheduler.CfnScheduleGroup;
  readonly invokeRole: iam.Role;

  constructor(scope: Construct, id: string, stack: Stack) {
    super(scope, id);
    this.group = new scheduler.CfnScheduleGroup(this, "Group");
    // EventBridge Scheduler sets aws:SourceArn to the schedule GROUP's ARN, so that is what the trust names (as the core engine's does).
    this.invokeRole = new iam.Role(this, "InvokeRole", {
      assumedBy: new iam.ServicePrincipal("scheduler.amazonaws.com", { conditions: { StringEquals: { "aws:SourceAccount": stack.account, "aws:SourceArn": this.group.attrArn } } }),
      description: "EventBridge Scheduler pings the API Lambdas every five minutes (warm-up)",
    });
  }

  /** Pings one more function: the same event, no retry (a missed ping is made up five minutes later). The role may invoke this function and nothing else. */
  add(id: string, fn: lambda.IFunction): scheduler.CfnSchedule {
    this.invokeRole.addToPolicy(new iam.PolicyStatement({ actions: ["lambda:InvokeFunction"], resources: [fn.functionArn] }));
    return new scheduler.CfnSchedule(this, id, {
      description: "Keeps one container of this API Lambda loaded: a five-minute ping the handler answers without doing work",
      groupName: this.group.ref,
      scheduleExpression: WARM_UP_RATE,
      flexibleTimeWindow: { mode: "OFF" },
      state: "ENABLED",
      target: {
        arn: fn.functionArn,
        roleArn: this.invokeRole.roleArn,
        input: JSON.stringify(WARM_UP_EVENT),
        retryPolicy: { maximumRetryAttempts: 0, maximumEventAgeInSeconds: 60 },
      },
    });
  }
}

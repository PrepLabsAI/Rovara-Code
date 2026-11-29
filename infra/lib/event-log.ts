// EVENTS-2: the event log's deployment half. An event is written beside its change as a core outbox row, relayed by the existing relay (no new reader on the State stream) to one of two queues, and stored by one collector.
//
// What is here:
//   - the events table (`agentx-<env>-events`): pay-per-request, point-in-time recovery, retained, a time-to-live attribute, no stream. Only the collector may write it: its role has Put on the audit, audit-detail and usage
//     partitions and Update on the head partition only (no Delete), and a table resource policy denies every other principal in the account the write actions, so admins and deploy roles cannot write either (removing the
//     policy is a CloudTrail event). The time-to-live deletes are the service's own and are not affected. This does not stop the collector overwriting a row; only the code's `attribute_not_exists` conditions do.
//   - the audit queue (FIFO, one batch in flight per company) and the usage queue (standard), each with a dead-letter queue (redrive allowed from its own queue only, so a redrive back is safe: the collector is idempotent);
//   - the collector Lambda with one mapping per queue (partial-batch failures);
//   - alarms: a message in a dead-letter queue; the oldest message of a queue older than 15 minutes ("events delayed"); the relay failing to hand an event to its queue for three minutes in a row;
//   - the broker's right to query a company's audit events (the audit page), on the table's own resource policy;
//   - the broker's right to send to the two queues and read their attributes, on the queues' own resource policies (the broker role's inline policy is at IAM's size limit: core-engine.ts).
import { Duration, RemovalPolicy, Stack, aws_cloudwatch as cloudwatch, type aws_cloudwatch_actions as cloudwatchActions, aws_dynamodb as dynamodb, aws_iam as iam, type aws_lambda as lambda, aws_lambda_event_sources as eventSources, aws_logs as logs, aws_sqs as sqs } from "aws-cdk-lib";
import { Construct } from "constructs";
import {
  EVENTS_COLLECTOR_TIMEOUT_SECONDS, EVENTS_DELAYED_SECONDS, EVENTS_MAX_RECEIVES, EVENTS_VISIBILITY_TIMEOUT_SECONDS, eventsAuditDeadLetterName, eventsAuditQueueName, eventsTableName, eventsUsageDeadLetterName, eventsUsageQueueName,
} from "@agentx/contracts";
import { packagedFunction } from "./control-plane.js";
import type { AgentXNaming } from "./naming.js";

export interface EventLogProps {
  readonly naming: AgentXNaming;
  /** The environment's name (`production` for the legacy install, as the core engine's queues). */
  readonly env: string;
  /** The broker function: the relay runs in it, so its role sends to the queues. */
  readonly broker: lambda.Function;
  readonly notifyOperator: cloudwatchActions.SnsAction;
}

/** The broker's actions on a queue (the relay's hand-over and the queue adapter's first-use read) and on its dead letters (the adapter checks their kind). */
export const EVENTS_BROKER_QUEUE_ACTIONS = ["sqs:SendMessage", "sqs:GetQueueAttributes"] as const;
export const EVENTS_BROKER_DEAD_LETTER_ACTIONS = ["sqs:GetQueueAttributes"] as const;
/** The write actions of the table that only the collector may take. */
export const EVENTS_TABLE_WRITE_ACTIONS = [
  "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem", "dynamodb:BatchWriteItem",
  // The same writes through PartiQL (ExecuteStatement, BatchExecuteStatement) are authorized by these, and deleting the whole table is denied too.
  "dynamodb:PartiQLInsert", "dynamodb:PartiQLUpdate", "dynamodb:PartiQLDelete", "dynamodb:DeleteTable",
] as const;
/** The broker's action on the events table: the audit read. */
export const EVENTS_BROKER_TABLE_ACTIONS = ["dynamodb:Query"] as const;
export const EVENTS_RELAY_FAILED_ALARM = "EventsRelayFailed";
/** An admin change ended and its audit event was NOT written (the install has no company the broker can read): a loss from the trail, so it is alarmed. */
export const ADMIN_CHANGE_EVENT_SKIPPED_ALARM = "AdminChangeEventSkipped";

export class EventLog extends Construct {
  readonly table: dynamodb.Table;
  readonly collector: lambda.Function;

  constructor(scope: Construct, id: string, props: EventLogProps) {
    super(scope, id);
    const { env, naming, broker } = props;
    const brokerPrincipal = new iam.ArnPrincipal(broker.role!.roleArn);

    const queuePair = (label: string, queueName: string, deadName: string, fifo: boolean) => {
      // Only its own queue may redrive from these dead letters. Its ARN is built from its fixed name: the queue's own redrive policy already references the dead letters (a reference back would be a cycle).
      const queueArn = Stack.of(this).formatArn({ service: "sqs", resource: queueName });
      const deadLetters = new sqs.Queue(this, `${label}DeadLetterQueue`, {
        queueName: deadName, fifo, encryption: sqs.QueueEncryption.SQS_MANAGED, retentionPeriod: Duration.days(14), enforceSSL: true,
        redriveAllowPolicy: { redrivePermission: sqs.RedrivePermission.BY_QUEUE, sourceQueues: [sqs.Queue.fromQueueArn(this, `${label}QueueSource`, queueArn)] },
      });
      const queue = new sqs.Queue(this, `${label}Queue`, {
        queueName, fifo, encryption: sqs.QueueEncryption.SQS_MANAGED, enforceSSL: true,
        // A message the relay has handed over is never sent again, so the queue holds it as long as SQS allows: a collector that is down for days must lose nothing.
        retentionPeriod: Duration.days(14),
        visibilityTimeout: Duration.seconds(EVENTS_VISIBILITY_TIMEOUT_SECONDS),
        deadLetterQueue: { queue: deadLetters, maxReceiveCount: EVENTS_MAX_RECEIVES },
      });
      queue.addToResourcePolicy(new iam.PolicyStatement({ sid: "BrokerSendsEvents", principals: [brokerPrincipal], actions: [...EVENTS_BROKER_QUEUE_ACTIONS], resources: [queue.queueArn] }));
      deadLetters.addToResourcePolicy(new iam.PolicyStatement({ sid: "BrokerReadsEventsDeadLetterAttributes", principals: [brokerPrincipal], actions: [...EVENTS_BROKER_DEAD_LETTER_ACTIONS], resources: [deadLetters.queueArn] }));
      new cloudwatch.Alarm(this, `${label}DeadLettersAlarm`, {
        alarmName: naming.alarmName(`Events${label}DeadLetters`),
        alarmDescription: `An ${label.toLowerCase()} event exhausted its receives and is in the dead-letter queue. Check the event collector's logs for the error name, fix the cause, then redrive the queue (safe: the collector repeats nothing it stored).`,
        metric: deadLetters.metricApproximateNumberOfMessagesVisible({ statistic: "Maximum", period: Duration.minutes(5) }),
        threshold: 1, evaluationPeriods: 1, comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD, treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }).addAlarmAction(props.notifyOperator);
      new cloudwatch.Alarm(this, `${label}DelayedAlarm`, {
        alarmName: naming.alarmName(`Events${label}Delayed`),
        alarmDescription: `${label} events are waiting in their queue for more than ${String(EVENTS_DELAYED_SECONDS / 60)} minutes: the collector is failing or stopped, or one event is blocking its company.`,
        metric: queue.metricApproximateAgeOfOldestMessage({ statistic: "Maximum", period: Duration.minutes(5) }),
        threshold: EVENTS_DELAYED_SECONDS, evaluationPeriods: 1, comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD, treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }).addAlarmAction(props.notifyOperator);
      return { queue, deadLetters };
    };
    const audit = queuePair("Audit", eventsAuditQueueName(env), eventsAuditDeadLetterName(env), true);
    const usage = queuePair("Usage", eventsUsageQueueName(env), eventsUsageDeadLetterName(env), false);

    this.collector = packagedFunction(this, "Collector", "packages/broker/src/aws/event-collector.ts", {
      EVENTS_AUDIT_QUEUE_ARN: audit.queue.queueArn,
    }, Duration.seconds(EVENTS_COLLECTOR_TIMEOUT_SECONDS), [], 256);
    const collectorRole = this.collector.role!;

    this.table = new dynamodb.Table(this, "Table", {
      tableName: eventsTableName(env),
      partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "sk", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      timeToLiveAttribute: "expiresAt",
      // Kept on update and delete, but a failed first create removes it, so a retry can reuse the fixed name (the legacy layout would otherwise keep an orphan).
      removalPolicy: RemovalPolicy.RETAIN_ON_UPDATE_OR_DELETE,
      // "*" is this table (a resource policy may not name the table's own ARN: that is a circular reference).
      resourcePolicy: new iam.PolicyDocument({ statements: [new iam.PolicyStatement({
        sid: "OnlyTheCollectorWrites", effect: iam.Effect.DENY, principals: [new iam.AnyPrincipal()], actions: [...EVENTS_TABLE_WRITE_ACTIONS], resources: ["*"],
        conditions: { ArnNotEquals: { "aws:PrincipalArn": collectorRole.roleArn } },
      }), new iam.PolicyStatement({
        // EVENTS-3: the audit page's read. Query only, and only a company's audit facts: not the detail rows (the page shows no values), not usage, not the head. The broker role's own policy is at IAM's size limit (core-engine.ts).
        sid: "BrokerReadsAuditEvents", effect: iam.Effect.ALLOW, principals: [brokerPrincipal], actions: [...EVENTS_BROKER_TABLE_ACTIONS], resources: ["*"],
        conditions: { "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["ORG#org_????????????????????#EVT#AUDIT"] }, Null: { "dynamodb:LeadingKeys": "false" } },
      })] }),
    });
    this.collector.addEnvironment("EVENTS_TABLE_NAME", this.table.tableName);
    const leading = (...keys: string[]) => ({ "ForAllValues:StringLike": { "dynamodb:LeadingKeys": keys } });
    const table = [this.table.tableArn];
    this.collector.addToRolePolicy(new iam.PolicyStatement({ sid: "ReadReceiptsHeadsAndCharges", actions: ["dynamodb:GetItem"], resources: table, conditions: leading("ORG#*#EVT#AUDIT", "ORG#*#EVT#HEAD", "ORG#*#EVT#USAGE#*") }));
    this.collector.addToRolePolicy(new iam.PolicyStatement({ sid: "WriteEventsOnce", actions: ["dynamodb:PutItem"], resources: table, conditions: leading("ORG#*#EVT#AUDIT", "ORG#*#EVT#AUDIT-DETAIL", "ORG#*#EVT#USAGE#*") }));
    this.collector.addToRolePolicy(new iam.PolicyStatement({ sid: "MoveTheHead", actions: ["dynamodb:UpdateItem"], resources: table, conditions: leading("ORG#*#EVT#HEAD") }));
    audit.queue.grantConsumeMessages(this.collector);
    usage.queue.grantConsumeMessages(this.collector);
    this.collector.addEventSource(new eventSources.SqsEventSource(audit.queue, { batchSize: 10, maxConcurrency: 5, reportBatchItemFailures: true }));
    this.collector.addEventSource(new eventSources.SqsEventSource(usage.queue, { batchSize: 50, maxBatchingWindow: Duration.seconds(5), maxConcurrency: 5, reportBatchItemFailures: true }));

    // The relay (in the broker) could not hand an event to its queue: the log line names the queue. Three minutes in a row (the one-minute backstop retries each minute) is an alarm.
    const relayFailed = new logs.MetricFilter(this, "RelayFailedFilter", {
      logGroup: broker.logGroup,
      filterPattern: logs.FilterPattern.all(logs.FilterPattern.stringValue("$.event", "=", "outbox.relay_failed"), logs.FilterPattern.stringValue("$.queue", "=", "events-*")),
      metricNamespace: naming.metricsNamespace, metricName: "EventRelayFailed", metricValue: "1", defaultValue: 0,
    });
    new cloudwatch.Alarm(this, "RelayFailedAlarm", {
      alarmName: naming.alarmName(EVENTS_RELAY_FAILED_ALARM),
      alarmDescription: "The relay could not hand an audit or usage event to its queue for three minutes in a row. The events are kept (they are never set aside) and sent when the cause is fixed; check the broker's log for outbox.relay_failed and the queue's resource policy.",
      metric: relayFailed.metric({ statistic: "Sum", period: Duration.minutes(1) }),
      threshold: 1, evaluationPeriods: 3, datapointsToAlarm: 3, comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD, treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    }).addAlarmAction(props.notifyOperator);

    // EVENTS-3: an admin change ended without its audit event (the broker could not read the install's company). The change itself is done; the trail is short of one entry until it is fixed.
    const skipped = new logs.MetricFilter(this, "AdminChangeEventSkippedFilter", {
      logGroup: broker.logGroup, filterPattern: logs.FilterPattern.stringValue("$.event", "=", "admin_change.event_skipped"),
      metricNamespace: naming.metricsNamespace, metricName: "AdminChangeEventSkipped", metricValue: "1", defaultValue: 0,
    });
    new cloudwatch.Alarm(this, "AdminChangeEventSkippedAlarm", {
      alarmName: naming.alarmName(ADMIN_CHANGE_EVENT_SKIPPED_ALARM),
      alarmDescription: "An admin change ended but its audit event was not written, because the broker could not read the install's company. The change is done; the audit trail lacks its entry. Check the broker's log for admin_change.event_skipped and that the install has a company.",
      metric: skipped.metric({ statistic: "Sum", period: Duration.minutes(5) }),
      threshold: 1, evaluationPeriods: 1, comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD, treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    }).addAlarmAction(props.notifyOperator);
  }
}

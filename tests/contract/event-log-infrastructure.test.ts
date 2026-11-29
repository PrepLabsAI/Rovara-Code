// EVENTS-2: the event log's deployment half, on the synthesised templates. What must hold:
//   1. only the collector can write the events table: its role has Put on the audit, audit-detail and usage partitions, Update on the head partition only and no Delete, no other role of the template has a write on the
//      table, and the table's own policy denies the write actions to every other principal;
//   2. the audit queue is FIFO and the usage queue standard, each with a dead-letter queue that only its own queue may redrive from, a redrive limit and an alarm; "events delayed" and relay-failure alarms exist;
//   3. the broker may send to the two queues and read their attributes, nothing more, on the queues' own policies; the table has a time-to-live, point-in-time recovery, no stream and is kept on delete;
//   4. the legacy (production) install has the same.
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { ControlPlaneStack } from "../../infra/lib/control-plane.js";
import { environmentNaming } from "../../infra/lib/naming.js";
import { eventsAuditDeadLetterName, eventsAuditQueueName, eventsTableName, eventsUsageDeadLetterName, eventsUsageQueueName } from "../../packages/contracts/src/event-log-infra.js";
import { skipLambdaBundling } from "../support/skip-bundling.js";

skipLambdaBundling();

type Resource = { Type: string; DeletionPolicy?: string; Properties: Record<string, unknown> };
type Statement = { Sid?: string; Effect: string; Action: string | string[]; Resource: unknown; Principal?: unknown; Condition?: Record<string, Record<string, unknown>> };
type Json = { Resources: Record<string, Resource> };

const resourcesOf = (json: Json, type: string): Array<[string, Resource]> => Object.entries(json.Resources).filter(([, resource]) => resource.Type === type);
const actionsOf = (statement: Statement): string[] => (Array.isArray(statement.Action) ? statement.Action : [statement.Action]);
const statementsOf = (policy: unknown): Statement[] => ((policy as { Statement: Statement[] }).Statement);

function facts(env: string | undefined) {
  const template = Template.fromStack(new ControlPlaneStack(new App(), `EventLog${env ?? "Legacy"}`, env === undefined ? {} : { naming: environmentNaming(env) }));
  const json = template.toJSON() as Json;
  const name = env ?? "production";
  const [tableId, table] = resourcesOf(json, "AWS::DynamoDB::Table").find(([, resource]) => resource.Properties.TableName === eventsTableName(name))!;
  const queues = new Map(resourcesOf(json, "AWS::SQS::Queue").map(([id, resource]) => [resource.Properties.QueueName as string, { id, ...resource }]));
  const [collectorId, collector] = resourcesOf(json, "AWS::Lambda::Function").find(([id]) => /^EventLogCollector[0-9A-F]{8}$/u.test(id))!;
  const collectorRoleId = ((collector.Properties.Role as { "Fn::GetAtt": [string, string] })["Fn::GetAtt"])[0];
  return { json, name, tableId, table, queues, collectorId, collector, collectorRoleId };
}

describe.each([["named", "staging"], ["legacy", undefined]] as const)("the event log on the %s install", (_label, env) => {
  const f = facts(env);

  it("lets only the collector write the events table", () => {
    const grants = resourcesOf(f.json, "AWS::IAM::Policy").flatMap(([, policy]) => statementsOf(policy.Properties.PolicyDocument).map((statement) => ({ roles: policy.Properties.Roles as Array<{ Ref: string }>, statement })));
    const onTable = grants.filter(({ statement }) => statement.Effect === "Allow" && JSON.stringify(statement.Resource).includes(f.tableId));
    expect(onTable.length).toBeGreaterThan(0);
    for (const { roles } of onTable) expect(roles.map((role) => role.Ref)).toEqual([f.collectorRoleId]);
    const actions = onTable.flatMap(({ statement }) => actionsOf(statement));
    expect(new Set(actions)).toEqual(new Set(["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem"]));
    const keysOf = (action: string) => onTable.filter(({ statement }) => actionsOf(statement).includes(action)).flatMap(({ statement }) => (statement.Condition?.["ForAllValues:StringLike"]?.["dynamodb:LeadingKeys"] ?? []) as string[]);
    expect(keysOf("dynamodb:UpdateItem")).toEqual(["ORG#*#EVT#HEAD"]);
    expect(keysOf("dynamodb:PutItem")).toEqual(["ORG#*#EVT#AUDIT", "ORG#*#EVT#AUDIT-DETAIL", "ORG#*#EVT#USAGE#*"]);
    // No role anywhere in the template has a wildcard on all DynamoDB resources that could write it.
    for (const { statement } of grants) {
      if (statement.Effect === "Allow" && statement.Resource === "*") expect(actionsOf(statement).filter((action) => /^dynamodb:(\*|PutItem|UpdateItem|DeleteItem|BatchWriteItem)$/u.test(action))).toEqual([]);
    }
  });

  it("denies every other principal the write actions, in the table's own policy", () => {
    const [deny, ...others] = statementsOf((f.table.Properties.ResourcePolicy as { PolicyDocument: unknown }).PolicyDocument);
    expect(deny).toMatchObject({ Effect: "Deny", Principal: { AWS: "*" } });
    // The one thing the table's own policy allows besides: the broker's audit read (Query only, one company's audit facts, never the detail rows, usage or the head).
    expect(others).toHaveLength(1);
    expect(others[0]).toMatchObject({ Effect: "Allow", Sid: "BrokerReadsAuditEvents" });
    expect(actionsOf(others[0]!)).toEqual(["dynamodb:Query"]);
    expect(others[0]!.Condition).toEqual({ "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["ORG#org_????????????????????#EVT#AUDIT"] }, Null: { "dynamodb:LeadingKeys": "false" } });
    // Listed literally, so the test cannot agree with a source that dropped one: item writes, the same writes through PartiQL, and deleting the table.
    expect(new Set(actionsOf(deny!))).toEqual(new Set(["dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem", "dynamodb:BatchWriteItem", "dynamodb:PartiQLInsert", "dynamodb:PartiQLUpdate", "dynamodb:PartiQLDelete", "dynamodb:DeleteTable"]));
    expect(JSON.stringify(deny!.Condition)).toContain(f.collectorRoleId);
    expect(Object.keys(deny!.Condition ?? {})).toEqual(["ArnNotEquals"]);
  });

  it("keeps the table: time-to-live, point-in-time recovery, no stream, kept on delete", () => {
    expect(f.table.Properties.TimeToLiveSpecification).toEqual({ AttributeName: "expiresAt", Enabled: true });
    expect(f.table.Properties.PointInTimeRecoverySpecification).toEqual({ PointInTimeRecoveryEnabled: true });
    expect(f.table.Properties.StreamSpecification).toBeUndefined();
    expect(f.table.DeletionPolicy).toMatch(/^Retain/u);
    // Kept on update and delete, but a failed first create removes it (a retry can reuse the fixed name).
    expect(f.table.DeletionPolicy).toBe("RetainExceptOnCreate");
    expect((f.table as { UpdateReplacePolicy?: string }).UpdateReplacePolicy).toBe("Retain");
  });

  it("has a FIFO audit queue and a standard usage queue, each with a dead-letter queue only it may redrive from", () => {
    const pairs = [[eventsAuditQueueName(f.name), eventsAuditDeadLetterName(f.name), true], [eventsUsageQueueName(f.name), eventsUsageDeadLetterName(f.name), false]] as const;
    for (const [queueName, deadName, fifo] of pairs) {
      const queue = f.queues.get(queueName)!;
      const dead = f.queues.get(deadName)!;
      expect(queue.Properties.FifoQueue === true).toBe(fifo);
      expect(dead.Properties.FifoQueue === true).toBe(fifo);
      expect((queue.Properties.RedrivePolicy as { maxReceiveCount: number }).maxReceiveCount).toBe(5);
      // Fourteen days on both: a message the relay handed over is never sent again, so a collector down for days must lose nothing.
      expect(queue.Properties.MessageRetentionPeriod).toBe(14 * 86_400);
      expect(dead.Properties.MessageRetentionPeriod).toBe(14 * 86_400);
      expect(queue.Properties.VisibilityTimeout).toBe(90);
      expect(JSON.stringify((queue.Properties.RedrivePolicy as { deadLetterTargetArn: unknown }).deadLetterTargetArn)).toContain(dead.id);
      expect(dead.Properties.RedriveAllowPolicy).toMatchObject({ redrivePermission: "byQueue" });
    }
  });

  it("lets the broker send to the two queues and read their attributes, and nothing else", () => {
    const broker = resourcesOf(f.json, "AWS::SQS::QueuePolicy");
    const names: Array<[string, string]> = [[eventsAuditQueueName(f.name), eventsAuditDeadLetterName(f.name)], [eventsUsageQueueName(f.name), eventsUsageDeadLetterName(f.name)]];
    for (const [queueName, deadName] of names) {
      const forQueue = (name: string) => broker.filter(([, policy]) => JSON.stringify(policy.Properties.Queues).includes(f.queues.get(name)!.id)).flatMap(([, policy]) => statementsOf(policy.Properties.PolicyDocument)).filter((statement) => statement.Effect === "Allow");
      expect(forQueue(queueName).flatMap(actionsOf).sort()).toEqual(["sqs:GetQueueAttributes", "sqs:SendMessage"]);
      expect(forQueue(deadName).flatMap(actionsOf)).toEqual(["sqs:GetQueueAttributes"]);
    }
  });

  it("alarms on a dead letter, on events waiting too long, and on the relay failing for three minutes", () => {
    const alarms = new Map(resourcesOf(f.json, "AWS::CloudWatch::Alarm").map(([, alarm]) => [alarm.Properties.AlarmName as string, alarm.Properties]));
    const named = (suffix: string) => [...alarms].filter(([name]) => name.endsWith(suffix)).map(([, properties]) => properties);
    for (const suffix of ["EventsAuditDeadLetters", "EventsUsageDeadLetters"]) expect(named(suffix)).toHaveLength(1);
    for (const suffix of ["EventsAuditDelayed", "EventsUsageDelayed"]) expect(named(suffix)[0]).toMatchObject({ Threshold: 900, MetricName: "ApproximateAgeOfOldestMessage" });
    // A skipped audit event of an admin change is a loss from the trail: it has an alarm of its own.
    expect(named("AdminChangeEventSkipped")[0]).toMatchObject({ Threshold: 1, MetricName: "AdminChangeEventSkipped" });
    expect(named("EventsRelayFailed")[0]).toMatchObject({ EvaluationPeriods: 3, DatapointsToAlarm: 3, Threshold: 1, MetricName: "EventRelayFailed" });
    expect(resourcesOf(f.json, "AWS::Logs::MetricFilter").some(([, filter]) => String(filter.Properties.FilterPattern).includes("outbox.relay_failed") && String(filter.Properties.FilterPattern).includes("events-*"))).toBe(true);
  });

  it("feeds the collector from both queues with partial-batch failures", () => {
    const mappings = resourcesOf(f.json, "AWS::Lambda::EventSourceMapping").filter(([, mapping]) => JSON.stringify(mapping.Properties.FunctionName).includes(f.collectorId));
    expect(mappings).toHaveLength(2);
    for (const [, mapping] of mappings) expect(mapping.Properties.FunctionResponseTypes).toEqual(["ReportBatchItemFailures"]);
  });
});

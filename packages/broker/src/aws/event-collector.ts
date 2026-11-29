// EVENTS-2: the event collector Lambda. It reads the audit queue (FIFO, one batch in flight per company) and the usage queue (standard) and stores each event through events/collect.ts; it is the only writer of the events table.
// It answers SQS with the messages that failed (partial batch). On the FIFO queue a failure also fails every later message of the same company in the batch, so the company's order holds; a failed message comes back after the
// visibility timeout and after five receives it is in the dead-letter queue (an alarm), from where a redrive is safe (the collector is idempotent). The log carries names only, never an event.
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDocumentStore } from "@rovara/aws-adapters";
import { requiredEnvironment } from "./lambda.js";
import { collectAudit, collectUsage } from "../events/collect.js";

interface SqsRecord { messageId: string; body: string; eventSourceARN?: string; attributes?: { MessageGroupId?: string } }
export interface CollectorDependencies {
  audit(body: unknown): Promise<unknown>;
  usage(body: unknown): Promise<unknown>;
  /** The audit queue's ARN: a record from it is an audit event, any other is a usage event. */
  auditQueueArn: string;
  log(entry: Record<string, unknown>): void;
}

export function createCollectorHandler(deps: CollectorDependencies) {
  /** Stores one record; false when it failed (logged by name only). */
  const store1 = async (record: SqsRecord, audit: boolean): Promise<boolean> => {
    try {
      const body: unknown = JSON.parse(record.body);
      await (audit ? deps.audit(body) : deps.usage(body));
      return true;
    } catch (error) {
      deps.log({ component: "event-collector", event: "collect.failed", kind: audit ? "audit" : "usage", error: error instanceof Error ? error.name : "unknown" });
      return false;
    }
  };
  return async (event: { Records?: SqsRecord[] }): Promise<{ batchItemFailures: Array<{ itemIdentifier: string }> }> => {
    const failures: Array<{ itemIdentifier: string }> = [];
    const blockedGroups = new Set<string>();
    for (const record of event.Records ?? []) {
      const audit = record.eventSourceARN === deps.auditQueueArn;
      const group = audit ? record.attributes?.MessageGroupId : undefined;
      const stored = group !== undefined && blockedGroups.has(group) ? false : await store1(record, audit);
      if (stored) continue;
      failures.push({ itemIdentifier: record.messageId });
      if (group !== undefined) blockedGroups.add(group);
    }
    return { batchItemFailures: failures };
  };
}

let store: DynamoDocumentStore | undefined;
const eventStore = (): DynamoDocumentStore => (store ??= new DynamoDocumentStore({
  client: new DynamoDBClient({}),
  tableName: requiredEnvironment("EVENTS_TABLE_NAME"),
  ttlAttribute: "expiresAt",
}));

export const handler = createCollectorHandler({
  audit: (body) => collectAudit({ store: eventStore() }, body),
  usage: (body) => collectUsage({ store: eventStore() }, body),
  get auditQueueArn() { return requiredEnvironment("EVENTS_AUDIT_QUEUE_ARN"); },
  log: (entry) => console.log(JSON.stringify(entry)),
});

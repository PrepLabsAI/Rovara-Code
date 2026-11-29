// EVENTS-3: the staged step of an audit event, as a raw DynamoDB `Put` for a write site that builds its own `TransactWriteItems` (the document-store form of the step is `stageAuditEvent`'s). The condition is the step's own,
// written for DynamoDB: the row is new, or it holds the same facts (a retry of a committed event).
import type { TransactItem } from "@agentx/contracts";

export function rawOutboxPut(tableName: string, step: Extract<TransactItem, { kind: "put" }>): { Put: { TableName: string; Item: Record<string, unknown>; ConditionExpression: string; ExpressionAttributeValues: Record<string, unknown> } } {
  const digest = step.item["factsDigest"];
  if (typeof digest !== "string") throw new Error("an audit step carries the digest of its facts");
  return { Put: { TableName: tableName, Item: step.item, ConditionExpression: "attribute_not_exists(pk) OR factsDigest = :facts", ExpressionAttributeValues: { ":facts": digest } } };
}

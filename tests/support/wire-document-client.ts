// The production store speaks DynamoDB's native commands, and `DynamoDBDocumentClient.send` passes them through. Tests keep their rows in the document-form fake (`FakeDynamoDb`); this answers the native
// commands the store sends from it (get, put, query by sort-key prefix, and a transaction of puts, deletes and condition checks) and hands every other command to the fake as it is.
import { GetCommand, PutCommand, QueryCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { GetItemCommand, PutItemCommand, QueryCommand as RawQueryCommand, TransactWriteItemsCommand } from "@aws-sdk/client-dynamodb";
import { fromWire, fromWireItem, toWireItem } from "@rovara/aws-adapters";
import type { StoredDocument } from "@agentx/contracts";
import type { FakeDynamoDb } from "./fake-dynamodb.js";

export function wireDocumentClient(db: FakeDynamoDb): { send: (command: unknown) => Promise<unknown> } {
  return { send: async (command: unknown) => {
    if (command instanceof GetItemCommand) {
      const r = await db.send(new GetCommand({ ...command.input, Key: fromWireItem(command.input.Key!) })) as { Item?: StoredDocument };
      return { ...(r.Item === undefined ? {} : { Item: toWireItem(r.Item) }) };
    }
    if (command instanceof PutItemCommand) return db.send(new PutCommand({ ...command.input, Item: fromWireItem(command.input.Item!) }));
    if (command instanceof RawQueryCommand) {
      const values = command.input.ExpressionAttributeValues!;
      const r = await db.send(new QueryCommand({ TableName: command.input.TableName, ConsistentRead: command.input.ConsistentRead, ScanIndexForward: command.input.ScanIndexForward, Limit: command.input.Limit,
        KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)", ExpressionAttributeValues: { ":pk": fromWire(values[":v0"]!), ":prefix": fromWire(values[":v1"]!) } })) as { Items?: StoredDocument[] };
      return { ...r, Items: r.Items?.map(toWireItem) };
    }
    if (command instanceof TransactWriteItemsCommand) {
      const values = (step: { ExpressionAttributeValues?: Record<string, never> }) => (step.ExpressionAttributeValues === undefined ? {} : { ExpressionAttributeValues: Object.fromEntries(Object.entries(step.ExpressionAttributeValues).map(([key, value]) => [key, fromWire(value)])) });
      const items = (command.input.TransactItems ?? []).map((entry) => {
        if (entry.Put !== undefined) return { Put: { ...entry.Put, Item: fromWireItem(entry.Put.Item!), ...values(entry.Put as never) } };
        if (entry.Delete !== undefined) return { Delete: { ...entry.Delete, Key: fromWireItem(entry.Delete.Key!), ...values(entry.Delete as never) } };
        if (entry.ConditionCheck !== undefined) return { ConditionCheck: { ...entry.ConditionCheck, Key: fromWireItem(entry.ConditionCheck.Key!), ...values(entry.ConditionCheck as never) } };
        throw new Error("the wire test client does not answer this transaction step");
      });
      return db.send(new TransactWriteCommand({ TransactItems: items }));
    }
    return db.send(command as GetCommand);
  } };
}

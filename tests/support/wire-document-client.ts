// The production store speaks DynamoDB's native commands, and `DynamoDBDocumentClient.send` passes them through. Tests keep their rows in the document-form fake (`FakeDynamoDb`); this answers the native
// commands the store sends from it (get, put, query by sort-key prefix) and hands every other command to the fake as it is.
import { GetCommand, PutCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { GetItemCommand, PutItemCommand, QueryCommand as RawQueryCommand } from "@aws-sdk/client-dynamodb";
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
    return db.send(command as GetCommand);
  } };
}

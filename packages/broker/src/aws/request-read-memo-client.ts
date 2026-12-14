// LIST-SPEED 1211: the document client with the request memo in front of it (core/request-read-memo.ts). Which commands are reads of a record the memo keeps, which are other reads, and which are writes (anything not known to be a read) is
// decided here, where the SDK's command classes are known.
import { BatchGetCommand, GetCommand, QueryCommand, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { isMemoizedRecord, isStateTableRecord, memoizingClient, type ClientCommandKind, type CommandSender } from "../core/request-read-memo.js";

/** A strongly consistent read of one record, by its key alone (no projection, no names), is a record the memo may keep; a query, a scan or a batch read is a read; any other command is taken for a write. */
export function classifyDocumentClientCommand(command: unknown): ClientCommandKind {
  if (command instanceof GetCommand) {
    const input = command.input as { TableName?: unknown; Key?: Record<string, unknown>; ConsistentRead?: unknown } & Record<string, unknown>;
    const plain = Object.keys(input).every((name) => name === "TableName" || name === "Key" || name === "ConsistentRead");
    const pk = input.Key?.["pk"];
    const sk = input.Key?.["sk"];
    if (plain && input.ConsistentRead === true && typeof input.TableName === "string" && typeof pk === "string" && typeof sk === "string" && Object.keys(input.Key ?? {}).length === 2 && isMemoizedRecord({ pk, sk })) {
      return { kind: "record", name: `client\u0000${input.TableName}\u0000${pk}\u0000${sk}`, ...(isStateTableRecord({ pk, sk }) ? { shared: { pk, sk } } : {}) };
    }
    return { kind: "read" };
  }
  return command instanceof QueryCommand || command instanceof ScanCommand || command instanceof BatchGetCommand ? { kind: "read" } : { kind: "write" };
}

/** The document client with the request memo in front of its reads of the task record, People list, project grant and workspace record. Outside a request memo it is the client itself, byte for byte. */
export function withRequestMemo<C extends CommandSender>(client: C): C | { send(command: unknown, options?: unknown): Promise<unknown> } {
  // A client that cannot send (a stand-in with no table behind it) has nothing to memoize.
  return typeof (client as Partial<CommandSender> | undefined)?.send !== "function" ? client : memoizingClient(client, classifyDocumentClientCommand);
}

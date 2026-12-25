// LIST-SPEED 1211: the document client with the request memo in front of it (core/request-read-memo.ts). Which commands are reads of a record the memo keeps, which are other reads, and which are writes (anything not known to be a read) is
// decided here, where the SDK's command classes are known.
import { BatchGetCommand, GetCommand, QueryCommand, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { isListingRequest, isMemoizedRecord, isStateTableRecord, memoizingClient, type ClientCommandKind, type CommandSender } from "../core/request-read-memo.js";

/**
 * ONE-PLAN 1225 (A): the stored rows the people check reads again and again while a task LIST judges its rows (the check itself runs for every row and every call; only the rows it reads are kept, for the one list request).
 * Each is listed by partition and sort key; nothing else is. Never the person's company membership (the sign-in table's `COMPANY_MEMBER#`, already kept by `isMemoizedRecord` and read on every check by rule) or any write precondition.
 * Every one of these is asked as a strongly consistent read today; keeping it for one LIST request is sound because (1) a list is read-only: the one write it can make (the first sight of a person: a registry row) empties the memo before
 * and after it, so a row the request has written is always read again; (2) a list is not a snapshot with or without the memo: its rows are checked over a few seconds, so a change that lands in the middle already reaches only the rows
 * read after it, and with the memo it reaches the rows whose data was first read after it (the worst case is one request's length, never another request's); (3) the same kinds of fact (a task's People list, a person's project grant, a person's
 * company membership) are kept for the list by `isMemoizedRecord` already.
 */
const PEOPLE_CHECK_PARTITION = /^ORG#[^#]+#(?:PROJECT#[^#]+|PROJECT_CATALOG|SLACK_WORKSPACES|SLACK_BINDING#[^#]+|MEMBER#[^#]+)$/u;
function isPeopleCheckRecord(pk: string, sk: string): boolean {
  // A task's own registered people: one row by person, one row by sign-in subject.
  if (pk.startsWith("DEVTASK#")) return sk.startsWith("PERSON#") || sk.startsWith("PERSON_SUBJECT#");
  // A project's record and revisions, its company catalogue pointer, and the legacy workspace binding.
  if (/^ORG#[^#]+#PROJECT#[^#]+$/u.test(pk)) return sk === "META" || sk.startsWith("REV#");
  if (/^ORG#[^#]+#PROJECT_CATALOG$/u.test(pk)) return sk.startsWith("PROJECT#");
  return pk.startsWith("SLACK_TEAM#") && sk === "BINDING";
}

/** The name a people-check read is kept under: the command's WHOLE input (table, key or key condition and values, consistency, limit, cursor, order, projection), so a read that differs in any way is another read. */
const peopleCheckName = (kind: string, input: unknown): string => `people\u0000${kind}\u0000${JSON.stringify(input)}`;

type GetInput = { TableName?: unknown; Key?: Record<string, unknown>; ConsistentRead?: unknown } & Record<string, unknown>;

/** The record a plain read of one key (its table and key alone, no projection, no names) asks for, or undefined when the command is anything more than that. */
function plainKey(input: GetInput): readonly [table: string, pk: string, sk: string] | undefined {
  const pk = input.Key?.["pk"];
  const sk = input.Key?.["sk"];
  const plain = Object.keys(input).every((name) => name === "TableName" || name === "Key" || name === "ConsistentRead");
  return plain && typeof input.TableName === "string" && typeof pk === "string" && typeof sk === "string" && Object.keys(input.Key ?? {}).length === 2 ? [input.TableName, pk, sk] : undefined;
}

function classifyGet(input: GetInput): ClientCommandKind {
  const key = plainKey(input);
  if (key === undefined) return { kind: "read" };
  const [table, pk, sk] = key;
  if (input.ConsistentRead === true && isMemoizedRecord({ pk, sk })) {
    return { kind: "record", name: `client\u0000${table}\u0000${pk}\u0000${sk}`, ...(isStateTableRecord({ pk, sk }) ? { shared: { pk, sk } } : {}) };
  }
  // A task LIST only (never a task's page, an action or a sign-in check): a stored row the people check reads (see above), kept under its whole command.
  return isListingRequest() && isPeopleCheckRecord(pk, sk) ? { kind: "record", name: peopleCheckName("get", input) } : { kind: "read" };
}

/** A task LIST only: a list of the stored rows the people check reads (a project's revisions, the company's Slack workspaces and channel bindings, a person's project grants), kept under the whole query. Any other query is a plain read. */
function classifyQuery(input: { TableName?: unknown; ExpressionAttributeValues?: Record<string, unknown> } & Record<string, unknown>): ClientCommandKind {
  const pk = input.ExpressionAttributeValues?.[":pk"];
  return isListingRequest() && typeof input.TableName === "string" && typeof pk === "string" && PEOPLE_CHECK_PARTITION.test(pk) ? { kind: "record", name: peopleCheckName("query", input) } : { kind: "read" };
}

/** A strongly consistent read of one record, by its key alone (no projection, no names), is a record the memo may keep (and in a task list, a row of the people check); a query, a scan or a batch read is a read; any other command is taken for a write. */
export function classifyDocumentClientCommand(command: unknown): ClientCommandKind {
  if (command instanceof GetCommand) return classifyGet(command.input as GetInput);
  if (command instanceof QueryCommand) return classifyQuery(command.input as Parameters<typeof classifyQuery>[0]);
  return command instanceof ScanCommand || command instanceof BatchGetCommand ? { kind: "read" } : { kind: "write" };
}

/** The document client with the request memo in front of its reads of the task record, People list, project grant and workspace record. Outside a request memo it is the client itself, byte for byte. */
export function withRequestMemo<C extends CommandSender>(client: C): C | { send(command: unknown, options?: unknown): Promise<unknown> } {
  // A client that cannot send (a stand-in with no table behind it) has nothing to memoize.
  return typeof (client as Partial<CommandSender> | undefined)?.send !== "function" ? client : memoizingClient(client, classifyDocumentClientCommand);
}

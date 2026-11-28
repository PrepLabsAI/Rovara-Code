// A project registration's identity in the company's own partition: its META row (the incarnation) and the exact snapshot fences the registration transaction carries.
// #1650: there is no other copy of a project to plan (the copy of a registration made without a company, and the operator backfills, are gone).
import { GetCommand, QueryCommand, type TransactWriteCommandInput } from "@aws-sdk/lib-dynamodb";
import { canonicalJson, projectMetaKey, projectRevisionKey } from "@agentx/contracts";
import { planProjectIncarnation } from "../core/project-incarnation.js";

type Row = Record<string, unknown>;
type Write = NonNullable<TransactWriteCommandInput["TransactItems"]>[number];
type State = { documentClient: { send(command: unknown): Promise<unknown> }; tableName: string };
const conflict = () => new Error("core project conflict");
const equal = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
async function get(deps: State, key: { pk: string; sk: string }): Promise<Row | undefined> {
  const response = await deps.documentClient.send(new GetCommand({ TableName: deps.tableName, Key: key, ConsistentRead: true })) as { Item?: Row };
  return response.Item;
}
// Exact snapshot fences include every field read, including absence of ownership. No blind replacement.
export function coreProjectSnapshotFence(value: object | undefined) {
  const row = value as Row | undefined;
  if (row === undefined) return { ConditionExpression: "attribute_not_exists(pk)" };
  const fields = Object.keys(row).filter(k => k !== "pk" && k !== "sk").sort();
  const names: Record<string, string> = {}, values: Record<string, unknown> = {};
  const expressions = fields.map((key, index) => { names[`#f${index}`] = key; values[`:v${index}`] = row[key]; return `#f${index} = :v${index}`; });
  for (const [index, field] of ["companyId", "orgId", "project", "incarnationRevision", "status", "setupCheck", "lifecycleRevision", "indexExpiresAt", "expiresAt"].entries()) {
    if (row[field] === undefined) { names[`#absent${index}`] = field; expressions.push(`attribute_not_exists(#absent${index})`); }
  }
  return { ConditionExpression: ["attribute_exists(pk)", ...expressions].join(" AND "), ...(Object.keys(names).length ? { ExpressionAttributeNames: names } : {}), ...(fields.length ? { ExpressionAttributeValues: values } : {}) };
}
/** Shared with native registration: the META write/check joins the caller's registration transaction. */
export async function planCanonicalProjectIdentity(deps: State, companyId: string, project: string, hasContent: boolean): Promise<{ revision: number; writes: Write[] }> {
  const key = projectMetaKey(companyId, project), previous = await get(deps, key);
  const history = await deps.documentClient.send(new QueryCommand({ TableName: deps.tableName, KeyConditionExpression: "pk = :pk AND begins_with(sk, :rev)", ExpressionAttributeValues: { ":pk": projectRevisionKey(companyId, project, 1).pk, ":rev": "REV#" }, ConsistentRead: true, Limit: 1 })) as { Items?: Row[] };
  let next: Row;
  try { next = planProjectIncarnation(companyId, project, previous, hasContent || (history.Items?.length ?? 0) > 0); } catch { throw conflict(); }
  return { revision: next["incarnationRevision"] as number, writes: [equal(previous ?? null, next)
    ? { ConditionCheck: { TableName: deps.tableName, Key: key, ...coreProjectSnapshotFence(previous) } }
    : { Put: { TableName: deps.tableName, Item: next, ...coreProjectSnapshotFence(previous) } }] };
}

// Revision authority reads deliberately exclude lifecycle META: the dispatcher has a bounded read budget.
// Registration/settlement still compare the retained incarnation transactionally; lifecycle callers use company-layout.ts.
import { GetCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { PROJECT_REVISION_SK_PREFIX, ProjectRevisionUnreadableError, orgProjectCatalogKey, projectPk, projectRevisionKey, readStoredProject, type OrgId } from "@agentx/contracts";
import { ownPartitionRow } from "./company-check.js";

type Client = { send(command: unknown): Promise<unknown> };
type Key = { pk: string; sk: string };

/**
 * Company catalogue pointer, else the newest non-candidate revision; every read stays on this company's keys. The revision the catalogue names is THE revision: when it is missing or does not read it is refused
 * (`ProjectRevisionUnreadableError`), never replaced by the newest older row (arch rule 9). A row that is not this company's (another company's, or another partition) is absent.
 * Without a pointer the newest non-candidate row is the project's latest by definition; one that does not read is refused the same way.
 */
export async function readNamedCompanyRevisionRow(client: Client, tableName: string, company: OrgId, project: string): Promise<Record<string, unknown> | undefined> {
  const get = async (key: Key) => (await client.send(new GetCommand({ TableName: tableName, Key: key, ConsistentRead: true })) as { Item?: Record<string, unknown> } | undefined)?.Item;
  const pointer = catalogRevisionPointer(await get(orgProjectCatalogKey(company, project)), company, project);
  if (pointer !== undefined) return pointedRevisionRow(await get(projectRevisionKey(company, project, pointer)), company, project);
  return newestRevisionRow(client, tableName, company, project);
}

/** The revision a company's catalogue row names for a project: a positive safe integer on this company's own catalogue key, else undefined (no pointer: the newest non-candidate row decides). */
export function catalogRevisionPointer(catalog: Record<string, unknown> | undefined, company: OrgId, project: string): number | undefined {
  const catalogKey = orgProjectCatalogKey(company, project);
  const pointer = catalog?.latestRevision;
  return catalog !== undefined && catalog.pk === catalogKey.pk && catalog.sk === catalogKey.sk && typeof pointer === "number" && Number.isSafeInteger(pointer) && pointer > 0 ? pointer : undefined;
}

const ownRow = (row: Record<string, unknown> | undefined, company: OrgId, project: string): row is Record<string, unknown> => row !== undefined && row.pk === projectPk(company, project) && ownPartitionRow(row, company);
const readableRow = (row: Record<string, unknown>) => readStoredProject(row.definition).success && typeof (row.definition as { revision?: unknown }).revision === "number";

/** The revision row the catalogue names, as read: missing or unreadable is refused (arch rule 9), another company's or partition's is absent. */
export function pointedRevisionRow(named: Record<string, unknown> | undefined, company: OrgId, project: string): Record<string, unknown> | undefined {
  if (named === undefined) throw new ProjectRevisionUnreadableError();
  if (!ownRow(named, company, project)) return undefined;
  if (!readableRow(named)) throw new ProjectRevisionUnreadableError();
  return named;
}

/** No catalogue pointer: the newest non-candidate revision row (one query of the project's own partition); one that does not read is refused. */
export async function newestRevisionRow(client: Client, tableName: string, company: OrgId, project: string): Promise<Record<string, unknown> | undefined> {
  const response = await client.send(new QueryCommand({
    TableName: tableName, KeyConditionExpression: "pk = :pk AND begins_with(sk, :rev)",
    ExpressionAttributeValues: { ":pk": projectPk(company, project), ":rev": PROJECT_REVISION_SK_PREFIX }, ScanIndexForward: false, Limit: 20, ConsistentRead: true,
  })) as { Items?: Array<Record<string, unknown>> } | undefined;
  const newest = (response?.Items ?? []).find((item) => item.candidate !== true);
  if (!ownRow(newest, company, project)) return undefined;
  if (!readableRow(newest)) throw new ProjectRevisionUnreadableError();
  return newest;
}

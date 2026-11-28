// #1659: the copy of a project registration made without a company into the core's own rows, which the broker's registration still makes on that path (aws/broker.ts). The
// operator backfills that used to live here are gone; these go too when registration without a company does (#1650).
import { GetCommand, QueryCommand, type TransactWriteCommandInput } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { canonicalJson, IMPLICIT_COMPANY_ID, OrgIdSchema, StoredProjectDefinitionSchema, orgProjectCatalogKey, orgSettingsKey, projectMetaKey, projectRevisionKey } from "@agentx/contracts";
import { planProjectIncarnation } from "../core/project-incarnation.js";
import { projectKey } from "./project-records.js";

type Row = Record<string, unknown>;
type Write = NonNullable<TransactWriteCommandInput["TransactItems"]>[number];
type State = { documentClient: { send(command: unknown): Promise<unknown> }; tableName: string };
const nameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/);
const revisionSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const conflict = () => new Error("core project conflict");
const equal = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const owned = (row: Row, company: string) => row["companyId"] === undefined || row["companyId"] === company;
async function get(deps: State, key: { pk: string; sk: string }, tableName = deps.tableName): Promise<Row | undefined> {
  const response = await deps.documentClient.send(new GetCommand({ TableName: tableName, Key: key, ConsistentRead: true })) as { Item?: Row };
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
function sourceDefinition(source: Row) {
  const parsed = StoredProjectDefinitionSchema.safeParse(source["definition"]);
  if (!parsed.success || source["entityType"] !== "PROJECT" || !nameSchema.safeParse(parsed.data.name).success || !revisionSchema.safeParse(parsed.data.revision).success) throw conflict();
  const key = projectKey(parsed.data.name, parsed.data.revision);
  if (source["pk"] !== key.pk || source["sk"] !== key.sk) throw conflict();
  return parsed.data;
}
function matchingRevision(row: Row, source: Row, company: string) {
  const content = (value: Row) => Object.fromEntries(Object.entries(value).filter(([key]) => !["pk", "sk", "companyId", "backfillRunId"].includes(key)));
  return row["entityType"] === "PROJECT" && owned(row, company) && equal(content(row), content(source));
}
/** Before catalog verification, an unattributed registration still retains its canonical identity. */
async function planUnattributedProjectIdentity(deps: State, source: Row): Promise<Awaited<ReturnType<typeof planCoreProjectWrites>> | undefined> {
  const flag = await get(deps, orgSettingsKey(IMPLICIT_COMPANY_ID, "PROJECT_CATALOG_INDEX"));
  if (flag === undefined) {
    const definition = sourceDefinition(source);
    const legacy = await deps.documentClient.send(new QueryCommand({ TableName: deps.tableName, KeyConditionExpression: "pk = :pk AND begins_with(sk, :rev)", ExpressionAttributeValues: { ":pk": projectKey(definition.name, 1).pk, ":rev": "REV#" }, ConsistentRead: true, Limit: 1 })) as { Items?: Row[] };
    const identity = await planCanonicalProjectIdentity(deps, IMPLICIT_COMPANY_ID, definition.name, (legacy.Items?.length ?? 0) > 0);
    return { status: "unknown_company", writes: identity.writes, incarnationRevision: identity.revision };
  }
  if (!z.object({ verifiedAt: z.iso.datetime(), count: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), runId: z.string().min(1).max(100) }).safeParse(flag).success) throw conflict();
  return undefined;
}

/** The broker appends these writes to its legacy transaction. Backfill supplies the explicit operator company.
 * Forward writes follow D1 when the legacy source has no explicit company. */
export async function planCoreProjectWrites(deps: State, value: unknown, mappedCompany?: string, backfillRunId?: string): Promise<{ status: "ready" | "existing" | "unknown_company"; writes: Write[]; incarnationRevision: number }> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw conflict();
  const source = value as Row;
  // Forward registration keeps the pre-catalog behavior until the implicit
  // company's catalog has been verified. Operator backfill supplies a mapping
  // and continues to use D1 attribution without consulting this rollout flag.
  if (mappedCompany === undefined && source["companyId"] === undefined) {
    const identity = await planUnattributedProjectIdentity(deps, source);
    if (identity !== undefined) return identity;
  }
  // D1: legacy projects without an explicit company belong to the implicit company.
  const companyValue = mappedCompany === undefined ? source["companyId"] ?? IMPLICIT_COMPANY_ID : mappedCompany;
  const parsedCompany = OrgIdSchema.safeParse(companyValue);
  if (!parsedCompany.success || !owned(source, parsedCompany.data)) throw conflict();
  const company = parsedCompany.data, definition = sourceDefinition(source);
  const revisionKey = projectRevisionKey(company, definition.name, definition.revision);
  const catalogKey = orgProjectCatalogKey(company, definition.name);
  const existing = await get(deps, revisionKey), catalog = await get(deps, catalogKey);
  if (existing !== undefined && !matchingRevision(existing, source, company)) throw conflict();
  if (catalog !== undefined && (catalog["entityType"] !== "PROJECT_CATALOG" || !owned(catalog, company)
    || (catalog["name"] !== undefined && catalog["name"] !== definition.name) || !revisionSchema.safeParse(catalog["latestRevision"]).success)) throw conflict();
  const latest = catalog?.["latestRevision"] as number | undefined;
  const historyChecks: Write[] = [];
  // An existing catalog must be justified by matching legacy + own-company content, never a foreign lookup.
  if (latest !== undefined && latest !== definition.revision) {
    const oldSource = await get(deps, projectKey(definition.name, latest));
    const oldCore = await get(deps, projectRevisionKey(company, definition.name, latest));
    if (oldSource === undefined || oldCore === undefined || !owned(oldSource, company) || !matchingRevision(oldCore, oldSource, company)) throw conflict();
    const validated = sourceDefinition(oldSource);
    if (validated.name !== definition.name || validated.revision !== latest) throw conflict();
    historyChecks.push(
      { ConditionCheck: { TableName: deps.tableName, Key: projectKey(definition.name, latest), ...coreProjectSnapshotFence(oldSource) } },
      { ConditionCheck: { TableName: deps.tableName, Key: projectRevisionKey(company, definition.name, latest), ...coreProjectSnapshotFence(oldCore) } },
    );
  }
  const identity = await planCanonicalProjectIdentity(deps, company, definition.name, existing !== undefined || catalog !== undefined);
  const writes: Write[] = [...historyChecks, ...identity.writes];
  if (existing === undefined) writes.push({ Put: { TableName: deps.tableName, Item: { ...source, ...revisionKey, companyId: company, ...(backfillRunId === undefined ? {} : { backfillRunId }) }, ...coreProjectSnapshotFence(undefined) } });
  else writes.push({ ConditionCheck: { TableName: deps.tableName, Key: revisionKey, ...coreProjectSnapshotFence(existing) } });
  if (latest === undefined || latest < definition.revision) {
    writes.push({ Put: { TableName: deps.tableName, Item: { ...Object.fromEntries(Object.entries(catalog ?? {}).filter(([key]) => key !== "backfillRunId")), ...catalogKey, ...(backfillRunId !== undefined && (catalog === undefined || catalog["backfillRunId"] === backfillRunId) ? { backfillRunId } : {}), entityType: "PROJECT_CATALOG", companyId: company, name: definition.name, incarnationRevision: identity.revision, latestRevision: definition.revision }, ...coreProjectSnapshotFence(catalog) } });
  } else writes.push({ ConditionCheck: { TableName: deps.tableName, Key: catalogKey, ...coreProjectSnapshotFence(catalog) } });
  return { status: existing !== undefined && latest !== undefined && latest >= definition.revision ? "existing" : "ready", writes, incarnationRevision: identity.revision };
}
/** Shared with native registration: the META write/check joins the caller's registration transaction. */
export async function planCanonicalProjectIdentity(deps: State, companyId: string, project: string, hasContent: boolean): Promise<{ revision: number; writes: Write[] }> {
  const key = projectMetaKey(companyId, project), previous = await get(deps, key);
  const history = await deps.documentClient.send(new QueryCommand({ TableName: deps.tableName, KeyConditionExpression: "pk = :pk AND begins_with(sk, :rev)", ExpressionAttributeValues: { ":pk": projectRevisionKey(companyId, project, 1).pk, ":rev": "REV#" }, ConsistentRead: true, Limit: 1 })) as { Items?: Row[] };
  const authoritativeCatalog = companyId === IMPLICIT_COMPANY_ID ? await get(deps, { pk: "PROJECT_CATALOG", sk: `PROJECT#${project}` }) : undefined;
  let next: Row;
  try { next = planProjectIncarnation(companyId, project, previous, hasContent || (history.Items?.length ?? 0) > 0 || authoritativeCatalog?.["incarnationRevision"] !== undefined); } catch { throw conflict(); }
  return { revision: next["incarnationRevision"] as number, writes: [equal(previous ?? null, next)
    ? { ConditionCheck: { TableName: deps.tableName, Key: key, ...coreProjectSnapshotFence(previous) } }
    : { Put: { TableName: deps.tableName, Item: next, ...coreProjectSnapshotFence(previous) } }] };
}
/** Fence the legacy ownership evidence in the same transaction, without duplicating a history check. */
export function guardCoreProjectSource(deps: State, source: unknown, writes: Write[]): Write[] {
  if (writes.length === 0) return writes;
  if (source === null || typeof source !== "object" || Array.isArray(source)) throw conflict();
  const row = source as Row, definition = sourceDefinition(row), key = projectKey(definition.name, definition.revision);
  if (writes.some(write => write.ConditionCheck?.Key?.["pk"] === key.pk && write.ConditionCheck.Key["sk"] === key.sk)) return writes;
  return [...writes, { ConditionCheck: { TableName: deps.tableName, Key: key, ...coreProjectSnapshotFence(row) } }];
}

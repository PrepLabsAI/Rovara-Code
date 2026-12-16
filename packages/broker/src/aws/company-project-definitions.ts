// E2E-C alarm 1: many projects' latest revisions and task policies for ONE named company in a fixed, small number of reads. The access check (POST /v1/dev/access) lists
// every project a person may use; it used to read META, catalogue, revision and META again per project (4 commands each, twice over for an administrator), so a
// company owner with about 62 projects went past the per-request read budget (company-check.ts) and lost the whole web app.
//
// The decisions are exactly the per-project readers' (company-layout.ts namedCompanyLatestRevisionRow + namedCompanyProjectArchived, company-revision-row.ts):
// the same rows are read, each once, in batches of up to 100 keys, and the same pure rules decide. Only a project with no catalogue pointer (a legacy row) still
// needs its own query, as before.
import { BatchGetCommand } from "@aws-sdk/lib-dynamodb";
import { agentXError, orgProjectCatalogKey, projectMetaKey, projectRevisionKey, type OrgId } from "@agentx/contracts";
import { projectMetaArchived } from "./company-layout.js";
import { catalogRevisionPointer, newestRevisionRow, pointedRevisionRow } from "./company-revision-row.js";
import { isProjectUnreadable } from "../core/project-left-out.js";
import { MEMBERSHIP_READ_FAILED_WORDS } from "../core/membership-read.js";

type Client = { send(command: unknown): Promise<unknown> };
type Key = { pk: string; sk: string };
type Row = Record<string, unknown>;

/** DynamoDB's own limit on keys in one BatchGetItem. */
export const BATCH_GET_KEYS = 100;
/** Rounds for keys DynamoDB hands back unprocessed (throttling, the 16 MB page): after these the read failed, as one failed GetItem did. */
const UNPROCESSED_ROUNDS = 4;
/** The wait before asking again for unprocessed keys, doubled each round (25, 50, 100 ms), as AWS advises for BatchGetItem: asking again at once mostly meets the same throttling. */
const UNPROCESSED_BACKOFF_MS = 25;
/** Projects with no catalogue pointer read their newest revision with one query each, at most this many at once (as before). */
const QUERIES_AT_ONCE = 8;

const keyId = (key: Key) => `${key.pk}\u0000${key.sk}`;

type Revision = Row | undefined | "unreadable";

/** One batch of at most BATCH_GET_KEYS keys into `found`; keys handed back unprocessed are asked again, after a short wait, UNPROCESSED_ROUNDS times in all, then the read failed. */
async function readOneBatch(client: Client, tableName: string, batch: Key[], found: Map<string, Row>): Promise<void> {
  let pending = batch;
  for (let round = 0; pending.length > 0; round += 1) {
    if (round === UNPROCESSED_ROUNDS) throw agentXError("RUNTIME_UNAVAILABLE", MEMBERSHIP_READ_FAILED_WORDS);
    if (round > 0) await new Promise((resolve) => setTimeout(resolve, UNPROCESSED_BACKOFF_MS * 2 ** (round - 1)));
    const response = await client.send(new BatchGetCommand({ RequestItems: { [tableName]: { Keys: pending, ConsistentRead: true } } })) as
      { Responses?: Record<string, Row[] | undefined>; UnprocessedKeys?: Record<string, { Keys?: Key[] } | undefined> } | undefined;
    const asked = new Set(pending.map(keyId));
    for (const row of response?.Responses?.[tableName] ?? []) {
      if (typeof row.pk === "string" && typeof row.sk === "string" && asked.has(keyId(row as Key))) found.set(keyId(row as Key), row);
    }
    pending = (response?.UnprocessedKeys?.[tableName]?.Keys ?? []).filter((key) => asked.has(keyId(key)));
  }
}

/**
 * Strongly consistent reads of many keys, each key read once (DynamoDB refuses a batch that names one key twice), in batches of BATCH_GET_KEYS. A key with no item is absent
 * from the map. A row is matched to its key by its own pk and sk, never by its place in the answer.
 */
export async function batchGetRows(client: Client, tableName: string, keys: readonly Key[]): Promise<Map<string, Row>> {
  const unique = [...new Map(keys.map((key) => [keyId(key), key])).values()];
  const found = new Map<string, Row>();
  for (let start = 0; start < unique.length; start += BATCH_GET_KEYS) await readOneBatch(client, tableName, unique.slice(start, start + BATCH_GET_KEYS), found);
  return found;
}

/** No catalogue pointer: the newest non-candidate revision, one query per such project, QUERIES_AT_ONCE at a time (a legacy layout; registration writes the pointer). */
async function newestRevisionRows(client: Client, tableName: string, company: OrgId, unpointed: readonly string[]): Promise<Map<string, Revision>> {
  const newest = new Map<string, Revision>();
  for (let start = 0; start < unpointed.length; start += QUERIES_AT_ONCE) {
    const slice = unpointed.slice(start, start + QUERIES_AT_ONCE);
    const rows = await Promise.all(slice.map((name) => newestRevisionRow(client, tableName, company, name).catch((error: unknown) => { if (!isProjectUnreadable(error)) throw error; return "unreadable" as const; })));
    slice.forEach((name, index) => newest.set(name, rows[index]));
  }
  return newest;
}

/** A live project's latest revision row: the one its catalogue pointer names (read in the batch), else the newest one queried; "unreadable" when arch rule 9 refuses it. */
function latestRevision(company: OrgId, name: string, pointer: number | undefined, revisions: Map<string, Row>, newest: Map<string, Revision>): Revision {
  if (pointer === undefined) return newest.get(name);
  try { return pointedRevisionRow(revisions.get(keyId(projectRevisionKey(company, name, pointer))), company, name); }
  catch (error) { if (!isProjectUnreadable(error)) throw error; return "unreadable"; }
}

/**
 * Each named project's latest revision number and task policy, for one named company, as namedCompanyDefinition gives them one by one: a deleted project, or one with no
 * readable latest revision of this company's, is left out; an archived one (or a META row naming another company) has a stored null policy (tasks off, fail closed).
 * A project whose current revision cannot be read (arch rule 9) is left out and reported to `leftOut`, never read from an older revision; any other failed read fails the call.
 */
export async function readNamedCompanyDefinitions(
  client: Client,
  tableName: string,
  company: OrgId,
  projects: readonly string[],
  leftOut: (project: string) => void,
): Promise<Map<string, { revision: number; developerTasks?: unknown }>> {
  const names = [...new Set(projects)];
  const result = new Map<string, { revision: number; developerTasks?: unknown }>();
  if (names.length === 0) return result;
  // 1. Every META row, once: it decides both "deleted" (namedCompanyLatestRevisionRow) and "archived" (namedCompanyProjectArchived).
  const metas = await batchGetRows(client, tableName, names.map((name) => projectMetaKey(company, name)));
  const meta = (name: string) => metas.get(keyId(projectMetaKey(company, name)));
  const live = names.filter((name) => meta(name)?.status !== "deleted");
  // 2. The catalogue rows of the projects that are not deleted, then 3. the revisions they point at.
  const catalogs = await batchGetRows(client, tableName, live.map((name) => orgProjectCatalogKey(company, name)));
  const pointers = new Map(live.map((name) => [name, catalogRevisionPointer(catalogs.get(keyId(orgProjectCatalogKey(company, name))), company, name)] as const));
  const pointed = live.filter((name) => pointers.get(name) !== undefined);
  const revisions = await batchGetRows(client, tableName, pointed.map((name) => projectRevisionKey(company, name, pointers.get(name)!)));
  const newest = await newestRevisionRows(client, tableName, company, live.filter((name) => pointers.get(name) === undefined));
  for (const name of live) {
    const row = latestRevision(company, name, pointers.get(name), revisions, newest);
    if (row === "unreadable") { leftOut(name); continue; }
    if (row === undefined) continue;
    const definition = row.definition as { revision: number; developerTasks?: unknown };
    result.set(name, { revision: definition.revision, developerTasks: projectMetaArchived(meta(name), company) ? null : definition.developerTasks });
  }
  return result;
}

// The "waiting on you" index: one pointer row per person and task, written in the SAME transaction as the change that makes a task wait on a decision and removed in the transaction that ends the wait.
//
// Why it exists: `GET /v1/app/decisions` used to find a person's pending decisions by paging up to 500 of their tasks and judging each (a task read, a grant, an owner check, a document load): thousands of reads
// and several seconds a call. The index lets that listing read only the tasks that wait. It is a NOMINATOR, never a judge: the listing runs the same live card judgement on every nominated task, so a row proves
// nothing and shows nothing by itself, and a stale row costs one read and is then removed (`dropWaitingRow`). A decision that opens while the row is missing is found by the scheduled reconcile
// (`core-host/decisions-reconcile.ts`), which logs the miss and writes the row.
//
// The row: `ORG#<company>#WAITING_ON_YOU#<person>` / `TASK#<taskId>`. Company-scoped (the same person in two companies has two partitions), ids and the workflow revision only (never a title, a project,
// a plan or a name), so there is nothing here to leak and nothing for a person erase to rewrite beyond deleting the partition (`eraseWaitingRows`).
import { INDEX_EXPIRY_ATTRIBUTE, OrgIdSchema, agentXError, change, companyScoped, when, type DocumentKey, type DocumentStore, type StoredDocument, type TransactItem, type WorkflowSnapshot } from "@agentx/contracts";

export const WAITING_ENTITY = "WAITING_ON_YOU";
/** Most rows one listing judges for one person: the NEWEST by the row's write time (`at`), so a person with more waiting tasks than this never loses their latest cards; the log says the listing was cut. */
export const WAITING_ROWS_MAX = 500;
/** Most rows one listing reads to find the newest (two pages: a row is a few ids, so this is two small reads). Past this the newest are those of the rows read, and the log says so. */
export const WAITING_ROWS_SCAN_MAX = 2_000;
const WAITING_PAGE = 1_000;
/** Most rows one transition writes (the task's own person and its co-owners). The transaction's 100 items are never the reason a step fails: past this the reconcile writes the rest. */
export const WAITING_OWNERS_MAX = 10;
/** A row lives this long after its last write, by the store's expiry, so a row nobody removes (an erased task) leaves on its own. A waiting task is written again by every transition, and the reconcile renews the expiry of a row it confirms. */
const WAITING_RETENTION_DAYS = 400;
const WAITING_RETENTION_S = WAITING_RETENTION_DAYS * 86_400;
/** The reconcile renews a confirmed row's expiry once less than this is left (so a long wait is never ended by the expiry, and a confirmed row is not rewritten every cycle). */
const WAITING_RENEW_BELOW_S = 200 * 86_400;

const PERSON_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const TASK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const ROW_SK = /^TASK#([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/u;

const invalidRow = () => agentXError("CONFIG_INVALID", "the waiting-on-you row is not valid");

/** Why a task is in a person's list: a document waits for the owner (`document`), or the workflow is blocked and the owner may be asked to keep going or the failure is observed (`blocked`). */
export type WaitingKind = "document" | "blocked";

/**
 * Whether the workflow of an open task is in a state that can put a card in front of its owner: it waits at the plan review (a requirements, design or coding plan document), or it is blocked (the "Keep going?"
 * card and the known-failing observation). The same two states `mayDrawCard` of the deployed card listing judges; the listing still judges the task itself, so this may only be wider than the cards, never narrower.
 */
export function nominatesDecision(task: { closedAt?: unknown; workflow?: Pick<WorkflowSnapshot, "stage" | "state"> | undefined }): WaitingKind | undefined {
  if (task.closedAt !== undefined && task.closedAt !== null) return undefined;
  const workflow = task.workflow;
  if (workflow === undefined || workflow === null) return undefined;
  if (workflow.state === "BLOCKED") return "blocked";
  return workflow.stage === "PLAN_REVIEW" && workflow.state === "WAITING" ? "document" : undefined;
}

/** One company's waiting rows of one person. */
export function waitingPartition(companyId: string, personId: string): string {
  if (!OrgIdSchema.safeParse(companyId).success || typeof personId !== "string" || !PERSON_ID.test(personId)) throw invalidRow();
  return companyScoped(companyId, `WAITING_ON_YOU#${personId}`);
}

/** The partition, or undefined for a company or person that can never name one (nothing is stored there). */
function partitionOf(companyId: string, personId: string): string | undefined {
  try { return waitingPartition(companyId, personId); } catch { return undefined; }
}

export interface WaitingRowRef { companyId: string; personId: string; taskId: string }

export function waitingRowKey(ref: WaitingRowRef): DocumentKey {
  if (typeof ref.taskId !== "string" || !TASK_ID.test(ref.taskId)) throw invalidRow();
  return { pk: waitingPartition(ref.companyId, ref.personId), sk: `TASK#${ref.taskId}` };
}

export interface WaitingRowInput extends WaitingRowRef {
  /** The workflow revision the row was written at: a removal that read an older row never removes a newer one. */
  revision: number;
  kind: WaitingKind;
  /** When this write happened (ISO) and its clock in ms (for the row's expiry). */
  at: string;
  nowMs: number;
}

/** The row as a transaction step. A plain put: the same person and task again replaces the row (a re-plan moves the revision), so a person never has two rows for one task. */
export function waitingRowPut(input: WaitingRowInput): Extract<TransactItem, { kind: "put" }> {
  if (!Number.isSafeInteger(input.revision) || input.revision < 0 || (input.kind !== "document" && input.kind !== "blocked")) throw invalidRow();
  return {
    kind: "put",
    item: {
      ...waitingRowKey(input), entityType: WAITING_ENTITY, companyId: input.companyId, personId: input.personId, taskId: input.taskId, revision: input.revision, kind: input.kind, at: input.at,
      [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(input.nowMs / 1000) + WAITING_RETENTION_S,
    },
  };
}

/** The row's removal as a transaction step (removing a row that is not there is a no-op). */
export function waitingRowDelete(ref: WaitingRowRef): Extract<TransactItem, { kind: "delete" }> {
  return { kind: "delete", key: waitingRowKey(ref) };
}

/** A row read back: only a row of this company, for this person, that names a real task id and kind. Anything else is skipped, never guessed. `at` is the write's own time, when the row has one. */
export interface WaitingRow extends WaitingRowRef { revision: number; kind: WaitingKind; at?: string; /** The store's expiry (epoch seconds), when the row has one. */ expiresAt?: number }

/** A stored row read back as a `WaitingRow` of this company and person, or undefined (see `WaitingRow`). */
export function waitingRowOf(item: StoredDocument, companyId: string, personId: string): WaitingRow | undefined {
  return rowOf(item, companyId, personId);
}

function rowOf(item: StoredDocument, companyId: string, personId: string): WaitingRow | undefined {
  const match = typeof item.sk === "string" ? ROW_SK.exec(item.sk) : null;
  if (match === null || item["entityType"] !== WAITING_ENTITY || item["companyId"] !== companyId || item["personId"] !== personId || item["taskId"] !== match[1]) return undefined;
  const revision = item["revision"], kind = item["kind"];
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || (kind !== "document" && kind !== "blocked")) return undefined;
  const at = item["at"], expiresAt = item[INDEX_EXPIRY_ATTRIBUTE];
  return { companyId, personId, taskId: match[1]!, revision, kind, ...(typeof at === "string" ? { at } : {}), ...(typeof expiresAt === "number" ? { expiresAt } : {}) };
}

/** Newest first by the row's write time (a row with none last), then by task id, so the same rows always come in the same order. */
const newestFirst = (a: WaitingRow, b: WaitingRow): number => (b.at ?? "").localeCompare(a.at ?? "") || a.taskId.localeCompare(b.taskId);

/**
 * The tasks a person is nominated as waiting on, in this company: the newest `limit` rows by their write time (the row of a task that started waiting last comes first), from at most `WAITING_ROWS_SCAN_MAX` rows read in pages.
 * `cut` says some rows were left out. The company and the person come from the caller (the flow's own company and the signed-in person), never from a row.
 */
export async function listWaitingRows(store: Pick<DocumentStore, "query">, companyId: string, personId: string, limit: number = WAITING_ROWS_MAX): Promise<{ rows: WaitingRow[]; cut: boolean }> {
  const partition = partitionOf(companyId, personId);
  if (partition === undefined) return { rows: [], cut: false };
  const rows: WaitingRow[] = [];
  let cursor: string | undefined, read = 0;
  do {
    const page = await store.query({ pk: partition, sk: { op: "beginsWith", prefix: "TASK#" }, limit: Math.min(WAITING_PAGE, WAITING_ROWS_SCAN_MAX - read), ...(cursor === undefined ? {} : { cursor }) });
    read += page.items.length;
    for (const item of page.items) {
      const row = rowOf(item, companyId, personId);
      if (row !== undefined) rows.push(row);
    }
    cursor = page.cursor;
  } while (cursor !== undefined && read < WAITING_ROWS_SCAN_MAX);
  rows.sort(newestFirst);
  return { rows: rows.slice(0, limit), cut: rows.length > limit || cursor !== undefined };
}

/**
 * Renews the expiry of a row the reconcile confirmed (its task still waits on the person), only while it is still the row that was read and only once less than `WAITING_RENEW_BELOW_S` is left: a task that waits longer than the
 * retention never loses its row to the expiry. Nothing else of the row changes (its write time keeps its place in the listing).
 */
export async function renewWaitingRow(store: Pick<DocumentStore, "update">, row: WaitingRow, nowMs: number): Promise<boolean> {
  const nowS = Math.floor(nowMs / 1000);
  if (row.expiresAt !== undefined && row.expiresAt - nowS >= WAITING_RENEW_BELOW_S) return false;
  const result = await store.update({ key: waitingRowKey(row), ops: [change.set(INDEX_EXPIRY_ATTRIBUTE, nowS + WAITING_RETENTION_S)], condition: sameRow(row) });
  return result.applied;
}

/** The condition that a stored row is still the one read: its revision and its write time (see `dropWaitingRow`). */
function sameRow(row: WaitingRow) {
  return row.at === undefined ? when.and(when.eq("revision", row.revision), when.notExists("at")) : when.and(when.eq("revision", row.revision), when.eq("at", row.at));
}

/**
 * Removes a row that the live judgement found stale, only if it is still the row that was read (a newer write by a transition or the reconcile is never undone). The revision alone is not enough: a People change (a person made an
 * owner again) and the reconcile write the row again AT THE SAME workflow revision, so the write's own time is held too.
 */
export async function dropWaitingRow(store: Pick<DocumentStore, "delete">, row: WaitingRow): Promise<boolean> {
  const result = await store.delete({ key: waitingRowKey(row), condition: sameRow(row) });
  return result.applied;
}

/** `ORG#<company>#WAITING_RECONCILE` / `CURSOR`: where the reconcile's last pass stopped, and (`backfilledAt`) when its first complete cycle, the backfill, ended. One row per company. */
export const reconcileCursorKey = (companyId: string): DocumentKey => ({ pk: companyScoped(companyId, "WAITING_RECONCILE"), sk: "CURSOR" });

/**
 * Whether the company's index can be trusted to hold every waiting task: true once the reconcile's first complete cycle (the backfill) has ended. Until then a task that was already waiting when the index shipped may have no row,
 * so a listing reads the person's tasks the old way instead (never an empty "waiting on you" while cards exist). A read that fails answers false (the old way is always right, only slower).
 */
export async function waitingIndexBackfilled(store: Pick<DocumentStore, "get">, companyId: string): Promise<boolean> {
  try {
    const row = await store.get(reconcileCursorKey(companyId));
    return typeof row?.["backfilledAt"] === "string";
  } catch {
    return false;
  }
}

/** A person erase: every waiting row of this person in this company. Company-scoped (the same person's rows in another company stay). Answers how many rows went. */
export async function eraseWaitingRows(store: Pick<DocumentStore, "query" | "delete">, companyId: string, personId: string): Promise<number> {
  const partition = partitionOf(companyId, personId);
  if (partition === undefined) return 0;
  let removed = 0;
  let cursor: string | undefined;
  do {
    const page = await store.query({ pk: partition, limit: 100, ...(cursor === undefined ? {} : { cursor }) });
    for (const item of page.items) {
      const match = typeof item.sk === "string" ? ROW_SK.exec(item.sk) : null;
      if (match === null) continue;
      await store.delete({ key: waitingRowKey({ companyId, personId, taskId: match[1]! }) });
      removed += 1;
    }
    cursor = page.cursor;
  } while (cursor !== undefined);
  return removed;
}

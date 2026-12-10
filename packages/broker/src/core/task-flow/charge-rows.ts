// The rows that live in a person's own limit partition (`DEVELOPER_LIMIT#<person>`): the marker of each task that holds a place (`TASK#<id>`) and of each task parked while it waits on a person (`PARKED#<id>`).
import type { DocumentKey, StoredDocument } from "@agentx/contracts";
import type { TaskFlowDeps } from "./deps.js";
import type { WorkspaceCharge } from "./keys.js";

/** The key of one row in the charge's member partition. */
export const chargeRowKey = (charge: WorkspaceCharge, sk: string): DocumentKey => ({ pk: charge.member.pk, sk });

/** The first `limit` rows of the charge's member partition whose sort key starts with `prefix`. */
export async function chargeRows(deps: Pick<TaskFlowDeps, "store">, charge: WorkspaceCharge, prefix: string, limit: number): Promise<StoredDocument[]> {
  return (await deps.store.query({ pk: charge.member.pk, sk: { op: "beginsWith", prefix }, limit })).items;
}

/** The most rows one page of a pass reads, and the most pages one pass follows (so a person with very many parked tasks costs a bounded number of reads; a pass that reaches the end of its pages says it did not see everything). */
export const ROWS_PAGE_MAX = 100;
export const ROW_PAGES_MAX = 20;

/** The rows of the charge's member partition whose sort key starts with `prefix`, page after page (oldest sort key first) up to `ROW_PAGES_MAX` pages. `complete` is false when more rows were left unread. */
export async function chargeRowPages(deps: Pick<TaskFlowDeps, "store">, charge: WorkspaceCharge, prefix: string): Promise<{ rows: StoredDocument[]; complete: boolean }> {
  const rows: StoredDocument[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < ROW_PAGES_MAX; page += 1) {
    const read = await deps.store.query({ pk: charge.member.pk, sk: { op: "beginsWith", prefix }, limit: ROWS_PAGE_MAX, ...(cursor === undefined ? {} : { cursor }) });
    rows.push(...read.items);
    cursor = read.cursor;
    if (cursor === undefined) return { rows, complete: true };
  }
  return { rows, complete: false };
}

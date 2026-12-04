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

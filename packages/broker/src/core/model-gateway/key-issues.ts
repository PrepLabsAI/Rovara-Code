// RUN-KEY-RECORD (Batch A, L2; replaces NO-KEY-RUN-SETTLE's company `SINCE` row and its one-hour gate): every model run carries its own record of whether the broker issued it a model key.
//
// On an install with a model gateway every model call Rovara can charge for goes through the gateway, and the gateway serves a call only with a key the broker minted (`mintTaskToken`). So a run the broker never minted a
// key for made no chargeable call. The proof is one row per run:
//   1. WRITTEN WITH THE RUN: the transaction that creates a task run (`buildOperation`) also writes `ORG#<c>#RUNKEY#<run>` / `STATE` as `no_key`. A run therefore exists only with its record, and starts as "no key yet".
//   2. FLIPPED BEFORE THE KEY: `mintTaskToken` flips the row to `issued` (`modelKeyIssueRecorder`) before it signs. A write that fails refuses the key, so a key never exists while its run reads `no_key`. A flip left by a
//      key that was then not signed only keeps the run's conservative settlement (never a wrong $0).
// The settler (`unreported-run-settle.ts`) trusts the record for any run that has one (every run created by this release or later, from its first second: no margin and no company-wide row). A run with no record (created
// by an older release) proves nothing by a missing key and is settled as before. A `KEYISSUED#<run>` mark an earlier release (#2227) wrote on the task's cost partition still counts as issued (a broker of that release
// may still be serving during a deploy). Neither row is under `ENTRY#`, so no ledger total, task money view or `runIsBooked` read counts it.
import { companyScoped, when, type DocumentStore, type TransactItem } from "@agentx/contracts";
import { costPartition } from "../cost/ledger.js";

export interface ModelKeyIssue { companyId: string; taskId: string; operationId: string }
/** Flips the run's key record to issued, before the key is signed. Throws when the record cannot be written (the key is then refused). */
export type ModelKeyIssueRecorder = (issue: ModelKeyIssue) => Promise<void>;
/** What the run's key record says: `no_key` (created with the run, never flipped), `issued` (a key was minted, or an earlier release marked one), `unrecorded` (a run from before this release: proves nothing). */
export type RunKeyState = "no_key" | "issued" | "unrecorded";

export const runKeyRecordKey = (companyId: string, operationId: string): { pk: string; sk: string } => ({ pk: companyScoped(companyId, `RUNKEY#${operationId}`), sk: "STATE" });
/** The mark #2227 wrote on the task's cost partition (read only: this release writes the run's record instead). */
export const modelKeyIssuedKey = (issue: ModelKeyIssue): { pk: string; sk: string } => ({ pk: costPartition(issue.companyId, issue.taskId), sk: `KEYISSUED#${issue.operationId}` });

/** The record a task run is created with ("no key yet"), as a step of the run's own creating transaction: the run exists if and only if its record does. */
export function runKeyRecordItem(companyId: string, operationId: string, at: string): TransactItem {
  return { kind: "put", item: { ...runKeyRecordKey(companyId, operationId), entityType: "RUN_KEY_RECORD", companyId, operationId, state: "no_key", createdWithRun: true, at }, condition: when.absent() };
}

/** The recorder over the install's store: flips the run's record to `issued` (a run of an older release, with no record, gets one that says `issued` and was not created with the run). */
export function modelKeyIssueRecorder(store: DocumentStore, now: () => Date): ModelKeyIssueRecorder {
  return async (issue) => {
    const at = now().toISOString();
    await store.update({
      key: runKeyRecordKey(issue.companyId, issue.operationId),
      ops: [
        { op: "setIfAbsent", path: ["entityType"], value: "RUN_KEY_RECORD" }, { op: "setIfAbsent", path: ["companyId"], value: issue.companyId }, { op: "setIfAbsent", path: ["operationId"], value: issue.operationId },
        { op: "setIfAbsent", path: ["createdWithRun"], value: false }, { op: "setIfAbsent", path: ["at"], value: at },
        { op: "set", path: ["state"], value: "issued" }, { op: "set", path: ["taskId"], value: issue.taskId }, { op: "set", path: ["issuedAt"], value: at },
      ],
    });
  };
}

/** What the run's key record says (see `RunKeyState`). A read that fails throws (never read as "no key"). */
export async function runKeyStateOf(store: DocumentStore, issue: ModelKeyIssue): Promise<RunKeyState> {
  const [record, legacy] = await Promise.all([store.get(runKeyRecordKey(issue.companyId, issue.operationId)), store.get(modelKeyIssuedKey(issue))]);
  if (legacy !== undefined || record?.["state"] === "issued") return "issued";
  return record?.["companyId"] === issue.companyId && record["operationId"] === issue.operationId && record["state"] === "no_key" && record["createdWithRun"] === true ? "no_key" : "unrecorded";
}

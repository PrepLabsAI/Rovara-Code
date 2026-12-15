// NO-KEY-RUN-SETTLE (1215): the broker's own record that it issued a model key for a run, so a run that never got one can be settled at $0.
//
// On an install with a model gateway every model call Rovara can charge for goes through the gateway, and the gateway serves a call only with a key the broker minted (`mintTaskToken`). So a run the broker never
// minted a key for made no chargeable call. The proof needs two things:
//   1. A durable mark per run, written BEFORE the key leaves the broker (`modelKeyIssueRecorder`, called by `mintTaskToken` before it signs): `ORG#<c>#COST#<task>` / `KEYISSUED#<run>`. A write that fails refuses
//      the key, so a key never exists without its mark. A mark left by a key that was then not signed only keeps today's conservative settlement (never a wrong $0).
//   2. Proof that every key of the run was minted by a release that writes the mark: the company's `ORG#<c>#MODEL_KEYS` / `SINCE` row, written once (while absent) before the first mark of this release. A run created
//      at least `KEY_RECORD_MARGIN_MS` after it (so no older broker instance still serving a request could have minted its key) is covered (`modelKeysRecordedFor`). An older run proves nothing by a missing mark and
//      is settled as before. (No field is added to the stored operation: its rows are pinned byte for byte by the T1 goldens.)
// Neither row is under `ENTRY#`, so no ledger total, task money view or `runIsBooked` read counts it.
import { companyScoped, when, type DocumentStore } from "@agentx/contracts";
import { costPartition } from "../cost/ledger.js";

export interface ModelKeyIssue { companyId: string; taskId: string; operationId: string }
/** Records that a model key is being issued for a run. Throws when the mark cannot be written (the key is then refused). */
export type ModelKeyIssueRecorder = (issue: ModelKeyIssue) => Promise<void>;

/** How long after the company's `SINCE` row a run must have been created for a missing mark to prove it got no key (an older broker instance finishes its requests within seconds; this is far past that). */
export const KEY_RECORD_MARGIN_MS = 3_600_000;

export const modelKeyIssuedKey = (issue: ModelKeyIssue): { pk: string; sk: string } => ({ pk: costPartition(issue.companyId, issue.taskId), sk: `KEYISSUED#${issue.operationId}` });
export const modelKeysSinceKey = (companyId: string): { pk: string; sk: string } => ({ pk: companyScoped(companyId, "MODEL_KEYS"), sk: "SINCE" });

/** Writes the company's `SINCE` row once (while absent); a row already there is kept. Throws when it cannot be read or written. */
export async function ensureModelKeysSince(store: DocumentStore, companyId: string, now: () => Date): Promise<void> {
  if (await store.get(modelKeysSinceKey(companyId)) !== undefined) return;
  await store.put({ item: { ...modelKeysSinceKey(companyId), entityType: "MODEL_KEYS_SINCE", companyId, at: now().toISOString() }, condition: when.absent() });
}

/** The recorder over the install's store: the company's `SINCE` row first (once per company per process), then one mark per run, written again (same key) for each later key of the run. */
export function modelKeyIssueRecorder(store: DocumentStore, now: () => Date): ModelKeyIssueRecorder {
  const sinceKnown = new Set<string>();
  return async (issue) => {
    if (!sinceKnown.has(issue.companyId)) { await ensureModelKeysSince(store, issue.companyId, now); sinceKnown.add(issue.companyId); }
    await store.put({ item: { ...modelKeyIssuedKey(issue), entityType: "MODEL_KEY_ISSUED", companyId: issue.companyId, taskId: issue.taskId, operationId: issue.operationId, at: now().toISOString() } });
  };
}

/** Whether every key the run could have had was recorded: the company's `SINCE` row is there and the run was created at least the margin after it. A read that fails throws. */
export async function modelKeysRecordedFor(store: DocumentStore, companyId: string, run: { createdAt?: string | undefined }): Promise<boolean> {
  const since = await store.get(modelKeysSinceKey(companyId));
  const sinceMs = typeof since?.["at"] === "string" ? Date.parse(since["at"]) : Number.NaN;
  const createdMs = typeof run.createdAt === "string" ? Date.parse(run.createdAt) : Number.NaN;
  return since?.["companyId"] === companyId && Number.isFinite(sinceMs) && Number.isFinite(createdMs) && createdMs >= sinceMs + KEY_RECORD_MARGIN_MS;
}

/** Whether the broker recorded a model key for the run. A read that fails throws (never read as "no key"). */
export async function modelKeyWasIssued(store: DocumentStore, issue: ModelKeyIssue): Promise<boolean> {
  return (await store.get(modelKeyIssuedKey(issue))) !== undefined;
}

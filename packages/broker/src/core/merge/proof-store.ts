// Batch C C1 (owner decision, 2026-12-16): the proof summary of a pull request head is stored ONCE, when it is final, and read from there, not worked out again on every pass.
//
// Before this the merge sweep read the whole proof (the plan, the evidence, the kept test answers, the changed files: about ten reads) for every pull request on every pass. The proof of a task that waits for its merge
// does not move, so the first complete read is kept and the passes after it read one record.
//
// What makes a summary FINAL (`finalProofOf`): the whole proof was read (`readProofOfTask`: all or nothing), the task waits for its merge (nothing is still producing evidence for this code), and no test review is
// still being asked. A summary that is not final, or was read in part, is never stored.
// What it is kept FOR (`proofInputsKeyOf`): the proof rules version and the task's whole workflow snapshot (its code, check results, decisions and documents). Anything in the snapshot that changes (a new head, a new
// round, an answered review, a new plan) is another key, so the old summary is never read for it. A part neither holds (evidence kept elsewhere) can still
// change a final proof, so a stored summary is read for at most `STORED_PROOF_MAX_AGE_MS`: the one bound on how stale a card, a Check or a notice can be from this record.
// One small record per task and code, in the company's own partition of the Check's records: ORG#<co>#ROVARA_CHECK / proof#<task>#<candidate digest>. Best effort: a read or a write that fails is logged by the caller and the proof is read in full.
import { createHash } from "node:crypto";
import { INDEX_EXPIRY_ATTRIBUTE, PROOF_RULES_VERSION, ProofSummarySchema, mergeProofStateOf, type DocumentStore, type OrgId, type ProofSummary, type WorkflowSnapshot } from "@agentx/contracts";
import { MERGE_STANDING_ENTITY, mergeStandingPk } from "./merge-standing.js";
import { plain } from "./store.js";

/** The longest a stored final summary is read before the proof is read in full again. */
export const STORED_PROOF_MAX_AGE_MS = 15 * 60_000;

/** The largest stored summary (a record over it is not kept: the store's item limit is far above this, and a proof this big is read in full each time). */
export const STORED_PROOF_MAX_BYTES = 300_000;

/** How long the store keeps the record after it was written (its expiry): a task's pull request does not outlive it. */
const RETENTION_SECONDS = 30 * 86_400;

/** Kept in the head records' own partition (the "Rovara" Check's: one more kind of record beside them, under a `proof#` key the head records' `<task>#` reads never match). */
const keyOf = (orgId: OrgId, taskId: string, candidateDigest: string): { pk: string; sk: string } => ({ pk: mergeStandingPk(orgId), sk: `proof#${taskId}#${candidateDigest}` });

/** What a stored summary is kept for: the rules version, the workflow snapshot the proof was read from and the known-failing baseline it was read against (`proofBaselineKeyOf`: a mark added or removed is another key at once). A different one is another proof. */
export function proofInputsKeyOf(workflow: WorkflowSnapshot, baselineKey: string = ""): string {
  return createHash("sha256").update(JSON.stringify([PROOF_RULES_VERSION, workflow, baselineKey])).digest("hex");
}

/** Whether a proof read is final: the task waits for its merge (nothing still produces evidence for this code) and no test review is still being asked. */
export function finalProofOf(summary: ProofSummary, task: { taskWaits: boolean }): boolean {
  return task.taskWaits && mergeProofStateOf(summary).state !== "checking";
}

/** The stored final summary for this code and these inputs, or undefined (none, another inputs key, too old, or anything that does not fit). Never throws. */
export async function readStoredProof(store: Pick<DocumentStore, "get">, input: { orgId: OrgId; taskId: string; candidateDigest: string; inputsKey: string; nowMs: number }): Promise<ProofSummary | undefined> {
  try {
    const item = await store.get(keyOf(input.orgId, input.taskId, input.candidateDigest));
    if (item === undefined || item["orgId"] !== input.orgId || item["taskId"] !== input.taskId || item["inputsKey"] !== input.inputsKey) return undefined;
    const storedAt = item["storedAt"];
    if (typeof storedAt !== "number" || input.nowMs - storedAt >= STORED_PROOF_MAX_AGE_MS || input.nowMs < storedAt) return undefined;
    if (typeof item["summary"] !== "string") return undefined;
    const parsed = ProofSummarySchema.safeParse(JSON.parse(item["summary"]));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Keeps a final summary. True when it was written; false when it is too big or the store refused (logged by the caller). Never throws. */
export async function storeFinalProof(store: Pick<DocumentStore, "put">, input: { orgId: OrgId; taskId: string; candidateDigest: string; inputsKey: string; summary: ProofSummary; nowMs: number }): Promise<boolean> {
  try {
    const text = JSON.stringify(input.summary);
    if (Buffer.byteLength(text) > STORED_PROOF_MAX_BYTES) return false;
    await store.put({ item: plain({ ...keyOf(input.orgId, input.taskId, input.candidateDigest), entityType: MERGE_STANDING_ENTITY, orgId: input.orgId, taskId: input.taskId, inputsKey: input.inputsKey, summary: text, storedAt: input.nowMs, [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(input.nowMs / 1_000) + RETENTION_SECONDS }) });
    return true;
  } catch {
    return false;
  }
}

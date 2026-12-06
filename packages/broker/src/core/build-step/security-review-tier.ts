// The security review's tier for one review start (owner decision 2026-12-06): read what the candidate changes (the saved workspace diff, never an agent's word for it beyond that diff), decide light, normal or full with the change
// tier's own predicates (`decisions/security-tier.ts`), and keep the answer on the task (`flow.securityReview`) so the task page can say "Light security check: docs-only change". Never throws.
import type { SecurityReviewRecord, SecurityReviewTier, WorkflowSnapshot } from "@agentx/contracts";
import { recordSecurityReview, securityRecordFor, securityRecordOf, securityTierFor, securityTierOf } from "../decisions/security-tier.js";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import type { TaskRecord } from "../task-flow/records.js";
import { reportedDiffRead } from "./changed-files.js";

/**
 * The record for this candidate: the one already kept, else decided now from the candidate's saved diff and the task's change tier. Undefined when no diff reader is wired at all (the review then runs as it did before the tiers).
 * A diff that cannot be read in full is the full review: unknown is never light.
 */
export async function securityReviewFor(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot, candidateDigest: string): Promise<SecurityReviewRecord | undefined> {
  const kept = securityRecordFor(workflow.flow, candidateDigest);
  if (kept !== undefined) return kept;
  const read = await reportedDiffRead(deps, task.workspaceId).catch(() => undefined);
  if (read === undefined) return undefined;
  const paths = read.files.flatMap((file) => (file.renamedFrom === undefined ? [file.path] : [file.path, file.renamedFrom]));
  return securityRecordOf(securityTierOf({ paths, complete: read.complete, tier: workflow.flow?.tier }), candidateDigest);
}

/**
 * What a review start does with the tier: the workflow's `flow` with the record written (to spread into the next snapshot) and the tier the security reviewer is sent. Both are empty when there is no record, or when the review has no security reviewer.
 */
export async function securityStartFor(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot, candidateDigest: string, roles: readonly string[]): Promise<{ flow: Pick<WorkflowSnapshot, "flow">; tier: SecurityReviewTier | undefined }> {
  const record = roles.includes("SECURITY") ? await securityReviewFor(deps, task, workflow, candidateDigest) : undefined;
  return record === undefined ? { flow: {}, tier: undefined } : { flow: { flow: recordSecurityReview(workflow.flow, record) }, tier: securityTierFor(record) };
}

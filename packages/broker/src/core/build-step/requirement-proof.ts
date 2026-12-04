// G1204-100, G1204-109: the requirement counts of a task's current code, from the SAME table the pull request description's "Proven" line is written from (`proofParts` over the same plan, proof context and host file list), so
// the task page's "criteria proven" and the description can never count with two rules. Read-only: it writes nothing, and a read that fails leaves it out (the evidence index then sends no counts and a client says nothing more).
import { provenRequirementCount, type VerdictRequirement, type WorkflowSnapshot } from "@agentx/contracts";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import type { TaskRecord } from "../task-flow/records.js";
import { requirementsOf } from "../proof/pull-request-layout.js";
import { proofParts } from "../proof/proof-section.js";
import { verifiedChangedFiles } from "./changed-files.js";
import { approvedCodingPlan, proofContextOf } from "./plan-input.js";

/** What the evidence index sends: how many of the plan's requirements are proven, and each requirement's result in the words of the description's table (`proven`, `passed`, `failed`, `partly_tested`, `not_tested`). */
export interface RequirementProofSummary {
  total: number;
  proven: number;
  results: Array<{ id: string; result: VerdictRequirement["result"]; basis?: "file_content" }>;
}

/** The summary of a table's rows; undefined when there is no table (no approved plan with claims, or one being updated). */
export function requirementSummaryOf(parts: ReturnType<typeof proofParts>): RequirementProofSummary | undefined {
  const requirements = requirementsOf(parts);
  if (requirements === undefined || parts === undefined) return undefined;
  const basisOf = new Map(parts.table.rows.map((row) => [row.claimId, row.basis]));
  return { ...provenRequirementCount(requirements), results: requirements.map((requirement) => ({ id: requirement.id, result: requirement.notProvenReason === undefined || requirement.result !== "proven" ? requirement.result : "passed", ...(basisOf.get(requirement.id) === undefined ? {} : { basis: basisOf.get(requirement.id)! }) })) };
}

/** The requirement counts of the task's current code, or undefined (not a version 2 task, no candidate, no approved plan with claims, or a read that failed). Never throws. */
export async function requirementProofOf(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot | undefined): Promise<RequirementProofSummary | undefined> {
  try {
    const candidate = workflow?.candidate;
    if (workflow === undefined || workflow.definitionVersion !== "1.1.0" || candidate === undefined) return undefined;
    const plan = await approvedCodingPlan(deps.artifacts, workflow).catch(() => undefined);
    const proof = proofContextOf(await deps.designReview?.proofContext?.(deps, task, workflow).catch(() => undefined), plan);
    const files = await verifiedChangedFiles(deps, task.workspaceId, candidate.digest).catch(() => undefined);
    return requirementSummaryOf(proofParts(workflow, proof, files));
  } catch {
    return undefined;
  }
}

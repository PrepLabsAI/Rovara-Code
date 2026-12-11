// G1204-100, G1204-109: the requirement counts of a task's current code, from the SAME table the pull request description's "Proven" line is written from (`proofParts` over the same plan, proof context and host file list), so
// the task page's "criteria proven" and the description can never count with two rules. Read-only: it writes nothing, and a read that fails leaves it out (the evidence index then sends no counts and a client says nothing more).
import { NOT_PROVEN_WHY_WORDS, provenRequirementCount, redactText, type VerdictRequirement, type WorkflowSnapshot } from "@agentx/contracts";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import type { TaskRecord } from "../task-flow/records.js";
import { requirementsOf } from "../proof/pull-request-layout.js";
import { proofCheckResults, proofParts } from "../proof/proof-section.js";
import { verifiedChangedFiles } from "./changed-files.js";
import { approvedCodingPlan, pageAssertionsOfTask, proofContextWithBaseRuns } from "./plan-input.js";

/** What the evidence index sends: how many of the plan's requirements are proven, and each requirement's result in the words of the description's table (`proven`, `passed`, `failed`, `partly_tested`, `not_tested`). */
export interface RequirementProofSummary {
  total: number;
  proven: number;
  results: Array<{
    id: string; /** G1204-177: the requirement's own words (the plan's claim text, plain and cut), so a page never has to make a title up from the id ("Requirement 1.1.1"). */ title?: string; result: VerdictRequirement["result"]; basis?: "file_content";
    /** G1206: why a requirement that is not (fully) tested is not, in the table's fixed words ("its checks only read files; nothing ran the code", "a linked check or scenario did not run", "no check or scenario names it"). A page says THIS, never "no check covered it" beside a check that passed. */
    reason?: string;
  }>;
}

/** The requirement's words as a title: one plain line, cut; none when the plan's claim has no text. */
const TITLE_MAX = 200;
function titleOf(text: string): { title?: string } {
  const flat = redactText(text).replace(/\p{Cc}+/gu, " ").replace(/\s+/gu, " ").trim();
  const characters = Array.from(flat);
  return flat === "" ? {} : { title: characters.length > TITLE_MAX ? `${characters.slice(0, TITLE_MAX - 1).join("")}…` : flat };
}

/** The summary of a table's rows; undefined when there is no table (no approved plan with claims, or one being updated). */
export function requirementSummaryOf(parts: ReturnType<typeof proofParts>): RequirementProofSummary | undefined {
  const requirements = requirementsOf(parts);
  if (requirements === undefined || parts === undefined) return undefined;
  const basisOf = new Map(parts.table.rows.map((row) => [row.claimId, row.basis]));
  // A requirement that is "checked, not proven" says why too (owner 2026-12-08), in the words of the description's row.
  const whyNot = new Map<string, string>([...parts.table.rows.flatMap((row) => (row.notProvenWhy === undefined ? [] : [[row.claimId, NOT_PROVEN_WHY_WORDS[row.notProvenWhy]] as const])), ...parts.table.notTested.filter((item) => item.kind === "claim").map((item) => [item.id, item.reason] as const)]);
  return { ...provenRequirementCount(requirements), results: requirements.map((requirement) => ({ id: requirement.id, ...titleOf(requirement.text), result: requirement.notProvenReason === undefined || requirement.result !== "proven" ? requirement.result : "passed", ...(basisOf.get(requirement.id) !== "file_content" ? {} : { basis: "file_content" as const }), ...(whyNot.get(requirement.id) === undefined ? {} : { reason: whyNot.get(requirement.id)! }) })) };
}

/** The requirement counts of the task's current code, or undefined (not a version 2 task, no candidate, no approved plan with claims, or a read that failed). Never throws. */
export async function requirementProofOf(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot | undefined): Promise<RequirementProofSummary | undefined> {
  try {
    const candidate = workflow?.candidate;
    if (workflow === undefined || workflow.definitionVersion !== "1.1.0" || candidate === undefined) return undefined;
    // No check result is recorded for this code yet (the checks are still running, or none could report): every requirement would read "not tested" beside checks that are passing, so no count is sent until the results are in.
    if (proofCheckResults(workflow).length === 0 && workflow.verification?.reviewOnly !== true) return undefined;
    const plan = await approvedCodingPlan(deps.artifacts, workflow).catch(() => undefined);
    const proof = await proofContextWithBaseRuns(deps.artifacts, workflow, await deps.designReview?.proofContext?.(deps, task, workflow).catch(() => undefined), plan, await pageAssertionsOfTask(deps, task, candidate.digest, plan));
    const files = await verifiedChangedFiles(deps, task.workspaceId, candidate.digest).catch(() => undefined);
    return requirementSummaryOf(proofParts(workflow, proof, files));
  } catch {
    return undefined;
  }
}

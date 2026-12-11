// Design review stage: the SECOND decision point (owner 2026-12-11). The first is at Understand (`understand-mode.ts`), from what the request says. The second is when the plan's requirements exist, from what they say:
//   - A FULL task, when its requirements are approved and before any design is written (PLAN/READY, phase DESIGN, no design and no plan yet): a requirement count over `BIG_REQUIREMENTS_MIN` turns the review on by itself. Nothing is
//     thrown away: the design was the next step anyway, so this costs no re-plan.
//   - A QUICK plan waiting for approval, that looks bigger than Quick (`quickSize`, strong or a pair) or is high risk (the plan card's own tier): the card offers "Design first", the person's choice (`decidedBy: "person"`). Turning the
//     review on there sends the task back to the requirements, so the plan is written again; the offer says so and says what that costs.
// Both stay off where the project is Off or the company forbids design review (`DesignReviewSteps.startFor` answers nothing then), and a task that already has a review, a design or a plan to approve is never touched here.
import { WorkflowTransitionError, quickSizeSentence, readQuickSize, enableDesignReview, type DesignReason, type WorkflowSnapshot } from "@agentx/contracts";
import { planRequirementTotal } from "../../developer/plan-one-screen.js";
import { loadWorkflowDocument } from "../../developer/plan-document-reader.js";
import { textReaderOf } from "../build-step/plan-input.js";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import type { TaskRecord } from "../task-flow/records.js";
import { log } from "../task-flow/support.js";

/** The requirements of a Full task are too many to go on to the design without a review when there are this many (every numbered line counts, 1, 1.1, 1.1.1). */
export const BIG_REQUIREMENTS_MIN = 20;

const designReasonsOf = (workflow: Pick<WorkflowSnapshot, "intent">): DesignReason[] => {
  const assessment = workflow.intent?.assessment;
  return assessment?.kind === "ready" ? [...(assessment.design?.reasons ?? [])] : [];
};

/** The approval of the requirements just moved a Full task to its design, and nothing of the design or the plan exists: the one moment the review can be switched on with no re-plan. */
export const atRequirementsApproval = (before: WorkflowSnapshot, after: WorkflowSnapshot): boolean =>
  before.path === "FULL" && before.reviewPhase === "REQUIREMENTS" && after.reviewPhase === "DESIGN" && after.stage === "PLAN" && after.state === "READY" && after.designReview === undefined
  && after.definitionVersion === "1.1.0" && !after.artifacts.some((artifact) => artifact.type === "design" || artifact.type === "plan");

/**
 * The workflow after the approval of a Full task's requirements: with design review on when they are too many, else as it came. A setting that cannot be read, a document that cannot be read or a switch the sequence refuses
 * leaves the review off (and logs a fixed code): the approval is never held up for it.
 */
export async function designAtRequirements(deps: TaskFlowDeps, task: Pick<TaskRecord, "taskId" | "project">, before: WorkflowSnapshot, after: WorkflowSnapshot, now: string): Promise<WorkflowSnapshot> {
  if (!atRequirementsApproval(before, after) || deps.designReview?.startFor === undefined) return after;
  try {
    const artifact = after.artifacts.filter((entry) => entry.type === "requirements").at(-1);
    const loaded = artifact === undefined ? undefined : await loadWorkflowDocument(textReaderOf(deps.artifacts), artifact, {});
    if (loaded?.format !== "structured" || planRequirementTotal(loaded.plan) < BIG_REQUIREMENTS_MIN) return after;
    const start = await deps.designReview.startFor(deps, task as TaskRecord);
    if (start === undefined) return after;
    return enableDesignReview(after, { expectedRevision: after.revision, now, start: { decidedBy: "auto", reasons: designReasonsOf(after), tier: start.tier, capUsd: start.capUsd } });
  } catch (error) {
    log(deps, { event: "design_review.requirements_not_read", taskId: task.taskId, error: error instanceof WorkflowTransitionError ? "refused" : error instanceof Error ? error.name : "unknown" });
    return after;
  }
}

/** A Quick plan waiting for the person, before any design or review exists: the only place "Design first" is a button. */
export const quickPlanWaits = (workflow: WorkflowSnapshot | undefined): workflow is WorkflowSnapshot =>
  workflow !== undefined && workflow.path === "QUICK" && workflow.stage === "PLAN_REVIEW" && workflow.state === "WAITING" && workflow.reviewPhase === undefined && workflow.designReview === undefined
  && workflow.definitionVersion === "1.1.0" && workflow.artifacts.some((artifact) => artifact.type === "plan") && !workflow.artifacts.some((artifact) => artifact.type === "design")
  && workflow.program?.steps.some((step) => step.kind === "plan_critic") === true;

/** Whether the plan waiting now looks bigger than Quick, by the record worked out when it was written (`quickSize`): one strong reason, or two different medium ones. A record of an older plan counts for nothing. */
export function quickSizeOffers(task: Pick<TaskRecord, "quickSize" | "workflow">): boolean {
  const record = readQuickSize(task.quickSize);
  const plan = task.workflow?.artifacts.filter((artifact) => artifact.type === "plan").at(-1);
  return record !== undefined && record.triggered && plan !== undefined && record.planDigest === plan.sha256;
}

/** The reasons the offer shows, in the record's own sentences (at most three). */
export function quickSizeLines(task: Pick<TaskRecord, "quickSize">): string[] {
  const record = readQuickSize(task.quickSize);
  return record === undefined ? [] : record.reasons.slice(0, 3).map((reason) => quickSizeSentence(reason, record.counts));
}

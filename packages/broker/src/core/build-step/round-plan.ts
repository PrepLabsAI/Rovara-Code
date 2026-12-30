// The approved plan as a round of the build step carries it to the worker, beside the prompt: every coding round, whatever started it, and a rerun of the checks. The worker orders the kept tests by the plan's test names
// (contracts `kept-test-order.ts`), so a round sent none would keep other tests for the same code than the round before it.
import { WORKFLOW_PLAN_MAX_BYTES, PLANNED_TEST_NAMES_HEADING, ownerPlanInstructions, type KeepRows, type WorkflowApprovedPlan, type WorkflowSnapshot } from "@agentx/contracts";
import { shortenMarkdown } from "../../developer/plan-document-reader.js";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import { approvedCodingPlan, type ApprovedPlan } from "./plan-input.js";
import { withPlannedTestNames, withoutNamesOverLimit } from "./prompts.js";

/** The worker reads the last section of this heading as Rovara's own: where Rovara added none, a plan written as Markdown must not hold one. */
export const withoutForeignNames = (plan: { text: string; testNames?: unknown }): string => (plan.testNames !== undefined ? plan.text : plan.text.replaceAll(`\n## ${PLANNED_TEST_NAMES_HEADING}`, `\n### ${PLANNED_TEST_NAMES_HEADING}`));

/** The plan with every name it has: only the size a plan is carried at bounds the list here, since no prompt grows by it. */
const withAllNames = (plan: ApprovedPlan, keep: KeepRows) => withPlannedTestNames(plan, keep, WORKFLOW_PLAN_MAX_BYTES);

/** The plan as its own field of a coding run (`WorkflowApprovedPlanSchema`). `keep`: the requirements that keep behaviour, and whether this run writes tests for no other kind. */
export const carriedPlan = (workflow: WorkflowSnapshot, plan: ApprovedPlan, keep: KeepRows = { ids: [], only: false }): WorkflowApprovedPlan =>
  ({ markdown: shortenMarkdown(withoutForeignNames(withAllNames(plan, keep)), WORKFLOW_PLAN_MAX_BYTES), sha256: plan.sha256, ownerInstructions: ownerPlanInstructions(workflow) });

/**
 * The plan of a round whose prompt does not come from it (failing CI, a conflict, feedback): undefined when it cannot be read, and the round then runs as it did without one. Such a round can add tests of behaviour the plan does not
 * name, so it is never said to write tests of behaviour to keep alone.
 */
export async function planOfOtherRound(deps: TaskFlowDeps, workflow: WorkflowSnapshot): Promise<WorkflowApprovedPlan | undefined> {
  const plan = await approvedCodingPlan(deps.artifacts, workflow).catch(() => undefined);
  return plan === undefined ? undefined : carriedPlan(workflow, plan, { ids: plan.keepRows?.ids ?? [], only: false });
}

/** The words of a checks run with the plan's test names under them. No model reads these words: the protocol gives a checks run no plan, and the worker reads the names from here for the order of the kept tests alone. */
export async function checksPrompt(deps: TaskFlowDeps, workflow: WorkflowSnapshot, words: string): Promise<string> {
  const plan = await approvedCodingPlan(deps.artifacts, workflow).catch(() => undefined);
  const section = plan === undefined ? undefined : withAllNames(plan, plan.keepRows ?? { ids: [], only: false }).testNames?.section;
  // The names never cost a rerun its start: with an owner's long note beside them they are left out, and the rerun orders the kept tests without them.
  return withoutNamesOverLimit(`${words}${section ?? ""}`, section);
}

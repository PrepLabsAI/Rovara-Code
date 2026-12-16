// P6 (C9): how the builder's one test-strengthening round ENDS where it began (`test-strengthening.ts` starts it). A round whose run could not finish, whose checks or reviews do not pass, that changes nothing, or that was refused
// before it ran (an admission or spending limit, the install's pause, the person no longer allowed) never leaves the task blocked: the workflow goes back to the merge wait it began from (`endWorkflowTestsRound`), the round stays
// counted, and the timeline says why. This module imports nothing of the stage machine, so the stage machine itself can end a round refused at its start (`stage-machine.ts` `blockTaskWorkflow`).
import { WorkflowTransitionError, endWorkflowTestsRound, type CodeMilestone, type TransactItem, type WorkflowSnapshot } from "@agentx/contracts";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import type { TaskRecord } from "../task-flow/records.js";
import { iso, log } from "../task-flow/support.js";
import { readTestStrengthBefore } from "./test-strengthening-evidence.js";

/** The "fixing" milestone of a strengthening round (its start and its end), on the task's open pull request. */
export const strengthMilestoneOf = (deps: Pick<TaskFlowDeps, "companyId">, task: Pick<TaskRecord, "taskId" | "sessionId">, workflow: WorkflowSnapshot, at: string, text: string): CodeMilestone => {
  const pullRequest = workflow.pullRequests?.find((entry) => entry.state === "OPEN" || entry.state === "UNKNOWN");
  return {
    kind: "fixing", orgId: deps.companyId, taskId: task.taskId, ...(task.sessionId === undefined ? {} : { sessionId: task.sessionId }), at, text: text.slice(0, 500),
    ...(pullRequest === undefined ? {} : { pullRequests: [{ repository: pullRequest.repositoryId, number: pullRequest.number, url: pullRequest.url }] }),
  };
};

/** Why a round ended, in Rovara's own fixed words (the milestone's text). */
export const TEST_STRENGTH_ENDED_WORDS = {
  checks: "The test-strengthening round did not pass the checks, so the pull request is unchanged and the tests stay as the review found them.",
  reviews: "The test-strengthening round did not pass its review, so the pull request is unchanged and the tests stay as the review found them.",
  run: "The test-strengthening round could not finish, so the pull request is unchanged and the tests stay as the review found them.",
  nothing: "The test-strengthening round changed nothing, so the pull request is unchanged and the tests stay as the review found them.",
  existingTests: "The test-strengthening round changed an existing test instead of only adding to the tests, so the pull request is unchanged and the tests stay as the review found them.",
  notStarted: "The test-strengthening round could not start, so the pull request is unchanged and the tests stay as the review found them.",
} as const;

/**
 * The workflow a failed round ends in: the snapshot it began from, on the pull requests as they are, the round still counted (`endWorkflowTestsRound`). Undefined when the round cannot be rewound (the row was not kept
 * or expired, the workflow is not at a step of a round, a pull request moved on): the caller then does what it did for any fix round. Never throws.
 */
export async function testsRoundEndedWorkflow(deps: TaskFlowDeps, task: Pick<TaskRecord, "taskId">, workflow: WorkflowSnapshot): Promise<WorkflowSnapshot | undefined> {
  if (workflow.fixSource !== "tests") return undefined;
  try {
    const before = await readTestStrengthBefore(deps.store, task.taskId, deps.companyId);
    if (before === undefined) return undefined;
    return endWorkflowTestsRound(workflow, { before, now: iso(deps) });
  } catch (error) {
    if (!(error instanceof WorkflowTransitionError)) log(deps, { event: "build_step.test_strengthening_end_failed", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" });
    return undefined;
  }
}

/** The milestone steps that say a round ended (the timeline, written in the commit that ends it). None when the install records no milestones. */
export function testsRoundEndedItems(deps: TaskFlowDeps, task: Pick<TaskRecord, "taskId" | "sessionId">, workflow: WorkflowSnapshot, next: WorkflowSnapshot, why: keyof typeof TEST_STRENGTH_ENDED_WORDS): TransactItem[] {
  return deps.milestones?.items(strengthMilestoneOf(deps, task, workflow, iso(deps), TEST_STRENGTH_ENDED_WORDS[why]), next.revision) ?? [];
}

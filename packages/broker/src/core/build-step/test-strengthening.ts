// P6 (C9, DEEP-DIVE-PROVEN-RATE section 3): the builder's ONE round to strengthen a test the independent review said does not check its requirement.
//
// THE CASE   The independent review (`test-review.ts`) answers three questions per requirement; the first, `checks`, asks whether the test covers what the requirement says. When it fails, the test is too weak for the
//            requirement (the oracle can say the code is right: the proof is what is missing). The reviewer is right, and the builder is the one who can fix it.
// THE ROUND  After the review settles on a pull request Rovara opened, the builder is sent back ONCE (`fixSource: "tests"`, the same road as a CI fix: coding run, the checks, the reviews, an append to the open pull request) with the
//            requirement's words and the reviewer's line. It adds or tightens the test. Nothing here proves anything: the round's code is MEASURED again (the test must fail on the original code and pass now), reviewed by the code
//            reviewers, pushed as exactly the reviewed tree, and then the test goes through a FRESH independent review of its own (a new code is a new `TEST_REVIEWS` row). The pure rule decides Proven; this file never does.
// LIMITS     One round per task (`TEST_STRENGTHEN_ROUNDS_MAX`, counted in `fixRounds.tests`): after it, a test that still fails review stays "Not proven". Only when Rovara may act (autonomy above `suggest`), the install's
//            automatic fixing is on, and one more round fits the task's own cap, the company's day room and the spend that can be read (`round-budget.ts`: the SAME figures and the same fit as an automatic fix round); an
//            unknown spend or limit is "no round", never a free one. The round is paid like any coding run and is part of the task's spend and its limits.
// ENDING     A round whose checks or reviews do not pass, or that changes nothing, ENDS where it began (`endWorkflowTestsRound`): the pull request still holds the code it was opened with, the task waits for the merge as it did,
//            the round stays counted, and nobody is asked: a round that could not help is never a reason to block a task. The proof simply stays "Not proven".
// VISIBLE    A "fixing" milestone when it starts and when it ends (the task's timeline and the notification handlers), and the task's pill and attention line say what is running.
import {
  WorkflowTransitionError, TEST_STRENGTHEN_ROUNDS_MAX, endWorkflowTestsRound, firstFailedReview, startWorkflowFix, workflowAutoSpendRefusal, workflowFixRoundsLeft, wholeTaskSpendUsd,
  type CodeMilestone, type DocumentKey, type TestReviewOutcome, type TransactItem, type WorkflowAutoSpend, type WorkflowSnapshot,
} from "@agentx/contracts";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import { dispatchRowItem } from "../task-flow/dispatch-rows.js";
import type { TaskRecord } from "../task-flow/records.js";
import { readTask } from "../task-flow/reads.js";
import { commitWorkflow, runDispatchRow } from "../task-flow/stage-machine.js";
import { iso, log } from "../task-flow/support.js";
import { approvedCodingPlan } from "./plan-input.js";
import { AUTOFIX_ROUND_ESTIMATE_USD, autofixCapUsd, autofixDayRoom, fitRoundEstimateUsd, readSpend } from "./round-budget.js";
import { claimTextsOf, readKeptTestRules } from "./test-review-run.js";
import { readTestStrengthBefore, strengthenProblemLines, testStrengthItem, TEST_STRENGTH_REQUIREMENTS_MAX, type StrengthenNeed } from "./test-strengthening-evidence.js";

/** The key of a kept review names its requirement after `#claim:` (`testReviewKeyForRequirement`); any other key names none. */
function claimIdOfReviewKey(key: string): string | undefined {
  const at = key.lastIndexOf("#claim:");
  return key.startsWith("check:") && at > 0 ? key.slice(at + "#claim:".length) : undefined;
}

/**
 * The requirements the independent review said the test does not check, in the plan's order. A requirement is one of them only when EVERY review kept for it ran and failed its first question (`checks`) and none passed:
 * a requirement some check proves, a review that did not run, and a requirement whose test failed for another reason (it does not fail on the old code for the right reason, or it is not a real test) are not a missing case,
 * and a stronger test is not what they need. Pure: a kept answer is read only for the words the requirement has now (`texts`).
 */
export function strengthenNeedsOf(reviews: Readonly<Record<string, TestReviewOutcome | undefined>>, texts: ReadonlyMap<string, string>): StrengthenNeed[] {
  const byClaim = new Map<string, TestReviewOutcome[]>();
  for (const [key, outcome] of Object.entries(reviews)) {
    const claimId = claimIdOfReviewKey(key);
    if (claimId !== undefined && outcome !== undefined) byClaim.set(claimId, [...(byClaim.get(claimId) ?? []), outcome]);
  }
  const needs: StrengthenNeed[] = [];
  for (const [claimId, text] of texts) {
    const outcomes = byClaim.get(claimId);
    if (outcomes === undefined || outcomes.length === 0) continue;
    let reason: string | undefined;
    let missing = true;
    for (const outcome of outcomes) {
      const failed = outcome.ran ? firstFailedReview(outcome.verdict) : undefined;
      if (!outcome.ran || failed === undefined || failed.question !== "checks") { missing = false; break; }
      reason ??= failed.reason;
    }
    if (missing && reason !== undefined) needs.push({ claimId, text, reason });
    if (needs.length >= TEST_STRENGTH_REQUIREMENTS_MAX) break;
  }
  return needs;
}

/** Why a strengthening round was not started (logged by name; none of these is an error). */
export type StrengthenSkip = "disabled" | "not_waiting" | "round_used" | "no_need" | "not_allowed" | "no_budget" | "too_large" | "stale";
export type StrengthenOutcome = { started: true } | { started: false; why: StrengthenSkip };

/** The most the round may be estimated at: the same figure an automatic fix round is (`round-budget.ts`). */
const roundEstimateOf = (deps: Pick<TaskFlowDeps, "autofix">): number => deps.autofix?.roundEstimateUsd ?? AUTOFIX_ROUND_ESTIMATE_USD;

/** Whether the workflow is where a round can start: waiting for the merge of an open pull request that holds the reviewed code, nothing being fixed or merged into it. */
function waitingForRound(workflow: WorkflowSnapshot, candidateDigest: string): boolean {
  const open = (workflow.pullRequests ?? []).filter((entry) => entry.state === "OPEN" || entry.state === "UNKNOWN");
  return workflow.stage === "WAIT_FOR_MERGE" && workflow.state === "WAITING" && workflow.fixSource === undefined && workflow.branchSync === undefined
    && workflow.candidate?.digest === candidateDigest && open.length > 0 && open.every((entry) => entry.candidateDigest === candidateDigest);
}

/** The money for one more round, or why not. Reads the spend, the cap and the company's day; every figure that cannot be read is a refusal. */
async function roundFits(deps: TaskFlowDeps, task: TaskRecord): Promise<boolean> {
  const config = deps.autofix ?? {};
  const { spent } = await readSpend(deps, task.taskId);
  if (spent === undefined) return false;
  const capUsd = await autofixCapUsd(deps, task, config.capUsd);
  const spentUsd = wholeTaskSpendUsd(spent);
  const spend: WorkflowAutoSpend = { spentUsd, roundEstimateUsd: fitRoundEstimateUsd(roundEstimateOf(deps), spentUsd, capUsd), capUsd };
  if (workflowAutoSpendRefusal(spend) !== undefined) return false;
  return (await autofixDayRoom(deps, task, spend.roundEstimateUsd)) === "room";
}

/** Whether Rovara may go on by itself for this task: autonomy above `suggest`. An install with no autonomy seam, a setting that cannot be read, and a task with no company ask first, so no round. */
async function mayAct(deps: TaskFlowDeps, task: TaskRecord): Promise<boolean> {
  if (deps.autonomy === undefined) return false;
  try {
    const found = await deps.autonomy(task);
    return found.autonomy !== "suggest" && found.unreadable !== true && found.noCompany !== true;
  } catch {
    return false;
  }
}

const milestoneOf = (deps: Pick<TaskFlowDeps, "companyId">, task: TaskRecord, workflow: WorkflowSnapshot, at: string, text: string): CodeMilestone => {
  const pullRequest = workflow.pullRequests?.find((entry) => entry.state === "OPEN" || entry.state === "UNKNOWN");
  return {
    kind: "fixing", orgId: deps.companyId, taskId: task.taskId, ...(task.sessionId === undefined ? {} : { sessionId: task.sessionId }), at, text: text.slice(0, 500),
    ...(pullRequest === undefined ? {} : { pullRequests: [{ repository: pullRequest.repositoryId, number: pullRequest.number, url: pullRequest.url }] }),
  };
};

const plural = (count: number, one: string, many: string): string => (count === 1 ? one : many);

/**
 * Starts the round for the requirements the review named: ONE workflow change (waiting for the merge becomes coding, counted in `fixRounds.tests`), the row that keeps the notes and the workflow before it, the coding run's
 * dispatch row and the milestone, in one commit. `workflow` is the task's workflow now (the caller read it fresh); a commit that loses a race with any other change is a no-op, never an error. Never throws.
 */
export async function startTestStrengthening(deps: TaskFlowDeps, task: TaskRecord, input: { workflow: WorkflowSnapshot; candidateDigest: string; needs: readonly StrengthenNeed[] }): Promise<StrengthenOutcome> {
  const { workflow, needs } = input;
  try {
    if (deps.autofix?.enabled === false) return { started: false, why: "disabled" };
    if (workflowFixRoundsLeft(workflow, "tests") <= 0) return { started: false, why: "round_used" };
    if (needs.length === 0) return { started: false, why: "no_need" };
    if (!waitingForRound(workflow, input.candidateDigest)) return { started: false, why: "not_waiting" };
    if (!(await mayAct(deps, task))) return { started: false, why: "not_allowed" };
    if (!(await roundFits(deps, task))) return { started: false, why: "no_budget" };
    const at = iso(deps);
    let next: WorkflowSnapshot;
    try {
      next = startWorkflowFix(workflow, { source: "tests", problems: strengthenProblemLines(needs), now: at });
    } catch (error) {
      if (error instanceof WorkflowTransitionError) return { started: false, why: "not_waiting" };
      throw error;
    }
    const kept = testStrengthItem({ orgId: deps.companyId, taskId: task.taskId, revision: next.revision, needs, before: workflow, now: (deps.now?.() ?? new Date()).getTime() });
    if (kept === undefined) return { started: false, why: "too_large" };
    const words = `Strengthening ${String(needs.length)} ${plural(needs.length, "test", "tests")} the review said ${plural(needs.length, "does", "do")} not check ${plural(needs.length, "its requirement", "their requirements")}, round 1 of ${String(TEST_STRENGTHEN_ROUNDS_MAX)}.`;
    const milestones = deps.milestones?.items(milestoneOf(deps, task, workflow, at, words), next.revision) ?? [];
    const committed = await commitWorkflow(deps, task, next, [kept, ...milestones, dispatchRowItem(deps, task.taskId, next.revision, "IMPLEMENT", at)]);
    if (!committed) return { started: false, why: "stale" };
    log(deps, { event: "build_step.test_strengthening_started", taskId: task.taskId, revision: next.revision, requirements: needs.length });
    await Promise.resolve(deps.milestones?.deliver(task.taskId)).catch(() => undefined);
    await runDispatchRow(deps, { taskId: task.taskId, workflowRevision: next.revision, kind: "IMPLEMENT" }).catch((error: unknown) => log(deps, { event: "build_step.test_strengthening_start_failed", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" }));
    return { started: true };
  } catch (error) {
    log(deps, { event: "build_step.test_strengthening_failed", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" });
    return { started: false, why: "stale" };
  }
}

/**
 * The hook of the verification pass: after the independent reviews of a code are settled, the requirements they said the tests do not check start the one round. Reads the task FRESH (the pass's own writes moved the flow
 * under the snapshot it holds), the kept reviews for exactly this code and the plan's words. Never throws: a read that fails is "no round" and is looked at again on the next pass.
 */
export async function strengthenTestsAfterReview(deps: TaskFlowDeps, task: Pick<TaskRecord, "taskId"> & { workflow?: WorkflowSnapshot | undefined }, input: { workspaceKey: DocumentKey; candidateDigest: string }): Promise<StrengthenOutcome> {
  // Every verification pass of every open pull request comes through here: the snapshot the pass already holds answers "the round is used" without a read.
  if (task.workflow !== undefined && workflowFixRoundsLeft(task.workflow, "tests") <= 0) return { started: false, why: "round_used" };
  try {
    const fresh = await readTask(deps, task.taskId);
    const workflow = fresh?.workflow;
    if (fresh === undefined || workflow === undefined || fresh.closedAt !== undefined) return { started: false, why: "not_waiting" };
    if (workflowFixRoundsLeft(workflow, "tests") <= 0) return { started: false, why: "round_used" };
    if (!waitingForRound(workflow, input.candidateDigest)) return { started: false, why: "not_waiting" };
    const plan = await approvedCodingPlan(deps.artifacts, workflow).catch(() => undefined);
    const texts = claimTextsOf(plan?.structured);
    if (texts === undefined) return { started: false, why: "no_need" };
    const kept = await readKeptTestRules(deps, input.workspaceKey, input.candidateDigest, undefined, texts);
    const needs = kept === undefined ? [] : strengthenNeedsOf(kept.reviews, texts);
    return await startTestStrengthening(deps, fresh, { workflow, candidateDigest: input.candidateDigest, needs });
  } catch (error) {
    log(deps, { event: "build_step.test_strengthening_failed", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" });
    return { started: false, why: "stale" };
  }
}

/** Why a round ended, in Rovara's own fixed words (the milestone's text). */
export const TEST_STRENGTH_ENDED_WORDS = {
  checks: "The test-strengthening round did not pass the checks, so the pull request is unchanged and the tests stay as the review found them.",
  reviews: "The test-strengthening round did not pass its review, so the pull request is unchanged and the tests stay as the review found them.",
  run: "The test-strengthening round could not finish, so the pull request is unchanged and the tests stay as the review found them.",
  nothing: "The test-strengthening round changed nothing, so the pull request is unchanged and the tests stay as the review found them.",
  existingTests: "The test-strengthening round changed an existing test instead of only adding to the tests, so the pull request is unchanged and the tests stay as the review found them.",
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
export function testsRoundEndedItems(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot, next: WorkflowSnapshot, why: keyof typeof TEST_STRENGTH_ENDED_WORDS): TransactItem[] {
  return deps.milestones?.items(milestoneOf(deps, task, workflow, iso(deps), TEST_STRENGTH_ENDED_WORDS[why]), next.revision) ?? [];
}

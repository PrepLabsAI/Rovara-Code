// Lane L10, the build step: what a finished coding run, rerun of the checks or set of reviews meant. Cloud's `completedWorkflowItems` (about 600 lines of DynamoDB transaction items for these
// three modes) written on the document store: each reads what the worker reported against the schemas and the task's own record of where it started, applies the engine's pure transition
// (`recordWorkflowVerification`, `submitWorkflowReview`) and commits the new workflow, with the dispatch row of the step that follows, in one transaction.
//
// The approved work breakdown (spec 059: parts built in order or side by side) is read here too (`../work-breakdown/results.ts`): an ordered run's result must be the run the owner approved.
//
// The browser and API checks (E2E) join here when the install gives the flow its `e2e` seam: a candidate's checks pass only on a round the broker verified itself, and the rows that verdict
// stands on are fenced into the same transaction. Left out on purpose (not part of Code's wave 1): a custom step sequence (a program), and the
// design review. A workflow that carries any of them is not one this install starts. The second review by another company is here (`core/second-review`): the review step asks the service
// at its start and at its end, and without one the review is exactly what it was.
import {
  CheckReportSchema, WORKFLOW_BLOCK_REASONS, WORKFLOW_CODING_SANDBOX_NOT_STARTED_ERROR, WORKFLOW_FILES_NOT_SAVED_MESSAGE, candidateCaptureBlockReasonIn, isCodingSandboxBlock, rovaraWords, sameStopWords, stepEndedWords, stopWords, type Stop, WORKFLOW_HISTORY_REWRITTEN_MESSAGE, WORKFLOW_LEFTOVER_PROCESSES_MESSAGE, WORKFLOW_NO_CODE_CHANGE_MESSAGE, WORKFLOW_REVIEW_RESULT_INCOMPLETE_MESSAGE,
  WORKFLOW_RULE_FILES_UNVERIFIED_MESSAGE, WORKFLOW_SETUP_CHANGED_FILES_MESSAGE, WorkflowSnapshotSchema, WORKFLOW_MISSING_COMMITTED_SOURCE_EXPORT_REASON,
  BROWSER_RUNNER_WORDS, WORKFLOW_APPLICATION_ACCOUNTS_CHANGED_PREFIX, WORKFLOW_APPLICATION_RUNTIME_UNUSABLE_PREFIX, WORKFLOW_APPLICATION_SELECTION_CHANGED_PREFIX, blockWorkflow, createCandidateManifest, endWorkflowCiFixUnrelated, noChangeFindingsFrom, recordWorkflowVerification,
  submitWorkflowReview, workflowIsReviewOnly, workflowPullRequestTrees, workflowReviewRoles, workflowSelectedChecks,
  REVIEW_GATE_MARKER, ungatedBlockingFindings, change, reviewFindingBlocks, secondReviewBlockFinding, type CandidateRepository, type TransactItem, type UpdateOp, type WorkflowSnapshot,
  flakyHoldFactOf, branchConflictStopMessage, type WorkflowTestChanges,
} from "@agentx/contracts";
import { testStrengthFact } from "./mutation-check.js";
import { failedChecksStop, noteConflictFixFailed } from "../branch-sync/conflict-progress.js";
import { codeHostForRecord } from "../../plugins/routing.js";
import { recordCatch, recordCodeChanged } from "../decisions/change-tier.js";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import { alreadyFailingForResults } from "../proof/verification-result.js";
import { withFailingBeforeUnchanged } from "./failing-before.js";
import { isReapprovalStop, liveSteerChangeItems, liveSteerCodingStop, settleLiveSteerReapproval } from "../sessions/live-steer-reapproval.js";
import { DISPATCH_EXHAUSTED_ERROR } from "../task-flow/dispatch.js";
import { keepGoingStopOf } from "../task-flow/keep-going.js";
import { dispatchRowItem } from "../task-flow/dispatch-rows.js";
import type { StepOutcome } from "../task-flow/outcome.js";
import { toDocument, type OperationRecord, type TaskRecord } from "../task-flow/records.js";
import type { StoredSecondOpinion } from "../second-review/store.js";
import { blockTaskWorkflow, commitWorkflow, runDispatchRow } from "../task-flow/stage-machine.js";
import { iso, log } from "../task-flow/support.js";
import { approvedCodingPlan, planBaseRunsOf } from "./plan-input.js";
import { browserNotRunPart } from "./browser-evidence-part.js";
import { ledgerPartOf } from "./ledger-part.js";
import { DETECTED_CHECK_ID, recordDetectedChecks } from "./detected-checks.js";
import { excusableProposedIds, regressedCheckLabels, reportsOnlyToolStartupFailures, reportsOnlyUnavailableRuntime, reportsOnlyUnstartedServices, reviewOnlyMarks, verificationResultsOf, withDisputedChecks } from "./check-results.js";
import { applyTestChangeAnswers, builtTestChanges, withTestChanges } from "./test-change-gate.js";
import { reviewRunWasAutomatic } from "./review-origin.js";
import { testsRoundEndedItems, testsRoundEndedWorkflow, type TEST_STRENGTH_ENDED_WORDS } from "./test-strengthening.js";
import { enforceLoginBypass, withLoginBypass, withoutLoginBypassNones, type BuiltLoginBypass } from "./login-bypass-gate.js";
import { withBuildOutsidePlanNote } from "./tier-checks.js";
import { reportedDiffRead } from "./changed-files.js";
import { isNonCandidateRound, verifyWorkflowE2EEvidence } from "../e2e/verification.js";
import type { E2EVerificationDiagnostic } from "../e2e/authority.js";
import { SOURCE_TOO_LARGE_BLOCK_REASON, SOURCE_TOO_LARGE_CODE, readCandidateSourceExport, type CandidateSourceRef } from "../e2e/uploads.js";
import { GRAPH_NOT_CARRIED, GRAPH_RESULT_UNUSABLE, graphCandidateProblem, judgeGraphResult, progressAfterStoppedRun } from "../work-breakdown/results.js";

export interface Ended { status: "SUCCEEDED" | "FAILED" | "CANCELLED" | "INTERRUPTED"; error?: string | undefined; outcome?: StepOutcome | undefined; /** W-STOP: the spending limit that stopped the run (typed), when one did. */ stop?: Stop | undefined }

const recordOf = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {});

/**
 * Why a step stopped when its run did not finish: the block reason a failed result records. A run that FAILED because the worker could not take a snapshot of the changed code (after it repaired what it could and
 * tried again) says why, in one of the worker's fixed phrases (CANDIDATE_CAPTURE_REASONS). Any other end, and every INTERRUPTED or CANCELLED one whatever its error says, keeps the step's own words, which the stop
 * handling (WORKFLOW_CODING_STOPPED_REASONS, the owner-stopped sentences) reads.
 */
export function runEndedReason(mode: "IMPLEMENT" | "CHECKS" | "REVIEW", status: string, error?: string, stop?: Stop): string {
  const step = mode === "CHECKS" ? "verification retry" : mode === "REVIEW" ? "independent review" : "implementation";
  // Plain words (`The build step failed.`): the engine phrase it replaces (`implementation operation ended failed`) is still read from a task stored with it (`readStepEnd`).
  // A run a spending limit stopped says so and what to do (raise the limit, then Continue), never "failed": the typed stop travels beside the error and nothing reads the error's text.
  return (status === "FAILED" ? failedRunReason(mode, error) : undefined) ?? stepEndedWords(step, status, stop === undefined ? undefined : stopWords(stop));
}

/**
 * The fixed reason of a FAILED run the worker words itself: a coding run whose edits all hit Rovara's sandbox when it could not start (the worker's whole error is exactly WORKFLOW_CODING_SANDBOX_NOT_STARTED_ERROR,
 * compared whole, so no file name or tool output inside a longer error can make it), or a snapshot of the changed code the worker could not take.
 */
function failedRunReason(mode: "IMPLEMENT" | "CHECKS" | "REVIEW", error: string | undefined): string | undefined {
  if (mode === "IMPLEMENT" && error === WORKFLOW_CODING_SANDBOX_NOT_STARTED_ERROR) return WORKFLOW_BLOCK_REASONS.codingSandboxNotStarted;
  if (error?.includes(WORKFLOW_FILES_NOT_SAVED_MESSAGE) === true) return WORKFLOW_BLOCK_REASONS.filesNotSaved;
  return candidateCaptureBlockReasonIn(error);
}

/**
 * A review run the task's OWN limit stopped waits on the decision "Keep going?", as a planning step does (`blockStoppedStep`): its stop is the `keep_going` stop, whose words name that decision, so the task page, Slack and Linear offer Keep going and
 * never a Retry that the spent limit would refuse (beta 2026-12-15: a review at the task's $10.00 limit read "The review step failed" with a Retry reviews that did nothing). Any other end is as it was.
 */
const pausedAtOwnLimit = (ended: Ended): Ended => {
  const keepGoing = keepGoingStopOf(ended.stop);
  return keepGoing === undefined ? ended : { ...ended, stop: keepGoing };
};

/** The typed stop a block keeps, only while the block is that stop's own words (`workflowStopOf` reads it back by them). */
const stoppedAt = (ended: Ended, reason: string): { stop?: Stop } => (ended.stop !== undefined && sameStopWords(reason, ended.stop) ? { stop: ended.stop } : {});

/** A rerun of the checks that ran on other code than the code the task holds. */
export const CHECKED_OTHER_CODE_REASON = WORKFLOW_BLOCK_REASONS.checkedOtherCode;

/** Whether the workflow's candidate is the code the open pull requests hold now: every open pull request's head is the commit the candidate has for its repository (and at least one is open). */
export function candidateIsOnPullRequest(workflow: WorkflowSnapshot): boolean {
  const open = (workflow.pullRequests ?? []).filter((pullRequest) => pullRequest.state === "OPEN" || pullRequest.state === "UNKNOWN");
  return open.length > 0 && open.every((pullRequest) => pullRequest.headSha !== undefined
    && workflow.candidate?.repositories.some((repository) => repository.repositoryId === pullRequest.repositoryId && repository.commitSha === pullRequest.headSha) === true);
}

/** A blocked VERIFY or REVIEW is looked at by Rovara's own fixing right away (a row, committed with the block); anything else is for the owner. */
export function autofixRowFor(deps: TaskFlowDeps, taskId: string, next: WorkflowSnapshot, now: string, cause?: "run-lost" | "dispatch-exhausted"): TransactItem[] {
  if (next.stage === "VERIFY" && next.e2e?.required === true && next.e2e.failedRound === undefined) return [];
  // No card asks about files that are not saved: its words would say a retry cannot help, and Retry coding does. The block's own words say what to do.
  if (next.blockReason === WORKFLOW_BLOCK_REASONS.filesNotSaved) return [];
  return next.state === "BLOCKED" && (next.stage === "VERIFY" || next.stage === "REVIEW" || isCodingSandboxBlock(next)) ? [dispatchRowItem(deps, taskId, next.revision, "AUTOFIX", now, now, cause)] : [];
}

/** How a run that did not finish came to end, for Rovara's own fixing: a lost run, or a start tried until its budget ran out, is the infrastructure's (one automatic retry), never the code's. */
export function causeOfEnd(ended: Ended): "run-lost" | "dispatch-exhausted" | undefined {
  if (ended.error === DISPATCH_EXHAUSTED_ERROR) return "dispatch-exhausted";
  return ended.status === "INTERRUPTED" ? "run-lost" : undefined;
}

/**
 * Commits the workflow `next` with the row of the step that follows it, then starts that step now (the row is also found by the sweep if this process dies first). A task that moved on while
 * the result was read changes nothing.
 */
export async function commitAndContinue(deps: TaskFlowDeps, task: TaskRecord, next: WorkflowSnapshot, now: string, cause?: "run-lost" | "dispatch-exhausted", taskOps: readonly UpdateOp[] = [], fences: readonly TransactItem[] = []): Promise<void> {
  const following = next.stage === "VERIFY" && next.state === "WAITING" && next.e2e?.required === true ? [dispatchRowItem(deps, task.taskId, next.revision, "CHECKS", now)]
    : next.stage === "REVIEW" && next.state === "WAITING" ? [dispatchRowItem(deps, task.taskId, next.revision, "REVIEW", now)]
    : next.stage === "PULL_REQUEST" && next.state === "READY" ? [dispatchRowItem(deps, task.taskId, next.revision, "PUBLISH", now)]
    : autofixRowFor(deps, task.taskId, next, now, cause);
  const committed = await commitWorkflow(deps, task, next, [...fences, ...following], taskOps);
  const row = following[0];
  if (!committed || row === undefined || row.kind !== "put") return;
  const kind = row.item["kind"] as "CHECKS" | "REVIEW" | "PUBLISH" | "AUTOFIX";
  await runDispatchRow(deps, { taskId: task.taskId, workflowRevision: next.revision, kind }).catch((error: unknown) => log(deps, { event: "build_step.start_failed", taskId: task.taskId, kind, error: error instanceof Error ? error.name : "unknown" }));
}

/**
 * P6 (C9): ends a test-strengthening round where it began (`test-strengthening.ts`), in one commit with the milestone that says so. False (nothing written) when the workflow is not in such a round or it cannot be rewound, so
 * the caller blocks the step as it always did; a commit that loses a race with another change counts as ended (the task moved on, and this result changes nothing).
 */
export async function endTestsRound(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot, why: keyof typeof TEST_STRENGTH_ENDED_WORDS, now: string, fences: readonly TransactItem[] = []): Promise<boolean> {
  const rewound = await testsRoundEndedWorkflow(deps, task, workflow);
  if (rewound === undefined) return false;
  await commitAndContinue(deps, task, rewound, now, undefined, [], [...fences, ...testsRoundEndedItems(deps, task, workflow, rewound, why)]);
  log(deps, { event: "build_step.test_strengthening_ended", taskId: task.taskId, why });
  await Promise.resolve(deps.milestones?.deliver(task.taskId)).catch(() => undefined);
  return true;
}

// ---- coding, and a rerun of the checks

export function blockReasonOfFailedRun(mode: "IMPLEMENT" | "CHECKS", ended: Ended, workflow: WorkflowSnapshot): string {
  const error = ended.error;
  // The owner's live message asked for a change outside the approved plan, so coding stopped: the owner decides (Revise the plan when the plan can take it in, else Retry coding or a new task).
  if (mode === "IMPLEMENT" && isReapprovalStop(error)) return liveSteerCodingStop(workflow, error);
  // A worker that has not been replaced yet words it with the old name.
  if (rovaraWords(error)?.includes(WORKFLOW_HISTORY_REWRITTEN_MESSAGE) === true) return WORKFLOW_HISTORY_REWRITTEN_MESSAGE;
  if (error?.includes(WORKFLOW_NO_CODE_CHANGE_MESSAGE) === true) return WORKFLOW_BLOCK_REASONS.noCodeChanged;
  // The checks' rerun could not first stop the programs earlier work left running, so no check ran: a person decides (nothing sends it back or retries it by itself).
  if (error?.includes(WORKFLOW_LEFTOVER_PROCESSES_MESSAGE) === true) return WORKFLOW_BLOCK_REASONS.leftoverProcesses;
  // The checks' fresh dev container ran its setup and that changed the project's files: the checks did not run on them.
  if (error?.includes(WORKFLOW_SETUP_CHANGED_FILES_MESSAGE) === true) return WORKFLOW_BLOCK_REASONS.setupChangedFiles;
  // BROWSER-SKIP-HONESTY: the dispatch ended the checks because the worker lists no browser checks: the words are kept (behind the runtime prefix, which keeps the owner's actions: retry, and no send-back to coding).
  if (mode === "CHECKS" && error === BROWSER_RUNNER_WORDS.workerNotRun) return `${WORKFLOW_APPLICATION_RUNTIME_UNUSABLE_PREFIX}${BROWSER_RUNNER_WORDS.workerNotRun}`;
  return runEndedReason(mode, ended.status, error, ended.stop);
}

/** The confirmation that each starting commit is real history at the host the repository names, before the first pin. A repository whose host is not registered here is refused. */
async function confirmStartingCommits(deps: TaskFlowDeps, task: TaskRecord, candidate: ReturnType<typeof createCandidateManifest>): Promise<void> {
  if (deps.codeHosts === undefined) return;
  const project = await deps.projects.revision(task.project, task.startingRevision);
  for (const repository of candidate.repositories) {
    const definition = project?.definition.repositories.find((entry) => entry.name === repository.repositoryId);
    if (definition === undefined) throw new Error("candidate repository is not registered");
    const host = codeHostForRecord(deps.codeHosts, definition);
    await host.tree({ url: definition.url }, repository.baseCommitSha as string, { orgId: deps.companyId });
  }
}

function checkedStartingBase(task: TaskRecord, workflow: WorkflowSnapshot, candidate: ReturnType<typeof createCandidateManifest>) {
  if (candidate.repositories.some((repository) => repository.baseCommitSha === undefined)) return { ok: false as const, reason: WORKFLOW_BLOCK_REASONS.startUnrecorded, detail: "candidate has no base commit" };
  const base = workflow.reviewBase ?? task.preparedBase;
  if (base === undefined) return { ok: false as const, reason: WORKFLOW_BLOCK_REASONS.startUnrecorded, detail: "the task has no prepared base commit" };
  if (candidate.repositories.some((repository) => base.find((entry) => entry.repositoryId === repository.repositoryId)?.baseCommitSha !== repository.baseCommitSha)) {
    return { ok: false as const, reason: WORKFLOW_BLOCK_REASONS.startChanged, detail: "candidate base commit differs from the task's base" };
  }
  return { ok: true as const, base };
}

function requiredApplicationVerifierAvailable(deps: TaskFlowDeps, workflow: WorkflowSnapshot): boolean {
  return workflow.e2e?.required !== true || (deps.e2e !== undefined && deps.applicationE2E !== undefined);
}

async function queueApplicationChecks(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot, candidate: ReturnType<typeof createCandidateManifest>, reviewBase: NonNullable<WorkflowSnapshot["reviewBase"]>, now: string): Promise<boolean> {
  if (workflow.e2e?.required !== true) return false;
  const { qualifiedRound: _qualified, failedRound: _failed, displayRef: _display, currentRoundId: _round, ...e2e } = workflow.e2e;
  void _qualified; void _failed; void _display; void _round;
  const next = WorkflowSnapshotSchema.parse({ ...workflow, revision: workflow.revision + 1, stage: "VERIFY", state: "WAITING", updatedAt: now,
    candidate, reviewBase, e2e: { ...e2e, currentGroupRunIds: [] } });
  await commitAndContinue(deps, task, next, now);
  return true;
}

async function withApplicationDisplay(deps: TaskFlowDeps, task: TaskRecord & { workflow: WorkflowSnapshot }, operation: OperationRecord, next: WorkflowSnapshot): Promise<WorkflowSnapshot> {
  if (operation.workflowMode !== "CHECKS" || deps.applicationE2E === undefined || next.e2e === undefined) return next;
  const displayRef = await deps.applicationE2E.results.project(task, operation, "SUCCEEDED");
  return displayRef === undefined ? next : WorkflowSnapshotSchema.parse({ ...next, e2e: { ...next.e2e, displayRef } });
}

/** An ordered run that stopped marks the item it was on as unknown, so a retry resumes only from what was acknowledged as done. */
function withStoppedRunProgress(blocked: WorkflowSnapshot, run: { workflow: WorkflowSnapshot; operation: OperationRecord; mode: "CHECKS" | "IMPLEMENT"; now: string }): WorkflowSnapshot {
  const { workflow, operation, mode, now } = run;
  const marked = mode === "IMPLEMENT" ? progressAfterStoppedRun(workflow, operation, now) : workflow.workflowDependenciesProgress ?? [];
  return marked.length > (workflow.workflowDependenciesProgress ?? []).length ? WorkflowSnapshotSchema.parse({ ...blocked, workflowDependenciesProgress: marked }) : blocked;
}

/** The recorded results of a round's checks. The plan's own prediction for each proposed check decides which may still read "already failing" (a plan that cannot be read predicts nothing: only a run of the test suite qualifies). */
async function measuredResultsOf(deps: TaskFlowDeps, task: Pick<TaskRecord, "project" | "taskId">, workflow: WorkflowSnapshot, selected: ReturnType<typeof workflowSelectedChecks>, entries: Parameters<typeof verificationResultsOf>[1]): Promise<ReturnType<typeof verificationResultsOf>> {
  const proposed = workflow.checkPolicy?.proposed ?? [];
  const predicted = proposed.length === 0 ? undefined : (await approvedCodingPlan(deps.artifacts, workflow).catch(() => undefined))?.structured?.checks?.expectOnBase;
  // The detected test commands (`detected-<n>`, recorded as proposed checks of the task) count as passed only when their output shows tests ran, in this round as in the build that first ran them.
  const detected = new Set(proposed.filter((check) => DETECTED_CHECK_ID.test(check.id)).map((check) => check.id));
  // The proposed checks the plan's own dry run could not run on the unchanged code: a broken build the same on both sides is the environment's, not the change's (`verificationResultsOf`). Read only when a proposed check exists.
  const baseRuns = proposed.length === 0 ? {} : await planBaseRunsOf(deps.artifacts, workflow).catch(() => ({}));
  const brokenOnBase = new Set(Object.entries(baseRuns).filter(([, ran]) => ran === "broken").map(([id]) => id));
  const results = verificationResultsOf(selected, entries, new Set(proposed.map((check) => check.id)), excusableProposedIds(proposed, predicted), detected, brokenOnBase);
  // A failed check that fails only on tests the stored baseline says failed before is "failing before, unchanged": it does not stop the task. The baseline is read only when such a check exists (and only while the four results are on).
  const maybeOld = results.some((result) => result.status === "FAILED" && result.alreadyFailing !== true && result.broken !== true && result.programNotFound !== true && result.neverStarted !== true);
  if (!maybeOld) return results;
  const baseline = await alreadyFailingForResults({ store: deps.store, now: () => (deps.now?.() ?? new Date()).getTime() }, { companyId: deps.companyId, project: task.project, taskId: task.taskId });
  const mustFail = new Set(Object.entries(predicted ?? {}).filter(([, expected]) => expected === "fail").map(([id]) => id));
  return withFailingBeforeUnchanged(results, entries, baseline, mustFail);
}

/**
 * After a coding run or a rerun of the checks ended. Failed: the step blocks with a reason the owner reads. Succeeded: the code it ended on is the candidate; its checks are read against the
 * plan's policy and, when every selected check passed on that very code, the reviews are due. Anything the report does not prove blocks the step with its own reason.
 */
/** A coding run or a rerun of the checks that did not succeed: the step blocks with the reason the owner reads (a strengthening round ends instead, P6). */
async function recordFailedBuild(deps: TaskFlowDeps, task: TaskRecord, input: { workflow: WorkflowSnapshot; operation: OperationRecord; ended: Ended; mode: "IMPLEMENT" | "CHECKS"; now: string; reported: Record<string, unknown> }): Promise<void> {
  const { workflow, operation, ended, mode, now, reported } = input;
  // P6 (C9): a strengthening round whose coding run did not finish ends where it began; the pull request is as it was and nobody is asked.
  if (await endTestsRound(deps, task, workflow, "run", now)) return;
  // A coding run that left the code as it was reports what it found (redacted and bounded again here); it is kept only with that stop.
  const reason = blockReasonOfFailedRun(mode, ended, workflow);
  const blocked = withStoppedRunProgress(blockWorkflow(workflow, reason, now, { noChangeFindings: noChangeFindingsFrom(reported["noChangeFindings"]), ...stoppedAt(ended, reason) }), { workflow, operation, mode, now });
  const settle = (): Promise<number> => settleLiveSteerReapproval({ store: deps.store, ...(deps.now === undefined ? {} : { now: deps.now }), ...(deps.log === undefined ? {} : { log: deps.log }) }, task, ended.error);
  // The owner's message ids are kept with the block that offers Revise the plan, in the same transaction, so a card that offers it always has its record.
  const kept = mode === "IMPLEMENT" ? liveSteerChangeItems(task.taskId, blocked, ended.error, now) : [];
  if (kept.length > 0) {
    if (await commitWorkflow(deps, task, blocked, kept)) await settle();
    return;
  }
  await commitAndContinue(deps, task, blocked, now, causeOfEnd(ended));
  if (mode === "IMPLEMENT" && isReapprovalStop(ended.error)) await settle();
}

/** Why a strengthening round's code could not be recorded as checked, in the words of its end (`TEST_STRENGTH_ENDED_WORDS`). */
const testsRoundWhyOf = (failure: string | undefined): keyof typeof TEST_STRENGTH_ENDED_WORDS =>
  (failure === WORKFLOW_BLOCK_REASONS.fixChangedNothing ? "nothing" : failure === WORKFLOW_BLOCK_REASONS.unplannedTestChanges ? "existingTests" : "checks");

export async function recordBuilt(deps: TaskFlowDeps, task: TaskRecord, operation: OperationRecord, ended: Ended): Promise<void> {
  const workflow = task.workflow;
  const mode = operation.workflowMode === "CHECKS" ? "CHECKS" as const : "IMPLEMENT" as const;
  // The result counts only while the task waits for exactly this run; a late one changes nothing.
  if (workflow === undefined || operation.workflowRevision === undefined || workflow.revision !== operation.workflowRevision || workflow.state !== "RUNNING") return;
  if (workflow.stage !== (mode === "CHECKS" ? "VERIFY" : "IMPLEMENT")) return;
  if (ended.status === "CANCELLED") return;
  const now = iso(deps);
  const reported = recordOf(ended.outcome?.kind === "built" ? ended.outcome.result : undefined);
  if (ended.status !== "SUCCEEDED") {
    await recordFailedBuild(deps, task, { workflow, operation, ended, mode, now, reported });
    return;
  }

  const checks = CheckReportSchema.safeParse(reported["checks"]);
  // A build that ran the test commands Rovara detected (it was sent them because no check was selected and the builder's own were not replayable) records them as checks of the task before anything reads the report (detected-checks.ts).
  const detected = recordDetectedChecks(mode, workflow, operation, checks);
  // 2.5: the checks the coder says are themselves wrong (its own words, fixed ids only); a CHECKS rerun keeps what the last coding run said.
  const policied = withDisputedChecks(detected, reported["disputedChecks"], mode);
  // The record that is blocked while the checks are recorded: recording a verification starts from a blocked VERIFY.
  const verifying = { ...blockWorkflow(policied, "candidate checks are being recorded", now), stage: "VERIFY" as const };
  let failure: string = WORKFLOW_BLOCK_REASONS.checksUnconfirmed;
  let detail: string | undefined;
  let regressedChecks: string[] | undefined;
  // Plan-checked test changes: what the task keeps about the existing tests this code changed, and whether the coder is given its one extra turn.
  let testChanges: WorkflowTestChanges | undefined;
  // N4: what the task keeps about a login bypass its change added (written, `null` to drop, undefined to leave as it is), and the one extra turn or the final stop that follows it.
  let loginBypass: BuiltLoginBypass["record"];
  let failedE2ERound: NonNullable<NonNullable<WorkflowSnapshot["e2e"]>["failedRound"]> | undefined;
  let e2eFences: TransactItem[] = [];
  let passedRound = false;
  let next: WorkflowSnapshot;
  // Ordered work (spec 059): the run's result must be the approved run's, item by item, before any of its code is believed.
  const judged = mode === "IMPLEMENT" ? judgeGraphResult(operation, workflow, reported) : undefined;
  try {
    if (judged?.binding !== undefined && (!judged.valid || !judged.complete)) { failure = GRAPH_RESULT_UNUSABLE; throw new Error(failure); }
    // The one run that may go without a graph is a CI, conflict or feedback fix (the worker protocol forbids a fix to carry one), and then only when the workflow names a different run as carrying the graph.
    // Every start that carries a binding writes that run's id onto the workflow in the same transaction as the operation, so a fix keeps the first build's id. Any other unbound run still blocks.
    if (mode === "IMPLEMENT" && judged?.binding === undefined && workflow.workflowDependenciesApproval !== undefined && workflow.stage === "IMPLEMENT"
      && !(workflow.fixSource !== undefined && workflow.workflowDependenciesOperationId !== undefined && workflow.workflowDependenciesOperationId !== operation.id)) {
      failure = GRAPH_NOT_CARRIED; throw new Error(failure);
    }
    if (mode === "CHECKS" && workflow.stage !== "VERIFY") { failure = WORKFLOW_BLOCK_REASONS.checkRetryStale; throw new Error("verification retry stage changed"); }
    if (!checks.success) { failure = WORKFLOW_BLOCK_REASONS.checkReportUnreadable; throw new Error("invalid check report"); }
    // Review only: the approved plan and the project select no check, so "no checks ran" is the expected report. A task with no stored policy is never this.
    const reviewOnly = workflowIsReviewOnly(policied.checkPolicy);
    if (reviewOnly && checks.data.status === "regression") {
      failure = WORKFLOW_BLOCK_REASONS.regressionFound; detail = checks.data.status; regressedChecks = regressedCheckLabels(checks.data.checks);
      throw new Error("a rerun test regressed");
    }
    // A report whose every check could not run for want of services Rovara could not start (or because Rovara's own sandbox could not start) is not a runner that failed: each check reads "couldn't run" with the reason (recordedResultOf), and the step goes on.
    if (checks.data.status === "not_verified" && !reviewOnly && !reportsOnlyUnstartedServices(checks.data.checks) && !reportsOnlyToolStartupFailures(checks.data.checks) && !reportsOnlyUnavailableRuntime(checks.data.checks)) {
      failure = checks.data.notVerifiedReason === "no_checks" ? WORKFLOW_BLOCK_REASONS.noChecksConfigured : WORKFLOW_BLOCK_REASONS.checkRunnerFailed;
      detail = checks.data.notVerifiedReason ?? checks.data.status;
      throw new Error("checks were not verified");
    }
    const project = await deps.projects.revision(task.project, task.startingRevision);
    if (project === undefined) throw new Error("the project revision is gone");
    const expectedRepositories = project.definition.repositories.map((repository) => repository.name).sort();
    const candidate = createCandidateManifest((Array.isArray(reported["workflowCandidateRepositories"]) ? reported["workflowCandidateRepositories"] : []) as CandidateRepository[]);
    const checkedCandidate = createCandidateManifest((Array.isArray(reported["workflowCheckCandidateRepositories"]) ? reported["workflowCheckCandidateRepositories"] : []) as CandidateRepository[]);
    // The result must bind the final combined candidate: its digest, and the tree of the last item (in parallel, of the last part merged).
    const graphProblem = judged === undefined ? undefined : graphCandidateProblem(judged, candidate);
    if (graphProblem !== undefined) { failure = graphProblem; throw new Error(failure); }
    if (candidate.repositories.map((repository) => repository.repositoryId).sort().join("\n") !== expectedRepositories.join("\n")) { failure = WORKFLOW_BLOCK_REASONS.repositoriesIncomplete; throw new Error("candidate repositories are incomplete"); }
    // The browser and API checks: the committed source of this code must be on file, and a candidate's round must be verified by the broker before the checks can pass.
    let e2eQualification: ReturnType<typeof qualificationOf> | undefined;
    if (!requiredApplicationVerifierAvailable(deps, workflow)) {
      failure = "Required application checks are unavailable in this install."; throw new Error(failure);
    }
    if (workflow.e2e?.required === true && deps.e2e !== undefined) {
      if (mode === "IMPLEMENT") {
        const ref = (operation as OperationRecord & { candidateSourceRef?: CandidateSourceRef }).candidateSourceRef;
        const exported = ref === undefined || ref.candidateDigest !== candidate.digest ? undefined : await readCandidateSourceExport({ objects: deps.e2e.objects }, ref);
        if (exported === undefined) {
          failure = (operation as OperationRecord & { candidateSourceRefused?: unknown }).candidateSourceRefused === SOURCE_TOO_LARGE_CODE ? SOURCE_TOO_LARGE_BLOCK_REASON : WORKFLOW_MISSING_COMMITTED_SOURCE_EXPORT_REASON;
          throw new Error(failure);
        }
      } else {
        const round = operation.workflowE2EAdmission;
        if (isNonCandidateRound(round)) throw new Error("a baseline, replay or grounding round is never a candidate's checks");
        if (workflow.e2e.currentGroupRunIds.length === 0 || workflow.e2e.currentRoundId === undefined || round === undefined || operation.workflowE2EEvidenceRef === undefined) {
          failure = "the current candidate-bound E2E round or its private evidence is missing"; throw new Error(failure);
        }
        const diagnostic: E2EVerificationDiagnostic = {};
        // The operation's stored record still says RUNNING: this is the one callback that ends it, and only a run that succeeded reaches verification.
        const verdict = await verifyWorkflowE2EEvidence(deps.e2e, operation, task, candidate, undefined, diagnostic, { terminalStatus: "SUCCEEDED" });
        e2eFences = diagnostic.authorityChecks ?? [];
        if (e2eFences.length === 0) {
          const why = diagnostic.application === true ? diagnostic.reason?.slice(0, 240) : undefined;
          failure = diagnostic.application === true && diagnostic.authorityEvaluated !== true && why !== undefined ? `admitted E2E evidence is incomplete or unknown (${why})`
            : diagnostic.runtimeChange === "requalified" && why !== undefined ? `${WORKFLOW_APPLICATION_SELECTION_CHANGED_PREFIX}${why}`
            : diagnostic.runtimeChange === "unusable" && why !== undefined ? `${WORKFLOW_APPLICATION_RUNTIME_UNUSABLE_PREFIX}${why}`
            : diagnostic.runtimeChange === "accounts" && why !== undefined ? `${WORKFLOW_APPLICATION_ACCOUNTS_CHANGED_PREFIX}${why}`
            : `current E2E authority snapshot could not be fenced at terminal persistence${why === undefined ? "" : ` (${why})`}`;
          throw new Error(failure);
        }
        if (verdict !== "PASS") {
          if (verdict === "FAILED") {
            failedE2ERound = { status: "FAILED", candidateDigest: candidate.digest, roundId: round.roundId, groupRunIds: [...round.groupRunIds],
              admissionSha256: round.admissionRef.sha256, evidenceSha256: operation.workflowE2EEvidenceRef.sha256 };
          }
          failure = verdict === "FAILED" ? "one or more admitted E2E groups failed" : `admitted E2E evidence is incomplete or unknown${diagnostic.reason === undefined ? "" : ` (${diagnostic.reason})`}`;
          throw new Error(failure);
        }
        e2eQualification = qualificationOf(workflow, candidate.digest, round, operation.workflowE2EEvidenceRef.sha256);
      }
    }
    // A rerun of the checks is of the code the task already has: other code under the same checks (the merge of the base the host shows is not the code the worker's workspace holds, say) is not it.
    if (mode === "CHECKS" && workflow.candidate !== undefined && candidate.digest !== workflow.candidate.digest) { failure = CHECKED_OTHER_CODE_REASON; throw new Error("the checks ran on other code than the candidate"); }
    // N4: a change that adds a way to skip sign-in outside the tests is never checked further, reviewed or opened (the same for a fix to an open pull request): the coder's one turn to remove it, then the final stop.
    await enforceLoginBypass(deps, task, workflow, candidate.digest, { record: (record) => { loginBypass = record; }, failure: (reason) => { failure = reason; } });
    // An approved fix to an open pull request that leaves every repository's code as the pull request holds it changed nothing: there is nothing to check again or push.
    const pullRequestTrees = workflowPullRequestTrees(workflow);
    // Not a Send back from the recheck of a merge of the base (no fix is under way and the candidate is what the pull requests hold): that coding run exports the merged code so its checks (E2E included)
    // can run on it, and it may leave the code as it is.
    const sentBackFromRecheck = workflow.fixSource === undefined && candidateIsOnPullRequest(workflow);
    if (mode === "IMPLEMENT" && pullRequestTrees !== undefined && !sentBackFromRecheck && candidate.repositories.every((repository) => pullRequestTrees.get(repository.repositoryId) === repository.treeSha)) {
      failure = WORKFLOW_BLOCK_REASONS.fixChangedNothing; throw new Error("the fix left the pull request's code as it was");
    }
    if (checkedCandidate.digest !== candidate.digest) { failure = WORKFLOW_BLOCK_REASONS.codeChangedAfterChecks; throw new Error("checked candidate is stale"); }
    // Reviewers judge the change from the task's base, so every repository must say where it started, and it must be where preparation checked out.
    const pinnedBase = workflow.reviewBase;
    const starting = checkedStartingBase(task, workflow, candidate);
    if (!starting.ok) { failure = starting.reason; throw new Error(starting.detail); }
    const expectedBase = starting.base;
    // Before the first pin, the code host has each starting commit, so the base is real history and not a local commit.
    if (pinnedBase === undefined) {
      try { await confirmStartingCommits(deps, task, candidate); } catch (error) { failure = WORKFLOW_BLOCK_REASONS.startUnconfirmed; throw error; }
    }
    // The worker reports the readiness commands it was sent as `readiness:<index>`, in the order of the selected checks; agent-claimed entries never stand in for them, and a missing one is unknown.
    const selected = workflowSelectedChecks(policied.checkPolicy);
    const measured = await measuredResultsOf(deps, task, policied, selected, checks.data.checks);
    // TE-C6 (switch ROVARA_FLAKY_RERUN, 9d's decision): a check that failed ONLY on tests that passed on the worker's one rerun is recorded as passed for VERIFY, and the workflow carries the fact that B5's hold reads (the draft
    // stays a draft). Any other failure, a timeout, a check that did not run or one whose command could not run stays FAILED, exactly as before; without the seam nothing changes.
    let flakyFact: ReturnType<typeof flakyHoldFactOf>;
    let results = measured;
    if (deps.flakyChecks !== undefined && measured.some((result) => result.status === "FAILED" && result.broken !== true && result.programNotFound !== true && result.neverStarted !== true)) {
      const flaky = await deps.flakyChecks({ task, operation, candidateDigest: candidate.digest, checks: checks.data.checks }).catch(() => undefined);
      if (flaky !== undefined && flaky.byCheck.size > 0) {
        const excused: Array<readonly string[]> = [];
        results = measured.map((result, index) => {
          const ids = flaky.byCheck.get(`readiness:${String(index)}`);
          if (ids === undefined || result.status !== "FAILED" || result.broken === true || result.programNotFound === true || result.neverStarted === true) return result;
          excused.push(ids);
          return { checkId: result.checkId, status: "PASS" as const };
        });
        flakyFact = flakyHoldFactOf(excused, flaky.baseFlaky);
      }
    }
    if (results.length === 0 && !reviewOnly) { failure = WORKFLOW_BLOCK_REASONS.noCheckResults; throw new Error("there are no selected check results"); }
    if (mode === "IMPLEMENT" && await queueApplicationChecks(deps, task, workflow, candidate, expectedBase, now)) {
      // The code is not final until its application checks pass, so no evidence is kept for it now; the run's browser-evidence hand-off is dropped instead of left to expire.
      await deps.keepEvidence?.({ task, operation, workflow, candidateDigest: candidate.digest, checks: checks.data.checks, dropBrowserUploadOnly: true }).catch(() => undefined);
      return;
    }
    next = recordWorkflowVerification(verifying, {
      candidate,
      checks: { candidateDigest: candidate.digest, producer: "agentx-worker-checks", environmentId: task.workspaceId, recordedAt: now, results, ...reviewOnlyMarks(reviewOnly, checks.data) },
      now,
      ...(e2eQualification === undefined ? {} : { e2eQualification }),
      ...(flakyFact === undefined ? {} : { flakyOnChange: flakyFact }),
    });
    // "Test strength": what the worker's automatic mutation check did for exactly this code (informational: the verdict above never reads it).
    next = { ...next, ...testStrengthFact(mode, reported, candidate.digest, operation.mutationUnsupported === true) };
    // The verdict is a recorded pass of this round's browser checks (not merely a round that passed before something else stopped the step).
    passedRound = e2eQualification !== undefined;
    // Other code than the task held before: every review that already ran has seen code change after it (the catch counters' third number).
    if (workflow.candidate !== undefined && workflow.candidate.digest !== candidate.digest) {
      const changed = recordCodeChanged(next.flow);
      if (changed !== undefined) next = { ...next, flow: changed };
    }
    // Proof and evidence (lane L12): the verification is recorded, so the run's evidence is assembled for this code. Informational and bounded; a fault changes nothing.
    await deps.keepEvidence?.({ task, operation, workflow, candidateDigest: candidate.digest, checks: checks.data.checks, ...await browserNotRunPart(deps, task, workflow, operation), ...await ledgerPartOf(deps, task, workflow, operation) }).catch((error: unknown) => log(deps, { event: "build_step.evidence_not_kept", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" }));
    // Plan-checked test changes: judged once per code (see `builtTestChanges`). A change the plan did not name, before the coder's one extra turn, blocks here as a code fault: the send-back that follows is that turn.
    const testJudged = await builtTestChanges(deps, task, workflow, candidate.digest, reported);
    testChanges = testJudged?.record;
    if (testJudged?.turn === true) { failure = WORKFLOW_BLOCK_REASONS.unplannedTestChanges; throw new Error("the change touches existing tests the plan did not name"); }
    next = withTestChanges(next, testChanges);
    next = withLoginBypass(next, loginBypass);
    // The code files this build changed that the plan did not name: a note for the reviewers and the pull request description, known before any pull request exists (the later tier read keeps it up to date). Never blocks.
    next = await withBuildOutsidePlanNote(deps, task, next, await reportedDiffRead(deps, task.workspaceId).catch(() => undefined));
  } catch (error) {
    log(deps, { event: "build_step.verification_blocked", taskId: task.taskId, operationId: operation.id, errorName: error instanceof Error ? error.name : "unknown", reason: failure, ...(detail === undefined ? {} : { detail }) });
    // P6 (C9): a strengthening round whose code could not be recorded as checked (it changed nothing, the checks could not be read, ...) ends where it began instead of blocking the task on an extra.
    if (await endTestsRound(deps, task, workflow, testsRoundWhyOf(failure), now, e2eFences)) return;
    if (failure === WORKFLOW_BLOCK_REASONS.fixChangedNothing && workflow.fixSource === "ci") {
      // A round for failing CI that left the code as the pull request holds it: the failure is not this change's, so a person is asked to look (the round stays counted).
      next = endWorkflowCiFixUnrelated(workflow, now);
    } else {
      next = failure === WORKFLOW_BLOCK_REASONS.fixChangedNothing ? blockWorkflow(workflow, failure, now)
        : blockWorkflow(verifying, failure, now, { ...(regressedChecks === undefined ? {} : { regressedChecks }), ...(failedE2ERound === undefined ? {} : { failedE2ERound }) });
      next = withLoginBypass(withTestChanges(next, testChanges), loginBypass);
    }
    // PR-SYNC-3: a conflict fix that failed the project's checks the second time is given up (no third paid try).
    next = await conflictFixStop(deps, task.taskId, workflow, failure, now, next);
  }
  // The rows the E2E verdict stands on ride in the same transaction: if any of them moved after it was judged, the verdict is not recorded.
  next = await withApplicationDisplay(deps, { ...task, workflow }, operation, next);
  await commitAndContinue(deps, task, next, now, undefined, [], e2eFences);
  // Browser testing: a passed browser check renews the project's near-expiry test accounts. After the verdict is committed (its fence reads those rows), best effort, and never part of the verdict.
  await renewAfterPassedRound(deps, { ...task, workflow }, passedRound);
}

/**
 * PR-SYNC-3: the checks of a conflict fix failed (`blocked` is what the failure is blocked as). The failure is counted for the round (conflict-progress.ts); the second one makes the block the conflict stop (the same stage and
 * state as the failure, so an older release reads exactly what it always read: only the words differ; a Retry of it is refused in words, retry.ts), the first leaves `blocked` as it is for a person's Retry. Every other fix, a
 * round that changed nothing leave `blocked` as it is; a failure that could not be counted gives the `unreadable` stop.
 */
export async function conflictFixStop(deps: TaskFlowDeps, taskId: string, workflow: WorkflowSnapshot, failure: string, now: string, blocked: WorkflowSnapshot): Promise<WorkflowSnapshot> {
  if (workflow.fixSource !== "conflict" || failure === WORKFLOW_BLOCK_REASONS.fixChangedNothing) return blocked;
  const run = await noteConflictFixFailed(deps.store, taskId);
  // A failure that cannot be counted fails CLOSED: no Retry is offered for a fix whose failures nothing counts (the unreadable words), as for the history of rounds.
  if (run !== undefined && failedChecksStop(run) === undefined) return blocked;
  // The words name "the base branch": this block is written where the tracking item (and its base's name) is not at hand.
  return { ...blocked, blockReason: branchConflictStopMessage("", run === undefined ? "unreadable" : "checks").slice(0, 500), updatedAt: now };
}

/** Browser testing: after a PASSED round's verdict is committed, the project's near-expiry test accounts are renewed. Best effort; it never changes a verdict. */
async function renewAfterPassedRound(deps: TaskFlowDeps, task: TaskRecord & { workflow: WorkflowSnapshot }, passed: boolean): Promise<void> {
  await Promise.resolve(passed ? deps.applicationE2E?.accountRenewal?.afterPassedRound(task) : undefined).catch(() => undefined);
}

/** What a passing candidate round records on the workflow: the digests the approval fixed and the round's own references. */
function qualificationOf(workflow: WorkflowSnapshot, candidateDigest: string, round: NonNullable<OperationRecord["workflowE2EAdmission"]>, evidenceSha256: string) {
  const admitted = workflow.e2e;
  if (admitted === undefined) throw new Error("trusted E2E aggregate references are unavailable");
  return { candidateDigest, contractDigest: admitted.contractDigest, policyDigest: admitted.policyDigest, bundleDigest: admitted.bundleDigest, executionPlanDigest: admitted.executionPlanDigest,
    roundId: round.roundId, groupRunIds: [...round.groupRunIds], admissionSha256: round.admissionRef.sha256, evidenceSha256 };
}

// ---- reviews

/**
 * After the reviews ended. Failed: the step blocks (the owner's Retry, or Rovara's own one automatic retry, runs it again). Succeeded: every report must be for this very code, from this very
 * run, and exactly the reviews the step asked for; each is recorded with the engine's own transition. Passed reviews make the pull request due; findings block the step.
 */
export async function recordReviewed(deps: TaskFlowDeps, task: TaskRecord, operation: OperationRecord, endedRun: Ended): Promise<void> {
  const ended = pausedAtOwnLimit(endedRun);
  const workflow = task.workflow;
  if (workflow === undefined || operation.workflowRevision === undefined || workflow.revision !== operation.workflowRevision || workflow.state !== "RUNNING" || workflow.stage !== "REVIEW") return;
  if (ended.status === "CANCELLED") return;
  const now = iso(deps);
  if (ended.status !== "SUCCEEDED") {
    // A review that stopped because its base rule files could not be verified says so; the programs earlier work left running could not be stopped: its own reason; any other stop keeps the generic one.
    const reason = ended.error?.includes(WORKFLOW_RULE_FILES_UNVERIFIED_MESSAGE) === true ? WORKFLOW_BLOCK_REASONS.ruleFilesUnverified
      : ended.error?.includes(WORKFLOW_LEFTOVER_PROCESSES_MESSAGE) === true ? WORKFLOW_BLOCK_REASONS.leftoverProcesses
      : runEndedReason("REVIEW", ended.status, ended.error, ended.stop);
    await commitAndContinue(deps, task, blockWorkflow(workflow, reason, now, stoppedAt(ended, reason)), now, causeOfEnd(ended));
    return;
  }
  const reported = recordOf(ended.outcome?.kind === "reviewed" ? ended.outcome.result : undefined);
  let reviewFailure = "independent candidate review was invalid, incomplete, or stale";
  let next: WorkflowSnapshot;
  // Second review: the second reviewer ran INSIDE this operation. Its report is not among the reviews below (the worker writes it under its own result key), so it cannot clear or fail a first review.
  // An `on` opinion that blocks is handed to the reviews' own transition, so it decides the move whenever the first reviews cleared. The opinion and the block are stored in this same write. `null`: an opinion of
  // earlier code is dropped; undefined: nothing to write.
  let secondOpinion: StoredSecondOpinion | null | undefined;
  try {
    const reviews = reported["workflowReviews"];
    if (!Array.isArray(reviews)) throw new Error("review result has an invalid report collection");
    const candidate = createCandidateManifest((Array.isArray(reported["workflowCandidateRepositories"]) ? reported["workflowCandidateRepositories"] : []) as CandidateRepository[]);
    if (workflow.candidate?.digest !== candidate.digest) throw new Error("review result is stale, incomplete, or came from another operation");
    // What the workflow keeps of a report: neither the same-model flag (the broker's own record of the dispatch, never the worker's say) nor the model-failure sentence. The workflow's review
    // record is strict, so a key a build that does not know it would fail after a rollback.
    const reportsAsGiven = reviews.map((review) => {
      const { sameModelAsBuild: _reported, modelFailure: _failure, gate: _reportedGate, reviewGate: _reportedMarker, ...report } = recordOf(review);
      void _reported; void _failure; void _reportedGate; void _reportedMarker;
      // No silent weak gate: this broker marks every report it records as made under the gate (`REVIEW_GATE_MARKER`); whether its findings are notes is then read from the model the report records (`reviewGateOfReport`).
      // A report recorded before this build has no marker and keeps its original blocking meaning. A worker's own `gate` or marker is dropped: only the broker writes it.
      return withoutLoginBypassNones({ ...report, reviewGate: REVIEW_GATE_MARKER });
    });
    // Plan-checked test changes: when the code review was asked about test changes the plan did not name, its answers are read and its findings set right here (a no, or no answer, is a blocking finding).
    const answered = applyTestChangeAnswers(workflow, candidate.digest, reportsAsGiven, !reviewRunWasAutomatic(operation.requestId, { taskId: task.taskId, runningRevision: workflow.revision, candidateDigest: candidate.digest }));
    const kept = answered.reports;
    // A new review of this code starts without the earlier second review's block (the new opinion sets it again if it blocks). The test-change record after the answers is part of what the reviews are recorded on: a review
    // left blocked by an unanswered test change says so with the changes still open.
    const { blockReason: _earlier, secondReviewBlock: _earlierSecond, ...started } = workflow;
    void _earlier; void _earlierSecond;
    const base = withTestChanges(started, answered.record);
    const opinion = deps.secondReview?.opinionOf({
      recorded: operation.secondReviewPlan, operationId: operation.id, terminalStatus: ended.status, result: reported, ...(deps.modelCalls === undefined ? {} : { aliasesCalled: deps.modelCalls(operation.id) ?? new Set<string>() }), currentCandidateDigest: workflow.candidate?.digest, accepted: workflow.acceptedFindings, now,
    });
    secondOpinion = opinion ?? (task.secondOpinion === undefined ? undefined : null);
    const secondBlocks = opinion?.opinion.blocked === true;
    for (const review of kept) {
      if (review["operationId"] !== operation.id) throw new Error("review result is stale, incomplete, or came from another operation");
      submitWorkflowReview(base, review, now, { secondReviewBlocks: secondBlocks });
    }
    // Exactly the reviews the step asks for: two of one kind would leave the stage waiting for the other.
    const roles = kept.map((review) => review["role"]).sort();
    const asked = workflowReviewRoles(workflow);
    if (roles.length !== asked.length || roles.some((role, index) => role !== asked[index])) {
      reviewFailure = WORKFLOW_REVIEW_RESULT_INCOMPLETE_MESSAGE;
      throw new Error("review result does not hold one code review and one security review");
    }
    next = base;
    for (const review of kept) next = submitWorkflowReview(next, review, now, { secondReviewBlocks: secondBlocks });
    // The catch counters: what each review step found, and how much of it must be fixed (a finding the change introduced that the reviewer did not mark advisory). Written with the review, in the same commit.
    let flow = next.flow;
    for (const review of kept) {
      const findings = Array.isArray(review["findings"]) ? (review["findings"] as Array<Record<string, unknown>>) : [];
      flow = recordCatch(flow, {
        step: review["role"] === "SECURITY" ? "security_review" : "code_review", findings: findings.length,
        mustFix: findings.filter((finding) => reviewFindingBlocks(finding as { origin?: string; advisory?: boolean; blocking?: boolean; severity?: string }, review as { role?: string; provider?: string; version?: string; status?: string; reviewGate?: string })).length,
      });
    }
    if (flow !== undefined) next = { ...next, flow };
    const blockedReport = opinion?.opinion.blocked === true ? opinion.opinion.report : undefined;
    if (blockedReport !== undefined) {
      // The block is kept IN the workflow (secondReviewBlock), so accepting the first review's findings can never clear it.
      next = WorkflowSnapshotSchema.parse({ ...next, secondReviewBlock: { candidateDigest: candidate.digest, findings: ungatedBlockingFindings(blockedReport, workflow.acceptedFindings).slice(0, 20).map(secondReviewBlockFinding) } });
    }
  } catch {
    secondOpinion = undefined;
    next = blockWorkflow(workflow, reviewFailure, now);
  }
  const opinionOps: UpdateOp[] = secondOpinion === undefined ? [] : secondOpinion === null ? [change.remove("secondOpinion")] : [change.set("secondOpinion", toDocument(secondOpinion))];
  await commitAndContinue(deps, task, next, now, undefined, opinionOps);
}

export { blockTaskWorkflow };

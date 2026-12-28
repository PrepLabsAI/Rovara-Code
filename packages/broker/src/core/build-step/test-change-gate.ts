// Plan-checked changes to existing tests, wired into the build step (owner design 2026-12-03; the rules and the decision are `core/proof/test-change-check.ts`). Three moments:
//   1. `judgeBuiltTestChanges`: a finished build (or the checks of its code) is judged against the approved plan's list (or, with no approved plan, the request). The answer is "clear", the coder's ONE extra turn, or
//      "the reviewer is asked". The extra turn is an ordinary automatic send-back to coding (the block reason `unplannedTestChanges`), so it counts in the same send-back, spend and day limits as any other code fault.
//   2. `testChangeQuestionFor`: the words added to the code review's request, when the reviewer is asked.
//   3. `applyTestChangeAnswers`: the code review's report is read for its answers. A "no" (or no answer) is a blocking finding that goes back to coding through the normal review loop; a "yes" is kept as advisory
//      and the change is recorded as accepted, to be highlighted on the pull request.
// Facts: the files the worker's diff names (worker-reported and not believed for risk: here they only start a question, and the host-checked list still feeds the pull request's own flags), the test ids the evidence pack
// compares before and after, the plan, and the reviewer. A seam that cannot be read leaves the change unchecked (logged), never held: a check that cannot run is not a reason to stop a task.
import { WORKFLOW_TEST_CHANGES_MAX, WorkflowSnapshotSchema, StatedTestChangeReasonsSchema, findingBlocks, type EvidencePack, type WorkflowSnapshot, type WorkflowTestChanges } from "@agentx/contracts";
import { planApprovalSkipped } from "../task-flow/stage-selection.js";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import type { TaskRecord } from "../task-flow/records.js";
import { log } from "../task-flow/support.js";
import { weakeningFactsOf } from "../proof/weakening-flags.js";
import {
  decideTestChanges, observedTestChanges, recordOfStep, reviewerQuestion, sameTest, settleReviewFindings,
  type ReportFinding, type TestChangeBasis, type TestChangeStep,
} from "../proof/test-change-check.js";
import type { ChangedFileEntry } from "../proof/verification-report.js";
import { reportedDiffRead } from "./changed-files.js";
import { approvedCodingPlan } from "./plan-input.js";

export interface BuiltTestChanges {
  step: TestChangeStep;
  basis: TestChangeBasis;
  /** What the workflow keeps for this code (undefined: nothing to keep). */
  record: WorkflowTestChanges | undefined;
}

/** Where the facts come from: the approved plan, the files the worker's diff names, and the evidence pack. A test replaces them with fixed answers; the build step reads the task's own. */
export interface TestChangeFacts {
  plan: () => Promise<Pick<Awaited<ReturnType<typeof approvedCodingPlan>>, "sha256" | "expectedTestChanges" | "plannedFiles"> | undefined>;
  /** The files the worker's diff names and whether the diff was read in full (`complete`); undefined only when no diff reader exists on this host. */
  files: () => Promise<{ files: readonly ChangedFileEntry[]; complete: boolean } | undefined>;
  pack: () => Promise<EvidencePack | undefined>;
}

const factsOf = (deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot, candidateDigest: string): TestChangeFacts => ({
  plan: () => approvedCodingPlan(deps.artifacts, workflow).catch(() => undefined),
  files: () => reportedDiffRead(deps, task.workspaceId),
  pack: async () => deps.evidencePackOf?.(task, candidateDigest).catch(() => undefined),
});

/**
 * Judges the existing tests the build changed. Never silent: a plan that cannot be read leaves no entries to excuse a change (everything is unplanned), and a diff that cannot be read in full (too large, cut, missing,
 * failing its digest) adds the one change that stands for "every existing test this change touched" (put to the reviewer). Undefined only when this host has no diff reader at all (logged), or on an error (logged).
 * `reported` is the worker's result (its `testChangeReasons` are what the coder said after its extra turn; untrusted text, bounded and read again here). `request` is the person's own request text.
 */
export async function judgeBuiltTestChanges(
  deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot, candidateDigest: string, reported: Record<string, unknown>, facts: TestChangeFacts = factsOf(deps, task, workflow, candidateDigest),
): Promise<BuiltTestChanges | undefined> {
  try {
    const plan = await facts.plan();
    const read = await facts.files();
    if (read === undefined) { log(deps, { event: "build_step.test_changes_unjudged", taskId: task.taskId, why: "no_diff_reader" }); return undefined; }
    const pack = await facts.pack();
    const basis: TestChangeBasis = plan === undefined || planApprovalSkipped(workflow, plan.sha256) ? "request" : "plan";
    // The files the approved plan lists as changing: tests added to one of them are new tests, not a change to existing ones (a plan nobody approved lists nothing).
    const observed = observedTestChanges(read.files, weakeningFactsOf(read.files, pack).absentOnNew, read.complete, basis === "plan" ? plan?.plannedFiles ?? [] : []);
    const stated = StatedTestChangeReasonsSchema.safeParse(reported["testChangeReasons"]);
    const step = decideTestChanges({
      basis, expected: plan?.expectedTestChanges ?? [], observed, previous: workflow.testChanges, ...(stated.success ? { stated: stated.data } : {}),
    });
    return { step, basis, record: recordOfStep(step, { previous: workflow.testChanges, basis, candidateDigest }) };
  } catch (error) {
    log(deps, { event: "build_step.test_changes_unjudged", taskId: task.taskId, why: error instanceof Error ? error.name : "unknown" });
    return undefined;
  }
}

/**
 * The build step's judgement of a finished build: undefined when this code was already judged (a rerun of its checks keeps the answer) or for a fix after the pull request opened (its plan was judged when the pull request
 * was made), except the test-strengthening round (P6), which is judged and may only add to tests. `turn` is true when the plan did not name a change and the coder has not had its one extra turn: the caller blocks the build as a code fault, and the send-back that follows is that turn.
 * A record whose extra turn is still pending is never "already judged": a coder that answers its turn only with a stated reason leaves the code (and so its digest) as it was, and that code must still go to the reviewer.
 */
export async function builtTestChanges(
  deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot, candidateDigest: string, reported: Record<string, unknown>, facts?: TestChangeFacts,
): Promise<{ record: WorkflowTestChanges | undefined; turn: boolean } | undefined> {
  const kept = workflow.testChanges;
  const alreadyJudged = kept?.candidateDigest === candidateDigest && (kept.turn ?? []).length === 0;
  const strengthening = workflow.fixSource === "tests";
  if ((workflow.fixSource !== undefined && !strengthening) || alreadyJudged) return undefined;
  const judged = await judgeBuiltTestChanges(deps, task, workflow, candidateDigest, reported, ...(facts === undefined ? [] : [facts]));
  // P6 (C9) hard guard: the test-strengthening round may only ADD to tests (its own new tests, or a planned test file it only adds to). Any change to an existing test the plan did not name and no reviewer already
  // accepted (an edit, a removal, a skip, or a diff that could not be read in full), and a judgement that could not be made at all, gets no extra turn and no question: it is `turn`, which blocks the build, and the
  // round then ENDS where it began (`endTestsRound`). The pull request never takes such a change through this round, whatever the prompt, the code review or the fresh independent review would say.
  if (strengthening) return { record: judged?.record, turn: judged === undefined || judged.step.step !== "clear" };
  return judged === undefined ? undefined : { record: judged.record, turn: judged.step.step === "builder_turn" };
}

/** The workflow with this test-change record (unchanged for none). */
export function withTestChanges(workflow: WorkflowSnapshot, record: WorkflowTestChanges | undefined): WorkflowSnapshot {
  return record === undefined ? workflow : WorkflowSnapshotSchema.parse({ ...workflow, testChanges: record });
}

/** Whether the code the workflow holds is the code its test-change record was made for. */
const recordIsForCode = (workflow: Pick<WorkflowSnapshot, "testChanges" | "candidate">): workflow is typeof workflow & { testChanges: WorkflowTestChanges } =>
  workflow.testChanges?.candidateDigest !== undefined && workflow.testChanges.candidateDigest === workflow.candidate?.digest;

/** The question added to the code review's request: the unplanned changes still open on this code, with the request's words. Empty when none is asked (and for any other code). */
export function testChangeQuestionFor(task: Pick<TaskRecord, "requestText">, workflow: WorkflowSnapshot): string {
  if (!recordIsForCode(workflow)) return "";
  // The request is the person's own words (the task's request text), never the plan's rewording of them.
  return reviewerQuestion({ basis: workflow.testChanges.basis ?? "plan", asked: workflow.testChanges.asked ?? [], request: task.requestText });
}

type Report = Record<string, unknown>;

const sameChange = (left: { test: string; change: string }, right: { test: string; change: string }): boolean => left.change === right.change && sameTest(left.test, right.test);

/**
 * Reads the code review's answers on the test changes it was asked about and sets the report's findings right (`settleReviewFindings`). The report's status follows its findings. Only the code review answers; a code
 * review that did not run (failed, interrupted) leaves everything as it was, so the questions are asked again with the retried review.
 *
 * A change the reviewer left unanswered is not a finding about the code: when nothing else holds the review back, the code review is recorded as one that gave no answer (`UNKNOWN`, `RESPONSE_MISSING`), which is the
 * existing "a review could not run" state: it never passes, the pull request waits, Rovara asks again by itself once (a retry, not a send-back to the coder), and a person's "Retry the review" asks again. The record keeps
 * every change still open (unanswered or refused) for this code, so the same question is put to any review of this code; only a yes closes it. Returns the reports to record and the record to keep (record undefined: nothing changes).
 */
export function applyTestChangeAnswers(workflow: WorkflowSnapshot, candidateDigest: string, reports: readonly Report[]): { reports: Report[]; record: WorkflowTestChanges | undefined } {
  const kept = workflow.testChanges;
  if (kept === undefined || kept.candidateDigest !== candidateDigest) return { reports: [...reports], record: undefined };
  const asked = kept.asked ?? [];
  const unacceptable = kept.unacceptable ?? [];
  if (asked.length === 0 && unacceptable.length === 0) return { reports: [...reports], record: undefined };
  const index = reports.findIndex((report) => report["role"] === "CRITIC" && (report["status"] === "PASS" || report["status"] === "FINDINGS"));
  if (index === -1) return { reports: [...reports], record: undefined };
  const critic = reports[index]!;
  const given = (Array.isArray(critic["findings"]) ? critic["findings"] : []) as ReportFinding[];
  const settled = settleReviewFindings({ asked, unacceptable, accepted: kept.accepted ?? [], findings: given });
  const next = reports.map((report, at) => (at === index ? { ...report, ...criticAfterAnswers(critic, settled) } : report));
  return { reports: next, record: recordAfterAnswers(kept, settled) };
}

/** The code review's findings and status once its answers are read: the findings set right, the status following them, and, with nothing else holding it back, an unanswered question makes it a review that gave no answer. */
function criticAfterAnswers(critic: Report, settled: ReturnType<typeof settleReviewFindings>): Report {
  const introduced = settled.findings.some((finding) => findingBlocks({ origin: finding.origin, advisory: finding.advisory }, "CRITIC"));
  if (settled.unanswered.length > 0 && !introduced) return { findings: settled.findings, status: "UNKNOWN", failureReason: "RESPONSE_MISSING" };
  const status = critic["status"] === "FINDINGS" && !introduced ? "PASS" : critic["status"] === "PASS" && introduced ? "FINDINGS" : critic["status"];
  return { findings: settled.findings, status };
}

/** What the task keeps after the answers: the changes still open on this code (not yet accepted), the ones that can never be accepted, and the acceptances. */
function recordAfterAnswers(kept: WorkflowTestChanges, settled: ReturnType<typeof settleReviewFindings>): WorkflowTestChanges {
  const open = (kept.asked ?? []).filter((entry) => !settled.accepted.some((known) => sameChange(known, entry)));
  const { asked: _asked, unacceptable, accepted: _accepted, ...rest } = kept;
  void _asked; void _accepted;
  return {
    ...rest, ...(open.length === 0 ? {} : { asked: open }), ...((unacceptable ?? []).length === 0 ? {} : { unacceptable }),
    ...(settled.accepted.length === 0 ? {} : { accepted: settled.accepted.slice(0, WORKFLOW_TEST_CHANGES_MAX) }),
  };
}

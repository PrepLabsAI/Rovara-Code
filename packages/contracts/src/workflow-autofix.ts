import { NOT_FIXED_LEAD } from "./finding-restatement.js";
import { SECOND_REVIEW_BLOCK_REASON } from "./second-review.js";
import { E2E_PROJECT_CHECK_ID } from "./e2e.js";
import { testChangeSentenceOf } from "./test-changes.js";
import {
  E2E_APPLICATION_SEND_BACK_CODES, WORKFLOW_APPLICATION_ACCOUNTS_CHANGED_PREFIX, WORKFLOW_APPLICATION_EVIDENCE_INCOMPLETE_PREFIX, WORKFLOW_APPLICATION_PLAN_NOT_APPROVABLE_PREFIX,
  WORKFLOW_APPLICATION_ROUND_REFUSED_PREFIX, WORKFLOW_APPLICATION_RUNTIME_RENEWED_PREFIX, WORKFLOW_APPLICATION_RUNTIME_UNUSABLE_PREFIX, WORKFLOW_APPLICATION_SELECTION_CHANGED_PREFIX, WORKFLOW_AUTO_ACTION_LIMIT,
  rovaraWords, WORKFLOW_AUTO_REVIEW_FAILED_MESSAGE, WORKFLOW_AUTO_RETRY_LIMIT, WORKFLOW_AUTO_SEND_BACK_LIMIT, WORKFLOW_BLOCK_REASONS, WORKFLOW_HISTORY_REWRITTEN_MESSAGE,
  WORKFLOW_REVIEW_RESULT_INCOMPLETE_MESSAGE, BASE_MERGED_RETRIES_PER_DAY, baseMergedRetriesToday, blockingFindings, isCandidateCaptureBlockReason, openSecondReviewFindings, workflowApplicationEvidenceCodes, workflowAutoFixCounts, workflowAutoSpendRefusal, workflowCheckResultBroken, unansweredTestChangeList,
  type WorkflowAutoSpend, type WorkflowSnapshot,
} from "./task-workflow-node.js";

/**
 * AUTOFIX policy (next milestone, T3): what Rovara does by itself when checks or reviews block, and when it asks a person.
 *
 * The owner's rule (2026-10-23): Rovara handles code-caused failures (automatic send back to the coding agent, at most 2 per approved plan, then ask) and one-off infrastructure hiccups
 * (one automatic retry); it asks when the fault is unclear after looking at the original code, when a person must act, and when a limit is reached. Approvals, choosing optional checks,
 * publishing, closing and Request changes always stay with a person: this module can only ever answer "send back", "retry", "request/wait for the original-code check", "ask" or "nothing".
 *
 * `autoFixDecision` is pure. It reads only fields the workflow already stores, plus the facts and the budget the caller passes in, and it never reads or returns text a worker, a model or a
 * check printed: everything it returns is a member of a fixed list (`AUTO_FIX_CODES`, `AUTO_FIX_ASK_REASONS`). Anything it cannot read is a person's decision (fail closed).
 */

/** What kind of fault a signal is, from the point of view of who can fix it. */
export type AutoFixClass = "code" | "transient" | "person" | "unclear";

/**
 * The fixed codes of what failed, in the order found. The ask card (T8) words each one; none of them is built from output. The E2E group codes are the ones RUN-2 words
 * (`E2E_OWNER_SENTENCES.groupSentence`); the others name a check, a review or a block.
 */
export const AUTO_FIX_CODES = [
  // Code: a group the candidate broke (E2E_APPLICATION_SEND_BACK_CODES), and the rest of what new code fixes.
  "build-failed", "app-exited", "app-unhealthy", "seed-failed",
  "e2e-assertion-failed", "check-failed", "new-failing-test", "review-findings", "regression-found", "unplanned-test-change", "login-bypass-added", "round-refused",
  // Transient: Rovara's side or the environment's, which a retry may fix.
  "deadline-exceeded", "executor-failed", "executor-result-mismatch", "image-missing", "mock-unavailable", "model-channel-unavailable", "cancelled", "evidence too large",
  "check-runner-failed", "check-not-started", "review-not-run", "review-run-failed", "provider-outage", "runner-busy",
  // Setup and test health (SH16): the test environment, not the code, kept the checks from giving a verdict. Transient: one automatic retry, then the Fix setup card instead of the generic ask.
  "setup-failed-in-task", "host-blocked", "build-host-offline",
  // AUTOREQUALIFY: the test machine was renewed, which only moves the approved selection to the new rows (one automatic retry approves it again).
  "runtime-renewed",
  // A person must act.
  "runtime-expired", "runtime-environment-drifted", "model-environment-unsafe", "login-failed", "model-route-changed-reapprove", "agent-route-not-approved", "model-route-not-tested",
  "runtime-unusable", "selection-changed", "accounts-changed", "plan-not-approvable", "history-rewritten", "cancelled-by-owner", "check-broken", "fails-on-original-code",
  "review-unusable", "login-bypass-stopped", "login-bypass-unchecked", "rule-files-unverified", "leftover-processes", "setup-changed-files", "snapshot-failed", "pull-request-open", "unknown-group-code", "unreadable",
  // DISPATCHEXHAUST: why a block was written outside a finished run (see `AutoFixBlockCause`): the start was tried until its budget ran out and the run was lost (Rovara's side, transient),
  // or the owner stopped the run (a person's choice, never retried).
  "dispatch-exhausted", "run-lost", "owner-stopped",
  // Decision 70(c): the base branch was merged into the pull request (a new candidate): its checks run again by themselves (one automatic retry per candidate), never a fault of the code.
  "base-merged",
  // Unclear fault.
  "e2e-evidence-unknown", "check-result-unknown", "check-failed-cause-unknown",
] as const;
export type AutoFixCode = (typeof AUTO_FIX_CODES)[number];

/** Group codes that are Rovara's or the environment's, and that a retry may fix. `cancelled` is only transient when the owner did not cancel (facts). */
export const AUTO_FIX_TRANSIENT_GROUP_CODES = ["deadline-exceeded", "executor-failed", "executor-result-mismatch", "image-missing", "mock-unavailable", "model-channel-unavailable", "cancelled", "evidence too large",
  // AUTOREQUALIFY (AR-3): the task worker and the test machine were on different kernels. Rovara recycles the worker (it comes back on the qualified image) and retries once; a second time asks.
  "runtime-environment-drifted"] as const;
/** Group codes only a person (an administrator, the project's setup) can fix. */
export const AUTO_FIX_PERSON_GROUP_CODES = ["runtime-expired", "model-environment-unsafe", "login-failed", "model-route-changed-reapprove", "agent-route-not-approved", "model-route-not-tested"] as const;

/** Why Rovara asks instead of acting. The limit reasons name the limit the ask card tells the person about. */
export const AUTO_FIX_ASK_REASONS = [
  "needs-a-person", "original-code-also-fails", "unclear-fault", "owner-stopped",
  // Decision 70(c), a merged base's re-run: Rovara is set to suggest; the setting could not be read; the task has no company; someone pushed after the merge; the day's allowance is used.
  "autonomy-suggest", "autonomy-unreadable", "autonomy-no-company", "head-moved", "base-merged-limit",
  "send-back-limit", "retry-limit", "total-limit", "spend-cap", "day-budget", "history-full", "inputs-missing",
  // The progress guard: a fix round did not lower the number of findings the reviews say must be fixed (a finding that restates an earlier one counts once), so another round would only repeat the same cost.
  "no-progress",
  // Checks (owner D9): the coder said the plan's own check is wrong (it is not sent back again), or two fix rounds failed only Rovara-written checks while the project's checks pass. One ask, with "Continue without this check".
  "check-disputed", "check-written-by-rovara",
] as const;
export type AutoFixAskReason = (typeof AUTO_FIX_ASK_REASONS)[number];

/** How a check or the E2E checks behaved on the original code (the code the task started from). */
export type OriginalCodeResult = "passed" | "failed" | "cannot-run";

/** One UNKNOWN group's own result on the original code (see `AutoFixFacts.e2eUnknownGroups`). */
export type GroupOriginalResult = OriginalCodeResult | "skipped" | "pending" | "not-run";

/**
 * DISPATCHEXHAUST: how a block that no finished run wrote came about, recorded on the block's AUTOFIX row in the same write as the block (the block text alone cannot tell a lost run from a failed one).
 * `dispatch-exhausted` and `run-lost` are infrastructure faults (one automatic retry, then an ask, never a send back to coding); `owner-stopped` is the owner's choice (never retried).
 */
export const AUTO_FIX_BLOCK_CAUSES = ["dispatch-exhausted", "run-lost", "owner-stopped", "base-merged"] as const;
export type AutoFixBlockCause = (typeof AUTO_FIX_BLOCK_CAUSES)[number];

/** What the caller knows that the workflow does not store. Every member is optional: what is missing is unknown, and unknown never counts as a pass. */
export interface AutoFixFacts {
  /** The original-code result of a check, by check ID (a proposed check's dry-run class, or a project check's baseline). */
  checkOriginal?: Readonly<Record<string, OriginalCodeResult>> | undefined;
  /**
   * The groups of the blocked round that ended UNKNOWN (their plan-derived group IDs), each with that group's OWN result on the original code: `passed`/`failed`/`cannot-run` from the
   * original-code round, `skipped` when the original-code round did not run that group (an AI-navigated group is skipped there), `pending` while the round is requested and not
   * recorded, `not-run` when it was not requested. One overall baseline result must never be mapped onto these: a group is sent back only when it itself passed on the original code.
   * The caller always lists every UNKNOWN group of the round (from the stored round); an empty or absent list means the groups are not known yet.
   */
  e2eUnknownGroups?: Readonly<Record<string, GroupOriginalResult>> | undefined;
  /**
   * Setup and test health (owner decision, Opus re-check M2): the checks (by ID) that failed on the original code too but ALSO have a failing test the already-failing list does not show, one the change added, or failing
   * tests nobody named. The broker sets it from its own evidence pack, and only while the four results (`vx`) are on; absent, every mapping is today's. Such a check is the CODE's fault: it is sent back like any code
   * fault (within the same limits: two send backs, then a person is asked), and is never "fails on the original code" (which asks a person straight away).
   */
  newFailingChecks?: readonly string[] | undefined;
  /**
   * The proposed checks (by ID) the plan said should FAIL on the unchanged code (`expectOnBase: "fail"`: they test the new behaviour). Such a check that fails after the change is the code's: the change does not do what the plan said,
   * so it is sent back like any code fault, and what the dry run saw on the unchanged code (it failed there too, as predicted) is never read as "the original code also fails". Absent: nothing was predicted.
   */
  mustFailBefore?: readonly string[] | undefined;
  /** The blocked run ended RUNTIME_UNAVAILABLE with a provider-outage class. */
  providerOutage?: boolean | undefined;
  /** The runner was busy. */
  runnerBusy?: boolean | undefined;
  /** Setup and test health (SH16): the environment's setup failed inside this task (the saved environment fell back to a fresh setup and that failed too). */
  setupFailedInTask?: boolean | undefined;
  /** Setup and test health (SH16): a command was stopped by a website the project's setup needs that is not allowed. */
  hostBlocked?: boolean | undefined;
  /** Setup and test health (SH16): the build host the environment names (a team build runner) is offline. */
  buildHostOffline?: boolean | undefined;
  /** The owner stopped the checks (a `cancelled` group is then the owner's doing, not an infrastructure fault). */
  ownerCancelled?: boolean | undefined;
  /** DISPATCHEXHAUST: how this block came about when no finished run wrote it. When present it is the whole classification of the block: it can never be read as a fault of the code. */
  blockCause?: AutoFixBlockCause | undefined;
}

/**
 * The money and quota room for one more automatic round. Every member is required, and the policy asks (`inputs-missing`) when one is absent or unreadable: nothing is assumed.
 * The caller (T8) reads them from records, never from the plan version or round: `spend.spentUsd` is the WHOLE task's recorded model spend (`wholeTaskSpendUsd`, planning included),
 * and `baselineRequests` is the number of original-code rounds already requested for the approved plan, counted from the stored baseline record.
 */
export interface AutoFixBudget {
  /** The installation kill switch (`AUTOFIX_ENABLED`, default on). Off: nothing is automatic and the answer is `NONE`. */
  enabled: boolean;
  /** Whole-task spend, the estimate of one more round and the per-task cap (default 15). */
  spend: WorkflowAutoSpend;
  /** Whether the project's day budgets (the E2E model day budget, the per-day call caps) have room for one more round. */
  dayBudgetHasRoom: boolean;
  /** How many original-code (baseline) rounds were already requested for the approved plan. At most one is. */
  baselineRequests: number;
  /** The time now, in ms: the re-runs after a merge of the base are counted per day. Absent: the clock. */
  nowMs?: number;
}

/** At most this many original-code rounds are requested per approved plan. */
export const AUTO_FIX_BASELINE_REQUEST_LIMIT = 1;

export type AutoFixDecision =
  /** Not a blocked VERIFY or REVIEW, or automatic fixing is off: nothing for this module to do. */
  | { action: "NONE" }
  /** Send back to coding by the AGENTX actor (`returnWorkflowToImplementationAutomatically`). */
  | { action: "SEND_BACK"; codes: AutoFixCode[] }
  /** Retry the blocked stage once. */
  | { action: "RETRY"; stage: "VERIFY" | "REVIEW"; codes: AutoFixCode[] }
  /** The fault is unclear and the original-code round was not requested yet: request it (existing route, attempt 1), then decide when its record is in. */
  | { action: "REQUEST_BASELINE"; codes: AutoFixCode[] }
  /** The original-code round was requested and has no record yet: wait for it (its existing deadline). */
  | { action: "WAIT_FOR_BASELINE"; codes: AutoFixCode[] }
  /** Show the ask card: `reason` says why; `codes` are what failed. */
  | { action: "ASK"; reason: AutoFixAskReason; codes: AutoFixCode[] };

interface Signal {
  readonly class: AutoFixClass;
  readonly code: AutoFixCode;
  /** An unclear signal of the E2E round, which the original-code E2E round can settle. */
  readonly e2e?: true;
}

const code = (value: AutoFixCode): Signal => ({ class: "code", code: value });
const transient = (value: AutoFixCode): Signal => ({ class: "transient", code: value });
const person = (value: AutoFixCode): Signal => ({ class: "person", code: value });
const unclear = (value: AutoFixCode, e2e = false): Signal => ({ class: "unclear", code: value, ...(e2e ? { e2e: true as const } : {}) });

const isOneOf = <T extends string>(list: readonly T[], value: string): value is T => (list as readonly string[]).includes(value);

/** The signal of one group code in an incomplete round's reason. A code nobody classified is a person's decision. */
function groupSignal(groupCode: string, facts: AutoFixFacts): Signal {
  if (isOneOf(E2E_APPLICATION_SEND_BACK_CODES, groupCode)) return code(groupCode);
  if (groupCode === "cancelled") return facts.ownerCancelled === true ? person("cancelled-by-owner") : transient("cancelled");
  if (isOneOf(AUTO_FIX_TRANSIENT_GROUP_CODES, groupCode)) return transient(groupCode);
  if (isOneOf(AUTO_FIX_PERSON_GROUP_CODES, groupCode)) return person(groupCode);
  return person("unknown-group-code");
}

/** What the original-code result of a failed check says. `undefined`: nothing is known about the original code. */
function failedCheckSignal(checkId: string, facts: AutoFixFacts): Signal {
  if (facts.newFailingChecks?.includes(checkId) === true) return code("new-failing-test");
  if (facts.mustFailBefore?.includes(checkId) === true) return code("check-failed");
  const original = facts.checkOriginal?.[checkId];
  if (original === "passed") return code("check-failed");
  if (original === "failed" || original === "cannot-run") return person("fails-on-original-code");
  return unclear("check-failed-cause-unknown");
}

/** The block reasons the worker words itself that only a person can resolve (the same workspace gives the same answer; new code does not fix it): leftover programs, a setup that changed files, a snapshot it could not take. */
function fixedPersonCode(reason: string | undefined): AutoFixCode | undefined {
  if (rovaraWords(reason) === WORKFLOW_BLOCK_REASONS.leftoverProcesses) return "leftover-processes";
  // N4: a login bypass the one send back did not remove: nothing is opened and a person decides.
  if (reason === WORKFLOW_BLOCK_REASONS.loginBypassStopped) return "login-bypass-stopped";
  // N4: the change could not be read to check it: held for a person (fail closed).
  if (reason === WORKFLOW_BLOCK_REASONS.loginBypassUnchecked) return "login-bypass-unchecked";
  if (reason === WORKFLOW_BLOCK_REASONS.setupChangedFiles) return "setup-changed-files";
  return isCandidateCaptureBlockReason(reason) ? "snapshot-failed" : undefined;
}

/** The block reasons new code fixes: a regression the code made, and (plan-checked test changes) existing tests the plan did not name, whose one extra builder turn is this send-back, inside the same send-back, spend and day limits as any code fault. */
function fixedCodeFault(reason: string | undefined): AutoFixCode | undefined {
  if (reason === WORKFLOW_BLOCK_REASONS.regressionFound) return "regression-found";
  // N4: a login bypass the change added: the one send back to remove it.
  if (reason === WORKFLOW_BLOCK_REASONS.loginBypassAdded) return "login-bypass-added";
  return reason === WORKFLOW_BLOCK_REASONS.unplannedTestChanges ? "unplanned-test-change" : undefined;
}

/** A result the task goes on from because the unchanged code failed it the same way: not a fault to fix (a command that could not run is still the person's, as it was). */
const failedBeforeToo = (result: { status: string; alreadyFailing?: boolean | undefined; neverStarted?: boolean | undefined }): boolean => result.status === "FAILED" && result.alreadyFailing === true && result.neverStarted !== true;

/** The checks of the current code that failed against the change (not one that could not run, not one already failing before it). */
export function failedCheckIdsOf(workflow: Pick<WorkflowSnapshot, "candidate" | "verification">): string[] {
  const current = workflow.candidate?.digest;
  if (current === undefined || workflow.verification?.candidateDigest !== current) return [];
  return workflow.verification.results.filter((result) => result.status === "FAILED" && result.checkId !== E2E_PROJECT_CHECK_ID && result.neverStarted !== true && !workflowCheckResultBroken(result) && !failedBeforeToo(result)).map((result) => result.checkId);
}

/** Whether every check of the current code that was not written by the plan passed (the project's own checks): with none recorded, nothing is known and the answer is no. */
function projectChecksPassed(workflow: Pick<WorkflowSnapshot, "candidate" | "verification" | "checkPolicy">): boolean {
  const current = workflow.candidate?.digest;
  if (current === undefined || workflow.verification?.candidateDigest !== current) return false;
  const proposed = new Set((workflow.checkPolicy?.proposed ?? []).map((check) => check.id));
  return workflow.verification.results.filter((result) => !proposed.has(result.checkId)).every((result) => result.status === "PASS" || failedBeforeToo(result));
}

/**
 * What the failed checks say about who wrote them (owner D9). `allDisputed` (2.5): the only faults are failed checks the plan wrote and the coder said are wrong. `onlyPlan` (2.6): the faults to fix are only failed checks the plan
 * wrote, and the project's own checks pass. The project's own checks are never part of either (they cannot be disputed or dropped).
 */
function planCheckFaults(workflow: WorkflowSnapshot, stage: string, signals: readonly Signal[]): { allDisputed: boolean; onlyPlan: boolean } {
  const failedIds = stage === "VERIFY" ? failedCheckIdsOf(workflow) : [];
  const proposed = new Set((workflow.checkPolicy?.proposed ?? []).map((check) => check.id));
  const disputed = new Set((workflow.checkPolicy?.disputed ?? []).map((entry) => entry.checkId));
  const checkFaults = signals.every((signal) => signal.code === "check-failed" || signal.code === "new-failing-test" || signal.code === "check-failed-cause-unknown");
  const planChecksOnly = failedIds.length > 0 && checkFaults && failedIds.every((id) => proposed.has(id));
  return { allDisputed: planChecksOnly && failedIds.every((id) => disputed.has(id)), onlyPlan: planChecksOnly && signals.some((signal) => signal.class === "code") && projectChecksPassed(workflow) };
}

/** After the fix rounds are used up, when only Rovara-written checks still fail and the project's checks pass, the person is asked once about those checks, not about "a limit" (2.6). */
const askedInsteadOfLimit = <T extends string>(refusal: T | undefined, faults: { onlyPlan: boolean }): T | "check-written-by-rovara" | undefined => (refusal === "send-back-limit" && faults.onlyPlan ? "check-written-by-rovara" : refusal);

/** Asks that come before anything acts: the coder's disputed check is the only fault (2.5), or an input the money counts need is missing. */
function askBeforeActing(faults: { allDisputed: boolean }, budget: AutoFixBudget): "check-disputed" | "inputs-missing" | undefined {
  if (faults.allDisputed) return "check-disputed";
  return inputsMissing(budget) ? "inputs-missing" : undefined;
}

function verifySignals(workflow: WorkflowSnapshot, facts: AutoFixFacts): Signal[] {
  const signals: Signal[] = [];
  const reason = workflow.blockReason;
  const current = workflow.candidate?.digest;
  if (rovaraWords(reason) === WORKFLOW_HISTORY_REWRITTEN_MESSAGE) signals.push(person("history-rewritten"));
  else if (reason?.startsWith(WORKFLOW_APPLICATION_RUNTIME_UNUSABLE_PREFIX) === true) signals.push(person("runtime-unusable"));
  else if (reason?.startsWith(WORKFLOW_APPLICATION_RUNTIME_RENEWED_PREFIX) === true) signals.push(workflow.e2e?.required === true ? transient("runtime-renewed") : person("unreadable"));
  else if (reason?.startsWith(WORKFLOW_APPLICATION_SELECTION_CHANGED_PREFIX) === true) signals.push(person("selection-changed"));
  else if (reason?.startsWith(WORKFLOW_APPLICATION_ACCOUNTS_CHANGED_PREFIX) === true) signals.push(person("accounts-changed"));
  else if (reason?.startsWith(WORKFLOW_APPLICATION_PLAN_NOT_APPROVABLE_PREFIX) === true) signals.push(person("plan-not-approvable"));
  else if (reason?.startsWith(WORKFLOW_APPLICATION_ROUND_REFUSED_PREFIX) === true) signals.push(workflow.e2e?.required === true ? code("round-refused") : person("unreadable"));
  else if (fixedPersonCode(reason) !== undefined) signals.push(person(fixedPersonCode(reason)!));
  else if (fixedCodeFault(reason) !== undefined) signals.push(code(fixedCodeFault(reason)!));
  else if (rovaraWords(reason) === WORKFLOW_BLOCK_REASONS.checkRunnerFailed) signals.push(transient("check-runner-failed"));
  else if (reason?.startsWith(WORKFLOW_APPLICATION_EVIDENCE_INCOMPLETE_PREFIX) === true) {
    const groupCodes = workflow.e2e?.required === true ? workflowApplicationEvidenceCodes(reason) : undefined;
    if (workflow.e2e?.required !== true) signals.push(person("unreadable"));
    // A reason that is not exactly `group: code` entries (the evidence floor, an unmocked call): some group is UNKNOWN and says nothing about who is at fault.
    else if (groupCodes === undefined || groupCodes.length === 0) signals.push(unclear("e2e-evidence-unknown", true));
    else for (const groupCode of new Set(groupCodes)) signals.push(groupSignal(groupCode, facts));
  }
  // An assertion of the current round FAILED (a verdict, not UNKNOWN): the change does not do what the plan said.
  const failure = workflow.e2e?.failedRound;
  if (workflow.e2e?.required === true && current !== undefined && failure?.status === "FAILED" && failure.candidateDigest === current && failure.roundId === workflow.e2e.currentRoundId
    && failure.groupRunIds.length > 0 && failure.groupRunIds.length === workflow.e2e.currentGroupRunIds.length
    && failure.groupRunIds.every((runId, index) => runId === workflow.e2e?.currentGroupRunIds[index])) signals.push(code("e2e-assertion-failed"));
  // Check results of the current code only; the trusted E2E aggregate has its own signals above.
  if (current !== undefined && workflow.verification?.candidateDigest === current) {
    for (const result of workflow.verification.results) {
      if (result.status === "PASS" || result.checkId === E2E_PROJECT_CHECK_ID || failedBeforeToo(result)) continue;
      if (result.neverStarted === true) signals.push(transient("check-not-started"));
      else if (workflowCheckResultBroken(result)) signals.push(person("check-broken"));
      else if (result.status === "FAILED") signals.push(failedCheckSignal(result.checkId, facts));
      else signals.push(unclear("check-result-unknown"));
    }
  }
  return signals;
}

/** Why a review did not qualify, as a retry can fix it: a run that stopped, timed out or returned nothing. Any other reason (a changed candidate, a missing diff) needs a person. */
const TRANSIENT_REVIEW_FAILURES: readonly string[] = ["TIMEOUT", "SESSION_FAILED", "INTERRUPTED", "RESPONSE_MISSING"];

/** What one stored review of this code says about why the task stopped: findings (the coder's), findings that only say a changed test could not be checked (a person's), a run that failed (a retry, or a person's). */
function oneReviewSignals(review: NonNullable<WorkflowSnapshot["reviews"]>[number], workflow: WorkflowSnapshot): Signal[] {
  const blocking = blockingFindings(review, workflow.acceptedFindings);
  // A finding that only says Rovara could not check a changed test is not a fault of the code: new code does not answer it, so the coder is not sent back for it; a person decides (accept it, or send it back).
  if (blocking.length > 0) return [blocking.every((finding) => testChangeSentenceOf(finding.text)?.kind === "unchecked") ? person("review-unusable") : code("review-findings")];
  if (review.status !== "FAILED" && review.status !== "INTERRUPTED" && review.status !== "UNKNOWN") return [];
  return [review.usageUnrecorded !== true && review.failureReason !== undefined && TRANSIENT_REVIEW_FAILURES.includes(review.failureReason) ? transient("review-run-failed") : person("review-unusable")];
}

function reviewSignals(workflow: WorkflowSnapshot): Signal[] {
  const signals: Signal[] = [];
  const current = workflow.candidate?.digest;
  if (rovaraWords(workflow.blockReason) === WORKFLOW_AUTO_REVIEW_FAILED_MESSAGE || workflow.blockReason === WORKFLOW_REVIEW_RESULT_INCOMPLETE_MESSAGE) signals.push(transient("review-not-run"));
  // The base rule files did not match their ids: the same workspace gives the same answer, so a retry is a person's choice, never automatic.
  if (rovaraWords(workflow.blockReason) === WORKFLOW_BLOCK_REASONS.ruleFilesUnverified) signals.push(person("rule-files-unverified"));
  // Programs that earlier work left running could not be stopped, or the worker could not take a snapshot of the code even after it repaired what it can: the same workspace gives the same answer, so a retry is a person's choice, never automatic.
  if (workflow.blockReason !== WORKFLOW_BLOCK_REASONS.setupChangedFiles && fixedPersonCode(workflow.blockReason) !== undefined) signals.push(person(fixedPersonCode(workflow.blockReason)!));
  if (current === undefined) return signals;
  // SR-1: the second review (another AI company, switch `cr`, `on`) blocked a review that passed: new code fixes it, so it is a code failure like the first review's findings, and counts in the same send-back limit.
  if (workflow.blockReason === SECOND_REVIEW_BLOCK_REASON) signals.push(code("review-findings"));
  for (const review of (workflow.reviews ?? []).filter((entry) => entry.candidateDigest === current)) signals.push(...oneReviewSignals(review, workflow));
  // A person accepted the other findings but a changed test is still unanswered: the code review is asked again (the one automatic retry), as for any review that gave no answer.
  if (signals.length === 0 && unansweredTestChangeList(workflow).length > 0) signals.push(transient("review-run-failed"));
  return signals;
}

function blockSignals(workflow: WorkflowSnapshot, facts: AutoFixFacts): Signal[] {
  const signals = facts.blockCause !== undefined ? [facts.blockCause === "owner-stopped" ? person("owner-stopped") : transient(facts.blockCause)] : workflow.stage === "REVIEW" ? reviewSignals(workflow) : workflow.stage === "VERIFY" ? verifySignals(workflow, facts) : [];
  if (facts.providerOutage === true) signals.push(transient("provider-outage"));
  if (facts.runnerBusy === true) signals.push(transient("runner-busy"));
  if (facts.setupFailedInTask === true) signals.push(transient("setup-failed-in-task"));
  if (facts.hostBlocked === true) signals.push(transient("host-blocked"));
  if (facts.buildHostOffline === true) signals.push(transient("build-host-offline"));
  // The merge of the base into an open pull request is the one cause whose block is looked at while the pull request is open: its re-run is exactly the pull request's own checks (decision 70(c)).
  if ((workflow.pullRequests?.length ?? 0) > 0 && facts.blockCause !== "base-merged") signals.push(person("pull-request-open"));
  // A blocked workflow with nothing readable is a person's: nothing is ever read as a pass.
  if (signals.length === 0) signals.push(person("unreadable"));
  return signals;
}

/** The fixed codes and classes of what blocked this workflow, in the order found, from the fields it stores and the caller's facts. The ask card words the same codes. */
export function classifyBlockedWorkflow(workflow: WorkflowSnapshot, facts: AutoFixFacts = {}): ReadonlyArray<{ class: AutoFixClass; code: AutoFixCode }> {
  return blockSignals(workflow, facts).map((signal) => ({ class: signal.class, code: signal.code }));
}

/** The class of every code (the signal constructors above are the source; a test drives each code through the real classifier and keeps this table equal to them). A new code is a compile error here until it is placed. */
export const AUTO_FIX_CODE_CLASS: Readonly<Record<AutoFixCode, AutoFixClass>> = {
  "build-failed": "code", "app-exited": "code", "app-unhealthy": "code", "seed-failed": "code", "e2e-assertion-failed": "code", "check-failed": "code", "new-failing-test": "code", "review-findings": "code", "regression-found": "code", "unplanned-test-change": "code", "login-bypass-added": "code", "round-refused": "code",
  "deadline-exceeded": "transient", "executor-failed": "transient", "executor-result-mismatch": "transient", "image-missing": "transient", "mock-unavailable": "transient", "model-channel-unavailable": "transient", "cancelled": "transient",
  "evidence too large": "transient", "check-runner-failed": "transient", "check-not-started": "transient", "review-not-run": "transient", "review-run-failed": "transient", "provider-outage": "transient", "runner-busy": "transient",
  "setup-failed-in-task": "transient", "host-blocked": "transient", "build-host-offline": "transient", "runtime-renewed": "transient",
  "runtime-expired": "person", "runtime-environment-drifted": "transient", "model-environment-unsafe": "person", "login-failed": "person", "model-route-changed-reapprove": "person", "agent-route-not-approved": "person",
  "model-route-not-tested": "person", "runtime-unusable": "person", "selection-changed": "person", "accounts-changed": "person", "plan-not-approvable": "person", "history-rewritten": "person", "cancelled-by-owner": "person",
  "check-broken": "person", "fails-on-original-code": "person", "review-unusable": "person", "login-bypass-stopped": "person", "login-bypass-unchecked": "person", "rule-files-unverified": "person", "leftover-processes": "person", "setup-changed-files": "person", "snapshot-failed": "person", "pull-request-open": "person",
  "unknown-group-code": "person", "unreadable": "person", "dispatch-exhausted": "transient", "run-lost": "transient", "owner-stopped": "person", "base-merged": "transient",
  "e2e-evidence-unknown": "unclear", "check-result-unknown": "unclear", "check-failed-cause-unknown": "unclear",
};

/**
 * Setup and test health (SH16, design 4.2): the codes that mean the test ENVIRONMENT, not the code, kept the checks from giving a verdict. When Rovara asks about only these (and nothing a code caused), the ask card
 * is the Fix setup card (`autoFixAskCard`). `fails-on-original-code` is here because its card offers Fix setup and Mark as known failing. Not here: reviews, the pull request, the AI navigation settings, the
 * owner's own stops and the unclear faults, which stay today's ask. Replaces: the generic ask card for environment faults. The decision itself, its limits and its order do not change.
 */
export const AUTO_FIX_ENVIRONMENT_CODES = [
  "deadline-exceeded", "executor-failed", "executor-result-mismatch", "image-missing", "mock-unavailable", "check-runner-failed", "check-not-started", "provider-outage", "runner-busy",
  "setup-failed-in-task", "host-blocked", "build-host-offline", "runtime-renewed", "runtime-environment-drifted", "runtime-expired", "runtime-unusable", "login-failed", "setup-changed-files", "leftover-processes",
  "check-broken", "fails-on-original-code",
] as const satisfies readonly AutoFixCode[];
const ENVIRONMENT_CODES: ReadonlySet<AutoFixCode> = new Set<AutoFixCode>(AUTO_FIX_ENVIRONMENT_CODES);
/** At a blocked REVIEW the tests already passed: the only environment fault that still reads as one is the workspace that could not be cleaned. */
const REVIEW_STAGE_ENVIRONMENT_CODES: ReadonlySet<AutoFixCode> = new Set<AutoFixCode>(["leftover-processes"]);
/**
 * The only asks that can be the Fix setup card: a fault only a person can fix, the one retry used, or the same checks failing on the original code. Every other reason (the owner's stop, an unclear fault,
 * unreadable inputs, and the limits: send backs, total actions, spend cap, day budget, decision history) keeps the generic ask, which names the limit it hit.
 */
const SETUP_ASK_REASONS: readonly AutoFixAskReason[] = ["needs-a-person", "retry-limit", "original-code-also-fails"];

export type AutoFixAskCard = "ask" | "fix_setup";

/**
 * Which card an ASK is shown as. Fix setup only when every code is an environment code (a pull request being open does not change that), at least one is, and the ask is for a person's fault, the used retry or a failure on the original code (`SETUP_ASK_REASONS`). A code a person's change caused (class `code`) or anything else keeps the generic ask: "Code failed" wins, and a mixed ask is not renamed.
 */
export function autoFixAskCard(ask: { reason: AutoFixAskReason; codes: readonly AutoFixCode[] }, stage: "VERIFY" | "REVIEW"): AutoFixAskCard {
  if (!SETUP_ASK_REASONS.includes(ask.reason)) return "ask";
  const environment = stage === "REVIEW" ? REVIEW_STAGE_ENVIRONMENT_CODES : ENVIRONMENT_CODES;
  const relevant = ask.codes.filter((entry) => entry !== "pull-request-open");
  return relevant.length > 0 && relevant.every((entry) => environment.has(entry)) ? "fix_setup" : "ask";
}

const uniqueCodes = (signals: readonly Signal[]): AutoFixCode[] => [...new Set(signals.map((signal) => signal.code))];

// ---- the progress guard (owner decision 2026-12-06): a fix round that does not lower the must-fix count ends the automatic rounds

/** What a finding says, with the "Not fixed from the last review round" lead (on a finding the reviewer could not find fixed, and again on a restatement of that one) taken off, so a restatement reads as the finding it restates. */
function findingCore(text: string): string {
  let core = text.trim();
  while (core.startsWith(NOT_FIXED_LEAD)) core = core.slice(NOT_FIXED_LEAD.length).trim();
  return core.replace(/\s+/gu, " ").toLowerCase();
}

/** The shortest text a finding may be matched on by its start (a restatement adds the reviewer's evidence after the original words); a shorter one is the same finding only when it is identical. */
const RESTATEMENT_MIN_CHARS = 16;

/**
 * How many different problems these findings are. A finding that restates another (the same review role, the same words once its lead is taken off, or the same words followed by the reviewer's evidence) is the same
 * problem and counts once: a reviewer that lists "X" and "Not fixed from the last review round: X (evidence)" in one report has found one thing, not two.
 */
export function distinctMustFixCount(findings: ReadonlyArray<{ role: string; text: string }>): number {
  const groups: Array<{ role: string; core: string }> = [];
  for (const finding of findings) {
    const core = findingCore(finding.text);
    const same = groups.some((group) => group.role === finding.role && (group.core === core
      || (Math.min(group.core.length, core.length) >= RESTATEMENT_MIN_CHARS && (group.core.startsWith(core) || core.startsWith(group.core)))));
    if (!same) groups.push({ role: finding.role, core });
  }
  return groups.length;
}

/**
 * The must-fix counts of the review round that just blocked and of the round before it, or undefined when there is no earlier round to compare with (the first review of a task). The earlier round's open blocking
 * findings are what `earlierReview` keeps when new code replaces the reviewed code; the findings of this round are the blocking ones of the reviews of the code the workflow holds now (the owner's accepted ones are not open),
 * with an `on` second review's open findings. Both are counted by `distinctMustFixCount`.
 */
export function reviewRoundProgress(workflow: Pick<WorkflowSnapshot, "candidate" | "reviews" | "acceptedFindings" | "earlierReview" | "secondReviewBlock">): { previous: number; current: number } | undefined {
  const earlier = workflow.earlierReview?.findings;
  const digest = workflow.candidate?.digest;
  if (earlier === undefined || earlier.length === 0 || digest === undefined) return undefined;
  const now = [
    ...(workflow.reviews ?? []).filter((review) => review.candidateDigest === digest).flatMap((review) => blockingFindings(review, workflow.acceptedFindings).map((finding) => ({ role: review.role, text: finding.text }))),
    ...openSecondReviewFindings(workflow).map((finding) => ({ role: "CRITIC", text: finding.text })),
  ];
  return { previous: distinctMustFixCount(earlier), current: distinctMustFixCount(now) };
}

/** Whether the fix round that was just reviewed left the reviews with no fewer must-fix problems than the round before: another round would not help. A first review has no round before it, so never. */
export function reviewMadeNoProgress(workflow: Pick<WorkflowSnapshot, "candidate" | "reviews" | "acceptedFindings" | "earlierReview" | "secondReviewBlock">): boolean {
  const progress = reviewRoundProgress(workflow);
  return progress !== undefined && progress.current > 0 && progress.current >= progress.previous;
}

/** Whether one more automatic round's inputs are all there and readable. */
function inputsMissing(budget: AutoFixBudget | undefined): boolean {
  return budget === undefined || typeof budget.dayBudgetHasRoom !== "boolean" || !Number.isInteger(budget.baselineRequests) || budget.baselineRequests < 0
    || workflowAutoSpendRefusal(budget.spend) === "inputs-missing";
}

/** Whether one more automatic round fits the money and quota. */
function budgetRefusal(budget: AutoFixBudget): AutoFixAskReason | undefined {
  if (workflowAutoSpendRefusal(budget.spend) === "spend-cap") return "spend-cap";
  return budget.dayBudgetHasRoom ? undefined : "day-budget";
}

/**
 * What to do about a blocked VERIFY or REVIEW of the current candidate.
 *
 * Order: a fault only a person can fix asks; then code-caused faults send back (alone or mixed with transient ones: the next round re-runs everything); then transient ones retry once;
 * then an unclear E2E fault is settled by each UNKNOWN group's own original-code result (all passed there: the candidate is the cause, send back; any failed, cannot run or was skipped there: ask;
 * not requested: request it; requested: wait), and any other unclear fault asks. Limits (from the workflow's decisions): 2 automatic send backs per approved plan, 1 automatic retry per stage per candidate, 6 automatic
 * actions per task, the decision history, the per-task spend cap and the day budgets; over any of them the answer is an ask that names it.
 */
export function autoFixDecision(workflow: WorkflowSnapshot, facts: AutoFixFacts, budget: AutoFixBudget): AutoFixDecision {
  return noProgressAsk(workflow, facts, budget) ?? decideAutoFix(workflow, facts, budget);
}

/**
 * The progress guard: the reviews of the code a fix round made still list as many must-fix problems as the round before, so sending it back again would pay for the same round. It asks, with the true reason (and not
 * "send-back limit"), before the money and the counts are read, so a round is never paid for when the last one achieved nothing. Only for a review block whose only faults are review findings (a fault only a person can fix
 * still asks for that first); undefined for everything else, which `decideAutoFix` decides as it always did.
 */
function noProgressAsk(workflow: WorkflowSnapshot, facts: AutoFixFacts, budget: AutoFixBudget): AutoFixDecision | undefined {
  if (budget?.enabled === false || workflow.state !== "BLOCKED" || workflow.stage !== "REVIEW") return undefined;
  const signals = blockSignals(workflow, facts);
  if (signals.some((signal) => signal.class === "person") || !signals.some((signal) => signal.code === "review-findings") || !reviewMadeNoProgress(workflow)) return undefined;
  return { action: "ASK", reason: "no-progress", codes: uniqueCodes(signals) };
}

function decideAutoFix(workflow: WorkflowSnapshot, facts: AutoFixFacts, budget: AutoFixBudget): AutoFixDecision {
  if (budget?.enabled === false) return { action: "NONE" };
  if (workflow.state !== "BLOCKED" || (workflow.stage !== "VERIFY" && workflow.stage !== "REVIEW")) return { action: "NONE" };
  const stage = workflow.stage;
  const signals = blockSignals(workflow, facts);
  const codes = uniqueCodes(signals);
  const ask = (reason: AutoFixAskReason): AutoFixDecision => ({ action: "ASK", reason, codes });
  const of = (kind: AutoFixClass): Signal[] => signals.filter((signal) => signal.class === kind);

  const people = of("person");
  if (people.length > 0) return ask(people[0]?.code === "fails-on-original-code" ? "original-code-also-fails" : people[0]?.code === "owner-stopped" ? "owner-stopped" : "needs-a-person");
  // 2.5 (owner D9): the coder said the plan's own check is wrong, and that check is the only fault: it is not sent back again, the person is asked once (with the coder's words). The project's own checks can never be disputed.
  const planFaults = planCheckFaults(workflow, stage, signals);
  // Everything below acts or waits on money and counts: with an input missing, a person decides.
  const askFirst = askBeforeActing(planFaults, budget);
  if (askFirst !== undefined) return ask(askFirst);

  const counts = workflowAutoFixCounts(workflow.decisions);
  const baseMerged = facts.blockCause === "base-merged";
  const limitRefusal = (kind: "send-back" | "retry"): AutoFixAskReason | undefined => {
    if (workflow.decisions.length >= 100) return "history-full";
    if (kind === "send-back" && counts.sendBacksSincePlanApproval >= WORKFLOW_AUTO_SEND_BACK_LIMIT) return "send-back-limit";
    if (kind === "retry" && counts.retriesFor(stage, workflow.candidate?.digest) >= WORKFLOW_AUTO_RETRY_LIMIT) return "retry-limit";
    // A re-run after a merge of the base has its own allowance per task per day; it does not use the task's lifetime automatic actions.
    if (baseMerged && kind === "retry") {
      if (baseMergedRetriesToday(workflow.decisions, budget.nowMs ?? Date.now()) >= BASE_MERGED_RETRIES_PER_DAY) return "base-merged-limit";
    } else if (counts.actions >= WORKFLOW_AUTO_ACTION_LIMIT) return "total-limit";
    return budgetRefusal(budget);
  };
  const sendBack = (): AutoFixDecision => {
    const refusal = askedInsteadOfLimit(limitRefusal("send-back"), planFaults);
    return refusal === undefined ? { action: "SEND_BACK", codes } : ask(refusal);
  };

  if (of("code").length > 0) return sendBack();

  if (of("transient").length > 0) {
    const refusal = limitRefusal("retry");
    return refusal === undefined ? { action: "RETRY", stage, codes } : ask(refusal);
  }

  // Only unclear faults are left. The original-code E2E round settles the E2E ones, group by group; the others have no original-code round to wait for.
  if (of("unclear").some((signal) => signal.e2e !== true)) return ask("unclear-fault");
  const groups = Object.values(facts.e2eUnknownGroups ?? {});
  const requestOrAsk = (): AutoFixDecision => (budget.baselineRequests < AUTO_FIX_BASELINE_REQUEST_LIMIT ? { action: "REQUEST_BASELINE", codes } : ask("unclear-fault"));
  if (groups.length === 0) return requestOrAsk();
  if (groups.some((result) => result === "failed" || result === "cannot-run")) return ask("original-code-also-fails");
  // A group the original-code round did not run says nothing about the original code: it is never decided on another group's result.
  if (groups.some((result) => result === "skipped")) return ask("unclear-fault");
  if (groups.some((result) => result === "pending")) return { action: "WAIT_FOR_BASELINE", codes };
  if (groups.some((result) => result === "not-run")) return requestOrAsk();
  // Fail closed: send back only when every UNKNOWN group positively passed on the original code; any other or unrecognised value asks.
  return groups.every((result) => result === "passed") ? sendBack() : ask("unclear-fault");
}

// Lane L10, the build step: what Rovara does by itself when checks or reviews block (Cloud's `workflow-autofix-runner.ts`, the policy in `@agentx/contracts` `workflow-autofix.ts`).
//
// The owner's rule (2026-10-23, failure handling): a code fault is sent back to the coding agent by Rovara at most twice per approved plan, then it asks; a one-off hiccup of the checks or
// the reviews is retried once; an unclear fault, a person's job or a reached limit is asked about, with what failed. It never approves, skips, publishes, picks optional checks or acts in a plan
// review or a pull request: the only moves are the two below (and an ask), each of which holds the policy's limits again itself.
//
// What Code does not have, and so what the facts leave out: the original-code (baseline) round (an unclear check fault is asked about rather than waited on; the plan's dry run of its proposed checks on the unchanged code tells the code's fault from the rest when it was recorded),
// the browser and API checks. Hosted rounds read the company-day dollar allowance; individual gateway calls keep their own price, hold and receipt.
//
// Decision 70(c): after a merge of the base into an open pull request (the block `baseMergedRecheck`, an AUTOFIX row with cause `base-merged`) the checks re-run by themselves, once per candidate and
// three times per task per day, only where Rovara may act (the autonomy is read again; `suggest` asks), the pull request still holds the merged head, and the company's allowance of such starts per
// ten minutes (an `Admission` decision, never a counter of the core's own) has room; otherwise the owner is asked or the row waits and is looked at again.
import {
  AgentXError, BASE_MERGED_NEEDS_YOU_MILESTONE, BASE_MERGED_RETRY_REASON, WORKFLOW_BLOCK_REASONS, WorkflowTransitionError, agentXError, autoFixDecision, change, isCodingSandboxBlock, returnWorkflowToImplementationAutomatically, wholeTaskSpendUsd, when, workflowAutomaticRetryDecision,
  type AutoFixAskReason, type AutoFixCode, type AutoFixDecision, type AutoFixFacts, type OriginalCodeResult, type WorkflowAutoSpend, type WorkflowSnapshot,
} from "@agentx/contracts";
import { codeHostForRecord } from "../../plugins/routing.js";
import { loadPlanSelfCheck } from "../../developer/plan-self-check.js";
import { approvedCodingPlan, textReaderOf } from "./plan-input.js";
import { AutoFixAskSchema, autoFixRetryReason, autoFixSendBackReason, type AutoFixRecordedAskReason } from "../../developer/autofix-messages.js";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import { dispatchRowItem, rescheduleRowItem, resolveRowItem } from "../task-flow/dispatch-rows.js";
import { dispatchRowKey, taskKey } from "../task-flow/keys.js";
import { fromDocument, type DispatchRowRecord, type TaskRecord } from "../task-flow/records.js";
import { readTask } from "../task-flow/reads.js";
import { retryBlockedStep } from "../task-flow/retry.js";
import { commitWorkflow, runDispatchRow, type StepStart } from "../task-flow/stage-machine.js";
import { iso, log } from "../task-flow/support.js";
import { toDocument } from "../task-flow/records.js";
import { startChecksRerun, startReview } from "./start.js";
import { testsRoundEndedItems, testsRoundEndedWorkflow } from "./test-strengthening.js";
import { setupOutcomeFacts } from "../prepare/outcome.js";
import { AUTOFIX_ROUND_ESTIMATE_USD, autofixCapUsd, autofixDayRoom, fitRoundEstimateUsd, readSpend, type DayRoom } from "./round-budget.js";

// The money figures live in `round-budget.ts`; they are still exported from here for the callers and tests that read them from the autofix module.
export { AUTOFIX_MIN_ROUND_USD, AUTOFIX_ROUND_ESTIMATE_USD, fitRoundEstimateUsd } from "./round-budget.js";

/** The action name of the request to `Admission` for one of the company's re-runs after a merge of the base in a ten-minute window (Cloud's adapter holds five; the core asks and keeps no counter of its own). */
export const BASE_MERGED_ADMISSION_ACTION = "autofix.base-merged";

/** `DEFERRED`: the company's allowance of re-runs after a merge of the base is used for now; the row waits (with jitter) and is looked at again. */
export type AutofixOutcome = "DISABLED" | "STALE" | "NONE" | "SENT_BACK" | "RETRIED" | "DUPLICATE" | "ASKED" | "DEFERRED" | "ENDED";

/**
 * Decision 70(c): whether ANY open pull request of the task no longer holds the head Rovara recorded for it (a person pushed since the merge). Every open pull request is looked at, not just the first; a head
 * that cannot be read throws, and the caller asks instead of starting. A pull request recorded without a head is not judged.
 */
export async function openPullRequestHeadMoved(workflow: { pullRequests?: WorkflowSnapshot["pullRequests"] | undefined } | undefined, readHead: (pullRequest: NonNullable<WorkflowSnapshot["pullRequests"]>[number]) => Promise<string>): Promise<boolean> {
  for (const pullRequest of workflow?.pullRequests ?? []) {
    if ((pullRequest.state !== "OPEN" && pullRequest.state !== "UNKNOWN") || pullRequest.headSha === undefined) continue;
    if (await readHead(pullRequest) !== pullRequest.headSha) return true;
  }
  return false;
}

/** The head the code host shows for a pull request of the task (throws when it cannot be read: a head that cannot be read is not "not moved"). */
async function hostHeadOf(deps: TaskFlowDeps, task: TaskRecord, pullRequest: NonNullable<WorkflowSnapshot["pullRequests"]>[number]): Promise<string> {
  const project = await deps.projects.revision(task.project, task.startingRevision);
  const definition = project?.definition.repositories.find((entry) => entry.name === pullRequest.repositoryId);
  if (definition === undefined || deps.codeHosts === undefined) throw agentXError("CONFIG_INVALID", "the pull request's repository is not in the task's project");
  const host = codeHostForRecord(deps.codeHosts, definition);
  return (await host.getChangeRequest({ repository: { url: definition.url }, id: String(pullRequest.number), url: pullRequest.url }, { orgId: deps.companyId })).headRevision;
}

/** The milestone line "needs you", written when Rovara asks instead of re-running a merged base's checks (best effort: the ask itself is already stored). */
async function needsYou(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot): Promise<void> {
  const pullRequest = workflow.pullRequests?.find((entry) => entry.state === "OPEN" || entry.state === "UNKNOWN");
  if (deps.milestones === undefined || pullRequest === undefined) return;
  try {
    const items = deps.milestones.items({
      kind: "stuck", orgId: deps.companyId, taskId: task.taskId, ...(task.sessionId === undefined ? {} : { sessionId: task.sessionId }), at: iso(deps), text: BASE_MERGED_NEEDS_YOU_MILESTONE.slice(0, 500),
      pullRequests: [{ repository: pullRequest.repositoryId, number: pullRequest.number, url: pullRequest.url }],
    }, workflow.revision);
    await deps.store.transact([...items]);
  } catch (error) {
    log(deps, { event: "autofix.needs_you_failed", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" });
  }
}

async function writeAsk(deps: TaskFlowDeps, taskId: string, revision: number, reason: AutoFixRecordedAskReason, codes: readonly AutoFixCode[], at: string): Promise<boolean> {
  const ask = AutoFixAskSchema.parse({ workflowRevision: revision, reason, codes: [...codes].slice(0, 30), at });
  // Only while the task is still blocked at the revision the fixing looked at: the owner may have acted first, and then there is nothing left to ask about.
  const written = await deps.store.update({
    key: taskKey(taskId), ops: [change.set("autofixAsk", toDocument(ask))],
    condition: when.and(when.eq(["workflow", "revision"], revision), when.eq(["workflow", "state"], "BLOCKED"), when.notExists("closedAt")),
  });
  return written.applied;
}

/** What a proposed check did on the original code, from the dry run recorded beside the approved plan. Empty when none was recorded (or the record cannot be trusted). */
async function proposedCheckOriginals(deps: TaskFlowDeps, workflow: WorkflowSnapshot): Promise<Record<string, OriginalCodeResult>> {
  const plan = workflow.artifacts.filter((artifact) => artifact.type === "plan").at(-1);
  if (plan === undefined || deps.artifacts === undefined) return {};
  const read = textReaderOf(deps.artifacts);
  const view = await loadPlanSelfCheck((key) => read(key, 70_000), plan);
  return Object.fromEntries(Object.entries(view.tried).map(([checkId, result]) => [checkId, result === "passed" ? "passed" as const : result === "failed" ? "failed" as const : "cannot-run" as const]));
}

/** The proposed checks the approved plan said should fail on the unchanged code (`expectOnBase: "fail"`). None when the task has no proposed check or the plan cannot be read: nothing is then assumed. */
async function proposedMustFailBefore(deps: TaskFlowDeps, workflow: WorkflowSnapshot, stage: string): Promise<Pick<AutoFixFacts, "mustFailBefore">> {
  if (stage !== "VERIFY" || (workflow.checkPolicy?.proposed ?? []).length === 0) return {};
  const plan = await approvedCodingPlan(deps.artifacts, workflow).catch(() => undefined);
  const ids = Object.entries(plan?.structured?.checks?.expectOnBase ?? {}).filter(([, expected]) => expected === "fail").map(([id]) => id);
  return ids.length === 0 ? {} : { mustFailBefore: ids };
}

/** The policy only knows "no room"; when the allowance could not be read the owner is told that instead of "the day is full". */
function recordedAskReason(reason: AutoFixAskReason, dayRoom: DayRoom, spendUnreadable: boolean): AutoFixRecordedAskReason {
  if (reason === "inputs-missing" && spendUnreadable) return "spend-unreadable";
  return reason === "day-budget" && dayRoom === "unreadable" ? "day-budget-unreadable" : reason;
}

/** There is no original-code round in Code, so a decision that waits for or asks for one is the owner's to settle (an unclear fault). */
const withoutBaselineRound = (first: AutoFixDecision): Exclude<AutoFixDecision, { action: "WAIT_FOR_BASELINE" | "REQUEST_BASELINE" }> =>
  (first.action === "WAIT_FOR_BASELINE" || first.action === "REQUEST_BASELINE" ? { action: "ASK", reason: "unclear-fault", codes: first.codes } : first);

/**
 * P6 (C9): a blocked check or review of the test-strengthening round ENDS the round where it began (`testsRoundEndedWorkflow`), in one commit with the row and the milestone: "ENDED", or "STALE" when the commit lost a race.
 * Undefined (the caller's policy decides) for any other block, or a round that cannot be rewound.
 */
async function endBlockedTestsRound(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot, stage: "VERIFY" | "REVIEW"): Promise<"ENDED" | "STALE" | undefined> {
  if (workflow.fixSource !== "tests") return undefined;
  const rewound = await testsRoundEndedWorkflow(deps, task, workflow);
  if (rewound === undefined) return undefined;
  const committed = await commitWorkflow(deps, task, rewound, [resolveRowItem(deps, task.taskId, workflow.revision), ...testsRoundEndedItems(deps, task, workflow, rewound, stage === "REVIEW" ? "reviews" : "checks")]);
  if (committed) await Promise.resolve(deps.milestones?.deliver(task.taskId)).catch(() => undefined);
  return committed ? "ENDED" : "STALE";
}

/** The reason recorded with Rovara's one automatic retry of coding after its sandbox could not start (the AUTO_RETRY decision). */
export const CODING_SANDBOX_RETRY_REASON = "Rovara retried coding by itself: its sandbox could not start, so the last coding run could not change any file.";
/** The activity line of that retry's run. */
export const CODING_SANDBOX_RETRY_LINE = "Rovara's sandbox could not start, so Rovara is retrying coding once by itself";

/** Looks at one blocked step once, and acts or asks: a coding step its sandbox kept from changing any file (`retryCodingAfterSandbox`), else a blocked VERIFY or REVIEW. Never throws for a task that moved on. */
export async function runAutofix(deps: TaskFlowDeps, row: { taskId: string; workflowRevision: number }): Promise<StepStart> {
  return (await retryCodingAfterSandbox(deps, row)) ?? runBlockedStepAutofix(deps, row);
}

/** What one more automatic round is held to: the whole task's spend, the cap and the round's estimate fitted under it (the same figures `runBlockedStepAutofix` reads). */
async function automaticRoundSpend(deps: TaskFlowDeps, task: TaskRecord, spent: number | undefined): Promise<WorkflowAutoSpend> {
  const capUsd = await autofixCapUsd(deps, task, deps.autofix?.capUsd);
  const spentUsd = wholeTaskSpendUsd(spent ?? Number.NaN);
  return { spentUsd, roundEstimateUsd: fitRoundEstimateUsd(deps.autofix?.roundEstimateUsd ?? AUTOFIX_ROUND_ESTIMATE_USD, spentUsd, capUsd), capUsd };
}

/**
 * A coding run that changed no file because Rovara's own sandbox could not start when the agent's edits ran (`WORKFLOW_BLOCK_REASONS.codingSandboxNotStarted`, which the broker sets only from the worker's exact fixed error).
 * It is the infrastructure's, never the code's: it is never sent back or counted as a code fault. Rovara retries coding ONCE by itself, recorded as an AUTO_RETRY decision in the same write that starts the run
 * (`workflowAutomaticRetryDecision` holds the limit of one per stage and code, the task's automatic actions and the spend cap; the company's day room is read here). When that retry is used, or a limit or the money
 * refuses, nothing more is done: the block's own words ask the person (Retry coding, or close the task). Undefined for any other row, which the policy for checks and reviews decides.
 */
async function retryCodingAfterSandbox(deps: TaskFlowDeps, row: { taskId: string; workflowRevision: number }): Promise<StepStart | undefined> {
  if (deps.autofix?.enabled === false) return undefined;
  const task = await readTask(deps, row.taskId);
  const workflow = task?.workflow;
  if (task === undefined || task.closedAt !== undefined || workflow === undefined || workflow.revision !== row.workflowRevision || !isCodingSandboxBlock(workflow)) return undefined;
  const finish = async (outcome: AutofixOutcome): Promise<StepStart> => {
    await deps.store.transact([resolveRowItem(deps, row.taskId, row.workflowRevision)]).catch(() => undefined);
    log(deps, { event: "autofix.decided", taskId: row.taskId, revision: row.workflowRevision, outcome, codes: ["coding-sandbox-not-started"] });
    return outcome === "STALE" ? "STALE" : "STARTED";
  };
  const { spent, notYet } = await readSpend(deps, task.taskId);
  const nowMs = (deps.now?.() ?? new Date()).getTime();
  // The coding run that just ended may not have booked its usage yet: the row waits for it (bounded), as any automatic round does.
  if (notYet && await spendNotYetKnown(deps, task, workflow, nowMs, fromDocument<DispatchRowRecord>(await deps.store.get(dispatchRowKey(deps.companyId, row.taskId, row.workflowRevision))))) return "STARTED";
  const spend = await automaticRoundSpend(deps, task, spent);
  if (await autofixDayRoom(deps, task, spend.roundEstimateUsd) !== "room") return finish("ASKED");
  let automaticDecision: ReturnType<typeof workflowAutomaticRetryDecision>;
  try {
    automaticDecision = workflowAutomaticRetryDecision(workflow, { expectedRevision: workflow.revision, stage: "IMPLEMENT", reason: CODING_SANDBOX_RETRY_REASON, spend, now: iso(deps) });
  } catch (error) {
    if (error instanceof WorkflowTransitionError) return finish("ASKED");
    throw error;
  }
  try {
    await retryBlockedStep(deps, task.taskId, workflow.revision, { expectedBlockReason: WORKFLOW_BLOCK_REASONS.codingSandboxNotStarted, extra: [], firstEvent: CODING_SANDBOX_RETRY_LINE, automaticDecision });
  } catch (error) {
    // The task moved on (a person pressed Retry or Stop first): nothing to do.
    if (error instanceof AgentXError && error.code === "CONFIG_INVALID") return finish("STALE");
    throw error;
  }
  return finish("RETRIED");
}

async function runBlockedStepAutofix(deps: TaskFlowDeps, row: { taskId: string; workflowRevision: number }): Promise<StepStart> {
  const done = async (result: AutofixOutcome): Promise<StepStart> => {
    // The row goes whatever was decided, unless the move itself already took it (a send back or a retry resolves it in its own transaction).
    await deps.store.transact([resolveRowItem(deps, row.taskId, row.workflowRevision)]).catch(() => undefined);
    log(deps, { event: "autofix.decided", taskId: row.taskId, revision: row.workflowRevision, outcome: result });
    return result === "STALE" ? "STALE" : "STARTED";
  };
  const config = deps.autofix ?? {};
  if (config.enabled === false) return done("DISABLED");
  const task = await readTask(deps, row.taskId);
  const workflow = task?.workflow;
  if (task === undefined || task.closedAt !== undefined || workflow === undefined || workflow.revision !== row.workflowRevision || workflow.state !== "BLOCKED" || (workflow.stage !== "VERIFY" && workflow.stage !== "REVIEW")) return done("STALE");
  const stage: "VERIFY" | "REVIEW" = workflow.stage;
  // P6 (C9): the builder's ONE test-strengthening round is an extra, never a gate. When its checks or reviews are blocked it is not sent back to coding or asked about: it ENDS where it began (the pull request is as it was,
  // the round stays counted, the proof stays "Not proven"). A round that cannot be rewound falls through to the policy below, which never sends back a task with an open pull request (`pull-request-open`): the owner is asked.
  const ended = await endBlockedTestsRound(deps, task, workflow, stage);
  if (ended !== undefined) return done(ended);
  // The whole task's spend, when it can be told; nothing priced counts as nothing spent, and the count limits alone then bound the rounds.
  const { spent, notYet } = await readSpend(deps, task.taskId);
  // How the block came about when no finished run wrote it (the row says so): a lost run is the infrastructure's, one automatic retry, never a send back to coding; a merged base is rechecked at once.
  const row_ = fromDocument<DispatchRowRecord>(await deps.store.get(dispatchRowKey(deps.companyId, row.taskId, row.workflowRevision)));
  // A spend refused only because a run that just ended has not reported its usage (`run_unreported`) is "not known yet", not "unknown"; any other refusal asks at once: the row waits and the next look decides (the same wait as a merged base's allowance), a few minutes at most.
  const nowMs = (deps.now?.() ?? new Date()).getTime();
  if (notYet && await spendNotYetKnown(deps, task, workflow, nowMs, row_)) return "STARTED";
  const capUsd = await autofixCapUsd(deps, task, config.capUsd);
  const spentUsd = wholeTaskSpendUsd(spent ?? Number.NaN);
  // L4-TA6b: the round is estimated at what fits under the cap (at most the usual estimate), so a small cap still gets one bounded round instead of always asking.
  const spend: WorkflowAutoSpend = { spentUsd, roundEstimateUsd: fitRoundEstimateUsd(config.roundEstimateUsd ?? AUTOFIX_ROUND_ESTIMATE_USD, spentUsd, capUsd), capUsd };
  const dayRoom = await autofixDayRoom(deps, task, spend.roundEstimateUsd);
  const dayBudgetHasRoom = dayRoom === "room";
  const cause = row_?.cause;
  // W-PREP: a task whose own setup did not finish reads its unrunnable checks as the environment's (the signal `setup-failed-in-task`), never as the agent's failure.
  // A proposed check the plan said should fail on the unchanged code and that fails now is the change's to fix (send back), never "the original code also fails" (that asked a person: beta 2026-12-06, a text check that failed on quote style).
  const facts: AutoFixFacts = { ...(cause === undefined ? {} : { blockCause: cause }), ...setupOutcomeFacts(task), ...(await proposedMustFailBefore(deps, workflow, stage)) };
  let first = autoFixDecision(workflow, facts, { enabled: true, spend, dayBudgetHasRoom, baselineRequests: 1, nowMs });
  // An unclear check fault is told from the code's own by what the plan's dry run found: a proposed check that already failed (or could not run) on the unchanged code is not the change's fault. The dry run is
  // recorded beside the plan the owner approved (Cloud's `proposedCheckOriginals`); a task without one leaves the fault unclear.
  if (first.action !== "NONE" && first.codes.includes("check-failed-cause-unknown")) {
    const originals = await proposedCheckOriginals(deps, workflow);
    if (Object.keys(originals).length > 0) {
      facts.checkOriginal = originals;
      first = autoFixDecision(workflow, facts, { enabled: true, spend, dayBudgetHasRoom, baselineRequests: 1, nowMs });
    }
  }
  // There is no original-code round in Code, so an unclear fault is the owner's to settle.
  const decision = withoutBaselineRound(first);
  const at = iso(deps);
  const ask = async (reason: AutoFixRecordedAskReason, codes: readonly AutoFixCode[]): Promise<StepStart> => {
    const written = await writeAsk(deps, task.taskId, workflow.revision, reason, codes, at);
    // Decision 70(c): a merged base's checks Rovara does not re-run by itself wait for the owner: the milestone feed says so (it said "re-checking" when the row was written, never "needs you" while Rovara acts).
    if (written && cause === "base-merged") await needsYou(deps, task, workflow);
    return done("ASKED");
  };
  /** A guard in the system move refused although the policy allowed it (a limit read differently, a stale revision): nobody else will look, so the owner is asked. */
  const guardRefused = async (askCodes: readonly AutoFixCode[]): Promise<StepStart> => {
    const fresh = await readTask(deps, task.taskId);
    if (fresh?.workflow?.revision !== workflow.revision || fresh.workflow.state !== "BLOCKED") return done("STALE");
    return ask("needs-a-person", askCodes);
  };
  try {
    // Decision 70(c): a merged base's checks are re-run by Rovara itself only where it may act: the autonomy is read again here, and `suggest` (or a setting that cannot be read, or no company) asks the owner
    // instead, with the sentence that is true. A person who pushed since the merge ends the re-run too: the checks would be of code the pull request no longer holds.
    if (cause === "base-merged") {
      const found: Awaited<ReturnType<NonNullable<TaskFlowDeps["autonomy"]>>> = await deps.autonomy?.(task).catch(() => ({ autonomy: "suggest" as const, unreadable: true as const })) ?? { autonomy: "suggest" as const };
      if (found.autonomy === "suggest") return await ask(found.noCompany === true ? "autonomy-no-company" : found.unreadable === true ? "autonomy-unreadable" : "autonomy-suggest", ["base-merged"]);
      // A head that cannot be read is not "not moved": the owner is asked at once, not left to the sweep's retries.
      let headMoved: boolean;
      try { headMoved = await openPullRequestHeadMoved(workflow, (pullRequest) => hostHeadOf(deps, task, pullRequest)); } catch { return await guardRefused(["base-merged"]); }
      if (headMoved) return await ask("head-moved", ["base-merged"]);
    }
    switch (decision.action) {
      case "NONE": return await done("NONE");
      case "ASK": return await ask(recordedAskReason(decision.reason, dayRoom, spent === undefined), decision.codes);
      case "SEND_BACK": {
        const next = returnWorkflowToImplementationAutomatically(workflow, { expectedRevision: workflow.revision, reason: autoFixSendBackReason(decision.codes), spend, now: at });
        // The send back and the coding that follows it are one commit; the row of the block goes with it.
        const committed = await commitWorkflow(deps, task, next, [resolveRowItem(deps, task.taskId, workflow.revision), dispatchRowItem(deps, task.taskId, next.revision, "IMPLEMENT", at)]);
        if (!committed) return await done("STALE");
        await runDispatchRow(deps, { taskId: task.taskId, workflowRevision: next.revision, kind: "IMPLEMENT" }).catch((error: unknown) => log(deps, { event: "autofix.start_failed", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" }));
        log(deps, { event: "autofix.decided", taskId: task.taskId, revision: row.workflowRevision, outcome: "SENT_BACK", codes: decision.codes });
        return "STARTED";
      }
      case "RETRY": {
        // A re-run after a merge of the base starts only inside the company's allowance for these ten minutes (admission's answer); the rest wait, with jitter, instead of starting together.
        if (cause === "base-merged" && row_ !== undefined) {
          const admitted = await baseMergedStartAdmitted(deps, task, workflow, nowMs, row_);
          if (admitted === "deferred") return "STARTED";
          if (admitted === "ask") return await ask("needs-a-person", ["base-merged"]);
        }
        const automaticDecision = workflowAutomaticRetryDecision(workflow, {
          expectedRevision: workflow.revision, stage: decision.stage, reason: cause === "base-merged" ? BASE_MERGED_RETRY_REASON : autoFixRetryReason(decision.stage, decision.codes), spend, now: at,
        });
        const ref = { taskId: task.taskId, workflowRevision: workflow.revision };
        const started = decision.stage === "VERIFY"
          ? await startChecksRerun(deps, ref, { requestId: `autofix-${task.taskId}-${String(workflow.revision)}`, actorId: automaticDecision.actorId, automaticDecision })
          : await startReview(deps, ref, { retry: true, automaticDecision });
        log(deps, { event: "autofix.decided", taskId: task.taskId, revision: row.workflowRevision, outcome: "RETRIED", result: started, codes: decision.codes, stage });
        return started === "STALE" ? "STALE" : "STARTED";
      }
    }
  } catch (error) {
    // A guard of the engine refused although the policy allowed it, or a refusal the same call would repeat (CONFIG_INVALID: no check selected to run, a setting that does not hold): the owner is asked at once,
    // not left to the sweep's retries every minute.
    if (!(error instanceof WorkflowTransitionError) && !(error instanceof AgentXError && error.code === "CONFIG_INVALID")) throw error;
    return guardRefused(first.action === "NONE" ? [] : first.codes);
  }
}

/** One minute plus up to two (so a herd of merged bases spreads out): how long a row waits when the company's allowance of re-runs is used. */
const deferralMs = (): number => 60_000 + Math.floor(Math.random() * 120_000);
/** The refusal that means "the allowance is used for now" (an adapter's rate limit): the only refusal that makes a re-run wait. Any other (a budget, a trial, a block) asks the owner at once. */
export const BASE_MERGED_ALLOWANCE_USED_CODE = "rate_limited";
/** A row that has waited this long for the company's allowance asks the owner instead of waiting on (the hosts are read at every look). */
export const BASE_MERGED_DEFERRAL_MAX_MS = 3_600_000;

/**
 * Decision 70(c), the fleet guard: asks `Admission` for one of the company's re-runs after a merge of the base. `start`: granted (kept on the row, so a start that did not finish does not take a second allowance).
 * `deferred`: the rate-limit refusal; the row waits (a minute plus up to two, or what the adapter named) with no attempt counted. `ask`: any other refusal, or a wait that went past an hour: the owner is asked.
 * The first request is keyed by task and candidate; Admission answers one key one way, so after a deferral the key carries the ten-minute window, or a refusal would stay a refusal. The per-task cap (the
 * spend read before each start) is the money backstop.
 */
async function baseMergedStartAdmitted(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot, nowMs: number, row: DispatchRowRecord): Promise<"start" | "deferred" | "ask"> {
  if (row.admittedAt !== undefined) return "start";
  const waitedMs = row.deferredSince === undefined ? 0 : nowMs - Date.parse(row.deferredSince);
  if (waitedMs > BASE_MERGED_DEFERRAL_MAX_MS) return "ask";
  const base = `${BASE_MERGED_ADMISSION_ACTION}:${task.taskId}:${workflow.candidate?.digest ?? "none"}`;
  const decision = await deps.admission.admit({
    companyId: deps.companyId, idempotencyKey: row.deferredSince === undefined ? base : `${base}:${String(Math.floor(nowMs / 600_000))}`, action: BASE_MERGED_ADMISSION_ACTION, projectName: task.project, subject: { type: "task", id: task.taskId },
  });
  const key = { pk: row.pk, sk: row.sk };
  if (decision.allowed) {
    await deps.store.update({ key, ops: [change.set("admittedAt", new Date(nowMs).toISOString())], condition: when.present() })
      .catch((error: unknown) => log(deps, { event: "autofix.admitted_mark_failed", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" }));
    return "start";
  }
  if (decision.code.toLowerCase() !== BASE_MERGED_ALLOWANCE_USED_CODE) {
    log(deps, { event: "autofix.decided", taskId: task.taskId, revision: workflow.revision, outcome: "ASK", reason: "admission-refused", code: decision.code });
    return "ask";
  }
  const delayMs = decision.retryAfterSeconds === undefined ? deferralMs() : Math.min(Math.max(decision.retryAfterSeconds, 30), 3_600) * 1_000;
  await deferRow(deps, task, workflow, nowMs, row, delayMs, "company-allowance", "deferredSince");
  return "deferred";
}

/** How long a row waits before the spend is read again (the sweep looks about every minute). */
const SPEND_WAIT_MS = 30_000;
/** A task's spend that still cannot be read this long after the first look asks the owner instead of waiting on (a run's usage is booked in seconds; longer is a real fault). */
export const AUTOFIX_SPEND_WAIT_MAX_MS = 300_000;

/** True when the row now waits for the spend to become readable (a run ended moments ago and its usage is not booked yet); false when the wait is over (or no row can hold it), and the policy asks with the reason `spend-unreadable`. */
async function spendNotYetKnown(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot, nowMs: number, row: DispatchRowRecord | undefined): Promise<boolean> {
  if (row === undefined || (row.spendDeferredSince !== undefined && nowMs - Date.parse(row.spendDeferredSince) > AUTOFIX_SPEND_WAIT_MAX_MS)) return false;
  await deferRow(deps, task, workflow, nowMs, row, SPEND_WAIT_MS, "spend-not-yet-known", "spendDeferredSince");
  return true;
}

/** The one wait of an AUTOFIX row: its next look is pushed out, `since` keeps when the wait began (so it is bounded), and the look is logged as DEFERRED. */
async function deferRow(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot, nowMs: number, row: DispatchRowRecord, delayMs: number, reason: string, since: "deferredSince" | "spendDeferredSince"): Promise<void> {
  const next = new Date(nowMs + delayMs).toISOString();
  const moved = rescheduleRowItem(row, next, row.attempts);
  if (moved.kind !== "update") return;
  await deps.store.transact([{ ...moved, ops: [...moved.ops, change.set(since, row[since] ?? new Date(nowMs).toISOString())] }])
    .catch((error: unknown) => log(deps, { event: "autofix.defer_failed", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" }));
  log(deps, { event: "autofix.decided", taskId: task.taskId, revision: workflow.revision, outcome: "DEFERRED", reason });
}

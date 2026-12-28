import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import { touchHumanActivity } from "../core/branch-sync/human-activity.js";
import { readFeedbackReport } from "../core/pr-feedback/validate.js";
import { installFeedbackDecider } from "../core/pr-feedback/merge-action.js";
import { sendPrFeedbackReplies } from "../core/pr-feedback/replies.js";
import { collectTrackedFeedback } from "../core/pr-feedback/service.js";
// Merge tracking as a host-neutral service. Merge tracking asks the code host about the pull requests of tasks waiting for their merge and calls the core's `reconcileTrackingTask` for each (the status of the pull
// request, the CI fix, the branch sync, ready for review) with the seams of the merge core filled. A host composes it over its own adapters:
//
//   settings   the project's code settings (a reader the host passes)    milestones  a row for each milestone + a line on the task's session (`fixing`, `stuck`, `pr_ready`, `approved`, `merged`)
//   people     who a person is on the code host (a reader the host passes)   timeline    the session's event log
//   links      the reverse link the publish step wrote                       repository  the repository the project pins, on the code host its record names (the registry's `code-host` point)
//
// Nothing here knows who the people are or what the settings say: a host with one owner passes `soleOwnerPeople` and `fixedCodeSettings()` (the laptop does, `core-host/app/tracking.ts`); a host with members passes readers
// over its own identity and settings. The service reads the due tracking rows (`WORKFLOW_MERGE_RECOVERY`, `kind: "tracking"`, written by the publish step) when its `sweep` is called; the host decides what calls it (a timer, a
// webhook that calls `wake`, a schedule).
//
// Merge tracking never presses merge: it may take a draft out of draft and ask for the project's reviewers, and only for a task waiting for its merge (the pass checks that), and the deciders ask for a coding run (a CI
// fix) or a merge of the base. A person merges, in the code host or with their proof.
//
// Rate limits: a pass has a request allowance (`trackingRequestCap`), a sweep has one too, and a row waits longer each time nothing changed (60 s, doubling to 5 min) or a pass failed (60 s times the failures, up to
// 15 min). A code host that says "slow down" (`HostRateLimitError`) pauses every row until the time it names.
//
// Nothing here names a provider; the code host is whatever the repository's record names, and a host that cannot read a merge (`mergeObservation`) is simply never seen merged.
import {
  OrgIdSchema, agentXError, companyScoped, blockWorkflow, INDEX_EXPIRY_ATTRIBUTE, TRACKING_GATE_SECONDS, TRACKING_HEARTBEAT_MINUTES, change, hostRateLimitRetryAt, observeWorkflowPullRequest, confirmWorkflowPullRequestOpen, queryAll, when,
  type Autonomy, type OrgId, type ReadBudget, type RegistryView, type TransactItem, type UpdateOp, type WorkflowSnapshot,
} from "@agentx/contracts";
import { SWEEP_INTERVAL_MS, type MergeRecoveryResult } from "../core/merge/budget.js";
import { failureClassOf } from "../core/merge/failure-class.js";
import type { RepositoryResolver } from "../core/merge/host-port.js";
import { changeRequestRef } from "../core/merge/host-port.js";
import { storeLinkedChangeRequests } from "../core/merge/linked.js";
import { mergedMilestoneItems, mergedStateItems } from "../core/merge/merged.js";
import { createDocumentMilestones, type DocumentMilestones } from "../core/milestones/milestones.js";
import { AUTONOMY_NO_COMPANY_MESSAGE, reconcileTrackingTask, registerMergeActionDecider, rowBudget, type MergeTrackingDependencies, type TrackingReconcileDependencies } from "../core/merge/merge-tracking.js";
import type { MergePeople } from "../core/merge/people.js";
import { outOfOrderMilestoneItems } from "../core/merge/order-watch.js";
import { registryRepositoryResolver } from "../core/merge/resolver.js";
import type { SummaryCheckSource } from "../core/merge/summary-check.js";
import { createPullRequestVerdictSource } from "../core/build-step/pull-request-verdict.js";
import { createStandingFactsSource, summaryCheckOf } from "./rovara-check.js";
import type { CodeMilestones, CodeSettingsReader, HumanEditSink, MergeTask, SessionTimeline } from "../core/merge/seams.js";
import { readMergeTracking, recoveryRowKey, workflowUpdateItem } from "../core/merge/store.js";
import { inRowRead } from "../core/merge/row-task-read.js";
import { mergeStandingPk } from "../core/merge/merge-standing.js";
import { isWokenBand, mergeDueEndItems, mergeDueEntryOf, mergeDueMoveItems, mergeDuePk, mergeDueUpTo, type MergeDueBand, type MergeDueEntry } from "../core/merge/merge-due.js";
import { PassBudgetExhausted } from "../core/sessions/sweep.js";
import { coreTaskMarkKey } from "../core-host/core-task-mark.js";
import { sessionBindingsOf } from "../core/sessions/bindings.js";
import { sessionEventItem } from "../core/sessions/store.js";
import { verifyPublishedChanges } from "../core/build-step/changed-files.js";
import { runTierChecks } from "../core/build-step/tier-checks.js";
import { markTestReviewDue, runTestReviewPass, TEST_REVIEW_STALL_MS, testReviewWaitedMs, type TestReviewPassReport } from "../core/build-step/test-review-pass.js";
import { scopeHoldOf } from "../core/build-step/scope-question.js";
import { skippedPlanning } from "../core/decisions/change-tier.js";
import { growthOwedOf, owedLevelOf } from "../core/merge/grown-owed.js";
import type { TaskFlowDeps } from "../core/task-flow/deps.js";
import { readTask, readTaskFresh } from "../core/task-flow/reads.js";
import { announceTaskEnd, completedByMerge } from "../core/task-flow/task-end.js";
import { closeAfterMerge } from "../core/task-flow/close.js";
import { recordedHeadOf } from "../core/build-step/head-check.js";
import { BoundedMemo } from "../plugins/code-host/github/tracking-memo.js";
import type { TaskRecord } from "../core/task-flow/records.js";
import { flowWorkEventItems } from "../core/work-events/flow-events.js";
import { decisionIndexItemsOfTask } from "../core/task-flow/decision-index.js";

/** The first wait after a pass, and the wait the quiet rows grow to. */
export const TRACKING_POLL_MS = TRACKING_GATE_SECONDS * 1_000;
export const TRACKING_QUIET_MAX_MS = SWEEP_INTERVAL_MS;
/**
 * Batch A+B L1 (B4, DEEP-CHECK-1215 cluster B part 2): the merge sweep is driven by GitHub's events, and polling is the slow safety net. A row whose install delivers webhooks (the row has been woken by one: `lastHintAt`)
 * is woken by every change that matters (pull_request: opened, synchronize, closed, ready, edited; pull_request_review and its comments and threads; check_suite and check_run completed; status), each delivery taken once
 * (`aws/github-core-webhooks.ts`: the delivery id is reserved before the wake, so a redelivery or a duplicate is no second wake) and each wake monotonic (`lastHintAt` only grows, so an event that arrives late or out of order
 * never undoes a later one and never moves the row's due time later). A woken row is fresh and read in the next pass, first (`isFresh`). So a quiet row of such an install is only polled for a webhook GitHub never sent:
 * every `TRACKING_SAFETY_NET_MS`, not every five minutes. A row that has never been woken (an install whose webhooks do not reach Rovara) keeps the five-minute poll. The idle tiers (an hour, six hours) still apply on top.
 */
export const TRACKING_SAFETY_NET_MS = 2 * SWEEP_INTERVAL_MS;
/** The safety net a service uses: its own override, or one cap for every row where a test set the quiet cap alone, else `TRACKING_SAFETY_NET_MS`. */
const safetyNetOf = (options: { safetyNetMs?: number | undefined; quietMaxMs?: number | undefined }): number => options.safetyNetMs ?? options.quietMaxMs ?? TRACKING_SAFETY_NET_MS;
/** The longest a quiet row waits for its next poll: the safety net for a row its webhooks wake, the five-minute poll for one they never have. */
// Review of #2237: "woken by a webhook" is `lastHintKind` (only the webhook ingress writes it), never `lastHintAt` alone: a person's press, a Merge, a sync request and a finished tier run move `lastHintAt` too, so a row
// of an install whose webhooks never reach Rovara would otherwise lose its five-minute poll after its first press or tier run.
export const quietCapOf = (row: { hookWoken: boolean }, quietMaxMs: number, safetyNetMs: number = TRACKING_SAFETY_NET_MS): number => (row.hookWoken ? Math.max(quietMaxMs, safetyNetMs) : quietMaxMs);
/**
 * Rows that nothing has happened to for a day are read hourly, and after a week every six hours (beta 2026-12-14: 125 of 128 rows were due at once, nearly all of them old test work, each read every five minutes forever, and a pass
 * read two rows). A merge, a close, a push, a review, a comment and a finished check each wake the row through a webhook (and a person's press wakes it too), which moves `lastHintAt` and puts the row back on the
 * normal pace; the slow read is the backstop for a webhook that never came. A row with no `changedAt` (written before this) counts its idle time from its last wake or its creation.
 */
export const TRACKING_IDLE_TIERS: ReadonlyArray<{ idleMs: number; waitMs: number }> = [{ idleMs: 7 * 24 * 3_600_000, waitMs: 6 * 3_600_000 }, { idleMs: 24 * 3_600_000, waitMs: 3_600_000 }];
/** The wait of a row that read quiet: its quiet backoff, or the idle tier's when that is longer (a row of unknown age, `idleSince` 0, has none). */
const waitAfterQuiet = (quietWait: number, idleWait: number, idleSince: number): number => Math.max(quietWait, idleSince <= 0 ? 0 : idleWait);
/**
 * Batch GH (E2E-C r7: about 190 open pull requests of earlier runs, each read every ten minutes by the safety net, spent about 100 of GitHub's requests a minute before anything new happened): a row whose webhooks wake it
 * (`hookWoken`) is told of every change, so once it has been quiet for half an hour its safety-net read comes every half hour, and after two hours every hour. A row whose install never delivered a webhook keeps the
 * five-minute poll and the tiers above, which are its only way to see a change.
 */
export const TRACKING_HOOKED_IDLE_TIERS: ReadonlyArray<{ idleMs: number; waitMs: number }> = [{ idleMs: 2 * 3_600_000, waitMs: 3_600_000 }, { idleMs: 30 * 60_000, waitMs: 30 * 60_000 }];
const tierWait = (tiers: ReadonlyArray<{ idleMs: number; waitMs: number }>, idleMs: number): number => tiers.find((tier) => idleMs >= tier.idleMs)?.waitMs ?? 0;
/** The slowest wait the idle tiers give a row that has been idle this long (0: none: the quiet backoff alone); a row its webhooks wake has the hooked tiers too. */
export const idleWaitMs = (idleMs: number, hookWoken = false): number => Math.max(tierWait(TRACKING_IDLE_TIERS, idleMs), hookWoken ? tierWait(TRACKING_HOOKED_IDLE_TIERS, idleMs) : 0);
/**
 * A row's feedback is collected again only after this long when nothing woke it since the last collection that found nothing to do (a comment, a review and a thread's change each wake the row through a webhook, which moves
 * `lastHintAt`). The collection is nine requests and about two seconds of a row's time, repeated every pass of a busy row for nothing. A row woken since, or never collected in this process, collects at once.
 */
export const FEEDBACK_REUSE_MS = 5 * 60_000;
/** What a failing pass waits: its failures times one gate, up to the heartbeat. */
export const TRACKING_FAILURE_MAX_MS = TRACKING_HEARTBEAT_MINUTES * 60_000;
/**
 * Batch C lane C2 (DEEP-CHECK-E2E-AB 2.4, owner decision 1a): the merge sweep runs PER-PR JOBS. One job is one task's tracking row (its pull requests), woken by GitHub's events (pull request, review, comment, check suite,
 * check run, status, a push's `synchronize`), by a person's press, or by its company's due index (`core/merge/merge-due.ts`: the slow safety net). A pass of the minute schedule is only the job runner: it reads the
 * due entries of ITS company (two bounded queries, whatever any other company has open) and runs them, several at once. Each job has its own allowance (`SWEEP_MAX_REQUESTS` GitHub requests, the host's store cap,
 * the pass's time), never shared, so one row cannot cut another off. A job computes first and commits last, in a fixed order: the head's standing, then its Check, then the notice. A job cut off before its commit
 * leaves nothing a person sees changed (see `runJob`).
 */
/** One job: at most this many requests to the code host (a warm row is about 17, a cold one about 35), and a pass at most this long. */
export const SWEEP_MAX_REQUESTS = 256;
export const SWEEP_MAX_MS = 20_000;
/**
 * How many jobs a pass runs at the same time. A row takes 6 to 9 s of GitHub round trips (waiting on the network, not the CPU), so a pass that read one row at a time read two or three a minute. Jobs have nothing to share but
 * the code host's limits (`RATE_THROTTLE_SHARE`, `RATE_RESERVE_SHARE`), so one that hits its own cap stops alone.
 * Batch MR review (E2E-C r6, 40 tasks in one company): eight, not four. A pass starts jobs only in its first 11 s (`ROW_MIN_MS` before its jobs end), so with jobs of 5 to 9 s (E2E-C r3 measured 3.5 to 17 s) four slots ran about
 * eight jobs a minute, and 40 new pull requests needing several visits each queued for 20 minutes and more. Eight slots run the same jobs (the same GitHub requests in all) in about half the minutes; the rate guards above still
 * drop a pass to one job long before people's own quota is touched, and each job keeps its own request and store caps.
 */
export const MERGE_JOBS_AT_ONCE = 8;
/**
 * While less than this share of GitHub's rate limit is left (and the window has not reset), the sweep PACES its jobs by what is left (`pacedJobsPerMinute`), long before the reserve (`RATE_RESERVE_SHARE`) stops it altogether.
 * Batch GH (E2E-C r7, beta 2026-12-17: an installation of 8,450 requests an hour): it used to drop straight to one job at a time until the window reset, 2 to 4 jobs a minute for 11 minutes, while the requests left would
 * have paid for 15 or more; new pull requests waited 5 to 6 minutes for their first Check and cards 7 minutes and more for their next read.
 */
export const RATE_THROTTLE_SHARE = 0.25;
/**
 * What pacing keeps of the limit at the window's reset: the jobs a minute are what the requests left above this, spread over the minutes to the reset, pay for. It is above the reserve that stops the sweep (`RATE_RESERVE_SHARE`,
 * `RATE_RESERVE_MIN`), so a paced sweep does not reach that stop, and what a person's own actions spend in the meantime comes out of the gap between them.
 */
export const RATE_PACE_KEEP_SHARE = 0.1;
/** What one job is taken to cost before any job of the company has been measured: a cold row's requests (a warm row is about 17). */
export const JOB_REQUESTS_DEFAULT = 35;
/** How much the latest job counts in the measured cost of a job (a running average, so one odd job does not swing the pace). */
export const JOB_REQUESTS_WEIGHT = 0.2;
/** GitHub's rate limit as the sweep's requests last saw it, the measured cost of a job, and the jobs the pace still allows (`credits`, refilled at the paced rate, at most one minute of them). */
interface RatePace { remaining: number; limit: number; resetAt: number; credits: number; creditsAt: number }
/** By company, in the process (and kept on the store while pacing, so a fresh host of the same company paces from its first job: `RATE_PACE_KEY`). */
const ratePaces = new Map<string, RatePace>();
const jobRequestCosts = new Map<string, number>();
/** Forgets the rate-limit state and the measured job cost (a test, or a host that starts again with a new installation token). */
export const forgetRateThrottle = (): void => { ratePaces.clear(); jobRequestCosts.clear(); };
/**
 * How many jobs a minute the requests left pay for, or undefined when the sweep is not short of them (more than `RATE_THROTTLE_SHARE` left, or the window has reset): the requests above `RATE_PACE_KEEP_SHARE` of the limit,
 * spread evenly over the minutes until the window resets, at the measured requests of a job. Never under one a minute while above the reserve (the reserve's own stop still ends the pass). Pure.
 */
export function pacedJobsPerMinute(state: { remaining: number; limit: number; resetAt: number }, perJob: number, at: number): number | undefined {
  if (state.resetAt <= at || state.remaining >= Math.ceil(state.limit * RATE_THROTTLE_SHARE)) return undefined;
  const keep = Math.max(RATE_RESERVE_MIN, Math.ceil(state.limit * RATE_PACE_KEEP_SHARE));
  const minutes = Math.max(1, (state.resetAt - at) / 60_000);
  return Math.max(1, Math.floor((state.remaining - keep) / (minutes * Math.max(1, perJob))));
}
/**
 * The least time one job needs to read its pull request (changed files, feedback, checks and reviews are three phases of GitHub calls). A job is started only while this much of the pass's window is left: one that began on
 * less could only time out (beta 2026-12-08: rows of 3.4 s all failed, for days; rows with 6 s or more finished). It stays due and is read first by the next pass.
 */
export const ROW_MIN_MS = 6_000;
/** The pass's jobs end this long before the pass deadline (a smaller share of a short pass), so their settle writes always fit. */
export const SETTLE_RESERVE_MS = 3_000;
export const SETTLE_RESERVE_SHARE = 0.15;
/**
 * What a job keeps for its commit: this many of its GitHub requests (the Check's source, its write, its read back) and this much of its time. A job begins its commit only while both are left, and from then on its store cap
 * no longer cuts it (`MergeJobControl.openCommit`): a commit is never left half done by a cap. A job that has not this much left when it reaches its commit writes nothing and is read again after one poll.
 */
export const COMMIT_RESERVE_REQUESTS = 8;
/** How long after its enrolment finished a company reads the old index again (a page a pass) for rows written with no entry, by an older release during a rolling deploy. */
export const ENROL_RESCAN_MS = 60 * 60_000;
/** The most due entries a pass reads of each band (one page of its company's due index). */
export const DUE_PAGE_MAX = 100;
/** Batch GH: while the sweep is short of GitHub's requests, the woken band takes this many turns for each turn of the timed band (`dueOrder`). */
export const WOKEN_TURNS_WHEN_SHORT = 3;
/**
 * Batch GH: the rows whose last read found nothing new (the quiet band, the slow safety net) take one turn for each this many of the news and the retries (`dueOrder`). Review of #2275: in every pass, not only while short:
 * the burst is slot-bound before it is request-bound, and old quiet rows read with the timed band in due order took every other slot of a full pass from the news (simulation: 18.1 min, and 23.1 min with slower verifies).
 */
export const QUIET_TURNS = 7;
/**
 * `woken` and `timed` in turns: `wokenTurns` of the woken for each of the timed; what is left of either once the other runs out follows in order. `phase` starts the pattern that many places in (0: the woken first). Pure.
 */
export function inTurns<T>(woken: readonly T[], timed: readonly T[], wokenTurns: number, phase = 0): T[] {
  const cycle = Math.max(1, wokenTurns) + 1;
  const order: T[] = [];
  let w = 0;
  let t = 0;
  for (let place = phase % cycle; w < woken.length || t < timed.length; place += 1) {
    const timedTurn = place % cycle === cycle - 1;
    if ((timedTurn && t < timed.length) || w >= woken.length) order.push(timed[t++]!);
    else order.push(woken[w++]!);
  }
  return order;
}
/**
 * The phase of a pass's turns (`inTurns`): 0 while the pass plans a whole cycle of turns, so it starts with the news; else the minute of the pass, so the cycle moves on by one place a minute. Review of #2275: a paced
 * pass plans one to three jobs, so turns that always started with the news gave the timed band (and the quiet band, below eight jobs) no turn at all for as long as the sweep was short, up to the rest of GitHub's hour.
 */
const turnPhase = (at: number, most: number, wokenTurns: number): number => (most > wokenTurns ? 0 : Math.floor(at / TRACKING_POLL_MS));
/**
 * The order a pass takes the woken, timed and quiet entries in (after the first reads): the woken and timed in turn (three woken for each timed while short of GitHub's requests), then the quiet band one turn in eight; a
 * pass that plans fewer jobs than a cycle moves its turns on by a place each minute (`turnPhase`), so no band waits more than a cycle of minutes for a turn, whatever the page size. Pure.
 */
export function dueOrder(at: number, most: number, short: boolean, woken: readonly MergeDueEntry[], timed: readonly MergeDueEntry[], quiet: readonly MergeDueEntry[]): MergeDueEntry[] {
  const turns = short ? WOKEN_TURNS_WHEN_SHORT : 1;
  // The quiet cycle runs one minute ahead of the timed one, so a one-job pass never gives the quiet band the minute the timed band's turn comes first (minute 7 of 8 would be both).
  return inTurns(inTurns(woken, timed, turns, turnPhase(at, most, turns)), quiet, QUIET_TURNS, turnPhase(at + TRACKING_POLL_MS, most, QUIET_TURNS));
}
export const COMMIT_RESERVE_MS = 3_000;
/** One job's time is split in phases that never take each other's time: verify takes this share of it, feedback takes `FEEDBACK_SHARE` of what is left, reconcile takes the rest. */
export const VERIFY_SHARE = 0.45;
/**
 * A row whose changed files are still owed (its last verify did not finish) reads them on an allowance of its own: this many requests and this share of the job's time. The requests still count against the job's total.
 */
export const VERIFY_OWED_REQUESTS = 64;
export const VERIFY_OWED_SHARE = 0.7;
export const FEEDBACK_SHARE = 0.4;
/**
 * How many jobs in a row a row cut before its commit is put back for the very next pass. Past that it waits as a failed job does (one poll times its attempts, in the timed band), so a row that is cut every time cannot take
 * a woken slot each minute from the other rows.
 */
export const CUT_REQUEUE_MAX = 3;
/**
 * Batch MR (E2E-C r6, 40 tasks in one company): the failures that are this job's own shortfall, not the code host's answer and not a real error: the verify phase did not finish within its share (`verify_unfinished`), the job was
 * cut by its own caps or the pass's time (`pass_allowance`, `budget_exhausted`, `request_cap`), or a claim was left by a job that never settled (`job_cut`). Such a row waits one poll, never a wait that grows by a poll each time
 * (ten cards waited 1+2+3+4+5 minutes between visits), and a wake that carries news may skip what is left of that poll (`wakeDueAt`). A code host's rate limit and a real error keep the growing wait. `attempts` still counts them.
 */
export const OWN_SHORTFALL_FAILURES: ReadonlySet<string> = new Set(["verify_unfinished", "pass_allowance", "budget_exhausted", "request_cap", "job_cut"]);
/**
 * How many failures in a row a row whose failure is the job's own shortfall is read again one poll later. Past that the wait grows again, by one poll a failure from one poll: a pull request whose files can never be read within a
 * job (thousands of files, a repository the project no longer names) costs its verify requests only every few minutes, never every minute for ever. The worst row of E2E-C r6 failed 5 to 6 times in a row before it was read.
 */
export const OWN_SHORTFALL_FAST_MAX = 6;
/** Whether a failure's reason is this job's own shortfall (`OWN_SHORTFALL_FAILURES`). */
export const isOwnShortfall = (reason: unknown): boolean => typeof reason === "string" && OWN_SHORTFALL_FAILURES.has(reason);
/**
 * The wait after `attempts` failed jobs in a row, the last for `reason`: one poll for the job's own shortfall (up to `OWN_SHORTFALL_FAST_MAX` in a row, then one more poll each), else one poll times the failures (a code host's
 * limit, a real error). Never more than the heartbeat.
 */
export const failureWaitMs = (pollMs: number, attempts: number, reason: unknown): number => Math.min(pollMs * (isOwnShortfall(reason) ? Math.max(1, attempts - OWN_SHORTFALL_FAST_MAX + 1) : attempts), TRACKING_FAILURE_MAX_MS);
/** The sweep owns the GitHub requests of a background pass only: it stops while less than this share of the rate limit (and never fewer than the minimum) is left, so a person's own action has requests to use. */
export const RATE_RESERVE_SHARE = 0.05;
export const RATE_RESERVE_MIN = 200;
/** One task's lighter-flow checks: their own allowance of requests, and at most this much of a pass's time (the reviewer calls are bounded on their own). */
export const TIER_CHECKS_MAX_REQUESTS = 256;
export const TIER_CHECKS_MAX_MS = 4 * 60_000;
/** One tier pass, all tasks together: the rest wait for the next pass (they are taken oldest run first). */
export const TIER_PASS_MAX_MS = 10 * 60_000;
/** How long a task may wait for a tier pass before the install says loudly that none runs. */
export const TIER_STALL_MS = 30 * 60_000;
/**
 * How many passes in a row a tier task that was `deferred` (one review answered and kept, no time for the next) keeps its place at the front. A deferral is progress only while the kept review is reused: one that is not (its keep
 * failed, or the reviewer never fits a pass) would otherwise stand first for ever and take every pass's time from the tasks behind it. Past this it goes to the back once, as a task that could not run does.
 */
export const TIER_DEFER_KEEP_MAX = 2;
/** What the task says when its pull request ended at a head Rovara did not check. */
export const MERGED_OUTSIDE = "The pull request was merged with commits Rovara did not check, so this is not a merge of the code Rovara checked. Look at what was merged, then close this task.";
export const CLOSED_OUTSIDE = "The pull request was closed on the code host with commits Rovara did not check. Look at it there, then close this task.";

/** When a row's feedback was last collected and found nothing to do, by company and task: in this process only (a restart collects once more), so no pass depends on it. */
const feedbackCollectedAt = new BoundedMemo<number>(5_000, FEEDBACK_REUSE_MS);
/** Forgets every kept collection (a host that must collect on its next pass whatever woke the rows, a journey that adds feedback with no webhook). */
export const forgetFeedbackCollections = (): void => { feedbackCollectedAt.clear(); };

type Log = (entry: Record<string, unknown>) => void;

/** What a row's last pass could not finish, kept on its recovery row for whoever looks: the pull request's files were not all read from the code host, or its feedback was not collected. Cleared by a pass that finished. */
type ReadState = "github_read_incomplete" | "feedback_incomplete";
/** A tracking row as one job reads it (fields of the row only; its task's company is checked before anything is read for it). */
interface DueRow { taskId: string; attempts: number; quiet: number; nextAttemptAt: number; lastAttemptAt: number; lastHintAt: number; /** A webhook has woken the row (`lastHintKind`): its install delivers events, so polling is only the safety net. */ hookWoken: boolean; /** The last pass could not read the pull request's files from the code host: the change's tier is still owed. */ verifyOwed: boolean; /** Since when nothing happened to the row: the later of its last change, its last wake and its creation (0: unknown). Old rows wait longer (`TRACKING_IDLE_TIERS`). */ idleSince: number; /** The entry of the company's due index the row names (`merge-due.ts`). */ dueSk?: string }
/** `recheckAt`: the time the reconcile named for the answer to change by itself (the end of the "is there CI here" wait), kept apart from the result's `nextAt`, which an unfinished feedback read shortens to one poll. */
interface RowOutcome { result: MergeRecoveryResult; readState?: ReadState; recheckAt?: number }
/** The time a reconcile named for its answer to change by itself, as a row outcome's field. */
const namedRecheck = (reconciled: MergeRecoveryResult): { recheckAt?: number } => (reconciled.kind === "OBSERVED" && reconciled.nextAt !== undefined ? { recheckAt: reconciled.nextAt } : {});
/**
 * A row's outcome from its reconcile and what its other phases left. Feedback that did not finish asks for another look in one poll (`soonest`); it is not a failure of the pull request's tracking (no growing wait). Lane R: a
 * review of Rovara's own test is never this job's (the review pass asks it and wakes the row when its answer is kept), so the job never waits on one.
 */
function rowOutcomeOf(reconciled: MergeRecoveryResult, read: { unverified: boolean; unfinished: boolean }, soonest: number): RowOutcome {
  const readState = read.unverified ? { readState: "github_read_incomplete" as const } : read.unfinished ? { readState: "feedback_incomplete" as const } : {};
  if (reconciled.kind !== "OBSERVED" || !read.unfinished) return { result: reconciled, ...namedRecheck(reconciled), ...readState };
  const soon = Math.min(soonest, reconciled.nextAt ?? Number.MAX_SAFE_INTEGER);
  return { result: { kind: "OBSERVED", nextAt: soon }, ...namedRecheck(reconciled), ...readState };
}
/**
 * The end of a wait the reconcile named (`named`), kept on the row EXACTLY: the row is due in the woken band at that time, so the first pass at or after it reads the row. E2E-C r2 (2026-12-17): it used to be held to no sooner
 * than the row's own next poll (`at + pollMs`), so a read 57 s before the end of the "is there CI here" wait put the row one poll on, just past the next pass, and a no-CI pull request said "checking" two minutes after the
 * wait ended. A pass reads the due index once, so a time named just ahead is read in the next pass, never in a loop. Undefined when none was named or it has passed.
 */
const recheckOf = (named: number | undefined, at: number): number | undefined => (named !== undefined && named > at ? named : undefined);

// ---- the session timeline and the milestone hook

/** The session's event log is the timeline: a status line is one event of the system, written once for the same id. */
export function sessionTimeline(): SessionTimeline {
  return {
    statusLine: (session, event) => sessionEventItem({ orgId: session.orgId, sessionId: session.sessionId }, { eventId: event.eventId, at: event.at, type: "status", actor: { kind: "system" }, text: event.text }),
  };
}

/**
 * The milestone hook over the document store (`core/milestones`): the items of one milestone are a row in the task's partition (written only if absent, so a repeat of the same occurrence adds nothing) and a line on
 * the task's session, in the transaction of the change that caused it. `deliver` tells the handlers an adapter registered after the commit; none are registered by default (a `channel` adapter reads the session's
 * change, `core/notify`), and `deliverDue`, run by the host's tick, tells again a handler that was not told.
 */
export function createMilestoneService(options: Parameters<typeof createDocumentMilestones>[0]): DocumentMilestones {
  return createDocumentMilestones(options);
}

// ---- the task as the merge core reads it

/** The part of the task record the merge core reads. A task of another company reads as absent. */
export function mergeTaskOf(record: TaskRecord, companyId: OrgId): (MergeTask & { orgId: OrgId }) | undefined {
  if (record.companyId !== companyId) return undefined;
  return {
    taskId: record.taskId, orgId: companyId, project: record.project, startingRevision: record.startingRevision, workspaceId: record.workspaceId,
    ...(record.sessionId === undefined ? {} : { sessionId: record.sessionId }), ...(record.closedAt === undefined ? {} : { closedAt: record.closedAt }),
    ...(record.releasedAt === undefined ? {} : { releasedAt: record.releasedAt }), ...(record.workflow === undefined ? {} : { workflow: record.workflow }),
    ownerId: record.workflow?.ownerId ?? record.ownerKey, ownerName: record.developerName ?? "the owner", creatorId: record.developerId,
    ...(record.secondOpinion === undefined ? {} : { secondOpinion: record.secondOpinion }), ...(record.secondReviewAcknowledged === undefined ? {} : { secondReviewAcknowledged: record.secondReviewAcknowledged }),
  };
}

const numberOf = (row: Record<string, unknown> | undefined, name: string, fallback = 0): number => typeof row?.[name] === "number" ? row[name] : fallback;

/** The company of a tracking row: the one it names, or the core's mark on its task (a row written before the due index). Undefined: neither says (a retired task's row). */
async function rowCompanyOf(store: Pick<TaskFlowDeps["store"], "get">, row: Record<string, unknown>, taskId: string): Promise<string | undefined> {
  if (typeof row["companyId"] === "string") return row["companyId"];
  const mark = await store.get(coreTaskMarkKey(taskId));
  return typeof mark?.["orgId"] === "string" ? mark["orgId"] : undefined;
}

/**
 * Makes a tracking row's job due sooner (the service's `wake`), for a caller that has no service at hand: the hosted Merge button, right after a merge, so the next job records the merge in the task's workflow (MERGED,
 * with its milestone), and when the merge core asks for a branch to be brought up to date; and a webhook, which only nudges. Does nothing for a task with no tracking row. Best effort.
 *
 * A wake records WHEN it came (`lastHintAt`, never moved back), so a job that is reading the row right now cannot overwrite it, and moves the row's entry of its company's due index to the woken band (`merge-due.ts`), due
 * then: the next pass runs it among the first. It never makes a row due later, and a row that is failing (`attempts` above 0) is never made due before its failure wait is over (its last attempt plus the failures times one gate,
 * up to the heartbeat): a busy pull request's events cannot make a stalling read run every few seconds. A caller that acts for a person (a Merge press) passes `bypassBackoff`.
 */
export async function wakeMergeTracking(store: Pick<TaskFlowDeps["store"], "get" | "update" | "transact">, taskId: string, now: number, options: { pollMs?: number; bypassBackoff?: boolean } = {}): Promise<void> {
  const key = recoveryRowKey(taskId);
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) if (await wakeOnce(store, { key, taskId, now }, options)) return;
  } catch { /* best effort: the due index's safety net finds the row on its own time */ }
}

/**
 * When a wake makes a row due: now, or, for a failing row (`attempts` above 0), the end of its failure wait when that is later; a caller acting for a person passes `bypassBackoff`. Batch MR: a row whose last failure was the job's
 * own shortfall (`lastFailure`, `isOwnShortfall`) waits only one poll after its last attempt, so the news (a webhook, a kept test review) is read in the next pass, never one poll times its failures later; still never sooner
 * than one poll after the last attempt.
 */
function wakeDueAt(row: Record<string, unknown>, now: number, options: { pollMs?: number; bypassBackoff?: boolean }): number {
  const attempts = numberOf(row, "attempts");
  const lastAttemptAt = numberOf(row, "lastAttemptAt", typeof row["updatedAt"] === "string" ? Date.parse(row["updatedAt"]) || 0 : 0);
  const failureWait = attempts > 0 && options.bypassBackoff !== true ? lastAttemptAt + failureWaitMs(options.pollMs ?? TRACKING_POLL_MS, attempts, row["lastFailure"]) : 0;
  return Math.max(now, failureWait);
}

/** One read and conditional write of a wake. True when the wake is done (no tracking row, or the write applied); false when another writer moved the row's entry first (read it again). A refused update throws. */
async function wakeOnce(store: Pick<TaskFlowDeps["store"], "get" | "update" | "transact">, at: { key: ReturnType<typeof recoveryRowKey>; taskId: string; now: number }, options: { pollMs?: number; bypassBackoff?: boolean }): Promise<boolean> {
  const { key, taskId, now } = at;
  const row = await store.get(key);
  if (row === undefined || row["kind"] !== "tracking") return true;
  const rowNext = numberOf(row, "nextAttemptAt", Number.MAX_SAFE_INTEGER);
  // Batch MR: never later than the row's own next attempt (a wake only brings a row forward: a failed job's row due for the next pass stays due for it), and never before now.
  const dueAt = Math.max(now, Math.min(wakeDueAt(row, now, options), rowNext));
  const nextAttemptAt = Math.min(rowNext, dueAt);
  const ops = [change.set("nextAttemptAt", nextAttemptAt), change.set("quiet", 0), change.set("lastHintAt", Math.max(numberOf(row, "lastHintAt"), now))];
  const condition = when.and(when.present(), when.eq("kind", "tracking"));
  const companyId = await rowCompanyOf(store, row, taskId);
  const fromSk = typeof row["dueSk"] === "string" ? row["dueSk"] : undefined;
  const from = mergeDueEntryOf(fromSk);
  // Never later than the entry it has: an entry already woken (or a first read) and due sooner stays where it is.
  if (companyId === undefined || (isWokenBand(from?.band) && from!.atMs <= dueAt)) { await store.update({ key, ops, condition }); return true; }
  // Batch MR: a row no job has read yet (a new pull request's webhook) keeps its first-read mark: its first job is taken before the pass's other rows.
  const move = mergeDueMoveItems({ companyId, taskId, fromSk, to: { band: "W", atMs: dueAt }, ops, condition, firstRead: typeof row["lastAttemptAt"] !== "number" });
  return (await store.transact(move.items)).applied;
}

/** A wake for a person's own action (the Merge press, a branch the press found behind): never delayed by a failing row's wait. Only background wakes (a webhook) respect it. */
export const wakeMergeTrackingForPerson = async (store: Pick<TaskFlowDeps["store"], "get" | "update" | "transact">, taskId: string, now: number): Promise<void> => {
  // PR-SYNC-1: a person's own action is a touch: it ends the 3-day idle pause of the task's pull requests.
  await touchHumanActivity(store, taskId, now);
  await wakeMergeTracking(store, taskId, now, { bypassBackoff: true });
};

const budgetExhausted = (): Error => {
  const exhausted = new Error("the sweep used its request allowance");
  exhausted.name = "GithubBudgetExhaustedError";
  return exhausted;
};

/** A budget for one sweep: a request allowance and a deadline shared by everything it reads. `stop` ends its timer. */
export function createReadBudget(now: () => number, limits: { requests: number; ms: number } = { requests: SWEEP_MAX_REQUESTS, ms: SWEEP_MAX_MS }): { budget: ReadBudget; stop: () => void } {
  const controller = new AbortController();
  const startedAt = now();
  let requests = 0;
  const timer = setTimeout(() => controller.abort(), limits.ms);
  timer.unref();
  return {
    stop: () => clearTimeout(timer),
    budget: {
      signal: controller.signal,
      beforeRequest: () => {
        if (controller.signal.aborted || now() >= startedAt + limits.ms || requests >= limits.requests) {
          controller.abort();
          throw budgetExhausted();
        }
        requests += 1;
      },
    },
  };
}

/**
 * One job's GitHub requests and time: at most `requests`, of which `reserve` are kept for its commit (the Check's source, its write and read back) and given only once the commit is opened (`openCommit`), and at most `ms`.
 * A request past what the job may use cuts the job (`cut()`: it then never opens its commit) and ends its signal, as the old sweep's budget did. `used()`: what it made (the cost line's `githubRequests`).
 */
export function createJobBudget(now: () => number, limits: { requests: number; ms: number; reserve: number }): { budget: ReadBudget; stop: () => void; used: () => number; cut: () => boolean; openCommit: () => boolean; closeCommit: () => void } {
  const controller = new AbortController();
  const startedAt = now();
  let made = 0;
  let cut = false;
  let open = false;
  const timer = setTimeout(() => controller.abort(), Math.max(1, limits.ms));
  timer.unref();
  return {
    stop: () => clearTimeout(timer),
    used: () => made,
    cut: () => cut,
    openCommit: () => { if (cut || controller.signal.aborted || made + limits.reserve > limits.requests) return false; open = true; return true; },
    closeCommit: () => { open = false; },
    budget: {
      signal: controller.signal,
      beforeRequest: () => {
        if (controller.signal.aborted || now() >= startedAt + limits.ms || made >= (open ? limits.requests : limits.requests - limits.reserve)) {
          cut = true;
          controller.abort();
          throw budgetExhausted();
        }
        made += 1;
      },
    },
  };
}

/**
 * One phase of one row (verify, feedback or reconcile): its OWN timer and signal, so a phase that stalls ends at its own time (the signal also ends the GitHub requests in flight, through the request context) and never takes
 * the time of the phase after it. It shares only the request count of its `parent`, and ends with the parent.
 */
export function createPhaseBudget(now: () => number, parent: ReadBudget, ms: number): { budget: ReadBudget; stop: () => void } {
  const own = new AbortController();
  const startedAt = now();
  const timer = setTimeout(() => own.abort(), Math.max(1, ms));
  timer.unref();
  const signal = AbortSignal.any([parent.signal, own.signal]);
  return {
    stop: () => clearTimeout(timer),
    budget: {
      signal,
      beforeRequest: () => {
        if (signal.aborted || now() >= startedAt + ms) { own.abort(); throw budgetExhausted(); }
        parent.beforeRequest();
      },
    },
  };
}

/** What a host wraps around each phase so the GitHub requests made inside it end with the phase, are logged with their timing and report the rate limit (the GitHub plugin's request context). Default: nothing. */
export interface SweepRequestScope {
  <T>(context: { signal: AbortSignal; log: (entry: Record<string, unknown>) => void; onRateLimit: (state: { remaining: number; limit: number; resetAt: number }) => void; /** What the phases of one row read of a pull request, for that row only (see `github/request-context.ts`). */ rowReads?: Map<string, unknown> }, work: () => Promise<T>): Promise<T>;
}

/** The repository of a task's project, on the code host its record names (and the runner that reads that host's build logs, when one is registered). */
export function createRepositoryResolver(flow: Pick<TaskFlowDeps, "projects">, registry: RegistryView): ReturnType<typeof registryRepositoryResolver> {
  return registryRepositoryResolver(registry, {
    async pinned(project, revision, repositoryId) {
      const found = (await flow.projects.revision(project, revision))?.definition.repositories.find((entry) => entry.name === repositoryId);
      return found === undefined ? undefined : { url: found.url, ...((found as { host?: { kind: string } }).host === undefined ? {} : { host: (found as { host: { kind: string } }).host }) };
    },
    // The runner that reads this host's build logs, built for the repository it serves (a host may register none: a CI fix is then told which check failed, without the log).
    checkRunner: (kind, repository) => registry.get("check-runner", kind)?.create({ allowedRepositories: [repository.url] }),
  });
}

export interface MergeTrackingServiceOptions {
  flow: TaskFlowDeps;
  registry: RegistryView;
  companyId: OrgId;
  milestones: CodeMilestones;
  /** Who a person is on the code host, and whether their approval counts. Not defaulted: a host with one owner passes `soleOwnerPeople`, a host with members passes a reader over its own identity (`createIdentityMergePeople`). */
  people: MergePeople;
  /** The project's code settings (self-approval, merge method, reviewers). Not defaulted: a host with fixed settings passes `fixedCodeSettings(...)`. */
  settings: CodeSettingsReader;
  timeline?: SessionTimeline;
  /** Deployed hosts inject a company-scoped resolver; no provider is constructed here. */
  repository?: RepositoryResolver;
  /**
   * The store whose writes are always kept (never cut by a job's cap): the tier reviews' call count and kept answers (see `runTierChecks`), each row's claim and settle and its due entry, and the head's standing and
   * Check records. Absent: the flow's store.
   */
  paidStore?: TaskFlowDeps["store"];
  ciMode?: MergeTrackingDependencies["ciMode"];
  /** TE-E0 / L4-EVCI: the project's CI evidence settings (the checks the customer marked, and their own eval check), read per pass; the host stores them. Absent: nothing is marked or named and a pass is what it always was. */
  ciEvidence?: MergeTrackingDependencies["ciEvidence"];
  /** TE-E0 option B: the host's per-test report parser. Absent: no per-test report is read. */
  reportParser?: MergeTrackingDependencies["reportParser"];
  /**
   * TE-B4: the one "Rovara" Check on each head. The host decides whether it is written and where it points (`enabled`, `facts`, `detailsUrl`, `personName`); the service adds the verdict: unless the host gives its own `verdict`, the
   * Check's text carries the same verdict sentence as the pull request's description (`createPullRequestVerdictSource`, L4-PRP). Absent: no Check is written, as before.
   */
  summaryCheck?: SummaryCheckSource;
  /** MR3b: the dependency facts between a task's repositories (`createRepositoryEdgesSeam`). Absent: a pull request merged out of order is not warned about, and no pull request is held for the order. */
  repositoryEdges?: ((task: MergeTask) => unknown) | undefined;
  /** L4-LM1c: told when a pass sees a head a person pushed (learning from people's edits to Rovara's pull requests). Absent: nothing is told. */
  humanEdit?: HumanEditSink | undefined;
  /**
   * Told right after a sweep row's pass changed what the task's view reads (a tracking item written: CI settled, the pull request ready or not, a head moved). The merge wait is read from those items, so no task record changes
   * when "Ready to merge" becomes true; without this, a chat or ticket thread heard of it only at the session sweep's next visit to the task (6.5 to 7.5 minutes after the web page showed it, beta 2026-12-14). Best effort and
   * time-bounded by the sweep: a throw is logged, never a failed row.
   */
  onChanged?: ((taskId: string) => Promise<void>) | undefined;
  /** Milliseconds since the epoch. The host's clock, so a test can move it. */
  now: () => number;
  log?: Log;
  /** Wraps each phase of a row (`SweepRequestScope`): the host passes the GitHub plugin's request context. Absent: the phases still have their own budgets and signals, but no request is timed, logged or ended by the signal. */
  requestScope?: SweepRequestScope;
  /** Overrides, for tests: the rows' first wait and the quiet cap. */
  pollMs?: number;
  quietMaxMs?: number;
  /** Overrides `TRACKING_SAFETY_NET_MS` (a test). A test that sets `quietMaxMs` alone keeps one cap for every row. */
  safetyNetMs?: number;
  /** Overrides `ROW_MIN_MS` (the least time a job is given). */
  rowMinMs?: number;
  /** How many jobs a pass runs at the same time (`MERGE_JOBS_AT_ONCE` on the deployed host). Absent: one at a time. */
  jobsAtOnce?: number;
  /**
   * Runs one job with its own store allowance (the deployed host: `mergeJobBounds` in aws/core-job-pass.ts, whose store the host built `flow` over, so the job's store calls count against that job only). Absent: a job
   * whose store is not counted (a host with no store limit: the laptop, a test of the merge logic).
   */
  jobScope?: MergeJobScope;
}

/** The phases of one merge job, in order: what its store calls are counted under (`merge_job.done`). */
export const MERGE_JOB_PHASES = ["claim", "read", "verify", "feedback", "reconcile", "commit", "settle", "notify"] as const;
export type MergeJobPhase = typeof MERGE_JOB_PHASES[number];
/** What one job spent of the store, in all and per phase, and whether its safety cap was reached. */
export interface MergeJobCost { capHit: boolean; /** A store call failed while the job computed: it never commits. */ faulted: boolean; operations: number; items: number; bytes: number; phases: Record<MergeJobPhase, { operations: number; items: number; bytes: number }> }
/** One running job's allowance, as the host keeps it. */
export interface MergeJobControl {
  /** Names the phase the job's next store calls are counted under. */
  phase(name: MergeJobPhase): void;
  /**
   * Whether the job may begin its commit (the head's standing, then its Check): its store cap was never reached and the commit's reserve is left. From a true answer on, the job's store calls are counted but never cut,
   * so a commit is never left half done. False: the job writes nothing a person sees and is read again.
   */
  openCommit(): boolean;
  /** Ends the commit of one pull request: the job's next pull request computes under its cap again, and opens a commit of its own only if it is clean (`openCommit`). */
  closeCommit(): void;
  cost(): MergeJobCost;
}
/** Runs one job inside its own allowance. */
export type MergeJobScope = <T>(work: (job: MergeJobControl) => Promise<T>) => Promise<T>;
/** A job with no store limit (the laptop, a test): it counts nothing and may always commit. */
const UNCOUNTED_JOBS: MergeJobScope = async (work) => await work({
  phase: () => undefined, openCommit: () => true, closeCommit: () => undefined,
  cost: () => ({ capHit: false, faulted: false, operations: 0, items: 0, bytes: 0, phases: Object.fromEntries(MERGE_JOB_PHASES.map((name) => [name, { operations: 0, items: 0, bytes: 0 }])) as MergeJobCost["phases"] }),
});

export interface MergeTrackingService {
  /** The dependencies of one tracking pass (the same a test may call `trackPullRequest` with). */
  readonly deps: TrackingReconcileDependencies;
  /**
   * One pass of the job runner: the company's due jobs (woken and timed, in turn, oldest due first), each run once as its own job, several at once, while the pass has time. Never throws; one pass at a time. `complete`:
   * every job that was due when the pass began was run, and none failed to start.
   */
  /** `moreDue` (Batch MR): the pass ran jobs and stopped with rows of its company still due (its planned entries all taken, or some left for want of time): the host may give it another batch (`CoreJob.moreDue`). */
  sweep(options?: { budgetMs: number }): Promise<{ attempted: number; complete: boolean; moreDue?: boolean }>;
  /** Makes a task's tracking row due now (a push of Rovara's, the owner's Retry). Does nothing for a task with no row. */
  wake(taskId: string): Promise<void>;
  /** When every row is paused until, if the code host asked Rovara to slow down (milliseconds since the epoch). */
  readonly pausedUntil: () => number | undefined;
  /** Pauses every row (and the comment poll) until the time a code host named when it asked Rovara to slow down. */
  pauseUntil(retryAt: number): void;
  /** Waits for a sweep that is running. */
  idle(): Promise<void>;
  /** The lighter flow's checks for the tasks the sweeps found owing them, each in its own allowance (model calls take long; the sweep never waits for them). Answers how many ran. `endsAt`: when the function running the pass ends (ms since the epoch), so no review call is started that it would cut off. */
  tierChecks(options?: { endsAt?: number }): Promise<number>;
  /**
   * Lane R: the reviews of Rovara's own tests the merge jobs found owed, in a pass of their own (`core/build-step/test-review-pass.ts`): several tasks at once, each with its own request allowance, none started with less than its
   * least time left before `endsAt`. A task whose answer was kept has its row woken, so the next merge pass commits its card and Check. One pass at a time.
   */
  testReviews(options?: { endsAt?: number }): Promise<TestReviewPassReport>;
}

/** What recording a merge needs: the flow's store, the milestones and the session's timeline of ONE company (the tracking pass and the Merge press give the same). */
export interface MergeRecordContext { flow: TaskFlowDeps; milestones: CodeMilestones; timeline: SessionTimeline; companyId: OrgId; log: Log }

/**
 * Records a pull request the host says merged (or closed, or open again) in the workflow, with the milestone and the state it leaves, in ONE commit, then tells the handlers and, when it completed the task, the host and the task's close.
 * The one place both the tracking pass (`observeMerge`) and the Merge press (`recordPressMerge`) record a merge, so they agree. `more` adds items of the caller to the same commit. Nothing is written twice: the workflow's revision is the
 * commit's condition, and the audit event and milestone ids name the task and the pull request.
 */
async function commitMergeObservation(
  ctx: MergeRecordContext, task: MergeTask & { orgId: OrgId }, workflow: WorkflowSnapshot, pullRequest: NonNullable<WorkflowSnapshot["pullRequests"]>[number], state: "MERGED" | "CLOSED" | "OPEN",
  details: { mergedBy?: string | undefined; mergeCommit?: string | undefined }, at: string, more?: (next: WorkflowSnapshot) => Promise<TransactItem[]>,
): Promise<{ applied: boolean; next: WorkflowSnapshot }> {
  const { flow, milestones, timeline, log } = ctx;
  const store = flow.store;
  const taskId = task.taskId;
  const next = observeWorkflowPullRequest(workflow, { repositoryId: pullRequest.repositoryId, number: pullRequest.number, candidateDigest: pullRequest.candidateDigest, state, source: "CODE_HOST", observedAt: at }, at);
  const items: TransactItem[] = [
    workflowUpdateItem(taskId, next, workflow.revision, workflow),
    ...await decisionIndexItemsOfTask(flow, { taskId, before: workflow, after: next }),
    ...await mergedMilestoneItems({ milestones, bindings: { read: (orgId, sessionId) => sessionBindingsOf(store, orgId, sessionId) } }, task, workflow, next, at),
    // L4-SC (DEC 254z c): a merged plan's setup change leaves ONE "Update setup" offer, in the merge's own transaction. Never blocks the merge: a plan that cannot be read adds nothing.
    ...await mergedStateItems({ store, timeline, audit: flow.audit, log: (event, fields) => log({ component: "merge_tracking", event, ...fields }) }, task, workflow, next, at,
      state === "MERGED" ? [{ repositoryId: pullRequest.repositoryId, number: pullRequest.number, ...(details.mergedBy === undefined ? {} : { mergedBy: details.mergedBy }), ...(details.mergeCommit === undefined ? {} : { mergeCommit: details.mergeCommit }) }] : []),
    ...(more === undefined ? [] : await more(next)),
  ];
  const written = await store.transact(items);
  if (written.applied) await milestones.deliver(taskId).catch(() => undefined);
  // The merge completed the task: the host is told it ended, right after the merge's own commit and once (a later close does not tell it again, and a merge seen twice commits once).
  if (written.applied && completedByMerge(workflow, next)) {
    await announceTaskEnd(flow, taskId, "merged");
    // A merged task closes itself, freeing its open-task slot, its machine slot and its volume (a person's Close after it is a repeat and changes nothing).
    await closeAfterMerge(flow, taskId);
  }
  return { applied: written.applied, next };
}

/** Whether two workflow snapshots are the same but for the stamps an observation always moves: the revision, `updatedAt` and each pull request's `observedAt`. */
function sameButForStamps(before: WorkflowSnapshot, after: WorkflowSnapshot): boolean {
  const bare = (workflow: WorkflowSnapshot) => ({ ...workflow, revision: 0, updatedAt: "", pullRequests: workflow.pullRequests?.map((entry) => ({ ...entry, observedAt: "" })) });
  return isDeepStrictEqual(bare(before), bare(after));
}

/** How many times the press's record is tried when the task changed under it (another writer moved the workflow's revision). */
const PRESS_RECORD_ATTEMPTS = 3;

/**
 * G1205-249: the Merge press has just been told by the host that a pull request merged (GitHub's merge answer with the merge commit): record it as merged NOW, in the same request, through the same commit the tracking pass uses
 * (`commitMergeObservation`), so the next merge read and the pull request card say Merged without waiting for a webhook or a sweep. Idempotent: a pull request the workflow already holds as merged writes nothing, and the later
 * webhook or sweep finds the task merged (the pass skips it) and records nothing twice. A task that is closed, or a pull request whose recorded head is not the head that merged (not the code Rovara checked), is left for the pass
 * (which says so in its own words). Never throws: the merge has happened, and the pass records it anyway.
 */
export async function recordPressMerge(ctx: MergeRecordContext, taskId: string, merged: { repositoryId: string; number: number; headSha: string; mergeCommit?: string | undefined; mergedBy?: string | undefined }, now: () => number): Promise<"recorded" | "already" | "left_to_tracking"> {
  try {
    for (let attempt = 0; attempt < PRESS_RECORD_ATTEMPTS; attempt += 1) {
      const record = await readTask(ctx.flow, taskId);
      const task = record === undefined ? undefined : mergeTaskOf(record, ctx.companyId);
      const workflow = task?.workflow;
      if (task === undefined || workflow === undefined || task.closedAt !== undefined || task.releasedAt !== undefined || workflow.stage === "CLOSED") return "left_to_tracking";
      const pullRequest = workflow.pullRequests?.find((entry) => entry.repositoryId === merged.repositoryId && entry.number === merged.number);
      if (pullRequest === undefined) return "left_to_tracking";
      if (pullRequest.state === "MERGED") return "already";
      if (pullRequest.headSha !== merged.headSha) return "left_to_tracking";
      const { applied } = await commitMergeObservation(ctx, task, workflow, pullRequest, "MERGED", { mergedBy: merged.mergedBy, mergeCommit: merged.mergeCommit }, new Date(now()).toISOString());
      if (applied) return "recorded";
    }
  } catch (error) {
    ctx.log({ component: "merge_tracking", event: "merge_press.record_failed", taskId, error: error instanceof Error ? error.name : "unknown" });
  }
  return "left_to_tracking";
}

/**
 * MARK-READY round 2: the autonomy the merge-tracking deciders read, from the flow's own reader (an install that gives the flow none leaves them at `prepare`). A setting that could not be read fails the pass (it is tried
 * again): a failed read must neither start paid work nor ask a person a question their setting never raised.
 */
function trackingAutonomy(flow: TaskFlowDeps): (task: MergeTask) => Promise<Autonomy> {
  return async (task) => {
    if (flow.autonomy === undefined) return "prepare";
    const record = await readTask(flow, task.taskId);
    if (record === undefined) throw agentXError("RUNTIME_UNAVAILABLE", "the task's autonomy could not be read");
    const found = await flow.autonomy(record);
    // A task tied to no company is not a read that failed: asking again never helps, and the task page must not promise it will.
    if (found.noCompany === true) throw agentXError("FORBIDDEN", AUTONOMY_NO_COMPANY_MESSAGE);
    if (found.unreadable === true) throw agentXError("RUNTIME_UNAVAILABLE", "the company's autonomy could not be read");
    return found.autonomy;
  };
}

/** A task of this company that has the core's mark, read with `read` (the row's read, or a fresh one), as the merge core reads it. */
async function coreTaskOf(flow: TaskFlowDeps, companyId: OrgId, taskId: string, read: typeof readTask): Promise<(MergeTask & { orgId: OrgId }) | undefined> {
  if (await flow.store.get(coreTaskMarkKey(taskId)) === undefined) return undefined;
  const record = await read(flow, taskId);
  return record === undefined ? undefined : mergeTaskOf(record, companyId);
}

/**
 * C2: what the running job knows about its commit. A job computes everything first (the reads, the CI and review facts, the proof, the standing) and commits last, in ONE order: the head's standing record, then its
 * Check, then (after its settle) the notice. The standing and Check FUNCTIONS are the merge core's (`syncSummaryCheck`, Batch C lane C1); this service decides when they may run and stops the order where a step failed:
 *   - the commit begins at the first write or read of the head's records (core's `bookStore`): only while the job was never cut (its store cap, its GitHub requests) and its reserve is left (`commitRoom`,
 *     `MergeJobControl.openCommit`); otherwise nothing is written, the job counts as cut off and is read again after one poll;
 *   - a standing record the store refused (a write error, or another writer's newer version) stops the Check's write in the same job (`commitOrderedHome`), so GitHub never shows what the record does not hold;
 *   - the notice is told only by a job that finished with nothing refused.
 */
interface RunningJob {
  control: MergeJobControl;
  /** Whether a commit may begin now: the job's time and GitHub requests have the commit's reserve (and that reserve is then given to it). */
  commitRoom: () => boolean;
  /** Ends one pull request's commit (the request reserve is kept back again). */
  endCommit: () => void;
  /** A pull request's commit is open now. */
  committing: boolean;
  /** At least one pull request's commit was begun in this job. */
  committedAny: boolean;
  /** How many pull requests' commits were begun in this job. */
  commits: number;
  /** Whether the job's allowance was cut (its store cap, its failed store call, its GitHub requests, its refused commit): the rest of the job's pull requests write nothing. */
  cutNow: () => boolean;
  refused: boolean;
  standingRefused: boolean;
  /** A step of the commit failed (a store call of the head's records, the Check's write): no notice, and the row is read again. */
  commitFailed: boolean;
}
const runningJobs = new AsyncLocalStorage<RunningJob>();

function commitGate(target: TaskFlowDeps["store"]): TaskFlowDeps["store"] {
  return new Proxy(target, {
    get(on, property) {
      const value = Reflect.get(on, property, on) as unknown;
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        const job = runningJobs.getStore();
        if (job === undefined) return await Reflect.apply(value, on, args) as unknown;
        if (!job.committing) {
          // A pull request's commit begins: only when nothing of the job was cut or failed, and its reserve is left. Once refused, no later pull request of the job commits either.
          if (job.refused || !job.commitRoom() || !job.control.openCommit()) { job.refused = true; throw new PassBudgetExhausted(); }
          job.committing = true;
          job.committedAny = true;
          job.commits += 1;
        }
        try {
          const written = await Reflect.apply(value, on, args) as { applied?: boolean } | undefined;
          if (property === "put" && written?.applied === false) job.standingRefused = true;
          return written;
        } catch (error) {
          job.commitFailed = true;
          if (property === "put") job.standingRefused = true;
          throw error;
        }
      };
    },
  });
}

/** Ends the running job's open commit, if any. */
function endRunningCommit(): void {
  const job = runningJobs.getStore();
  if (job === undefined || !job.committing) return;
  job.committing = false;
  job.endCommit();
}

/** The code host of a repository, with the Check's write held back in a job whose standing record was refused (the order: standing, then Check). */
function commitOrderedHome<T extends { codeHost: object } | undefined>(home: T): T {
  if (home === undefined) return home;
  const upsert = (home.codeHost as { upsertSummaryCheck?: unknown }).upsertSummaryCheck;
  if (typeof upsert !== "function") return home;
  // A child of the code host (never a proxy: a host's own read-only members stay exactly what they are), with only the Check's write in front.
  const codeHost = Object.create(home.codeHost, { upsertSummaryCheck: { value: async function (this: unknown, ...args: unknown[]) {
    const job = runningJobs.getStore();
    if (job?.standingRefused === true) throw new PassBudgetExhausted();
    try {
      return await Reflect.apply(upsert, this, args) as unknown;
    } catch (error) {
      if (job !== undefined) job.commitFailed = true;
      throw error;
    }
  } } }) as object;
  return { ...home, codeHost };
}

export function createMergeTrackingService(options: MergeTrackingServiceOptions): MergeTrackingService {
  const { flow, registry, companyId, milestones, now, people, settings } = options;
  if (!OrgIdSchema.safeParse(companyId).success) throw new Error("the merge tracking company is invalid");
  const store = flow.store;
  const log = options.log ?? (() => undefined);
  const timeline = options.timeline ?? sessionTimeline();
  const pollMs = options.pollMs ?? TRACKING_POLL_MS;
  const quietMaxMs = options.quietMaxMs ?? TRACKING_QUIET_MAX_MS;
  const safetyNetMs = safetyNetOf(options);
  /**
   * The store a row's own bookkeeping is written to: its claim, its settle and its due entry, the mark that its tier checks are owed, and the head's merge standing and Check record. A job's cap never cuts these
   * (`paidStore`, where the host gives one): a claim or a settle left half written would leave a row that names no due entry.
   */
  const bookStore = options.paidStore ?? store;
  const rowMinMs = options.rowMinMs ?? ROW_MIN_MS;
  const jobScope = options.jobScope ?? UNCOUNTED_JOBS;

  // D1-2 (ruling g): a task with no core mark is the retired old workflow's: it reads as absent here, so the sweep, the observation and the hooks never touch its row.
  // `loadTask` is the row's one read of the record (`row-task-read.ts`: read once per row, passed down; a write by the row drops it). A decision that must be fresh asks `loadTaskFresh`.
  /**
   * The merge core reads the task at the start of each pull request of a pass, and before the steps after them (the replies, the merge observation): that read ends the commit of the pull request before it (C2: a
   * commit is opened and closed per pull request, so the next one computes under the job's cap and commits only if it is clean).
   */
  const loadTask = (taskId: string) => { endRunningCommit(); return coreTaskOf(flow, companyId, taskId, readTask); };
  /** The task read from the store, never the row's earlier read: at the pick (the row's own read), and before "ready" is said or a READY merge standing is stored. */
  const loadTaskFresh = (taskId: string) => coreTaskOf(flow, companyId, taskId, readTaskFresh);

  const givenResolver = options.repository ?? createRepositoryResolver(flow, registry);
  const resolver: RepositoryResolver = async (project, revision, repositoryId, orgId) => {
    if (orgId !== companyId) return undefined;
    return commitOrderedHome(await givenResolver(project, revision, repositoryId, companyId));
  };

  installFeedbackDecider(registerMergeActionDecider);
  const verdictSource = createPullRequestVerdictSource(flow);
  const base: MergeTrackingDependencies = {
    store, now,
    feedbackRoundCheck: async task => {
      try {
        const record = await readTask(flow, task.taskId);
        if (record === undefined || record.companyId !== companyId) return false;
        return (await readFeedbackReport(flow, record)).status === "COMPLETE";
      } catch { return false; }
    },
    sendFeedbackReplies: sendPrFeedbackReplies,
    ...(options.ciMode === undefined ? {} : { ciMode: options.ciMode }),
    // MARK-READY round 2: the deciders (CI fix, conflict, sync, feedback, ready for review) follow the company's guardrails exactly as the flow's own autonomy reader does.
    autonomy: trackingAutonomy(flow),
    ...(options.ciEvidence === undefined ? {} : { ciEvidence: options.ciEvidence }),
    ...(options.reportParser === undefined ? {} : { reportParser: options.reportParser }),
    settings, milestones, timeline, people, links: storeLinkedChangeRequests(store),
    scope: (orgId) => ({ orgId }),
    loadTask,
    repositoryUrl: async (project, revision, repositoryId) => (await flow.projects.revision(project, revision))?.definition.repositories.find((entry) => entry.name === repositoryId)?.url,
    repository: resolver,
    // A pull request seen "changed outside Rovara" has no recorded head, so its head reads as someone else's and it is never called ready.
    recordedHead: recordedHeadOf(flow),
    // A small change that grew to risky stays a draft until a person keeps it and the risky reviews pass.
    readyHold: (task, current) => scopeHoldOf(flow, task, current),
    ...(options.repositoryEdges === undefined ? {} : { repositoryEdges: options.repositoryEdges }),
    // A change this pass makes to the workflow keeps the task's "waiting on you" rows in the same transaction.
    decisionItems: (task, before, after) => decisionIndexItemsOfTask(flow, { taskId: task.taskId, before, after }),
    // Slice A4: a change this pass makes to the workflow writes its work events in the same transaction, when the flow writes them (the same switch as the flow's own).
    ...(flow.workEvents === true ? { workEvents: (task: { taskId: string; orgId: OrgId; project: string }, before: WorkflowSnapshot, after: WorkflowSnapshot, room: number) => flowWorkEventItems({ enabled: true, orgId: task.orgId, project: task.project, before, after, room }) } : {}),
    // L4-PRP: the verdict of a pull request, the words of its description: for the Check (when the host asks for one) and for the "ready for review" line.
    verdict: verdictSource,
    // Batch A L1: the head's ONE merge standing is computed by the pass from these facts (the card's own readers) and stored; the Check, the card and the notice read it.
    standingFacts: createStandingFactsSource(flow),
    loadTaskFresh,
    // C2: the head's records go through the commit gate: a job begins its commit (standing, then Check) only with its reserve, or writes nothing (`commitGate`).
    bookStore: commitGate(bookStore),
    // C2: what the running job has used up (cut or not, and how many pull requests it committed), for the cursor of a task of several pull requests (`trackTask`).
    jobProgress: () => { const job = runningJobs.getStore(); return job === undefined ? undefined : { cut: job.cutNow(), commits: job.commits }; },
    // C2: the row's cursor (the pull request a cut job resumes at) is written to the store a job's cap never cuts, and outside a commit.
    cursorStore: bookStore,
    ...(options.summaryCheck === undefined ? {} : { summaryCheck: summaryCheckOf(options.summaryCheck, verdictSource) }),
    ...(options.humanEdit === undefined ? {} : { humanEdit: options.humanEdit }),
    log: (event, fields) => log({ component: "merge_tracking", event, ...fields }),
  };

  // The merge observation: what a webhook would have told. A pull request the host says merged (or closed) is recorded in the workflow with the milestone and the state it leaves, in one commit, only when the head
  // the host shows is the head Rovara recorded; any other head is not the reviewed code, and is left for the owner to see on the pull request.
  const recordContext: MergeRecordContext = { flow, milestones, timeline, companyId, log };
  /**
   * PV2: a pull request Rovara opened and never observed (`UNKNOWN`) that the host shows open at exactly the recorded head is recorded OPEN, as a fact that moves no revision, stage or state (`confirmWorkflowPullRequestOpen`): the rules
   * that need the host's word that the pull request is open (the release of a parked volume, the stale-wait close) then see it. Any other head is not the reviewed code, and stays unconfirmed. The fact is written only while the workflow
   * is still at the revision it was read at (a write that loses is made again on the next pass). The same write marks the task `pullRequestOpenConfirmed` (owner 2026-12-23): the volume release may use this OPEN, the stale-wait close
   * never does. Returns the workflow as it now is for the rest of this pass.
   */
  const confirmOpen = async (task: { taskId: string }, workflow: WorkflowSnapshot, pullRequest: { repositoryId: string; number: number; state: string; headSha?: string | undefined }, hostHead: string | undefined): Promise<WorkflowSnapshot> => {
    if (pullRequest.state !== "UNKNOWN" || pullRequest.headSha === undefined || hostHead !== pullRequest.headSha) return workflow;
    const at = new Date(now()).toISOString();
    const next = confirmWorkflowPullRequestOpen(workflow, { repositoryId: pullRequest.repositoryId, number: pullRequest.number, headSha: pullRequest.headSha, observedAt: at }, at);
    // The task says where its OPEN came from (owner 2026-12-23): this fact may release its volume, but never lets the stale-wait close act on it (`pullRequestOpenConfirmed`, task-flow/records.ts).
    const update = workflowUpdateItem(task.taskId, next, workflow.revision, workflow);
    const marked: TransactItem = update.kind === "update"
      ? { ...update, ops: [...update.ops, change.set("pullRequestOpenConfirmed", { repositoryId: pullRequest.repositoryId, number: pullRequest.number, headSha: pullRequest.headSha, at })] }
      : update;
    const written = await store.transact([marked]).then((result) => result.applied, () => false);
    if (written) log({ component: "merge_tracking", event: "merge_tracking.pull_request_confirmed_open", taskId: task.taskId, number: pullRequest.number });
    return written ? next : workflow;
  };
  const observeMerge = async (taskId: string, budget: ReadBudget): Promise<MergeRecoveryResult> => {
    const task = await loadTask(taskId);
    if (task === undefined) return { kind: "MISSING" };
    const recorded = task.workflow;
    if (task.closedAt !== undefined || task.releasedAt !== undefined || recorded === undefined || recorded.stage === "MERGED" || recorded.stage === "CLOSED") return { kind: "TERMINAL", release: "confirmed" };
    let workflow: WorkflowSnapshot = recorded;
    for (const pullRequest of workflow.pullRequests ?? []) {
      if (pullRequest.state === "MERGED") continue;
      const home = await resolver(task.project, task.startingRevision, pullRequest.repositoryId, companyId);
      if (home === undefined || home.codeHost.mergeObservation === undefined) continue;
      const ref = changeRequestRef(home.url, pullRequest.number);
      const details = await home.codeHost.mergeObservation(ref, { orgId: companyId }, budget);
      const state = details.state === "merged" ? "MERGED" as const : details.state === "closed" ? "CLOSED" as const : "OPEN" as const;
      // Only a change the workflow does not know: a merge, a close, or a closed pull request opened again. An open pull request the workflow has as open (or does not know yet) is left as it is, so a fix
      // being coded or pushed is never moved back to waiting by a read.
      if (state === "OPEN" && pullRequest.state !== "CLOSED") {
        // PV2: one never observed (`UNKNOWN`) open at exactly the recorded head is recorded OPEN (`confirmOpen`); nothing else changes.
        workflow = await confirmOpen(task, workflow, pullRequest, details.headRevision);
        continue;
      }
      const at = new Date(now()).toISOString();
      if (state !== "OPEN" && details.headRevision !== pullRequest.headSha) {
        // Merged or closed at a head Rovara did not check (a reviewer's fix-up, say): that is not the merge of the checked code and the workflow does not say it is. The task stops waiting, with the fact in
        // plain words on its page and its session, and the tracking row ends.
        const outside = blockWorkflow(workflow, state === "MERGED" ? MERGED_OUTSIDE : CLOSED_OUTSIDE, at);
        const stuck = milestones.items({
          kind: "stuck", orgId: companyId, taskId, ...(task.sessionId === undefined ? {} : { sessionId: task.sessionId }), at, text: state === "MERGED" ? MERGED_OUTSIDE : CLOSED_OUTSIDE,
          pullRequests: [{ repository: pullRequest.repositoryId, number: pullRequest.number, url: pullRequest.url }],
        }, outside.revision, { definitionVersion: workflow.definitionVersion });
        const recorded = await store.transact([workflowUpdateItem(taskId, outside, workflow.revision, workflow), ...await decisionIndexItemsOfTask(flow, { taskId, before: workflow, after: outside }), ...stuck]);
        if (recorded.applied) await milestones.deliver(taskId).catch(() => undefined);
        return recorded.applied ? { kind: "TERMINAL", release: "confirmed" } : { kind: "OBSERVED" };
      }
      // The workflow already says what the host says (a closed pull request seen closed again): committing it would only move the revision, `updatedAt` and the pull request's `observedAt`, so the task's tracked version
      // would change on every pass and the row would never go quiet (prod 2026-12-10: ten closed pull requests polled every minute for days). Nothing observable changed: write nothing.
      if (pullRequest.state === state && sameButForStamps(workflow, observeWorkflowPullRequest(workflow, { repositoryId: pullRequest.repositoryId, number: pullRequest.number, candidateDigest: pullRequest.candidateDigest, state, source: "CODE_HOST", observedAt: at }, at))) continue;
      const { applied, next } = await commitMergeObservation(recordContext, task, workflow, pullRequest, state, { mergedBy: details.mergedBy, mergeCommit: details.mergeRevision }, at, async (after) => {
        const more: TransactItem[] = [];
        // MR3b: a pull request merged by hand ahead of the one it depends on is said once, on the session and in the chat, naming every pull request of the task.
        if (state === "MERGED") {
          // Informational: a fault while building the warning never stops the merge from being recorded (a host's "slow down" still goes up to the sweep).
          try {
            more.push(...await outOfOrderMilestoneItems({
              milestones, repositoryEdges: options.repositoryEdges, log: (event, fields) => log({ component: "merge_tracking", event, ...fields }),
              providerState: async (repositoryId) => {
                const provider = workflow.pullRequests?.find((entry) => entry.repositoryId === repositoryId && entry.required);
                const providerHome = provider === undefined ? undefined : await resolver(task.project, task.startingRevision, repositoryId, companyId);
                if (provider === undefined || providerHome?.codeHost.mergeObservation === undefined) return "unknown";
                // A provider closed without merging is not "waiting to merge": it is not said about.
                const read = (await providerHome.codeHost.mergeObservation(changeRequestRef(providerHome.url, provider.number), { orgId: companyId }, budget)).state;
                return read === "merged" ? "merged" : read === "open" ? "not_merged" : "unknown";
              },
            }, { ...task, orgId: companyId, workflow: after }, workflow, after, at));
          } catch (error) {
            if (hostRateLimitRetryAt(error) !== undefined) throw error;
            log({ component: "merge_tracking", event: "merge_tracking.order_warning_failed", error: error instanceof Error ? error.name : "unknown" });
          }
        }
        return more;
      });
      // Every pull request merged: the task is over and its row goes. Otherwise the next pull request is seen on the next pass, from the workflow as it now is.
      return applied && next.stage === "MERGED" ? { kind: "TERMINAL", release: "confirmed" } : { kind: "OBSERVED" };
    }
    return { kind: "OBSERVED" };
  };

  const deps: TrackingReconcileDependencies = { ...base, observeMerge };

  // ---- the sweep

  let cooldownUntil: number | undefined;
  const COOLDOWN_KEY = { pk: companyScoped(companyId, "WORKFLOW_MERGE_SWEEP"), sk: "COOLDOWN" };
  /** The pause a code host asked for is kept, so a restart of `rovara up` inside it does not ask the host again at once. */
  const remember = async (until: number | undefined): Promise<void> => {
    await (until === undefined ? store.delete({ key: COOLDOWN_KEY }) : store.put({ item: { ...COOLDOWN_KEY, entityType: "WORKFLOW_MERGE_SWEEP", until, [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(until / 1000) + 86_400 } })).catch(() => undefined);
  };
  let cooldownRead = false;
  let sweeping: Promise<{ attempted: number; complete: boolean; moreDue?: boolean }> | undefined;
  /** When the running pass ends (ms since the epoch): a row put back for the next pass is due then (`requeueAt`). */
  let passEndsAt: number | undefined;
  /** When the running pass began (`ownRetryAt`). */
  let passBeganAt: number | undefined;
  /**
   * When a row put back for the next pass (a job cut before its commit) is due: at this pass's end, or just after `at` when the job ran past it. A pass reads its due entries once at its start, so a
   * time at its end is never read inside this pass and is always read by the next one, however soon that starts (a company's passes rotate behind other companies', so the next can begin well under one poll later). One poll
   * after the job would miss the next pass and wait for the one after (E2E-C r2: 7 to 9 minutes at 60 open pull requests).
   */
  const requeueAt = (at: number): number => Math.max(at + 1, passEndsAt ?? at);
  /**
   * Batch MR: when a row whose job failed for its own shortfall is due again: one poll after the pass that ran it BEGAN, so the company's next scheduled pass reads it (a pass reads its due entries once, at its start). One poll
   * after the job itself (a job runs up to 17 s into its pass) fell just past that next pass, and the row waited for the pass after: two minutes, not one. Never in the same pass, and never sooner than one poll after the pass
   * that ran it began, so a row is read at most once a poll (a laptop host that sweeps every few seconds too).
   */
  const ownRetryAt = (at: number): number => Math.max(at + 1, (passBeganAt ?? at) + pollMs);
  /** A tracking row as a job reads it (fields of the row only; its task's company is checked before anything is read for it). */
  const dueRowOf = (row: Record<string, unknown>): DueRow | undefined => {
    if (row["kind"] !== "tracking" || typeof row["taskId"] !== "string") return undefined;
    return { taskId: row["taskId"], attempts: numberOf(row, "attempts"), quiet: numberOf(row, "quiet"), nextAttemptAt: numberOf(row, "nextAttemptAt"), lastAttemptAt: numberOf(row, "lastAttemptAt"), lastHintAt: numberOf(row, "lastHintAt"), hookWoken: typeof row["lastHintKind"] === "string", verifyOwed: row["readState"] === "github_read_incomplete",
      idleSince: Math.max(numberOf(row, "changedAt"), numberOf(row, "lastHintAt"), typeof row["createdAt"] === "string" ? Date.parse(row["createdAt"]) || 0 : 0), ...(typeof row["dueSk"] === "string" ? { dueSk: row["dueSk"] } : {}) };
  };
  /** One transaction of the row's bookkeeping and its due entry: true when it applied, false when its condition failed, undefined when it threw (logged, never swallowed). */
  const writeRow = async (taskId: string, items: Parameters<TaskFlowDeps["store"]["transact"]>[0]): Promise<boolean | undefined> => {
    try {
      return (await bookStore.transact(items)).applied;
    } catch (error) {
      log({ component: "merge_tracking", event: "sweep.settle_failed", taskId, error: error instanceof Error ? error.name : "unknown" });
      return undefined;
    }
  };
  const deleteEntry = async (sk: string): Promise<void> => { await bookStore.delete({ key: { pk: mergeDuePk(companyId), sk } }).catch(() => undefined); };
  /**
   * A row whose task is not this company's core task (gone, or another company's): its entry in this company's index goes, and the row stops naming it, in one transaction (only while it still names it), so the row is never
   * left naming an entry that is not there. Nothing else of the row is written.
   */
  const releaseEntry = async (taskId: string, sk: string): Promise<void> => {
    await writeRow(taskId, [{ kind: "update", key: recoveryRowKey(taskId), ops: [change.remove("dueSk")], condition: when.and(when.present(), when.eq("dueSk", sk)) }, { kind: "delete", key: { pk: mergeDuePk(companyId), sk } }]);
  };

  /** What a finished row writes back: the wait for the next job and the row's read state. Every outcome moves `lastAttemptAt`; a failed job advances `attempts`. */
  const settleFields = (row: DueRow, result: Exclude<MergeRecoveryResult, { kind: "TERMINAL" | "MISSING" }>, changed: boolean, at: number, named?: number): Record<string, number | string> => {
    if (result.kind === "OBSERVED") {
      // Quiet rows wait longer (60 s, doubling to the cap); anything that changed, or a hint of the job that says when the answer will, starts again.
      const quiet = changed ? 0 : row.quiet + 1;
      // A row nothing has happened to for a day or more waits an hour or more (`TRACKING_IDLE_TIERS`), whatever its quiet count; a row its webhooks wake, from half an hour (`TRACKING_HOOKED_IDLE_TIERS`).
      const wait = waitAfterQuiet(Math.min(quietCapOf(row, quietMaxMs, safetyNetMs), pollMs * 2 ** Math.min(quiet, 10)), changed ? 0 : idleWaitMs(at - row.idleSince, row.hookWoken), row.idleSince);
      const hinted = result.nextAt === undefined ? at + wait : Math.min(at + wait, Math.max(at + pollMs, result.nextAt));
      // The read named when the answer changes by itself, and that time is kept, so the row is due in the woken band then. Kept too when it is later than the row's own next poll (web 2026-12-14: a new pull request's
      // "is there CI here" wait was dropped by its first read's change, and the row was not read at the end of the wait for 22 minutes).
      const recheckAt = recheckOf(named, at) ?? (result.nextAt !== undefined && hinted < at + wait ? hinted : undefined);
      return { nextAttemptAt: hinted, attempts: 0, quiet, updatedAt: new Date(at).toISOString(), lastObservedAt: at, lastAttemptAt: at, ...(changed ? { changedAt: at } : {}), ...(recheckAt === undefined ? {} : { recheckAt }) };
    }
    return retryFields(row, result, at);
  };
  /**
   * What a failed job writes back: one more attempt and its wait. Batch MR: the job's own shortfall (its verify not finished, a cut) is read by the next pass (`ownRetryAt`), up to `OWN_SHORTFALL_FAST_MAX` failures in a row;
   * a code host's limit and a real error wait one poll times the failures in a row.
   */
  const retryFields = (row: DueRow, result: Extract<MergeRecoveryResult, { kind: "RETRY" }>, at: number): Record<string, number | string> => {
    const attempts = row.attempts + 1;
    const wait = failureWaitMs(pollMs, attempts, result.reason);
    const nextAttemptAt = isOwnShortfall(result.reason) && wait === pollMs ? ownRetryAt(at) : Math.max(result.retryAt, at + wait);
    // A job cut after it changed something says so (`changed`): the job that finishes the row's pull requests is quiet only by its own reads, never by the one it follows (a task whose earlier pull requests were stated before a
    // later one changed is read from the first again soon, not after the row's idle wait).
    return { nextAttemptAt, attempts, updatedAt: new Date(at).toISOString(), lastAttemptAt: at, ...(result.changed === true ? { quiet: 0, changedAt: at } : {}) };
  };
  /**
   * Where a settled row is due next. A row whose read named a time for its answer to change by itself (the end of "is there CI here") is in the woken band, at that time or its next poll, whichever comes first: a
   * no-CI pull request is read again in the first pass after each such wait, ahead of the timed rows, and a sooner poll (feedback that did not finish) is not skipped. Any other row is in the timed band at its next poll.
   * A webhook wakes it sooner either way.
   */
  const nextDueOf = (fields: Record<string, number | string>): { band: MergeDueBand; atMs: number } => {
    const next = Number(fields["nextAttemptAt"]);
    const recheck = typeof fields["recheckAt"] === "number" ? fields["recheckAt"] : undefined;
    if (recheck !== undefined) return { band: "W", atMs: Math.min(next, recheck) };
    // Batch GH: a read that found nothing new (observed, quiet) is the slow safety net: the quiet band, which a pass short of GitHub's requests reads last.
    return { band: fields["attempts"] === 0 && Number(fields["quiet"]) > 0 ? "Q" : "T", atMs: next };
  };

  /**
   * Claims the row for this job, in ONE transaction with its due entry: one more attempt, the wait a failure gets, `job_cut` as the reason, and the entry moved to the timed band at the end of that wait. So a job that is
   * cut off, or whose function ends, leaves a row that is due again after its wait, and a second runner that picked the same entry finds it moved (its claim's condition fails): one job per row at a time. A finished job writes
   * its own answer over it (`settle`). Answers the entry the row now names, or undefined when the row was not claimed.
   */
  const claim = async (entry: MergeDueEntry, row: DueRow, at: number): Promise<string | undefined> => {
    const attempts = row.attempts + 1;
    const wait = at + Math.min(pollMs * attempts, TRACKING_FAILURE_MAX_MS);
    const move = mergeDueMoveItems({ companyId, taskId: row.taskId, fromSk: entry.sk, to: { band: "T", atMs: wait }, ops: [change.set("lastAttemptAt", at), change.set("attempts", attempts), change.set("nextAttemptAt", wait), change.set("lastFailure", "job_cut")], condition: when.eq("kind", "tracking") });
    try {
      return (await bookStore.transact(move.items)).applied ? move.sk : undefined;
    } catch (error) {
      log({ component: "merge_tracking", event: "sweep.claim_failed", taskId: row.taskId, attempts, error: error instanceof Error ? error.name : "unknown" });
      return undefined;
    }
  };

  /**
   * E2E-C r2 alarm 1: a job cut before its commit (no reserve left, its time, its caps) is put back for the next pass, in the woken band (`requeueAt`), keeping its claim's attempt and reason. Only for its first
   * `CUT_REQUEUE_MAX` cuts in a row: past that it is due for the next pass in the timed band (Batch MR: a cut is the job's own shortfall, `failureWaitMs`, `ownRetryAt`; it no longer waits a poll more each time until
   * `OWN_SHORTFALL_FAST_MAX`), behind the woken rows. Only while the row
   * still names the claim's entry and no wake came since (a wake already made it due). Answers when it is due in the woken band, or undefined when it was not put back there.
   */
  const putBack = async (row: DueRow, claimSk: string): Promise<number | undefined> => {
    const requeue = row.attempts + 1 <= CUT_REQUEUE_MAX;
    const wait = failureWaitMs(pollMs, row.attempts + 1, "job_cut");
    const at = requeue ? requeueAt(now()) : wait === pollMs ? ownRetryAt(now()) : now() + wait;
    const move = mergeDueMoveItems({ companyId, taskId: row.taskId, fromSk: claimSk, to: { band: requeue ? "W" : "T", atMs: at }, ops: [change.set("nextAttemptAt", at)], condition: when.or(when.notExists("lastHintAt"), when.lte("lastHintAt", row.lastHintAt)) });
    return await writeRow(row.taskId, move.items) === true && requeue ? at : undefined;
  };

  /** A settled row's fields and its next due entry; a job put back for the next pass (`requeue`, E2E-C r2 alarm 1) is due in the woken band at that time, whatever its result. */
  const settledDue = (row: DueRow, result: Exclude<MergeRecoveryResult, { kind: "TERMINAL" | "MISSING" }>, changed: boolean, at: number, recheckAt?: number, requeue?: number): { fields: Record<string, number | string>; to: { band: MergeDueBand; atMs: number } } => {
    if (requeue === undefined) { const fields = settleFields(row, result, changed, at, recheckAt); return { fields, to: nextDueOf(fields) }; }
    return { fields: { ...settleFields(row, result, changed, at), nextAttemptAt: requeue }, to: { band: "W", atMs: requeue } };
  };

  const settle = async (row: DueRow, claimSk: string, result: MergeRecoveryResult, changed: boolean, readState?: ReadState, timing?: { ms: number; sliceMs: number }, recheckAt?: number, requeue?: number): Promise<void> => {
    if (result.kind === "TERMINAL" || result.kind === "MISSING") {
      // The task is over (merged, closed, gone): no more jobs. The row and its entry go; the task's history stays on the task.
      // A refused condition is a row already gone: only its entry is left to go. A write that threw changed nothing: the row keeps its claim and its entry, and the job ends it next time.
      if (await writeRow(row.taskId, mergeDueEndItems(companyId, row.taskId, claimSk)) === false) await deleteEntry(claimSk);
      return;
    }
    const at = now();
    // A failed job says so, in fixed words: its class (never the error's own text), how many jobs in a row have failed, and what time it had against what it used. `attempts` on the row says how many; this says why.
    if (result.kind === "RETRY") log({ component: "merge_tracking", event: "sweep.pass_failed", taskId: row.taskId, reason: result.reason ?? "unknown", scope: result.scope, attempts: row.attempts + 1, ...(readState === undefined ? {} : { readState }), ...(timing === undefined ? {} : timing) });
    if (result.kind === "RETRY" && result.scope === "github-global") { cooldownUntil = Math.max(cooldownUntil ?? 0, result.retryAt); await remember(cooldownUntil); }
    const { fields, to } = settledDue(row, result, changed, at, recheckAt, requeue);
    const ops = (values: Record<string, number | string>): UpdateOp[] => [...Object.entries(values).map(([name, value]) => change.set(name, value)), ...("recheckAt" in values ? [] : [change.remove("recheckAt")]), ...(readState === undefined ? [change.remove("readState")] : [change.set("readState", readState)]), ...(result.kind === "RETRY" && result.reason !== undefined ? [change.set("lastFailure", result.reason)] : [change.remove("lastFailure")])];
    // A hint (a wake) that came after the job claimed this row is merged, never overwritten: the write applies only while the row's `lastHintAt` is the one the job saw and it still names the claim's entry.
    const applied = await writeRow(row.taskId, mergeDueMoveItems({ companyId, taskId: row.taskId, fromSk: claimSk, to, ops: ops(fields), condition: when.or(when.notExists("lastHintAt"), when.lte("lastHintAt", row.lastHintAt)) }).items);
    if (applied === false) await settleHinted(row.taskId, { observed: result.kind === "OBSERVED", backOff: result.kind === "RETRY" && !isOwnShortfall(result.reason), fields, ops, at });
  };

  /**
   * A settle whose write was refused because the row was hinted during the job: the hint moved the entry to the woken band. A job that saw no change keeps it there, due now; a failing one keeps its wait and the failure facts,
   * and the entry where the hint put it. Batch MR: a failure that backs off (a code host's limit, a real error: `backOff`) is never made due before its growing wait by a wake that came during the job (the wake saw the claim's
   * `job_cut`, the job's own shortfall, and allowed one poll).
   */
  const settleHinted = async (taskId: string, settled: { observed: boolean; backOff: boolean; fields: Record<string, number | string>; ops: (values: Record<string, number | string>) => UpdateOp[]; at: number }): Promise<void> => {
    const { observed, backOff, fields, ops, at } = settled;
    const current = await bookStore.get(recoveryRowKey(taskId)).catch(() => undefined);
    const fromSk = typeof current?.["dueSk"] === "string" ? current["dueSk"] : undefined;
    const woken = mergeDueEntryOf(fromSk);
    if (observed && fromSk !== undefined && !(isWokenBand(woken?.band) && woken!.atMs <= at)) {
      await writeRow(taskId, mergeDueMoveItems({ companyId, taskId, fromSk, to: { band: "W", atMs: at }, ops: ops({ ...fields, nextAttemptAt: at, quiet: 0 }) }).items);
      return;
    }
    const waitEnd = Number(fields["nextAttemptAt"]);
    if (backOff && fromSk !== undefined && woken !== undefined && woken.atMs < waitEnd) {
      await writeRow(taskId, mergeDueMoveItems({ companyId, taskId, fromSk, to: { band: "T", atMs: waitEnd }, ops: ops(fields) }).items);
      return;
    }
    await writeRow(taskId, [{ kind: "update", key: recoveryRowKey(taskId), ops: ops(observed ? { ...fields, nextAttemptAt: at, quiet: 0 } : fields), condition: when.present() }]);
  };

  /**
   * The tasks the sweep found owing the lighter flow's checks are kept as rows (`TIER_CHECKS_DUE`), so a host that only sweeps (or a short-lived one) still runs the tier pass later. The pass takes them oldest
   * run first (round robin), each with its own allowance and a share of the pass's time; a row goes only once its task was checked (or owes nothing), never before a code host's pause is honoured.
   */
  /** The loud line for a pass that never runs (error level, the one console site the pass logger's allow-list does not drop): the tier pass's and the test review pass's. */
  const stallAlarm = (event: string, taskId: string, waitingMs: number, words: string): void => { console.error(JSON.stringify({ component: "merge_tracking", event, level: "error", taskId, waitingMs, words })); };
  const tierDueKey = (taskId: string) => ({ pk: companyScoped(companyId, "TIER_CHECKS_DUE"), sk: `TASK#${taskId}` });
  const markTierDue = async (taskId: string): Promise<void> => {
    await bookStore.put({ item: { ...tierDueKey(taskId), entityType: "TIER_CHECKS_DUE", companyId, taskId, lastRunAt: 0, dueAt: now() }, condition: when.absent() }).catch(() => undefined);
    // A host that sweeps but never runs the tier pass (`tierChecks`) leaves every lighter-flow task held: say so loudly, once per task and hour.
    const row = await bookStore.get(tierDueKey(taskId)).catch(() => undefined);
    const dueAt = typeof row?.["dueAt"] === "number" ? row["dueAt"] : now();
    const lastRunAt = typeof row?.["lastRunAt"] === "number" ? row["lastRunAt"] : 0;
    if (now() - Math.max(dueAt, lastRunAt) > TIER_STALL_MS && (stallLogged.get(taskId) ?? 0) + 3_600_000 < now()) {
      stallLogged.set(taskId, now());
      stallAlarm("tier_checks.not_running", taskId, now() - Math.max(dueAt, lastRunAt), "No tier pass has run for this task: its pull request stays held. Call MergeTrackingService.tierChecks() on a schedule.");
    }
  };
  /**
   * Puts a task on the review pass's due list (`markTestReviewDue`), and says loudly, once per task and hour, when it has waited past `TEST_REVIEW_STALL_MS` with no progress from the pass: as for the tier pass above, a host that
   * marks but never runs the `test-reviews` pass (a missing or disabled schedule) would leave the requirements on "being reviewed" for good, with nothing to say so.
   */
  const markReviewsDue = async (taskId: string): Promise<void> => {
    await markTestReviewDue(bookStore, companyId, taskId, now());
    const waitedMs = await testReviewWaitedMs(bookStore, companyId, taskId, now());
    if (waitedMs !== undefined && waitedMs > TEST_REVIEW_STALL_MS && (reviewStallLogged.get(taskId) ?? 0) + 3_600_000 < now()) {
      reviewStallLogged.set(taskId, now());
      stallAlarm("test_reviews.not_running", taskId, waitedMs, "No test review pass has run for this task: its tests stay on \"being reviewed\". Call the test-reviews job on a schedule.");
    }
  };
  const reviewStallLogged = new Map<string, number>();
  /** A task that ran its whole plan owes the tier pass only while the higher level's reviews are owed on its open pull requests' heads and can still run (not once they are on the record, nor after a verdict a new version alone changes). */
  const growthReviewsDue = async (task: NonNullable<Awaited<ReturnType<typeof readTask>>>): Promise<boolean> => {
    if (owedLevelOf(task.workflow) === undefined) return false;
    const owed = growthOwedOf(task.workflow, await readMergeTracking(store, task.taskId, task.companyId).catch(() => []));
    return owed !== undefined && (owed.state === "reviewing" || owed.cap === true);
  };
  const stallLogged = new Map<string, number>();
  let tierRunning: Promise<number> | undefined;
  const tierRowId = (row: Record<string, unknown>): string => (typeof row["taskId"] === "string" ? row["taskId"] : "");
  const runTierPass = async (endsAt: number): Promise<number> => {
    await readCooldown();
    const rows = (await queryAll(store, { pk: companyScoped(companyId, "TIER_CHECKS_DUE"), sk: { op: "beginsWith", prefix: "TASK#" }, filter: when.eq("companyId", companyId) }).catch(() => []))
      .sort((left, right) => Number(left["lastRunAt"] ?? 0) - Number(right["lastRunAt"] ?? 0) || Number(left["dueAt"] ?? 0) - Number(right["dueAt"] ?? 0) || tierRowId(left).localeCompare(tierRowId(right)));
    const passEnds = Math.min(now() + TIER_PASS_MAX_MS, endsAt);
    let ran = 0;
    for (const row of rows) {
      if (cooldownUntil !== undefined && now() < cooldownUntil) break;
      const left = passEnds - now();
      if (left <= 0) break;
      const taskId = typeof row["taskId"] === "string" ? row["taskId"] : "";
      // Fail closed on legacy, malformed, or foreign rows before reading a task or touching the queue item. A row with no company is no company's (#1650).
      if (row["companyId"] !== companyId) {
        log({ component: "merge_tracking", event: "tier_checks.unowned_item", companyId, taskId });
        continue;
      }
      if (taskId === "") continue;
      const taskRecord = await readTask(flow, taskId).catch(() => undefined);
      const task = taskRecord?.companyId === companyId ? taskRecord : undefined;
      if (task === undefined || task.closedAt !== undefined) { await store.delete({ key: tierDueKey(taskId) }).catch(() => undefined); continue; }
      // Each task's share: its own requests, and at most a fixed part of the pass's time, so one slow task cannot hold the others back.
      const { budget, stop } = createReadBudget(now, { requests: TIER_CHECKS_MAX_REQUESTS, ms: Math.min(TIER_CHECKS_MAX_MS, left) });
      let outcome: Awaited<ReturnType<typeof runTierChecks>> | undefined;
      try {
        outcome = await runTierChecks(flow, task, budget.beforeRequest, options.paidStore, endsAt);
        ran += 1;
      } catch (error) {
        const limitedUntil = hostRateLimitRetryAt(error);
        if (limitedUntil !== undefined) { cooldownUntil = Math.max(cooldownUntil ?? 0, limitedUntil); await remember(cooldownUntil); break; }
        log({ component: "merge_tracking", event: "tier_checks.failed", taskId, error: error instanceof Error ? error.name : "unknown" });
      } finally {
        stop();
      }
      await afterTierRun(row, taskId, outcome);
    }
    return ran;
  };
  let reviewsRunning: Promise<TestReviewPassReport> | undefined;
  /** Lane R: one pass of the test reviews, over this service's stores, sharing the sweep's code host pause and waking the merge rows it changed. */
  const runReviewPass = (endsAt: number): Promise<TestReviewPassReport> => runTestReviewPass({
    flow, paidStore: bookStore, companyId, now, endsAt, log,
    readBudget: (limits) => { const { budget, stop } = createReadBudget(now, limits); return { beforeRequest: budget.beforeRequest, stop }; },
    wake: (taskId) => wakeMergeTracking(bookStore, taskId, now(), { pollMs }),
    pausedUntil: async () => { await readCooldown(); return cooldownUntil; },
    pause: async (until) => { cooldownUntil = Math.max(cooldownUntil ?? 0, until); await remember(cooldownUntil); },
  });
  /** Where a tier task stands after its run: gone once checked (or owing nothing), else back in the round robin. */
  const afterTierRun = async (row: Record<string, unknown>, taskId: string, outcome: Awaited<ReturnType<typeof runTierChecks>> | undefined): Promise<void> => {
    if (outcome === "checked" || outcome === "not_owed") {
      await store.delete({ key: tierDueKey(taskId) }).catch(() => undefined);
      // What the reviews recorded changes what the task's pull requests are (a grown change that owed them is ready now): its tracking row is read again soon, so the "Rovara" Check follows the card, not the next quiet poll.
      if (outcome === "checked") await wakeMergeTracking(store, taskId, now(), { pollMs });
      return;
    }
    // A task whose first review answered and was kept, and whose second one the pass had no time to start, MADE PROGRESS: it keeps its place at the front, so the next pass finishes it. Moved to the back (as a task that could not
    // run is), it waited behind every task due before it, a full round at one task a pass (beta 2026-12-15 E2E-1215b: two cards held 14 and 40+ minutes at "running the standard checks" after the sweep had them ready in six).
    // At most `TIER_DEFER_KEEP_MAX` passes in a row: a task that defers again and again never takes every pass from the tasks behind it.
    const deferrals = Number(row["deferrals"] ?? 0) || 0;
    const keepPlace = outcome === "deferred" && deferrals < TIER_DEFER_KEEP_MAX;
    await store.update({ key: tierDueKey(taskId), ops: keepPlace ? [change.set("deferrals", deferrals + 1)] : [change.set("lastRunAt", now()), change.set("deferrals", 0)], condition: when.present() }).catch(() => undefined);
  };

  // Unread verification is a failed pass, even if reconciliation wrote. Preserve pauses and terminal results.
  const verificationResult = (unverified: boolean, result: MergeRecoveryResult): MergeRecoveryResult =>
    unverified && result.kind === "OBSERVED" ? { kind: "RETRY", retryAt: now() + pollMs, scope: "task", reason: "verify_unfinished" } : result;

  /** The rate limit as the sweep's requests saw it: the latest time GitHub's window resets, once less than the reserve was left. */
  const rateWatch = { resetAt: undefined as number | undefined };
  const onRateLimit = (state: { remaining: number; limit: number; resetAt: number }): void => {
    if (state.remaining < Math.max(RATE_RESERVE_MIN, Math.ceil(state.limit * RATE_RESERVE_SHARE)) && state.resetAt > now()) rateWatch.resetAt = Math.max(rateWatch.resetAt ?? 0, state.resetAt);
    notePace(state);
  };
  /**
   * Batch GH: keeps the latest of GitHub's rate-limit answers. A later window (a later reset) replaces what was kept, with a fresh minute of jobs; within the same window the fewest requests left wins (answers of jobs that run at
   * once arrive out of order); an answer of a window already replaced is ignored.
   */
  const notePace = (state: { remaining: number; limit: number; resetAt: number }): void => {
    const kept = ratePaces.get(companyId);
    const at = now();
    if (kept !== undefined && state.resetAt !== kept.resetAt && kept.resetAt > at) {
      // Review of #2275: a company can have several installations, each with its own window (its own reset); the answers carry no installation. While the kept window is still open, another window's answer replaces it
      // only when it allows fewer jobs (the tighter installation paces the company), never when it allows more: a quiet installation's answers must not end the pacing of a busy one until the busy one's window resets.
      const pacedOf = (pace: { remaining: number; limit: number; resetAt: number }): number => pacedJobsPerMinute(pace, perJob(), at) ?? Number.POSITIVE_INFINITY;
      if (pacedOf(state) < pacedOf(kept)) ratePaces.set(companyId, { ...state, credits: kept.credits, creditsAt: kept.creditsAt });
      return;
    }
    if (kept === undefined || state.resetAt !== kept.resetAt) { ratePaces.set(companyId, { ...state, credits: Number.POSITIVE_INFINITY, creditsAt: at }); return; }
    kept.remaining = Math.min(kept.remaining, state.remaining);
    kept.limit = state.limit;
  };
  /** The measured requests of one of this company's jobs (`JOB_REQUESTS_DEFAULT` until one is measured). */
  const perJob = (): number => jobRequestCosts.get(companyId) ?? JOB_REQUESTS_DEFAULT;
  /** A finished job's requests move the measured cost (a job that made none, a stray entry, is not a measure). */
  const noteJobCost = (made: number): void => {
    if (made <= 0) return;
    const kept = jobRequestCosts.get(companyId);
    jobRequestCosts.set(companyId, kept === undefined ? made : kept + (made - kept) * JOB_REQUESTS_WEIGHT);
  };
  /** The jobs a minute the requests left pay for now, or undefined when the sweep is not short of requests (`pacedJobsPerMinute`). */
  const pacedNow = (): number | undefined => { const pace = ratePaces.get(companyId); return pace === undefined ? undefined : pacedJobsPerMinute(pace, perJob(), now()); };
  /** The jobs the pace allows to start now: unbounded while not short; else the credits, refilled at the paced rate since they were last counted, at most one minute of them. */
  const startable = (): number => {
    const pace = ratePaces.get(companyId);
    const perMinute = pacedNow();
    if (pace === undefined || perMinute === undefined) return Number.POSITIVE_INFINITY;
    const at = now();
    pace.credits = Math.min(perMinute, pace.credits + (perMinute * Math.max(0, at - pace.creditsAt)) / 60_000);
    pace.creditsAt = at;
    return Math.floor(pace.credits);
  };
  /** Takes one job's credit, when the pace has one (always while not short). */
  const takeStart = (): boolean => {
    if (startable() < 1) return false;
    const pace = ratePaces.get(companyId);
    if (pace !== undefined && Number.isFinite(pace.credits)) pace.credits -= 1;
    return true;
  };
  /** A job that was not run after all (a stray entry) gives its credit back. */
  const giveBackStart = (): void => { const pace = ratePaces.get(companyId); if (pace !== undefined && Number.isFinite(pace.credits)) pace.credits += 1; };
  /** The jobs a pass may run at once: the host's number, fewer while the requests left pay for fewer jobs a minute. */
  const jobsAtOnceNow = (): number => Math.max(1, Math.min(Math.floor(options.jobsAtOnce ?? 1), pacedNow() ?? Number.POSITIVE_INFINITY));
  /** The pace kept on the store while the sweep is short of requests: a fresh host of this company (a new function instance) paces from its first job, never with every slot at once. */
  const RATE_PACE_KEY = { pk: companyScoped(companyId, "WORKFLOW_MERGE_SWEEP"), sk: "RATE_PACE" };
  let paceRead = false;
  /** Reads the kept pace once per service, when this process has none of its own. Best effort. */
  const readPace = async (): Promise<void> => {
    if (paceRead || ratePaces.has(companyId)) return;
    paceRead = true;
    const kept = await store.get(RATE_PACE_KEY).catch(() => undefined);
    const field = (name: string): number | undefined => (typeof kept?.[name] === "number" && Number.isFinite(kept[name]) ? kept[name] : undefined);
    const [remaining, limit, resetAt, credits, creditsAt, cost] = ["remaining", "limit", "resetAt", "credits", "creditsAt", "perJob"].map(field);
    if (remaining === undefined || limit === undefined || resetAt === undefined || resetAt <= now() || ratePaces.has(companyId)) return;
    ratePaces.set(companyId, { remaining, limit, resetAt, credits: credits ?? 0, creditsAt: creditsAt ?? now() });
    if (cost !== undefined && !jobRequestCosts.has(companyId)) jobRequestCosts.set(companyId, cost);
  };
  /** Keeps the pace on the store, only while short of requests (an old one is read as nothing once its window has reset). Best effort. */
  const keepPace = async (): Promise<void> => {
    const pace = ratePaces.get(companyId);
    if (pace === undefined || pacedNow() === undefined) return;
    await store.put({ item: { ...RATE_PACE_KEY, entityType: "WORKFLOW_MERGE_SWEEP", remaining: pace.remaining, limit: pace.limit, resetAt: pace.resetAt, credits: Number.isFinite(pace.credits) ? pace.credits : 0, creditsAt: pace.creditsAt, perJob: perJob(), [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(pace.resetAt / 1000) + 3_600 } }).catch(() => undefined);
  };
  /** Names the running job's phase (its store calls are counted under it). Nothing outside a job. */
  const jobPhase = (name: MergeJobPhase): void => { runningJobs.getStore()?.control.phase(name); };

  /** Runs one phase of a row on its own budget: a share of the row's time left, its own signal, the host's request scope around it. */
  const inPhase = async <T>(parent: ReadBudget, rowEnd: number, share: number, work: (budget: ReadBudget) => Promise<T>, rowReads?: Map<string, unknown>): Promise<T> => {
    const { budget, stop } = createPhaseBudget(now, parent, Math.floor(Math.max(1, rowEnd - now()) * share));
    try {
      const run = () => work(budget);
      return await (options.requestScope === undefined ? run() : options.requestScope({ signal: budget.signal, log: (entry) => log(entry), onRateLimit, ...(rowReads === undefined ? {} : { rowReads }) }, run));
    } finally { stop(); }
  };

  /**
   * Collects the row's PR feedback. Feedback never gates merge tracking: a failure (a host's rate limit excepted) is logged and answers "not finished", and feedback catches up on a later pass.
   * A row that nothing woke since its last collection found nothing to do is not collected again for `FEEDBACK_REUSE_MS` (it is nine requests of the row's thirty): a comment, a review or a thread's change wakes the row.
   */
  const feedbackUnfinished = async (taskId: string, budget: ReadBudget, lastHintAt = Number.POSITIVE_INFINITY): Promise<boolean> => {
    try {
      const task = await readTask(flow, taskId);
      if (task === undefined) return false;
      const key = `${companyId}/${taskId}`;
      const collectedAt = feedbackCollectedAt.get(key, now());
      if (collectedAt !== undefined && now() - collectedAt < FEEDBACK_REUSE_MS && lastHintAt <= collectedAt) return false;
      // The time is taken before the read: a wake that comes during it is later than this and collects again.
      const startedAt = now();
      const collected = await collectTrackedFeedback({ flow, registry, repository: resolver, now }, task, budget);
      if (collected === "unchanged") feedbackCollectedAt.set(key, startedAt, now()); else feedbackCollectedAt.delete(key);
      return collected === "retry";
    } catch (error) {
      if (hostRateLimitRetryAt(error) !== undefined) throw error;
      log({ component: "merge_tracking", event: "sweep.feedback_failed", taskId, error: error instanceof Error ? error.name : "unknown" });
      return true;
    }
  };

  /** One row: verify, then feedback, then reconcile, each in its own phase (a phase that stalls cannot take the time of the next), so the tracking item is written even when the first two did not finish. */
  const trackRow = async (taskId: string, taskBudget: ReadBudget, requests: number, rowEnd: number, verifyOwed = false, lastHintAt?: number): Promise<RowOutcome> => {
    const task = await readTask(flow, taskId);
    // What the row's phases read of one pull request is kept for the row only (`rowReads`): the same read is not made three times, and a write by the row forgets it.
    const rowReads = new Map<string, unknown>();
    // The changed files are read from the code host once for the code the pull requests hold (review H3): until then the risk is high. A host that cannot answer now is asked again soon. A row that already failed to read them
    // has an allowance of its own for it (`VERIFY_OWED_REQUESTS`, `VERIFY_OWED_SHARE`), never the leftovers of a share the other rows' reads shrank.
    const verifyBudget = rowBudget(taskBudget, verifyOwed ? Math.max(VERIFY_OWED_REQUESTS, Math.floor(requests / 2)) : Math.floor(requests / 2));
    // Lane R (E2E-C r3): the job never starts a review of Rovara's own test (one put off for want of time on almost every pass held cards on "Checking" for 20 to 40 minutes). A review the code may owe puts the task on
    // the review pass's due list (`test-reviews`, its own time and allowance), which wakes this row when the answer is kept; the job reads only kept answers.
    const pass = { paidStore: options.paidStore, reviewsOwed: () => markReviewsDue(taskId) };
    jobPhase("verify");
    const verified = task === undefined ? undefined : await inPhase(verifyBudget, rowEnd, verifyOwed ? VERIFY_OWED_SHARE : VERIFY_SHARE, (budget) => verifyPublishedChanges(flow, task, budget.beforeRequest, pass), rowReads);
    const unverified = verified === "unavailable";
    // A task whose planning steps were skipped owes the lighter flow's checks on its current head. They take model calls, so they run in a pass of their own with an allowance of their own (`tierChecks`), never inside this sweep.
    // A task that ran its whole plan owes the same pass once its change grew (the verify phase above is what records the growth, so the task is read again): the higher level's code and security reviews on the current head.
    // Only when it is due: the task is read again only when the verify phase wrote (it is what records growth), and a grown task is scheduled only while the reviews are still owed or can run again.
    const checked = task === undefined ? undefined : verified === "verified" ? await readTask(flow, taskId).catch(() => task) : task;
    if (checked?.workflow !== undefined && (skippedPlanning(checked.workflow.flow) || await growthReviewsDue(checked))) await markTierDue(taskId);
    jobPhase("feedback");
    const unfinished = await inPhase(taskBudget, rowEnd, FEEDBACK_SHARE, (budget) => feedbackUnfinished(taskId, budget, lastHintAt), rowReads);
    // The reconcile computes, then commits (the head's standing, then its Check: `commitGate` begins the commit phase).
    jobPhase("reconcile");
    const reconciled = verificationResult(unverified, await inPhase(taskBudget, rowEnd, 1, (budget) => reconcileTrackingTask(deps, taskId, budget), rowReads));
    return rowOutcomeOf(reconciled, { unverified, unfinished }, now() + pollMs);
  };

  const attemptRow = async (row: DueRow, taskBudget: ReadBudget, requests: number, rowEnd: number, verifyOwed = false): Promise<RowOutcome> => {
    try {
      return await trackRow(row.taskId, taskBudget, requests, rowEnd, verifyOwed, row.lastHintAt);
    } catch (error) {
      const limitedUntil = hostRateLimitRetryAt(error);
      if (limitedUntil === undefined) log({ component: "merge_tracking", event: "sweep.row_failed", taskId: row.taskId, error: error instanceof Error ? error.name : "unknown" });
      return { result: limitedUntil !== undefined ? { kind: "RETRY", retryAt: limitedUntil, scope: "github-global", reason: "rate_limited" } : { kind: "RETRY", retryAt: now() + pollMs, scope: "task", reason: failureClassOf(error) } };
    }
  };

  /** Stops the background sweep until GitHub's window resets when its requests saw the reserve used (a person's own actions share the installation's limit). */
  const pauseForRateReserve = async (): Promise<boolean> => {
    if (rateWatch.resetAt === undefined) return false;
    cooldownUntil = Math.max(cooldownUntil ?? 0, rateWatch.resetAt);
    log({ component: "merge_tracking", event: "sweep.rate_reserve", resetAt: cooldownUntil });
    rateWatch.resetAt = undefined;
    await remember(cooldownUntil);
    return true;
  };

  /** The pause the code host asked for, kept on the store (once per service): a pass of its own (the tier checks) honours it too. */
  const readCooldown = async (): Promise<void> => {
    if (cooldownRead) return;
    cooldownRead = true;
    const kept = await store.get(COOLDOWN_KEY).catch(() => undefined);
    if (typeof kept?.["until"] === "number") cooldownUntil = Math.max(cooldownUntil ?? 0, kept["until"]);
  };

  /**
   * The company's due jobs at `at`: first the rows no job has read yet (the first-read band, its own page: Batch GH), then the woken, timed and quiet bands, the oldest due of each, at most `most` of each, in `dueOrder`
   * (woken and timed in turn, three woken for each timed while the sweep is short of GitHub's requests, the quiet band one turn in eight; no band starves, whatever the page size). Four queries of this company's partition only.
   */
  const dueEntries = async (at: number, most: number, short: boolean): Promise<MergeDueEntry[]> => {
    const firstReads: MergeDueEntry[] = [];
    const band = async (name: MergeDueBand): Promise<MergeDueEntry[]> => {
      const page = await bookStore.query({ pk: mergeDuePk(companyId), sk: { op: "between", low: `${name}#`, high: mergeDueUpTo(name, at) }, limit: most });
      return page.items.flatMap((item) => {
        const entry = mergeDueEntryOf(item["sk"]);
        if (entry === undefined || entry.band !== name || item["companyId"] !== companyId) return [];
        // Batch MR: a woken entry an older release marked as a first read (`firstRead`) still goes first when this page finds it.
        if (name === "W" && item["firstRead"] === true) { firstReads.push(entry); return []; }
        return [entry];
      });
    };
    const [first, woken, timed, quiet] = await Promise.all([band("F"), band("W"), band("T"), band("Q")]);
    return [...first, ...firstReads, ...dueOrder(at, most, short, woken, timed, quiet)].slice(0, most);
  };

  /**
   * Rows written before the due index have no entry. Each company enrols its own once, a page of the old shared index a pass (the company of each row from the core's small mark on its task, as before), and marks itself
   * done at the end: from then on its passes never read the shared index again. New rows are enrolled by the publish step (`mergeDueEnrolment`), a webhook or a wake.
   */
  const ENROL_KEY = { pk: companyScoped(companyId, "MERGE_DUE_ENROL"), sk: "STATE" };
  /** Whether a legacy row's task is this company's: its core mark names this company, or (a mark with no company) the task loads here. No mark: not a core task. */
  const enrolsHere = async (taskId: string, mark: Record<string, unknown> | undefined): Promise<boolean> => {
    if (mark === undefined) return false;
    if (typeof mark["orgId"] === "string") return mark["orgId"] === companyId;
    return await loadTask(taskId).catch(() => undefined) !== undefined;
  };
  /** Enrols one legacy row of this company in its due index: woken when it was never read, or a hint or a recheck came after its last read; timed otherwise, at its next attempt. */
  const enrolOne = async (row: DueRow, item: Record<string, unknown>, mark: Record<string, unknown> | undefined): Promise<"enrolled" | "skipped" | "failed"> => {
    if (!(await enrolsHere(row.taskId, mark))) return "skipped";
    const recheck = numberOf(item, "recheckAt");
    const woken = row.lastAttemptAt === 0 || row.lastHintAt > row.lastAttemptAt || recheck > row.lastAttemptAt;
    const move = mergeDueMoveItems({ companyId, taskId: row.taskId, fromSk: undefined, to: { band: woken ? "W" : "T", atMs: row.nextAttemptAt }, condition: when.eq("kind", "tracking"), firstRead: row.lastAttemptAt === 0 });
    // A refused condition is a row another writer enrolled (a wake) or ended; a store call that THREW enrolled nothing, so the page is read again next pass (its enrolled rows are skipped then), never passed over.
    const applied = await bookStore.transact(move.items).then((result) => result.applied, () => undefined);
    if (applied === undefined) return "failed";
    return applied ? "enrolled" : "skipped";
  };
  const enrolLegacyRows = async (): Promise<void> => {
    const state = await bookStore.get(ENROL_KEY);
    // Done: read again from the start once `ENROL_RESCAN_MS` has passed, a page a pass, for a row an older release wrote with no entry during a rolling deploy (a webhook or a wake enrols one sooner).
    const rescan = state?.["done"] === true && now() - numberOf(state, "at") >= ENROL_RESCAN_MS;
    if (state?.["done"] === true && !rescan) return;
    const cursor = !rescan && typeof state?.["cursor"] === "string" ? state["cursor"] : undefined;
    const page = await bookStore.query({ pk: "WORKFLOW_MERGE_RECOVERY", sk: { op: "beginsWith", prefix: "TASK#" }, limit: 100, ...(cursor === undefined ? {} : { cursor }) });
    const rows = page.items.flatMap((item) => { const row = dueRowOf(item); return row === undefined || row.dueSk !== undefined ? [] : [{ row, item }]; });
    const marks = rows.length === 0 ? [] : await bookStore.getMany(rows.map(({ row }) => coreTaskMarkKey(row.taskId)));
    let enrolled = 0;
    let failed = 0;
    for (const [index, { row, item }] of rows.entries()) {
      const done = await enrolOne(row, item, marks[index]);
      if (done === "enrolled") enrolled += 1; else if (done === "failed") failed += 1;
    }
    if (failed > 0) {
      log({ component: "merge_tracking", event: "merge_due.enrolled", outcome: "retry", attempted: enrolled });
      return;
    }
    await bookStore.put({ item: { ...ENROL_KEY, entityType: "MERGE_DUE_ENROL", companyId, at: now(), ...(page.cursor === undefined ? { done: true } : { cursor: page.cursor }) } });
    log({ component: "merge_tracking", event: "merge_due.enrolled", outcome: page.cursor === undefined ? "done" : "page", attempted: enrolled });
  };

  /**
   * ONE job: one task's tracking row, from its due entry. It runs inside its own allowance (`jobScope`: the host's store cap; its own GitHub requests and time), so nothing it spends is another job's.
   *   claim    the row is claimed with its entry (`claim`): one job per row at a time, and a row whose job dies is due again after its wait;
   *   read     the task is read once (`loadTaskFresh`, then from the row's read);
   *   verify, feedback, reconcile   the pull request's reads and the merge core's computing;
   *   commit   the head's standing, then its Check, begun only with the commit's reserve (`commitGate`);
   *   settle   the row's next due time and entry;
   *   notify   the notifier is told, only by a job that finished with nothing cut or refused.
   * A job cut off before its commit (its store cap, its GitHub requests, no reserve left) writes nothing a person sees: the stored standing, the Check and the notices are as they were, and the claim brings it back.
   * Every job logs ONE "merge job cost" line: per phase the store operations, items and bytes, and its GitHub requests, with its outcome. Answers whether the pass must stop (the code host said "slow down", or the rate reserve).
   */
  /**
   * `jobEnd`: the pass's deadline. A job is started only while a whole job's least time is left before the pass stops starting jobs (`runJobs`), and may then read and commit up to the deadline: its commit, begun
   * only while `COMMIT_RESERVE_MS` of it is left, is never left half done by the time a later start was not given.
   */
  const runJob = async (entry: MergeDueEntry, jobEnd: number): Promise<"ran" | "skipped" | "halt"> => {
    const startedAt = now();
    const jobsEnd = jobEnd;
    const requests = createJobBudget(now, { requests: SWEEP_MAX_REQUESTS, ms: Math.max(1, jobsEnd - startedAt), reserve: COMMIT_RESERVE_REQUESTS });
    // The commit's time: `COMMIT_RESERVE_MS`, or the same share of a job shorter than that as a pass keeps for its settle.
    const commitMs = Math.min(COMMIT_RESERVE_MS, Math.floor((jobsEnd - startedAt) * SETTLE_RESERVE_SHARE));
    const costLine = (control: MergeJobControl, outcome: string, extra: Record<string, unknown> = {}): void => {
      const cost = control.cost();
      log({ component: "merge_tracking", event: "merge job cost", companyId, taskId: entry.taskId, outcome, ms: now() - startedAt, githubRequests: requests.used(), capHit: cost.capHit, faulted: cost.faulted, operations: cost.operations, items: cost.items, bytes: cost.bytes, phases: cost.phases, ...extra });
    };
    const cutReason = (job: RunningJob): string => (job.control.cost().capHit ? "store_cap" : job.control.cost().faulted ? "store_failed" : requests.cut() ? "request_cap" : job.refused ? "commit_reserve" : "pass_allowance");
    /** The job's steps, inside its allowance. */
    const work = async (job: RunningJob): Promise<"ran" | "skipped" | "halt"> => {
      const { control } = job;
      control.phase("claim");
      const stored = await bookStore.get(recoveryRowKey(entry.taskId));
      const row = stored === undefined ? undefined : dueRowOf(stored);
      // An entry its row no longer names (the row ended, or a wake moved it after this pass read the index) is a stray: it goes, and the row's own entry is its job.
      if (row === undefined || row.dueSk !== entry.sk) { await deleteEntry(entry.sk); return "skipped"; }
      // The task is read BEFORE anything is written to its row: a task that is not this company's core task (or is gone) is never touched; only this company's own stray entry goes.
      control.phase("read");
      const task = await loadTaskFresh(row.taskId);
      if (task === undefined) { await releaseEntry(row.taskId, entry.sk); return "skipped"; }
      control.phase("claim");
      const claimSk = await claim(entry, row, now());
      if (claimSk === undefined) return "skipped";
      control.phase("read");
      const versionBefore = await trackingVersions(row.taskId);
      const outcome = await attemptRow(row, requests.budget, SWEEP_MAX_REQUESTS - COMMIT_RESERVE_REQUESTS, jobsEnd, row.verifyOwed);
      endRunningCommit();
      return await finish(job, { row, claimSk, outcome, versionBefore });
    };
    /** Whether the job was cut off: refused its commit's reserve, its store cap or a store fault, its GitHub requests, or the pass's allowance. */
    const wasCut = (job: RunningJob, outcome: RowOutcome): boolean => job.refused || cutByAllowance(job) || (outcome.result.kind === "RETRY" && outcome.result.reason === "pass_allowance");
    const cutByAllowance = (job: RunningJob): boolean => job.control.cost().capHit || job.control.cost().faulted || requests.cut();
    /** The job's cost line outcome after its settle. */
    const doneWord = (job: RunningJob, cut: boolean): string => {
      if (job.standingRefused) return "standing_refused";
      if (cut) return "partly_committed";
      return job.committedAny ? "committed" : "no_commit";
    };
    /**
     * E2E-C r2 alarm 1: where a settled job is put back for the next pass instead of its failure wait: one cut after some of its commits. Only for its first `CUT_REQUEUE_MAX` failures in a row. A job that observed keeps
     * its recheck (`settleFields`).
     */
    const requeueOf = (row: DueRow, cut: boolean): number | undefined => (cut && row.attempts + 1 <= CUT_REQUEUE_MAX ? requeueAt(now()) : undefined);
    /** The job's end after its reads: settle the row (unless cut before its commit, or its commit failed), tell the notifier, and say whether the pass must stop. */
    const finish = async (job: RunningJob, read: { row: DueRow; claimSk: string; outcome: RowOutcome; versionBefore: string }): Promise<"ran" | "halt"> => {
      const { control } = job;
      const { row, claimSk, outcome, versionBefore } = read;
      const cut = wasCut(job, outcome);
      control.phase("settle");
      if (cut && !job.committedAny) {
        // Cut off before its commit: nothing a person sees was written. The claim's attempt stays, and the row is put back for the next pass at the front of the woken band (`putBack`; past `CUT_REQUEUE_MAX` cuts in a row,
        // the claim's wait in the timed band stands), so what the job computed is committed a minute later, not after the queue of every due row.
        const requeuedAt = await putBack(row, claimSk);
        costLine(control, "cut_before_commit", { reason: cutReason(job), ...(requeuedAt === undefined ? {} : { requeuedAt }) });
        return "ran";
      }
      if (job.commitFailed) {
        // A step of the commit failed: what it wrote stands in order (a Check is written only after its standing), no notice is told, and the claim brings the row back after its wait to finish it.
        costLine(control, "commit_failed");
        return "ran";
      }
      const changed = await trackingVersions(row.taskId) !== versionBefore;
      // Cut after some of its pull requests committed (each whole: standing, then Check): those stand, the rest wrote nothing; the row is read again in one poll for the rest.
      const result: MergeRecoveryResult = cut ? { kind: "RETRY", retryAt: now() + pollMs, scope: "task", reason: "pass_allowance", ...(changed ? { changed: true as const } : {}) } : outcome.result;
      await settle(row, claimSk, result, changed, outcome.readState, { ms: now() - startedAt, sliceMs: jobsEnd - startedAt }, cut ? undefined : outcome.recheckAt, requeueOf(row, cut));
      control.phase("notify");
      if (!job.standingRefused) await tellChanged(row.taskId, changed, jobsEnd);
      costLine(control, doneWord(job, cut), { changed, ...(cut ? { reason: cutReason(job) } : {}) });
      if (outcome.result.kind === "RETRY" && outcome.result.scope === "github-global") return "halt";
      return await pauseForRateReserve() ? "halt" : "ran";
    };
    try {
      const { value, cost: reads } = await inRowRead(() => jobScope(async (control) => {
        const job: RunningJob = { control, committing: false, committedAny: false, commits: 0, cutNow: () => job.refused || control.cost().capHit || control.cost().faulted || requests.cut(), refused: false, standingRefused: false, commitFailed: false, commitRoom: () => jobsEnd - now() >= commitMs && requests.openCommit(),
          endCommit: () => { control.closeCommit(); requests.closeCommit(); } };
        return await runningJobs.run(job, async () => {
          try {
            return await work(job);
          } catch (error) {
            // A step that threw (its cap, a failed store call): nothing a person sees was written past what its commit, if begun, wrote in order; the claim, if made, brings the row back.
            log({ component: "merge_tracking", event: "sweep.row_failed", taskId: entry.taskId, error: error instanceof Error ? error.name : "unknown" });
            costLine(control, job.committedAny ? "commit_failed" : "cut_before_commit", { reason: cutReason(job) });
            return "ran" as const;
          }
        });
      }));
      if (reads.storeReads + reads.keptReads > 0) log({ component: "merge_tracking", event: "sweep.row_reads", taskId: entry.taskId, ...reads });
      return value;
    } finally {
      requests.stop();
      noteJobCost(requests.used());
    }
  };

  const runJobs = async (budgetMs: number): Promise<{ attempted: number; complete: boolean; moreDue?: boolean }> => {
    if (!Number.isFinite(budgetMs) || budgetMs <= 0) return { attempted: 0, complete: false };
    const total = Math.min(budgetMs, SWEEP_MAX_MS);
    passBeganAt = now();
    const deadline = passBeganAt + total;
    passEndsAt = deadline;
    await readCooldown();
    if (cooldownUntil !== undefined && now() < cooldownUntil) return { attempted: 0, complete: false };
    if (cooldownUntil !== undefined) await remember(undefined);
    cooldownUntil = undefined;
    rateWatch.resetAt = undefined;
    // Jobs end before the pass does: their settle writes always have time.
    const jobsEnd = deadline - Math.min(SETTLE_RESERVE_MS, Math.floor(total * SETTLE_RESERVE_SHARE));
    try {
      await enrolLegacyRows();
    } catch (error) {
      log({ component: "merge_tracking", event: "sweep.read_failed", step: "enrol", error: error instanceof Error ? error.name : "unknown" });
      return { attempted: 0, complete: false };
    }
    await readPace();
    const atOnce = jobsAtOnceNow();
    // The most jobs the pass plans: each of its job slots, one after another, a whole job's least time each (at least one), and no more than the pace allows to start (Batch GH).
    const most = Math.max(1, Math.min(DUE_PAGE_MAX, atOnce * Math.max(1, Math.floor((jobsEnd - now()) / Math.max(1, rowMinMs))), startable()));
    let due: MergeDueEntry[];
    const passAt = now();
    try {
      due = await dueEntries(passAt, most, pacedNow() !== undefined);
    } catch (error) {
      log({ component: "merge_tracking", event: "sweep.read_failed", error: error instanceof Error ? error.name : "unknown" });
      return { attempted: 0, complete: false };
    }
    let next = 0;
    let attempted = 0;
    let halted = false;
    const slot = async (index: number): Promise<void> => {
      for (;;) {
        // Batch GH: the requests left pay for fewer jobs at once than this pass began with (an answer told it during the pass): the slots past that start no further job.
        if (index >= jobsAtOnceNow()) return;
        // The pass's first job always starts (a short pass still reads one row); a later one only while a whole job's least time is left.
        if (halted || next >= due.length || cooldownUntil !== undefined || now() >= jobsEnd || (next > 0 && jobsEnd - now() < rowMinMs)) return;
        // And only while the pace has a job for it (always, while the sweep is not short of GitHub's requests).
        if (!takeStart()) return;
        const entry = due[next]!;
        next += 1;
        const ran = await runJob(entry, deadline);
        if (ran !== "skipped") attempted += 1; else giveBackStart();
        if (ran === "halt") halted = true;
      }
    };
    // `allSettled`: a slot never leaves the others running after the pass has ended (`runJob` catches its own failures).
    await Promise.allSettled(Array.from({ length: Math.min(atOnce, due.length) }, (_, index) => slot(index)));
    await keepPace();
    const deferred = due.length - next;
    if (deferred > 0) log({ component: "merge_tracking", event: "sweep.rows_deferred", deferred });
    // What the pass had and what it ran, in counts only.
    const paced = pacedNow();
    log({ component: "merge_tracking", event: "sweep.pass", candidates: due.length, fresh: due.filter((entry) => isWokenBand(entry.band)).length, slots: atOnce, attempted, deferred, ...(paced === undefined ? {} : { pacedPerMinute: paced, requestsLeft: ratePaces.get(companyId)?.remaining, perJob: Math.round(perJob()) }) });
    return { attempted, complete: !halted && deferred === 0 && due.length < most, ...(passLeftRows({ halted, attempted, deferred, read: due.length, most }) ? { moreDue: true } : {}) };
  };

  /**
   * Batch MR: whether a pass stopped with rows still due (its planned page was full, or rows were left for want of time) after running jobs: another batch in this run would find work. Never after a code host's pause or the
   * rate reserve (`halted`, `cooldownUntil`), nor while the pace has no job left to start (Batch GH).
   */
  const passLeftRows = (pass: { halted: boolean; attempted: number; deferred: number; read: number; most: number }): boolean =>
    !pass.halted && cooldownUntil === undefined && pass.attempted > 0 && (pass.deferred > 0 || pass.read >= pass.most) && startable() >= 1;

  /** The host is told a row's tracking changed (never a failed row: a throw is logged). */
  const tellChanged = async (taskId: string, changed: boolean, readsEnd: number): Promise<void> => {
    if (!changed || options.onChanged === undefined || now() >= readsEnd) return;
    try { await options.onChanged(taskId); } catch (error) { log({ component: "merge_tracking", event: "sweep.change_not_told", taskId, error: error instanceof Error ? error.name : "unknown" }); }
  };

  /** The versions of the task's tracking items and its workflow, as one string: it changes whenever a pass wrote something. */
  const trackingVersions = async (taskId: string): Promise<string> => {
    const items = await queryAll(store, { pk: `DEVTASK#${taskId}`, sk: { op: "beginsWith", prefix: "MERGE_TRACKING#" } }).catch(() => []);
    // Batch A L1: the heads' merge standing and Check records too: a standing that turned ready, or a Check GitHub was confirmed to show, is a change the notifier is told of (the notice waits for it).
    const heads = await queryAll(bookStore, { pk: mergeStandingPk(companyId), sk: { op: "beginsWith", prefix: `${taskId}#` } }).catch(() => []);
    const task = await store.get({ pk: `DEVTASK#${taskId}`, sk: "META" }).catch(() => undefined);
    const workflow = task?.["workflow"] as { revision?: number } | undefined;
    return `${String(workflow?.revision ?? "")}|${JSON.stringify((workflow as { risk?: { level?: string } } | undefined)?.risk?.level)}|${items.map((item) => `${String(item["sk"])}:${JSON.stringify(item["version"])}`).join(",")}|${heads.map((head) => `${String(head["sk"])}:${JSON.stringify(head["version"])}`).join(",")}`;
  };

  return {
    deps,
    sweep(sweepOptions) {
      // One pass at a time: a second call while one runs is the same pass.
      sweeping ??= runJobs(sweepOptions?.budgetMs ?? SWEEP_MAX_MS).finally(() => { sweeping = undefined; });
      return sweeping;
    },
    wake: (taskId) => wakeMergeTracking(store, taskId, now(), { pollMs }),
    pauseUntil(retryAt) { cooldownUntil = Math.max(cooldownUntil ?? 0, retryAt); void remember(cooldownUntil); },
    pausedUntil: () => (cooldownUntil !== undefined && now() < cooldownUntil ? cooldownUntil : undefined),
    async idle() { await sweeping?.catch(() => undefined); await tierRunning?.catch(() => undefined); await reviewsRunning?.catch(() => undefined); },
    tierChecks(tierOptions) {
      // One pass at a time; a task's checks never run twice at once in this process.
      tierRunning ??= runTierPass(tierOptions?.endsAt ?? Number.POSITIVE_INFINITY).finally(() => { tierRunning = undefined; });
      return tierRunning;
    },
    testReviews(reviewOptions) {
      reviewsRunning ??= runReviewPass(reviewOptions?.endsAt ?? Number.POSITIVE_INFINITY).finally(() => { reviewsRunning = undefined; });
      return reviewsRunning;
    },
  };
}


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
  OrgIdSchema, agentXError, companyScoped, blockWorkflow, INDEX_EXPIRY_ATTRIBUTE, TRACKING_GATE_SECONDS, TRACKING_HEARTBEAT_MINUTES, change, hostRateLimitRetryAt, observeWorkflowPullRequest, queryAll, when,
  type Autonomy, type Condition, type OrgId, type ReadBudget, type RegistryView, type TransactItem, type UpdateOp, type WorkflowSnapshot,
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
import { coreTaskMarkKey } from "../core-host/core-task-mark.js";
import { sessionBindingsOf } from "../core/sessions/bindings.js";
import { sessionEventItem } from "../core/sessions/store.js";
import { verifyPublishedChanges } from "../core/build-step/changed-files.js";
import { runTierChecks } from "../core/build-step/tier-checks.js";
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
/** The slowest wait the idle tiers give a row that has been idle this long (0: none: the quiet backoff alone). */
export const idleWaitMs = (idleMs: number): number => TRACKING_IDLE_TIERS.find((tier) => idleMs >= tier.idleMs)?.waitMs ?? 0;
/**
 * A row's feedback is collected again only after this long when nothing woke it since the last collection that found nothing to do (a comment, a review and a thread's change each wake the row through a webhook, which moves
 * `lastHintAt`). The collection is nine requests and about two seconds of a row's time, repeated every pass of a busy row for nothing. A row woken since, or never collected in this process, collects at once.
 */
export const FEEDBACK_REUSE_MS = 5 * 60_000;
/** The most finished rows (their task closed or merged: nothing to read from the code host) one pass settles on top of its read slots. */
export const FINISHED_ROWS_PER_PASS = 10;
/** What one finished row may spend: a few requests (a Check still open is finished as neutral) and a few seconds. */
export const FINISHED_ROW_REQUESTS = 12;
export const FINISHED_ROW_MS = 3_000;
/** The task's work is over: closed, released, merged or closed on the code host, or with no workflow (the observation ends such a row: `TERMINAL`). */
const taskIsOver = (task: MergeTask): boolean => task.closedAt !== undefined || task.releasedAt !== undefined || task.workflow === undefined || task.workflow.stage === "MERGED" || task.workflow.stage === "CLOSED";
/** What a failing pass waits: its failures times one gate, up to the heartbeat. */
export const TRACKING_FAILURE_MAX_MS = TRACKING_HEARTBEAT_MINUTES * 60_000;
/** One sweep: at most this many rows, this many requests to the code host and this long. */
export const SWEEP_MAX_ROWS = 10;
export const SWEEP_MAX_REQUESTS = 256;
export const SWEEP_MAX_MS = 20_000;
/**
 * How many rows a sweep reads AT THE SAME TIME on the deployed host (`rowLanes`). Rows read one after the other until beta 2026-12-15 (E2E-1215b): a 17 s reads window gave two planned rows 6 s each at least, a row takes 6 to 9 s of GitHub
 * round trips (waiting on the network, not on the CPU), so a pass read two to four rows (`candidates 10, slots 2, attempted 2-4, deferred 6-8`), about three pull requests a minute, and a burst of 37 pull requests (each read five times
 * before its card) was queued for up to 48 minutes. Each lane reads its rows one after the other on its own share of the window, so a row has the time it had; the pass's window, its request cap per lane and the code host's
 * own limits (`RATE_THROTTLE_SHARE`, `RATE_RESERVE_SHARE`) are what bound it. A host that does not pass `rowLanes` reads one row at a time, as before.
 */
export const SWEEP_ROW_LANES = 3;
/** What every lane past the first adds to the sweep's request cap. Three lanes of two planned rows share 384: 64 a planned row (one lane's two rows had 128 each), the same as a row past the planned ones (`EXTRA_ROW_REQUESTS`). */
export const SWEEP_LANE_REQUESTS = 64;
/** The sweep's request cap for this many lanes (a cap, not a use: a warm row is about 17 requests and most of them answer 304, which GitHub does not count against its limit). */
export const sweepRequestCap = (lanes: number): number => SWEEP_MAX_REQUESTS + Math.max(0, lanes - 1) * SWEEP_LANE_REQUESTS;
/** How many rows one sweep picks its candidates from: the usual ten, and four for every lane (the planned rows of two per lane, and room for the rows that finish early). */
export const sweepMaxRows = (lanes: number): number => Math.max(SWEEP_MAX_ROWS, lanes * 4);
/**
 * While less than this share of GitHub's rate limit is left (and the window has not reset), the sweep reads one row at a time again, long before the reserve (`RATE_RESERVE_SHARE`) stops it altogether: more rows at once never
 * spend the quota people's own actions need. The mark is kept in the process, by company, so the next pass of a warm host starts one lane too.
 */
export const RATE_THROTTLE_SHARE = 0.25;
const rateThrottledUntil = new Map<string, number>();
/** Forgets the rate-limit mark (a test, or a host that starts again with a new installation token). */
export const forgetRateThrottle = (): void => { rateThrottledUntil.clear(); };
/**
 * The least time one row needs to read its pull request (changed files, feedback, checks and reviews are three phases of GitHub calls). A sweep reads only as many due rows as fit its reads window at this time each: more
 * rows only shrink every row's slice below what a read needs, and then every row spends its whole slice, times out and fails (beta 2026-12-08: five rows of 3.4 s each all failed, for days; rows with 6 s or more finished).
 * The rows left over wait for the next pass, the fewest failed attempts first and then the one tried longest ago.
 */
export const ROW_MIN_MS = 6_000;
/**
 * A pass whose planned rows finished early reads further rows, one at a time, while a whole `ROW_MIN_MS` of its reads window is left and the sweep still has this many of its requests: each such row reads on at most this
 * many (a warm row is about 17, a cold one about 35), so the pass's total stays `SWEEP_MAX_REQUESTS`. Beta 2026-12-14: a pass planned two rows, read them in 9 to 10 s of its 17 s window with about 35 of its 256 requests,
 * and left the rest unused while 10 rows were due; a quiet row behind the fresh ones then waited 35+ minutes.
 */
export const EXTRA_ROW_REQUESTS = 64;
/** The sweep's reads end this long before the pass deadline (a smaller share of a short pass), so its settle writes always fit. */
export const SETTLE_RESERVE_MS = 3_000;
export const SETTLE_RESERVE_SHARE = 0.15;
/** One row's time is split in phases that never take each other's time: verify takes this share of it, feedback takes `FEEDBACK_SHARE` of what is left, reconcile takes the rest. */
export const VERIFY_SHARE = 0.45;
/**
 * A row whose changed files are still owed (its last verify did not finish) reads them on an allowance of its own: this many requests (a tier read is the files, the head's facts about each document and instruction
 * file, and the head check twice: more than the half of a row's share a sweep of many rows leaves; they come on top of the row's own share) and this share of the row's time. The requests still count against the sweep's total, and the first rows of the pass
 * are the owed ones, so the total is whole when they read.
 */
export const VERIFY_OWED_REQUESTS = 64;
export const VERIFY_OWED_SHARE = 0.7;
/** The most owed rows a pass reads before the others (the rest of the pass is the fairness order's). */
export const VERIFY_OWED_FIRST_MAX = 1;
export const FEEDBACK_SHARE = 0.4;
/** The sweep owns the GitHub requests of a background pass only: it stops while less than this share of the rate limit (and never fewer than the minimum) is left, so a person's own action has requests to use. */
export const RATE_RESERVE_SHARE = 0.05;
export const RATE_RESERVE_MIN = 200;
/**
 * Rows of the recovery index one sweep reads before the fairness order picks `SWEEP_MAX_ROWS` of the owned due ones: every row of an install with up to this many open pull requests, so the best due row is picked from all of them,
 * wherever its key sorts. Ownership is one batch read of the tasks' small marks per page (`ownedByMark`), so a page costs two store operations and about 200 items of a pass's 1000. A larger index is read this many rows a pass,
 * from where the last pass stopped. (It read one page and stopped at 30 owned due rows: with more than a page of rows always due, the rows on the later pages were never candidates.)
 */
export const DUE_SCAN_MAX = 200;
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
/** A due row of the recovery index, as one sweep reads it. */
interface DueRow { taskId: string; attempts: number; quiet: number; nextAttemptAt: number; lastAttemptAt: number; lastHintAt: number; /** A webhook has woken the row (`lastHintKind`): its install delivers events, so polling is only the safety net. */ hookWoken: boolean; /** Why the last pass failed (`PassFailureClass`), while the row has not been read since: a pass that timed out is given the whole window next. */ lastFailure?: string; /** The last pass could not read the pull request's files from the code host: the change's tier is still owed. */ verifyOwed: boolean; /** The time the last read said the answer changes by itself (the end of the wait that settles "is there CI here"): the row is fresh once it has come. */ recheckAt?: number ; /** Since when nothing happened to the row: the later of its last change, its last wake and its creation (0: unknown). Old rows wait longer (`TRACKING_IDLE_TIERS`). */ idleSince: number }
/** `recheckAt`: the time the reconcile named for the answer to change by itself (the end of the "is there CI here" wait), kept apart from the result's `nextAt`, which an unfinished feedback read shortens to one poll. */
interface RowOutcome { result: MergeRecoveryResult; readState?: ReadState; recheckAt?: number }
/**
 * The failed attempts that count against a row in the order. A row whose last read was cut off by the pass's own allowance (`pass_allowance`: the claim `claimRow` writes before a read, left in place when the pass ran out)
 * did not fail on its own: the rows before it in the same pass spent the pass (beta 2026-12-13: 56 of 94 rows held that mark, among them every new pull request, and sorted behind 38 old quiet rows, so a new pull request was read
 * once and then not again for 30 to 75 minutes). Such a row keeps its count for its wait and for "read alone" (`sweepBatchSize`), but is ordered as a healthy row.
 */
const penaltyOf = (row: DueRow): number => (row.lastFailure === "pass_allowance" || spentRetry(row) ? 0 : row.attempts);
// A row cut off by the pass's allowance is also owed the prompt retry (`spentRetry`) for its first `SPENT_RETRIES_MAX` cut-offs: it is fresh and read in the pass after its wait, oldest due first.
/**
 * The failures that only say a share was used up, not that the pull request's read failed: the row's own share of a pass (its time, or its requests: the same classes `ROW_SPENT` names in the merge core), or the pass's
 * own store allowance, spent inside the row's read (`pass_allowance`: the claim `claimRow` wrote before the read, left in place). The last was missing (beta 2026-12-15, E2E 15c R1): a new pull request fresh at the end
 * of its "is there CI here" wait was cut off by the pass's allowance; the claim moved its last attempt past its recheck and its due time to a minute later, so it was neither fresh nor first of the overdue rows, and with
 * six fresh rows a pass and three to five read it waited 19 minutes for its next read (45 rows were cut off by the pass's allowance in 40 passes that half hour).
 */
const SPENT_FAILURES: ReadonlySet<string> = new Set(["budget_exhausted", "timeout", "pass_allowance"]);
/**
 * How many failed passes in a row a row whose share was spent is still owed a prompt retry for. A row that fails this way is not at fault, so it is read again at the pass after its failure wait, first (`isFresh`), and alone when its own share ran out or the pass's
 * allowance cut it off twice (`readsAlone`), not after every row due before it (beta 2026-12-15: three new pull requests whose first read ran out of time sat at "checking" for 25 to 47 minutes behind 60 rows that were due, three passes' reads a minute
 * for all of them). A row that keeps running out of time (its own size) is past this and goes back to the fairness order, so it cannot take a pass every wait.
 */
export const SPENT_RETRIES_MAX = 3;
/** Whether the row's last pass failed only because its share was spent, for the first `SPENT_RETRIES_MAX` times. */
const spentRetry = (row: DueRow): boolean => row.lastFailure !== undefined && SPENT_FAILURES.has(row.lastFailure) && row.attempts >= 1 && row.attempts <= SPENT_RETRIES_MAX;
/**
 * Fairness: the fewest failed attempts first (`penaltyOf`), then the rows that changed on their last read (`quiet` 0: a new pull request settling "is there CI here", a draft being taken out of draft) before the rows that have been quiet for
 * passes (a pull request that waits for a person to merge), then the longest since the last attempt (round robin), then the earliest due. Without the `quiet` step a row that had just changed went to the back of the round robin after
 * every read, and a no-CI pull request, which needs four or five reads in a row to reach "Ready to merge", waited a whole round (about five minutes with ten rows due) between each: 25 to 36 minutes in all (beta 2026-12-13). A quiet
 * row is not starved: the longest overdue row still goes first in one slot of each pass (`orderDue`).
 */
const dueOrder = (left: DueRow, right: DueRow): number => penaltyOf(left) - penaltyOf(right) || left.quiet - right.quiet || left.lastAttemptAt - right.lastAttemptAt || left.nextAttemptAt - right.nextAttemptAt || (left.taskId < right.taskId ? -1 : left.taskId > right.taskId ? 1 : 0);
/**
 * How long past its due time a row may wait before aging beats the attempts penalty. Healthy rows come due every poll, so a row that has waited more than a few polls unread is being starved by them (prod 2026-12-10: a new
 * pull request whose first pass timed out, attempts 1, sorted behind ten healthy rows that were due again every minute and was never read again).
 */
export const OVERDUE_FIRST_MS = 3 * TRACKING_POLL_MS;
/** The most fresh rows (`isFresh`) a pass puts before every other row. */
export const FRESH_FIRST_MAX = 2;
/** The most overdue rows (due for more than `OVERDUE_FIRST_MS`) a pass moves ahead of the fairness order, the longest overdue first, at most every other place (`orderDue`). */
export const OVERDUE_FIRST_MAX = 2;
/** Every this many polls a healthy overdue row gives its slot (the second of the pass) to a second fresh row, while two or more rows are fresh (`orderDue`). */
export const AGED_YIELD_EVERY = 2;
/**
 * A row with something new to read, not failing on its own: never read yet (a pull request just opened); woken after its last read (a webhook: CI finished, a push, a review; a person's Merge); or due at the time its last
 * read named (`recheckAt`: the end of the wait that settles "is there CI here"). A pass reads only two or three rows (`ROW_MIN_MS`) and an install has many more open pull requests that wait for a person (beta 2026-12-13: 89 due
 * rows), so these go first, ahead of the overdue slot too: a new pull request's "is there CI here" and a finished CI's "ready to merge" are read in the next pass, not after a round of rows where nothing happened. Each is fresh for
 * one read (the read moves `lastAttemptAt` past the event), and at most `FRESH_FIRST_MAX` go first a pass. A row that merely changed on its last read is not fresh: busy rows due every minute would then take every slot and starve
 * the overdue one (prod 2026-12-10).
 */
const recheckDue = (row: DueRow, at: number): boolean => row.recheckAt !== undefined && row.recheckAt > row.lastAttemptAt && row.recheckAt <= at;
const isFresh = (row: DueRow, at: number): boolean => penaltyOf(row) === 0 && (row.lastAttemptAt === 0 || row.lastHintAt > row.lastAttemptAt || recheckDue(row, at) || spentRetry(row));
/** The time a reconcile named for its answer to change by itself, as a row outcome's field. */
const namedRecheck = (reconciled: MergeRecoveryResult): { recheckAt?: number } => (reconciled.kind === "OBSERVED" && reconciled.nextAt !== undefined ? { recheckAt: reconciled.nextAt } : {});
/**
 * A row's outcome from its reconcile and what its other phases left. Feedback that did not finish asks for another look in one poll (`soonest`); it is not a failure of the pull request's tracking (no growing wait). A review of
 * Rovara's own test that waits for a later pass does too, and names its own recheck, so the row is fresh then (`isFresh`) and is read first, with the most of a pass's time: a row read last in every pass would never have the
 * time to start it.
 */
function rowOutcomeOf(reconciled: MergeRecoveryResult, read: { unverified: boolean; unfinished: boolean; reviewWaiting: boolean }, soonest: number): RowOutcome {
  const readState = read.unverified ? { readState: "github_read_incomplete" as const } : read.unfinished ? { readState: "feedback_incomplete" as const } : {};
  if (reconciled.kind !== "OBSERVED" || !(read.unfinished || read.reviewWaiting)) return { result: reconciled, ...namedRecheck(reconciled), ...readState };
  const soon = Math.min(soonest, reconciled.nextAt ?? Number.MAX_SAFE_INTEGER);
  return { result: { kind: "OBSERVED", nextAt: soon }, ...(read.reviewWaiting ? { recheckAt: soon } : namedRecheck(reconciled)), ...readState };
}
/** The end of a wait the reconcile named (`named`), kept on the row: never before the row's own next poll. Undefined when none was named or it has passed. */
const recheckOf = (named: number | undefined, at: number, pollMs: number): number | undefined => (named !== undefined && named > at ? Math.max(at + pollMs, named) : undefined);
/**
 * Since when a fresh row has had something new to read: the earliest of its wake (after its last read) and the end of its wait (`recheckAt`, once come), or, never read, the time it was made due. Fresh rows are read
 * in this order, first come first read (web 2026-12-14). They were ordered by the time of their LAST read, so a row whose "is there CI here" wait had ended went behind every row woken later whose last read was older (old
 * pull requests woken by CI events), and with one fresh row read a pass under load it waited until no row was fresh at all: 22 to 25 minutes on beta.
 */
const freshSince = (row: DueRow, at: number): number => {
  if (row.lastAttemptAt === 0) return row.nextAttemptAt;
  // A row whose share was spent keeps the place in line it had when its read was cut off (it was being read, so it was at the front): never behind the rows that became fresh during its failure wait. Ordered by the end
  // of that wait, a row cut off in every pass went behind each burst of new pull requests and the rows cut off after it, and was never read while more rows came fresh a pass than were read (beta 2026-12-15, E2E 15c R1).
  if (spentRetry(row)) return row.lastAttemptAt;
  const woken = row.lastHintAt > row.lastAttemptAt ? row.lastHintAt : at;
  return recheckDue(row, at) ? Math.min(woken, row.recheckAt!) : woken;
};
/**
 * The order a pass reads its rows in. First a row whose changed files were not read from the code host (its tier is owed: the description says "not tested" until it is read), at most `VERIFY_OWED_FIRST_MAX` of them, however
 * many failed attempts it has (beta 2026-12-08: a failed read sorted behind every row with fewer attempts and eight rows were deferred every pass, so it was never read again). Then the fresh rows (`isFresh`), at most
 * `FRESH_FIRST_MAX` of them, with the overdue rows between them: the rows that have waited longest past their due time, when that is more than `OVERDUE_FIRST_MS` and whatever their attempts, at most `OVERDUE_FIRST_MAX`,
 * the longest overdue first (aging beats the attempts penalty, so every row is read within a bounded wait). The rest follow in fairness order (the fewest failed attempts, then the longest since the last attempt), so the
 * owed, the fresh and the overdue rows cannot take the whole pass either. A sweep with several lanes (`SWEEP_ROW_LANES`) plans that many times the rows, so it puts that many times the fresh and the overdue rows first.
 */
const orderDue = (rows: readonly DueRow[], at: number, lanes = 1): DueRow[] => {
  const ordered = [...rows].sort(dueOrder);
  const owed = ordered.filter((row) => row.verifyOwed).slice(0, VERIFY_OWED_FIRST_MAX);
  const fresh = ordered.filter((row) => isFresh(row, at) && !owed.includes(row)).sort((left, right) => freshSince(left, at) - freshSince(right, at) || dueOrder(left, right)).slice(0, FRESH_FIRST_MAX * lanes);
  const first = [...owed, ...fresh];
  // The longest overdue of the others (the first in fairness order among equals), only those past the bound. One overdue row was not enough (beta 2026-12-14): a quiet row with no time named to look again waited behind
  // older overdue rows for 35+ minutes, so the overdue rows now take every other place of the pass, oldest due first.
  const aged = ordered.filter((row) => !first.includes(row) && at - row.nextAttemptAt > OVERDUE_FIRST_MS)
    .sort((left, right) => left.nextAttemptAt - right.nextAttemptAt).slice(0, OVERDUE_FIRST_MAX * lanes);
  // The first overdue row is SECOND (after one owed or fresh row), never behind all of them: rows woken after every read (a busy repository's CI events) or a feedback read that keeps asking for one more poll are fresh every
  // pass, so behind two fresh rows the overdue one would never be read (prod 2026-12-10). A failing overdue row keeps that place every pass. A healthy one (a pull request that waits for a person: a webhook wakes it when
  // anything happens) gives it to the second fresh row every other poll while two or more are fresh, so a burst of new pull requests and finished CI is read at two rows a pass, not one (web 2026-12-14).
  const lead = agedGoesSecond(aged[0], first.length, at) ? 1 : first.length;
  // The order without the other overdue rows' places: the first overdue row, then the others in fairness order (the other overdue rows among them, where that order puts them).
  const order = [...first.slice(0, lead), ...aged.slice(0, 1), ...first.slice(lead), ...ordered.filter((row) => !first.includes(row) && row !== aged[0])];
  // Each further overdue row is moved up to two places after the one before it, never later than its own place: the overdue rows take at most every other place, so the rows merely due are read too.
  let last = order.indexOf(aged[0]!);
  for (const row of aged.slice(1)) {
    const from = order.indexOf(row);
    const to = Math.min(from, last + 2);
    order.splice(from, 1);
    order.splice(to, 0, row);
    last = to;
  }
  return order;
};
/** Whether the overdue row takes the second place of the pass: always when it is failing or fewer than two rows go first; a healthy one gives it away every `AGED_YIELD_EVERY` polls. */
const agedGoesSecond = (aged: DueRow | undefined, firstCount: number, at: number): boolean =>
  aged !== undefined && (aged.attempts > 0 || firstCount < 2 || Math.floor(at / TRACKING_POLL_MS) % AGED_YIELD_EVERY !== 0);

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

/** The number a recovery row holds in `name`, or `fallback`. */
/**
 * How many due rows a sweep reads: one alone when the first (best) of them failed its last pass by running out of time or of its share of the requests, or ran out of the pass's allowance twice in a row (once can be the rows before it in the same pass; twice
 * is its own size), else as many as the reads window gives `rowMinMs` to (at least one).
 */
function sweepBatchSize(first: DueRow, left: number, rowMinMs: number): number {
  return readsAlone(first) ? 1 : Math.max(1, Math.floor(left / rowMinMs));
}
/** A row whose last pass ran out of time or requests (or of the pass's allowance twice) is read with the whole window: alone in a one-lane sweep, in a lane of its own with the window to itself in a sweep of several. */
const readsAlone = (row: DueRow): boolean => row.lastFailure === "timeout" || row.lastFailure === "budget_exhausted" || (row.lastFailure === "pass_allowance" && row.attempts >= 2);

type RowShare = { owedFirst: boolean; requests: number; rowRequests: number };
/** One row's bounded share of the sweep's requests, and whether it is the first row owing its changed files (it has the allowance of its own on top of its share; the others' shares are taken from what is left of the sweep's). */
function rowShareOf(batch: readonly DueRow[], row: DueRow, cap: number = SWEEP_MAX_REQUESTS, sharedBy: number = batch.length): { owedFirst: boolean; requests: number; rowRequests: number } {
  const owedFirst = batch[0]?.verifyOwed === true && row === batch[0];
  const requests = Math.floor((cap - (batch[0]?.verifyOwed === true ? VERIFY_OWED_REQUESTS : 0)) / sharedBy);
  return { owedFirst, requests, rowRequests: requests + (owedFirst ? VERIFY_OWED_REQUESTS : 0) };
}

const numberOf = (row: Record<string, unknown> | undefined, name: string, fallback = 0): number => typeof row?.[name] === "number" ? row[name] : fallback;

/**
 * Makes a tracking row due sooner (the service's `wake`), for a caller that has no service at hand: the hosted Merge button, right after a merge, so the next sweep records the merge in the task's workflow (MERGED,
 * with its milestone), and when the merge core asks for a branch to be brought up to date; and a webhook, which only nudges. Does nothing for a task with no tracking row. Best effort.
 *
 * A wake records WHEN it came (`lastHintAt`, never moved back), so a sweep that is reading the row right now cannot overwrite it. It only LOWERS `nextAttemptAt`, and a row that is failing (`attempts` above 0) is never made due
 * before its failure wait is over (its last attempt plus the failures times one gate, up to the heartbeat): a busy pull request's events cannot make a stalling read run every few seconds. A caller that acts for a person (a
 * Merge press) passes `bypassBackoff`.
 */
export async function wakeMergeTracking(store: Pick<TaskFlowDeps["store"], "get" | "update">, taskId: string, now: number, options: { pollMs?: number; bypassBackoff?: boolean } = {}): Promise<void> {
  const key = recoveryRowKey(taskId);
  try {
    const row = await store.get(key);
    if (row === undefined || row["kind"] !== "tracking") return;
    const attempts = numberOf(row, "attempts");
    const lastAttemptAt = numberOf(row, "lastAttemptAt", typeof row["updatedAt"] === "string" ? Date.parse(row["updatedAt"]) || 0 : 0);
    const failureWait = attempts > 0 && options.bypassBackoff !== true ? lastAttemptAt + Math.min((options.pollMs ?? TRACKING_POLL_MS) * attempts, TRACKING_FAILURE_MAX_MS) : 0;
    const nextAttemptAt = Math.min(numberOf(row, "nextAttemptAt", Number.MAX_SAFE_INTEGER), Math.max(now, failureWait));
    await store.update({ key, ops: [change.set("nextAttemptAt", nextAttemptAt), change.set("quiet", 0), change.set("lastHintAt", Math.max(numberOf(row, "lastHintAt"), now))], condition: when.and(when.present(), when.eq("kind", "tracking")) });
  } catch { /* best effort: the sweep finds the row on its own time */ }
}

/** A wake for a person's own action (the Merge press, a branch the press found behind): never delayed by a failing row's wait. Only background wakes (a webhook) respect it. */
export const wakeMergeTrackingForPerson = async (store: Pick<TaskFlowDeps["store"], "get" | "update">, taskId: string, now: number): Promise<void> => {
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
  /** Retained by a short-lived pass composer, per company; never stored or shared between companies. */
  scan?: { cursor: string | undefined; complete?: boolean };
  /** The store a deployed pass is built on, before the pass bounds it to its time: the tier reviews' call count and kept answers are written to it (see `runTierChecks`). Absent where the pass has no time bound. */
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
  /** Overrides `ROW_MIN_MS` (the least time a row is given). */
  rowMinMs?: number;
  /**
   * Whether a pass reads rows past the planned ones while time and requests are left (`EXTRA_ROW_REQUESTS`). On by default; false only where a test pins a pass's planned rows with a clock that does not move while a row
   * reads (every row would then look free and the pass would read every candidate).
   */
  extraRows?: boolean;
  /**
   * How many rows a sweep reads at the same time (`SWEEP_ROW_LANES` on the deployed host). Absent: one at a time, as before; a test that pins a pass's planned rows with a clock a row moves leaves it absent.
   */
  rowLanes?: number;
}

export interface MergeTrackingService {
  /** The dependencies of one tracking pass (the same a test may call `trackPullRequest` with). */
  readonly deps: TrackingReconcileDependencies;
  /** One sweep: the due tracking rows, at most `SWEEP_MAX_ROWS`, each reconciled once. Never throws; one sweep at a time. */
  /** `hasRoom(rows)`: whether the pass's store allowance (operations, items, bytes) still has room for that many whole rows (one when not said); a row past the planned ones starts only while it has (`EXTRA_ROW_REQUESTS`), and with several lanes a row after the first only while it has room for it and every row still reading. */
  sweep(options?: { budgetMs: number; hasRoom?: (rows?: number) => boolean }): Promise<{ attempted: number }>;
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
   * The store a row's own bookkeeping is written to: its claim, its settle, the mark that its tier checks are owed, and the head's merge standing and Check record (Batch A L1). These are a few small writes per row, made AFTER
   * the row's read, and the pass's bounded store refused them once the read had used the pass's allowance (beta 1214, X7; beta 1215d NC2: the Check record). The store the pass is built on (`paidStore`), where there is one.
   */
  const bookStore = options.paidStore ?? store;
  const rowMinMs = options.rowMinMs ?? ROW_MIN_MS;

  // D1-2 (ruling g): a task with no core mark is the retired old workflow's: it reads as absent here, so the sweep, the observation and the hooks never touch its row.
  // `loadTask` is the row's one read of the record (`row-task-read.ts`: read once per row, passed down; a write by the row drops it). A decision that must be fresh asks `loadTaskFresh`.
  const loadTask = (taskId: string) => coreTaskOf(flow, companyId, taskId, readTask);
  /** The task read from the store, never the row's earlier read: at the pick (the row's own read), and before "ready" is said or a READY merge standing is stored. */
  const loadTaskFresh = (taskId: string) => coreTaskOf(flow, companyId, taskId, readTaskFresh);

  const givenResolver = options.repository ?? createRepositoryResolver(flow, registry);
  const resolver: RepositoryResolver = (project, revision, repositoryId, orgId) => {
    if (orgId !== companyId) return Promise.resolve(undefined);
    return givenResolver(project, revision, repositoryId, companyId);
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
    bookStore,
    ...(options.summaryCheck === undefined ? {} : { summaryCheck: summaryCheckOf(options.summaryCheck, verdictSource) }),
    ...(options.humanEdit === undefined ? {} : { humanEdit: options.humanEdit }),
    log: (event, fields) => log({ component: "merge_tracking", event, ...fields }),
  };

  // The merge observation: what a webhook would have told. A pull request the host says merged (or closed) is recorded in the workflow with the milestone and the state it leaves, in one commit, only when the head
  // the host shows is the head Rovara recorded; any other head is not the reviewed code, and is left for the owner to see on the pull request.
  const recordContext: MergeRecordContext = { flow, milestones, timeline, companyId, log };
  const observeMerge = async (taskId: string, budget: ReadBudget): Promise<MergeRecoveryResult> => {
    const task = await loadTask(taskId);
    if (task === undefined) return { kind: "MISSING" };
    const workflow = task.workflow;
    if (task.closedAt !== undefined || task.releasedAt !== undefined || workflow === undefined || workflow.stage === "MERGED" || workflow.stage === "CLOSED") return { kind: "TERMINAL", release: "confirmed" };
    for (const pullRequest of workflow.pullRequests ?? []) {
      if (pullRequest.state === "MERGED") continue;
      const home = await resolver(task.project, task.startingRevision, pullRequest.repositoryId, companyId);
      if (home === undefined || home.codeHost.mergeObservation === undefined) continue;
      const ref = changeRequestRef(home.url, pullRequest.number);
      const details = await home.codeHost.mergeObservation(ref, { orgId: companyId }, budget);
      const state = details.state === "merged" ? "MERGED" as const : details.state === "closed" ? "CLOSED" as const : "OPEN" as const;
      // Only a change the workflow does not know: a merge, a close, or a closed pull request opened again. An open pull request the workflow has as open (or does not know yet) is left as it is, so a fix
      // being coded or pushed is never moved back to waiting by a read.
      if (state === "OPEN" && pullRequest.state !== "CLOSED") continue;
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
  let sweeping: Promise<{ attempted: number }> | undefined;
  /** When the running sweep's pass ends (ms since the epoch): a review of Rovara's own test is not started too close to it (`TEST_REVIEW_START_MIN_MS`). */
  let passEndsAt: number | undefined;
  const scan = options.scan ?? { cursor: undefined as string | undefined, complete: false };
  /** A due row as the sweep reads it from the recovery index (fields of the row only; its task's ownership is checked before it is counted). */
  const dueRowOf = (row: Record<string, unknown>): DueRow | undefined => {
    if (row["kind"] !== "tracking" || typeof row["taskId"] !== "string" || typeof row["nextAttemptAt"] !== "number" || row["nextAttemptAt"] > now()) return undefined;
    return { taskId: row["taskId"], attempts: numberOf(row, "attempts"), quiet: numberOf(row, "quiet"), nextAttemptAt: row["nextAttemptAt"], lastAttemptAt: numberOf(row, "lastAttemptAt"), lastHintAt: numberOf(row, "lastHintAt"), hookWoken: typeof row["lastHintKind"] === "string", ...(typeof row["lastFailure"] === "string" ? { lastFailure: row["lastFailure"] } : {}), verifyOwed: row["readState"] === "github_read_incomplete", ...(typeof row["recheckAt"] === "number" ? { recheckAt: row["recheckAt"] } : {}),
      idleSince: Math.max(numberOf(row, "changedAt"), numberOf(row, "lastHintAt"), typeof row["createdAt"] === "string" ? Date.parse(row["createdAt"]) || 0 : 0) };
  };
  /**
   * The candidates this company owns, by the core's mark on each task: a small item that names the company (`coreTaskMarkItem`), read for the whole page in ONE batch. Never the task's own record for this: on beta (2026-12-13) a
   * task record is 30 to 50 KB, and reading one per candidate spent most of a pass's 4 MiB allowance before any pull request was read, so a pass read one row and often ran out inside it. A task with no mark is the retired
   * workflow's and is never touched (D1-2). A mark that names no company (no release writes one) is decided by the task record.
   */
  const ownedByMark = async (candidates: readonly DueRow[]): Promise<DueRow[]> => {
    if (candidates.length === 0) return [];
    const marks = await store.getMany(candidates.map((row) => coreTaskMarkKey(row.taskId)));
    const owned: DueRow[] = [];
    for (const [index, row] of candidates.entries()) {
      const mark = marks[index];
      if (mark === undefined) continue;
      if (typeof mark["orgId"] === "string" ? mark["orgId"] === companyId : await loadTask(row.taskId) !== undefined) owned.push(row);
    }
    return owned;
  };

  /**
   * The due rows of this pass: the owned due rows of the index (up to `DUE_SCAN_MAX` rows read, from where the last pass stopped), in the order `orderDue` gives, and of those the first `SWEEP_MAX_ROWS`. A pull request that keeps
   * failing waits behind every healthy one until it is overdue (`OVERDUE_FIRST_MS`), and a lower key never decides who is read.
   */
  const dueRows = async (deadline: number, lanes: number): Promise<DueRow[]> => {
    const due: DueRow[] = [];
    const seen = new Set<string>();
    let read = 0;
    // A pass that started part-way (where the last one stopped) and reached the end of the index goes on from its start with what is left of its reads: with more rows than one pass reads, a pass that stopped at the
    // end read only the last few rows and every row was a candidate only every other pass (beta 2026-12-14: 200+ open rows).
    let wrapped = scan.cursor === undefined;
    for (;;) {
      if (now() >= deadline || read >= DUE_SCAN_MAX) break;
      const limit = Math.min(100, DUE_SCAN_MAX - read);
      const page = await store.query({ pk: "WORKFLOW_MERGE_RECOVERY", sk: { op: "beginsWith", prefix: "TASK#" }, limit, ...(scan.cursor === undefined ? {} : { cursor: scan.cursor }) });
      // The rows the page READ, not the ones it returned: the hosted index is shared by every company and its store hands back this company's rows only, so counting those let a company with few rows read the whole index
      // in one pass (each page about 200 items of the pass's 1000) and run the pass out before any pull request was read.
      // The last page of the index read only what it returned (a wrapped pass goes on with the rest of its reads).
      read += page.cursor === undefined ? Math.min(limit, page.items.length) : limit;
      // Shared recovery index: establish ownership BEFORE reading tracking state, calling a host, or settling/deleting a row (the pass checks the task record itself before it reads a row: `loadTask`).
      const candidates = page.items.flatMap((row) => { const candidate = dueRowOf(row); return candidate === undefined || seen.has(candidate.taskId) ? [] : [candidate]; });
      for (const candidate of candidates) seen.add(candidate.taskId);
      due.push(...await ownedByMark(candidates));
      scan.cursor = page.cursor;
      if (scan.cursor !== undefined) continue;
      if (wrapped) break;
      wrapped = true;
    }
    scan.complete = scan.cursor === undefined && due.length < sweepMaxRows(lanes) && now() < deadline;
    return orderDue(due, now(), lanes).slice(0, sweepMaxRows(lanes));
  };

  /** One write to a row of the recovery index: true when it applied, false when its condition failed, undefined when it threw (logged, never swallowed). */
  const writeRow = async (taskId: string, ops: UpdateOp[], condition: Condition): Promise<boolean | undefined> => {
    try {
      return (await bookStore.update({ key: recoveryRowKey(taskId), ops, condition })).applied;
    } catch (error) {
      log({ component: "merge_tracking", event: "sweep.settle_failed", taskId, error: error instanceof Error ? error.name : "unknown" });
      return undefined;
    }
  };

  /** What a finished row writes back: the wait for the next pass and the row's read state. Every outcome moves `lastAttemptAt`; a failed pass advances `attempts`. */
  const settleFields = (row: DueRow, result: Exclude<MergeRecoveryResult, { kind: "TERMINAL" | "MISSING" }>, changed: boolean, at: number, named?: number): Record<string, number | string> => {
    if (result.kind === "OBSERVED") {
      // Quiet rows wait longer (60 s, doubling to the cap); anything that changed, or a hint of the pass that says when the answer will, starts again.
      const quiet = changed ? 0 : row.quiet + 1;
      // A row nothing has happened to for a day or more waits an hour or more (`TRACKING_IDLE_TIERS`), whatever its quiet count.
      const wait = waitAfterQuiet(Math.min(quietCapOf(row, quietMaxMs, safetyNetMs), pollMs * 2 ** Math.min(quiet, 10)), changed ? 0 : idleWaitMs(at - row.idleSince), row.idleSince);
      const hinted = result.nextAt === undefined ? at + wait : Math.min(at + wait, Math.max(at + pollMs, result.nextAt));
      // The read named when the answer changes by itself, and that time is kept, so the row is read first then (`isFresh`). Kept too when it is later than the row's own next poll (web 2026-12-14): a new pull request's first read
      // CHANGES the row (quiet 0, due again in one poll), and its "is there CI here" wait (five minutes) was dropped, so at the end of the wait the row was not fresh and, with fresh rows in every pass, was not read for 22 minutes.
      const recheckAt = recheckOf(named, at, pollMs) ?? (result.nextAt !== undefined && hinted < at + wait ? hinted : undefined);
      return { nextAttemptAt: hinted, attempts: 0, quiet, updatedAt: new Date(at).toISOString(), lastObservedAt: at, lastAttemptAt: at, ...(changed ? { changedAt: at } : {}), ...(recheckAt === undefined ? {} : { recheckAt }) };
    }
    const attempts = row.attempts + 1;
    return { nextAttemptAt: Math.max(result.retryAt, at + Math.min(pollMs * attempts, TRACKING_FAILURE_MAX_MS)), attempts, updatedAt: new Date(at).toISOString(), lastAttemptAt: at };
  };

  /**
   * Notes on the row, before its read, that this attempt happened and has not finished: one more failed attempt, the wait a failure gets, and `pass_allowance` as the reason (so a row left like this is read alone next time, as
   * a row that timed out is). A finished read writes its own answer over it (`settle`). Best effort: a store that refuses the write (the pass is spent) leaves the row as it was, and says so (a row that can never be claimed is never silent).
   */
  const claimRow = async (row: DueRow, at: number): Promise<void> => {
    const attempts = row.attempts + 1;
    try {
      await bookStore.update({ key: recoveryRowKey(row.taskId), ops: [change.set("lastAttemptAt", at), change.set("attempts", attempts), change.set("nextAttemptAt", at + Math.min(pollMs * attempts, TRACKING_FAILURE_MAX_MS)), change.set("lastFailure", "pass_allowance")], condition: when.present() });
    } catch (error) {
      log({ component: "merge_tracking", event: "sweep.claim_failed", taskId: row.taskId, attempts, error: error instanceof Error ? error.name : "unknown" });
    }
  };

  const settle = async (row: DueRow, result: MergeRecoveryResult, changed: boolean, readState?: ReadState, timing?: { ms: number; sliceMs: number }, recheckAt?: number): Promise<void> => {
    const key = recoveryRowKey(row.taskId);
    if (result.kind === "TERMINAL" || result.kind === "MISSING") {
      // The task is over (merged, closed, gone): no more passes. The row goes; the task's history stays on the task.
      try { await bookStore.delete({ key, condition: when.present() }); } catch (error) { log({ component: "merge_tracking", event: "sweep.settle_failed", taskId: row.taskId, error: error instanceof Error ? error.name : "unknown" }); }
      return;
    }
    const at = now();
    // A failed pass says so, in fixed words: its class (never the error's own text), how many passes in a row have failed, and what time it had against what it used. `attempts` on the row says how many; this says why.
    if (result.kind === "RETRY") log({ component: "merge_tracking", event: "sweep.pass_failed", taskId: row.taskId, reason: result.reason ?? "unknown", scope: result.scope, attempts: row.attempts + 1, ...(readState === undefined ? {} : { readState }), ...(timing === undefined ? {} : timing) });
    if (result.kind === "RETRY" && result.scope === "github-global") { cooldownUntil = Math.max(cooldownUntil ?? 0, result.retryAt); await remember(cooldownUntil); }
    const fields = settleFields(row, result, changed, at, recheckAt);
    const ops = (values: Record<string, number | string>): UpdateOp[] => [...Object.entries(values).map(([name, value]) => change.set(name, value)), ...("recheckAt" in values ? [] : [change.remove("recheckAt")]), ...(readState === undefined ? [change.remove("readState")] : [change.set("readState", readState)]), ...(result.kind === "RETRY" && result.reason !== undefined ? [change.set("lastFailure", result.reason)] : [change.remove("lastFailure")])];
    // A hint (a wake) that came after the pass chose this row is merged, never overwritten: the write applies only while the row's `lastHintAt` is the one the pass saw.
    const applied = await writeRow(row.taskId, ops(fields), when.and(when.present(), when.or(when.notExists("lastHintAt"), when.lte("lastHintAt", row.lastHintAt))));
    if (applied !== false) return;
    // Hinted during the pass: keep the hint's due time (a pass that saw no change is due again now; a failing one keeps its wait), and the failure facts.
    await writeRow(row.taskId, ops(result.kind === "OBSERVED" ? { ...fields, nextAttemptAt: at, quiet: 0 } : fields), when.present());
  };

  /**
   * The tasks the sweep found owing the lighter flow's checks are kept as rows (`TIER_CHECKS_DUE`), so a host that only sweeps (or a short-lived one) still runs the tier pass later. The pass takes them oldest
   * run first (round robin), each with its own allowance and a share of the pass's time; a row goes only once its task was checked (or owes nothing), never before a code host's pause is honoured.
   */
  const tierDueKey = (taskId: string) => ({ pk: companyScoped(companyId, "TIER_CHECKS_DUE"), sk: `TASK#${taskId}` });
  const markTierDue = async (taskId: string): Promise<void> => {
    await bookStore.put({ item: { ...tierDueKey(taskId), entityType: "TIER_CHECKS_DUE", companyId, taskId, lastRunAt: 0, dueAt: now() }, condition: when.absent() }).catch(() => undefined);
    // A host that sweeps but never runs the tier pass (`tierChecks`) leaves every lighter-flow task held: say so loudly, once per task and hour.
    const row = await bookStore.get(tierDueKey(taskId)).catch(() => undefined);
    const dueAt = typeof row?.["dueAt"] === "number" ? row["dueAt"] : now();
    const lastRunAt = typeof row?.["lastRunAt"] === "number" ? row["lastRunAt"] : 0;
    if (now() - Math.max(dueAt, lastRunAt) > TIER_STALL_MS && (stallLogged.get(taskId) ?? 0) + 3_600_000 < now()) {
      stallLogged.set(taskId, now());
      console.error(JSON.stringify({ component: "merge_tracking", event: "tier_checks.not_running", level: "error", taskId, waitingMs: now() - Math.max(dueAt, lastRunAt), words: "No tier pass has run for this task: its pull request stays held. Call MergeTrackingService.tierChecks() on a schedule." }));
    }
  };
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
    unverified && result.kind === "OBSERVED" ? { kind: "RETRY", retryAt: now() + pollMs, scope: "task" } : result;

  /** The rate limit as the sweep's requests saw it: the latest time GitHub's window resets, once less than the reserve was left. */
  const rateWatch = { resetAt: undefined as number | undefined };
  const onRateLimit = (state: { remaining: number; limit: number; resetAt: number }): void => {
    if (state.remaining < Math.max(RATE_RESERVE_MIN, Math.ceil(state.limit * RATE_RESERVE_SHARE)) && state.resetAt > now()) rateWatch.resetAt = Math.max(rateWatch.resetAt ?? 0, state.resetAt);
    // Well before the reserve: a quarter of the limit left is the sweep's cue to read one row at a time until the window resets.
    if (state.remaining < Math.ceil(state.limit * RATE_THROTTLE_SHARE) && state.resetAt > now()) rateThrottledUntil.set(companyId, Math.max(rateThrottledUntil.get(companyId) ?? 0, state.resetAt));
  };
  /** The rows a sweep may read at once: the host's lanes, one while the rate limit is low. */
  const lanesNow = (): number => Math.max(1, Math.floor(options.rowLanes ?? 1)) > 1 && (rateThrottledUntil.get(companyId) ?? 0) > now() ? 1 : Math.max(1, Math.floor(options.rowLanes ?? 1));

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
    const verifyBudget = rowBudget(taskBudget, verifyOwed ? VERIFY_OWED_REQUESTS : Math.floor(requests / 2));
    // A review of Rovara's own test writes to the store the pass is built on (a paid answer is kept) and is not started too close to the pass's end; one that waits for a later pass has the row read again in one poll, first.
    let reviewWaiting = false;
    const pass = { paidStore: options.paidStore, endsAt: passEndsAt, onReviewWaiting: () => { reviewWaiting = true; } };
    const verified = task === undefined ? undefined : await inPhase(verifyBudget, rowEnd, verifyOwed ? VERIFY_OWED_SHARE : VERIFY_SHARE, (budget) => verifyPublishedChanges(flow, task, budget.beforeRequest, pass), rowReads);
    const unverified = verified === "unavailable";
    // A task whose planning steps were skipped owes the lighter flow's checks on its current head. They take model calls, so they run in a pass of their own with an allowance of their own (`tierChecks`), never inside this sweep.
    // A task that ran its whole plan owes the same pass once its change grew (the verify phase above is what records the growth, so the task is read again): the higher level's code and security reviews on the current head.
    // Only when it is due: the task is read again only when the verify phase wrote (it is what records growth), and a grown task is scheduled only while the reviews are still owed or can run again.
    const checked = task === undefined ? undefined : verified === "verified" ? await readTask(flow, taskId).catch(() => task) : task;
    if (checked?.workflow !== undefined && (skippedPlanning(checked.workflow.flow) || await growthReviewsDue(checked))) await markTierDue(taskId);
    const unfinished = await inPhase(taskBudget, rowEnd, FEEDBACK_SHARE, (budget) => feedbackUnfinished(taskId, budget, lastHintAt), rowReads);
    const reconciled = verificationResult(unverified, await inPhase(taskBudget, rowEnd, 1, (budget) => reconcileTrackingTask(deps, taskId, budget), rowReads));
    return rowOutcomeOf(reconciled, { unverified, unfinished, reviewWaiting }, now() + pollMs);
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

  /** A row whose task is over: a few requests and seconds (the observation ends the row; a Check still open is finished as neutral), no slot. True when the code host asked the sweep to stop. */
  const settleFinished = async (row: DueRow, budget: ReadBudget): Promise<boolean> => {
    const startedAt = now();
    const outcome = await attemptRow(row, rowBudget(budget, FINISHED_ROW_REQUESTS), FINISHED_ROW_REQUESTS, startedAt + FINISHED_ROW_MS);
    await settle(row, outcome.result, false, outcome.readState, { ms: now() - startedAt, sliceMs: FINISHED_ROW_MS }, outcome.recheckAt);
    return outcome.result.kind === "RETRY" && outcome.result.scope === "github-global";
  };

  /** One row that takes a slot: claimed, read on its share of the requests and the time left, settled. True when the sweep must stop here (the pass's allowance is spent, the code host said "slow down", or the rate reserve was used). */
  const readRow = async (row: DueRow, pass: { slots: number; attempted: number; readsEnd: number; budget: ReadBudget; lanes: number; share: RowShare }): Promise<boolean> => {
    await claimRow(row, now());
    const versionBefore = await trackingVersions(row.taskId);
    const { owedFirst, requests, rowRequests } = pass.share;
    // A row owns an equal share of the time left (a row that stalls cannot take the time of the rows after it). Several lanes: a row that must read alone has the lane (and the window) to itself.
    const alone = pass.lanes > 1 && readsAlone(row);
    const startedAt = now();
    const rowEnd = alone ? pass.readsEnd : startedAt + Math.floor((pass.readsEnd - startedAt) / Math.max(1, pass.slots - pass.attempted + 1));
    const outcome = await attemptRow(row, rowBudget(pass.budget, rowRequests), requests, rowEnd, owedFirst);
    // The pass's own allowance is spent: nothing more can be read or written in it (the claim above is what keeps this row from being first again). Say so once and leave the rest to the next pass.
    if (outcome.result.kind === "RETRY" && outcome.result.reason === "pass_allowance") {
      log({ component: "merge_tracking", event: "sweep.allowance_spent", taskId: row.taskId, attempts: row.attempts + 1, ms: now() - startedAt, sliceMs: rowEnd - startedAt });
      scan.complete = false;
      return true;
    }
    // Did the pass change anything? Its tracking item's version moves whenever it wrote.
    const changed = await trackingVersions(row.taskId) !== versionBefore;
    await settle(row, outcome.result, changed, outcome.readState, { ms: now() - startedAt, sliceMs: rowEnd - startedAt }, outcome.recheckAt);
    await tellChanged(row.taskId, changed, pass.readsEnd);
    if (outcome.result.kind === "RETRY" && outcome.result.scope === "github-global") return true;
    if (await pauseForRateReserve()) { scan.complete = false; return true; }
    return false;
  };

  /** Whether the pass reads no further row: it settled its most finished rows, or read its planned rows and one more does not fit (`extraRowFits`). */
  const passIsFull = (pass: { attempted: number; slots: number; finished: number; readsEnd: number; used: number; requestCap: number; hasRoom: (() => boolean) | undefined }): boolean =>
    pass.finished >= FINISHED_ROWS_PER_PASS || (pass.attempted >= pass.slots && !extraRowFits(pass.readsEnd, pass.used, pass.requestCap, pass.hasRoom));
  /** Whether one more row fits past the planned ones: a whole row's minimum time left of the reads window, `EXTRA_ROW_REQUESTS` left of the sweep's requests, and room in the pass's store allowance. */
  const extraRowFits = (readsEnd: number, used: number, requestCap: number, hasRoom: (() => boolean) | undefined): boolean =>
    options.extraRows !== false && readsEnd - now() >= Math.max(rowMinMs, 1) && requestCap - used >= EXTRA_ROW_REQUESTS && hasRoom?.() !== false;

  /**
   * A row after the first starts only while a whole row's minimum time is left: a row that began on what an overrun left (beta 2026-12-15: 1.3 s after the row before it took 15 s of its 8 s slice) could only time out, and then
   * counted as a failed attempt. It stays due, unclaimed, and is read first in the next pass.
   */
  const tooLateForAnotherRow = (attempted: number, readsEnd: number): boolean => attempted > 0 && readsEnd - now() < rowMinMs;

  const runSweep = async (budgetMs: number, hasRoom?: (rows?: number) => boolean): Promise<{ attempted: number }> => {
    if (!Number.isFinite(budgetMs) || budgetMs <= 0) return { attempted: 0 };
    const total = Math.min(budgetMs, SWEEP_MAX_MS);
    const deadline = now() + total;
    passEndsAt = deadline;
    scan.complete = false;
    await readCooldown();
    if (cooldownUntil !== undefined && now() < cooldownUntil) return { attempted: 0 };
    if (cooldownUntil !== undefined) await remember(undefined);
    cooldownUntil = undefined;
    rateWatch.resetAt = undefined;
    // The rows this sweep reads at once (one while the rate limit is low, or on a host that gives no lanes).
    const lanes = lanesNow();
    let rows: DueRow[];
    let passAt = now();
    try {
      rows = await dueRows(deadline, lanes);
      passAt = now();
    } catch (error) {
      log({ component: "merge_tracking", event: "sweep.read_failed", error: error instanceof Error ? error.name : "unknown" });
      return { attempted: 0 };
    }
    if (rows.length === 0) return { attempted: 0 };
    // Reads end before the pass does: the settle writes (the row's attempts, wait and read state) always have time.
    const readsEnd = deadline - Math.min(SETTLE_RESERVE_MS, Math.floor(total * SETTLE_RESERVE_SHARE));
    const left = readsEnd - now();
    if (left <= 0) return { attempted: 0 };
    const requestCap = sweepRequestCap(lanes);
    const { budget: passBudget, stop } = createReadBudget(now, { requests: requestCap, ms: left });
    // The requests the pass has made so far: a row beyond the planned ones starts only while enough are left for it (`EXTRA_ROW_REQUESTS`).
    let used = 0;
    const budget: ReadBudget = { signal: passBudget.signal, beforeRequest: () => { passBudget.beforeRequest(); used += 1; } };
    // Only as many rows as the reads window gives their minimum time to (at least one): the rest are due again at the next pass, in the same fairness order.
    // A row whose last pass timed out is the best of those due only when no healthy row is due (the order puts failing rows behind them): it is read alone with the whole window. Shared with a second row it had half of it, and a row that
    // needs more than half (about thirty requests of 250 ms each on beta 2026-12-09) timed out at its slice's end again and again. Rows that fail at once (no pull request, a refusal) keep the shared window: they cost no time.
    // Several lanes: each reads its rows one after the other, so the planned rows are what the window gives every lane (a row that must read alone has a lane and the window to itself: `readRow`).
    const perLane = Math.max(1, Math.floor(left / rowMinMs));
    const slots = Math.min(rows.length, lanes === 1 ? sweepBatchSize(rows[0]!, left, rowMinMs) : lanes * perLane);
    // The rows the pass plans to read, for their shares of the requests (`rowShareOf`).
    const batch = rows.slice(0, slots);
    let attempted = 0;
    let reached = 0;
    let finished = 0;
    let next = 0;
    // A lane stops the whole pass (the code host said "slow down", the pass's allowance or the rate reserve is spent).
    let halted = false;
    // Picking the next row is one step at a time (a row's task is read, and the counts move, before another lane picks): the planned rows are never more than planned.
    let picking: Promise<unknown> = Promise.resolve();
    // Several lanes: the rows being read right now, and the requests their shares hold that they have not made yet (`held`). A row past the first starts only while the store allowance has room for every row in flight AND it
    // (`hasRoom(rows)`: room for one row was not room for three reading at once), and its share is never more than the requests no other row holds, so one lane's row never runs the pass's cap out under another lane's read
    // (the cap aborts the pass's signal, and with it every lane's read: a row that must read alone has a lane's share, more than a planned row's, so the shares alone could add up to more than the cap).
    let inFlight = 0;
    let held = 0;
    const free = (): number => requestCap - used - held;
    /** The row's share of the requests: what `rowShareOf` gives (a row past the planned ones `EXTRA_ROW_REQUESTS`), with several lanes never more than is free. Held until the row ends (`holding`). */
    const shareOf = (row: DueRow, extra: boolean): RowShare => {
      const alone = lanes > 1 && readsAlone(row);
      const share = extra ? { owedFirst: false, requests: EXTRA_ROW_REQUESTS, rowRequests: EXTRA_ROW_REQUESTS } : rowShareOf(batch, row, requestCap, alone ? lanes : batch.length);
      if (lanes === 1) return share;
      const rowRequests = Math.max(0, Math.min(share.rowRequests, free()));
      return { owedFirst: share.owedFirst, requests: Math.min(share.requests, rowRequests), rowRequests };
    };
    /** A row's requests counted against what it holds: each request it makes is no longer held, and what it did not make is freed when it ends. */
    const holding = (granted: number): { budget: ReadBudget; release: () => void } => {
      held += granted;
      let made = 0;
      const own = rowBudget(budget, granted);
      return {
        budget: { signal: own.signal, beforeRequest: () => { own.beforeRequest(); made += 1; held -= 1; } },
        release: () => { held -= granted - made; made = granted; },
      };
    };
    type Pick = { kind: "stop" } | { kind: "finished"; row: DueRow; hold: ReturnType<typeof holding> } | { kind: "read"; row: DueRow; laneAttempted: number; share: RowShare; hold: ReturnType<typeof holding> };
    /** Whether this lane may take another row now. */
    const mayPick = (lane: number): boolean => {
      // The rate limit ran low while the lanes were reading: every lane but the first reads no further row.
      if (lane > 0 && (rateThrottledUntil.get(companyId) ?? 0) > now()) return false;
      // A row whose task is over (closed, merged: it costs the code host next to nothing) is settled at once and takes no slot, so it never waits behind the rows that can be read.
      // Past the planned rows, one more only while a whole row's minimum time and its requests are left (`EXTRA_ROW_REQUESTS`): the time and requests a pass's quick rows did not use go to the rows that wait.
      if (halted || next >= rows.length || passIsFull({ attempted, slots, finished, readsEnd, used, requestCap, hasRoom })) return false;
      // A code host that said "slow down" in this sweep pauses the rest of it.
      if (cooldownUntil !== undefined || budget.signal.aborted || now() >= readsEnd || tooLateForAnotherRow(attempted, readsEnd)) return false;
      // Several rows at once spend the pass's store allowance (and its requests) several times as fast: a row after the first starts only while there is room for it and every row still reading.
      return !(lanes > 1 && attempted > 0 && (hasRoom?.(inFlight + 1) === false || free() < EXTRA_ROW_REQUESTS));
    };
    const pickNext = (lane: number, laneAttempted: number): Promise<Pick> => {
      const work = async (): Promise<Pick> => {
        for (;;) {
          if (!mayPick(lane)) return { kind: "stop" };
          const row = rows[next]!;
          next += 1;
          // A row whose task is gone, or is not this company's, takes no slot: the next row in the order takes it (it never stands in front of the rows that can be read).
          // The row's ONE read of its task record: from the store, and every phase of the row reads it from here on (`inRowRead`).
          const task = await loadTaskFresh(row.taskId);
          if (task === undefined) { reached += 1; continue; }
          if (taskIsOver(task)) { reached += 1; finished += 1; inFlight += 1; return { kind: "finished", row, hold: holding(lanes === 1 ? FINISHED_ROW_REQUESTS : Math.max(0, Math.min(FINISHED_ROW_REQUESTS, free()))) }; }
          reached += 1;
          attempted += 1;
          inFlight += 1;
          const share = shareOf(row, attempted > slots);
          return { kind: "read", row, laneAttempted: laneAttempted + 1, share, hold: holding(share.rowRequests) };
        }
      };
      const run = picking.then(work, work);
      picking = run.catch(() => undefined);
      return run;
    };
    /** One row of a lane: picked, then read or settled, inside its own read of the task record (`inRowRead`: read once at the pick, passed down to every phase). Answers whether the lane goes on. */
    const laneRow = async (lane: number, laneAttempted: number): Promise<{ go: boolean; laneAttempted: number }> => {
      const picked = await pickNext(lane, laneAttempted);
      if (picked.kind === "stop") return { go: false, laneAttempted };
      let stopped: boolean;
      let next = laneAttempted;
      try {
        if (picked.kind === "finished") stopped = await settleFinished(picked.row, picked.hold.budget);
        else {
          next = picked.laneAttempted;
          // The lane's own count of its rows is what its time is shared by (with one lane it is the pass's).
          stopped = await readRow(picked.row, { slots: lanes === 1 ? slots : perLane, attempted: lanes === 1 ? attempted : next, readsEnd, budget: picked.hold.budget, lanes, share: picked.share });
        }
      } finally { inFlight -= 1; picked.hold.release(); }
      if (stopped) halted = true;
      return { go: !stopped, laneAttempted: next };
    };
    const readLane = async (lane: number): Promise<void> => {
      let laneAttempted = 0;
      for (;;) {
        const { value, cost } = await inRowRead(() => laneRow(lane, laneAttempted));
        if (cost.storeReads + cost.keptReads > 0) log({ component: "merge_tracking", event: "sweep.row_reads", ...cost });
        laneAttempted = value.laneAttempted;
        if (!value.go) return;
      }
    };
    try {
      // `allSettled`: a lane that throws never leaves the others reading after the sweep has ended.
      const lanesRun = await Promise.allSettled(Array.from({ length: Math.min(lanes, rows.length) }, (_, lane) => readLane(lane)));
      const failed = lanesRun.find((lane): lane is PromiseRejectedResult => lane.status === "rejected");
      if (failed !== undefined) throw failed.reason;
    } finally {
      stop();
    }
    if (reached < rows.length) { scan.complete = false; log({ component: "merge_tracking", event: "sweep.rows_deferred", deferred: rows.length - reached }); }
    // What the pass had and what it read, in counts only: a pass that reads one row of ten (beta 2026-12-13) shows as that, not only as "deferred".
    log({ component: "merge_tracking", event: "sweep.pass", candidates: rows.length, fresh: rows.filter((row) => isFresh(row, passAt)).length, slots, lanes, attempted, deferred: rows.length - reached });
    return { attempted };
  };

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
      // One sweep at a time: a second call while one runs is the same sweep.
      sweeping ??= runSweep(sweepOptions?.budgetMs ?? SWEEP_MAX_MS, sweepOptions?.hasRoom).finally(() => { sweeping = undefined; });
      return sweeping;
    },
    wake: (taskId) => wakeMergeTracking(store, taskId, now(), { pollMs }),
    pauseUntil(retryAt) { cooldownUntil = Math.max(cooldownUntil ?? 0, retryAt); void remember(cooldownUntil); },
    pausedUntil: () => (cooldownUntil !== undefined && now() < cooldownUntil ? cooldownUntil : undefined),
    async idle() { await sweeping?.catch(() => undefined); await tierRunning?.catch(() => undefined); },
    tierChecks(tierOptions) {
      // One pass at a time; a task's checks never run twice at once in this process.
      tierRunning ??= runTierPass(tierOptions?.endsAt ?? Number.POSITIVE_INFINITY).finally(() => { tierRunning = undefined; });
      return tierRunning;
    },
  };
}


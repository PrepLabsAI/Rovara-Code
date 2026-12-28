// Rovara Code (Plan 6 Task 14): following a task's pull requests from GitHub's own answers.
//
// What GitHub says about a pull request (its checks, reviews, draft state, head and branch) is read through the App by `trackPullRequest` and kept as one tracking item
// per pull request (`DEVTASK#<taskId>` / `MERGE_TRACKING#<repositoryId>#<number>`), with its own version. A webhook is only a nudge: it wakes the task's tracking row
// (workflow-merge-recovery.ts), and the pass that follows decides from its own read, never from the webhook's body. The item is written only when what a decision depends
// on changes (`decisionDigest`), so a pass that saw nothing new writes nothing, and the workflow snapshot changes only when a decision changes the workflow.
//
// Merge tracking never presses merge: a person always does (owner decision 1). It marks a draft ready and asks for reviewers; fixes and syncs are other tasks' deciders.
import type { OwnChecks } from "./merge.js";
import { growthOwedOf, owedLevelOf } from "./grown-owed.js";
import { createHash } from "node:crypto";
import { providerOf } from "../../plugins/routing.js";
import {
  agentRerunOutcome,
  withoutOwnRovaraCheck,
  evalCiLine,
  TRACKING_REQUESTS_BASE,
  TRACKING_REQUESTS_PER_EXTRA_PR,
  CI_STATE_WORDS,
  noCiOwnChecksWords,
  type NoCiReason,
  CodeMilestoneSchema,
  agentXError,
  errorMessageOf,
  codeMilestoneKey,
  mergeTrackingDecisionDigest,
  sessionEventId,
  sessionLink,
  DocumentStoreError,
  change,
  when,
  workflowFixRounds,
  type AgentXError,
  type Autonomy,
  type CodeHost,
  type PageBudget,
  type ChangeRequestStatus,
  type HostAccountKind,
  type CodeSettings,
  type DocumentStore,
  type EvalCiResult,
  type HostScope,
  type MergeTrackingItem,
  type OrgId,
  type ReadyHold,
  type PipelineReportParser,
  type TransactItem,
  type WorkflowSnapshot,
} from "@agentx/contracts";
import {
  MERGE_ACTION_ORDER, type FailingCheck, type MergeActionContext, type MergeActionDecider, type MergeActionRequest, type MergeActionSlot, type MergeDispatchKind, type RegisterMergeActionDecider,
} from "../branch-sync/merge-action.js";
import { noteBranchHead } from "../branch-sync/branch-writers.js";
import { branchSyncFacts } from "../branch-sync/sync-facts.js";
import { dispatchRowItem } from "../task-flow/dispatch-rows.js";
import { PROOF_READ_MAX_MS, observedOwnCheck, ownCheckSourceOf, readVerdict, stopSummaryChecks, syncSummaryCheck, type SummaryCheckSource } from "./summary-check.js";
import { computeMergeStanding, demotedStanding, type MergeStanding, type MergeStandingFacts, type MergeStandingProof } from "./merge-standing.js";

/** The task-wide facts of a merge standing (`MergeTrackingDependencies.standingFacts`). */
export type StandingTaskFacts = Pick<MergeStandingFacts, "pullRequestsReady" | "growthOwed" | "noCi" | "hostHold"> & { proof: MergeStandingProof; /** None of them could be read (only the proof is `unread` otherwise). */ unreadAll?: true };
import { ciFixComment, postCiFixComment } from "./pr-comments.js";
import { SWEEP_INTERVAL_MS, type MergeReadBudget, type MergeRecoveryResult } from "./budget.js";
import { approvalStandingOf, humanApprovalOf, latestReviewers, requesterHostIds, type RepositoryPermission } from "./approval.js";
import { approvalReviewsOf, changeRequestRef, rateLimitRetryAt, type RepositoryResolver } from "./host-port.js";
import { failureClassOf, type PassFailureClass } from "./failure-class.js";
import { readHostHold, hostRecheck } from "./host-hold.js";
import { orderHoldsReady, providersWaitingFor } from "./order-watch.js";
import { requireRepositoryKey } from "./repository-key.js";
import { SETTINGS_UNKNOWN, ciEvidencePass, readEvidenceSettings } from "../ci-evidence/tracking.js";
import { settingsWithRequiredMarked } from "../ci-evidence/required-checks.js";
import { evalCiPass, writeEvalDescription } from "../ci-evidence/eval-ci.js";
import { syncNoCiLine } from "./no-ci-line.js";
import type { CodeMilestones, CodeSettingsReader, HumanEditSink, LinkedChangeRequestFinder, MergePassHooks, MergeTask, SessionTimeline } from "./seams.js";
import type { MergePeople } from "./people.js";
import { prHeadItems, publicTrackingItem, readMergeTracking, readTrackingItem, recoveryRowKey, trackingItemOf, trackingWriteItem, unreadableTrackingOf, workflowUpdateItem, type UnreadableTracking } from "./store.js";

/** The customer's own eval line for a ready milestone: as `evalCiLine` says it, without its address when the whole text would be over the milestone's limit; nothing when the check has not answered. */
export function readyEvalLine(result: EvalCiResult | undefined, readyText: string): string | undefined {
  if (result === undefined) return undefined;
  const full = evalCiLine(result);
  if (readyText.length + 1 + full.length <= MILESTONE_TEXT_MAX) return full;
  const short = evalCiLine({ ...result, url: undefined });
  return readyText.length + 1 + short.length <= MILESTONE_TEXT_MAX ? short : undefined;
}
const MILESTONE_TEXT_MAX = 500;

/** The default row for a decider's dispatch: the task-flow core's row. Its runner knows UNDERSTAND and PLAN today; IMPLEMENT and SYNC rows are written as the decider asked and wait for the runner that learns them. */
function defaultDispatchRow(request: { companyId: OrgId; taskId: string; kind: MergeDispatchKind; workflowRevision: number; at: string }, now: string): TransactItem {
  return dispatchRowItem({ companyId: request.companyId }, request.taskId, request.workflowRevision, request.kind, now, request.at);
}

export { MERGE_ACTION_ORDER };
export { publicTrackingItem, readMergeTracking, trackingItemOf, trackingWriteItem };

/** The definition version whose tasks are tracked (Rovara Code version 2). Version 1 tasks keep their kind-less merge-recovery rows and today's behaviour. */
export const TRACKED_DEFINITION_VERSION = "1.1.0";
/** How long after Rovara's push "no checks yet" may be read as "no CI": a full sweep interval. */
export const NO_CI_GRACE_MS = SWEEP_INTERVAL_MS;
/** TE-B2: how long a head's checks may stay unreadable (a missing `checks: read`, a failing list) before the state is "CI not readable" instead of `pending`. The same wait as "no CI": one sweep interval, so two sweeps in a row have failed. */
export const CI_UNREADABLE_AFTER_MS = NO_CI_GRACE_MS;
/**
 * TE-B5: how long after Rovara's push a required check may stay unreported, with nothing else running, before the state is `required_missing`. Longer than a sweep: a job that `needs` another appears only when the first
 * one is done, and a queued workflow can take a while to start. Measured from Rovara's push of this head; for a head a person pushed, from the first time the head was seen (`ciClockOf`).
 */
export const CI_REQUIRED_MISSING_AFTER_MS = 15 * 60_000;
/** How many reviewers' permissions one pass looks up; more than this and the approval is not trusted. */
export const PERMISSION_LOOKUPS_MAX = 8;
/** The message Rovara sends once when someone else pushed to a pull request (exact text), and the one that withdraws it. */
export const SOMEONE_ELSE_PUSHED_MESSAGE = "Someone else pushed to this pull request, so I'll stop changing it. I'll keep watching for reviews and the merge.";
export const PUSH_WAS_MINE_MESSAGE = "That push was mine after all. I'll carry on.";

/** A person's standing on a repository, read live: the permission, and the account kind the host names (`person`, `bot`, `other`), when it names one. */
export interface RepositoryStanding {
  permission: "admin" | "write" | "read" | "none";
  accountType?: HostAccountKind | undefined;
}

/** The part of the task record tracking reads (see seams.ts). */
export type TrackedTask = MergeTask;

/**
 * TE-B2: the project's real-check mode (the four stage presets of the testing plan; TE-D2/TE-D3 store them). Until they do, a project has `DEFAULT_CI_MODE`, today's version 2 behaviour. Only `sandbox_only`
 * (the project does not rely on its CI) lets a pull request whose CI cannot be read be marked ready; a pull request with no CI at all is marked ready in every mode (`ciAllowsReady`).
 */
export type ProjectCiMode = "sandbox_only" | "their_ci_watch" | "their_ci_fix" | "rovara_real_run";
export const DEFAULT_CI_MODE: ProjectCiMode = "their_ci_fix";

/**
 * Whether the checks allow taking a draft out of draft. "No CI" is never read as a CI pass, but where the repository has no CI at all there is nothing to wait for: Rovara's own checks and reviews are what there is, so
 * Rovara takes the draft out of draft itself in every mode (MARK-READY, owner 2026-11-30; `readCi` reads "none" only when nothing ever reported, the head defines no workflow and the base requires no check). Checks that could not be read
 * are not "no CI": only a project that does not rely on its CI (`sandbox_only`) takes the draft out of draft then.
 */
export function ciAllowsReady(ci: MergeTrackingItem["ci"], mode: ProjectCiMode): boolean {
  if (ci === "passing" || ci === "none") return true;
  if (ci === "unreadable") return mode === "sandbox_only";
  return false;
}
/**
 * Whether CI counts as a pass where a pass is needed for something Rovara decides on its own: an approval of the head before a clean sync carries over. Passing, or no CI
 * only where the project's mode says it does not rely on CI (`sandbox_only`). Unreadable CI never counts.
 */
export const ciCountsAsPassing = (ci: MergeTrackingItem["ci"], mode: ProjectCiMode): boolean => ci === "passing" || (ci === "none" && mode === "sandbox_only");

/** Whether the repository has no CI at all, settled: `readCi` read "none" (nothing ever reported, the head defines no workflow, the base requires no check, a whole wait has passed), the reading `ciAllowsReady` takes a draft out of draft on in every mode. */
export const noCiSettled = (item: Pick<MergeTrackingItem, "ci" | "checksEverSeen">): boolean => item.ci === "none" && !item.checksEverSeen;

/**
 * Whether the row already settled "no CI" for THIS head: it said `none`, nothing has ever reported on the pull request, and the head is the one the row was read for. Such an answer is kept (`readCi`) by a read that shows no check of the
 * customer's, so Rovara's own Check, or a read that only says "the head may define checks", never turns a ready card back into "waiting on CI".
 */
export function settledNoCiOf(item: Pick<MergeTrackingItem, "headSha" | "ci" | "checksEverSeen"> | undefined, head: string): boolean {
  return item?.ci === "none" && item.checksEverSeen !== true && item.headSha === head;
}

/**
 * The status to read CI from when the row already settled "no CI" for this head: a read with no check of the customer's (Rovara's own Check was taken out before this) no longer says "the head may define checks" (the workflow files could
 * not be read, or a Check stood for them), so the settled answer stands. A check that is not Rovara's, a required or marked check, a new head, or a pull request that had checks before reads as it did (`readCi`).
 */
export function statusKeepingSettledNoCi(status: ChangeRequestStatus, settled: boolean): ChangeRequestStatus {
  return settled && status.checks.length === 0 && status.headDefinesChecks ? { ...status, headDefinesChecks: false } : status;
}

/**
 * Whether a pull request is ready for a person to merge, from what tracking read (the one reading: the attention reader, the session summary and the task standing say "ready to merge" by it). Passing CI, or a repository
 * with no CI at all in every mode (owner 2026-12-12: Rovara's own checks and reviews are what there is) where those passed on this head (`ownChecks`): CI that is failing, pending, required-but-missing or unreadable never is.
 */
export function readyToMerge(item: Pick<MergeTrackingItem, "state" | "draft" | "ci" | "checksEverSeen" | "review" | "branch" | "headByRovara">, ownChecks: OwnChecks): boolean {
  // A review that was asked for and has not come is not "ready": ready needs the reviews approved, or none asked for. With no CI, Rovara's own checks and reviews must have passed on exactly this head (`ownChecksOf`), the rule the
  // hosted Merge button holds too (`checksRefusal`), so the page never says "ready" where the button refuses.
  return item.state === "open" && !item.draft && (item.ci === "passing" || (noCiSettled(item) && ownChecks === "passed")) && (item.review === "approved" || item.review === "not_requested") && item.branch !== "conflicted" && item.headByRovara;
}
/** The start of a person's head's missing-check wait, kept for the head it was seen on only. */
export function missingSinceOf(item: Pick<MergeTrackingItem, "headSha" | "ciMissingSince"> | undefined, head: string): number | undefined {
  if (item === undefined || item.headSha !== head || item.ciMissingSince === undefined) return undefined;
  const since = Date.parse(item.ciMissingSince);
  return Number.isFinite(since) ? since : undefined;
}
/** The wait for unreadable checks, kept for the head it was seen on only: a new head's checks are a new read. Shared by the tracking pass and the press. */
export function unreadableSinceOf(item: Pick<MergeTrackingItem, "headSha" | "ciUnreadableSince"> | undefined, head: string): number | undefined {
  if (item === undefined || item.headSha !== head || item.ciUnreadableSince === undefined) return undefined;
  const since = Date.parse(item.ciUnreadableSince);
  return Number.isFinite(since) ? since : undefined;
}
/** Whether a person may press Merge for a pull request with this CI state, and whether an approval of an earlier head carries over a clean sync. `none` is allowed (it is printed, and the person decides); `unreadable` never is. */
export const ciAllowsMerge = (ci: MergeTrackingItem["ci"]): boolean => ci === "passing" || ci === "none";

export interface MergeTrackingDependencies {
  store: DocumentStore;
  now: () => number;
  /** Settings of the project (self-approval, merge method, reviewers). */
  settings: CodeSettingsReader;
  /** The milestone hook and the session timeline (the notification and sessions lanes). */
  milestones: CodeMilestones;
  timeline: SessionTimeline;
  /** Who a person is on the code host (see people.ts). */
  people: MergePeople;
  /** The reverse link from a change request to its task. */
  links: LinkedChangeRequestFinder;
  /** The token scope of the task's org (`githubScope`): an org's own scope on a cloud install, which checks the installation is bound to the org on every mint. */
  scope(orgId: OrgId): HostScope;
  /** The task: the row's one read of its record (the sweep reads it once per row and passes it down: `row-task-read.ts`). */
  loadTask(taskId: string): Promise<TrackedTask | undefined>;
  /** The task read from the store, never the row's earlier read: made only where a decision must be fresh (a READY merge standing is stored only after it). Absent: `loadTask`. */
  loadTaskFresh?(taskId: string): Promise<TrackedTask | undefined>;
  /**
   * Batch A L1: the head's records (the merge standing and the Check's) are written to this store: the pass's bookkeeping store, which a spent pass allowance does not refuse (beta 2026-12-15 NC2: the record put through the
   * bounded store did not land while the Check had been written). Absent: `store`.
   */
  bookStore?: DocumentStore;
  /**
   * C2: the store the row's `trackingCursor` is written to: the host's bookkeeping store, which a job's own cap never cuts (a cursor written through the capped `store` of the very job the cap cut would be lost, and the next job would
   * read the task's first pull request again). Absent: `store`.
   */
  cursorStore?: DocumentStore;
  /**
   * C2: where the running job stands (a job of the sweep only): whether its allowance was cut (its store cap, a failed store call, its GitHub requests, a refused commit), and how many pull requests' commits it has begun. A cut
   * is often swallowed by the step that met it (a read that failed reads as "nothing"), so the pass could not tell from a throw alone which pull request it stopped at. Absent: the thrown cuts only.
   */
  jobProgress?(): { cut: boolean; commits: number } | undefined;
  /**
   * Batch A L1: the task-wide facts of the merge standing, read ONCE per pull request pass with the task the row holds, through the same readers the merge card uses (the proof record, `pullRequestMergeableOf`, `growthOwedFor`,
   * `mergeNoCiOf`, `mergeHostHoldOf`, over one read of the tracking items). A proof that cannot be read, or facts that take longer than `PROOF_READ_MAX_MS`, are `unread` (no answer). Absent: no standing is stored.
   */
  standingFacts?(task: TrackedTask & { orgId: OrgId }): Promise<StandingTaskFacts>;
  /** The repository's URL as the task's project pins it. */
  repositoryUrl(project: string, revision: number, repositoryId: string, orgId: OrgId): Promise<string | undefined>;
  /**
   * The repository as the task's project pins it, with the code host its record names (task P7; an unknown kind is refused) and the runner that reads its builds. Everything a pass reads or does
   * at the host goes through this host's port.
   */
  repository: RepositoryResolver;
  /** The head Rovara last pushed to the pull request, from the pull request's record. */
  recordedHead?(workspaceId: string, repositoryId: string, number: number): Promise<string | undefined>;
  /**
   * TE-E0 option A: the checks the customer marked at setup as running in their test environment (Cloud stores them; read per pass). Absent, undefined, or settings that do not parse: nothing is marked and
   * the pass is today's, byte for byte.
   */
  ciEvidence?(task: TrackedTask): unknown;
  /** TE-E0 option B: the host's per-test report parser (the worker's report adapters, #529). Absent: no per-test report is read, and a red marked check with logs off asks a person. */
  reportParser?: PipelineReportParser;
  /** The project's real-check mode (TE-B2): what "No CI" and unreadable CI mean for marking ready. `DEFAULT_CI_MODE` when not given. */
  ciMode?(task: TrackedTask): Promise<ProjectCiMode> | ProjectCiMode;
  /**
   * TE-B4: the one "Rovara" Check on each head (gate `summaryCheck`). Without it no Check is written and the pass behaves as it did; with it, after each pull request's pass the Check is worked out and
   * written when it changed (summary-check.ts), and a task Rovara stops following has its in-progress Check finished as neutral.
   */
  summaryCheck?: SummaryCheckSource;
  /**
   * L4-PRP: the pull request's verdict (the words of its description), asked once when Rovara marks it ready for review: the "ready for review" line on the task's timeline, in the chat and in the ticket then says the verdict's heading.
   * Independent of the Check's gate. Absent, or a read that fails or takes over two seconds: the line is what it was.
   */
  verdict?: SummaryCheckSource["verdict"];
  /** Whether the task's draft must stay a draft (a small change that grew to risky, not yet kept by a person or not yet reviewed at risky). Absent: nothing holds it. */
  readyHold?(task: TrackedTask, current: { repositoryId: string; headSha: string }): Promise<boolean>;
  /** The org's autonomy for Rovara Code, for the deciders; `prepare` when not given. */
  autonomy?(task: TrackedTask): Promise<Autonomy> | Autonomy;
  /**
   * The autonomy and the digest of the frozen recipe that gave it, read together (one read, so the two cannot disagree): an automatic feedback decision is bound to both (Plan 6 Task 16).
   * Preferred over `autonomy` where given.
   */
  autonomyBinding?(task: TrackedTask): Promise<{ autonomy: Autonomy; recipeDigest?: string | undefined }>;
  /**
   * Whether the waiting feedback round can be fixed on its own: its stored report and comments are read and found sound, every fix is one to make, and the checks it changes are acceptable (Plan 6
   * Task 16). Without it nothing is decided on Rovara's own.
   */
  feedbackRoundCheck?(task: TrackedTask & { workflow: WorkflowSnapshot; orgId: OrgId }): Promise<boolean>;
  /** Sends the replies a landed push of an automatic comment fix left to send (Plan 6 Task 16): best effort, at the end of a pass; a failure is logged and tried again by the next. */
  sendFeedbackReplies?(task: TrackedTask & { orgId: OrgId }, budget?: MergeReadBudget): Promise<unknown>;
  /** Every request counts against this (the sweep's budget); each task's pass is held to its own cap inside it. */
  budget?: MergeReadBudget;
  /** The origin session links are made from (the control plane's own): the approved milestone links to the session with it. Without it the milestone says no link. */
  origin?: string | undefined;
  log?(event: string, fields: Record<string, unknown>): void;
  /** The write of the task's next workflow snapshot, guarded by the revision read. The task-flow lane owns the record, so it can say how it is written; the default is `workflowUpdateItem`. */
  workflowWrite?(taskId: string, next: WorkflowSnapshot, expectedRevision: number): TransactItem;
  /** The "waiting on you" rows of a workflow change this pass makes (a pull request closed outside Rovara blocks the task), for the same transaction: the change and the rows are committed together. Absent: none (a host with no decision index). */
  decisionItems?(task: { taskId: string }, before: WorkflowSnapshot, after: WorkflowSnapshot): Promise<TransactItem[]>;
  /** Slice A4: the work events of a workflow change this pass makes (a fix started, the pull request closed), for the same transaction. Absent: none. Never throws into the pass (the service gives `flowWorkEventItems`, which never throws). */
  workEvents?(task: { taskId: string; orgId: OrgId; project: string }, before: WorkflowSnapshot, after: WorkflowSnapshot, room: number): TransactItem[];
  /** Turns a decider's dispatch request into the row the task-flow core runs (default: its `dispatchRowItem`). */
  dispatchRow?(request: { companyId: OrgId; taskId: string; kind: MergeDispatchKind; workflowRevision: number; at: string }, now: string): TransactItem;
  /** Hooks at the end of a pass (the track record, the reviewers' reminders): best effort, outside the merge core. */
  hooks?: MergePassHooks;
  /**
   * L4-LM1c: learning from a person's edit to Rovara's pull request. Told when a pass sees a head that is not one of Rovara's recorded pushes (see `HumanEditPush`); the receiver does everything else (the proof of who wrote
   * the commits, the size bounds, the once-per-head queue). Absent: nothing is told and the pass is what it was.
   */
  humanEdit?: HumanEditSink;
  /**
   * MR3b: the dependency facts between the task's repositories (the merge's `repositoryEdges` seam, see `createRepositoryEdgesSeam`). With them, a pull request that depends on a repository that is still waiting stays a
   * draft once a pull request was merged ahead of that repository (`order-watch.ts`). Absent, or with no facts that can be read: tracking is what it always was.
   */
  repositoryEdges?(task: TrackedTask): unknown;
}

/** The commit the task's change for a repository is based on (the candidate's base), for the change proof. */
const baseCommitOf = (workflow: WorkflowSnapshot, repositoryId: string): string | undefined => workflow.candidate?.repositories.find((entry) => entry.repositoryId === repositoryId)?.baseCommitSha;

export class TrackingRequestCapError extends Error {
  constructor() {
    super("a tracking pass used its GitHub request allowance");
    this.name = "TrackingRequestCapError";
  }
}

/** The requests one task's pass may make: a base amount, and more for each pull request beyond the first. */
export function trackingRequestCap(pullRequests: number): number {
  return TRACKING_REQUESTS_BASE + TRACKING_REQUESTS_PER_EXTRA_PR * Math.max(0, pullRequests - 1);
}

/** A budget that passes requests to `parent` until `cap` have been made, then refuses with `TrackingRequestCapError`. */
export function rowBudget(parent: MergeReadBudget, cap: number): MergeReadBudget {
  let used = 0;
  return {
    signal: parent.signal,
    beforeRequest: () => {
      if (used >= cap) throw new TrackingRequestCapError();
      used += 1;
      parent.beforeRequest();
    },
  };
}

// ---- which tasks are tracked

/** Whether a task is followed by tracking: Rovara Code version 2, with a pull request, not yet finished. */
export function tracksMerge(workflow: WorkflowSnapshot | undefined): workflow is WorkflowSnapshot {
  return workflow !== undefined && workflow.definitionVersion === TRACKED_DEFINITION_VERSION && (workflow.pullRequests ?? []).length > 0
    && workflow.stage !== "MERGED" && workflow.stage !== "CLOSED";
}

// ---- the checks

const FAILED_CONCLUSIONS: ReadonlySet<string> = new Set(["failure", "timed_out", "cancelled", "startup_failure", "error", "stale"]);

export interface CiReading {
  ci: MergeTrackingItem["ci"];
  ciBasis: MergeTrackingItem["ciBasis"];
  failingChecks: string[];
  /** The failing checks that count, one for each name (the first of a name that failed twice), at most ten. */
  failingDetails: FailingCheck[];
  /** Owner 2026-12-27: why `ci` is `none` when the repository does have workflow files (or they could not be read) and nothing reported for a whole wait: `nothing_ran`. Absent: no CI on this repository. */
  noCiReason?: NoCiReason;
  /** When the answer will change by itself (the wait for "no CI", or for unreadable checks, ends), so the row is looked at again then. */
  recheckAt?: number;
  /** TE-B2: since when the checks could not be read, while they cannot (the row keeps it so the wait survives a pass). */
  unreadableSince?: number;
  /** TE-B5 (L1): for a head a person pushed, since when the required check has been unreported on it (this head's own clock). */
  missingSince?: number;
  /** TE-B5: the required checks no app has reported, while `ci` is `required_missing`: at most ten, plain and short (the names come from the repository's settings). */
  missingChecks?: string[];
}

/** A required check's name as a person reads it: control, format and hidden characters and line breaks gone, cut short. The base branch's settings are a repository's own words. */
const plainCheckName = (name: string): string => Array.from(name.replace(/[\p{Cc}\p{Cf}\uFE00-\uFE0F\u{E0100}-\u{E01EF}\s]+/gu, " ").trim()).slice(0, 120).join("");

/** The distinct names of the checks, plain and short, at most ten. */
const missingNames = (entries: ReadonlyArray<{ name: string }>): string[] => [...new Set(entries.map((entry) => plainCheckName(entry.name)).filter((name) => name !== ""))].slice(0, 10);

/**
 * The clock of "nothing, or a required check, has reported on this head". For Rovara's own push it starts at that push. For a head a PERSON pushed (or a head with no recorded Rovara push) it starts the first time this head was seen,
 * kept on the row as `missingSince` (`mark`), never at an older Rovara push: so a head with no checks always reaches a real answer instead of waiting for ever. TE-B5 (L1).
 */
function ciClockOf(input: { lastRovaraPushAt: number | undefined; now: number; headByRovara?: boolean | undefined; missingSince?: number | undefined }): { start: number; mark: { missingSince?: number } } {
  const firstSeen = input.missingSince !== undefined && input.missingSince <= input.now ? input.missingSince : input.now;
  if (input.headByRovara !== false && input.lastRovaraPushAt !== undefined) return { start: input.lastRovaraPushAt, mark: {} };
  return { start: firstSeen, mark: { missingSince: firstSeen } };
}

/** When a pending read with no check is looked at again: the end of the no-CI wait while it is still running (`settleEnds`), else one wait from now, so a row never has no time set. */
const recheckOfPending = (now: number, settleEnds: number | undefined): number => (settleEnds !== undefined && settleEnds > now ? settleEnds : now + NO_CI_GRACE_MS);

/**
 * A settled `none`: the reason says why (absent: the repository has no workflow files). Never a pass. A person's head keeps its clock (`mark`): without it the next read started the wait again, and the row went from `none` back to
 * `pending` on every other read.
 */
const noneReading = (ciBasis: CiReading["ciBasis"], noCiReason: NoCiReason | undefined, mark: { missingSince?: number }): CiReading => ({ ci: "none", ciBasis, failingChecks: [], failingDetails: [], ...(noCiReason === undefined ? {} : { noCiReason }), ...mark });

/**
 * Owner 2026-12-27: when the wait for a head that has workflow files (or whose files could not be read: "there may be some") ends, if nothing was ever reported on the pull request, the base requires no check and none is marked: its CI
 * may only be slow to start, so it waits the required-check wait (`CI_REQUIRED_MISSING_AFTER_MS`, the same clock `ciClockOf` gives). Past it the answer is `none` with the reason "nothing ran": never a CI pass, and the words say what
 * happened, not that the repository has no CI. Undefined where the rule does not apply.
 */
function nothingRanEnds(status: ChangeRequestStatus, input: { checksEverSeen: boolean; missingStart: number; requiredCount: number; markedCount: number }): number | undefined {
  const applies = !input.checksEverSeen && status.headDefinesChecks && !status.targetHasRequiredChecks && input.requiredCount === 0 && input.markedCount === 0;
  return applies ? input.missingStart + CI_REQUIRED_MISSING_AFTER_MS : undefined;
}

/**
 * What the head's checks say. The checks that count are the base branch's required ones when it has any, else all of them (`ciBasis`). A required check that has not
 * reported is pending, not passing. "No CI" (`none`) is read only when nothing has ever reported on the pull request, Rovara's push is a full sweep interval old and
 * the head holds no workflow files: anything less is `pending`, so a slow start is never read as "nothing to wait for". The clock is Rovara's push, or for a head a person pushed (or no recorded push) the first time the head was seen. A pull
 * request that had checks before stays `pending` while none report (its CI may only be slow to start: `none` there would let a merge through before they report). Checks that cannot be read (`checksUnavailable`, or checks that exist but none can be
 * counted) are `pending` for `CI_UNREADABLE_AFTER_MS` from `unreadableSince` (the first time they were seen unreadable on this head; `now` when not given), then `unreadable`: never `pending` forever, never `passing`.
 */
export function readCi(status: ChangeRequestStatus, input: { checksEverSeen: boolean; lastRovaraPushAt: number | undefined; now: number; unreadableSince?: number | undefined; headByRovara?: boolean | undefined; missingSince?: number | undefined; marked?: ReadonlyArray<{ name: string; source?: string | undefined }> | undefined; keptNoCiReason?: NoCiReason | undefined }): CiReading {
  const ciBasis = status.targetHasRequiredChecks ? "required" as const : "all_checks" as const;
  // TE-E0 option A: the checks the customer marked always count, are waited for on their own clock (never the 15-minute "not reported" one), and keep CI pending until they report. With none marked, nothing below changes.
  const marked = input.marked ?? [];
  const isMarkedCheck = (check: { name: string; source?: string | undefined }): boolean => marked.some((entry) => entry.name === check.name && (entry.source === undefined || check.source === entry.source));
  const unreadable = (): CiReading => {
    const since = input.unreadableSince !== undefined && input.unreadableSince <= input.now ? input.unreadableSince : input.now;
    const ends = since + CI_UNREADABLE_AFTER_MS;
    return { ci: ends <= input.now ? "unreadable" : "pending", ciBasis, failingChecks: [], failingDetails: [], unreadableSince: since, ...(ends <= input.now ? {} : { recheckAt: ends }) };
  };
  // Checks that could not be read are not known: nothing may say they passed.
  if (status.checksUnavailable === true) return unreadable();
  const required = status.requiredChecks.filter((entry) => !isMarkedCheck(entry));
  const markedUnreported = marked.some((entry) => !status.checks.some((check) => isMarkedCheck(check) && check.name === entry.name && (entry.source === undefined || check.source === entry.source)));
  const { start: missingStart, mark: missingMark } = ciClockOf(input);
  // A required check is met by a check of that name, from the named source when the host's rule names one (a check with no source cannot meet a requirement that names one).
  const meets = (entry: ChangeRequestStatus["requiredChecks"][number], check: ChangeRequestStatus["checks"][number]): boolean =>
    check.name === entry.name && (entry.source === undefined || check.source === entry.source);
  if (status.checks.length === 0) {
    // A head with no required or marked checks and no workflow files, on a pull request where nothing ever reported, has nothing to wait for once its clock is a whole wait old. A pull request that had checks
    // before keeps waiting: its CI exists and may be slow to start, and `none` would let the merge press through before it reports.
    const nothingToWait = !input.checksEverSeen && !status.headDefinesChecks && required.length === 0;
    const settleEnds = missingStart + NO_CI_GRACE_MS;
    // `keptNoCiReason`: the row already settled "nothing ran" for this very head, so the answer keeps its reason (a settled answer is never changed by a read that shows nothing new).
    if (nothingToWait && marked.length === 0 && settleEnds <= input.now) return noneReading(ciBasis, input.keptNoCiReason, missingMark);
    // Owner 2026-12-27: a head with workflow files (or whose files could not be read) that nothing has reported on waits the required-check wait, then reads `none` with the reason "nothing ran" (`nothingRanEnds`).
    const ranEnds = nothingRanEnds(status, { ...input, missingStart, requiredCount: required.length, markedCount: marked.length });
    if (ranEnds !== undefined && ranEnds <= input.now) return noneReading(ciBasis, "nothing_ran", missingMark);
    // TE-B5: a required check and nothing reported at all for a whole wait after Rovara's push: a workflow that never started, or a check no app runs.
    if (required.length > 0) {
      const missingAt = missingStart + CI_REQUIRED_MISSING_AFTER_MS;
      if (missingAt <= input.now) return { ci: "required_missing", ciBasis, failingChecks: [], failingDetails: [], missingChecks: missingNames(required), ...missingMark };
      return { ci: "pending", ciBasis, failingChecks: [], failingDetails: [], recheckAt: missingAt, ...missingMark };
    }
    // Every pending read names a time to look again: the end of the no-CI wait while that runs, else one wait from now, so the row is fresh again in a few minutes and never joins the overdue queue with no time set.
    return { ci: "pending", ciBasis, failingChecks: [], failingDetails: [], recheckAt: ranEnds ?? recheckOfPending(input.now, nothingToWait ? settleEnds : undefined), ...missingMark };
  }
  // A check counts when the host says the target requires it for this change request, or when a protection rule names it (the name is the fallback when `isRequired` says nothing).
  const counted = ciBasis === "required" ? status.checks.filter((check) => check.required || required.some((entry) => meets(entry, check)) || isMarkedCheck(check)) : status.checks;
  const failing = counted.filter((check) => check.state === "completed" && check.conclusion !== undefined && FAILED_CONCLUSIONS.has(check.conclusion));
  if (failing.length > 0) {
    const names = [...new Set(failing.map((check) => check.name))].slice(0, 10);
    const failingDetails = names.map((name) => failing.find((check) => check.name === name)!).map((check): FailingCheck => ({
      name: check.name, conclusion: check.conclusion ?? "failure", url: check.url, ...(check.runId === undefined ? {} : { jobId: check.runId }), ...(check.source === undefined ? {} : { source: check.source }),
      ...(check.logReadable === true ? { logReadable: true } : {}),
    }));
    return { ci: "failing", ciBasis, failingChecks: names, failingDetails };
  }
  // Every required check has to have reported: one that has not is not in the list yet, and nothing has passed for it.
  const unreported = required.filter((entry) => !status.checks.some((check) => meets(entry, check)));
  if (unreported.length > 0) {
    // TE-B5: still running checks may be what the missing one waits for, so only a head with nothing running, a whole wait after Rovara's push, is told "a required check has not reported".
    const running = status.checks.some((check) => check.state !== "completed" || check.conclusion === "action_required");
    if (!running) {
      const missingAt = missingStart + CI_REQUIRED_MISSING_AFTER_MS;
      if (missingAt <= input.now) return { ci: "required_missing", ciBasis, failingChecks: [], failingDetails: [], missingChecks: missingNames(unreported), ...missingMark };
      return { ci: "pending", ciBasis, failingChecks: [], failingDetails: [], recheckAt: missingAt, ...missingMark };
    }
    return { ci: "pending", ciBasis, failingChecks: [], failingDetails: [] };
  }
  // A marked check that has not reported yet keeps CI pending: its own clock (the marked-check entries) says when to ask a person.
  if (markedUnreported) return { ci: "pending", ciBasis, failingChecks: [], failingDetails: [] };
  // A marked check the pipeline skipped or called neutral did not run: it is never read as a pass (the marked entry says "Not run").
  if (status.checks.some((check) => isMarkedCheck(check) && check.state === "completed" && (check.conclusion === "skipped" || check.conclusion === "neutral"))) {
    return { ci: "pending", ciBasis, failingChecks: [], failingDetails: [] };
  }
  // Checks are listed but none of them counts (the host says the base requires checks, yet no required check can be told from the list): the answer is not known, so it times out like unreadable checks.
  if (counted.length === 0) return unreadable();
  const waiting = counted.some((check) => check.state !== "completed" || check.conclusion === "action_required");
  return { ci: waiting ? "pending" : "passing", ciBasis, failingChecks: [], failingDetails: [] };
}

/**
 * The CI reading of one pull request's head as the tracking pass takes it: the status with the settled answer applied when the row already said "no CI" for THIS head (`statusKeepingSettledNoCi`), and that answer's reason kept
 * (`ciNoneReason`), so a later read that shows no check never changes what the row said or why. The tracking item and the pass's own decisions (ready, the standing, the milestone) read this one reading.
 */
export function trackedCiOf(status: ChangeRequestStatus, prior: MergeTrackingItem | undefined, input: Omit<Parameters<typeof readCi>[1], "keptNoCiReason">): CiReading {
  const settledNone = settledNoCiOf(prior, status.headRevision);
  return readCi(statusKeepingSettledNoCi(status, settledNone), { ...input, ...(settledNone && prior?.ciNoneReason !== undefined ? { keptNoCiReason: prior.ciNoneReason } : {}) });
}

// ---- the reviews

export interface ReviewReading {
  review: MergeTrackingItem["review"];
  approval?: NonNullable<MergeTrackingItem["approval"]>;
}

/**
 * Where the reviews stand: each reviewer's latest review of approving, requesting changes or dismissal (comments say nothing, m2), counted only for a person (not a bot)
 * whose live permission on the repository is write or above. A reviewer who cannot be looked up throws (the pass tries again); more reviewers than
 * `PERMISSION_LOOKUPS_MAX` are not trusted, so nothing is read as approved.
 */
export async function readReviews(
  status: ChangeRequestStatus,
  input: { requested: boolean; permission(login: string): Promise<"admin" | "write" | "read" | "none"> },
): Promise<ReviewReading> {
  // A list cut at the page limit is not the whole story (a later review may withdraw an approval): nothing is read as approved from it.
  if (status.reviewsIncomplete === true) return { review: "requested" };
  const latest = new Map<string, ReturnType<typeof approvalReviewsOf>[number]>();
  const ordered = [...approvalReviewsOf(status.reviews)].sort((left, right) => left.submittedAt.localeCompare(right.submittedAt));
  for (const review of ordered) {
    if (review.state === "COMMENTED" || review.state === "PENDING") continue;
    latest.set(review.hostUserId, review);
  }
  const candidates = [...latest.values()].filter((review) => review.state !== "DISMISSED" && review.accountType === "person");
  const asked = input.requested || candidates.length > 0;
  if (candidates.length > PERMISSION_LOOKUPS_MAX) return { review: "requested" };
  const counted: typeof candidates = [];
  for (const review of candidates) {
    const permission = await input.permission(review.login);
    if (permission === "admin" || permission === "write") counted.push(review);
  }
  if (counted.some((review) => review.state === "CHANGES_REQUESTED")) return { review: "changes_requested" };
  const approvals = counted.filter((review) => review.state === "APPROVED");
  const newest = approvals[approvals.length - 1];
  if (newest !== undefined) return { review: "approved", approval: { hostUserId: newest.hostUserId, login: newest.login, commitId: newest.commitId } };
  return { review: asked ? "requested" : "not_requested" };
}

// ---- the branch and the head

/** The branch against its base: conflicting (the host says so), behind, up to date, or not yet known. */
export function readBranch(status: ChangeRequestStatus): MergeTrackingItem["branch"] {
  if (status.mergeable === false || status.mergeableState === "conflicted") return "conflicted";
  if (status.mergeableState === "behind") return "behind";
  if (status.mergeableState === "unknown" || status.behindBy === undefined) return "unknown";
  return status.behindBy > 0 ? "behind" : "up_to_date";
}

/**
 * Whether the head is Rovara's (Finding 16): true when it is one Rovara recorded (the workflow's, or the pull request record's, which the push's result moves first);
 * left as it was while a Rovara push is running or has no recorded result (its own `synchronize` arrives before its result); false only for a head that is neither.
 */
export function readHeadByRovara(input: { prior: boolean | undefined; head: string; recorded: ReadonlyArray<string | undefined>; pushPending: boolean }): boolean {
  if (input.recorded.includes(input.head)) return true;
  if (input.pushPending) return input.prior ?? true;
  return false;
}

/** Whether a Rovara push to the task's pull requests is running or its result is not recorded: the workflow is not simply waiting for the merge. */
export function rovaraPushPending(workflow: WorkflowSnapshot): boolean {
  return workflow.stage !== "WAIT_FOR_MERGE" || workflow.state === "RUNNING" || workflow.state === "READY";
}

// ---- the item

export interface TrackingInputs {
  task: TrackedTask & { workflow: WorkflowSnapshot; orgId: OrgId };
  pullRequest: NonNullable<WorkflowSnapshot["pullRequests"]>[number];
  status: ChangeRequestStatus;
  prior: MergeTrackingItem | undefined;
  recordedHead: string | undefined;
  reviews: ReviewReading;
  now: number;
  /** TE-E0 option A: the marked checks (none: today's reading). */
  marked?: ReadonlyArray<{ name: string; source?: string | undefined }> | undefined;
  /**
   * When the pull request was opened (the time Rovara published it: its tracking row's `createdAt`). The first read of a pull request starts Rovara's push clock here when the workflow records no `pullRequestUpdatedAt`
   * (the core's publish step does not), so the wait for a CI that never reports starts when the pull request opened and not when a sweep first managed to read it.
   */
  openedAt?: number | undefined;
}

/** A pull request recorded as merged never goes back to open: a read that has not caught up with a merge just made (G1205-249: the Merge press records it first) is not news. */
const stateKept = (prior: MergeTrackingItem | undefined, status: ChangeRequestStatus): ChangeRequestStatus["state"] => (prior?.state === "merged" && status.state === "open" ? "merged" : status.state);

/**
 * Where the push clock of a head Rovara pushed starts, when a recorded time can only be THIS head's; undefined otherwise, and the clock then starts at the read (which can only make the wait longer, by the time the read came late).
 * Both recorded times are the TASK's, not the pull request's: `pullRequestUpdatedAt` is one value for all of its pull requests, and `openedAt` is when the task's first one opened. So they count only on the first read of the task's ONE
 * pull request, on the head the workflow recorded, with no push under way. Taken for any other head they are an earlier push's, or another repository's: a wait that is over at once, a draft marked ready as "no CI ran" and mergeable seconds
 * after the push, before its CI could report.
 */
function pushClockSeedOf(input: Pick<TrackingInputs, "task" | "pullRequest" | "status" | "prior" | "openedAt">): number | undefined {
  const { workflow } = input.task;
  const recordedHere = input.prior === undefined && (workflow.pullRequests ?? []).length === 1 && input.pullRequest.headSha === input.status.headRevision && !rovaraPushPending(workflow);
  if (!recordedHere) return undefined;
  return workflow.pullRequestUpdatedAt === undefined ? input.openedAt : Date.parse(workflow.pullRequestUpdatedAt);
}

/**
 * The push clock of a head that was read as a person's and is now recorded as Rovara's ("That push was mine after all"): when that head was first seen, or `now` where the row does not say. The row's `lastRovaraPushAt` is still the push of
 * an EARLIER head there, and a wait counted from it is over at once: the draft was marked ready, as "no CI ran", a minute after the push. Undefined for any other read.
 */
function pushRecordedLateAt(prior: MergeTrackingItem | undefined, head: string, headByRovara: boolean, now: number): number | undefined {
  if (!headByRovara || prior === undefined || prior.headSha !== head || prior.headByRovara) return undefined;
  return Math.min(missingSinceOf(prior, head) ?? now, now);
}

/**
 * A pull request that was closed and is open again on the SAME head (a person reopened it): its checks may only start now (a reopening starts them again where the workflow runs on it), so every wait for them starts over
 * from this read, never from its first life. Without this the clocks of that life (Rovara's push, or a person's head's first sighting) carried over, and a reopened pull request whose checks had not started yet read "No CI ran"
 * at once. Only the clocks are dropped (the push clock of a head Rovara pushed is set to this read), and not for a head whose row already settled "no CI" (`settledNoCiOf`: that answer stands until a check shows, with no flip back to waiting); everything else on the row is kept, and a later start can only make an
 * answer come later, never earlier. The stored item is not touched: it is what the write is conditioned on.
 */
export function afterReopening(prior: MergeTrackingItem | undefined, status: Pick<ChangeRequestStatus, "state" | "headRevision">, now: number): MergeTrackingItem | undefined {
  if (prior === undefined || prior.state !== "closed" || status.state !== "open" || prior.headSha !== status.headRevision || settledNoCiOf(prior, status.headRevision)) return prior;
  const { ciMissingSince: _missing, ciMarkedSince: _marked, ciEvalSince: _eval, ciUnreadableSince: _unreadable, ...rest } = prior; // eslint-disable-line @typescript-eslint/no-unused-vars -- the clocks start over on purpose
  return { ...rest, ...(prior.headByRovara ? { lastRovaraPushAt: new Date(now).toISOString() } : {}) };
}

/** The push clock the row holds, when it holds one. */
const priorPushAt = (prior: MergeTrackingItem | undefined): number | undefined => (prior?.lastRovaraPushAt === undefined ? undefined : Date.parse(prior.lastRovaraPushAt));

/** The push clock of a head Rovara just pushed: the recorded time (`seed`) when it reads and is not in the future; else `now`. */
const newPushAt = (seed: number | undefined, now: number): number => (seed !== undefined && Number.isFinite(seed) && seed > 0 && seed <= now ? seed : now);

/** When the pull request opened, from its tracking row: the row is written when Rovara publishes the pull request. Undefined when the row has no readable time. */
function openedAtOf(row: Record<string, unknown> | undefined): number | undefined {
  const written = typeof row?.["createdAt"] === "string" ? Date.parse(row["createdAt"]) : NaN;
  return Number.isFinite(written) ? written : undefined;
}

/** What the CI reading puts on the tracking item: the state and its basis, why a `none` is one, and the clocks and names of a wait that is not over. */
function ciRowFieldsOf(ci: CiReading): Pick<MergeTrackingItem, "ci" | "ciBasis" | "ciNoneReason" | "ciUnreadableSince" | "ciMissingChecks" | "ciMissingSince"> {
  return {
    ci: ci.ci, ciBasis: ci.ciBasis, ...(ci.noCiReason === undefined ? {} : { ciNoneReason: ci.noCiReason }), ...(ci.unreadableSince === undefined ? {} : { ciUnreadableSince: new Date(ci.unreadableSince).toISOString() }),
    ...(ci.missingChecks === undefined || ci.missingChecks.length === 0 ? {} : { ciMissingChecks: ci.missingChecks }), ...(ci.missingSince === undefined ? {} : { ciMissingSince: new Date(ci.missingSince).toISOString() }),
  };
}

/** The tracking item for what GitHub says now, without its version, digest and read time. Everything the pass does not decide (nudges, syncs, the merge claim, ...) is kept from `prior`. */
export function deriveTrackingFields(input: TrackingInputs): Omit<MergeTrackingItem, "version" | "decisionDigest" | "observedAt"> {
  const { task, pullRequest, status, prior, now } = input;
  const headByRovara = readHeadByRovara({ prior: prior?.headByRovara, head: status.headRevision, recorded: [pullRequest.headSha, input.recordedHead], pushPending: rovaraPushPending(task.workflow) });
  const newRovaraHead = headByRovara && (prior === undefined || prior.headSha !== status.headRevision);
  const lastRovaraPushAt = newRovaraHead ? newPushAt(pushClockSeedOf(input), now) : pushRecordedLateAt(prior, status.headRevision, headByRovara, now) ?? priorPushAt(prior);
  const checksEverSeen = prior?.checksEverSeen === true || status.checks.length > 0;
  // The wait for unreadable checks is kept on the row, for this head only: a new head's checks are a new read.
  // The row already said "no CI" for this very head and nothing has ever reported on the pull request: that answer stays (`trackedCiOf`) until a check of the customer's, a new head or a required check says otherwise.
  const ci = trackedCiOf(status, prior, { checksEverSeen, lastRovaraPushAt, now, unreadableSince: unreadableSinceOf(prior, status.headRevision), headByRovara, missingSince: missingSinceOf(prior, status.headRevision), ...(input.marked === undefined ? {} : { marked: input.marked }) });
  const today = new Date(now).toISOString().slice(0, 10);
  const reAsked = (prior?.review === "changes_requested" || prior?.review === "approved") && input.reviews.review === "requested";
  return {
    orgId: task.orgId, taskId: task.taskId, repositoryId: pullRequest.repositoryId, number: pullRequest.number,
    headSha: status.headRevision, draft: status.draft, state: stateKept(prior, status), baseBranch: status.targetBranch,
    ...ciRowFieldsOf(ci), checksEverSeen, failingChecks: ci.failingChecks,
    review: input.reviews.review, ...(input.reviews.approval === undefined ? {} : { approval: input.reviews.approval }),
    branch: readBranch(status), hostHold: readHostHold(status, { review: input.reviews.review, ci: ci.ci }), headByRovara,
    ...(lastRovaraPushAt === undefined ? {} : { lastRovaraPushAt: new Date(lastRovaraPushAt).toISOString() }),
    ...(prior?.readyAt === undefined ? {} : { readyAt: prior.readyAt }),
    // A decision withdrawn (a dismissed review) puts the pull request back to waiting: the review is asked for again, so the reminders' clock starts over (Task 18).
    ...(reAsked ? { reviewersRequestedAt: new Date(now).toISOString() } : prior?.reviewersRequestedAt === undefined ? {} : { reviewersRequestedAt: prior.reviewersRequestedAt }),
    nudges: prior?.nudges ?? { count: 0 },
    syncs: prior?.syncs ?? { day: today, count: 0 },
    ...(prior?.mergeClaim === undefined ? {} : { mergeClaim: prior.mergeClaim }),
  };
}

function withDigest(fields: Omit<MergeTrackingItem, "version" | "decisionDigest" | "observedAt">): Omit<MergeTrackingItem, "version" | "observedAt"> {
  return { ...fields, decisionDigest: mergeTrackingDecisionDigest(fields) };
}

// ---- the actions
//
// The shapes a pass hands the deciders and what they hand back are lane L7b's (`branch-sync/merge-action.ts`): a decider returns DATA (the next workflow, the steps it owns, the dispatch the
// new state is due for, the milestones), and THIS pass turns it into rows and commits all of it with the tracking item in one transaction.
export type MergeAction =
  | MergeActionRequest
  | {
    slot: "none";
    reason: "not_open" | "someone_else_pushed" | "in_flight" | "owner_card" | "no_action";
    /** While an owner's card waits: the failing checks seen, for the card to show (the feedback slot folds them into it). */
    ciFailures?: string[];
  };

/** What this pass adds to the deciders' context for the slots that need more (the feedback slot's standing lookups and its soundness check). The deciders of L7b read the base `MergeActionContext`. */
export interface MergeActionPassContext extends MergeActionContext {
  /** Who the person is on the repository, read live and counted in the pass's allowance (once a pass for each person). */
  standingOf?: ((login: string, repositoryId: string) => Promise<RepositoryStanding>) | undefined;
  /** The digest of the recipe that gave the task its autonomy. */
  recipeDigest?: string | undefined;
  /** Whether the waiting feedback round's stored report and comments are sound enough to fix on Rovara's own decision. Undefined: not known, so it is the owner's. */
  feedbackRoundCheck?: (() => Promise<boolean>) | undefined;
  /** Says this pass ran out of its allowance while deciding, so the pass settles as a retry once its item is written. */
  noteCapped?: (() => void) | undefined;
  /**
   * MR4 (TE-R4): the repositories this pull request depends on that have not merged yet, while its own CI is failing. That CI tests this repository alone against the others' main, so the failure may only be the missing
   * repository: the CI fix slot decides nothing while it is not empty (the other slots are not touched).
   */
  ciWaitsFor?: readonly string[] | undefined;
}

const deciders = new Map<MergeActionSlot, MergeActionDecider>();

/** Fills a slot (CI fix, conflict and sync are L7b's; feedback is a later lane's). Returns the function that empties it again. One decider per slot. */
export const registerMergeActionDecider: RegisterMergeActionDecider = (slot, decide) => {
  if (deciders.has(slot)) throw new Error(`the ${slot} slot already has a decider`);
  deciders.set(slot, decide);
  return () => { if (deciders.get(slot) === decide) deciders.delete(slot); };
};

/** Whether the owner has a feedback card waiting (being prepared, or waiting for their decision). */
export function ownerCardPending(workflow: WorkflowSnapshot): boolean {
  return workflow.feedbackReview?.status === "PENDING" || workflow.feedbackReview?.status === "COLLECTING";
}

/**
 * The one thing to do next about the task, in one order: a conflict, then failing CI, then feedback, then a branch sync. Nothing starts while the pull request is not open,
 * while someone else's push stands, while the task is doing something else (a fix or push in flight, or not waiting for the merge), or while the owner's card waits (it
 * blocks every action, a conflict included). Each slot is filled by its own task; an empty slot decides nothing.
 */
export async function nextMergeAction(item: MergeTrackingItem, workflow: WorkflowSnapshot, autonomy: Autonomy, now: number = Date.now(), context?: MergeActionPassContext): Promise<MergeAction> {
  if (item.state !== "open") return { slot: "none", reason: "not_open" };
  if (!item.headByRovara) return { slot: "none", reason: "someone_else_pushed" };
  // A head the pull request record has and the workflow has not recorded yet (a push whose result is still to be judged) is not acted on: nothing is fixed, merged or asked about it until the workflow knows it.
  const recorded = context === undefined ? undefined : workflow.pullRequests?.find((entry) => entry.repositoryId === context.repositoryId && entry.number === context.pullRequestNumber);
  if (context !== undefined && recorded?.headSha !== undefined && recorded.headSha !== context.headSha) return { slot: "none", reason: "in_flight" };
  if (workflow.stage !== "WAIT_FOR_MERGE" || workflow.state !== "WAITING") return { slot: "none", reason: "in_flight" };
  if (ownerCardPending(workflow)) {
    // The owner's card blocks every action but its own: the feedback slot may add the failing checks to the card, or decide a card that waits (Plan 6 Task 16).
    const request = await deciders.get("feedback")?.({ item, workflow, autonomy, now, ...(context === undefined ? {} : { context }) });
    if (request !== undefined) return request;
    return { slot: "none", reason: "owner_card", ...(item.failingChecks.length === 0 ? {} : { ciFailures: item.failingChecks }) };
  }
  for (const slot of MERGE_ACTION_ORDER) {
    // MR4: a failing CI that is waiting for a repository this one depends on is not sent to the fix loop.
    if (slot === "ci_fix" && context?.ciWaitsFor !== undefined && context.ciWaitsFor.length > 0) continue;
    const request = await deciders.get(slot)?.({ item, workflow, autonomy, now, ...(context === undefined ? {} : { context }) });
    if (request !== undefined) return request;
  }
  return { slot: "none", reason: "no_action" };
}

// ---- one pass

export type TrackResult = "changed" | "unchanged" | "gone";

export interface TrackOutcome {
  result: TrackResult;
  /** When the task must be looked at again if nothing wakes it sooner. */
  recheckAt?: number;
  /** Whether any pull request is no longer open on GitHub, so the merge observation should run. */
  anyNotOpen: boolean;
}

const COMMIT_ATTEMPTS = 3;
const isAgentXError = (error: unknown): error is AgentXError => error instanceof Error && error.name === "AgentXError";

/** One line for a milestone or a session: no @-mentions, no control characters. */
const inertLine = (text: string): string => text.replace(/[\p{Cc}\p{Cf}@]/gu, " ").replace(/\s+/gu, " ").trim().slice(0, 200);

/** What the "ready for review" line says of the CI when there is none to name (or it could not be read). */
const readyCiWords = (ci: MergeTrackingItem["ci"], noCiReason: NoCiReason | undefined): string => (ci === "none" ? ` ${noCiOwnChecksWords(noCiReason)}` : ci === "unreadable" ? ` ${CI_STATE_WORDS.unreadable}.` : "");

/**
 * The autonomy the deciders run under for this task (the frozen recipe's with its digest, else the host's, else `prepare`). Round 3 (review F2): a setting that cannot be read fails closed for THIS decision only: the deciders
 * run as at `suggest` (no paid work; a conflict or a CI fix is asked about), it is logged, and the rest of the pass (the item, the approvals, the CI state, a merge on GitHub, the feedback card) goes on.
 */
async function autonomyBoundTo(deps: Pick<MergeTrackingDependencies, "autonomy" | "autonomyBinding" | "log">, task: TrackedTask): Promise<{ autonomy: Autonomy; recipeDigest?: string | undefined }> {
  try {
    return deps.autonomyBinding !== undefined ? await deps.autonomyBinding(task) : { autonomy: await (deps.autonomy?.(task) ?? "prepare") };
  } catch (error) {
    deps.log?.("merge_tracking.autonomy_unreadable", { taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" });
    return { autonomy: "suggest" };
  }
}

/** The words of the error a host's autonomy reader throws for a task that belongs to no company on this install: a task cannot be tied to a company's guardrails, so asking again never helps. */
export const AUTONOMY_NO_COMPANY_MESSAGE = "the task is not tied to a company on this install, so its autonomy has no setting to read";

/** MARK-READY: what the project's autonomy says of Rovara taking a no-CI draft out of draft itself: allowed, or the hold that says why not (never at "suggest", and never when the autonomy cannot be read; `prepare` when the host gives no reader). */
type AutonomyReadyCheck = { allowed: true } | { allowed: false; hold: ReadyHold; logged: Record<string, string> };
async function autonomyAllowsReady(deps: Pick<MergeTrackingDependencies, "autonomy" | "autonomyBinding">, task: TrackedTask): Promise<AutonomyReadyCheck> {
  try {
    const autonomy = deps.autonomyBinding !== undefined ? (await deps.autonomyBinding(task)).autonomy : await (deps.autonomy?.(task) ?? "prepare");
    return autonomy === "suggest" ? { allowed: false, hold: { reason: "autonomy_suggest" }, logged: { reason: "autonomy_suggest", autonomy } } : { allowed: true };
  } catch (error) {
    // A task tied to no company has no setting to read: its own reason and words, never "it will try again".
    if (isAgentXError(error) && errorMessageOf(error) === AUTONOMY_NO_COMPANY_MESSAGE) return { allowed: false, hold: { reason: "autonomy_no_company" }, logged: { reason: "autonomy_no_company", error: error.name, code: error.code } };
    // Fixed words only: the error's class and its code (never its message).
    return { allowed: false, hold: { reason: "autonomy_unreadable" }, logged: { reason: "autonomy_unreadable", error: error instanceof Error ? error.name : "unknown", ...(isAgentXError(error) ? { code: error.code } : {}) } };
  }
}

/** The short words for what GitHub said to a step Rovara tried (never GitHub's own text: only a status number or a fixed GraphQL error type, else a fixed phrase). */
export function refusalDetailOf(error: AgentXError): string {
  const status = /\bHTTP (\d{3})\b/u.exec(error.message)?.[1];
  if (status !== undefined) return `it answered HTTP ${status}`;
  const types = /\(([A-Z_]{3,40}(?:, [A-Z_]{3,40}){0,2})\)$/u.exec(error.message)?.[1];
  // The item's schema holds at most 120 characters of detail (a longer one would make the stored item unreadable): three long types keep only the first.
  // GitHub's FORBIDDEN is the App lacking the access the step needs: say that in plain words, not GitHub's type.
  if (types !== undefined && types.split(", ").includes("FORBIDDEN")) return "the Rovara GitHub app does not have the access it needs";
  if (types !== undefined) return `it answered ${types}`.length <= 120 ? `it answered ${types}` : `it answered ${types.split(", ")[0]!}`;
  if (error.code === "GITHUB_NOT_CONNECTED") return "the Rovara GitHub app does not have the access it needs";
  if (/out of draft/u.test(error.message)) return "it left the pull request a draft";
  return "it returned an error";
}

/**
 * MARK-READY: whether Rovara would take this pull request out of draft (`wants`: it waits for the merge, on a head that is Rovara's, and the autonomy allows it where there is no CI) and, when a draft waiting for that is
 * held, the hold. A hold is logged when it first appears on the item (not on every pass), with the fixed words of which condition held it.
 */
async function assessReady(
  deps: Pick<MergeTrackingDependencies, "autonomy" | "autonomyBinding" | "log">,
  input: {
    task: TrackedTask & { workflow: WorkflowSnapshot }; pullRequest: { number: number; headSha?: string | undefined }; status: ChangeRequestStatus; early: Pick<MergeTrackingItem, "readyAt" | "headByRovara" | "checksEverSeen">;
    ci: MergeTrackingItem["ci"]; ciMode: ProjectCiMode; recordedHead: string | undefined; priorHold: ReadyHold | undefined;
  },
): Promise<{ wants: boolean; hold?: ReadyHold }> {
  const { task, pullRequest, status, early, ci, ciMode } = input;
  const waits = status.state === "open" && early.readyAt === undefined
    // A draft is taken out of draft only where the mode allows it, and never on a `none` read of a head whose pull request had checks before (the repository has CI whose checks stopped reporting: that is not "no CI at all"); a pull request that is not a draft (the host refuses drafts, or a person marked it ready) cannot be kept back, so it gets its reviewers on passing CI or no CI.
    && (status.draft ? ciAllowsReady(ci, ciMode) && !(ci === "none" && early.checksEverSeen) : ciAllowsMerge(ci))
    && task.workflow.stage === "WAIT_FOR_MERGE" && task.workflow.state === "WAITING";
  const noted = (hold: ReadyHold, event: string, logged: Record<string, string | number>): { wants: false; hold: ReadyHold } => {
    if (input.priorHold?.reason !== hold.reason) deps.log?.(event, { taskId: task.taskId, number: pullRequest.number, ...logged });
    return { wants: false, hold };
  };
  if (!waits) return { wants: false };
  if (!early.headByRovara) {
    if (!status.draft) return { wants: false };
    // The head is not one Rovara recorded pushing: a person's push, or no record of Rovara's (`recordedHeadOf` answers nothing for a record that is missing or was seen changed outside Rovara).
    return noted({ reason: "head_not_rovara" }, "merge_tracking.ready_held_head", { reason: "head_not_rovara", detail: input.recordedHead === undefined && pullRequest.headSha === undefined ? "no head recorded" : "head differs from the recorded one" });
  }
  if (!(status.draft && ci === "none" && ciMode !== "sandbox_only")) return { wants: true };
  const autonomy = await autonomyAllowsReady(deps, task);
  return autonomy.allowed ? { wants: true } : noted(autonomy.hold, "merge_tracking.ready_held_autonomy", autonomy.logged);
}

/** A fresh read of the task (never the row's earlier read): it is open and still waits for its merge. A read that fails is not "still waits". */
async function stillWaitsFresh(deps: Pick<MergeTrackingDependencies, "loadTask" | "loadTaskFresh">, taskId: string): Promise<boolean> {
  const fresh = await (deps.loadTaskFresh ?? deps.loadTask)(taskId).catch(() => undefined);
  return fresh !== undefined && fresh.closedAt === undefined && fresh.releasedAt === undefined && fresh.workflow?.stage === "WAIT_FOR_MERGE" && fresh.workflow.state === "WAITING";
}

/** The source of a host that stores the standing but writes no Check (the `summaryCheck` gate off). */
const STANDING_ONLY: SummaryCheckSource = { enabled: () => false };
const UNREAD_FACTS: StandingTaskFacts = { proof: { kind: "unread" }, pullRequestsReady: false, growthOwed: true, noCi: false, unreadAll: true };

/** A rerun of the builder's own tests for the candidate that did not all pass: the standing is never Ready. Nothing for a rerun that passed, none, or one for an earlier candidate. */
export function agentRerunOf(workflow: WorkflowSnapshot): "failed" | "partly" | undefined {
  const verification = workflow.verification;
  if (verification === undefined || verification.candidateDigest !== workflow.candidate?.digest) return undefined;
  const outcome = agentRerunOutcome(verification);
  return outcome === "failed" || outcome === "partly" ? outcome : undefined;
}

/** Reads within `PROOF_READ_MAX_MS`, or `fallback`: a read that fails or stalls is no answer. Never throws. */
async function withinProofTime<T>(read: () => Promise<T>, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    read().catch(() => fallback),
    new Promise<T>((resolve) => { timer = setTimeout(() => resolve(fallback), PROOF_READ_MAX_MS); }),
  ]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
}

/**
 * Batch A L1: the head's merge standing (`computeMergeStanding`), from the facts read once for this pull request pass. Undefined when they could not be read: no answer (the stored standing and the Check stay as they were).
 * A Rovara problem or a full suite the host's Check source reports is part of it (`SummaryCheckSource.facts`); a source that throws is a Rovara problem, never a guess.
 */
async function headStandingOf(
  deps: MergeTrackingDependencies,
  input: { task: TrackedTask & { workflow: WorkflowSnapshot; orgId: OrgId }; pullRequest: { repositoryId: string; number: number }; status: ChangeRequestStatus; ci: MergeTrackingItem["ci"]; noCiReason?: NoCiReason | undefined; ciMode: ProjectCiMode; judged: boolean; headByRovara: boolean },
): Promise<{ standing: MergeStanding | undefined; demote?: (prior: MergeStanding) => MergeStanding | undefined }> {
  const { task, pullRequest, status } = input;
  if (deps.standingFacts === undefined) return { standing: undefined };
  const taskFacts = await withinProofTime(() => deps.standingFacts!(task), UNREAD_FACTS);
  const asked = deps.summaryCheck?.facts === undefined ? undefined
    : await withinProofTime<{ read: Awaited<ReturnType<NonNullable<SummaryCheckSource["facts"]>>> } | "failed">(async () => ({ read: await deps.summaryCheck!.facts!({ task, repositoryId: pullRequest.repositoryId, number: pullRequest.number, headSha: status.headRevision }) }), "failed");
  const extra = asked === undefined || asked === "failed" ? undefined : asked.read;
  const problem = asked === "failed" ? "rovara_problem" as const : extra?.problem ?? (input.headByRovara ? undefined : "not_run" as const);
  const taskWaits = task.closedAt === undefined && task.releasedAt === undefined && task.workflow.stage === "WAIT_FOR_MERGE" && task.workflow.state === "WAITING";
  const { unreadAll, ...readFacts } = taskFacts;
  const facts: MergeStandingFacts = {
    ...readFacts, taskWaits, judged: input.judged, ci: input.ci, ...(input.noCiReason === undefined ? {} : { noCiReason: input.noCiReason }), ciMode: input.ciMode, fullSuite: extra?.fullSuite ?? "not_needed",
    ...(problem === undefined ? {} : { problem }), ...(agentRerunOf(task.workflow) === undefined ? {} : { agentRerun: agentRerunOf(task.workflow) }),
  };
  const standing = computeMergeStanding(facts);
  // The proof could not be read: a stored Ready of this head is still withdrawn by what was read (the task-wide facts only when they were read: `unreadAll`: a failed read of all of them).
  return standing !== undefined ? { standing } : { standing, demote: (prior) => demotedStanding(prior, { ...facts, taskFactsRead: unreadAll !== true }) };
}

/**
 * Whether a change that grew still owes the higher level's reviews at the heads its open pull requests have now (`growthOwedOf`, with this pull request at the head the code host shows): the merge card says "running the standard
 * checks" and Merge refuses until they are on the record, so nothing may say "ready" before that (`readyAt`, the `pr_ready` milestone). A read that fails is owed: the next pass asks again.
 */
async function readyToSayOf(readyNow: boolean, deps: MergeTrackingDependencies, task: TrackedTask & { workflow: WorkflowSnapshot; orgId: OrgId }, pullRequest: { repositoryId: string; number: number }, status: ChangeRequestStatus, saidBefore: boolean): Promise<boolean> {
  if (!readyNow || await growthOwedAt(deps.store, task, pullRequest, status)) return false;
  // Said for the first time: only on a fresh read of a task that still waits (the row's one read of the record may be seconds old, and a person's stop or the worker's callback may have closed it since).
  return saidBefore || await stillWaitsFresh(deps, task.taskId);
}
async function growthOwedAt(store: MergeTrackingDependencies["store"], task: TrackedTask & { workflow: WorkflowSnapshot; orgId: OrgId }, pullRequest: { repositoryId: string; number: number }, status: ChangeRequestStatus): Promise<boolean> {
  if (owedLevelOf(task.workflow) === undefined) return false;
  try {
    const others = (await readMergeTracking(store, task.taskId, task.orgId)).filter((item) => item.repositoryId !== pullRequest.repositoryId || item.number !== pullRequest.number);
    const here = { repositoryId: pullRequest.repositoryId, number: pullRequest.number, headSha: status.headRevision, state: status.state };
    return growthOwedOf(task.workflow, [...others, here]) !== undefined;
  } catch {
    return true;
  }
}

/**
 * Follows every pull request of the task once: reads GitHub, keeps the tracking items, marks a draft ready for review and asks for the project's reviewers, and runs
 * `nextMergeAction`. Returns `gone` for a task that is closed, finished, not tracked or has no org, `changed` when an item or the workflow was written, else `unchanged`.
 */
/** The held pull requests a person marked ready on the code host, logged once each (per process). */
const heldNotDraftLogged = new Set<string>();
/** MR4: the pull request heads whose failing CI was kept out of the fix loop, logged once each (per process). */
const ciWaitsLogged = new Set<string>();
function noteCiWaits(deps: Pick<MergeTrackingDependencies, "log">, task: { taskId: string }, number: number, head: string): void {
  const key = `${task.taskId}#${String(number)}#${head}`;
  if (ciWaitsLogged.has(key)) return;
  if (ciWaitsLogged.size > 1_000) ciWaitsLogged.clear();
  ciWaitsLogged.add(key);
  deps.log?.("merge_tracking.ci_failure_waits_for_provider", { taskId: task.taskId, number });
}

export async function trackPullRequest(deps: MergeTrackingDependencies, taskId: string): Promise<TrackResult> {
  return (await trackTask(deps, taskId)).result;
}

/** The failures that mean "the pass ran out of allowance at this pull request" (not a fault of the pull request): the cursor stays on it. */
const CURSOR_CUTS: ReadonlySet<PassFailureClass> = new Set(["request_cap", "pass_allowance"]);

/**
 * Where a pass the job's allowance cut resumes: at the pull request `at` it was working on (the ones before it were read, committed or skipped), or the one after it when that one's commit was begun. Undefined when nothing
 * was cut. The cut shows as a thrown allowance error, or in the job's progress: a step that met the cut often swallowed it (a read that failed reads as nothing).
 */
function resumeAtOf(deps: Pick<MergeTrackingDependencies, "jobProgress">, at: number, before: { commits: number } | undefined, error?: unknown): number | undefined {
  const after = deps.jobProgress?.();
  if (!((error !== undefined && CURSOR_CUTS.has(failureClassOf(error))) || after?.cut === true)) return undefined;
  return at + (before !== undefined && after !== undefined && after.commits > before.commits ? 1 : 0);
}

export async function trackTask(deps: MergeTrackingDependencies, taskId: string): Promise<TrackOutcome> {
  const first = await deps.loadTask(taskId);
  if (first === undefined || first.closedAt !== undefined || first.releasedAt !== undefined || first.orgId === undefined || !tracksMerge(first.workflow)) {
    // TE-B4: Rovara stops following the task, so a Check of it still in progress is finished as neutral (a required Check must not hang).
    if (first?.orgId !== undefined && deps.summaryCheck !== undefined) {
      await stopSummaryChecks({ store: deps.store, now: deps.now, source: deps.summaryCheck, repository: (project, revision, repositoryId, orgId) => deps.repository(project, revision, repositoryId, orgId), scope: (orgId) => deps.scope(orgId), ...(deps.log === undefined ? {} : { log: (event: string, logged: Record<string, unknown>) => deps.log?.(event, logged) }) }, { ...first, orgId: first.orgId });
    }
    return { result: "gone", anyNotOpen: false };
  }
  const orgId = first.orgId;
  const settings = await deps.settings.read(orgId, first.project);
  const listed = [...(first.workflow.pullRequests ?? [])].sort((left, right) => left.repositoryId.localeCompare(right.repositoryId) || left.number - right.number);
  // A pass that ran out of requests part-way starts the next one at the pull request it stopped at, so the rest is reached, not read again from the first.
  const rowKey = recoveryRowKey(taskId);
  const row = await deps.store.get(rowKey);
  const openedAt = openedAtOf(row);
  const cursor = typeof row?.["trackingCursor"] === "number" && Number.isInteger(row["trackingCursor"]) && row["trackingCursor"] >= 0 && row["trackingCursor"] < listed.length ? row["trackingCursor"] : 0;
  // The pass that resumes reads only from the pull request it stopped at to the end: the ones before it were read by the pass that stopped.
  const pullRequests = listed.slice(cursor);
  const budget = deps.budget === undefined ? undefined : rowBudget(deps.budget, trackingRequestCap(pullRequests.length));
  const standings = new Map<string, Promise<RepositoryStanding>>();
  const setCursor = async (value: number): Promise<void> => {
    if (row === undefined || (row["trackingCursor"] ?? 0) === value) return;
    await (deps.cursorStore ?? deps.store).update({ key: rowKey, ops: [change.set(["trackingCursor"], value)], condition: when.present() }).catch(() => undefined);
  };
  let changed = false;
  let anyNotOpen = false;
  let recheckAt: number | undefined;
  // A step the job's allowance cut leaves the cursor on the pull request it was working on (see `resumeAtOf`), then fails as it did.
  const guarded = async <T>(position: number, before: { commits: number } | undefined, step: () => Promise<T>): Promise<T> => {
    try {
      return await step();
    } catch (error) {
      const resume = resumeAtOf(deps, cursor + position, before, error);
      if (resume !== undefined) await setCursor(resume);
      throw error;
    }
  };
  let cutAt: number | undefined;
  // The standing of each pull request is stored in the middle of its own turn, from the task's tracking items as they stand then: a pull request read BEFORE another one that changed in this pass was stated from that other's
  // old item (a task whose pull requests became ready one after the other read "Review needed: something else holds this pull request" until its next pass). Once the loop is done, the ones before the last that changed are stated again.
  const restates: Array<{ restate: () => Promise<void>; changed: boolean }> = [];
  for (const [position, listedPullRequest] of pullRequests.entries()) {
    // The task is read again at each pull request (a cut there leaves the cursor on this pull request too).
    const before = deps.jobProgress?.();
    const task = await guarded(position, before, () => deps.loadTask(taskId));
    if (task === undefined || task.closedAt !== undefined || task.releasedAt !== undefined || task.orgId !== orgId || !tracksMerge(task.workflow)) return { result: changed ? "changed" : "gone", anyNotOpen };
    const pullRequest = task.workflow.pullRequests?.find((entry) => entry.repositoryId === listedPullRequest.repositoryId && entry.number === listedPullRequest.number);
    if (pullRequest === undefined) continue;
    const seen: PassSeen = {};
    // The pass was cut at this pull request (its request allowance, or the job's own allowance: its store cap, the commit's reserve): the next pass starts HERE, not at the first pull request again, so a task whose job
    // always runs out on a pull request still reaches the ones after it over successive jobs. The ones before it were read, committed or skipped by this pass.
    const tracked = { ...task, orgId, workflow: task.workflow };
    const one = await guarded(position, before, () => trackOne(deps, tracked, pullRequest, settings, budget, standings, seen, openedAt));
    // A cut that a step swallowed (a read that failed reads as nothing): the pass stops here, and the next one starts at this pull request (or the next, if this one's commit was begun), not at the first.
    cutAt = resumeAtOf(deps, cursor + position, before);
    changed ||= one.changed;
    restates.push({ restate: one.restate, changed: one.changed });
    anyNotOpen ||= one.notOpen;
    if (one.recheckAt !== undefined) recheckAt = recheckAt === undefined ? one.recheckAt : Math.min(recheckAt, one.recheckAt);
    // Reminders for the reviewers (Task 18): from what this pass read, with no GitHub request of their own; a failure there is theirs and never fails the pass.
    if (seen.item !== undefined) {
      const reminded = await deps.hooks?.remind?.({
        task: { ...task, orgId, workflow: task.workflow }, pullRequest: { repositoryId: pullRequest.repositoryId, number: pullRequest.number, url: pullRequest.url }, item: seen.item, requested: seen.requestedReviewerIds ?? [],
      }).catch((error: unknown) => {
        deps.log?.("merge_tracking.remind_failed", { taskId, error: error instanceof Error ? error.name : "unknown" });
        return undefined;
      });
      if (reminded?.recheckAt !== undefined) recheckAt = recheckAt === undefined ? reminded.recheckAt : Math.min(recheckAt, reminded.recheckAt);
    }
    // An action changed the workflow: the other pull requests are decided on the next pass, from the workflow as it now is.
    if (one.acted || cutAt !== undefined) break;
  }
  await setCursor(cutAt !== undefined && cutAt < listed.length ? cutAt : 0);
  // Not after a cut (the job's allowance is spent: those are stated by the pass that reads them next).
  if (cutAt === undefined) await restateEarlier(deps, taskId, restates);
  // The replies a landed push of an automatic comment fix left to send: a courtesy, so a failure is logged and never fails the pass (a rate limit goes up to the sweep).
  if (deps.sendFeedbackReplies !== undefined) {
    const fresh = await deps.loadTask(taskId);
    if (fresh !== undefined && fresh.closedAt === undefined && fresh.orgId === orgId) {
      await deps.sendFeedbackReplies({ ...fresh, orgId }, budget).catch((error: unknown) => {
        if (rateLimitRetryAt(error) !== undefined) throw error;
        deps.log?.("merge_tracking.replies_failed", { taskId, error: error instanceof Error ? error.name : "unknown" });
      });
    }
  }
  return { result: changed ? "changed" : "unchanged", anyNotOpen, ...(recheckAt === undefined ? {} : { recheckAt }) };
}

/** The pull requests read before the last one that changed in this pass, stated again from the items as they are now (best effort, as the standing is in its own turn). */
async function restateEarlier(deps: Pick<MergeTrackingDependencies, "log">, taskId: string, read: ReadonlyArray<{ restate: () => Promise<void>; changed: boolean }>): Promise<void> {
  const lastChanged = read.map((entry) => entry.changed).lastIndexOf(true);
  for (const entry of read.slice(0, Math.max(lastChanged, 0))) {
    await entry.restate().catch((error: unknown) => { deps.log?.("merge_standing.restate_failed", { taskId, error: error instanceof Error ? error.name : "unknown" }); });
  }
}

/** What a pass saw of one pull request that the reminders of reviewers (nudges.ts) need: the tracking item as it is stored when the pass ends, and who GitHub lists as asked for a review. */
interface PassSeen {
  item?: MergeTrackingItem;
  requestedReviewerIds?: string[];
}

/** L4-LM1c: the requests the person's-edit receiver may spend in one pass (the commits it walks, a page or two each), inside the pass's own allowance. */
export const HUMAN_EDIT_REQUESTS_MAX = 30;

/** The receiver of a person's push, held to its own small allowance. Its failure never fails the pass; the host's rate limit and the pass's spent allowance do go up. */
async function tellHumanEdit(deps: MergeTrackingDependencies, input: { task: TrackedTask & { workflow: WorkflowSnapshot; orgId: OrgId }; pullRequest: NonNullable<WorkflowSnapshot["pullRequests"]>[number]; repository: { url: string; codeHost: CodeHost; scope: HostScope }; base: string; head: string; headRef: string; budget: MergeReadBudget | undefined }): Promise<void> {
  let used = 0;
  let exhausted = false;
  const own: PageBudget = {
    beforeRequest: () => {
      if (used >= HUMAN_EDIT_REQUESTS_MAX) { exhausted = true; throw new TrackingRequestCapError(); }
      used += 1;
      input.budget?.beforeRequest();
    },
  };
  try {
    await deps.humanEdit!({ task: input.task, pullRequest: { repositoryId: input.pullRequest.repositoryId, number: input.pullRequest.number, url: input.pullRequest.url }, repository: input.repository, base: input.base, head: input.head, headRef: input.headRef, budget: own });
  } catch (error) {
    // The receiver ran out of its OWN allowance: it is told again on the next pass. The pass's allowance, or the host's rate limit, is the pass's to stop on.
    if (exhausted && error instanceof TrackingRequestCapError) { deps.log?.("merge_tracking.human_edit_allowance", { taskId: input.task.taskId }); return; }
    if (error instanceof TrackingRequestCapError || rateLimitRetryAt(error) !== undefined || (error instanceof Error && error.name === "GithubBudgetExhaustedError")) throw error;
    deps.log?.("merge_tracking.human_edit_failed", { taskId: input.task.taskId, error: error instanceof Error ? error.name : "unknown" });
  }
}

/** The "waiting on you" rows of the workflow change a pass makes (none when it makes none, or the host has no decision index). */
async function decisionItemsOf(deps: MergeTrackingDependencies, task: { taskId: string; workflow: WorkflowSnapshot }, next: WorkflowSnapshot | undefined): Promise<TransactItem[]> {
  return next === undefined || deps.decisionItems === undefined ? [] : await deps.decisionItems(task, task.workflow, next);
}

/** The version of the item this pass writes: one above the one it read, or above the stored one that could not be read. */
const versionAfter = (current: MergeTrackingItem | undefined, replacing: UnreadableTracking | undefined): number => (current === undefined ? replacing?.nextVersion ?? 1 : current.version + 1);

/**
 * An item that is stored and cannot be read is replaced (with what is still readable of it kept), never left to stick the pull request (`unreadableTrackingOf`); none for a readable one. One that holds a merge claim
 * that cannot be read is not touched: the pass fails and says why.
 */
function replacementOf(current: MergeTrackingItem | undefined, stored: Record<string, unknown> | undefined, task: { taskId: string; orgId: OrgId }): UnreadableTracking | undefined {
  const replacing = current === undefined ? unreadableTrackingOf(stored, task.orgId, task.taskId) : undefined;
  if (replacing?.claimUnreadable === true) throw agentXError("RUNTIME_UNAVAILABLE", "the tracking item holds a merge claim that cannot be read");
  return replacing;
}

async function trackOne(
  deps: MergeTrackingDependencies,
  task: TrackedTask & { workflow: WorkflowSnapshot; orgId: OrgId },
  pullRequest: NonNullable<WorkflowSnapshot["pullRequests"]>[number],
  settings: CodeSettings,
  budget: MergeReadBudget | undefined,
  standings: Map<string, Promise<RepositoryStanding>>,
  seen: PassSeen,
  openedAt?: number,
): Promise<{ changed: boolean; notOpen: boolean; acted: boolean; recheckAt?: number; /** States the head's standing again from the items as they are then (`trackTask`). */ restate: () => Promise<void> }> {
  // The code host is the one the repository's record names (an unknown kind is refused here, before anything is read).
  const home = await deps.repository(task.project, task.startingRevision, pullRequest.repositoryId, task.orgId);
  if (home === undefined) throw agentXError("CONFIG_INVALID", "the pull request's repository is not in the task's project");
  const { url, codeHost } = home;
  const repositoryKey = requireRepositoryKey(providerOf(codeHost), url);
  // The pull request must be the one Rovara linked to this task, in this repository of the pinned project: nothing a webhook or a read says moves it.
  const linked = await deps.links.find({ hostKind: providerOf(codeHost), connectionKind: codeHost.kind, repositoryAddress: url, id: String(pullRequest.number) });
  if (linked === undefined || linked.taskId !== task.taskId || linked.repositoryId !== pullRequest.repositoryId || linked.url !== pullRequest.url) {
    throw agentXError("CONFIG_INVALID", "the pull request is not linked to this task");
  }
  const scope = deps.scope(task.orgId);
  const ref = changeRequestRef(url, pullRequest.number);
  // TE-B4: Rovara's own "Rovara" Check is never read as the customer's CI (no fix loop on it, no wait on itself when a person makes it required).
  // Batch A L1: what GitHub shows of Rovara's own Check on the head is kept before it is dropped from the CI reading: the stored standing is compared with it, so a Check that drifted is repaired.
  const ownSource = await ownCheckSourceOf(codeHost, scope);
  const rawStatus = await codeHost.changeRequestStatus(ref, scope, budget);
  const observedCheck = observedOwnCheck(rawStatus, ownSource);
  const status = withoutOwnRovaraCheck(rawStatus, ownSource);
  if (status.id !== String(pullRequest.number)) throw agentXError("RUNTIME_UNAVAILABLE", "GitHub answered for another pull request");
  seen.requestedReviewerIds = status.requestedReviewerIds ?? [];
  const priorStored = await readTrackingItem(deps.store, task.taskId, pullRequest.repositoryId, pullRequest.number);
  const priorRead = trackingItemOf(priorStored, task.orgId, task.taskId);
  // One lookup for each person a pass asks about, whoever asks (the reviews, or the rule for a feedback round): the answer carries the permission and, where GitHub says it, the kind of account.
  const standingOn = async (repositoryId: string, login: string): Promise<RepositoryStanding> => {
    // The repository of this pull request is known; another repository of the task is looked up as the task's project pins it.
    const on = repositoryId === pullRequest.repositoryId ? home : await deps.repository(task.project, task.startingRevision, repositoryId, task.orgId);
    if (on === undefined) throw agentXError("CONFIG_INVALID", "the repository is not in the task's project");
    const key = `${requireRepositoryKey(providerOf(on.codeHost), on.url)}:${login.toLowerCase()}`;
    let found = standings.get(key);
    if (found === undefined) {
      found = on.codeHost.standing({ url: on.url }, { login }, scope, budget).then((read): RepositoryStanding => ({ permission: read.permission, accountType: read.accountType }));
      standings.set(key, found);
    }
    return found;
  };
  const standing = (login: string): Promise<RepositoryStanding> => standingOn(pullRequest.repositoryId, login);
  const permission = async (login: string): Promise<"admin" | "write" | "read" | "none"> => (await standing(login)).permission;
  const recordedHead = await deps.recordedHead?.(task.workspaceId, pullRequest.repositoryId, pullRequest.number);
  const now = deps.now();
  // What this pass reads its CI waits and the item's other facts from: the stored item, with the waits of an earlier life started over when the pull request was opened again (`afterReopening`).
  const prior = afterReopening(priorRead, status, now);
  // Owner decision D1 (branch writers): a head that is NOT one of the commits Rovara itself recorded pushing makes the branch a person's, for good. The fact is strict (the workflow's recorded head or the
  // pull request record's), never `headByRovara`, which reads "mine" while a Rovara push is pending. It is written before anything else is decided from the pass, and a failure to write it fails the
  // pass (it is tried again): a branch whose person-push was not recorded could be force-pushed over later.
  if (status.headRevision !== pullRequest.headSha && (recordedHead === undefined || status.headRevision !== recordedHead)) {
    const details = await codeHost.getChangeRequest(ref, scope);
    await noteBranchHead(deps.store, { orgId: task.orgId, repositoryId: pullRequest.repositoryId, branch: details.sourceBranch }, { headIsRecordedRovaraPush: false, now: new Date(now).toISOString() });
    const base = recordedHead ?? pullRequest.headSha;
    if (deps.humanEdit !== undefined && status.state === "open" && base !== undefined) {
      // After the strict fact is written: a person's head is told to learning, with the commit Rovara last pushed as the base. Never fails the pass; a host's "slow down" and a spent pass allowance go up.
      await tellHumanEdit(deps, { task, pullRequest, repository: { url, codeHost, scope }, base, head: status.headRevision, headRef: details.sourceBranch, budget });
    }
  }
  // TE-E0 option A: the customer's marked checks, read once a pass. Settings that cannot be read are logged and treated as none (today's behaviour), never guessed.
  const read = await readEvidenceSettings(deps, task);
  // Settings that could not be read are not "nothing marked": the pass is tried again rather than run as if no check were the customer's real one.
  if (read === SETTINGS_UNKNOWN) throw agentXError("RUNTIME_UNAVAILABLE", "the project's CI evidence settings could not be read");
  // Hosted: the base branch's required checks are the ones to follow when the customer marked none (ci-evidence/required-checks.ts).
  const evidence = settingsWithRequiredMarked(read, deps.ciEvidence !== undefined, status.requiredChecks, status.checks);
  const marked = evidence === undefined || evidence.markedChecks.length === 0 ? undefined : evidence.markedChecks;
  const reviewsOf = (reviews: ReviewReading) => deriveTrackingFields({ task, pullRequest, status, prior, recordedHead, reviews, now, ...(marked === undefined ? {} : { marked }), ...(openedAt === undefined ? {} : { openedAt }) });
  // What does not depend on the reviews comes first: whether to mark ready needs only the checks and the head. The effects come before the reviews' permission lookups so
  // that a pass that runs out of requests there has already done what it could.
  const early = reviewsOf({ review: "not_requested" });
  const ci = trackedCiOf(status, prior, {
    checksEverSeen: early.checksEverSeen, lastRovaraPushAt: early.lastRovaraPushAt === undefined ? undefined : Date.parse(early.lastRovaraPushAt), now,
    unreadableSince: early.ciUnreadableSince === undefined ? undefined : Date.parse(early.ciUnreadableSince),
    headByRovara: early.headByRovara, missingSince: early.ciMissingSince === undefined ? undefined : Date.parse(early.ciMissingSince),
    ...(marked === undefined ? {} : { marked }),
  });
  const ciMode = await (deps.ciMode?.(task) ?? DEFAULT_CI_MODE);

  // Ready for review (question 8): a draft whose counted checks pass (or that has none to wait for), on a head that is Rovara's, is taken out of draft, and the project's
  // reviewers are asked unless GitHub already lists some. A pull request that was never a draft is treated alike: the reviewers are asked and `readyAt` says when.
  // GitHub refusing one of the two (a missing permission, an error) leaves that step undone and the item still written; a rate limit or a spent allowance goes on up.
  // Only while the task waits for the merge with nothing being changed or checked: a pull request whose code is being fixed, or merged with its base and not yet checked and reviewed again (lane L10, owner
  // decision b), is not called ready, whatever its CI says.
  // MARK-READY: no CI at all, so Rovara's own checks are all there is. Where a project's autonomy is "suggest" (or cannot be read) Rovara does not take such a draft out of draft: a person does.
  // Why a draft is held (the autonomy, a head that is not Rovara's, GitHub refusing) is recorded on the item and logged, so the task page and the job's logs can say it.
  const assessed = await assessReady(deps, { task, pullRequest, status, early, ci: ci.ci, ciMode, recordedHead, priorHold: prior?.readyHold });
  const wantsReady = assessed.wants;
  const hold: { current?: ReadyHold | undefined } = { current: assessed.hold };
  // A change that grew to risky stays a draft until a person keeps it and the risky reviews pass: it is not marked ready, and one a person marked ready on the code host is noted (it cannot be undone from here).
  // A task that skipped planning is also held until its tier, its reviewer's questions and any grown review are on the record for the head the host shows (never ready on a stale or untiered head).
  const scopeHeld = deps.readyHold === undefined ? false : await deps.readyHold(task, { repositoryId: pullRequest.repositoryId, headSha: status.headRevision }).catch(() => true);
  // MR3b: a pull request that depends on a repository that is still waiting, after another was merged ahead of it, stays a draft until that repository merges. Only asked of a draft that would be taken out of draft.
  const held = scopeHeld || (wantsReady && status.draft && await orderHoldsReady(deps, task, pullRequest.repositoryId));
  const heldKey = `${task.taskId}#${String(pullRequest.number)}#${status.headRevision}`;
  if (held && status.state === "open" && !status.draft && !heldNotDraftLogged.has(heldKey)) {
    if (heldNotDraftLogged.size > 1_000) heldNotDraftLogged.clear();
    heldNotDraftLogged.add(heldKey);
    deps.log?.("merge_tracking.held_pull_request_not_draft", { taskId: task.taskId, number: pullRequest.number });
  }
  let readyNow = false;
  let asked = false;
  let markedReady = false;
  const attempt_ = async (step: () => Promise<unknown>, what: string, refusedBy?: (error: AgentXError) => void): Promise<boolean> => {
    try {
      await step();
      return true;
    } catch (error) {
      if (!isAgentXError(error) || error.code === "CONFIG_INVALID") throw error;
      deps.log?.("merge_tracking.step_refused", { taskId: task.taskId, number: pullRequest.number, step: what, code: error.code, detail: refusalDetailOf(error) });
      refusedBy?.(error);
      return false;
    }
  };
  if (wantsReady && !held) {
    // A host that cannot take a change request out of draft leaves it a draft: it is never read as ready.
    const markReady = codeHost.markReady?.bind(codeHost);
    const drafted = !status.draft || (markReady !== undefined && await attempt_(() => markReady(ref, scope, budget), "mark_ready", (error) => { hold.current = { reason: "mark_ready_refused", detail: refusalDetailOf(error) }; }));
    if (drafted) {
      markedReady = status.draft;
      if (settings.codeReviewers.length > 0 && status.requestedReviewers === 0 && early.reviewersRequestedAt === undefined) {
        const requestReviewers = codeHost.requestReviewers?.bind(codeHost);
        asked = requestReviewers !== undefined && await attempt_(() => requestReviewers(ref, settings.codeReviewers, scope, budget), "request_reviewers");
      }
      readyNow = true;
    }
  }

  // Ready for review is not "ready" while a grown change still owes its higher level's reviews on this head: the pull request may leave draft and get its reviewers, but `readyAt` and the `pr_ready` milestone wait until the
  // reviews are on the record (beta 2026-12-15 E2E-1215b: "ready" was said, and counted, while the card still said "running the standard checks"). The pass after the tier pass records them (it wakes the row) says it.
  // A decision that must be fresh: "ready" is said (and stamped) only on a fresh read of the task that still waits. The row's one read of the record may be seconds old, and a person's stop or the worker's callback may have closed it since.
  const readyToSay = await readyToSayOf(readyNow, deps, task, pullRequest, status, prior?.readyAt !== undefined);

  // The reviews: each reviewer's permission is looked up (once a pass); a pass that runs out of requests here reads the reviews as asked-for and not decided (never approved),
  // writes the item, and then tries again.
  let capped = false;
  const reviews = await readReviews(status, {
    requested: status.requestedReviewers > 0 || asked || prior?.reviewersRequestedAt !== undefined, permission,
  }).catch((error: unknown) => {
    if (!(error instanceof TrackingRequestCapError)) throw error;
    capped = true;
    return { review: "requested" as const };
  });
  const fields = reviewsOf(reviews);
  // The host has not said whether its rules let this merge (GitHub computes it lazily): read again soon, so a card that says "not ready" for that reason does not wait a whole sweep.
  Object.assign(ci, hostRecheck(ci.recheckAt, fields.hostHold, status.state, now));
  if (markedReady) fields.draft = false;
  if (hold.current !== undefined && !readyNow) fields.readyHold = hold.current;
  // TE-E0 option A: each marked check's entry for this head, on its own clock; the decision the CI slot needs when one failed or timed out; the results that landed on this pass, told once after the commit.
  const pipeline = evidence === undefined || marked === undefined ? undefined : await ciEvidencePass({
    settings: evidence, status, prior, fields, now, runner: home.checkRunner, ref, repository: { url }, scope, budget, store: deps.store, task, pullRequest, host: codeHost,
    ...(deps.reportParser === undefined ? {} : { reportParser: deps.reportParser }),
    ...(baseCommitOf(task.workflow, pullRequest.repositoryId) === undefined ? {} : { baseCommit: baseCommitOf(task.workflow, pullRequest.repositoryId) }),
    roundsUsed: workflowFixRounds(task.workflow).ci, ...(deps.log === undefined ? {} : { log: (event: string, logged: Record<string, unknown>) => deps.log?.(event, logged) }),
  });
  if (pipeline !== undefined) {
    Object.assign(fields, pipeline.fields);
    if (pipeline.recheckAt !== undefined) ci.recheckAt = ci.recheckAt === undefined ? pipeline.recheckAt : Math.min(ci.recheckAt, pipeline.recheckAt);
  }
  // L4-EVCI: the customer's own eval check, when a maintainer named one at setup. Advisory only: it is read after the marked checks and never held for, fixed, commented on or fed to the Check; it only says its
  // result in the description (and on the ready line below). Nothing named: nothing read, and the item is what it was.
  const evalPass = evidence?.evalCheck === undefined ? undefined : await evalCiPass({
    eval: evidence.evalCheck, settings: evidence, status, prior, fields, now, runner: home.checkRunner, ref, repository: { url }, scope, budget, ...(deps.reportParser === undefined ? {} : { reportParser: deps.reportParser }),
    describe: (line) => writeEvalDescription({ host: codeHost, store: deps.store, companyId: task.orgId, workspaceId: task.workspaceId, repositoryId: pullRequest.repositoryId, number: pullRequest.number, ref, scope, budget, now: deps.now }, line),
    ...(deps.log === undefined ? {} : { log: (event: string, logged: Record<string, unknown>) => deps.log?.(event, logged) }),
  });
  if (evalPass !== undefined) {
    Object.assign(fields, evalPass.fields);
    if (evalPass.recheckAt !== undefined) ci.recheckAt = ci.recheckAt === undefined ? evalPass.recheckAt : Math.min(ci.recheckAt, evalPass.recheckAt);
  }

  // Track record (best effort, after the item is written, never changes the pass): what this pass saw of the code the candidate published (its head; its checks on that head), a person's first
  // request for changes (about the candidate whose head the review is on), and a round of fixes started from people's comments. A close is not scored here (it may be reopened), and a merge is scored
  // where it is recorded (the webhook path), which also has the merge commit.
  // Batch A L1: the head's ONE merge standing, computed once from what this pass wrote, stored on the head's record, and the "Rovara" Check kept showing it (best effort: it never fails the pass). Its task-wide facts are
  // read from the task's tracking items as they stand when it runs, so a task with several pull requests states the earlier ones again once a later one of the pass changed (`trackTask`).
  const restateStanding = async (): Promise<void> => {
    const judged = (readyToSay || fields.readyAt !== undefined) && task.workflow.stage === "WAIT_FOR_MERGE" && task.workflow.state === "WAITING";
    const { standing, demote } = await headStandingOf(deps, { task, pullRequest, status, ci: ci.ci, noCiReason: ci.noCiReason, ciMode, judged, headByRovara: fields.headByRovara });
    await syncSummaryCheck({
      store: deps.bookStore ?? deps.store, now: deps.now, source: deps.summaryCheck ?? STANDING_ONLY,
      stillWaits: () => stillWaitsFresh(deps, task.taskId),
      ...(deps.log === undefined ? {} : { log: (event: string, logged: Record<string, unknown>) => deps.log?.(event, logged) }),
    }, {
      task, pullRequest, codeHost, repositoryUrl: url, scope, budget, status: { headRevision: status.headRevision, draft: status.draft && !markedReady, state: status.state }, standing, ...(demote === undefined ? {} : { demote }), observed: observedCheck,
    });
  };
  const observeOutcomes = async (): Promise<void> => {
    if (deps.hooks?.observe !== undefined) {
      try {
        await deps.hooks.observe({ task, pullRequest, fields, prior, now, permissionOf: permission, status, ci: ci.ci });
      } catch (error) {
        deps.log?.("outcomes.observe_failed", { taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" });
      }
    }
    await restateStanding();
    // Owner 2026-12-27 (rule A): the description says once that nothing ran on this pull request, and stops saying it when that is no longer so. After the item is written and the Check is told: a pass with no request left for it leaves it to the next.
    if (status.state === "open") {
      await syncNoCiLine({ host: codeHost, store: deps.store, companyId: task.orgId, workspaceId: task.workspaceId, repositoryId: pullRequest.repositoryId, number: pullRequest.number, ref, scope, budget, now: () => now, ...(deps.log === undefined ? {} : { log: (event: string, logged: Record<string, unknown>) => deps.log?.(event, logged) }) }, ci.ci === "none" && ci.noCiReason === "nothing_ran")
        .catch((error: unknown) => { deps.log?.("merge_tracking.no_ci_line_later", { taskId: task.taskId, number: pullRequest.number, error: error instanceof Error ? error.name : "unknown" }); });
    }
  };

  // Plan 6 Task 19: an approval that counts (a person with write access who is a member and not a requester, unless the org allows self-approval, on the head) is announced once,
  // once for each approval of each head. It is judged on every pass, because an approval that did not count can start to (the org allows self-approval, the reviewer is linked to a member), and
  // the milestone's own key says whether it was said already. It uses the permissions the pass has just read, so it asks GitHub for nothing more.
  let announce: { login: string; n: number } | undefined;
  if (fields.approval !== undefined && !capped) {
    const approvalReviews = approvalReviewsOf(status.reviews);
    const reviewers = latestReviewers(approvalReviews);
    const known = new Map<string, RepositoryPermission>();
    for (const reviewer of reviewers) known.set(reviewer.login, await permission(reviewer.login));
    const counted = humanApprovalOf({
      reviews: approvalReviews, headSha: status.headRevision, syncedFrom: pullRequest.syncedFrom, ciPassingOnHead: ciCountsAsPassing(ci.ci, ciMode), permissions: known,
      requesterHostUserIds: await requesterHostIds(deps.people, task.orgId, task), ...await approvalStandingOf(deps.people, task.orgId, reviewers.map((reviewer) => reviewer.hostUserId)),
      allowSelfApproval: settings.allowSelfApproval,
    });
    if (counted.approved) {
      const n = Number.parseInt(createHash("sha256").update(`${pullRequest.repositoryId}\n${String(pullRequest.number)}\n${counted.commitId}\n${counted.by.hostUserId}`).digest("hex").slice(0, 6), 16) % 1_000_000;
      const said = await deps.store.get(codeMilestoneKey(task.taskId, "approved", n));
      if (said === undefined) announce = { login: counted.by.login, n };
    }
  }
  const approvedItems = (stamp: string): TransactItem[] => {
    if (announce === undefined) return [];
    const where = deps.origin !== undefined && task.sessionId !== undefined ? `: ${sessionLink(deps.origin, task.sessionId)}` : ".";
    return deps.milestones.items({
      kind: "approved", orgId: task.orgId, taskId: task.taskId, ...(task.sessionId === undefined ? {} : { sessionId: task.sessionId }), at: stamp,
      // A change that grew is not ready until the higher level's reviews ran on its head (the merge view says so): the approval is told, "ready" is not.
      text: owedLevelOf(task.workflow) === undefined ? `Approved by ${inertLine(announce.login)}. Ready to merge${where}` : `Approved by ${inertLine(announce.login)}${where}`, pullRequests: [{ repository: pullRequest.repositoryId, number: pullRequest.number, url: pullRequest.url }],
    }, announce.n, { definitionVersion: task.workflow.definitionVersion });
  };

  for (let attempt = 0; attempt < COMMIT_ATTEMPTS; attempt += 1) {
    const stored = attempt === 0 ? priorStored : await readTrackingItem(deps.store, task.taskId, pullRequest.repositoryId, pullRequest.number);
    const current = attempt === 0 ? priorRead : trackingItemOf(stored, task.orgId, task.taskId);
    const replacing = replacementOf(current, stored, task);
    const stamp = new Date(now).toISOString();
    // TE-E0 option A: the results this attempt will tell are the ones the item it read does not already hold as told (a racing pass may have told them first).
    const told = pipeline?.toTell(current) ?? [];
    const base = { ...fields, ...(readyToSay && current?.readyAt === undefined ? { readyAt: stamp } : current?.readyAt === undefined ? {} : { readyAt: current.readyAt }) };
    const nextFields = asked && base.reviewersRequestedAt === undefined ? { ...base, reviewersRequestedAt: stamp } : base;
    // What the item says about the parts only other tasks' writes change is whatever is stored now.
    const kept = current ?? replacing;
    const merged = { ...nextFields, nudges: kept?.nudges ?? nextFields.nudges, syncs: kept?.syncs ?? nextFields.syncs, ...(kept?.mergeClaim === undefined ? {} : { mergeClaim: kept.mergeClaim }) };
    const digested = withDigest(merged);
    const justReady = readyToSay && current?.readyAt === undefined;
    const flipped = current !== undefined && current.headByRovara !== merged.headByRovara;
    const unchanged = current !== undefined && current.decisionDigest === digested.decisionDigest && !justReady;
    const nextItem: MergeTrackingItem = { ...digested, version: versionAfter(current, replacing), observedAt: stamp };
    seen.item = unchanged && current !== undefined ? current : nextItem;
    const items: TransactItem[] = [];
    let action: MergeActionRequest | undefined;
    // The end of a build's log is read by the host's check runner (GitHub Actions for GitHub); a host with none has no log to read.
    const runner = home.checkRunner;
    const readLog = runner === undefined ? undefined : (jobId: string) => runner.logTail(
      { kind: "change-request", ref }, status.checks.find((check) => check.runId === jobId) ?? { name: "job", state: "completed", conclusion: "failure", required: false, url: "", runId: jobId }, scope, budget,
    );
    const bound = await autonomyBoundTo(deps, task);
    const recipeDigest = bound.recipeDigest;
    // MR4: while this pull request's CI is failing, which repositories it depends on have not merged (only read then: the facts are not consulted for a pull request whose checks are not failing).
    const deciding = unchanged && current !== undefined ? current : nextItem;
    const ciWaitsFor = deciding.ci === "failing" ? await providersWaitingFor(deps, task, pullRequest.repositoryId) : [];
    if (ciWaitsFor.length > 0) noteCiWaits(deps, task, pullRequest.number, status.headRevision);
    let ranOut = false;
    // PR-SYNC-1: what the branch-sync rules need beyond the item (lazy readers; nothing for a branch that is neither behind nor conflicted).
    const { context: syncFacts, settle: settleBranchNote } = await branchSyncFacts({
      store: deps.store, orgId: task.orgId, taskId: task.taskId, repositoryKey, repository: { url }, branch: deciding.branch, baseBranch: deciding.baseBranch, codeHost, scope, budget, reviews: status.reviews, now,
      head: status.headRevision, repositoryId: pullRequest.repositoryId, number: pullRequest.number, behindBy: status.behindBy, behindRequired: status.mergeableState === "behind", keepUpToDate: settings.keepUpToDate,
    });
    const decision = await nextMergeAction(deciding, task.workflow, bound.autonomy, now, {
      ...(ciWaitsFor.length === 0 ? {} : { ciWaitsFor }),
      ...(deps.store.ttlAttribute === undefined ? {} : { ttlAttribute: deps.store.ttlAttribute }), orgId: task.orgId, taskId: task.taskId, ...(task.sessionId === undefined ? {} : { sessionId: task.sessionId }),
      repositoryId: pullRequest.repositoryId, pullRequestNumber: pullRequest.number, pullRequestUrl: pullRequest.url, headSha: status.headRevision,
      failing: pipeline === undefined ? ci.failingDetails : pipeline.failing(ci.failingDetails), ...(pipeline?.decision === undefined ? {} : { marked: pipeline.decision }),
      behindRequired: status.mergeableState === "behind",
      ...syncFacts,
      ...(readLog === undefined ? {} : { readJobLog: readLog }),
      ...(deps.log === undefined ? {} : { log: (event: string, fields: Record<string, unknown>) => deps.log?.(event, fields) }),
      standingOf: (login, repositoryId) => standingOn(repositoryId, login),
      ...(recipeDigest === undefined ? {} : { recipeDigest }),
      ...(deps.feedbackRoundCheck === undefined ? {} : { feedbackRoundCheck: () => deps.feedbackRoundCheck!({ ...task, orgId: task.orgId, workflow: task.workflow }) }),
      noteCapped: () => { ranOut = true; },
    });
    if (ranOut) capped = true;
    // PR-SYNC-2: the card's line (branch-status.ts) is kept beside the row, best effort.
    await settleBranchNote();
    if (decision.slot !== "none") action = decision;
    if (unchanged && action === undefined) {
      // Nothing GitHub said changed, but an approval that stood unannounced now counts: the milestone is all there is to write.
      if (announce !== undefined) {
        const only = approvedItems(stamp);
        // A transaction that lost its race (the milestone was said meanwhile) is not an error.
        if (only.length > 0 && (await deps.store.transact(only)).applied) await deps.milestones.deliver(task.taskId).catch(() => undefined);
      }
      await observeOutcomes();
      if (capped) throw new TrackingRequestCapError();
      return { changed: false, notOpen: status.state !== "open", acted: false, restate: restateStanding, ...(ci.recheckAt === undefined ? {} : { recheckAt: ci.recheckAt }) };
    }
    // An action that uses the day's count of merges of the base (Plan 6 Task 17) keeps it on this item, in this transaction: the item is written even when nothing GitHub said changed.
    const written: MergeTrackingItem = action?.syncs === undefined ? nextItem : { ...withDigest({ ...merged, syncs: action.syncs }), version: nextItem.version, observedAt: stamp };
    if (!unchanged || action?.syncs !== undefined) {
      items.push(trackingWriteItem(current, written, replacing));
      // The index a check or status event finds the task by: kept up to date whenever the item is, for a head that is Rovara's.
      if (merged.headByRovara) items.push(...prHeadItems({ orgId: task.orgId, repositoryKey, headSha: status.headRevision, taskId: task.taskId, repositoryId: pullRequest.repositoryId, number: pullRequest.number }, now, deps.store.ttlAttribute).slice(0, 1));
    }
    if (action !== undefined) {
      items.push((deps.workflowWrite ?? workflowUpdateItem)(task.taskId, action.workflow, task.workflow.revision, task.workflow), ...action.steps);
      // The dispatch the new workflow state is due for becomes a row through the task-flow core, and its milestones rows through the milestone hook: all in this one commit.
      if (action.dispatch !== undefined) items.push((deps.dispatchRow ?? defaultDispatchRow)({ companyId: task.orgId, taskId: task.taskId, ...action.dispatch }, stamp));
      for (const requested of action.milestones) items.push(...deps.milestones.items(requested.milestone, requested.n, { definitionVersion: action.workflow.definitionVersion }));
    }
    if (justReady) {
      const read = await readVerdict(deps.verdict, { task, repositoryId: pullRequest.repositoryId, number: pullRequest.number, headSha: status.headRevision });
      const index = Math.max(0, (task.workflow.pullRequests ?? []).findIndex((entry) => entry.repositoryId === pullRequest.repositoryId && entry.number === pullRequest.number));
      const readyText = `Rovara marked ${inertLine(pullRequest.repositoryId)} pull request ${String(pullRequest.number)} ready for review.${readyCiWords(ci.ci, ci.noCiReason)}`;
      // The heading (fixed words and counts) goes in only when the milestone's own schema takes it, so words can never stop a pull request from being marked ready.
      const heading = read !== undefined && CodeMilestoneSchema.shape.verdict.safeParse(read.heading).success && `${readyText} ${read.heading}.`.length <= 500 ? read.heading : undefined;
      const readyBase = heading === undefined ? readyText : `${readyText} ${heading}.`;
      // L4-EVCI: the customer's own eval result, when it had landed by now: the same one line, on the session and in the chat and ticket lines (no cost). The address is left off, and then the line, before the text would pass the milestone's limit (the heading keeps its place).
      const evalSaid = readyEvalLine(evalPass?.result, readyBase);
      items.push(...deps.milestones.items({
        kind: "pr_ready", orgId: task.orgId, taskId: task.taskId, ...(task.sessionId === undefined ? {} : { sessionId: task.sessionId }), at: stamp,
        text: evalSaid === undefined ? readyBase : `${readyBase} ${evalSaid}`, ...(evalSaid === undefined ? {} : { evalLine: evalSaid }),
        ...(heading === undefined ? {} : { verdict: heading }), pullRequests: [{ repository: pullRequest.repositoryId, number: pullRequest.number, url: pullRequest.url }],
      }, index, { definitionVersion: task.workflow.definitionVersion }));
    }
    items.push(...approvedItems(stamp));
    if (flipped && task.sessionId !== undefined) {
      items.push(deps.timeline.statusLine({ orgId: task.orgId, sessionId: task.sessionId }, {
        eventId: sessionEventId("merge_tracking", `${task.taskId}\n${pullRequest.repositoryId}\n${String(pullRequest.number)}\n${String(nextItem.version)}`),
        at: stamp, text: merged.headByRovara ? PUSH_WAS_MINE_MESSAGE : SOMEONE_ELSE_PUSHED_MESSAGE,
      }));
    }
    // The task's "waiting on you" rows follow its workflow: the same commit.
    items.push(...await decisionItemsOf(deps, task, action?.workflow));
    // Slice A4: the work events of the workflow change, appended LAST so the room they are given is what is really left in the transaction (an event is never the reason a pass is refused).
    if (action !== undefined) { try { items.push(...(deps.workEvents?.(task, task.workflow, action.workflow, 100 - items.length) ?? [])); } catch { /* an event is never the reason a pass fails */ } }
    // A write that lost a race (the version, the workflow's revision) is a failed condition, not a fault: read again and try again.
    const committed = await deps.store.transact(items).catch((error: unknown) => {
      // A transaction that lost its race with another writer after the store's own retries is the same as a failed condition.
      if (error instanceof DocumentStoreError && error.code === "conflict") return { applied: false as const };
      throw error;
    });
    if (!committed.applied) {
      if (attempt + 1 < COMMIT_ATTEMPTS) continue;
      throw agentXError("RUNTIME_UNAVAILABLE", "the tracking item was changed by another writer");
    }
    if (justReady || announce !== undefined || (action?.milestones.length ?? 0) > 0) {
      // After the commit: the handlers are told (a failure is theirs, and the sweep tells them again).
      await deps.milestones.deliver(task.taskId).catch(() => undefined);
    }
    // TE-E0 option A: the results that landed, told once on the pull request (the entries were written `announced` in this commit), and their durations kept for the next wait. Best effort.
    if (pipeline !== undefined && !unchanged) await pipeline.afterCommit(told);
    // L4-C B5: the two comments of the CI fix loop (a round after the pull request is out of draft, and a stop), once, after the commit that made them true. Never for good news.
    await postCiFixComment(codeHost, ref, ciFixComment(action, { draft: status.draft && !markedReady, rounds: workflowFixRounds(action?.workflow ?? task.workflow).ci, failing: deciding.failingChecks }), scope, budget, deps.log === undefined ? undefined : (event, logged) => deps.log?.(event, logged));
    await observeOutcomes();
    if (capped) throw new TrackingRequestCapError();
    return { changed: true, notOpen: status.state !== "open", acted: action !== undefined, restate: restateStanding, ...(ci.recheckAt === undefined ? {} : { recheckAt: ci.recheckAt }) };
  }
  throw agentXError("RUNTIME_UNAVAILABLE", "the tracking item stayed busy");
}

// ---- the sweep's reconcile

export interface TrackingReconcileDependencies extends MergeTrackingDependencies {
  /** Today's merge observation for the task (the merge pass's reconcile): the workflow learns of a merge or a close from it. */
  observeMerge(taskId: string, budget: MergeReadBudget): Promise<MergeRecoveryResult>;
}

const RETRY_SOON_MS = 60_000;
/** The failures that only say the row's own share of the pass was used up (its time, or its requests): never a fault of the pull request. */
const ROW_SPENT: ReadonlySet<PassFailureClass> = new Set(["timeout", "budget_exhausted", "request_cap"]);
const observedOf = (outcome: TrackOutcome | undefined): MergeRecoveryResult => ({ kind: "OBSERVED", ...(outcome?.recheckAt === undefined ? {} : { nextAt: outcome.recheckAt }) });
/**
 * The row's time ran out in the routine observation of an open pull request, AFTER its tracking read finished and was written (web 2026-12-14: the first read of a new pull request, the "Rovara" Check's write and then the
 * observation used the whole slice): not a failure of the pull request. The observation stays due (`mergeObservedAt` is not moved) and runs next pass; the row keeps its answer, among it when to look again, and is not sent
 * behind every healthy row as a failed one (it then lost its "is there CI here" recheck and waited for the overdue slot).
 */
function observationFailed(outcome: TrackOutcome | undefined, budget: MergeReadBudget, error: unknown, retry: (reason: PassFailureClass) => MergeRecoveryResult): MergeRecoveryResult {
  const spent = budget.signal.aborted || ROW_SPENT.has(failureClassOf(error));
  return outcome !== undefined && outcome.result !== "gone" && !outcome.anyNotOpen && spent ? observedOf(outcome) : retry(failureClassOf(error));
}

/**
 * What the tracking pass runs for one tracking row: the tracking read, then today's merge observation, which runs when a pull request is no longer open and otherwise at
 * most once per merge sweep interval (so a missed webhook still ends in the merge being recorded, at the cadence it always had). A pass over its request allowance
 * settles as a retry and finishes on the next; a GitHub rate limit is the shared one.
 */
export async function reconcileTrackingTask(deps: TrackingReconcileDependencies, taskId: string, budget: MergeReadBudget): Promise<MergeRecoveryResult> {
  const rowKey = recoveryRowKey(taskId);
  const retry = (reason: PassFailureClass): MergeRecoveryResult => ({ kind: "RETRY", retryAt: deps.now() + RETRY_SOON_MS, scope: "task", reason });
  const limited = (error: unknown): MergeRecoveryResult | undefined =>
    rateLimitRetryAt(error) !== undefined ? { kind: "RETRY", retryAt: rateLimitRetryAt(error)!, scope: "github-global", reason: "rate_limited" } : undefined;
  // Tracking and the merge observation are independent: whatever tracking does (a refusal from GitHub, a permission an installation has not accepted, an answer that does
  // not parse), the observation that records a merge a webhook missed still runs when it is due. Only GitHub's rate limit and a spent sweep budget stop both.
  let outcome: TrackOutcome | undefined;
  let failure: MergeRecoveryResult | undefined;
  try {
    outcome = await trackTask({ ...deps, budget }, taskId);
  } catch (error) {
    const shared = limited(error);
    if (shared !== undefined) return shared;
    const reason = failureClassOf(error);
    if (!(error instanceof TrackingRequestCapError)) deps.log?.("merge_tracking.pass_failed", { taskId, error: error instanceof Error ? error.name : "unknown", reason });
    failure = retry(reason);
    if (error instanceof Error && error.name === "GithubBudgetExhaustedError") return failure;
  }
  try {
    const row = await deps.store.get(rowKey);
    const observedAt = typeof row?.["mergeObservedAt"] === "number" ? row["mergeObservedAt"] : undefined;
    const stale = observedAt === undefined || deps.now() - observedAt >= SWEEP_INTERVAL_MS;
    if (stale || (outcome !== undefined && (outcome.result === "gone" || outcome.anyNotOpen))) {
      const observed = await deps.observeMerge(taskId, budget);
      if (observed.kind !== "OBSERVED") return observed;
      await deps.store.update({ key: rowKey, ops: [change.set(["mergeObservedAt"], deps.now())], condition: when.present() }).catch(() => undefined);
    }
  } catch (error) {
    return limited(error) ?? failure ?? observationFailed(outcome, budget, error, retry);
  }
  return failure ?? observedOf(outcome);
}

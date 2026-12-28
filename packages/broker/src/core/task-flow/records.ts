import type { CloseAcceptance } from "./close-acceptance-record.js";
import type { MachineReason, MachineUse, PreviewV2, TaskDependencyPlan, WorkOrigin, RunStartQuote, TaskModelChange, WorkflowSnapshot } from "@agentx/contracts";
// Lane L6a, task flow core: the records the flow keeps in the document store, and the plain-JSON conversion that goes with them.
import type {
  DesignReviewBinding,
  CodeBuildGateDefinition,
  DocumentKey,
  JsonValue,
  Operation,
  SetupAgentLimits,
  SetupCarryOver,
  SetupProposal,
  SetupRunEndWord,
  SetupRunSummary,
  SetupVerification,
  StoredDocument,
  WikiBuildWire,
  WorkspaceStatus,
} from "@agentx/contracts";
import type { DeveloperTaskPointerRecord, DeveloperTaskRecord } from "../../developer/task-records.js";
import type { WorkspaceCharge } from "./keys.js";
import type { SecondReviewOperationPlan } from "../second-review/store.js";
import type { OperationModelChoice } from "./step-model.js";
import type { DetectedInstallRow, EnvironmentPinRow } from "../environment/derive.js";

/** The task record: Cloud's `DEVTASK#<id>/META` item. `provider` is the identity adapter's name (a string), not Cloud's closed sign-in list. */
/**
 * SESSION-1/2: what a Get ready session covers. `repos` are the repositories the worker RUNS (each pinned at a commit; `base` is the saved Environment revision it was made against, `draftFrom` the earlier run whose row
 * the lines start from). Lines are NEVER stored here: the worker pulls them through the `lines` callback from the pinned revision or row. `carried` are repositories a Continue kept from the earlier run (the worker never sees them).
 */
export interface EnvironmentRunDescriptor {
  reason: "first" | "again";
  repos: Array<{ repo: string; commit: string; startedFrom: "record" | "draft" | "scan" | "none"; base?: { revision: number; digest: string }; draftFrom?: string }>;
  /** Set when the company's model check refused at the start: the run finishes the repositories that need no AI and uses none. */
  ai?: "off";
  /** The run this one continued, the repositories it kept (`from` is the run each row was first made in), and the AI the earlier runs of the chain spent. */
  continueOf?: string;
  carried?: Array<{ repo: string; commit: string; from: string }>;
  earlierAiCents?: number;
  /** What the person typed with the press, with the fixed label the AI knows them by. */
  note?: { text: string; sender: string };
  /** GET READY LOCAL AWS: per repository the run covers, the Rovara local AWS plan its test check runs against, pinned at the start (never lines or values). Sent to a worker that lists `ENVIRONMENT_RUN_TEST_SERVICES_FEATURE` only. */
  testServices?: Array<{ repo: string; dependencies: TaskDependencyPlan[] }>;
}

export type TaskRecord = Omit<DeveloperTaskRecord, "provider" | "charge"> & {
  /** Server-written on new tasks; absent on records made before task-token support. */
  origin?: WorkOrigin;
  /**
   * A person's change to the models for THIS task (one model for one job), written by the change route and read only by the model choice of a step. A sibling attribute, never inside the workflow:
   * the workflow's records are strict, and the worker is never sent it, so no worker feature is needed.
   */
  modelChange?: TaskModelChange;
  /** The immutable accepted close; closedAt is written only when its effects finish. */
  closeOperationId?: string;
  startComparison?: PreviewV2 & { selectedPath: "QUICK" | "FULL" };
  /** Immutable advisory range captured before any execution; learning only. */
  usageStartQuote?: RunStartQuote;
  /**
   * THE task limit in whole micro-dollars (owner decision 2026-12-06, "task ceiling"): the ceiling the task started with (the project's setting, the company's default or the bootstrap), raised when its plan is APPROVED to twice the
   * plan's up-to figure if that is higher, and by each answer to "Keep going?". Every spend check holds the task to the lower of this and the install's safety net, and the gateway's task row enforces it through the task token.
   * Absent on a task the start quote did not price (its cap then reads the ceiling live).
   */
  taskLimitMicros?: number;
  /** What answers to "Keep going?" have added to `taskLimitMicros` so far, in micro-dollars: the limit without it is the task's ceiling, from which the next answer's amount is worked out (half of it, at least $5, `keepGoingMoreUsd`). Nobody's answer goes past the company's per-task maximum. */
  keepGoingAddedMicros?: number;
  /** The workflow revision whose stop the card already added an amount for: pressing the card again for the same stop never adds a second one. */
  keepGoingRevision?: number;
  /** Legacy (before the one ceiling): the planning allowance the task started with. Never written now; read only to end it when the plan is approved. */
  planningAllowanceMicros?: number;
  /** Legacy (before the one ceiling): the revision whose planning stop the planning card already answered. */
  planningMoreRevision?: number;
  /** How big the approved-for-review plan is (files it changes, work items, checks), written with the plan: the size the finished task's tokens are recorded against, so the project's history can be scaled to a new plan (`cost/calibration.ts`). */
  planSize?: { files: number; workItems: number; checks: number };
  /** The plan's estimate is the plan's own price for the work still to do (Full path), so the card says "This plan: ...". Kept beside `runEstimate`, never inside it: an older build's strict estimate has no such key. */
  runEstimateFromPlan?: true;
  /** When the asker or a co-owner last reminded the company's admins of a plan that waits on one (`task.remind-admins`: at most once an hour), and the request that did it (a press twice is one reminder). */
  adminRemindedAt?: string;
  adminRemindedRequestId?: string;
  /** The asker's name, for the notice the admins read (`task.remind-admins`). */
  adminRemindedBy?: string;
  provider: string;
  charge: WorkspaceCharge;
  companyId: string;
  /** The admission reservation the start took; whoever closes the task gives it back. */
  admissionReservationId?: string;
  /** The task's session (lane L6b), created in the same transaction as the task when the install wires sessions. */
  sessionId?: string;
  /** The person asked for the design to be reviewed before any code (`design first`), whatever the project's setting says. */
  designFirst?: { by: string; at: string };
  /** What the task is for, when it is not ordinary work: a run that sets a project up by running its commands (`core/setup-agent`). */
  purpose?: "setup_agent" | "wiki_build";
  /** A wiki build run (purpose `wiki_build`): its limits and the commits it reads, fixed when it started. The project's pointer holds the rest (core/wiki-build). */
  wikiBuild?: WikiBuildWire;
  /** A setup run: the limits it started with. */
  setupAgentLimits?: SetupAgentLimits;
  /** The Environment of each repository this task started with (the revision it used, or why none): a later save changes the NEXT task, never this one (core/environment/derive.ts). */
  environmentPin?: EnvironmentPinRow[];
  /** What this task's own preparation detected to install for each repository with no saved setup (or why nothing), copied from the workspace when the preparation ended. The pull request's "Test setup" line prints it. */
  detectedInstall?: DetectedInstallRow[];
  /** A re-run of a setup run (DEC 254zzz431): what the project's last ended run found, bounded, fixed when the run started (core/setup-agent/carry-over.ts). Absent on a first run. */
  setupAgentCarryOver?: SetupCarryOver;
  /**
   * F2-B: a person's Stop of this task (the owner's, a co-owner's or a company admin's) and when, with the workflow revision it stopped at. Written in the stop's own claim, before the cancel, so the standing can say Stopped:
   * it holds while nothing has started the work again (the step the stop blocked is revision + 1; a retry moves past it). A sibling attribute: released readers of the task row ignore it. Never read by the old engine.
   */
  personStop?: { at: string; revision?: number; byAdmin?: string };
  /**
   * SF-1a: how big the Quick plan looked when it was written (`core/decisions/quick-size.ts`): codes and counts, never sentences. Written once with the plan, in the same commit; a sibling attribute because released readers of the
   * workflow are strict. Read only through `readQuickSize` (contracts), which is tolerant: absent or unreadable is "no record", and nothing recomputes it.
   */
  quickSize?: unknown;
  /** A setup run: who pressed Stop and when. Written before the cancel, so the end can tell a person's stop from any other cancel. */
  setupAgentStop?: { by: string; at: string };
  /** L4-T5: when a setup run's worker last talked to the broker (noted at most once a minute). A run silent for 10 minutes reads as stopped. */
  setupAgentSeenAt?: string;
  /** A setup run: how many commands the journal holds, for the live view. */
  setupAgentProgress?: { commands: number; at: string };
  /** A setup run's end: the proposal and summary the broker read again from the worker's answer, or the fixed sentence for why there is none. */
  setupAgentResult?:
    | { status: "ready"; stop: SetupRunEndWord; proposal: SetupProposal; summary: SetupRunSummary }
    | { status: "failed"; stop: SetupRunEndWord; failure: string; proposal?: SetupProposal; summary?: SetupRunSummary };
  /** A setup run: what re-reading the proposal's citations from the code host found, kept once every verdict was final. */
  setupAgentVerification?: { at: string; items: Record<string, SetupVerification>; unmatched?: Record<string, string> };
  /** SESSION-1: a Get ready session's descriptor (which repositories, the commit each was pinned at, where each started from). Set once at the start. */
  environmentRun?: EnvironmentRunDescriptor;
  /** SESSION-1: how a Get ready session ended (the fixed sentence for a failure). Written once with `agentRunEnd`. */
  /** SESSION-2: the image of the machine that ran this Get ready run, as the worker said at its start (`image` callback). Each row copies it; a Continue keeps a row only on the image workers use now. */
  environmentRunImage?: string;
  environmentRunEnd?: { status: "done" | "stopped" | "failed"; stop?: string; failure?: string; at: string };
  /** The end of a setup run, written once with its result. */
  agentRunEnd?: { state: string; at: string };
} & QueueRecordFields;

/** Cloud's `WORKSPACE#<id>/DEVELOPER_TASK` pointer: how a worker callback finds the task. The requester names the identity adapter, not a closed sign-in list. */
export type TaskPointerRecord = Omit<DeveloperTaskPointerRecord, "requester" | "pendingWorkflowMode"> & {
  requester: { kind: "developer"; developerId: string; provider: string };
  /** The mode the first run is queued with; a setup run's is its own (`SETUP_AGENT`). */
  pendingWorkflowMode?: "PLAN" | "IMPLEMENT" | "SETUP_AGENT" | "WIKI_BUILD";
};

/** `WORKSPACE#<id>/META`: where a task's worker runs. `machine` is set once a worker machine was started for it. */
export interface WorkspaceRecord {
  pk: string;
  sk: "META";
  entityType: "WORKSPACE";
  /** Set only by an acceptance that charged the public daily counter. */
  publicStart?: "setup" | "task";
  id: string;
  companyId: string;
  orgId: string;
  ownerKey: string;
  projectName: string;
  projectRevision: number;
  /** The commit of the project's playbook the task pinned when it started (`StandingInstructionsSeam.pin`): every step of the task reads the file at it. Absent: the head of the default branch. */
  playbookCommit?: string; /** Hosted only (`StandingInstructionsSeam.pinContent`): the project's How we work and the company's rules as they were when the task started; the dispatcher builds every step's block from this, never from a live read. */ standingPin?: Record<string, JsonValue>;
  /** The Environment this workspace's preparation and publications run from: pinned when the task started, or when the workspace was first dispatched (a setup check, a night's run). */
  environmentPin?: EnvironmentPinRow[];
  /** What the task's own preparation detected to install for repositories with no saved setup (or why nothing); written when the preparation is sent. */
  detectedInstall?: DetectedInstallRow[];
  status: WorkspaceStatus;
  /** The one operation that holds the workspace (single writer); null when none does. */
  activeOperationId: string | null;
  /** Raised when a newer holder takes over; every operation and callback carries the fence it was issued under. */
  fence: number;
  machine?: { machineId: string; machineKey: string };
  /** The admission reservation taken when the machine was first started; whoever stops the machine settles or releases it. */
  machineReservationId?: string;
  /** How many machines this workspace has had; the admission key of the next start is made from it, so each machine is admitted once. */
  machineGeneration?: number;
  preparationManifest?: string;
  /**
   * START: the workspace was prepared in two phases and the second (the install) has not finished. Set when the clone phase's result says so, removed when the install phase succeeds; a step that edits, checks or publishes
   * is started only once it is gone (`acceptStep` starts the install first). Absent = installed (every workspace made before the two phases reads that way).
   */
  installPending?: true;
  /**
   * The workspace's machine and volume were released while its task waited on a person with all its work published (`parked-volumes.ts`). The workspace stays open and idle with no machine; the next step that runs on it prepares it again
   * first (`re-prepare.ts`), from the project's repositories and the pull request's branch, and the preparation's success removes this. Set before the volume is destroyed, so a step never reaches an empty volume.
   */
  volumeReleasedAt?: string;
  /** The id of the machine whose volume was released, so a close of the task can end that machine's session for good (`close.ts`). Removed with `volumeReleasedAt`. */
  releasedMachineId?: string;
  /** The workflow revision at which a preparation made again failed. A step asked for at a later revision (a person's next action) opens the workspace to try again; the step that was waiting at this one is dropped. Removed with `volumeReleasedAt`. */
  rePrepareFailedRevision?: number;
  /**
   * How many preparations made again failed in a row while a merge of the base was due, for the pull request head the merge was for (`countRePrepareFailure`): the count `endWorkflowBranchSync` stops on. Kept here, not in the
   * workflow snapshot, which older brokers and Cloud parse strictly. A new head voids it; the success of a preparation made again removes it. An older broker's writes leave it as it is.
   */
  rePrepareFailures?: { headSha: string; count: number; operationId: string; fence?: number };
  /** The sparse by-project index keys (WORKSPACE_PROJECT_INDEX). */
  workspaceProject: string;
  workspaceCreatedAt: string;
  createdAt: string;
  updatedAt: string;
  closedAt?: string;
}

/** What a dispatch needs to build the worker's invocation. It never holds a secret: the grant and the capability are issued at delivery. */
export interface DispatchSpec {
  kind: "prepare" | "task" | "publish" | "maintain";
  projectRevision: number;
  /** The invocation payload without `project` and `repositoryGrant` (a prepare gets those at delivery). */
  payload: Record<string, JsonValue>;
  /** Callback actions beyond the three every operation has (`artifacts`, `events`, `result`). */
  extraActions?: readonly string[];
  /** Optional worker features this operation cannot run without; a worker that does not list them fails the operation. */
  requires?: readonly string[];
}

export interface OperationRecord extends Operation {
  closeAcceptance?: CloseAcceptance;
  /** A preparation made again for a workspace whose volume was released (`re-prepare.ts`): its success removes the workspace's `volumeReleasedAt`. */
  rePrepare?: true;
  /** With `rePrepare`: the workflow revision of the step that found the volume released and started this preparation, so its failure stops that step and no other (`stopForFailedRePrepare`, stage-machine.ts). */
  rePrepareFor?: number;
  pk: string;
  sk: string;
  entityType: "OPERATION";
  companyId: string;
  eventSequence: number;
  dispatch: DispatchSpec;
  /** The workflow revision this operation runs at (set for a workflow step); a result for a revision the owner has moved past is ignored. */
  workflowRevision?: number;
  /** Who asked for it (the identity adapter's person id and name for itself); Cloud's closed `requestedBy` list cannot hold a Code principal. */
  requester?: { personId: string; provider: string };
  /** A `maintain` operation's expectation (lane L10): the push of an approved fix to an open pull request, or the merge of the base branch into it. The update callback is held to it. */
  maintenance?: MaintenanceExpectation;
  /** A publish operation's expectation (lane L10): what the worker may open a pull request with, fixed by the broker when the publication started. The pull request callback is held to it. */
  publication?: PublicationExpectation;
  /**
   * Second review: this REVIEW operation carries a second reviewer (another AI company's model, inside the same operation), or records why it could not: the candidate it is about and the plan (or the fixed
   * reason it did not run). The one REVIEW end reads it (`secondOpinionFromReviewResult`); no other code does and nothing waits on it.
   */
  secondReviewPlan?: SecondReviewOperationPlan;
  /** Design review: the binding the broker stored when it dispatched a design-review round (the reviewers' slots and models, the merge step, the pinned commits). The worker is sent it in the payload; the packets and the keys are served only for the slots it names. */
  designReview?: DesignReviewBinding;
  /** The model the install's rule chose for this step, and why (see `step-model.ts`). Absent: the step ran on the install's one model. */
  modelChoice?: OperationModelChoice;
  /** The source that serves the operation's models (a design-review round records it on each reviewer run). */
  modelSourceId?: string;
  /** The ids of the model keys the operation's calls used (the planner's resolve run, whose spend the review counts). */
  modelKeyIds?: string[];
  /** "Test the tests": the worker this coding run went to does not list the feature, so the check was left out of what it was sent (the worker is not refused). The result then says "Not run: worker doesn't support it yet". */
  mutationUnsupported?: true;
  /** When the wait for a machine that was still starting began (the first dispatch message of its grant): the wait is bounded from it (`dispatch-renewal.ts`). */
  dispatchWaitSince?: string;
  /** A preparation that never reached a machine was accepted once more with a new budget of tries before it was ended as failed (`dispatch-renewal.ts`). */
  reAccepted?: true;
  /** The worker machine and delivery time, once the operation was handed to a machine. */
  deliveredAt?: string;
  machineId?: string;
  /** MEASURE: what this run used (the worker's report: peak memory, time, CPU, an out-of-memory kill) and the size and reason its machine was picked with. Read tolerantly; absent on a run no worker measured. */
  machineUse?: MachineUse;
  machine?: { size: string; reason: MachineReason };
  /** A run stopped for money (money-stop.ts): the cap it reached, and when the stop was asked for. Its CANCELLED end blocks the step with the fixed reason. */
  stopReason?: string;
  /** W-STOP: the spending limit that stopped the run (`stop.limit` of its result, or the cap the broker stopped it at), kept beside `stopReason`. The handlers of the end read this, never the error's words. */
  stopLimit?: string;
  /** By how much a call on the customer's own key passed that limit (micro-dollars), when the gateway said so: the words say "went $X over". */
  stopOverMicros?: number;
  /** What the task had spent and the limit it was held to when the broker stopped the run for money (micro-dollars, the task's own limits only): the words say "($4.98 spent of $5.00)". Both or neither. */
  stopSpentMicros?: number;
  stopLimitMicros?: number;
  /** TODAY-SPEED 1214: the pre-call check stopped the run before anything was spent: what its next call was estimated to cost (micro-dollars). With the two figures above; absent when real spend reached the limit. */
  stopNextMicros?: number;
  stopRequestedAt?: string;
  /** The run ended without its usage reaching the broker (its worker did not answer a stop in time, or was lost): it owes a figure, settled from the model gateway's record of its calls on the next read of the task's spend. */
  usageUnflushed?: true;
}

/** What a push to an open pull request was started with. */
export interface MaintenanceExpectation {
  publicationMode?: "CHECKED_TREE" | "COMMITTED_HEAD";
  expectedCommitSha?: string;
  admittedE2EAuthorityDigest?: string;
  action: "append" | "sync";
  repository: string;
  pullRequestNumber: number;
  headBranch: string;
  baseBranch: string;
  /** The head the workflow recorded: the push is onto it, and a callback that names another head is stale. */
  expectedHeadCommit: string;
  /** An approved fix: the reviewed tree it must hold, on the base the task pinned (and, for a conflict round, the base commit merged as the second parent). */
  workflowCandidate?: { candidateDigest: string; treeSha: string; baseCommitSha: string; mergeBaseCommit?: string };
  /** A merge of the base branch: exactly this base commit, onto the head named. */
  workflowSync?: { baseCommit: string; expectedHeadCommit: string };
}

/** What a publication was started with: the callback of the worker is refused unless it names exactly this (Cloud's `operation.publication`). */
export interface PublicationExpectation {
  publicationMode?: "CHECKED_TREE" | "COMMITTED_HEAD";
  expectedCommitSha?: string;
  admittedE2EAuthorityDigest?: string;
  repository: string;
  repositoryUrl: string;
  headBranch: string;
  baseBranch: string;
  title: string;
  body: string;
  draft: boolean;
  codeBuildGates?: CodeBuildGateDefinition[];
  /** The tree the checks and reviews passed on; the host, not the worker, says what the pushed branch holds. */
  expectedTreeSha?: string;
  /** The base commit the broker pinned for the task in this repository; the pushed commit must stand on it. */
  expectedBaseCommit?: string;
  candidateDigest?: string;
  workflowRevision?: number;
}

/** `WORKFLOW_DISPATCH` rows: the intent to start the next workflow step with no one asking, written in the transaction that made it due. */
export type DispatchKind = "UNDERSTAND" | "PLAN" | "REPLAN" | "CRITIQUE" | "CRITIC_REPLAN" | "IMPLEMENT" | "CHECKS" | "REVIEW" | "PUBLISH" | "SYNC" | "AUTOFIX";
/** The kinds the stage machine's own runner starts (Cloud's `startTaskWorkflowUnderstandFromSystem` and `startTaskWorkflowPlanFromSystem`). */
export const READING_DISPATCH_KINDS: readonly DispatchKind[] = ["UNDERSTAND", "PLAN", "REPLAN"];

export interface DispatchRowRecord {
  pk: string;
  sk: string;
  entityType: "WORKFLOW_DISPATCH";
  companyId: string;
  taskId: string;
  workflowRevision: number;
  kind: DispatchKind;
  createdAt: string;
  attempts: number;
  nextAttemptAt: string;
  /** The due-time index keys. */
  dispatchDuePk: string;
  dispatchDueSk: string;
  indexExpiresAt: number;
  lastError?: string;
  /** A REPLAN row: what the planner is told on its automatic second run (the plan's problems, or what could not be read), kept on the row. */
  planPrompt?: string;
  /** Fixed first event for an automatic retry of an exact blocked workflow step. */
  firstEvent?: string;
  /** The person whose press made this step due (an owner's approval, send-back, retry, answers, findings): the step is charged to them while they are still an owner who passes. A sibling attribute: absent means nobody pressed (a step the system continued). */
  by?: string;
  /** A CRITIQUE row: who approved running the design review without a price (the cost hold's "run it anyway"). Only this lets a round start from the hold. */
  costApprovedBy?: string;
  /** An AUTOFIX row: how the block it looks at came about when no finished run wrote it (the run was lost, or its start was tried until the budget ran out). */
  cause?: "run-lost" | "dispatch-exhausted" | "base-merged";
  /** A `base-merged` AUTOFIX row: when the company's allowance first made it wait (the wait is capped from here). */
  deferredSince?: string;
  /** A `base-merged` AUTOFIX row: when admission granted its start, so a look that comes after a start that did not finish does not ask for a second allowance. */
  admittedAt?: string;
  /** An AUTOFIX row: when the task's spend first could not be read (a run had just ended); the wait is capped from here. */
  spendDeferredSince?: string;
}

/** A record as the store keeps it: plain JSON, with undefined fields dropped. */
export function toDocument<T extends object>(record: T): StoredDocument {
  return JSON.parse(JSON.stringify(record)) as StoredDocument;
}

/**
 * The base commit of each repository the task started from, as the `workflowBase` payload field: the pinned one, else the one preparation recorded; no field for a task with neither (an older one).
 * Every stage that reads the repository's rule files or the unchanged code sends it: build, checks, review, and planning with its plan check.
 */
export function baseOf(task: Pick<TaskRecord, "preparedBase">, workflow: Pick<WorkflowSnapshot, "reviewBase">): { workflowBase?: Record<string, JsonValue>[] } {
  const base = workflow.reviewBase ?? task.preparedBase;
  return base === undefined ? {} : { workflowBase: base.map((entry) => toDocument(entry) as Record<string, JsonValue>) };
}

export function fromDocument<T>(document: StoredDocument | undefined): T | undefined {
  return document === undefined ? undefined : (document as unknown as T);
}

export const keyOf = (document: DocumentKey): DocumentKey => ({ pk: document.pk, sk: document.sk });

/** What the queue adds to a task record (`task-queue.ts`). Kept here, after the record, so the record's own lines stay where they are. */
export type QueueRecordFields = {
  /**
   * Set while the task waits in its person's queue: it holds no workspace and no place and has spent nothing; its quote and limit were fixed when it queued. Gone once it starts (the whole record is then written by the start).
   */
  queued?: { at: string };
  /** Set on a task that started from the queue: when it queued (the record the queued task had is replaced by the started one). */
  queuedFrom?: { at: string };
  /** The plain reason a queued task was stopped instead of started (a limit or a setting changed while it waited). Written with its `closedAt`. */
  queueStopped?: string;
  /** B3: the typed stop reason of a refusal that stopped a queued task (the refusal's `detail.stop.limit`: `install_paused`, `task`, `spend_unknown`, ... contracts stop-reason.ts), written with `queueStopped`. Absent when the refusal carried none. */
  queueStopKind?: string;
  /** Set on a task that started from the queue under a per-task limit that was lowered while it waited (and that its estimate still fits): the limit it runs under, and when it started. Its Activity says so. */
  limitLoweredWhileQueued?: { at: string; limitMicros: number };
  /**
   * Set when the task's work ended with nothing left to do (answered, plan rejected, closed, merged) and its open-task place was given back right then (`finished-slots.ts`). The task stays as it is: open, visible, not closed. Written once.
   */
  placeFreedAt?: string;
  /** Set while the task waits on a person and its open-task place is given back (`parked-places.ts`); removed when it resumes and takes a place again. */
  placeParkedAt?: string;
  /**
   * PV2 (owner 2026-12-23): written with the merge observation's fact that a pull request Rovara opened and never observed (`UNKNOWN`) is open at exactly the recorded head (`confirmWorkflowPullRequestOpen`). That OPEN may release the
   * task's volume, but it is not the normal way a pull request is recorded open, so the stale-wait close never acts on it (`confirmedOpenOnly`, stale-wait/published-work.ts). It names the head it was confirmed at: once Rovara pushes
   * to the pull request (a fix, a merge of the base), the recorded head is another commit and the task is published the normal way again. Kept outside the workflow, whose strict schema older readers (a rolled-back broker, Cloud) parse.
   */
  pullRequestOpenConfirmed?: { repositoryId: string; number: number; headSha: string; at: string };
  /** Set while a run of this task, resumed after its task waited on a person, waits in the person's line for an open-task place (`resume-line.ts`): when it joined, and which run it is. Gone once the place is taken. */
  placeWaiting?: { at: string; operationId: string };
};

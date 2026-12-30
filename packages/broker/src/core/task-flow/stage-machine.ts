import type { E2EWorkflowAdmissionRef } from "@agentx/contracts"; import { freeAfterWorkflowWrite } from "./finished-slots.js"; import { parkAfterWrite } from "./parked-places.js";
import { combinedChecks } from "./transaction-checks.js";
import { workspaceKeys, locateWorkspace } from "./workspace-location.js";
// Lane L6a, task flow core: the stage machine's driver. The transitions themselves are the pure functions in `@agentx/contracts`
// (`task-workflow-node.ts`: `startWorkflowUnderstand`, `recordIntentAssessment`, `submitWorkflowArtifact`, ...). This module is what Cloud's
// `developer-tasks/workflow-starts.ts` and the broker's result hook do around them: read the task, apply one transition, and write the new
// snapshot (fenced on the revision it was computed from) in the same transaction as the operation that carries the step out.
//
// A step is: [task.workflow := next (if revision = r)] + [workspace := BUSY under a new fence] + [the operation and its staged message]
// + [whatever else must commit with it, such as resolving the dispatch row]. If the transaction does not apply, nothing happened.
import { createHash } from "node:crypto";
import {
  AgentXError,
  agentXError, limitStopOf, typedStopOfReason,
  type Stop, type TypedStop,
  WORKFLOW_BLOCK_REASONS,
  WorkflowSnapshotSchema,
  WorkflowTransitionError,
  answerWorkflowIntent,
  SYNC_FAILURES_MAX, blockWorkflow, blockWorkflowBranchSync, branchSyncGiveUpMessage, endWorkflowBranchSync,
  change,
  isContextSourceStage,
  recordIntentAssessment,
  startWorkflowPlanAfterUnderstand,
  startWorkflowPlanWithoutUnderstand,
  startWorkflowUnderstand,
  submitWorkflowArtifact,
  when,
  withoutOnlyKeep,
  workflowRequestId,
  type DesignReviewBinding,
  type DocumentKey,
  type Condition,
  type JsonValue,
  type Operation,
  type PlanDocument,
  type RunEstimate,
  type TransactItem,
  type WorkflowDependencyInvocation,
  type WorkflowSnapshot,
} from "@agentx/contracts";
import { loadWorkflowDocument } from "../../developer/plan-document-reader.js";
import { workflowDocumentType } from "../../developer/workflow-messages.js";
import { cleanUsd, estimatePathOf, runEstimateFromStart, runEstimateOf } from "../cost/estimate.js";
import { calibratedProfiles } from "../cost/calibration.js";
import { estimateTask } from "../cost/estimate-service.js";
import { tickedOptions } from "../cost/start-estimates.js";
import { estimateTier, recordTier } from "../decisions/change-tier.js";
import { planFiles } from "../decisions/plan-facts.js";
import { isReapprovalStop, settleLiveSteerReapproval } from "../sessions/live-steer-reapproval.js";
import { clearLiveDeliveredSince } from "../sessions/steer.js";
import { markNotesSeen, notesFedUpdate, stepNotes, type NotesForStep } from "../sessions/notes.js";
import { textReaderOf } from "../build-step/plan-input.js";
import { testsRoundEndedItems, testsRoundEndedWorkflow } from "../build-step/test-strengthening-end.js";
import { buildOperation, assertPromptFits, applicationAdmissionFields } from "./accept.js";
import type { TaskFlowDeps } from "./deps.js";
import { dispatchRowItem, dueDispatchRows, rescheduleRowItem, resolveRowItem } from "./dispatch-rows.js"; import { questionEntriesOf } from "../task-log/entries.js"; import { taskLogItems } from "../task-log/store.js";
import { dispatchRowKey, taskKey } from "./keys.js"; import { quickSizeOps } from "./quick-size-record.js"; import { fullPlanEstimate, planDocumentOf, planSizeOps } from "./plan-price.js";
import { commentsForPlanningStep } from "../plan/comments.js"; import { plannerAnswersKey } from "../plan/comment-answers.js";
import { structuredPlanContextOf, structuredPlanDispatch } from "../plan/context.js";
import { planUnreadablePrompt } from "../plan/process.js";
import { readTask, workspaceOperations } from "./reads.js";
import { baseOf, fromDocument, READING_DISPATCH_KINDS, toDocument, type DispatchRowRecord, type DispatchSpec, type MaintenanceExpectation, type OperationRecord, type PublicationExpectation, type TaskPointerRecord, type TaskRecord, type WorkspaceRecord } from "./records.js";
import { blockStoppedStep } from "./stopped-step.js";
import { keepGoingStopOf } from "./keep-going.js";
import { planningEndedOps } from "./task-limit.js";
import { isInstallPhase, startInstallAfterPlan, startInstallPhase, stepNeedsInstall } from "./install-phase.js";
import { countRePrepareFailure, noteRePrepareFailed, rePrepareFailed, rePreparing, REPREPARE_FAILED_TASK, RE_PREPARE_NO_HEAD, RE_PREPARE_NO_HEAD_TASK } from "./re-prepare.js";
import type { SecondReviewOperationPlan } from "../second-review/store.js";
import { DEFAULT_PROMPTS, iso, log } from "./support.js";
import { workflowWriteOps } from "./flow-guard.js"; import { TRANSACTION_ITEMS_MAX, flowWorkEventItems } from "../work-events/flow-events.js"; import { decisionIndexSteps, decisionIndexStepsOfStep, notWrittenBy, peopleFenceMoved } from "./decision-index.js";
import { UNDERSTAND_SKIPS, afterUnderstand, restoredForPlanning, smallPlanRoute, toFull } from "./stage-selection.js";
import { isExplicitPath } from "../../rovara-code/explicit-path.js";
import type { StepOutcome } from "./outcome.js";
import { knowledgeCommitToStore } from "../meta-repo/prepare-meta.js";
import type { PlanCritique } from "@agentx/contracts";
import { planCriticBlock } from "../../rovara-code/critic.js";
import { PREPARATION_FAILURES_MAX, SETUP_AGENT_FEATURE, WIKI_BUILD_FEATURE, setupNetworkBlockOf, stopOf, type SetupNetworkBlock, customerErrorWords, modelFailureWords, environmentRunFeatures, redactBlockReason, stopWords } from "@agentx/contracts";
import { legacyStopOfWords, planUnreadableStop, stepPauseOf, workflowStepStop } from "./step-stops.js";
import { setupAgentWireOf } from "../environment/run-state.js"; import { setupOutcomeLogOf } from "../prepare/outcome.js";
import { endSetupAgentTask } from "../environment/end.js";
import { endWikiBuildTask } from "../wiki-build/end.js";
import { closeSetupCheck } from "../workspace/task-less-check.js";

type ChangeOp = ReturnType<typeof change.set>;

export type StepStart = "STARTED" | "DUPLICATE" | "STALE" | "WAITING";

const WAIT_SECONDS = 15;
/** A row that has waited this long for the workspace is given up on (the worker that holds it is not going to answer). */
export const WAIT_ROW_MAX_SECONDS = 3_600;
/** After this many failed tries a row's step is given up on and the task blocks, naming the step. */
export const DISPATCH_ROW_ATTEMPTS_MAX = 8;
const backoffSeconds = (attempts: number): number => Math.min(15 * 60, 15 * 2 ** Math.max(0, attempts - 1));
const later = (deps: Pick<TaskFlowDeps, "now">, seconds: number): string => new Date((deps.now?.() ?? new Date()).getTime() + seconds * 1_000).toISOString();

export async function readWorkspace(deps: Pick<TaskFlowDeps, "store" | "companyId">, workspaceId: string): Promise<WorkspaceRecord | undefined> {
  return fromDocument<WorkspaceRecord>((await locateWorkspace(deps, workspaceId))?.workspace);
}

/** The workspace steps that hand it to one operation: BUSY, held by it, under the next fence. Applies only to a ready workspace nobody holds, at the fence read. */
export function holdWorkspaceItem(workspace: WorkspaceRecord, operationId: string, now: string): TransactItem {
  return {
    kind: "update",
    key: { pk: workspace.pk, sk: "META" },
    ops: [change.set("status", "BUSY"), change.set("activeOperationId", operationId), change.set("fence", workspace.fence + 1), change.set("updatedAt", now)],
    condition: when.and(when.eq("status", "READY"), when.eq("activeOperationId", null), when.eq("fence", workspace.fence)),
  };
}

export interface StepInput {
  task: TaskRecord;
  workspace: WorkspaceRecord;
  /** The idempotency name of this step: the same request id answers with the operation it made the first time. */
  requestId: string;
  prompt: string;
  /** The person whose press started this step in this request (a retry, a continue): it is charged to them. Absent: the dispatch row's `by` (the press that made it due), else nobody pressed. */
  by?: string;
  /** The server-selected tool boundary of the step; absent for a plain task's. */
  workflowMode?: Operation["workflowMode"];
  /** The workflow after this step's transition, and the revision it was computed from (a plain task has neither). */
  workflow?: { current: WorkflowSnapshot; next: WorkflowSnapshot };
  /** Rows and records that must commit with the step. */
  extra?: readonly TransactItem[];
  /** Worker features the step cannot run without. */
  requires?: readonly string[];
  /**
   * What kind of operation the step is: a workflow task step (the default), or the publication of the checked code (lane L10), which carries its own payload and no prompt. A workflow task's
   * workspace takes a publication without a workflow mode, since a publication is the flow's own step and not an ordinary run.
   */
  kind?: "task" | "publish" | "maintain";
  /** More of the worker's payload (a coding run's check commands and base, a publication's branch and tree). Never a secret: grants and capabilities are issued at delivery. */
  payload?: Record<string, JsonValue>;
  /** A publication's expectation, kept on the operation for the pull request callback to be held to. */
  publication?: PublicationExpectation;
  /** A push to an open pull request's expectation, kept on the operation for the update callback to be held to. */
  maintenance?: MaintenanceExpectation;
  /** Callback actions beyond the three every operation has. */
  extraActions?: readonly string[];
  /** The id the operation is made with, when the caller needs it before the operation exists (a publication names its branch after it). */
  operationId?: string;
  /** The program step the operation runs (the plan check's), recorded on it. */
  programStepId?: string;
  /** A conversation of the step's own (the plan check never shares the planner's); the caller writes its record with the step. Default: the task's conversation. */
  conversationId?: string;
  /** An ordered coding run's binding (spec 059), kept on the operation record. Its payload copy is in `payload.workflowDependencies`. */
  workflowDependencies?: WorkflowDependencyInvocation;
  workflowE2EAdmission?: E2EWorkflowAdmissionRef;
  /** A line for the operation's timeline (why parts run one after another, say), written with it as its first event. */
  firstEvent?: string;
  /** The people's messages this step was given (`acceptStepWithNotes` reads them): the task's mark moves past them in the step's own transaction, which holds only while the note count is the one read. */
  notes?: NotesForStep;
  /** A REVIEW step's second-review plan, kept on the operation for the review end. */
  secondReviewPlan?: SecondReviewOperationPlan;
  /** Design review: the round's binding and the source that serves its model, kept on the operation. */
  designReview?: DesignReviewBinding;
  modelSourceId?: string;
}

/** The person whose press made this step due: the request's own, else the one on the step's dispatch row (read at the revision the step is due at). Undefined: nobody pressed. */
async function pressedBy(deps: TaskFlowDeps, input: Pick<StepInput, "task" | "by" | "workflow">): Promise<string | undefined> {
  if (input.by !== undefined || input.workflow === undefined) return input.by;
  const row = await deps.store.get(dispatchRowKey(deps.companyId, input.task.taskId, input.workflow.current.revision));
  return typeof row?.["by"] === "string" ? row["by"] : undefined;
}

type StepAcceptInput = Parameters<typeof buildOperation>[1];
type StepOptionalFields = Pick<
  StepAcceptInput,
  | "operationId"
  | "workflowMode"
  | "programStepId"
  | "workflowRevision"
  | "publication"
  | "maintenance"
  | "workflowDependencies"
  | "workflowE2EAdmission"
  | "firstEvent"
  | "secondReviewPlan"
  | "designReview"
  | "modelSourceId"
>;

function extendCapabilityList(base: readonly string[] | undefined, extra: string, include: boolean): string[] | undefined {
  if (base === undefined && !include) return undefined;
  const list = base === undefined ? [] : [...base];
  if (include) list.push(extra);
  return list;
}

async function stepUsesContextSources(deps: TaskFlowDeps, input: StepInput, operationKind: "task" | "publish" | "maintain"): Promise<boolean> {
  // A stage that may read the project's sources and has some gets the capability to ask for them, and only on a worker that can use them. Build never does.
  // (A design review reviewer reads its packet, which already holds the project's source items, so it gets no capability of its own.)
  if (operationKind !== "task" || input.workflowMode === undefined || deps.contextSources === undefined) return false;
  if (!isContextSourceStage(input.workflowMode) || input.designReview !== undefined) return false;
  return deps.contextSources.stageHasSources({ project: input.task.project }, input.workflowMode);
}

function stepOperationOptions(input: StepInput, workflowRevision: number | undefined): StepOptionalFields {
  const options: StepOptionalFields = { ...applicationAdmissionFields(input) };
  if (input.operationId !== undefined) options.operationId = input.operationId;
  if (input.workflowMode !== undefined) options.workflowMode = input.workflowMode;
  if (input.programStepId !== undefined) options.programStepId = input.programStepId;
  if (workflowRevision !== undefined) options.workflowRevision = workflowRevision;
  if (input.publication !== undefined) options.publication = input.publication;
  if (input.maintenance !== undefined) options.maintenance = input.maintenance;
  if (input.workflowDependencies !== undefined) options.workflowDependencies = input.workflowDependencies;
  if (input.firstEvent !== undefined) options.firstEvent = input.firstEvent;
  if (input.secondReviewPlan !== undefined) options.secondReviewPlan = input.secondReviewPlan;
  if (input.designReview !== undefined) options.designReview = input.designReview;
  if (input.modelSourceId !== undefined) options.modelSourceId = input.modelSourceId;
  return options;
}

function stepDispatchSpec(input: StepInput, operationKind: "task" | "publish" | "maintain", prompt: string, withSources: boolean): DispatchSpec {
  const payload: Record<string, JsonValue> = operationKind !== "task"
    ? { ...input.payload }
    : {
        conversationId: input.conversationId ?? input.task.conversationId,
        prompt,
        ...(input.workflowMode === undefined ? {} : { workflowMode: input.workflowMode }),
        ...input.payload,
        ...(withSources ? { contextSources: true } : {}),
      };
  const requires = extendCapabilityList(input.requires, "task.contextSources.v1", withSources);
  const extraActions = extendCapabilityList(input.extraActions, "context-tools", withSources);
  return {
    kind: operationKind,
    projectRevision: input.workspace.projectRevision,
    payload,
    ...(requires === undefined ? {} : { requires }),
    ...(extraActions === undefined ? {} : { extraActions }),
  };
}

function stepTaskUpdateItem(deps: TaskFlowDeps, input: StepInput, now: string): TransactItem {
  const fed = input.notes === undefined ? undefined : notesFedUpdate(input.notes);
  const workflowWrite = input.workflow === undefined ? undefined : workflowWriteOps(input.workflow.current, input.workflow.next, { ownsFlow: true });
  const ops: ChangeOp[] = [];
  if (workflowWrite !== undefined) ops.push(...workflowWrite.ops);
  ops.push(change.set("updatedAt", now));
  if (fed !== undefined) ops.push(...fed.ops);
  const conditions: Condition[] = [when.eq("companyId", deps.companyId), when.notExists("closedAt"), when.notExists("closeOperationId")];
  if (input.workflow !== undefined && workflowWrite !== undefined) {
    conditions.push(when.eq(["workflow", "revision"], input.workflow.current.revision), ...workflowWrite.guard);
  }
  if (fed !== undefined) conditions.push(fed.condition);
  return { kind: "update", key: taskKey(input.task.taskId), ops, condition: when.and(...conditions) };
}

function stepTransactionItems(
  deps: TaskFlowDeps,
  input: StepInput,
  built: ReturnType<typeof buildOperation>,
  commentItems: readonly TransactItem[],
  permittedItems: readonly TransactItem[] | undefined,
  now: string,
  waitingItems: readonly TransactItem[],
): TransactItem[] {
  const items: TransactItem[] = combinedChecks([
    stepTaskUpdateItem(deps, input, now),
    holdWorkspaceItem(input.workspace, built.operation.id, now),
    ...built.items,
    ...commentItems,
    ...(permittedItems ?? []),
    ...(input.extra ?? []),
    // The "waiting on you" rows of the step's own transition: the step that takes the task out of a wait takes the rows out with it.
    ...waitingItems,
  ]);
  // The work events of the step's own transition (slice A4): extra items of the same transaction, left out when off or when they do not fit.
  if (input.workflow !== undefined) items.push(...flowWorkEventItems({ enabled: deps.workEvents, orgId: deps.companyId, project: input.task.project, before: input.workflow.current, after: input.workflow.next, room: TRANSACTION_ITEMS_MAX - items.length }));
  return items;
}

/**
 * The step gate for the workspace: "WAITING" while it is busy, or while its volume, released while its task waited, is prepared again (`re-prepare.ts`; the step is tried again when that ends); "STALE" for a released one with no one
 * recorded pull request head to put it back on (PV2: never prepared again, never at the base; the step does not wait for it and the task is blocked in words that say why); undefined for an idle workspace that has its volume.
 */
async function workspaceGate(deps: TaskFlowDeps, task: TaskRecord, workspace: WorkspaceRecord): Promise<"WAITING" | "STALE" | undefined> {
  if (workspace.status !== "READY" || workspace.activeOperationId !== null) return "WAITING";
  const preparingAgain = await rePreparing(deps, task, workspace);
  if (preparingAgain !== RE_PREPARE_NO_HEAD) return preparingAgain ? "WAITING" : undefined;
  if (task.workflow !== undefined) await blockTaskWorkflow(deps, task.taskId, task.workflow.revision, RE_PREPARE_NO_HEAD_TASK);
  return "STALE";
}

/** Accepts the operation for one step. `STALE` and `WAITING` write nothing. */
export async function acceptStep(deps: TaskFlowDeps, input: StepInput): Promise<{ result: StepStart; operation?: OperationRecord }> {
  assertPromptFits(input.prompt);
  const { task, workspace } = input;
  // A workflow task's workspace takes only the workflow's own steps, each with its server-selected tool boundary: a plain write-capable run is refused
  // (Cloud's GATED_TASK_TURN_REFUSAL).
  const operationKind = input.kind ?? "task";
  if (task.workflow !== undefined && input.workflowMode === undefined && operationKind === "task") throw agentXError("TASK_BUSY", "this task runs as a workflow: its steps are started by the workflow, not as ordinary runs");
  const location = await workspaceKeys(deps, workspace.id);
  const existing = await deps.store.get(location.operationRequestKey(workspace.ownerKey, input.requestId));
  if (existing !== undefined) return { result: "DUPLICATE" };
  // A workspace whose volume was released while its task waited on a person is prepared again first (`re-prepare.ts`); the step is tried again when that preparation ends.
  const gate = await workspaceGate(deps, task, workspace);
  if (gate !== undefined) return { result: gate };
  // START: a step that edits, checks or publishes waits for the install phase of a two-phase preparation. It is started now (the workspace is idle) and the step is tried again when the install ends (`handlePrepareEnded`).
  if (workspace.installPending === true && stepNeedsInstall(operationKind, input.workflowMode)) {
    await startInstallPhase(deps, task, workspace);
    return { result: "WAITING" };
  }
  // The person the step runs for must still be allowed to have it run, asked now and fenced into the step's own transaction.
  const permitted = await deps.access.checkStep(task, await pressedBy(deps, input));
  if (!permitted.allowed) {
    if (task.workflow !== undefined) await blockTaskWorkflow(deps, task.taskId, task.workflow.revision, permitted.message);
    return { result: "STALE" };
  }
  const withSources = await stepUsesContextSources(deps, input, operationKind);
  const comments = await commentsForPlanningStep(deps, input);
  const prompt = `${input.prompt}${comments.suffix}`;
  assertPromptFits(prompt);
  const now = iso(deps);
  const workflowRevision = input.workflow?.next.revision ?? task.workflow?.revision;
  const built = buildOperation(deps, {
    workspace: { pk: workspace.pk, id: workspace.id, ownerKey: workspace.ownerKey, fence: workspace.fence + 1 },
    kind: operationKind,
    requestId: input.requestId,
    now,
    conversationId: input.conversationId ?? task.conversationId,
    ...stepOperationOptions(input, workflowRevision),
    dispatch: stepDispatchSpec(input, operationKind, prompt, withSources),
    // The step runs for, and is charged to, the task's CURRENT owner when the host's check names one (a task handed over or taken over); else its starter, as before.
    requester: { personId: permitted.owner?.personId ?? task.developerId, provider: task.provider },
  });
  // The "waiting on you" steps are read again once if the commit was refused while the People list moved under their fence (an owner added or removed meanwhile), and only while the task has not moved on.
  const commit = async (): Promise<{ applied: boolean; fenceMoved: boolean }> => {
    const waiting = await decisionIndexStepsOfStep(deps, task, input.workflow);
    const result = await deps.store.transact(stepTransactionItems(deps, input, built, comments.items, permitted.items, now, waiting.items));
    return { applied: result.applied, fenceMoved: !result.applied && await peopleFenceMoved(deps, waiting) };
  };
  if (await withFenceRetry(deps, task.taskId, input.workflow?.current.revision, commit)) {
    // Handed to its queue now; a relay from a timer does it too if this one is lost, so a failure here never fails the step.
    await deps.outbox.relay({ companyId: deps.companyId, ids: [built.operation.id] }).catch((error: unknown) => log(deps, { event: "task_flow.relay_failed", error: error instanceof Error ? error.name : "unknown" }));
    return { result: "STARTED", operation: built.operation };
  }
  return stepRefusal(deps, input, comments.changed);
}

/** A comment conflict must keep an automatic planning row retryable while its workflow is still current. */
async function commentConflict(deps: TaskFlowDeps, input: StepInput, changed: (() => Promise<boolean>) | undefined): Promise<boolean> {
  if (changed === undefined || !await changed()) return false;
  const fresh = await readTask(deps, input.task.taskId);
  return fresh !== undefined && fresh.closedAt === undefined && fresh.closeOperationId === undefined && fresh.workflow !== undefined && fresh.workflow.revision === input.workflow?.current.revision;
}

/** Classify a rejected transaction without losing a still-current planning dispatch. No operation was committed. */
async function stepRefusal(deps: TaskFlowDeps, input: StepInput, commentsChanged: (() => Promise<boolean>) | undefined): Promise<{ result: StepStart }> {
  const { workspace } = input;
  const location = await workspaceKeys(deps, workspace.id);
  // The same request committed first, the workspace is taken, the comments changed, or the task moved on.
  if (await deps.store.get(location.operationRequestKey(workspace.ownerKey, input.requestId)) !== undefined) return { result: "DUPLICATE" };
  const fresh = await readWorkspace(deps, workspace.id);
  if (fresh !== undefined && (fresh.status !== "READY" || fresh.activeOperationId !== null || fresh.fence !== workspace.fence) && fresh.status !== "CLOSED" && fresh.status !== "PREPARATION_FAILED") return { result: "WAITING" };
  if (fresh?.status === "READY" && await commentConflict(deps, input, commentsChanged)) return { result: "WAITING" };
  return { result: "STALE" };
}

/**
 * The step started with the people's messages in its prompt: exactly those are "seen" now (a note per message), and the host may post its receipts; those the prompt had no room for are marked waiting. Never throws: a message's
 * receipt never costs the step.
 */
async function tellNotesSeen(deps: TaskFlowDeps, taskId: string, notes: NotesForStep): Promise<void> {
  try {
    const seen = await markNotesSeen(deps.store, taskId, notes.shownMessageIds ?? [], iso(deps), notes.waitingMessageIds ?? []);
    if (seen.length > 0) await deps.onNotesSeen?.(taskId, seen);
  } catch {
    // A receipt that is not posted is posted by nobody twice: the note is already marked.
  }
}

/** The payload of a step that is given people's messages: they may ask for more than the plan, so its plan never says the run writes tests of behaviour to keep alone. */
function payloadBesideNotes(payload: StepInput["payload"]): Pick<StepInput, "payload"> {
  const plan = payload?.["workflowApprovedPlan"] as { markdown?: JsonValue } | undefined;
  return typeof plan?.markdown !== "string" ? {} : { payload: { ...payload, workflowApprovedPlan: { ...plan, markdown: withoutOnlyKeep(plan.markdown) } } };
}

/**
 * `acceptStep` for a step that reads the people's messages (understanding, planning, coding): the notes no step has been given are put after the prompt, and the task's mark moves past them in the step's own
 * transaction. A note saved between the read and the commit fails that transaction on the note count, and the step is then read again with it (up to three times); any other refusal is `acceptStep`'s.
 */
export async function acceptStepWithNotes(deps: TaskFlowDeps, input: StepInput): Promise<{ result: StepStart; operation?: OperationRecord }> {
  // The flip-back setting: with step notes off a step reads none (the notes are still saved), exactly as before notes were read.
  if (deps.stepNotes === false) return acceptStep(deps, input);
  let task = input.task;
  for (let attempt = 1; ; attempt += 1) {
    const notes = await stepNotes(deps.store, task, input.requestId, { nowMs: (deps.now?.() ?? new Date()).getTime() });
    const accepted = await acceptStep(deps, { ...input, task, prompt: `${input.prompt}${notes.suffix}`, ...(notes.suffix === "" ? {} : payloadBesideNotes(input.payload)), notes });
    if (accepted.result === "STARTED") await tellNotesSeen(deps, task.taskId, notes);
    if (accepted.result !== "STALE" || attempt >= 3) return accepted;
    const fresh = await readTask(deps, task.taskId);
    // Only a note saved, or a message claimed for a live delivery, meanwhile is worth another read: the workflow is as it was and a count moved.
    if (fresh?.workflow === undefined || fresh.workflow.revision !== task.workflow?.revision || (fresh.threadNoteCount === notes.noteCount && fresh.threadNoteClaims === notes.claims)) return accepted;
    task = fresh;
  }
}

/**
 * Runs a commit, and runs it ONCE more when it was refused while the People list moved under the "waiting on you" rows' fence (an owner added or removed between the read and the commit), only while the task is still open at
 * the same workflow revision: a task that moved on is never retried (its writer reads it again). `commit` reads the owners afresh each time.
 */
async function withFenceRetry(deps: TaskFlowDeps, taskId: string, revision: number | undefined, commit: () => Promise<{ applied: boolean; fenceMoved: boolean }>): Promise<boolean> {
  const first = await commit();
  if (first.applied || !first.fenceMoved || !(await workflowStill(deps, taskId, revision))) return first.applied;
  return (await commit()).applied;
}

/** Whether the task is still open at this workflow revision (nothing else wrote it): a commit refused then failed on something other than the task moving on. */
async function workflowStill(deps: TaskFlowDeps, taskId: string, revision: number | undefined): Promise<boolean> {
  if (revision === undefined) return false;
  const fresh = await readTask(deps, taskId);
  return fresh !== undefined && fresh.closedAt === undefined && fresh.closeOperationId === undefined && fresh.workflow?.revision === revision;
}

/** The plan's up-to figure a plan commit writes in the same transaction (`runEstimate`), so the index steps of that transaction judge the admin-only spending rule on the new figure, not the old one. */
const planHighUsdOf = (ops: readonly ChangeOp[]): number | undefined => {
  for (const op of ops) {
    if (op.op === "set" && op.path.length === 1 && op.path[0] === "runEstimate") {
      const high = (op.value as { highUsd?: unknown } | null)?.highUsd;
      return typeof high === "number" ? high : undefined;
    }
  }
  return undefined;
};

/** Applies one workflow transition with no operation (a result recorded, a block), fenced on the revision it was computed from. False when the task moved on. */
export async function commitWorkflow(deps: TaskFlowDeps, task: TaskRecord, next: WorkflowSnapshot, extra: readonly TransactItem[] = [], taskOps: readonly ChangeOp[] = [], taskCondition?: Condition): Promise<boolean> {
  const current = task.workflow;
  if (current === undefined) return false;
  const write = workflowWriteOps(current, next, { ownsFlow: true });
  const commit = async (): Promise<{ applied: boolean; fenceMoved: boolean }> => {
    // The "waiting on you" rows of this transition (a plan to approve, a block, an answer): in the same transaction, so the wait and its rows cannot come apart. A writer whose own steps already remove a row (a close in the
    // same commit: `closeParts`) keeps its step: two steps on one key would refuse the whole transaction.
    const waiting = await decisionIndexSteps(deps, { task, before: current, after: next, ...(planHighUsdOf(taskOps) === undefined ? {} : { highUsd: planHighUsdOf(taskOps)! }) });
    const items: TransactItem[] = combinedChecks([
      {
        kind: "update", key: taskKey(task.taskId), ops: [...write.ops, ...taskOps, change.set("updatedAt", iso(deps))],
        condition: when.and(when.notExists("closedAt"), when.notExists("closeOperationId"), ...(taskCondition === undefined ? [] : [taskCondition]), when.eq(["workflow", "revision"], current.revision), ...write.guard),
      },
      ...extra,
      ...notWrittenBy(extra, waiting.items),
    ]);
    // The work events of this transition (slice A4): extra items of the same transaction, left out when off or when they do not fit.
    items.push(...flowWorkEventItems({ enabled: deps.workEvents, orgId: deps.companyId, project: task.project, before: current, after: next, room: TRANSACTION_ITEMS_MAX - items.length }));
    const result = await deps.store.transact(items);
    return { applied: result.applied, fenceMoved: !result.applied && await peopleFenceMoved(deps, waiting) };
  };
  const applied = await withFenceRetry(deps, task.taskId, current.revision, commit);
  // The write that ends the work (answered, plan rejected, closed) gives the task's open-task place back right then.
  if (applied) { await freeAfterWorkflowWrite(deps, task.taskId, task, { workflow: next }); await parkAfterWrite(deps, task.taskId, task, { workflow: next }); }
  return applied;
}

/** P6 follow-up: ends a test-strengthening round whose coding run was refused before it ran (READY) or stopped (RUNNING) where it began, with its milestone. False when the workflow is no such round or it cannot be rewound. */
async function endRefusedTestsRound(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot): Promise<boolean> {
  if (workflow.fixSource !== "tests" || workflow.stage !== "IMPLEMENT" || (workflow.state !== "READY" && workflow.state !== "RUNNING")) return false;
  const rewound = await testsRoundEndedWorkflow(deps, task, workflow);
  if (rewound === undefined) return false;
  const why = workflow.state === "READY" ? "notStarted" : "run";
  if (await commitWorkflow(deps, task, rewound, testsRoundEndedItems(deps, task, workflow, rewound, why))) {
    log(deps, { event: "build_step.test_strengthening_ended", taskId: task.taskId, why });
    await Promise.resolve(deps.milestones?.deliver(task.taskId)).catch(() => undefined);
  }
  return true;
}

/** The workflow, blocked with a reason the owner reads. A task that moved on is left alone. */
export async function blockTaskWorkflow(deps: TaskFlowDeps, taskId: string, expectedRevision: number, reason: string, stop?: Stop, typedStop?: TypedStop): Promise<void> {
  const task = await readTask(deps, taskId);
  const workflow = task?.workflow;
  if (task === undefined || task.closeOperationId !== undefined || task.closedAt !== undefined || workflow === undefined || workflow.revision !== expectedRevision || workflow.state === "COMPLETE") return;
  // P6 follow-up (combine): the coding run of a test-strengthening round refused before it ran (an admission or spending limit, the install's pause, the person no longer allowed) or stopped by one is never a block: the round
  // ends where it began (the merge wait, the round still counted), with the timeline line that says so. A round that cannot be rewound blocks as before.
  if (await endRefusedTestsRound(deps, task, workflow)) return;
  try {
    await commitWorkflow(deps, task, blockWorkflow(workflow, reason, iso(deps), { stop, typedStop }));
  } catch (error) {
    if (!(error instanceof WorkflowTransitionError)) throw error;
  }
}

// ---- The dispatch rows: the steps that start with no one asking ----

/** The changes the owner asked for in earlier plans of this task, oldest first (`PLAN_FEEDBACK#<revision>` items written with the decision). */
export const PLAN_FEEDBACK_SK_PREFIX = "PLAN_FEEDBACK#";
export const planFeedbackKey = (taskId: string, revision: number): DocumentKey => ({ pk: `DEVTASK#${taskId}`, sk: `${PLAN_FEEDBACK_SK_PREFIX}${String(revision).padStart(8, "0")}` });
export const PLAN_FEEDBACK_MAX = 20;
/** The newest `PLAN_FEEDBACK_MAX` requests for changes, oldest first: after a long back-and-forth the latest words are never the ones left out. */
export async function planFeedbackOf(deps: Pick<TaskFlowDeps, "store">, taskId: string): Promise<string[]> {
  const page = await deps.store.query({ pk: `DEVTASK#${taskId}`, sk: { op: "beginsWith", prefix: PLAN_FEEDBACK_SK_PREFIX }, descending: true, limit: PLAN_FEEDBACK_MAX });
  return page.items.reverse().flatMap((item) => (typeof item["text"] === "string" && item["text"] !== "" ? [item["text"]] : []));
}
/**
 * The plan check's points stored with the request for changes that made this workflow revision, apart from the person's words (`points` on the `PLAN_FEEDBACK` item of that revision). Only the revision that answers the request reads
 * them, so they do not build up across later revisions.
 */
export async function planChangePointsOf(deps: Pick<TaskFlowDeps, "store">, taskId: string, revision: number): Promise<PlanCritique["points"]> {
  const item = await deps.store.get(planFeedbackKey(taskId, revision));
  const points = item?.["points"];
  if (!Array.isArray(points)) return [];
  return points.flatMap((text, index) => (typeof text === "string" && text !== "" ? [{ id: `p${String(index + 1)}`, severity: "blocking" as const, text }] : []));
}

type PlanKind = "requirements" | "design" | "plan";

/**
 * What a planning run is given besides the request: the documents of the earlier phases the owner approved (a Full task's design is written from its requirements), and the earlier version of
 * the document being written again after a request for changes. A document that cannot be read (missing, or no longer matching its digest) is left out; the run then plans without it.
 */
export async function planContextOf(deps: Pick<TaskFlowDeps, "artifacts">, workflow: Pick<WorkflowSnapshot, "path" | "reviewPhase" | "artifacts">): Promise<{ earlier: Array<{ kind: PlanKind; markdown: string }>; previous?: string }> {
  if (deps.artifacts === undefined) return { earlier: [] };
  const current: PlanKind = workflow.path === "QUICK" || workflow.reviewPhase === "IMPLEMENTATION_PLAN" ? "plan" : workflow.reviewPhase === "DESIGN" ? "design" : "requirements";
  const order: PlanKind[] = ["requirements", "design", "plan"];
  const read = async (kind: PlanKind): Promise<string | undefined> => {
    const artifact = workflow.artifacts.filter((entry) => entry.type === kind).at(-1);
    if (artifact === undefined) return undefined;
    try {
      return (await loadWorkflowDocument(textReaderOf(deps.artifacts), artifact, { answers: "recommended" }))?.markdown;
    } catch {
      return undefined;
    }
  };
  const earlier: Array<{ kind: PlanKind; markdown: string }> = [];
  if (workflow.path === "FULL") {
    for (const kind of order.slice(0, order.indexOf(current))) {
      const markdown = await read(kind);
      if (markdown !== undefined) earlier.push({ kind, markdown });
    }
  }
  const previous = await read(current);
  return { earlier, ...(previous === undefined ? {} : { previous }) };
}

type DispatchRowTarget = Pick<DispatchRowRecord, "taskId" | "workflowRevision" | "kind" | "firstEvent">;
type ReadyIntentAssessment = Extract<NonNullable<NonNullable<WorkflowSnapshot["intent"]>["assessment"]>, { kind: "ready" }>;

interface PreparedDispatchStep {
  next: WorkflowSnapshot;
  prompt: string;
  mode: "UNDERSTAND" | "PLAN";
  requestId: string;
  /** A structured planning run says so in its payload, so the worker reads its answer as a plan document and the broker reads the same. */
  dispatched?: ReturnType<typeof structuredPlanDispatch>;
}

function isDispatchVersionSupported(workflow: WorkflowSnapshot, kind: DispatchRowRecord["kind"]): boolean {
  if (workflow.definitionVersion === "1.1.0") return true;
  // Only the Understand step needs a 1.1.0 workflow: with Understand off (1.0.0) the owner's request for changes still plans again, from the request and their words.
  return workflow.definitionVersion === "1.0.0" && (kind === "PLAN" || kind === "REPLAN");
}

function prepareUnderstandDispatch(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot): PreparedDispatchStep | undefined {
  if (workflow.stage !== "UNDERSTAND" || workflow.state !== "READY") return undefined;
  const prompts = deps.prompts ?? DEFAULT_PROMPTS;
  return {
    next: startWorkflowUnderstand(workflow, iso(deps)),
    prompt: prompts.understand({ requestText: task.requestText ?? "", intent: workflow.intent }),
    mode: "UNDERSTAND",
    requestId: workflowRequestId("agentx-understand", task.taskId, workflow.revision),
  };
}

async function prepareReplanDispatch(
  deps: TaskFlowDeps,
  task: TaskRecord,
  workflow: WorkflowSnapshot,
  row: DispatchRowTarget,
): Promise<PreparedDispatchStep | undefined> {
  // The planner's automatic second run: planning is RUNNING with no live run, one revision on; the row carries what the planner is told (the plan's problems, or what could not be read).
  const planPrompt = (row as Partial<DispatchRowRecord>).planPrompt ?? fromDocument<DispatchRowRecord>(await deps.store.get(dispatchRowKey(deps.companyId, row.taskId, row.workflowRevision)))?.planPrompt;
  // With Understand off there is no assessment to wait for: the run is told the request and the owner's words.
  if (planPrompt === undefined || workflow.stage !== "PLAN" || workflow.state !== "RUNNING") return undefined;
  if (workflow.definitionVersion === "1.1.0" && workflow.intent?.assessment?.kind !== "ready") return undefined;
  const structured = await structuredPlanContextOf(deps, task, workflow);
  // The second run is told the owner's change notes again: the plan it revises was written after them, and the run may be a new conversation.
  const feedback = await planFeedbackOf(deps, task.taskId);
  const prompts = deps.prompts ?? DEFAULT_PROMPTS;
  return {
    next: { ...workflow, revision: workflow.revision + 1, updatedAt: iso(deps) },
    prompt: prompts.plan({
      requestText: task.requestText ?? "", path: workflow.path, phase: workflow.reviewPhase, intent: workflow.intent, revision: planPrompt,
      ...(feedback.length === 0 ? {} : { feedback }),
      ...(structured === undefined ? {} : { structured }),
    }),
    dispatched: structuredPlanDispatch(structured, workflow, baseOf(task, workflow)),
    mode: "PLAN",
    requestId: workflowRequestId("agentx-auto-plan-revision", task.taskId, workflow.revision, createHash("sha256").update(planPrompt, "utf8").digest("hex")),
  };
}

async function buildPlanDispatchPrompt(
  deps: TaskFlowDeps,
  task: TaskRecord,
  workflow: WorkflowSnapshot,
  understood: ReadyIntentAssessment | undefined,
): Promise<{ prompt: string; dispatched: ReturnType<typeof structuredPlanDispatch> }> {
  const feedback = await planFeedbackOf(deps, task.taskId);
  const context = await planContextOf(deps, workflow);
  const structured = await structuredPlanContextOf(deps, task, workflow);
  const prompts = deps.prompts ?? DEFAULT_PROMPTS;
  const planInput: Parameters<typeof prompts.plan>[0] = {
    requestText: task.requestText ?? "", path: workflow.path, phase: workflow.reviewPhase, intent: workflow.intent,
  };
  if (understood !== undefined) { planInput.restatement = understood.restatement; planInput.assumptions = understood.assumptions; }
  if (feedback.length > 0) planInput.feedback = feedback;
  // The plan check's points the person's request for changes stood on: advice under the critic's header, only for the run that answers that request.
  const points = await planChangePointsOf(deps, task.taskId, workflow.revision);
  if (points.length > 0) planInput.revision = planCriticBlock(points);
  if (context.earlier.length > 0) planInput.earlier = context.earlier;
  if (context.previous !== undefined) planInput.previous = context.previous;
  if (structured !== undefined) {
    planInput.structured = structured;
    // Retry planning after an answer Rovara could not read: the planner is told what was wrong with it.
    if (task.planUnreadable !== undefined) planInput.revision = [planUnreadablePrompt(task.planUnreadable.errors), planInput.revision ?? ""].filter((part) => part !== "").join("\n\n");
  }
  const basePrompt = prompts.plan(planInput);
  const designInstructions = deps.designReview?.planInstructions(workflow);
  return {
    prompt: designInstructions === undefined ? basePrompt : `${basePrompt}\n\n${designInstructions}`,
    dispatched: structuredPlanDispatch(structured, workflow, baseOf(task, workflow)),
  };
}

async function preparePlanDispatch(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot): Promise<PreparedDispatchStep | undefined> {
  if (workflow.stage !== "PLAN" || workflow.state !== "READY") return undefined;
  const assessment = workflow.intent?.assessment;
  // Understand on: planning reads its assessment. Understand off (a 1.0.0 task, where the owner asked for changes to a plan): there is none, so the planner gets the request and what the owner asked to change.
  const understood = assessment?.kind === "ready" ? assessment : undefined;
  if (understood === undefined && workflow.definitionVersion !== "1.0.0") return undefined;
  const next = understood === undefined ? startWorkflowPlanWithoutUnderstand(workflow, iso(deps)) : startWorkflowPlanAfterUnderstand(workflow, iso(deps));
  const { prompt, dispatched } = await buildPlanDispatchPrompt(deps, task, workflow, understood);
  return {
    next,
    prompt,
    dispatched,
    mode: "PLAN",
    requestId: workflowRequestId(understood === undefined ? "agentx-plan-after-changes" : "agentx-plan-after-understand", task.taskId, workflow.revision),
  };
}

async function prepareReadingDispatch(
  deps: TaskFlowDeps,
  task: TaskRecord,
  workflow: WorkflowSnapshot,
  row: DispatchRowTarget,
): Promise<PreparedDispatchStep | undefined> {
  try {
    if (row.kind === "UNDERSTAND") return prepareUnderstandDispatch(deps, task, workflow);
    if (row.kind === "REPLAN") return await prepareReplanDispatch(deps, task, workflow, row);
    return await preparePlanDispatch(deps, task, workflow);
  } catch (error) {
    if (error instanceof WorkflowTransitionError) return undefined;
    throw error;
  }
}

/** Cloud's `startTaskWorkflowUnderstandFromSystem` and `startTaskWorkflowPlanFromSystem`, on the ports. */
export async function runDispatchRow(deps: TaskFlowDeps, row: DispatchRowTarget): Promise<StepStart> {
  // Any step after the plan (coding, reviews, the publication, a sync of the branch, Rovara's own fix of a block) is the build step's (lane L10).
  if (!READING_DISPATCH_KINDS.includes(row.kind)) {
    if (deps.buildSteps === undefined) throw agentXError("CONFIG_INVALID", "this install has no steps after the plan");
    return deps.buildSteps.runRow(deps, row);
  }
  const resolve = (): TransactItem => resolveRowItem(deps, row.taskId, row.workflowRevision);
  const task = await readTask(deps, row.taskId);
  const workflow = task?.workflow;
  const stale = async (): Promise<StepStart> => {
    await deps.store.transact([resolve()]);
    return "STALE";
  };
  if (task === undefined || task.closeOperationId !== undefined || task.closedAt !== undefined || workflow === undefined || workflow.revision !== row.workflowRevision) return stale();
  if (!isDispatchVersionSupported(workflow, row.kind)) return stale();
  const workspace = await readWorkspace(deps, task.workspaceId);
  if (workspace === undefined || workspace.status === "CLOSED" || workspace.status === "PREPARATION_FAILED") return stale();
  const prepared = await prepareReadingDispatch(deps, task, workflow, row);
  if (prepared === undefined) return stale();
  // The machine is still being set up (or another step holds the workspace): the step runs when it is ready, not before.
  if (workspace.status === "PREPARING") return "WAITING";
  const accepted = await acceptStepWithNotes(deps, {
    task, workspace, requestId: prepared.requestId, prompt: prepared.prompt, workflowMode: prepared.mode, workflow: { current: workflow, next: prepared.next }, extra: [resolve()],
    requires: prepared.dispatched?.requires ?? ["task.workflowMode"], ...(prepared.dispatched?.payload === undefined ? {} : { payload: prepared.dispatched.payload }),
    // A Retry's activity line (who asked, which step) is the run's first event, as it is on the build steps.
    ...(row.firstEvent === undefined ? {} : { firstEvent: row.firstEvent }),
  });
  if (accepted.result === "DUPLICATE") await deps.store.transact([resolve()]);
  return accepted.result;
}

const STEP_NAMES: Record<DispatchRowRecord["kind"], string> = {
  UNDERSTAND: "step that reads the request", PLAN: "planning step", REPLAN: "planning step", CRITIQUE: "plan check", CRITIC_REPLAN: "revision of the plan", IMPLEMENT: "coding step", CHECKS: "application checks", REVIEW: "reviews", PUBLISH: "pull request", SYNC: "merge of the base branch", AUTOFIX: "automatic fix",
};

async function blockDispatchFailure(deps: TaskFlowDeps, row: DispatchRowRecord, reason: string): Promise<void> {
  const task = await readTask(deps, row.taskId);
  if (row.kind === "REVIEW" && task?.workflow?.revision === row.workflowRevision && task.workflow.feedbackReview?.status === "COLLECTING") {
    const { failQueuedReview } = await import("../pr-feedback/recovery.js");
    if (await failQueuedReview(deps, task, reason)) return;
  }
  await blockTaskWorkflow(deps, row.taskId, row.workflowRevision, reason);
}

export interface DispatchSweepReport { started: number; waiting: number; stale: number; failed: number; blocked: number }

async function recordDispatchRowError(deps: TaskFlowDeps, row: DispatchRowRecord, error: unknown, report: DispatchSweepReport): Promise<void> {
  const attempts = row.attempts + 1;
  const message = error instanceof Error ? error.message : "unknown";
  log(deps, { event: "task_flow.dispatch_row_failed", taskId: row.taskId, kind: row.kind, attempts, error: error instanceof AgentXError ? error.code : "unknown", cause: message.slice(0, 300) });
  try {
    if (attempts >= DISPATCH_ROW_ATTEMPTS_MAX) {
      // Fixed plain words for the person; the raw cause (`message`: a store or machine error) stays in the dispatch row and the log, never in the block reason.
      const reason = row.kind === "REVIEW" ? WORKFLOW_BLOCK_REASONS.reviewsCouldNotStart : `Rovara could not start the ${STEP_NAMES[row.kind]}. Press Retry.`;
      await blockDispatchFailure(deps, row, reason);
      await deps.store.transact([resolveRowItem(deps, row.taskId, row.workflowRevision)]);
      report.blocked += 1;
      return;
    }
    await deps.store.transact([rescheduleRowItem(row, later(deps, backoffSeconds(attempts)), attempts, message)]);
    report.failed += 1;
  } catch (storeError) {
    // The store is failing too: this row is tried again by the next sweep; the rest of this sweep goes on.
    log(deps, { event: "task_flow.dispatch_row_bookkeeping_failed", taskId: row.taskId, error: storeError instanceof Error ? storeError.name : "unknown" });
    report.failed += 1;
  }
}

async function processDueDispatchRow(deps: TaskFlowDeps, row: DispatchRowRecord, report: DispatchSweepReport): Promise<void> {
  try {
    // A step whose preparation made again failed with the stop for it lost (a store that failed once, a restart) is stopped here, before the sweep drops its row as stale: no later pass would see it again. A failure of this is the row's own, retried.
    if (await stopForFailedRePrepare(deps, row.taskId)) {
      await deps.store.transact([resolveRowItem(deps, row.taskId, row.workflowRevision)]);
      report.stale += 1;
      return;
    }
    const result = await runDispatchRow(deps, row);
    if (result === "STARTED" || result === "DUPLICATE") {
      report.started += 1;
      return;
    }
    if (result === "STALE") {
      report.stale += 1;
      return;
    }
    // A run that waits in the person's line for an open-task place, and a preparation made again that is under way (it waited in the line, or for a machine, and its watch ends it if it hangs), is not a workspace that never
    // became free: the step's row waits.
    const overdue = Date.parse(iso(deps)) - Date.parse(row.createdAt) > WAIT_ROW_MAX_SECONDS * 1_000;
    const verdict = overdue ? await (await import("./resume-line.js")).overdueRowVerdict(deps, row.taskId) : "waits";
    // A workspace that is no longer busy at this second look (its preparation ended meanwhile) is not "never ready": the row is asked again at the next pass, as many times as a failing row is (`DISPATCH_ROW_ATTEMPTS_MAX`), so a
    // row that keeps finding this still ends.
    if (verdict === "free" && row.attempts + 1 < DISPATCH_ROW_ATTEMPTS_MAX) {
      report.waiting += 1;
      await deps.store.transact([rescheduleRowItem(row, later(deps, WAIT_SECONDS), row.attempts + 1)]);
      return;
    }
    if (verdict !== "waits") {
      // The workspace never became free for this step: it is not going to without help, so the owner is told instead of the row waiting for ever.
      await blockDispatchFailure(deps, row, "Rovara could not start the next step because the workspace did not become ready; retry it.");
      await deps.store.transact([resolveRowItem(deps, row.taskId, row.workflowRevision)]);
      report.blocked += 1;
      return;
    }
    report.waiting += 1;
    await deps.store.transact([rescheduleRowItem(row, later(deps, WAIT_SECONDS), row.attempts)]);
  } catch (error) {
    await recordDispatchRowError(deps, row, error, report);
  }
}

/** The recovery sweep for rows left behind (and the way a row becomes due after a backoff). Safe to run from a timer; a repeat of a step is the first one's duplicate. */
export async function runDueDispatches(deps: TaskFlowDeps, options: { limit?: number } = {}): Promise<DispatchSweepReport> {
  const report: DispatchSweepReport = { started: 0, waiting: 0, stale: 0, failed: 0, blocked: 0 };
  const rows = await dueDispatchRows(deps.store, deps.companyId, iso(deps), options.limit ?? 20);
  for (const row of rows) await processDueDispatchRow(deps, row, report);
  return report;
}

// ---- The first run of a task that has no Understand ----

/**
 * After the preparation: the task's first instructions are queued as a run (Cloud's pointer `pendingPrompt`, R3). A workflow task's is a PLAN-mode
 * run of the workflow that already started RUNNING at PLAN; a task with no workflow runs the instructions plainly.
 */
export async function queueFirstRun(deps: TaskFlowDeps, task: TaskRecord): Promise<StepStart> {
  const location = await workspaceKeys(deps, task.workspaceId);
  const pointer = fromDocument<TaskPointerRecord>(await deps.store.get(location.taskPointerKey()));
  if (pointer === undefined || pointer.pendingPrompt === undefined || pointer.cancelledAt !== undefined) return "STALE";
  const workspace = await readWorkspace(deps, task.workspaceId);
  if (workspace === undefined || workspace.status === "CLOSED" || workspace.status === "PREPARATION_FAILED") return "STALE";
  const mode = pointer.pendingWorkflowMode === "PLAN" ? "PLAN" as const : undefined;
  // A setup run's first step carries the limits it started with and the commits the preparation reported (read again now: the task passed in was read before the preparation's report was kept).
  const setup = pointer.pendingWorkflowMode === "SETUP_AGENT" ? await readTask(deps, task.taskId) : undefined;
  // A wiki build's first step carries the limits and pins it started with (the task record's, never a body's). A build task with no wire is not run as plain work.
  const wiki = pointer.pendingWorkflowMode === "WIKI_BUILD" ? (await readTask(deps, task.taskId))?.wikiBuild : undefined;
  if (pointer.pendingWorkflowMode === "WIKI_BUILD" && wiki === undefined) return "STALE";
  const accepted = await acceptStep(deps, {
    task, workspace, requestId: pointer.firstRequestId, prompt: pointer.pendingPrompt,
    ...(mode === undefined ? {} : { workflowMode: mode, requires: ["task.workflowMode"] }),
    ...(setup === undefined ? {} : {
      workflowMode: "SETUP_AGENT" as const, requires: ["task.workflowMode", SETUP_AGENT_FEATURE, ...(setup.environmentRun === undefined ? [] : environmentRunFeatures(setup.environmentRun))], extraActions: ["setup-agent"],
      payload: { setupAgent: JSON.parse(JSON.stringify(setupAgentWireOf(setup))) as JsonValue },
    }),
    ...(wiki === undefined ? {} : {
      workflowMode: "WIKI_BUILD" as const, requires: ["task.workflowMode", WIKI_BUILD_FEATURE], extraActions: ["wiki-build"],
      payload: { wikiBuild: JSON.parse(JSON.stringify(wiki)) as JsonValue },
    }),
    extra: [{ kind: "update", key: location.taskPointerKey(), ops: [change.remove("pendingPrompt"), change.remove("pendingWorkflowMode")], condition: when.exists("pendingPrompt") }],
  });
  if (accepted.result === "DUPLICATE") {
    // The first run was accepted and only the pointer was not cleared (or it was, by a repeat): clear it so the task no longer reads as starting.
    await deps.store.update({ key: location.taskPointerKey(), ops: [change.remove("pendingPrompt"), change.remove("pendingWorkflowMode")], condition: when.exists("pendingPrompt") });
  }
  return accepted.result;
}

// ---- What an ended operation moves ----

/**
 * After an operation's terminal result committed: the next move of the task. Idempotent: a repeat finds the step already taken (its request id is
 * the first one's) and does nothing. Never throws for a task that moved on.
 */
async function pauseInstallTask(deps: TaskFlowDeps, task: TaskRecord, operation: OperationRecord, ended: { status: string; error?: string | undefined; stop?: Stop | undefined }): Promise<boolean> {
  // Fixed gateway stops end the step with their own plain words, and the step waits for Retry: the install pause, a run whose price authorization no longer fits the call (a Retry mints a fresh one), and the gateway's table of company stops (GATEWAY_STOPS: no monthly AI limit, DEC 254zzz491).
  // B3: the stop is the worker's TYPED stop reason; its words and its typed stop are rendered from that kind. Only an end with no typed stop at all is read by its exact words (`legacyStopOfWords`, a worker of the release before).
  const pause = stepPauseOf(ended.stop ?? stopFromWords(deps, ended.error));
  if (ended.status !== "FAILED" || pause === undefined || task.workflow === undefined || operation.workflowRevision !== task.workflow.revision) return false;
  await blockStoppedStep(deps, task.taskId, operation, stopWords(pause), undefined, typedStopOfReason(pause));
  return true;
}

/** The narrow fallback for an end that came with no typed stop (step-stops.ts `legacyStopOfWords`), logged each time it decides, so its use is seen to end. */
function stopFromWords(deps: TaskFlowDeps, error: string | undefined): Stop | undefined {
  const stop = legacyStopOfWords(error);
  if (stop !== undefined) log(deps, { event: "task_flow.stop_read_from_words", kind: stop.limit });
  return stop;
}

type EndedOperation = { status: "SUCCEEDED" | "FAILED" | "CANCELLED" | "INTERRUPTED"; error?: string | undefined; /** W-STOP: the typed spending-limit stop of the end. */ stop?: Stop | undefined; outcome?: StepOutcome | undefined };
type UnderstoodOutcome = Extract<StepOutcome, { kind: "understood" }>;
type PlannedOutcome = Extract<StepOutcome, { kind: "planned" }>;

const BUILD_STEP_MODES = new Set<Operation["workflowMode"]>(["IMPLEMENT", "CHECKS", "REVIEW", "FEEDBACK_REVIEW", "PLAN_CRITIQUE"]);

function isBuildStepOperation(operation: OperationRecord): boolean {
  return operation.kind === "publish" || operation.kind === "maintain" || (operation.workflowMode !== undefined && BUILD_STEP_MODES.has(operation.workflowMode));
}

function liveSteerDeps(deps: TaskFlowDeps) {
  return { store: deps.store, ...(deps.now === undefined ? {} : { now: deps.now }), ...(deps.log === undefined ? {} : { log: deps.log }) };
}

async function handleSpecialPurposeEnd(deps: TaskFlowDeps, task: TaskRecord, operation: OperationRecord, ended: EndedOperation): Promise<boolean> {
  const failedPrepare = operation.kind === "prepare" && ended.status !== "SUCCEEDED";
  // A setup run's own operation, or its preparation failing, ends the run with what the broker reads of the worker's answer (idempotent: a repeat finds the result kept and changes nothing).
  if (task.purpose === "setup_agent" && ((operation.kind === "task" && operation.workflowMode === "SETUP_AGENT") || failedPrepare)) {
    await endSetupAgentTask(deps, task, operation, ended);
    return true;
  }
  // A wiki build's own operation, or its preparation failing, ends the run (idempotent: the first end word stands) and gives the workspace back.
  if (task.purpose === "wiki_build" && ((operation.kind === "task" && operation.workflowMode === "WIKI_BUILD") || failedPrepare)) {
    await endWikiBuildTask(deps, task, operation.kind === "prepare" ? { error: ended.error } : undefined);
    return true;
  }
  return false;
}

/** What a successful preparation reports of the commits it used, kept once on the task: the meta repository's commit and the base the code was prepared on. */
async function keepPreparedCommits(deps: TaskFlowDeps, task: TaskRecord, operation: OperationRecord, ended: EndedOperation): Promise<void> {
  if (ended.outcome?.kind !== "prepared") return;
  // The meta repository's commit is the one the broker chose for this preparation, kept only when the worker reports exactly it (a worker or an old manifest never decides it).
  if (task.knowledgeCommit === undefined) {
    const chosen = (operation.dispatch.payload["meta"] as { commit?: unknown } | undefined)?.commit;
    const keep = knowledgeCommitToStore(typeof chosen === "string" ? chosen : undefined, { knowledgeCommit: ended.outcome.knowledgeCommit });
    if (keep !== undefined) await deps.store.update({ key: taskKey(task.taskId), ops: [change.set("knowledgeCommit", keep), change.set("updatedAt", iso(deps))], condition: when.notExists("knowledgeCommit") });
  }
  if (ended.outcome.base !== undefined && task.preparedBase === undefined) {
    await deps.store.update({ key: taskKey(task.taskId), ops: [change.set("preparedBase", toDocument(ended.outcome.base)), change.set("updatedAt", iso(deps))], condition: when.notExists("preparedBase") });
  }
}

/**
 * A preparation made again for a released volume that did not succeed (OP-FIX 1227). The step that waited for it is dropped (`locate`), so a task whose workflow was READY for that step would stand there with nothing running and nothing
 * to press: Retry said "already running again", Merge "still changing", and no pass parks a READY task, so it held its place with no limit. It is stopped like any step that cannot run: the workflow is BLOCKED with plain words
 * (`REPREPARE_FAILED_TASK`), which waits on a person, so the park pass gives the place back once, and Retry opens the failed workspace and prepares it again. The failure's revision is written FIRST so that the Retry's step (a
 * later revision) is the one that opens it. A FIRST preparation's failure is the task's end and is handled in `preparationResultItems`, not here.
 */
async function stopAfterFailedRePrepare(deps: TaskFlowDeps, task: TaskRecord, operation: OperationRecord): Promise<void> {
  await noteRePrepareFailed(deps, task, operation);
  if (operation.rePrepare !== true) return;
  await stopForFailedRePrepare(deps, task.taskId, operation);
}

/** The preparation made again whose failure the workspace shows: its latest one, ended without success, at the workspace's own fence. Undefined when there is none. */
async function failedRePreparationOf(deps: TaskFlowDeps, workspace: WorkspaceRecord): Promise<OperationRecord | undefined> {
  const latest = (await workspaceOperations(deps, workspace.id)).filter((candidate) => candidate.kind === "prepare" && candidate.rePrepare === true).sort((a, b) => b.fence - a.fence)[0];
  return latest !== undefined && latest.fence === workspace.fence && ["FAILED", "CANCELLED", "INTERRUPTED"].includes(latest.status) ? latest : undefined;
}

/**
 * Stops the step that waited for a preparation made again that failed, once. It acts only on the failure THIS step waited for: the workspace still shows it (failed, released, idle), and the preparation that failed was started by
 * the workflow's own revision (`rePrepareFor`; an old result arriving again, or a step written later that never tried to prepare, is not that step). So a repeated result, one after a Retry started again, after a close or merge, or
 * for a newer step changes nothing. Three places stand waiting for it and each is ended in the way that fits it:
 *   - a step that was due (READY): BLOCKED in plain words, or, for a merge of the base branch, ended as a failed merge is (below);
 *   - a feedback review queued at the merge wait (WAITING, COLLECTING): failed in the words of its own failure, so the person's Retry review prepares again (`failQueuedReview`); left, its row is dropped as stale, the next
 *     tracking pass writes a new one, and its deadline never comes;
 *   - a task waiting on a person already (a block, the merge wait with nothing queued) needs nothing more.
 * Run by the failure's own result (`operation` given), and by the dispatch sweep for the step's row (found from the workspace), so a failure whose note or stop was lost (a store that failed once, a restart) is healed by the next
 * pass and not only by a result sent again. The failure's revision is written first, so that a later step is the one that opens the workspace again. A failed write is the caller's: the result is sent again, or the row retried.
 */
async function stopForFailedRePrepare(deps: TaskFlowDeps, taskId: string, given?: OperationRecord): Promise<boolean> {
  const fresh = await readTask(deps, taskId);
  const workflow = fresh?.workflow;
  if (fresh === undefined || workflow === undefined || fresh.closedAt !== undefined || fresh.closeOperationId !== undefined) return false;
  const workspace = await readWorkspace(deps, fresh.workspaceId);
  if (workspace === undefined || !rePrepareFailed(workspace) || workspace.activeOperationId !== null) return false;
  const failed = given === undefined ? await failedRePreparationOf(deps, workspace) : given;
  // A preparation an older broker started names no step: it was started for the revision the task was at when its failure was first noted (`noteRePrepareFailed` says the same).
  if (failed === undefined || failed.fence !== workspace.fence || (failed.rePrepareFor ?? workspace.rePrepareFailedRevision ?? workflow.revision) !== workflow.revision) return false;
  const waiting = workflow.stage === "WAIT_FOR_MERGE" && workflow.state === "WAITING" && workflow.feedbackReview?.status === "COLLECTING";
  if (!waiting && workflow.state !== "READY") return false;
  if (given === undefined) await noteRePrepareFailed(deps, fresh, failed);
  if (waiting) {
    const { failQueuedReview } = await import("../pr-feedback/recovery.js");
    return failQueuedReview(deps, fresh, REPREPARE_FAILED_TASK);
  }
  if (workflow.stage === "WAIT_FOR_MERGE" && workflow.branchSync !== undefined) return endBranchSyncAfterFailedRePrepare(deps, fresh, workflow, workspace, failed);
  const before = workflow.revision;
  await blockTaskWorkflow(deps, taskId, before, REPREPARE_FAILED_TASK);
  return (await readTask(deps, taskId))?.workflow?.revision !== before;
}

/**
 * A merge of the base branch that was due when its preparation failed ends as a merge that did not run does: the task waits for the merge again, and the next try waits twice as long each time (5, 10, 20, 40 minutes). These
 * failures are counted apart (`rePrepareFailures` on the workspace record, in a row for the head), neither as the merge's own failures nor as GitHub's outages (which never stop). At `PREPARATION_FAILURES_MAX` in a row the task gives up in the merge's existing words
 * ("Update it on GitHub", with the Update now press, which lets it try once more): a merge that was only to bring the branch up to date stops quietly, a conflict round's merge blocks the task with them, as they do there.
 */
async function endBranchSyncAfterFailedRePrepare(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot, workspace: WorkspaceRecord, failed: OperationRecord): Promise<boolean> {
  const now = iso(deps);
  const marker = workflow.branchSync!;
  const inARow = await countRePrepareFailure(deps, workspace, marker.expectedHeadCommit, failed, PREPARATION_FAILURES_MAX);
  if (inARow === undefined) return false;
  const ended = endWorkflowBranchSync(workflow, now, { failed: "preparation", preparationInARow: inARow });
  if ((ended.syncFailures?.count ?? 0) < SYNC_FAILURES_MAX) return commitWorkflow(deps, task, ended);
  const message = branchSyncGiveUpMessage("other");
  const next = marker.reason === "conflict" ? blockWorkflowBranchSync(ended, { reason: message, now }) : ended;
  const url = workflow.pullRequests?.find((entry) => entry.repositoryId === marker.repositoryId && entry.number === marker.number)?.url;
  const items = deps.milestones === undefined || url === undefined ? [] : deps.milestones.items({
    kind: "stuck", orgId: deps.companyId, taskId: task.taskId, ...(task.sessionId === undefined ? {} : { sessionId: task.sessionId }), at: now, text: message.slice(0, 500),
    pullRequests: [{ repository: marker.repositoryId, number: marker.number, url }],
  }, next.revision);
  return commitWorkflow(deps, task, next, items);
}

async function handlePrepareEnded(deps: TaskFlowDeps, task: TaskRecord, pointer: TaskPointerRecord, operation: OperationRecord, ended: EndedOperation): Promise<void> {
  if (ended.status !== "SUCCEEDED") return stopAfterFailedRePrepare(deps, task, operation);
  await keepPreparedCommits(deps, task, operation, ended);
  // HO-03: an install phase whose restore could not REACH its package registry is the environment's failure: the outcome is not kept as "setup went on" (the install is asked for again with the next step), and a step that was waiting on it stops here.
  const networkBlock = ended.outcome?.kind === "prepared" && isInstallPhase(operation) ? setupNetworkBlockOf(ended.outcome.setup) : undefined;
  // W-PREP: what the task's own preparation did with the project's setup, kept once (the PR section, the task notice and the auto-fix signal read it from the task).
  if (networkBlock === undefined && ended.outcome?.kind === "prepared" && ended.outcome.setup !== undefined && task.setupOutcome === undefined) {
    await deps.store.update({ key: taskKey(task.taskId), ops: [change.set("setupOutcome", toDocument(ended.outcome.setup)), change.set("updatedAt", iso(deps))], condition: when.notExists("setupOutcome") });
    // Which step stopped the setup and, for an exit 127, which program was not found (fixed fields: never the command or its output).
    log(deps, setupOutcomeLogOf(task.taskId, ended.outcome.setup));
  }
  // What the preparation detected to install (or why nothing), kept once for the pull request's "Test setup" line. Best effort: the task goes on whatever happens here.
  await keepDetectedInstallOnTask(deps, task);
  if (networkBlock !== undefined) {
    await stopAtSetupNetworkBlock(deps, task, operation, networkBlock);
    return;
  }
  if (pointer.pendingPrompt !== undefined) {
    await queueFirstRun(deps, task);
    return;
  }
  if (task.workflow !== undefined) {
    const row = await deps.store.get(dispatchRowKey(deps.companyId, task.taskId, task.workflow.revision));
    if (row !== undefined) await runDispatchRow(deps, row as unknown as DispatchRowRecord);
  }
}

/**
 * HO-03: the install phase ended with a restore that could not reach its package registry (a host the machines' DNS firewall does not allow, a registry that is down). The workspace is marked install-pending again, so the next step that
 * needs the install asks for it again (a Retry after an admin allowed the host runs the restore afresh, never the code on a workspace with no dependencies), and the task's `setupOutcome` is left unwritten for that run's own. A step that was due
 * (its dispatch row is there) is stopped now, with INSTALL_FAILED worded for the registry, before any coding round. With no step due (the plan waits for its owner) nothing is stopped: the owner's approval is the step, and it meets the install again.
 */
async function stopAtSetupNetworkBlock(deps: TaskFlowDeps, task: TaskRecord, operation: OperationRecord, block: SetupNetworkBlock): Promise<void> {
  const workspace = (await workspaceKeys(deps, task.workspaceId)).workspaceKey;
  // D3 review (combine): the mark is a condition write. Not applied (the workspace is busy or not ready), the next step does not ask for the install again: that is logged, and a due step is still stopped below.
  const marked = await deps.store.update({ key: workspace, ops: [change.set("installPending", true), change.set("updatedAt", iso(deps))], condition: when.and(when.eq("status", "READY"), when.eq("activeOperationId", null)) });
  const workflow = task.workflow;
  const due = workflow === undefined || workflow.state === "COMPLETE" ? undefined : await deps.store.get(dispatchRowKey(deps.companyId, task.taskId, workflow.revision));
  log(deps, { event: "task_flow.setup_registry_unreachable", taskId: task.taskId, operationId: operation.id, registry: block.registry, ...(block.host === undefined ? {} : { host: block.host }), stepDue: due !== undefined, installPendingMarked: marked.applied });
  if (workflow === undefined || due === undefined) return;
  const typedStop = stopOf("INSTALL_FAILED", { registry: block.registry, ...(block.host === undefined ? {} : { host: block.host }) });
  await blockTaskWorkflow(deps, task.taskId, workflow.revision, typedStop.cause, undefined, typedStop);
}

/** Copies the workspace's `detectedInstall` onto the task, once (the task's row is where the pull request reads it). Never throws. */
async function keepDetectedInstallOnTask(deps: TaskFlowDeps, task: TaskRecord): Promise<void> {
  if (task.detectedInstall !== undefined) return;
  try {
    const key = (await workspaceKeys(deps, task.workspaceId)).workspaceKey;
    const detected = (await deps.store.get(key))?.["detectedInstall"];
    if (!Array.isArray(detected) || detected.length === 0) return;
    await deps.store.update({ key: taskKey(task.taskId), ops: [change.set("detectedInstall", detected), change.set("updatedAt", iso(deps))], condition: when.notExists("detectedInstall") });
  } catch (error) {
    log(deps, { event: "detected_install.not_kept_on_task", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" });
  }
}

async function delegatePostPrepareEnd(deps: TaskFlowDeps, task: TaskRecord, operation: OperationRecord, ended: EndedOperation): Promise<boolean> {
  // The design review's own operations: a round of reviewers (plan-check mode), and the planner's answer to their findings.
  if (deps.designReview !== undefined && (operation.workflowMode === "PLAN_CRITIQUE" || deps.designReview.isResolveRun(task.workflow, operation))) {
    if (await deps.designReview.onEnded(deps, task, operation, ended)) return true;
  }
  // The steps after the plan: coding, a rerun of the checks, the reviews, the publication and the push of a fix (lane L10).
  if (isBuildStepOperation(operation)) {
    if (deps.buildSteps !== undefined) await deps.buildSteps.onEnded(deps, task, operation, ended);
    return true;
  }
  return false;
}

/**
 * The stop a failed planning or reading step pauses with: the task's own limit (the "Keep going?" card), or a spending limit of the company's (its month, the project's, a person's, the install's day, upkeep's; `limitStopOf`), or the used-up
 * Rovara AI allowance (AI-ALLOWANCE 1214): each keeps its own words and stop, so every surface says which limit it was and what raises it (beta 2026-12-15: they read "Something failed on Rovara's side"). Any other end has none.
 */
const pauseStopOf = (stop: Stop | undefined): Stop | undefined => keepGoingStopOf(stop) ?? (limitStopOf(stop) === undefined ? undefined : stop);

async function handleWorkflowStepFailure(
  deps: TaskFlowDeps,
  task: TaskRecord,
  workflow: WorkflowSnapshot,
  operation: OperationRecord,
  ended: EndedOperation,
): Promise<void> {
  if (ended.status === "CANCELLED") return;
  const what = operation.workflowMode === "UNDERSTAND" ? "reading the request" : "planning";
  // The step stopped because the owner's live message asks for a change outside the approved plan: the owner decides (Retry plans again with that message), and each message says so on its row.
  const reapproval = isReapprovalStop(ended.error);
  const detail = ended.error === undefined ? "" : `: ${customerErrorWords(ended.error)}`;
  // A run that hit the task's limit waits on the "Keep going?" card: its words name the card, and the stop is typed so the task view can tell.
  const keepGoing = reapproval ? undefined : pauseStopOf(ended.stop ?? stopFromWords(deps, ended.error));
  // A model call that did not go through is one sentence of its own (`The planning step stopped: the AI model call didn't go through. ...`); any other error follows "Rovara stopped while ...", without its code.
  const modelWords = ended.error === undefined ? undefined : modelFailureWords(ended.error, operation.workflowMode === "UNDERSTAND" ? undefined : "planning");
  const reason = reapproval ? WORKFLOW_BLOCK_REASONS.liveSteerReapproval : keepGoing !== undefined ? stopWords(keepGoing) : redactBlockReason(modelWords ?? `Rovara stopped while ${what}${detail}`, 500);
  // A failed planning or reading step is a stop with a code, a cause and a move; a limit pause and a re-approval are planned gates, never stops.
  const typedStop = workflowStepStop(reapproval || keepGoing !== undefined, ended.error, operation, deps);
  await blockTaskWorkflow(deps, task.taskId, workflow.revision, reason, keepGoing, typedStop);
  if (reapproval) await settleLiveSteerReapproval(liveSteerDeps(deps), task, ended.error);
}

function understandQuestionLogItems(task: TaskRecord, next: WorkflowSnapshot, now: string): TransactItem[] {
  // Understand's questions go in the task log in the same commit (a person is asked: every surface that draws the log can say so).
  if (next.stage !== "UNDERSTAND" || next.state !== "WAITING" || next.intent?.assessment?.kind !== "questions") return [];
  const asked = next.intent.assessment.questions;
  if (asked.length === 0) return [];
  // The log never stands in the way of the person's own change: an entry that cannot be made is left out.
  try {
    return taskLogItems({ orgId: task.companyId, taskId: task.taskId, entries: questionEntriesOf({ round: next.intent.rounds ?? 0, at: now, questions: asked }) });
  } catch {
    return [];
  }
}

async function handleUnderstoodOutcome(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot, outcome: UnderstoodOutcome): Promise<void> {
  const now = iso(deps);
  const isAnswer = typeof outcome.assessment === "object" && outcome.assessment !== null && (outcome.assessment as { kind?: unknown }).kind === "answer";
  if (isAnswer) {
    if (outcome.answerArtifact === undefined) throw new WorkflowTransitionError("an answer needs the file it was read from");
    await commitWorkflow(deps, task, answerWorkflowIntent(workflow, { expectedRevision: workflow.revision, assessment: outcome.assessment, artifact: outcome.answerArtifact, now }));
    return;
  }
  const assessed = recordIntentAssessment(workflow, { expectedRevision: workflow.revision, assessment: outcome.assessment, now });
  let next = assessed;
  // The design review: a ready reading that needs a design (or that the person asked to have reviewed) switches it on, which forces the Full path.
  if (deps.designReview !== undefined) next = await deps.designReview.afterUnderstand(deps, task, next, outcome.assessment, now);
  // The lighter flow: a request whose named files make it exactly small does not get the design review (or the Full path) a project default would give it; the skip and its record are in this commit.
  if (deps.lighterFlow === true && assessed.intent?.assessment !== undefined) {
    next = afterUnderstand({ assessed, considered: next, requestText: task.requestText, assessment: assessed.intent.assessment, explicitPath: isExplicitPath(workflow), at: now });
  }
  // A ready request goes on to planning with no one asking: the row commits with the transition, and is run right after.
  const toPlan = next.stage === "PLAN" && next.state === "READY";
  const logged = understandQuestionLogItems(task, next, now);
  const committed = await commitWorkflow(deps, task, next, [...(toPlan ? [dispatchRowItem(deps, task.taskId, next.revision, "PLAN", now)] : []), ...logged]);
  if (committed && logged.length > 0) await deps.taskLog?.changed(task.taskId);
  if (committed && toPlan) await runDispatchRow(deps, { taskId: task.taskId, workflowRevision: next.revision, kind: "PLAN" });
}

async function evaluateLighterPlanRoute(
  deps: TaskFlowDeps,
  task: TaskRecord,
  workflow: WorkflowSnapshot,
  submitted: WorkflowSnapshot,
  outcome: PlannedOutcome,
): Promise<{ lighter: boolean; routed: ReturnType<typeof smallPlanRoute> | undefined; skippedHere: boolean }> {
  // The change tier's ESTIMATE, before any code exists: from the files the plan names and the words of the request. It is replaced by the diff's tier after the build.
  // With the lighter flow on it also picks the steps: exactly small (the files of the plan, the request and Understand's reading) skips the plan check and the approval, in this same commit.
  const hadUnderstandSkip = (workflow.flow?.skippedSteps ?? []).some((step) => UNDERSTAND_SKIPS.includes(step));
  const lighter = workflowDocumentType(submitted) === "plan" && (deps.lighterFlow === true || hadUnderstandSkip);
  if (!lighter) return { lighter: false, routed: undefined, skippedHere: false };
  const loadedPlan = await loadWorkflowDocument(textReaderOf(deps.artifacts), outcome.artifact, {}).catch(() => undefined);
  const planText = loadedPlan?.markdown;
  const costHighUsd = (await planRunEstimate(deps, task, submitted, outcome.cites?.plan ?? (loadedPlan?.format === "structured" ? loadedPlan.plan : undefined)))?.estimate.highUsd;
  const routed = smallPlanRoute({ submitted, plan: outcome.cites?.plan, requestText: task.requestText, noChangeNeeded: outcome.noChangeNeeded === true, at: iso(deps), planText, costHighUsd });
  // The plan skips its own steps only with the switch on; steps Understand skipped for a change the plan shows is not small come back (whatever the switch says now).
  const skippedHere = deps.lighterFlow === true && (routed?.skipped.length ?? 0) > 0;
  return { lighter: true, routed, skippedHere };
}

async function maybeRestorePlanningSteps(
  deps: TaskFlowDeps,
  task: TaskRecord,
  workflow: WorkflowSnapshot,
  routedFlow: WorkflowSnapshot["flow"],
): Promise<boolean> {
  const restore = restoredForPlanning(workflow, routedFlow ?? workflow.flow, iso(deps));
  if (restore === undefined) return false;
  let ready = restore.workflow;
  if (restore.restored.includes("design_review") && deps.designReview !== undefined && ready.intent?.assessment !== undefined) {
    ready = await deps.designReview.afterUnderstand(deps, task, ready, ready.intent.assessment, iso(deps));
  }
  if (ready.designReview === undefined && restore.restored.includes("requirements_approval")) ready = toFull(ready);
  const committedRestore = await commitWorkflow(deps, task, ready, [dispatchRowItem(deps, task.taskId, ready.revision, "PLAN", iso(deps))]);
  log(deps, { event: "task_flow.planning_restored", taskId: task.taskId, level: ready.flow?.tier?.level, restored: restore.restored, designReview: ready.designReview !== undefined });
  if (committedRestore) await runDispatchRow(deps, { taskId: task.taskId, workflowRevision: ready.revision, kind: "PLAN" });
  return true;
}

/**
 * The task fields a plan commit writes. `approved`: the commit itself moves a small plan on to coding with no decision (the lighter flow), so THIS is the moment the task's limit is frozen (the estimate's limit
 * is already derived from the task's cap and the maximum, so it is the figure `taskLimitFreezeOps` would write at an approval): a plan that skips its approval is still held to its limit and signs it into its token.
 */
export function planCommitTaskOps(task: TaskRecord, estimate: RunEstimate | undefined, sizeOps: readonly ChangeOp[], approved: boolean, fromPlan = false): ChangeOp[] {
  const ops: ChangeOp[] = [];
  if (task.planUnreadable !== undefined) ops.push(change.remove("planUnreadable"));
  if (estimate !== undefined) ops.push(change.set("runEstimate", estimate as unknown as JsonValue));
  // That the figures are the plan's own is kept beside the estimate, never inside it (an older build's strict estimate has no such key); a plan priced the other way clears it.
  if (estimate !== undefined && fromPlan) ops.push(change.set("runEstimateFromPlan", true));
  else if (task.runEstimateFromPlan !== undefined) ops.push(change.remove("runEstimateFromPlan"));
  const limit = approved && estimate !== undefined ? Math.round(estimate.runLimitUsd * 1_000_000) : 0;
  if (limit > 0 && Number.isSafeInteger(limit)) ops.push(change.set("taskLimitMicros", limit));
  // A plan that goes on to coding is past its planning: the allowance and the mark of its last card go.
  if (approved) ops.push(...planningEndedOps(task));
  ops.push(...sizeOps);
  return ops;
}

async function runAfterPlanCommit(
  deps: TaskFlowDeps,
  task: TaskRecord,
  next: WorkflowSnapshot,
  outcome: PlannedOutcome,
  follow: { toCheck: boolean; toCode: boolean },
): Promise<void> {
  if (follow.toCheck) await runDispatchRow(deps, { taskId: task.taskId, workflowRevision: next.revision, kind: "CRITIQUE" });
  if (follow.toCode) {
    log(deps, { event: "task_flow.planning_skipped", taskId: task.taskId, level: next.flow?.tier?.level, kinds: next.flow?.tier?.kinds, skipped: next.flow?.skippedSteps, reasons: next.flow?.tier?.reasons.map((reason) => reason.code) });
    await runDispatchRow(deps, { taskId: task.taskId, workflowRevision: next.revision, kind: "IMPLEMENT" });
  }
  // The code the plan cites is read after the plan is committed, so a slow or failing code host never holds the plan up.
  if (outcome.cites !== undefined) {
    await deps.afterPlanStored?.({ task, workflow: next, artifactId: outcome.artifact.id, artifactSha256: outcome.artifact.sha256, plan: outcome.cites.plan, prefix: outcome.cites.prefix })
      .catch((error: unknown) => log(deps, { event: "task_flow.after_plan_stored_failed", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" }));
  }
}

async function handlePlannedOutcome(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot, outcome: PlannedOutcome): Promise<void> {
  const submitted = submitWorkflowArtifact(workflow, {
    expectedRevision: workflow.revision, artifact: outcome.artifact, now: iso(deps),
    ...(outcome.proposal === undefined ? {} : { proposal: outcome.proposal }),
    ...(outcome.noChangeNeeded === true ? { noChangeNeeded: true } : {}),
  });
  const { lighter, routed, skippedHere } = await evaluateLighterPlanRoute(deps, task, workflow, submitted, outcome);
  if (lighter && !skippedHere && await maybeRestorePlanningSteps(deps, task, workflow, routed?.workflow.flow)) return;
  const routedNext = skippedHere || deps.lighterFlow === true ? routed?.workflow : undefined;
  const next = routedNext ?? withTierEstimate(submitted, outcome.cites?.plan, task.requestText, iso(deps));
  const toCode = skippedHere && next.stage === "IMPLEMENT" && next.state === "READY";
  // A version 2 coding plan is read by a second step before a person sees it: the check is a row like every automatic step, written with the plan.
  const toCheck = next.stage === "PLAN_CRITIQUE" && next.state === "READY";
  // What the run is expected to cost, from the cost of the project's earlier runs (or the default for the path), kept on the task beside the plan: the plan page, the decision card's risk, the session and the tools read it. SF-1a: beside it, how big a Quick plan looks (`quickSize`, record only: nothing offers from it yet), written in the same commit.
  const priced = workflowDocumentType(next) === "plan" ? await planDocumentOf(deps, outcome.artifact, outcome.cites?.plan) : undefined;
  const pricing = await planRunEstimate(deps, task, next, priced);
  const estimate = pricing?.estimate;
  const sizeOps = [...await quickSizeOps(deps, task, next, { artifact: outcome.artifact, plan: outcome.cites?.plan }), ...planSizeOps(task, priced)];
  const extra: TransactItem[] = [];
  // How the planner handled each comment Request changes sent, in the same commit as the version it wrote (a plan that is not stored never leaves an answer behind).
  if (outcome.commentAnswers !== undefined) extra.push({ kind: "put", item: { ...plannerAnswersKey(task.taskId, outcome.artifact.id), entityType: "PLANNER_ANSWERS", taskId: task.taskId, artifactId: outcome.artifact.id, ...outcome.commentAnswers, at: iso(deps) }, condition: when.absent() });
  if (toCheck) extra.push(dispatchRowItem(deps, task.taskId, next.revision, "CRITIQUE", iso(deps)));
  else if (toCode) extra.push(dispatchRowItem(deps, task.taskId, next.revision, "IMPLEMENT", iso(deps)));
  const committed = await commitWorkflow(deps, task, next, extra, planCommitTaskOps(task, estimate, sizeOps, toCode, pricing?.fromPlan === true));
  if (committed) await runAfterPlanCommit(deps, task, next, outcome, { toCheck, toCode });
}

async function applyReadingStepOutcome(
  deps: TaskFlowDeps,
  task: TaskRecord,
  workflow: WorkflowSnapshot,
  mode: Operation["workflowMode"],
  outcome: StepOutcome | undefined,
): Promise<boolean> {
  if (mode === "UNDERSTAND" && outcome?.kind === "understood") {
    await handleUnderstoodOutcome(deps, task, workflow, outcome);
    return true;
  }
  if (mode === "PLAN" && outcome?.kind === "planned") {
    await handlePlannedOutcome(deps, task, workflow, outcome);
    return true;
  }
  if (mode === "PLAN" && outcome?.kind === "plan_unreadable") {
    // The answer could not be read and the automatic second run is spent: planning blocks, with the problems kept for Retry planning (and a fixed category for the owner's message).
    const next = blockWorkflow(workflow, WORKFLOW_BLOCK_REASONS.planUnreadable, iso(deps), { typedStop: planUnreadableStop(outcome.autoRetried === true) });
    await commitWorkflow(deps, task, next, [], [change.set("planUnreadable", toDocument({ workflowRevision: next.revision, errors: outcome.errors, category: outcome.category, ...(outcome.autoRetried === true ? { autoRetried: true } : {}) }))]);
    return true;
  }
  if (mode === "PLAN" && outcome?.kind === "plan_again") {
    // Nothing is shown to the owner: planning stays RUNNING one revision on, and a row starts the planner again with what was wrong (Cloud's REPLAN row).
    const now = iso(deps);
    const next = WorkflowSnapshotSchema.parse({ ...workflow, revision: workflow.revision + 1, updatedAt: now });
    const committed = await commitWorkflow(deps, task, next, [dispatchRowItem(deps, task.taskId, next.revision, "REPLAN", now, now, undefined, outcome.prompt)], [change.set("planSelfCheck", toDocument(outcome.selfCheck)), ...(outcome.rowsSentBack === undefined ? [] : [change.set("planRowsSentBack", toDocument(outcome.rowsSentBack))])]);
    if (committed) await runDispatchRow(deps, { taskId: task.taskId, workflowRevision: next.revision, kind: "REPLAN" });
    return true;
  }
  return false;
}

async function handleReadingStepSuccess(
  deps: TaskFlowDeps,
  task: TaskRecord,
  workflow: WorkflowSnapshot,
  mode: Operation["workflowMode"],
  outcome: StepOutcome | undefined,
): Promise<void> {
  try {
    if (await applyReadingStepOutcome(deps, task, workflow, mode, outcome)) return;
  } catch (error) {
    if (!(error instanceof WorkflowTransitionError)) throw error;
    await blockTaskWorkflow(deps, task.taskId, workflow.revision, "Rovara could not read the result of this step; retry it.");
    return;
  }
  // A result with no outcome the step understands: the step ended without what it was asked for.
  if (mode === "UNDERSTAND" || mode === "PLAN") {
    await blockTaskWorkflow(deps, task.taskId, workflow.revision, "Rovara could not read the result of this step; retry it.");
  }
}

export async function onOperationEnded(deps: TaskFlowDeps, operation: OperationRecord, ended: EndedOperation): Promise<void> {
  await moveAfterEnd(deps, operation, ended);
  // START: a plan (or its check) that left the workspace idle starts the install phase, which runs while the person reads the plan.
  await startInstallAfterPlan(deps, operation, ended.status);
}

async function moveAfterEnd(deps: TaskFlowDeps, operation: OperationRecord, ended: EndedOperation): Promise<void> {
  const pointer = fromDocument<TaskPointerRecord>(await deps.store.get((await workspaceKeys(deps, operation.workspaceId)).taskPointerKey()));
  if (pointer === undefined) {
    // A workspace with no task is a project's setup check: its preparation ended, so its workspace and machine are closed.
    if (operation.kind === "prepare") await closeSetupCheck(deps, operation.workspaceId);
    return;
  }
  const task = await readTask(deps, pointer.taskId);
  if (task === undefined || task.closeOperationId !== undefined || task.closedAt !== undefined || await pauseInstallTask(deps, task, operation, ended)) return;
  if (await handleSpecialPurposeEnd(deps, task, operation, ended)) return;
  if (operation.kind === "prepare") {
    await handlePrepareEnded(deps, task, pointer, operation, ended);
    return;
  }
  const succeeded = ended.status === "SUCCEEDED";
  // A step that took live messages and did not succeed runs again without them: their notes stop saying "already given" so the re-run reads them as new (scoped to this attempt; never throws).
  if (!succeeded && operation.kind === "task") await clearLiveDeliveredSince(liveSteerDeps(deps), task.taskId, operation.createdAt);
  if (await delegatePostPrepareEnd(deps, task, operation, ended)) return;
  const workflow = task.workflow;
  if (workflow === undefined || operation.workflowMode === undefined || operation.workflowRevision === undefined || workflow.revision !== operation.workflowRevision) return;
  if (!succeeded) {
    await handleWorkflowStepFailure(deps, task, workflow, operation, ended);
    return;
  }
  await handleReadingStepSuccess(deps, task, workflow, operation.workflowMode, ended.outcome);
}

/** The workflow with the change tier's estimate written, for a coding plan; a task whose tier already comes from a diff keeps it (the estimate never replaces a real tier). */
function withTierEstimate(workflow: WorkflowSnapshot, plan: PlanDocument | undefined, requestText: string | undefined, at: string): WorkflowSnapshot {
  if (workflowDocumentType(workflow) !== "plan") return workflow;
  const kept = workflow.flow?.tier;
  if (kept !== undefined && kept.source !== "estimate") return workflow;
  const estimate = estimateTier({ plannedPaths: plan === undefined ? undefined : planFiles(plan), requestText }, { at });
  return { ...workflow, flow: recordTier(workflow.flow, estimate).flow };
}

/**
 * The expected cost of the run a coding plan starts: the estimate service's figure for the plan's path (the project's own calibrated profiles when it has enough completed tasks, else the defaults), priced at the models the install's stages run on now (the same read Start takes). Undefined when the plan is not a coding
 * plan or the install has nothing to price against (no `estimateContext`, or its read failed): the task then shows no estimate, which is never read as a cheap one. Best effort; it never holds the plan up.
 */
async function planRunEstimate(deps: TaskFlowDeps, task: TaskRecord, workflow: WorkflowSnapshot, plan?: PlanDocument): Promise<{ estimate: RunEstimate; /** The figures are the plan's own price for the work still to do (a Full plan). */ fromPlan: boolean } | undefined> {
  if (workflowDocumentType(workflow) !== "plan" || deps.estimateContext === undefined) return undefined;
  try {
    const path = estimatePathOf({ workflow });
    // The limit the plan raises (owner decision 2026-12-06): what the task's cap is now, under the install's safety net. A cap that cannot be read leaves the bootstrap ceiling to start from.
    const limits = { currentLimitUsd: await deps.taskCapUsd?.(task).catch(() => undefined), maximumUsd: await deps.taskMaximumUsd?.(task).catch(() => undefined) };
    // A Full plan is priced from its own size and what planning used (owner decision 2026-12-03); the start figure covers its planning only.
    if (path === "FULL") { const context = await deps.estimateContext(task.project); return { estimate: await fullPlanEstimate(deps, task, { plan, stages: context.stages, limits, mutationCheck: context.mutationCheck }), fromPlan: true }; }
    // The figure the task started with stands (the start box and the plan card say the same, and the limit follows it) while its stages are still priced at the same models and price tables; a plan that cannot use
    // it (another path, or a model or rate changed since Start) is priced afresh, and says so when its figure is not the start box's. A failed read of today's pricing keeps the start figure.
    const comparison = task.startComparison;
    let estimate: ReturnType<typeof estimateTask>;
    try {
      const { stages, mutationCheck } = await deps.estimateContext(task.project);
      estimate = estimateTask({ path, stages, options: tickedOptions(comparison), ...(mutationCheck === true ? { mutationCheck: true } : {}), profiles: await calibratedProfiles({ store: deps.store }, { orgId: deps.companyId, project: task.project, path }) });
    } catch (error) {
      const started = runEstimateFromStart(comparison, path, limits);
      if (started !== undefined) return { estimate: started, fromPlan: false };
      throw error;
    }
    const started = runEstimateFromStart(comparison, path, limits, estimate.stages);
    if (started !== undefined) return { estimate: started, fromPlan: false };
    const fresh = runEstimateOf(estimate, limits);
    const shown = comparison?.options.find((option) => option.path === comparison.selectedPath)?.range;
    const same = shown?.state === "available" && cleanUsd(shown.value.lowMicros / 1_000_000) === fresh.lowUsd && cleanUsd(shown.value.highMicros / 1_000_000) === fresh.highUsd;
    return { estimate: comparison === undefined || same ? fresh : { ...fresh, updatedAfterPlanning: true }, fromPlan: false };
  } catch {
    return undefined;
  }
}

export type { DispatchSpec, DocumentKey };

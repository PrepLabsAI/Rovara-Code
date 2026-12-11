// The decision service: the one approval gate over the workflow document of a task (the plan, the requirements or the design waiting for a person), and the actions the surfaces call (`decidePlan`, `decideDesign`, a
// pull request comment's `decide`). A host composes it over its own approvers and audit sink; the core's gate decides who may approve and the service never does.
//
//   - the tier of the document waiting now is read from the document itself (the files it names, the claims nothing proves), so a plan nobody could grade is never graded low;
//   - the work breakdown of a plan is bound by every surface that approves (the graph in the stored document the approval's digest names);
//   - an approved plan starts coding with no one asking (a dispatch row, like every automatic step), an approved design leaves its approval record for the pull request's Proof section.
//
// Who decides as the task's owner is the host's rule: `workflowSubject` carries it (`ownerProvider`, `collaboratorsMayDecide`, `actorFor`); the defaults are one owner who decides everything. A host adds its own
// kinds of decision (a test environment, a setup run) with `subjects`.
import { releaseFinishedPlace } from "../core/task-flow/finished-slots.js";
import { SubjectRefusal } from "../core/decisions/approval-gate.js";
import { SPEND_UNKNOWN } from "../core/task-flow/owner-round.js";
import type { TaskRecord } from "../core/task-flow/records.js";
import { PLAN_NEEDS_ADMIN_WORDS, WorkflowArtifactSchema, planNeedsAdmin, redactText, type Approvers, type AuditSink, type DocumentStore, type IdentityProvider, type ObjectStorage, type Principal, type TransactItem, type WorkflowSnapshot } from "@agentx/contracts";
import { textReaderOf } from "../core/build-step/plan-input.js";
import { createDecisionGate, type DecisionGate, type DecisionGatePolicy, type DecisionSubject } from "../core/decisions/approval-gate.js";
import { createDecisionActions } from "../core/decisions/local-actions.js";
import { WORKFLOW_DOCUMENT_KIND, createWorkflowDocumentSubject, currentDocumentType, type WorkflowSubjectOptions } from "../core/decisions/workflow-subject.js";
import { checkDesignApproval, designApprovalRecordItems, gradeApprovalRisk } from "../core/design-review/decision.js";
import { loadPlanDocument, planFactsOf } from "../core/plan/document.js";
import { standingBlockingTexts } from "../rovara-code/critique-lines.js";
import { pressedRowItem } from "../core/task-flow/dispatch-rows.js";
import type { TaskFlowDeps } from "../core/task-flow/deps.js";
import { planFeedbackKey } from "../core/task-flow/stage-machine.js";
import { taskLimitFreezeOps } from "../core/task-flow/task-limit.js";
import { breakdownForApproval } from "../core/work-breakdown/plan-graph.js";
import { confirmPlanFeature } from "../core/report/confirm-plan-feature.js";
import { loadWorkflowDocument } from "../developer/plan-document-reader.js";
import { designAtRequirements } from "../core/design-review/second-look.js";
import { TRANSACTION_ITEMS_MAX, flowWorkEventItems } from "../core/work-events/flow-events.js";
import { decisionIndexItemsOfRecord } from "../core/task-flow/decision-index.js";
import { combinedChecks } from "../core/task-flow/transaction-checks.js";

/** The words a plan check's blocking point is stored with in the change request: one line, redacted, cut. */
const pointWords = (text: string): string => redactText(text).replace(/\s+/gu, " ").trim().slice(0, 500);

/**
 * What the owner asked for when a plan is sent back: the person's own words, redacted, and nothing else. The plan check's points are never spliced into this line: the planner lists every stored line as the owner's instruction,
 * and a model's text must not carry the owner's authority (`changeRequestPointsOf` keeps them apart).
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- the plan as it was is taken so a caller states what it is answering; the check's points are never part of these words (see `changeRequestPointsOf`)
export function changeRequestOf(attempt: { outcome?: string | undefined; reason?: string | undefined }, _before: Pick<WorkflowSnapshot, "critique">): string {
  return redactText((attempt.reason ?? "").trim());
}

/**
 * The plan check's blocking problems that still stand for the plan the person read, when they send it back with a request for changes, so "Ask for changes and Rovara will fix them" is true. They are dropped from the workflow with the
 * sent-back plan (`decideWorkflow`), so they are read from the plan as it was (`before`) and stored apart from the person's words (`points` on the same item); the planner is given them as the critic's advice, for this revision only.
 * Each is redacted, on one line and cut.
 */
export function changeRequestPointsOf(attempt: { outcome?: string | undefined; reason?: string | undefined }, before: Pick<WorkflowSnapshot, "critique">): string[] {
  if (attempt.outcome !== "request_changes") return [];
  return standingBlockingTexts(before.critique).map(pointWords).filter((point) => point !== "");
}

export interface DecisionServiceOptions {
  flow: TaskFlowDeps;
  /** Where the checked documents are kept. */
  blobs: ObjectStorage;
  store: DocumentStore;
  approvers: Approvers;
  audit: AuditSink;
  companyId: string;
  /** Other kinds of decision this host has (a test environment, a setup run, a design choice). */
  subjects?: readonly DecisionSubject[];
  /** Who decides as the task's owner. Default: one owner who decides everything, and a verified collaborator as a project approver. */
  workflowSubject?: Pick<WorkflowSubjectOptions, "ownerProvider" | "collaboratorsMayDecide" | "actorFor" | "ownerActing">;
  /** Optional host policy for the approval gate; omitted keeps the gate defaults. */
  policy?: DecisionGatePolicy;
  identity?: Pick<IdentityProvider, "capabilities">;
  now?: () => Date;
  /**
   * The approver's company role, read live by the host (a company owner or admin may approve a plan above `PLAN_CONFIRM_ABOVE_USD`; anyone else is refused). Absent: the roles the verified principal carries (Code's local owner has `owner`);
   * a principal with neither role is refused, so a host that does not wire it fails closed for such a plan.
   */
  companyRole?: (approver: Principal) => Promise<string | undefined>;
}

export interface DecisionService {
  readonly gate: DecisionGate;
  readonly actions: ReturnType<typeof createDecisionActions>;
}

export function createDecisionService(options: DecisionServiceOptions): DecisionService {
  const { flow, blobs, store } = options;
  // The decision's own steps (coding starts, the design's approval record), as they were before work events.
  const decided = ({ taskId, before, after, attempt, at, approver, risk }: Pick<Parameters<NonNullable<WorkflowSubjectOptions["onDecided"]>>[0], "taskId" | "before" | "after" | "attempt" | "at" | "approver" | "risk">): readonly TransactItem[] => {
    // The plan was approved: coding starts with no one asking, as a row like every automatic step.
    if (after.stage === "IMPLEMENT" && after.state === "READY" && before.stage !== "IMPLEMENT") return [pressedRowItem(flow, taskId, after.revision, "IMPLEMENT", at, approver.personId)];
    if (after.stage !== "PLAN" || after.state !== "READY" || before.stage === "PLAN") return [];
    // An approved design leaves its approval record under its digest (who, at what tier, the blockers and the reason) for the pull request's Proof section.
    const approval = designApprovalRecordItems({ taskId, before, after, attempt, approverId: approver.personId, approverLabel: approver.displayName ?? approver.personId, risk, at });
    if (approval.length > 0) return [...approval, pressedRowItem(flow, taskId, after.revision, "PLAN", at, approver.personId)];
    const text = changeRequestOf(attempt, before);
    const points = changeRequestPointsOf(attempt, before);
    return [
      ...(text === "" && points.length === 0 ? [] : [{ kind: "put" as const, item: { ...planFeedbackKey(taskId, after.revision), entityType: "PLAN_FEEDBACK", text, ...(points.length === 0 ? {} : { points }), createdAt: at } }]),
      pressedRowItem(flow, taskId, after.revision, "PLAN", at, approver.personId),
    ];
  };
  // Slice A4: a decision is a workflow change like any other, so its work events (the wait that ended, the send-back it is) join its transaction, when the flow writes them.
  const withWorkEvents = async (task: Record<string, unknown>, before: WorkflowSnapshot, after: WorkflowSnapshot, own: readonly TransactItem[]): Promise<readonly TransactItem[]> => {
    // The decision ends (or, for a document sent to another, moves) the wait on the owner: the "waiting on you" rows go with it, in the decision's own transaction. They come before the events: the room is the events'.
    const taskId = typeof task["taskId"] === "string" ? task["taskId"] : after.taskId;
    const waiting = await decisionIndexItemsOfRecord(flow, task, taskId, before, after);
    const kept = combinedChecks([...own, ...waiting]);
    const project = typeof task["project"] === "string" ? task["project"] : undefined;
    if (project === undefined) return kept;
    return [...kept, ...flowWorkEventItems({ enabled: flow.workEvents, orgId: flow.companyId, project, before, after, room: TRANSACTION_ITEMS_MAX / 2 - kept.length })];
  };
  const freezeOps = taskLimitFreezeOps(flow);
  const workflowSubject = createWorkflowDocumentSubject({
    store,
    ...(flow.applicationE2E === undefined ? {} : { applicationPlanning: flow.applicationE2E.planning }),
    ...(options.workflowSubject ?? {}),
    // The tier of the plan waiting now, read from the plan itself (the files it names, the claims nothing proves): a plan nobody could grade is never graded low, but a plan that names its files
    // and its proof is not high just for being a plan.
    riskOf: async (task, workflow) => {
      const artifact = workflow.artifacts.filter((entry) => entry.type === currentDocumentType(workflow)).at(-1);
      const parsed = artifact === undefined ? undefined : WorkflowArtifactSchema.safeParse(artifact);
      const loaded = parsed?.success === true ? await loadWorkflowDocument(textReaderOf(blobs), parsed.data, {}).catch(() => undefined) : undefined;
      // A design that went through design review is graded from the review's own facts (the areas it touches, the open blockers, how much of the review ran), never lower than the review says.
      const estimate = (task["runEstimate"] as { highUsd?: unknown } | undefined)?.highUsd;
      return gradeApprovalRisk({ loaded, workflow, requestText: typeof task["requestText"] === "string" ? task["requestText"] : undefined, ...(typeof estimate === "number" ? { costHighUsd: estimate } : {}) });
    },
    // The decided plan's own decisions, read from the checked document (the same load the work breakdown uses), so the owner's answers are held to the options it offered.
    planFactsOf: async (_task, _workflow, artifact) => {
      const loaded = await loadPlanDocument(blobs, artifact);
      return loaded.kind === "structured" ? planFactsOf(loaded.plan) : "unreadable";
    },
    // A plan with a work breakdown (spec 059) is approved WITH its graph: every surface that approves binds the graph in the stored document the approval's digest names.
    breakdown: ({ task, workflow, artifactDigest }) => breakdownForApproval(flow, { taskId: String(task["taskId"]), project: String(task["project"]), startingRevision: Number(task["startingRevision"]) }, workflow, artifactDigest),
    // A design with an open blocker is approved only with a one-line reason.
    // The task's limit is frozen with the approval (pricing review PR 12): from the approved plan's estimate, in the approval's own write.
    // A plan sent back is another planning run, so it adds one planning allowance to the task's limit (owner decision 2026-12-03), in the decision's own write.
    decidedTaskOps: async (context) => freezeOps(context),
    // Design review's second decision point: a Full task whose requirements are too many gets the review as they are approved, before any design is written (no re-plan).
    afterDecision: ({ task, before, after }) => designAtRequirements(flow, { taskId: String(task["taskId"]), project: String(task["project"]) }, before, after, after.updatedAt),
    checkDecision: async ({ task, workflow, attempt, approvers }) => {
      checkDesignApproval(workflow, attempt);
      if (attempt.outcome === "approve" && currentDocumentType(workflow) === "plan") {
        await checkPlanRunLimit(flow, task as unknown as TaskRecord);
        await checkPlanConfirmed(task, approvers, options.companyRole ?? defaultCompanyRole);
      }
    },
    onDecided: ({ taskId, task, before, after, attempt, at, approver, risk }) => withWorkEvents(task, before, after, decided({ taskId, before, after, attempt, at, approver, risk })),
  });
  const innerGate = createDecisionGate({
    store, approvers: options.approvers, audit: options.audit, subjects: [...(options.subjects ?? []), workflowSubject],
    ...(options.policy === undefined ? {} : { policy: options.policy }),
    ...(options.identity === undefined ? {} : { identity: options.identity }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  // A decision on a task's document wrote its entry in the task log in its own transaction; the surfaces that draw the log are told once it is committed (a repeat of a decision writes nothing, so tells nothing).
  // C-A5: an approved plan confirms the task's suggested feature.
  const gate: DecisionGate = {
    ...innerGate,
    async decide(attempt) {
      const result = await innerGate.decide(attempt);
      if (flow.taskLog !== undefined && result.status === "decided" && attempt.kind === WORKFLOW_DOCUMENT_KIND) await flow.taskLog.changed(attempt.subjectId);
      // A plan the owner rejected ends the task's work: its open-task place goes back right then (a decision that does not end the work gives back nothing).
      if (result.status === "decided" && attempt.kind === WORKFLOW_DOCUMENT_KIND) await releaseFinishedPlace(flow, attempt.subjectId);
      if (result.status === "decided" && result.record.kind === "workflow-document" && result.record.approvalKind === "plan" && result.record.outcome === "approve") {
        await confirmPlanFeature({ store, audit: options.audit, companyId: options.companyId, now: () => (options.now?.() ?? new Date()).getTime(), ...(flow.log === undefined ? {} : { log: flow.log }) }, result.record.subjectId, result.approver.personId);
      }
      return result;
    },
  };
  return { gate, actions: createDecisionActions({ gate, companyId: options.companyId }) };
}


/** Approving a coding plan starts paid work. Every surface uses the same live cap and spend, never a limit supplied in the approval body. */
export async function checkPlanRunLimit(flow: TaskFlowDeps, task: TaskRecord): Promise<void> {
  if (flow.taskCapUsd === undefined) return;
  let cap: number | undefined;
  let spent: number | undefined;
  try { cap = await flow.taskCapUsd(task); } catch { throw new SubjectRefusal("invalid_outcome", SPEND_UNKNOWN); }
  // The spend that cannot be read has a stable code of its own: the card then says the real reason (the one words table), where `invalid_outcome` reads "isn't ready to be decided yet" for every other refusal.
  try { spent = await flow.taskSpendUsd?.(task.taskId); } catch { throw new SubjectRefusal("spend_unreadable", SPEND_UNKNOWN); }
  if (cap === undefined || !Number.isFinite(cap) || cap < 0) throw new SubjectRefusal("invalid_outcome", SPEND_UNKNOWN);
  if (spent === undefined || !Number.isFinite(spent) || spent < 0) throw new SubjectRefusal("spend_unreadable", SPEND_UNKNOWN);
  if (spent >= cap) throw new SubjectRefusal("invalid_outcome", "This task has used its run limit, so Rovara will not start more work on it. Start a new task.");
}

/** The company role a verified principal carries, when the host reads none of its own. */
const defaultCompanyRole = async (approver: Principal): Promise<string | undefined> => (approver.roles.includes("owner") ? "owner" : approver.roles.includes("admin") ? "admin" : undefined);

/**
 * A plan whose up-to figure is above $25 is approved only by a company owner or admin (owner decision 2026-12-03, "Confirm above $25"): every approver the decision names must be one, read live, else it is refused in words. At $25 or
 * below nothing changes. The figure is the task's own stored estimate, never a number the approval carried.
 */
export async function checkPlanConfirmed(task: Record<string, unknown>, approvers: readonly Principal[], roleOf: (approver: Principal) => Promise<string | undefined>): Promise<void> {
  const upTo = (task["runEstimate"] as { highUsd?: unknown } | undefined)?.highUsd;
  if (!planNeedsAdmin(typeof upTo === "number" ? upTo : undefined)) return;
  for (const approver of approvers) {
    let role: string | undefined;
    try { role = await roleOf(approver); } catch { role = undefined; }
    if (role !== "owner" && role !== "admin") throw new SubjectRefusal("needs_admin", PLAN_NEEDS_ADMIN_WORDS);
  }
}


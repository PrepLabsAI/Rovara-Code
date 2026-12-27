// The subject of a plan decision: the document a task's workflow waits on (the requirements, the design or the coding plan). It reads the task's record and applies the person's decision with the workflow
// engine's own transition (`decideWorkflow`, in the contracts), so the engine's rules (a stale revision, a wrong digest, a repeat, who may decide) are the ones that already hold in the hosted product.
//
// ASSUMPTIONS about the task flow lane (L6a), the only coupling to it, listed so the lanes can be checked against each other:
//   1. the task is one document at `{ pk: "DEVTASK#<taskId>", sk: "META" }` (the hosted product's key, which the task flow keeps), carrying `companyId` or `orgId` (when present it must equal the company asked for), `project`, `workflow`
//      (a `WorkflowSnapshot`) and optionally `closedAt`;
//   2. a task waiting for a plan decision has `workflow.stage === "PLAN_REVIEW"` and `workflow.state === "WAITING"`;
//   3. the decision's effect is the engine's: this subject writes the snapshot `decideWorkflow` returns. Starting the next run (coding, planning again) is the stage machine's job on seeing the new
//      state; `onDecided` lets it add its own steps (an outbox message, comment locks, a run-limit record) to the same transaction.
import { createHash } from "node:crypto";
import { LOCAL_OWNER_PROVIDER } from "../../ports/policy-defaults.js";
import {
  NOT_IN_PLAN_REFUSAL, OVERRIDE_REASON_MAX, OVERRIDE_REFUSALS, WorkflowDecisionRequestSchema, approvedAnywayLine, overrideNameOf, overrideReasonOf, redactText, WorkflowSnapshotSchema, WorkflowTransitionError, change, decideWorkflow, when,
  type DecisionRisk, type DocumentKey, type JsonObject, type DocumentStore, type OrgId, type PlanCheckOverride, type PolicySubject, type Principal, type TransactItem, type WorkflowArtifact, type WorkflowOwnerAuthority, type WorkflowSnapshot,
} from "@agentx/contracts";
import { overrideItem, listDigestOf, type OverrideRow } from "../task-flow/overrides.js";
import { WORKFLOW_BREAKDOWN_REFUSALS } from "../../developer/workflow-actions.js";
import { standingBlockingTexts } from "../../rovara-code/critique-lines.js";
import { SubjectRefusal, type AppliedDecision, type DecisionAttempt, type DecisionSubject, type LoadedSubject } from "./approval-gate.js";
import { workflowWriteOps } from "../task-flow/flow-guard.js";
import { combinedChecks } from "../task-flow/transaction-checks.js";
import { approvalEntryOf, surfaceOfMethod } from "../task-log/entries.js";
import { taskLogItems } from "../task-log/store.js";

import type { ApplicationE2ESeams, ApplicationTask } from "../e2e/application-seams.js";

type ChangeOp = ReturnType<typeof change.set>;
/** The task fields a host asks to write with the decision (none by default). */
async function decidedTaskOpsOf(options: Pick<WorkflowSubjectOptions, "decidedTaskOps">, context: { task: Record<string, unknown>; before: WorkflowSnapshot; after: WorkflowSnapshot; attempt: DecisionAttempt }): Promise<readonly ChangeOp[]> {
  return options.decidedTaskOps === undefined ? [] : options.decidedTaskOps(context);
}
export const WORKFLOW_DOCUMENT_KIND = "workflow-document";
/** What a refused decision says when the structured plan it names cannot be read back. */
export const PLAN_UNREADABLE_REFUSAL = "the plan could not be read back, so it was not approved; refresh and try again";

/** The task document's key, as the hosted product keeps it. */
export const workflowTaskKey = (taskId: string): DocumentKey => ({ pk: `DEVTASK#${taskId}`, sk: "META" });

/** What a plan decision may carry beyond the outcome. The engine validates each part against the document. */
export interface WorkflowDecisionDetails {
  answers?: ReadonlyArray<{ decisionId: string; optionId: string; opened: boolean }>;
  includedCommentIds?: readonly string[];
  selectedOptionalCheckIds?: readonly string[];
  /** D3: the plan check's doubted checks the person trusts (they then count as proof); the engine refuses any other id. */
  trustedCheckIds?: readonly string[];
  workBreakdownDigest?: string;
  closeAsAnswered?: true;
  /** `PAGE` when the surface is a review page that sent the owner's answer to every decision; it is recorded with the decision. */
  via?: "PAGE";
  acknowledgedRunLimitUsd?: number;
  /** The person accepted that the parts the plan lists under "Not in this plan" are left out. A surface's word, checked against `notInPlan`. */
  acknowledgedNotInPlan?: true;
  /** "Approve anyway": the typed reason and what the person saw of the plan check's blocking problems. Checked against the plan check now (`refuseBlockedPlan`); never sent to the engine. */
  overridePlanCheck?: PlanCheckOverride;
  /** What the plan leaves out, read from the checked document (a surface's copy is dropped). An approval of a plan that lists any needs `acknowledgedNotInPlan`. */
  notInPlan?: readonly string[];
  /** The decided plan's own decisions, read from the checked document; needed when `answers` is given. */
  planDecisions?: ReadonlyArray<{ id: string; optionIds: readonly string[]; recommended: string }>;
  /** The current plan's `noChangeNeeded`, read from the checked document; needed to close a plan as answered. */
  noChangeNeeded?: unknown;
}

/**
 * The plan check's blocking problems lock Approve on every door; nothing is recorded. The one way past is an "Approve anyway" (owner decision 2026-12-11): a typed reason of at least `OVERRIDE_REASON_MIN` characters that names how many
 * problems the person saw and the digest of the list they saw, both checked against the plan check as it stands NOW (a list that changed since is stale). Returns the override when the approval goes past the lock; undefined when nothing was locked.
 */
function refuseBlockedPlan(outcome: string, workflow: WorkflowSnapshot, given: PlanCheckOverride | undefined): PlanCheckOverride | undefined {
  const problems = outcome === "approve" ? planBlockingProblems(workflow) : [];
  if (given === undefined) {
    if (problems.length > 0) throw new SubjectRefusal("invalid_outcome", PLAN_BLOCKED_WORDS);
    return undefined;
  }
  // An override of nothing: it was for another version of the plan check, or for another outcome.
  if (problems.length === 0) throw new SubjectRefusal("stale", OVERRIDE_REFUSALS.changed);
  if (overrideReasonOf(given.reason) === undefined) throw new SubjectRefusal("invalid", [...given.reason].length > OVERRIDE_REASON_MAX ? OVERRIDE_REFUSALS.reasonLong : OVERRIDE_REFUSALS.reasonShort);
  if (given.problemCount !== problems.length) throw new SubjectRefusal("stale", OVERRIDE_REFUSALS.countWrong);
  if (given.problemsDigest !== listDigestOf(problems)) throw new SubjectRefusal("stale", OVERRIDE_REFUSALS.changed);
  return { reason: overrideReasonOf(given.reason)!, problemCount: problems.length, problemsDigest: given.problemsDigest };
}

/** A plan that leaves parts of the request out is approved only by a person who accepted that, whatever surface asks: the stored plan says what is left out, the surface only says it was accepted. */
function refuseUnacceptedLeftOut(outcome: string, details: WorkflowDecisionDetails): void {
  if (outcome === "approve" && (details.notInPlan?.length ?? 0) > 0 && details.acknowledgedNotInPlan !== true) throw new SubjectRefusal("invalid_outcome", NOT_IN_PLAN_REFUSAL);
}
const trustedChecksField = (details: WorkflowDecisionDetails): Pick<WorkflowDecisionDetails, "trustedCheckIds"> => ({ ...(details.trustedCheckIds?.length ? { trustedCheckIds: details.trustedCheckIds } : {}) });
const acceptanceOf = (details: WorkflowDecisionDetails): Pick<WorkflowDecisionDetails, "acknowledgedNotInPlan"> => (details.acknowledgedNotInPlan === undefined ? {} : { acknowledgedNotInPlan: details.acknowledgedNotInPlan });

export interface WorkflowSubjectOptions {
  store: Pick<DocumentStore, "get">;
  /** Binds required E2E and authority fences before onDecided creates IMPLEMENT dispatch items. */
  applicationPlanning?: ApplicationE2ESeams["planning"];
  /**
   * The risk tier of the document waiting now. It decides which proofs may approve it (high: the local session only). It is a function of the plan's own facts (`planRiskOf`), which the caller reads from
   * the checked document. NOT supplying it means "high": a request nobody could grade is never graded low.
   */
  riskOf?: (task: Record<string, unknown>, workflow: WorkflowSnapshot) => DecisionRisk | Promise<DecisionRisk>;
  /**
   * The decided plan's own facts, read from the checked document: its decisions (each with its option ids and AgentX's recommendation) and what it says of needing no change. The engine checks the owner's
   * answers against them. Called for every approval of a structured plan (and for answers or a close as answered); "unreadable" refuses the decision. Absent, answers are refused (a plan whose decisions are not known takes none).
   */
  planFactsOf?: (task: Record<string, unknown>, workflow: WorkflowSnapshot, artifact: WorkflowArtifact) => Promise<Pick<WorkflowDecisionDetails, "planDecisions" | "noChangeNeeded" | "notInPlan"> | "unreadable">;
  /** Who asked for the decision, when it is not the owner themselves (a request another person made). Absent: the owner. */
  requestedBy?: (task: Record<string, unknown>, workflow: WorkflowSnapshot) => Principal | undefined;
  /** When the waiting request stops being answerable (ISO). Absent: it does not expire. */
  expiresAt?: (task: Record<string, unknown>, workflow: WorkflowSnapshot) => string | undefined;
  /** More steps for the decision's transaction, from the stage machine. They must not name the task's own key. */
  /**
   * A rule of the document's own that must hold before the decision is applied (the design review's: a design with an open blocker is approved only with a one-line reason). Throws `SubjectRefusal`. Runs for every verified approver's decision, on the state the gate loaded.
   */
  checkDecision?: (context: { task: Record<string, unknown>; workflow: WorkflowSnapshot; attempt: DecisionAttempt; /** Every verified approver, the first being the one the decision is recorded under. */ approvers: readonly Principal[]; /** The tier the document was graded at (`riskOf`), the broker's own. */ risk?: DecisionRisk | undefined }) => void | Promise<void>;
  /** Task fields written in the SAME update as the decision (they ride the task's own write, so they cannot be added as extra items). Used to freeze the task's limit at plan approval. */
  /** The workflow the decision writes, when the host has more to say of it (design review's second decision point turns the review on as the requirements are approved). Runs after the engine answered; the result is what is committed. */
  afterDecision?: (context: { task: Record<string, unknown>; before: WorkflowSnapshot; after: WorkflowSnapshot; attempt: DecisionAttempt }) => Promise<WorkflowSnapshot>;
  decidedTaskOps?: (context: { task: Record<string, unknown>; before: WorkflowSnapshot; after: WorkflowSnapshot; attempt: DecisionAttempt }) => readonly ChangeOp[] | Promise<readonly ChangeOp[]>;
  onDecided?: (context: { taskId: string; task: Record<string, unknown>; before: WorkflowSnapshot; after: WorkflowSnapshot; attempt: DecisionAttempt; approver: Principal; at: string; /** The risk the request was graded at. */ risk?: DecisionRisk | undefined }) => readonly TransactItem[] | Promise<readonly TransactItem[]>;
  /** Whether a verified repository collaborator may decide as a project approver (decision 45.3). Default true. Ignored when `actorFor` is given. */
  collaboratorsMayDecide?: boolean;
  /**
   * The work breakdown (spec 059) an approval of the plan waiting now would bind: the graph's digest, read from the stored document the approval's own digest names, or the sentence that refuses the approval
   * (not enabled, not one pinned repository, an invalid graph). Absent: no breakdown is bound. With it, every surface that approves a plan binds the same graph: the one in the document it approved.
   */
  breakdown?: (input: { task: Record<string, unknown>; workflow: WorkflowSnapshot; artifactDigest: string }) => Promise<{ digest?: string | undefined; refusal?: string | undefined }>;
  /** The identity provider whose `owner` is the owner of every task (default: Code's local owner). Ignored when `actorFor` is given. */
  ownerProvider?: string;
  /** The id the engine knows a person by. Default: the local owner decides as the task's owner (a one-developer install owns every task). */
  actorFor?: (approver: Principal, workflow: WorkflowSnapshot) => { actorId: string; role: "TASK_OWNER" | "PROJECT_ADMIN" } | undefined;
  /**
   * A host with co-owners (web task channel C6): who the engine records as deciding, read LIVE for each verified approver, with what the engine checks the actor against (`authority`, the owners now) and
   * the steps that fence the decision's transaction against a change of who may act (`items`, the People revision). Undefined: that person may not decide now, so the decision is refused. Given: it
   * decides who decides and `actorFor` is not used; a throw refuses the decision. Absent: `actorFor`. `role` is how the engine records them: the task's owner (the default), or the project's administrator (a maintainer or a
   * company admin who is not the asker, owner decision 2026-12-11: `planDeciderOf`), who is always recorded under their OWN key and carries no owner authority.
   */
  ownerActing?: (approver: Principal, task: Record<string, unknown>, workflow: WorkflowSnapshot) => Promise<{ actorId: string; role?: "TASK_OWNER" | "PROJECT_ADMIN"; authority?: WorkflowOwnerAuthority; items?: readonly TransactItem[] } | undefined>;
}

/** The document type waiting for a decision, by the engine's own rule. */
export function currentDocumentType(workflow: WorkflowSnapshot): "plan" | "requirements" | "design" {
  if (workflow.path === "QUICK" || workflow.reviewPhase === "IMPLEMENTATION_PLAN") return "plan";
  return workflow.reviewPhase === "REQUIREMENTS" ? "requirements" : "design";
}

/**
 * The problems the plan check found that would stop the build (owner decision 2026-12-11): the blocking points of the latest check of a PLAN. While there are any, Approve is not offered and the door refuses it. The points were already
 * rated by the engine (a check by a model not rated for it, and a point about one of Rovara's own checks, are recorded as notes), so every `blocking` point left is one. A design, the requirements and a plan nobody checked have none.
 */
export function planBlockingProblems(workflow: WorkflowSnapshot | undefined): string[] {
  // Only while the plan waits for its decision: an approval already taken is replayed as it is, never refused for a problem the check once found.
  if (workflow === undefined || workflow.stage !== "PLAN_REVIEW" || workflow.state !== "WAITING" || currentDocumentType(workflow) !== "plan") return [];
  // The same rule as the card's count: a check of an earlier version of the plan (revised since, the second check never landed) stands for nothing.
  return standingBlockingTexts(workflow.critique);
}

/** Why Approve is off while the plan check's blocking problems stand; "Ask for changes" is still offered. Every door (the task's buttons, the decision route, chat) refuses an approval with these words. */
export const PLAN_BLOCKED_WORDS = "Approve is off: the plan check found a problem that would stop the build. Ask for changes and Rovara will fix it.";

/** The digest of the document the person is deciding, or undefined when the workflow has none yet. */
export function waitingDocumentDigest(workflow: WorkflowSnapshot): string | undefined {
  const type = currentDocumentType(workflow);
  return workflow.artifacts.filter((artifact) => artifact.type === type).at(-1)?.sha256;
}

/**
 * The default mapping (decision 45.3): the local owner is the owner of every task on this install and decides as the task's owner. A repository collaborator whom the Approvers seam verified (a comment from someone
 * with write access) decides as a project approver under a stable id of their own, recorded as theirs and never as the owner's. `collaboratorsMayDecide: false` makes the owner the only decider. Whatever the
 * seam did not verify never reaches here.
 */
function defaultActorFor(ownerProvider: string, collaboratorsMayDecide: boolean) {
  return (approver: Principal, workflow: WorkflowSnapshot): { actorId: string; role: "TASK_OWNER" | "PROJECT_ADMIN" } | undefined => {
    if (approver.provider === ownerProvider && approver.roles.includes("owner")) return { actorId: workflow.ownerId, role: "TASK_OWNER" };
    return collaboratorsMayDecide && approver.provider !== ownerProvider ? { actorId: hexActorId(approver), role: "PROJECT_ADMIN" } : undefined;
  };
}

/** A stable 64-hex id for a person who is not the owner, for an engine that knows only hex ids. Not used by the default mapping. */
export function hexActorId(approver: Pick<Principal, "provider" | "personId">): string {
  return createHash("sha256").update(`${approver.provider}\u0000${approver.personId}`).digest("hex");
}

function decisionLogItems(task: Record<string, unknown>, taskId: string, workflow: WorkflowSnapshot, attempt: DecisionAttempt, approver: Principal, at: string): TransactItem[] {
  const taskOrg = task["orgId"] ?? task["companyId"];
  // The log never stands in the way of the decision: an entry that cannot be made is left out.
  let logged: TransactItem[];
  try {
    const entry = typeof taskOrg !== "string" ? undefined : approvalEntryOf({
      requestId: attempt.requestId, at, what: currentDocumentType(workflow), outcome: attempt.outcome === "approve" ? "approved" : attempt.outcome === "reject" ? "rejected" : "changes_requested",
      artifactDigest: attempt.seen.artifactDigest, revision: attempt.seen.revision, by: approver.displayName ?? "A team member", surface: surfaceOfMethod(attempt.credentials[0]?.method),
    });
    logged = entry === undefined ? [] : taskLogItems({ orgId: taskOrg as OrgId, taskId, entries: [entry] });
  } catch { logged = []; }
  return logged;
}

/** The words the engine records for the decision: the person's own, or the fixed default, or (an override) "Approved anyway by <name>: <reason>". */
function decisionReasonOf(given: string | undefined, decision: "APPROVE" | "REJECT" | "REQUEST_CHANGES", overridden: PlanCheckOverride | undefined, approver: Principal): string {
  if (overridden !== undefined) return approvedAnywayLine(approver.displayName, redactText(overridden.reason)).slice(0, 500);
  return given ?? (decision === "APPROVE" ? "Approved." : decision === "REJECT" ? "Rejected." : "Changes requested.");
}

/** The row and the audit event of an approval that went past the plan check's lock (none for an ordinary approval). */
function planOverrideRecord(input: { taskId: string; requestId: string; approver: Principal; at: string; workflow: WorkflowSnapshot; artifactDigest: string; overridden: PlanCheckOverride | undefined; basis: "TASK_OWNER" | "PROJECT_ADMIN" | undefined }) {
  const { overridden } = input;
  if (overridden === undefined) return { items: [] as TransactItem[], audit: [] as Array<{ eventId: string; action: "decision.approved_anyway"; details: JsonObject }> };
  const row: OverrideRow = {
    kind: "plan_check", taskId: input.taskId, requestId: input.requestId, personId: input.approver.personId, name: overrideNameOf(input.approver.displayName), reason: overridden.reason, at: input.at,
    revision: input.workflow.revision, artifactDigest: input.artifactDigest, problemCount: overridden.problemCount, problemsDigest: overridden.problemsDigest,
  };
  return {
    items: [overrideItem(row, new Date(input.at))],
    audit: [{ eventId: `override:plan_check:${input.requestId}`, action: "decision.approved_anyway" as const, details: {
      reason: redactText(overridden.reason), name: row.name, problems: overridden.problemCount, problemsDigest: overridden.problemsDigest, revision: input.workflow.revision, artifactDigest: input.artifactDigest, ...(input.basis === undefined ? {} : { as: input.basis }),
    } }],
  };
}

async function approveApplicationPlan(options: WorkflowSubjectOptions, attempt: DecisionAttempt, task: Record<string, unknown>, before: WorkflowSnapshot, after: WorkflowSnapshot, artifact: WorkflowArtifact | undefined, at: string) {
  return attempt.outcome === "approve" && artifact !== undefined && options.applicationPlanning !== undefined
    ? options.applicationPlanning.approve({ task: { ...task, workflow: before } as ApplicationTask, before, after, artifact, at })
    : undefined;
}

/** The workflow the decision writes: the engine's answer, as the host's own `afterDecision` has it. */
async function workflowAfterDecision(options: Pick<WorkflowSubjectOptions, "afterDecision">, context: Parameters<NonNullable<WorkflowSubjectOptions["afterDecision"]>>[0]): Promise<WorkflowSnapshot> {
  return options.afterDecision === undefined ? context.after : options.afterDecision(context);
}

export function createWorkflowDocumentSubject(options: WorkflowSubjectOptions): DecisionSubject {
  const actorFor = options.actorFor ?? defaultActorFor(options.ownerProvider ?? LOCAL_OWNER_PROVIDER, options.collaboratorsMayDecide !== false);
  return {
    kind: WORKFLOW_DOCUMENT_KIND,

    async load(companyId, taskId): Promise<LoadedSubject | undefined> {
      if (!/^[0-9a-f-]{36}$/u.test(taskId)) return undefined;
      const task = await options.store.get(workflowTaskKey(taskId));
      if (task === undefined) return undefined;
      // A task of another company reads as absent, the same as a missing one.
      // The task flow writes `companyId`; the hosted product's record says `orgId`. A task with neither is no company's (#1650).
      const taskCompany = task["companyId"] ?? task["orgId"];
      if (taskCompany !== companyId) return undefined;
      const parsed = WorkflowSnapshotSchema.safeParse(task["workflow"]);
      if (!parsed.success) return undefined;
      const workflow = parsed.data;
      const digest = waitingDocumentDigest(workflow);
      if (digest === undefined) return undefined;
      const waiting = workflow.stage === "PLAN_REVIEW" && workflow.state === "WAITING" && task["closedAt"] === undefined;
      const subject: PolicySubject = { type: "task", id: taskId };
      const risk = options.riskOf === undefined ? "high" : await options.riskOf(task, workflow);
      const requestedBy = options.requestedBy?.(task, workflow);
      const expiresAt = options.expiresAt?.(task, workflow);
      return {
        key: workflowTaskKey(taskId),
        // The revision and the wait, as the engine's own update condition holds them: a write from any other state loses.
        guard: when.and(when.eq(["workflow", "revision"], workflow.revision), when.eq(["workflow", "state"], "WAITING"), when.eq(["workflow", "stage"], "PLAN_REVIEW"), when.notExists("closedAt")),
        waiting,
        request: {
          kind: currentDocumentType(workflow), subject, ...(typeof task["project"] === "string" ? { projectName: task["project"] } : {}),
          revision: workflow.revision, artifactDigest: digest, risk,
          ...(requestedBy === undefined ? {} : { requestedBy }), ...(expiresAt === undefined ? {} : { expiresAt }),
        },
        state: { task, workflow },
      };
    },

    async apply(loaded, attempt, approvers, at): Promise<AppliedDecision> {
      const { task, workflow } = loaded.state as { task: Record<string, unknown>; workflow: WorkflowSnapshot };
      // The engine knows one decider: every approver who proved themselves must be someone it accepts, and the first is recorded.
      const notTheApprover = () => new SubjectRefusal("not_the_approver", "That person cannot decide this task.");
      type Actor = { actorId: string; role: "TASK_OWNER" | "PROJECT_ADMIN" };
      let actors: Array<{ actor: Actor; authority?: WorkflowOwnerAuthority; items?: readonly TransactItem[] } | undefined>;
      if (options.ownerActing === undefined) actors = approvers.map((entry) => { const found = actorFor(entry, workflow); return found === undefined ? undefined : { actor: found }; });
      else {
        const ownerActing = options.ownerActing;
        try {
          actors = await Promise.all(approvers.map(async (entry) => {
            const acting = await ownerActing(entry, task, workflow);
            return acting === undefined ? undefined : { actor: { actorId: acting.actorId, role: acting.role ?? "TASK_OWNER" as const }, ...(acting.authority === undefined ? {} : { authority: acting.authority }), ...(acting.items === undefined ? {} : { items: acting.items }) };
          }));
        } catch {
          throw notTheApprover();
        }
      }
      const first = actors[0];
      if (first === undefined || actors.some((entry) => entry === undefined)) throw notTheApprover();
      const actor = first.actor;
      const approver = approvers[0]!;
      await options.checkDecision?.({ task, workflow, attempt, approvers, risk: loaded.request.risk });
      const given = (attempt.details ?? {}) as WorkflowDecisionDetails;
      // The plan's own decisions and what it says of needing no change come from the stored document the decision binds, never from what a surface sent: the surface's copies are dropped. A structured plan
      // that cannot be read back is refused when it is approved or answered (fail closed): an approval is never recorded for bytes nobody could check.
      const { planDecisions: _surfaceDecisions, noChangeNeeded: _surfaceNoChange, notInPlan: _surfaceNotIn, ...surface } = given;
      void _surfaceDecisions; void _surfaceNoChange; void _surfaceNotIn;
      const decidedArtifact = workflow.artifacts.find((entry) => entry.sha256 === attempt.seen.artifactDigest);
      let facts: Awaited<ReturnType<NonNullable<WorkflowSubjectOptions["planFactsOf"]>>> | undefined;
      if (options.planFactsOf !== undefined && decidedArtifact?.format === "structured" && (attempt.outcome === "approve" || surface.answers !== undefined || surface.closeAsAnswered === true)) {
        facts = await options.planFactsOf(task, workflow, decidedArtifact);
        if (facts === "unreadable") throw new SubjectRefusal("invalid_outcome", PLAN_UNREADABLE_REFUSAL);
      }
      const details: WorkflowDecisionDetails = { ...surface, ...(facts === undefined || facts === "unreadable" ? {} : facts) };
      refuseUnacceptedLeftOut(attempt.outcome, details);
      // Owner decision 2026-12-11: the plan check's blocking problems lock Approve on every door; nothing is written (`plan_approved` is never recorded).
      const overridden = refuseBlockedPlan(attempt.outcome, workflow, details.overridePlanCheck);
      const decision = attempt.outcome === "approve" ? "APPROVE" : attempt.outcome === "reject" ? "REJECT" : "REQUEST_CHANGES";
      // The work breakdown of the plan being approved (spec 059): derived from the stored document the approval binds by its digest. A digest the surface sent must be that one; a plan with none takes none.
      let workBreakdownDigest = details.workBreakdownDigest;
      // A repeat of an approval the workflow already holds keeps the digest it was recorded with, so the engine answers it as the repeat it is.
      const prior = workflow.decisions.find((entry) => entry.requestId === attempt.requestId);
      if (attempt.outcome === "approve" && prior?.decision === "APPROVE" && prior.workBreakdownDigest !== undefined) workBreakdownDigest = prior.workBreakdownDigest;
      else if (attempt.outcome === "approve" && options.breakdown !== undefined && currentDocumentType(workflow) === "plan") {
        const found = await options.breakdown({ task, workflow, artifactDigest: attempt.seen.artifactDigest });
        if (found.refusal !== undefined) throw new SubjectRefusal("invalid_outcome", found.refusal);
        if (found.digest !== undefined) {
          if (workBreakdownDigest !== undefined && workBreakdownDigest !== found.digest) throw new SubjectRefusal("invalid_outcome", WORKFLOW_BREAKDOWN_REFUSALS.digestChanged);
          workBreakdownDigest = found.digest;
        } else if (workBreakdownDigest !== undefined) throw new SubjectRefusal("invalid_outcome", WORKFLOW_BREAKDOWN_REFUSALS.noBreakdown);
      } else if (options.breakdown === undefined && workBreakdownDigest !== undefined) {
        // Nothing here can say which graph a plan carries, so a digest a surface sent cannot be checked: it is refused, not passed to the engine as if it were.
        throw new SubjectRefusal("invalid_outcome", WORKFLOW_BREAKDOWN_REFUSALS.digestChanged);
      }
      const request = WorkflowDecisionRequestSchema.safeParse({
        requestId: attempt.requestId, expectedRevision: attempt.seen.revision, decision, artifactDigest: attempt.seen.artifactDigest,
        reason: decisionReasonOf(attempt.reason, decision, overridden, approver),
        ...(details.answers === undefined ? {} : { answers: details.answers }), ...(details.includedCommentIds === undefined ? {} : { includedCommentIds: details.includedCommentIds }),
        ...(details.selectedOptionalCheckIds === undefined ? {} : { selectedOptionalCheckIds: details.selectedOptionalCheckIds }),
        ...trustedChecksField(details),
        ...(workBreakdownDigest === undefined ? {} : { workBreakdownDigest }),
        ...(details.closeAsAnswered === undefined ? {} : { closeAsAnswered: details.closeAsAnswered }),
        ...(details.acknowledgedRunLimitUsd === undefined ? {} : { acknowledgedRunLimitUsd: details.acknowledgedRunLimitUsd }),
        ...acceptanceOf(details),
      });
      if (!request.success) throw new SubjectRefusal("invalid", "The decision is not valid.");
      let after: WorkflowSnapshot;
      try {
        after = decideWorkflow(workflow, request.data, actor, {
          now: at, allowedSkipStages: [], ...(first.authority === undefined ? {} : { authority: first.authority }), ...(details.via === undefined ? {} : { via: details.via }),
          ...(details.planDecisions === undefined ? {} : { decisions: details.planDecisions }),
          ...(workBreakdownDigest === undefined ? {} : { workBreakdownDigest }),
          ...(details.noChangeNeeded === undefined ? {} : { noChangeNeeded: details.noChangeNeeded as never }),
        });
      } catch (error) {
        if (error instanceof WorkflowTransitionError) throw new SubjectRefusal("invalid_outcome", error.message);
        throw error;
      }
      // The engine answers an unchanged snapshot for a repeat of a decision it already holds; nothing is left to write.
      if (after.revision === workflow.revision) throw new SubjectRefusal("invalid_outcome", "The workflow already holds this decision.");
      const taskId = loaded.request.subject.id;
      const application = await approveApplicationPlan(options, attempt, task, workflow, after, decidedArtifact, at);
      if (application !== undefined) after = application.workflow;
      after = await workflowAfterDecision(options, { task, before: workflow, after, attempt });
      const decidedExtra = options.onDecided === undefined ? [] : await options.onDecided({ taskId, task, before: workflow, after, attempt, approver, at, risk: loaded.request.risk });
      // The live access fences of every approver the engine accepted (the People revision): a change of who may act between the check and the commit refuses the decision.
      const fences = new Map<string, TransactItem>();
      for (const item of actors.flatMap((entry) => entry?.items ?? [])) fences.set(JSON.stringify(item), item);
      // The "waiting on you" rows of the decision (`onDecided`) may name the same People list as an approver's fence: two checks on one key are one check.
      const extra = combinedChecks([...(application?.items ?? []), ...decidedExtra, ...fences.values()]);
      // The decision is in the task log in the same transaction: what was decided on (its code), who decided and from where. The approver is the one the Approvers seam verified, and the surface is the
      // method the proof came through, never a field of the request.
      const logged = decisionLogItems(task, taskId, workflow, attempt, approver, at);
      // Going past the plan check's lock is recorded with the person's name: a row beside the task (read for the pull request and the proof) and an audit event of its own, beside the decision's.
      const gonePast = planOverrideRecord({ taskId, requestId: attempt.requestId, approver, at, workflow, artifactDigest: attempt.seen.artifactDigest, overridden, basis: actors[0]?.actor.role });
      return {
        ops: [...workflowWriteOps(workflow, after).ops, change.set("updatedAt", at), ...(await decidedTaskOpsOf(options, { task, before: workflow, after, attempt }))],
        extra: [...extra, ...logged, ...gonePast.items],
        result: { workflow: after },
        audit: gonePast.audit,
      };
    },
  };
}

// "Design first" (owner decision 2026-12-11, design review's second decision point): a Quick plan that waits for approval and looks bigger than Quick, or is high risk, offers a person the design review before anything is built.
// Pressing it is the person's choice (`decidedBy: "person"`, recorded with who): the task goes back to the requirements on the Full path, so the plan is written again and its design is reviewed. The offer says that, and what it costs,
// before the person says yes (a confirm). It is not offered where the project is Off or the company forbids design review. A Full task never needs the button: its requirements turn the review on by themselves (`design-review/second-look.ts`).
import { OrgIdSchema, TaskLogEntrySchema, WorkflowTransitionError, agentXError, enableDesignReview, planningEstimateWords, readQuickSize, type ActionBinding, type ConfirmLines, type DesignReason, type TaskLogSurface, type WorkflowSnapshot } from "@agentx/contracts";
import { stageAudit } from "../../task-flow/admission.js";
import { taskLogItems } from "../../task-log/store.js";
import { quickPlanWaits, quickSizeLines, quickSizeOffers } from "../../design-review/second-look.js";
import { dispatchRowItem } from "../../task-flow/dispatch-rows.js";
import { commitWorkflow, runDispatchRow } from "../../task-flow/stage-machine.js";
import type { TaskRecord } from "../../task-flow/records.js";
import { iso, log } from "../../task-flow/support.js";
import type { ActionCaller, ActionEnv, Description, PressContext, Performed } from "../types.js";

/** The words under the button; the sentence the plan card's tier gives when no size reason does. */
const HIGH_RISK_LINE = "The plan card rates this plan high risk.";

/** Whether the plan waiting looks big or high risk enough to offer the review: its size record says so, or the plan card's own tier is high (read for a person only; a card with no reader offers on size alone). */
async function worthIt(env: ActionEnv, task: TaskRecord, caller: ActionCaller | undefined): Promise<boolean> {
  if (quickSizeOffers(task)) return true;
  if (env.plan === undefined || caller === undefined) return false;
  return (await env.plan.facts(caller, task).catch(() => undefined))?.risk === "high";
}

export async function designFirstWhen(env: ActionEnv, task: TaskRecord, caller: ActionCaller | undefined): Promise<ActionBinding | undefined> {
  const workflow = task.workflow;
  if (task.closedAt !== undefined || !quickPlanWaits(workflow) || env.deps.designReview?.startFor === undefined) return undefined;
  if (!(await worthIt(env, task, caller))) return undefined;
  // Off, forbidden or unreadable: not offered (the setting is never guessed).
  const start = await env.deps.designReview.startFor(env.deps, task).catch(() => undefined);
  return start === undefined ? undefined : { revision: workflow.revision };
}

/** What a fresh start of the planning is expected to cost, from the quote the task started with (the Full path's planning range), in the figure's own words; nothing when the task has none. */
function planningLine(task: TaskRecord): string | undefined {
  const full = task.startComparison?.options.find((option) => option.path === "FULL");
  const range = full?.range;
  return range?.state === "available" ? `${planningEstimateWords(Math.round(range.value.highMicros / 10_000) / 100)} (what the Full path was quoted at the start).` : undefined;
}

export async function describeDesignFirst(env: ActionEnv, caller: ActionCaller, task: TaskRecord, binding: ActionBinding): Promise<Description> {
  const sizeLines = quickSizeLines(task);
  const why = sizeLines.length > 0 ? sizeLines : (await worthIt(env, task, caller)) ? [HIGH_RISK_LINE] : [];
  const cost = planningLine(task);
  const lines = [
    ...why.map((line) => `- ${line}`),
    "Rovara drops this plan and starts again: the requirements first, then a design that fresh reviewers check, then a new plan for you to approve.",
    "This costs a second round of planning, and the design review itself. Nothing is built yet, so no code is lost.",
    ...(cost === undefined ? [] : [cost]),
  ];
  const confirm: ConfirmLines = { title: "Design first?", lines, button: "Design first", danger: false };
  return { spec: { fields: [] }, confirm, bound: { revision: binding.revision } };
}

const readingOf = (workflow: WorkflowSnapshot): DesignReason[] => {
  const assessment = workflow.intent?.assessment;
  return assessment?.kind === "ready" ? [...(assessment.design?.reasons ?? [])] : [];
};

const surfaceOf = (via: string | undefined): TaskLogSurface => (via === "slack" ? "slack" : "web");

/** Why the plan was offered the review, as codes: the size record's reasons, then Understand's design reasons (fixed words only, never a model's). */
const reasonCodesOf = (task: TaskRecord, workflow: WorkflowSnapshot): string[] => [...new Set([...(readQuickSize(task.quickSize)?.reasons ?? []).map((reason) => reason.code), ...readingOf(workflow)])].slice(0, 12);

export async function performDesignFirst(ctx: PressContext): Promise<Performed> {
  const { deps, caller, task } = ctx;
  const workflow = task.workflow;
  const person = caller.principal.personId;
  // The same press again, after it worked: the task already runs the review this person asked for.
  if (workflow?.designReview?.decidedBy === "person" && workflow.designReview.startedBy?.actorId === person && !quickPlanWaits(workflow)) return { status: "replayed" };
  if (!quickPlanWaits(workflow) || workflow.revision !== ctx.binding.revision) throw agentXError("TASK_ACTION_STALE", "the plan changed; look at the task again", { reason: "stale", writes: "none" });
  const start = await deps.designReview?.startFor?.(deps, task).catch(() => undefined);
  if (start === undefined) throw new WorkflowTransitionError("design review is not available for this task");
  const now = iso(deps);
  const next = enableDesignReview(workflow, { expectedRevision: workflow.revision, now, start: { decidedBy: "person", by: { actorId: person }, reasons: readingOf(workflow), tier: start.tier, capUsd: start.capUsd } });
  // The planner's turn comes with the move, as at any new planning round; the Quick plan stays on the task as history.
  // The choice is on the record in the same transaction as the move: the task's log ("Chose to write a design first") and the audit event, with who, the task and the reasons.
  const by = caller.principal.displayName.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim().slice(0, 80) || "A person";
  const record = [
    ...taskLogItems({ orgId: OrgIdSchema.parse(task.companyId), taskId: task.taskId, entries: [TaskLogEntrySchema.parse({ key: `design_first:${ctx.requestId}`, at: now, kind: "design_first", by, surface: surfaceOf(ctx.via) })] }),
    ...stageAudit(deps, { eventId: `design.first_chosen:${task.taskId}:${ctx.requestId}`, actor: { type: "person", id: person }, action: "design.first_chosen", subject: { type: "task", id: task.taskId }, details: { project: task.project, reasons: reasonCodesOf(task, workflow) } }),
  ];
  if (!(await commitWorkflow(deps, task, next, [dispatchRowItem(deps, task.taskId, next.revision, "PLAN", now), ...record]))) throw agentXError("TASK_ACTION_STALE", "the plan changed; look at the task again", { reason: "stale", writes: "none" });
  await runDispatchRow(deps, { taskId: task.taskId, workflowRevision: next.revision, kind: "PLAN" }).catch((error: unknown) => log(deps, { event: "design_first.row_not_run", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" }));
  return { status: "started" };
}

// S1: the checks every press and every describe share, in order (4.7 steps 2 and 3): read the task from the person's own company, who the person is to it (the rule of the entry), whether the action is offered now, and whether the press
// names what is offered now (revision, digest). A refusal is a stable code, reason and `writes` ("none": nothing has been written yet). Nothing here reads anything a surface sent except the action id, the task id and the binding.
import { AgentXError, ActionBindingSchema, PLAN_NEEDS_ADMIN_WORDS, SOURCE_STOP_ASK_ADMIN, isTaskActionRefusalReason, type ActionBinding, type AgentXErrorCode, type TaskActionRefusalReason, type TaskActionWrites } from "@agentx/contracts";
import { readTask } from "../task-flow/reads.js";
import type { TaskRecord } from "../task-flow/records.js";
import { entryOf } from "./entries.js";
import { PLAN_BLOCKED_WORDS, planApproveBlocked, planApproveNeedsAdmin } from "./effects/plan.js";
import { retryReviewsRefusedWords } from "./effects/retry-reviews.js";
import { mayContinueSourceStop } from "./effects/source-stop.js";
import { mayDecidePlan, satisfies, standingOf } from "./standing.js";
import type { ActionCaller, ActionEnv, Standing, TaskActionEntry } from "./types.js";

/** `said`: the words of a refusal that has more to say than its reason (Approve is off while the plan check's problems stand); a surface that draws it shows these instead of the reason's fixed line. */
export interface Refusal { code: AgentXErrorCode; reason: TaskActionRefusalReason; writes: TaskActionWrites; said?: string }
export const refusal = (code: AgentXErrorCode, reason: TaskActionRefusalReason, writes: TaskActionWrites = "none"): Refusal => ({ code, reason, writes });

/** The reason a code stands for when a throw site named none (a stable map by code, never by the sentence). `writes` is never taken from a code. */
export function reasonOfCode(code: AgentXErrorCode): TaskActionRefusalReason {
  switch (code) {
    case "TASK_NOT_FOUND": case "NOT_FOUND": return "not_found";
    case "FORBIDDEN": case "TASK_ACCESS_DENIED": case "PROJECT_ACCESS_DENIED": return "not_yours";
    case "CHANGE_STALE": case "IDEMPOTENCY_CONFLICT": case "STALE_FENCE": case "TASK_ACTION_STALE": case "SPENDING_APPROVAL_STALE": return "stale";
    case "WORKSPACE_BUSY": case "TASK_BUSY": case "WORKSPACE_NOT_READY": return "busy";
    case "BUDGET_EXCEEDED": case "ORG_BUDGET_EXCEEDED": case "PROJECT_BUDGET_EXCEEDED": case "AGENT_BUDGET_EXCEEDED": case "MACHINE_TIME_EXCEEDED": return "over_limit";
    case "TASK_ACTION_NEEDS_INPUT": return "needs_input";
    case "TASK_ACTION_NEEDS_WEB": return "needs_web";
    case "TASK_ACTION_NOT_OFFERED": case "CONFIG_INVALID": case "INTENT_NOT_WAITING": case "PROJECT_ARCHIVED": return "not_offered";
    default: return "unavailable";
  }
}

/** A press that is missing something says exactly what, in the throw site's own words ("say why", "answer every question"), as a sentence: never the one fixed line that names nothing. */
function needsInputWords(error: AgentXError): { said?: string } {
  const text = error.code === "TASK_ACTION_NEEDS_INPUT" ? error.message.slice(error.code.length + 2).trim() : "";
  if (text === "" || text.length > 300 || text === "needs_input") return {};
  return { said: `${text.charAt(0).toUpperCase()}${text.slice(1)}${/[.!?]$/u.test(text) ? "" : "."}` };
}

/** A thrown error as a refusal. An error that names no `writes` is `maybe` (fail safe: the person checks the task before pressing again). */
export function refusalOfError(error: unknown): Refusal {
  if (error instanceof AgentXError) {
    const said = typeof error.detail.said === "string" && error.detail.said !== "" ? { said: error.detail.said } : needsInputWords(error);
    return { ...refusal(error.code, isTaskActionRefusalReason(error.detail.reason) ? error.detail.reason : reasonOfCode(error.code), error.detail.writes ?? "maybe"), ...said };
  }
  return refusal("RUNTIME_UNAVAILABLE", "unavailable", "maybe");
}

export interface Judged { entry: TaskActionEntry; task: TaskRecord; standing: Standing | undefined; binding: ActionBinding }

/** B3 + B5-HOLDS: at a project's paused own AI account the step's Continue is a company owner's or admin's (it clears the pause); anyone else who may read the task is told whom to ask. `not_this`: not that case. */
function sourceStopRefusal(entry: TaskActionEntry, standing: Standing | undefined, task: TaskRecord): Refusal | undefined | "not_this" {
  const may = mayContinueSourceStop(entry.id, standing, task);
  if (may === undefined) return "not_this";
  if (may) return undefined;
  return standing === undefined ? refusal("TASK_NOT_FOUND", "not_found") : { ...refusal("FORBIDDEN", "not_yours"), said: SOURCE_STOP_ASK_ADMIN };
}

/** Who the rule lets through; a person who may read the task but not act is told so (`not_yours`), anyone else reads "not found". */
/** The merge's own standing (the pull request's people and the project's admins). */
async function mayMerge(env: ActionEnv, caller: ActionCaller, task: TaskRecord, standing: Standing | undefined): Promise<Refusal | undefined> {
  if (env.merge === undefined) return refusal("TASK_ACTION_NOT_OFFERED", "not_offered");
  return (await env.merge.standing(caller, task).catch(() => ({ may: false }))).may ? undefined : refusal(standing?.kind === "reader" ? "FORBIDDEN" : "TASK_NOT_FOUND", standing?.kind === "reader" ? "not_yours" : "not_found");
}

async function mayAct(env: ActionEnv, caller: ActionCaller, entry: TaskActionEntry, task: TaskRecord, standing: Standing | undefined): Promise<Refusal | undefined> {
  if (entry.who === "merge") return mayMerge(env, caller, task, standing);
  const sourceStop = sourceStopRefusal(entry, standing, task);
  if (sourceStop !== "not_this") return sourceStop;
  if (entry.who === "plan-decider" ? await mayDecidePlan(env.deps, caller, task) : satisfies(entry.who, standing)) return undefined;
  if (entry.who === "held") return refusal("TASK_ACTION_NOT_OFFERED", "not_offered");
  return standing?.kind === "reader" ? refusal("FORBIDDEN", "not_yours") : refusal("TASK_NOT_FOUND", "not_found");
}

/** An action that is not offered now. Approve and the reviews' Retry say why (a locked plan, a plan for an admin; a limit, a version that used its calls, problems to fix: what will work instead); every other one is the plain refusal. */
async function notOffered(env: ActionEnv, entry: TaskActionEntry, task: TaskRecord, caller: ActionCaller): Promise<Refusal> {
  const plain = refusal("TASK_ACTION_NOT_OFFERED", "not_offered");
  if (entry.id === "task.retry-reviews") {
    const said = await retryReviewsRefusedWords(env, task);
    return said === undefined ? plain : { ...plain, said };
  }
  if (entry.id !== "plan.approve") return plain;
  if (planApproveBlocked(task)) return { ...plain, said: PLAN_BLOCKED_WORDS };
  // A plan above $25 is approved only by a company owner or admin: said as that, not as "not offered".
  return planApproveNeedsAdmin(task, caller) ? { ...plain, said: PLAN_NEEDS_ADMIN_WORDS } : plain;
}

/**
 * Step 2 of a press and the offer of step 3: the task from the person's own company, who they are to it, and what the task offers now. `between` (the web door's version fence) runs after the person is known to act on the task and before the
 * state is asked, so a view that moved on is told so rather than "not offered", and only to a person who may act at all. The binding returned is what is offered NOW; `judge` compares it with what the press named.
 */
export async function judgeNow(env: ActionEnv, caller: ActionCaller, press: { actionId: string; taskId: string }, between?: (task: TaskRecord) => Refusal | undefined): Promise<Judged | Refusal> {
  const entry = entryOf(press.actionId as never);
  if (entry === undefined) return refusal("TASK_ACTION_NOT_OFFERED", "not_offered");
  const task = await readTask(env.deps, press.taskId).catch(() => undefined);
  if (task === undefined || task.companyId !== env.deps.companyId) return refusal("TASK_NOT_FOUND", "not_found");
  const standing = await standingOf(env.deps, caller, task);
  const denied = await mayAct(env, caller, entry, task, standing);
  if (denied !== undefined) return denied;
  const fenced = between?.(task);
  if (fenced !== undefined) return fenced;
  if (task.closedAt !== undefined && entry.id !== "people.view") return refusal("TASK_ACTION_NOT_OFFERED", "closed");
  const offered = await Promise.resolve(entry.when(env, task, caller)).catch(() => undefined);
  if (offered === undefined) return notOffered(env, entry, task, caller);
  return { entry, task, standing, binding: offered };
}

/** Steps 2 and 3 of a press. `bound` is what the press names (the surface's word); it is compared with what is offered NOW. */
export async function judge(env: ActionEnv, caller: ActionCaller, press: { actionId: string; taskId: string; binding: unknown }): Promise<Judged | Refusal> {
  const judged = await judgeNow(env, caller, press);
  if (isRefusal(judged)) return judged;
  const named = ActionBindingSchema.safeParse(press.binding);
  if (!named.success || named.data.revision !== judged.binding.revision || named.data.digest !== judged.binding.digest) return refusal("TASK_ACTION_STALE", "stale");
  return judged;
}

export function isRefusal(value: Judged | Refusal): value is Refusal { return "reason" in value; }

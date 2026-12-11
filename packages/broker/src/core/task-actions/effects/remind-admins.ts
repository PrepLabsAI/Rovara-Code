// "Remind the admins" (owner decision 2026-12-11): while a plan waits at the admin-only spending rule (it is over the company's spending limit for one task), the asker or a co-owner can nudge the company's admins. ONE transaction writes
// the rate-limit mark on the task (at most once an hour; a refusal says when the next is allowed), a pending notification row for each live admin (the attention queue sends it through the channel each person chose: a Slack direct message
// where they are linked, else email, else nothing: the admins still see the plan in "Needs you"), the task timeline's "Reminded the admins" and the audit line. No dollar figure is in any text a channel carries.
import { INDEX_EXPIRY_ATTRIBUTE, OrgIdSchema, REMIND_ADMINS_EVERY_MINUTES, TaskLogEntrySchema, agentXError, change, remindAdminsTooSoonWords, when, type ActionBinding, type TaskLogSurface } from "@agentx/contracts";
import { waitsOnAdminRule } from "../../decisions/waiting-index.js";
import { PLAN_ADMIN_REMINDER, pendingRowKey } from "../../notify/pending-keys.js";
import { stageAudit } from "../../task-flow/admission.js";
import { taskKey } from "../../task-flow/keys.js";
import { readTask } from "../../task-flow/reads.js";
import type { TaskRecord } from "../../task-flow/records.js";
import { taskLogItems } from "../../task-log/store.js";
import type { ActionCaller, ActionEnv, CompanyAdmin, PressContext, Performed } from "../types.js";

/** Most admins one reminder tells (the notification queue's own cap; more are left for "Needs you"). */
const ADMINS_MAX = 20;
const KEEP_SECONDS = 3 * 86_400;

/** Offered while the plan waits at the admin-only spending rule and the host can name the admins; never to a reader who is an admin themselves (they can approve it). */
export function remindAdminsWhen(env: ActionEnv, task: TaskRecord, caller: ActionCaller | undefined): ActionBinding | undefined {
  if (env.admins === undefined || task.closedAt !== undefined || task.workflow === undefined || !waitsOnAdminRule(task)) return undefined;
  if (caller !== undefined && (caller.companyRole === "owner" || caller.companyRole === "admin")) return undefined;
  return { revision: task.workflow.revision };
}

/** The earliest time the next reminder is allowed, given the last one. */
export const nextRemindAtOf = (lastIso: string): string => new Date(Date.parse(lastIso) + REMIND_ADMINS_EVERY_MINUTES * 60_000).toISOString();

const surfaceOf = (via: string | undefined): TaskLogSurface => (via === "slack" ? "slack" : "web");

export async function performRemindAdmins(ctx: PressContext): Promise<Performed> {
  const { deps, env, caller, task } = ctx;
  if (task.adminRemindedRequestId === ctx.requestId) return { status: "replayed" };
  // The offer needs the host's admins, so a press that arrives where none is wired is refused here too (never a reminder sent to nobody and recorded as done).
  if (env.admins === undefined) throw agentXError("RUNTIME_UNAVAILABLE", "this install cannot name the company's admins", { reason: "unavailable", writes: "none" });
  let admins: readonly CompanyAdmin[];
  try { admins = await env.admins.list(); } catch { throw agentXError("RUNTIME_UNAVAILABLE", "the company's admins could not be read just now", { reason: "unavailable", writes: "none" }); }
  const nowDate = (deps.now?.() ?? new Date());
  const now = nowDate.toISOString();
  const earliest = new Date(nowDate.getTime() - REMIND_ADMINS_EVERY_MINUTES * 60_000).toISOString();
  const asker = caller.principal.displayName;
  // At most once an hour: refused before anything is staged (the transaction's own condition below still guards two presses at once).
  if (task.adminRemindedAt !== undefined && task.adminRemindedAt >= earliest) throw agentXError("TOO_MANY_REQUESTS", "the admins were reminded less than an hour ago", { reason: "busy", writes: "none", said: remindAdminsTooSoonWords(nextRemindAtOf(task.adminRemindedAt)) });
  const told = task.sessionId === undefined ? [] : admins.filter((admin) => admin.personId !== caller.principal.personId).slice(0, ADMINS_MAX);
  const expiry = Math.floor(nowDate.getTime() / 1000) + KEEP_SECONDS;
  const items = [
    // The mark, and the rate limit: refused while the last reminder is less than an hour old, or when the plan has moved on since the person saw it.
    { kind: "update" as const, key: taskKey(task.taskId), ops: [change.set("adminRemindedAt", now), change.set("adminRemindedRequestId", ctx.requestId), change.set("updatedAt", now)],
      condition: when.and(when.present(), when.notExists("closedAt"), when.eq("workflow.revision", ctx.binding.revision), when.or(when.notExists("adminRemindedAt"), when.lt("adminRemindedAt", earliest))) },
    ...told.map((admin) => ({ kind: "put" as const, item: {
      ...pendingRowKey(task.companyId, admin.noticeId, task.sessionId!, PLAN_ADMIN_REMINDER), entityType: "NOTIFY_PENDING", orgId: task.companyId, developerId: admin.noticeId, sessionId: task.sessionId!, kind: PLAN_ADMIN_REMINDER,
      at: now, remindedBy: asker, [INDEX_EXPIRY_ATTRIBUTE]: expiry,
    } })),
    ...taskLogItems({ orgId: OrgIdSchema.parse(task.companyId), taskId: task.taskId, entries: [TaskLogEntrySchema.parse({ key: `remind:${ctx.requestId}`, at: now, kind: "reminder", what: "admins", by: asker.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim().slice(0, 80) || "A person", surface: surfaceOf(ctx.via) })] }),
    ...stageAudit(deps, { eventId: `task.admins_reminded:${task.taskId}:${ctx.requestId}`, actor: { type: "person", id: caller.principal.personId }, action: "task.admins_reminded", subject: { type: "task", id: task.taskId }, details: { project: task.project, admins: told.length } }),
  ];
  const result = await deps.store.transact(items);
  if (result.applied) return { status: "done", said: told.length === 0 ? "Recorded. The admins will see the plan in Needs you." : undefined };
  const fresh = await readTask(deps, task.taskId);
  if (fresh?.adminRemindedRequestId === ctx.requestId) return { status: "replayed" };
  if (fresh?.adminRemindedAt !== undefined && fresh.adminRemindedAt >= earliest) throw agentXError("TOO_MANY_REQUESTS", "the admins were reminded less than an hour ago", { reason: "busy", writes: "none", said: remindAdminsTooSoonWords(nextRemindAtOf(fresh.adminRemindedAt)) });
  throw agentXError("TASK_ACTION_STALE", "the plan changed; look at the task again", { reason: "stale", writes: "none" });
}

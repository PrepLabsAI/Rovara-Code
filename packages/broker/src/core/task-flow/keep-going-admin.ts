// "Keep going?" past twice the task's ceiling (owner decision 2026-12-06): only an admin may answer it (a company owner or admin, or the project's administrator), and that admin need not own the task, so the card must reach them.
// A person's cards are drawn from their own tasks; this partition names the tasks of the company whose card waits for an admin, so an admin's listing can draw them too. A row is only a pointer: every listing reads the task again
// and judges it live (still waiting on the card, the amount still an admin's, the person an admin of it now), so a row left behind by a task that moved on draws nothing and is removed on the way.
import { companyScoped, when, type DocumentKey, type Stop, type TransactItem } from "@agentx/contracts";
import type { TaskFlowDeps } from "./deps.js";
import { keepGoingOf } from "./keep-going.js";
import type { TaskRecord } from "./records.js";

const ENTITY = "KEEP_GOING_ADMIN";
/** The most rows one listing reads: a company with more tasks waiting for an admin than this lists these first and the rest as they are answered. */
export const KEEP_GOING_ADMIN_ROWS_MAX = 50;

export const keepGoingAdminPartition = (companyId: string): string => companyScoped(companyId, ENTITY);
export const keepGoingAdminKey = (companyId: string, taskId: string): DocumentKey => ({ pk: keepGoingAdminPartition(companyId), sk: `TASK#${taskId}` });

/** The write that removes the pointer, for the transaction of an answer: the card is answered, so no admin needs to see it any more. */
export const keepGoingAdminDone = (companyId: string, taskId: string): TransactItem => ({ kind: "delete", key: keepGoingAdminKey(companyId, taskId) });

/**
 * After a step was blocked on the card (`keepGoing`: the keep-going stop it was blocked with; undefined, any other stop, does nothing): when its amount is an admin's to give, the task is pointed to for the company's admins. Best effort: a pointer that cannot be written leaves the card with the task's owner, who is told an admin
 * must answer, and never changes the stop itself.
 */
export async function noteKeepGoingForAdmins(deps: TaskFlowDeps, task: TaskRecord, keepGoing: Stop | undefined): Promise<void> {
  if (keepGoing === undefined) return;
  try {
    if ((await keepGoingOf(deps, task))?.answerer !== "company_admin") return;
    await deps.store.put({ item: { ...keepGoingAdminKey(task.companyId, task.taskId), entityType: ENTITY, companyId: task.companyId, taskId: task.taskId, project: task.project, at: (deps.now?.() ?? new Date()).toISOString() } });
  } catch { /* the stop stands; the task's owner still sees the card */ }
}

/** The task ids the company's admins may be asked about, bounded; rows of another company are never answered. A read that fails answers none (the person's own cards are still drawn). */
export async function keepGoingAdminTaskIds(deps: Pick<TaskFlowDeps, "store" | "companyId">): Promise<string[]> {
  try {
    const page = await deps.store.query({ pk: keepGoingAdminPartition(deps.companyId), sk: { op: "beginsWith", prefix: "TASK#" }, filter: when.eq("companyId", deps.companyId), limit: KEEP_GOING_ADMIN_ROWS_MAX });
    return page.items.filter((row) => row["companyId"] === deps.companyId && typeof row["taskId"] === "string").map((row) => row["taskId"] as string);
  } catch { return []; }
}

/** Removes a pointer whose task no longer waits for an admin. Best effort. */
export async function dropKeepGoingAdmin(deps: Pick<TaskFlowDeps, "store" | "companyId">, taskId: string): Promise<void> {
  try { await deps.store.transact([keepGoingAdminDone(deps.companyId, taskId)]); } catch { /* the next listing skips it again */ }
}

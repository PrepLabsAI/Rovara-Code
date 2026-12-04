// The person's queue, as it is read (`task-queue.ts` writes it): where a queued task stands in line, and whose line a place belongs to. Kept apart so the task view can read it without the start.
import { companyScoped, type DocumentKey, type JsonValue, type StoredDocument } from "@agentx/contracts";
import type { TaskFlowDeps } from "./deps.js";
import type { WorkspaceCharge } from "./keys.js";
import type { TaskRecord } from "./records.js";

/** The most tasks one person has waiting. A start beyond it is refused with `QUEUE_FULL_WORDS`. */
export const QUEUE_PER_PERSON_MAX = 5;
const DEVELOPER_LIMIT_PREFIX = "DEVELOPER_LIMIT#";
/** The person a charge belongs to (the member counter's partition names them). */
export const developerOfCharge = (charge: WorkspaceCharge): string => charge.member.pk.slice(DEVELOPER_LIMIT_PREFIX.length);

export const queuePartition = (companyId: string, developerId: string): string => companyScoped(companyId, `TASK_QUEUE#${developerId}`);
export const queueEntryKey = (companyId: string, developerId: string, queuedAt: string, taskId: string): DocumentKey => ({ pk: queuePartition(companyId, developerId), sk: `QUEUED#${queuedAt}#${taskId}` });

/**
 * The count of a person's waiting tasks, kept in step with their entries by the same transactions that add or remove one: adding one is refused by the store itself when the count is at the most (`QUEUE_PER_PERSON_MAX`), so two
 * starts at once can never leave a person with more than five waiting.
 */
export const queueCountKey = (companyId: string, developerId: string): DocumentKey => ({ pk: queuePartition(companyId, developerId), sk: "COUNT" });
/** The people of a company who have had a task waiting: one marker each, so a sweep can find every line without scanning (`task-queue.ts` writes and clears them). */
export const queuePeoplePartition = (companyId: string): string => companyScoped(companyId, "TASK_QUEUE_PEOPLE");
export const queuePersonKey = (companyId: string, developerId: string): DocumentKey => ({ pk: queuePeoplePartition(companyId), sk: `DEVELOPER#${developerId}` });
/** The most people one sweep goes through. */
export const QUEUE_SWEEP_PEOPLE_MAX = 200;

/** Everyone who may have tasks waiting, as their markers list them (bounded). */
export async function listQueuedPeople(deps: Pick<TaskFlowDeps, "store" | "companyId">): Promise<string[]> {
  const page = await deps.store.query({ pk: queuePeoplePartition(deps.companyId), sk: { op: "beginsWith", prefix: "DEVELOPER#" }, limit: QUEUE_SWEEP_PEOPLE_MAX });
  return page.items.filter((item) => item["companyId"] === deps.companyId && typeof item["developerId"] === "string").map((item) => item["developerId"] as string);
}

export interface QueueEntry extends StoredDocument { taskId: string; title: string; queuedAt: string; request: JsonValue; caller: JsonValue }

/** The result a start gives for a task that waits (the same shape a started task has, with where it stands in line). */
export interface QueuedPlace { position: number; aheadOf: string[] }

/** The person's queue, oldest first. */
export async function listQueue(deps: Pick<TaskFlowDeps, "store" | "companyId">, developerId: string, limit = QUEUE_PER_PERSON_MAX + 1): Promise<QueueEntry[]> {
  const page = await deps.store.query({ pk: queuePartition(deps.companyId, developerId), sk: { op: "beginsWith", prefix: "QUEUED#" }, limit });
  return page.items.filter((item) => item["companyId"] === deps.companyId) as QueueEntry[];
}

/** Where a queued task stands in its person's line (1 is next) and the titles of the tasks ahead of it. Absent when it is not waiting. */
export async function queuePlaceOf(deps: Pick<TaskFlowDeps, "store" | "companyId">, task: Pick<TaskRecord, "taskId" | "developerId" | "queued" | "closedAt">): Promise<QueuedPlace | undefined> {
  if (task.queued === undefined || task.closedAt !== undefined) return undefined;
  const line = await listQueue(deps, task.developerId, QUEUE_PER_PERSON_MAX + 20);
  const at = line.findIndex((entry) => entry.taskId === task.taskId);
  return at < 0 ? undefined : { position: at + 1, aheadOf: line.slice(0, at).map((entry) => entry.title) };
}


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
/** The most people one page of a sweep reads. A sweep follows the cursor page by page until every marker has been read, so no person is left out however many are waiting. */
export const QUEUE_SWEEP_PEOPLE_MAX = 200;

/** One page of the people who may have tasks waiting, as their markers list them (at most `QUEUE_SWEEP_PEOPLE_MAX`), and the cursor of the next page when there is one. */
export async function listQueuedPeople(deps: Pick<TaskFlowDeps, "store" | "companyId">, cursor?: string): Promise<{ people: string[]; cursor?: string }> {
  const page = await deps.store.query({ pk: queuePeoplePartition(deps.companyId), sk: { op: "beginsWith", prefix: "DEVELOPER#" }, limit: QUEUE_SWEEP_PEOPLE_MAX, ...(cursor === undefined ? {} : { cursor }) });
  const people = page.items.filter((item) => item["companyId"] === deps.companyId && typeof item["developerId"] === "string").map((item) => item["developerId"] as string);
  return { people, ...(page.cursor === undefined ? {} : { cursor: page.cursor }) };
}

/** Everyone who may have tasks waiting, page by page (each page is bounded; the markers are the only thing read, never a scan of the tasks). */
export async function* queuedPeoplePages(deps: Pick<TaskFlowDeps, "store" | "companyId">): AsyncGenerator<string[]> {
  let cursor: string | undefined;
  do {
    const page = await listQueuedPeople(deps, cursor);
    if (page.people.length > 0) yield page.people;
    // A store that hands back the cursor it was given would never end the walk: stop there (the next sweep starts again from the first page).
    if (page.cursor !== undefined && page.cursor === cursor) return;
    cursor = page.cursor;
  } while (cursor !== undefined);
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


export const dollars = (micros: number): string => `$${(micros / 1_000_000).toFixed(2)}`;
/** The sentence of a task that started under a limit lowered while it waited: its Activity line and the notice on its page. */
export const limitLoweredWords = (limitMicros: number): string => `The limit changed to ${dollars(limitMicros)} while it waited; it runs under ${dollars(limitMicros)}.`;
/** The short line for the task's card. */
export const limitLoweredCardWords = (limitMicros: number): string => `Limit lowered to ${dollars(limitMicros)} while it waited`;

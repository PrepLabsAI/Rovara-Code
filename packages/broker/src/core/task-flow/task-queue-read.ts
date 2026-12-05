// The person's queue, as it is read (`task-queue.ts` writes it): where a queued task stands in line, and whose line a place belongs to. Kept apart so the task view can read it without the start.
import { companyScoped, type DocumentKey, type JsonValue, type StoredDocument, type TransactItem } from "@agentx/contracts";
import type { TaskFlowDeps } from "./deps.js";
import type { WorkspaceCharge } from "./keys.js";
import type { TaskRecord } from "./records.js";
import { placeHoldersOf, type PlaceHolder } from "./place-holders.js";

/** The most tasks one person has waiting. A start beyond it is refused with `QUEUE_FULL_WORDS`. */
export const QUEUE_PER_PERSON_MAX = 5;
const DEVELOPER_LIMIT_PREFIX = "DEVELOPER_LIMIT#";
/** The person a charge belongs to (the member counter's partition names them). */
export const developerOfCharge = (charge: WorkspaceCharge): string => charge.member.pk.slice(DEVELOPER_LIMIT_PREFIX.length);

export const queuePartition = (companyId: string, developerId: string): string => companyScoped(companyId, `TASK_QUEUE#${developerId}`);
export const queueEntryKey = (companyId: string, developerId: string, queuedAt: string, taskId: string): DocumentKey => ({ pk: queuePartition(companyId, developerId), sk: `QUEUED#${queuedAt}#${taskId}` });

/** The step every close takes for a task whose resumed run still waits for an open-task place: its entry leaves the person's line in the close's own transaction (`resume-line.ts`). Nothing for a task that does not wait. */
export const leaveLineItems = (companyId: string, task: Pick<TaskRecord, "taskId" | "developerId" | "placeWaiting">): TransactItem[] =>
  task.placeWaiting === undefined ? [] : [{ kind: "delete", key: queueEntryKey(companyId, task.developerId, task.placeWaiting.at, task.taskId) }];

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

/** One page of the walk over the people markers: who is on it, and the cursor of the next page (absent on the last page). */
export interface QueuedPeoplePage { people: string[]; next?: string }

/**
 * The people who may have tasks waiting, page by page from `from` (a cursor a walk stopped at; the first page when absent). Every page is bounded and only the markers are read, never a scan of the tasks. A store that hands
 * back the cursor it was given would never end the walk: it ends after that page (the next sweep starts again from the first page).
 */
export async function* queuedPeopleWalk(deps: Pick<TaskFlowDeps, "store" | "companyId">, from?: string): AsyncGenerator<QueuedPeoplePage> {
  let cursor = from;
  do {
    const page = await listQueuedPeople(deps, cursor);
    const next = page.cursor !== undefined && page.cursor === cursor ? undefined : page.cursor;
    yield { people: page.people, ...(next === undefined ? {} : { next }) };
    cursor = next;
  } while (cursor !== undefined);
}

/** Everyone who may have tasks waiting, a page of them at a time (the pages that hold someone). */
export async function* queuedPeoplePages(deps: Pick<TaskFlowDeps, "store" | "companyId">): AsyncGenerator<string[]> {
  for await (const page of queuedPeopleWalk(deps)) if (page.people.length > 0) yield page.people;
}

/** The pages one sweep walks at most (5,000 people). A sweep that did not reach the last page saves where it stopped and the next sweep goes on from there, so everyone is reached within a bounded number of sweeps. */
export const QUEUE_SWEEP_PAGES_MAX = 25;
/** Where the last capped sweep stopped (an opaque cursor of the store); absent once a sweep reached the last page. It sorts outside the people markers' prefix, so it is never read as a person. */
export const queueSweepCursorKey = (companyId: string): DocumentKey => ({ pk: queuePeoplePartition(companyId), sk: "SWEEP_CURSOR" });
export async function readSweepCursor(deps: Pick<TaskFlowDeps, "store" | "companyId">): Promise<string | undefined> {
  const item = await deps.store.get(queueSweepCursorKey(deps.companyId));
  return item !== undefined && item["companyId"] === deps.companyId && typeof item["cursor"] === "string" ? item["cursor"] : undefined;
}
export async function writeSweepCursor(deps: Pick<TaskFlowDeps, "store" | "companyId">, cursor: string | undefined): Promise<void> {
  const key = queueSweepCursorKey(deps.companyId);
  if (cursor === undefined) await deps.store.transact([{ kind: "delete", key }]);
  else await deps.store.transact([{ kind: "put", item: { ...key, entityType: "TASK_QUEUE_SWEEP_CURSOR", companyId: deps.companyId, cursor } }]);
}

/** One place in a person's line: a start that waits (`request` and `caller` are what it starts with) or, when `resume` is set, a run of an open task that waits for a place after its task waited on a person (`resume-line.ts`). */
export interface QueueEntry extends StoredDocument { taskId: string; title: string; queuedAt: string; request: JsonValue; caller: JsonValue; resume?: { workspaceId: string; operationId: string; kind: string } }

/** The most entries of a person's line one read looks at: the starts that may wait and the parked tasks whose runs may wait. */
export const LINE_READ_MAX = QUEUE_PER_PERSON_MAX + 25 + 1;
/** The entries that are starts (only these count against `QUEUE_PER_PERSON_MAX`). */
export const startsOf = (line: readonly QueueEntry[]): QueueEntry[] => line.filter((entry) => entry.resume === undefined);

const ORDINAL_SUFFIX = ["th", "st", "nd", "rd"];
/** 1st, 2nd, 3rd, 4th, 11th, 12th, 21st. */
export const ordinal = (n: number): string => {
  const lastTwo = n % 100;
  return `${String(n)}${ORDINAL_SUFFIX[lastTwo >= 11 && lastTwo <= 13 ? 0 : (n % 10 < 4 ? n % 10 : 0)]!}`;
};
/** What a task that waits for an open-task place says, in plain words (the sentence a client shows as sent). */
export const waitingWords = (position: number): string => `Waiting for a free run slot (${ordinal(position)} in line). Starts automatically.`;

/** The most titles "ahead of" a task one read carries (the nearest ones: the contract holds twenty, and a line can hold more entries than that). */
const AHEAD_TITLES_MAX = 20;

/** The result a start gives for a task that waits (the same shape a started task has, with where it stands in line). */
export interface QueuedPlace {
  position: number;
  /** The plain status: "Waiting for a free run slot (2nd in line). Starts automatically." */
  words: string;
  aheadOf: string[];
  /** The tasks that hold the person's open-task places now (id, title, and whether the task waits on a person), so a client can say what the task waits for and offer to open or close one. Absent when none can be read. */
  holding?: PlaceHolder[];
}

/** The person's queue, oldest first. */
export async function listQueue(deps: Pick<TaskFlowDeps, "store" | "companyId">, developerId: string, limit = LINE_READ_MAX): Promise<QueueEntry[]> {
  const page = await deps.store.query({ pk: queuePartition(deps.companyId, developerId), sk: { op: "beginsWith", prefix: "QUEUED#" }, limit });
  return page.items.filter((item) => item["companyId"] === deps.companyId) as QueueEntry[];
}

/** Where a queued task stands in its person's line (1 is next) and the titles of the tasks ahead of it. Absent when it is not waiting. */
export async function queuePlaceOf(deps: Pick<TaskFlowDeps, "store" | "companyId">, task: Pick<TaskRecord, "taskId" | "developerId" | "queued" | "closedAt"> & Partial<Pick<TaskRecord, "charge" | "placeWaiting">>): Promise<QueuedPlace | undefined> {
  if ((task.queued === undefined && task.placeWaiting === undefined) || task.closedAt !== undefined) return undefined;
  const line = await listQueue(deps, task.developerId);
  const at = line.findIndex((entry) => entry.taskId === task.taskId);
  if (at < 0) return undefined;
  const holding = task.charge === undefined ? [] : await placeHoldersOf(deps, task.charge).catch(() => []);
  return { position: at + 1, words: waitingWords(at + 1), aheadOf: line.slice(Math.max(0, at - AHEAD_TITLES_MAX), at).map((entry) => entry.title), ...(holding.length === 0 ? {} : { holding }) };
}


export const dollars = (micros: number): string => `$${(micros / 1_000_000).toFixed(2)}`;
/** The sentence of a task that started under a limit lowered while it waited: its Activity line and the notice on its page. */
export const limitLoweredWords = (limitMicros: number): string => `The limit changed to ${dollars(limitMicros)} while it waited; it runs under ${dollars(limitMicros)}.`;
/** The short line for the task's card. */
export const limitLoweredCardWords = (limitMicros: number): string => `Limit lowered to ${dollars(limitMicros)} while it waited`;

/** The short line for the task's card, for a reader who may not see the task's money: the same line without the amount. */
export const limitLoweredCardPlainWords = "Limit lowered while it waited";
/** The lowered-limit member for a reader who may not see the task's money: the two sentences without amounts, and no limit. */
export const limitLoweredPlain = (at: string): { at: string; words: string; cardWords: string } => ({ at, words: limitLoweredPlainWords, cardWords: limitLoweredCardPlainWords });
/** The lowered-limit member of a list row: the limit and both sentences with amounts for a reader who may see the task's money, else the plain form. */
export const limitLoweredFor = (lowered: { at: string; limitMicros: number }, revealMoney: boolean): { at: string; limitMicros?: number; words: string; cardWords: string } =>
  revealMoney ? { at: lowered.at, limitMicros: lowered.limitMicros, words: limitLoweredWords(lowered.limitMicros), cardWords: limitLoweredCardWords(lowered.limitMicros) } : limitLoweredPlain(lowered.at);

/** The Activity line of a task that started under a lowered limit, for a reader who may not see the task's money: the same sentence without the amounts. */
export const limitLoweredPlainWords = "The limit changed while it waited; it runs under the new limit.";
/** Why a queued task was stopped when the per-task limit fell below its estimate, without the amounts (for a reader who may not see the task's money). */
export const LIMIT_BELOW_ESTIMATE_PLAIN = "the project's limit is now below this task's estimate";
/** Any other stop reason that carries an amount. */
export const LIMIT_CHANGED_PLAIN = "a spending limit changed while it waited";
const BELOW_ESTIMATE = /^the project's limit is now \$[\d,.]+ per task, below the \$[\d,.]+ estimate you queued with$/u;
/** The reason a queued task was stopped, for a reader who may not see the task's money: the known limit sentence says so without its two amounts, any other sentence with an amount in it says only that a limit changed, the rest are as they were. */
export function queueStoppedWithoutAmounts(reason: string): string {
  if (BELOW_ESTIMATE.test(reason)) return LIMIT_BELOW_ESTIMATE_PLAIN;
  return /\$\s?\d/u.test(reason) ? LIMIT_CHANGED_PLAIN : reason;
}

// The tasks that hold a person's open-task places, as a waiting task is told of them (the queue answer names them so a person can open or close one).
import type { DocumentKey, StoredDocument } from "@agentx/contracts";
import type { TaskFlowDeps } from "./deps.js";
import { taskKey, type WorkspaceCharge } from "./keys.js";
import { fromDocument, type TaskRecord } from "./records.js";
import { waitsOnPerson } from "./waits-on-person.js";
import { taskSessionId } from "../sessions/create.js";

const taskOf = (document: StoredDocument | undefined): TaskRecord | undefined => fromDocument<TaskRecord>(document);

/** What a waiting task is told about the tasks that hold the person's places: each one's id and title, and whether it waits on a person (a task parked or not yet parked reads the same). */
/** `sessionId`: the task's page in the web app is its session's (`/app/sessions/<id>`), so a client can link to it without asking for it. */
export interface PlaceHolder { taskId: string; sessionId: string; title: string; needsPerson: boolean }

/** The most holders one answer names (the contracts' lists hold the same number). */
export const PLACE_HOLDERS_MAX = 20;

/** The rows one page of the person's task markers reads, and the most pages one read follows: a person with more places than this is told the count from their counter, and the tasks listed are the first read. */
export const PLACE_ROWS_PAGE = 100;
export const PLACE_ROW_PAGES_MAX = 5;

/** The counter's count of a person's open-task places (none is zero): kept in step with the markers by the transactions that take and give back a place. */
export async function placeCountOf(deps: Pick<TaskFlowDeps, "store">, counter: DocumentKey): Promise<number> {
  const item = await deps.store.get(counter);
  return typeof item?.["count"] === "number" ? item["count"] : 0;
}

/** What holds the person's places: the tasks read (those that wait on a person first, then the oldest) and how many places the person holds in all (the counter's count, never fewer than the tasks read). */
export interface PlaceHolding { holders: PlaceHolder[]; open: number }

/**
 * The tasks that hold the person's places, read page by page (so a person with more than a page of places is read in full, up to `PLACE_ROW_PAGES_MAX` pages), and how many places they hold from the counter. A caller that lists
 * them lists at most `PLACE_HOLDERS_MAX`; the cause of a wait is read from all of them, and its count is `open`.
 */
export async function placeHoldingOf(deps: Pick<TaskFlowDeps, "store" | "companyId">, charge: WorkspaceCharge): Promise<PlaceHolding> {
  const holders: Array<PlaceHolder & { chargedAt: string }> = [];
  let cursor: string | undefined;
  for (let page = 0; page < PLACE_ROW_PAGES_MAX; page += 1) {
    const read = await deps.store.query({ pk: charge.member.pk, sk: { op: "beginsWith", prefix: "TASK#" }, limit: PLACE_ROWS_PAGE, ...(cursor === undefined ? {} : { cursor }) });
    for (const marker of read.items) {
      const holder = await holderOf(deps, marker);
      if (holder !== undefined) holders.push(holder);
    }
    cursor = read.cursor;
    if (cursor === undefined) break;
  }
  // The ones that wait on a person first (they are what a person can act on), then the oldest.
  const sorted = holders.sort((left, right) => Number(right.needsPerson) - Number(left.needsPerson) || left.chargedAt.localeCompare(right.chargedAt)).map(({ taskId, sessionId, title, needsPerson }) => ({ taskId, sessionId, title, needsPerson }));
  return { holders: sorted, open: Math.max(await placeCountOf(deps, charge.member), sorted.length) };
}

/** The holder a charge marker names: its task, when the task is this company's and open. */
async function holderOf(deps: Pick<TaskFlowDeps, "store" | "companyId">, marker: StoredDocument): Promise<(PlaceHolder & { chargedAt: string }) | undefined> {
  const taskId = typeof marker["taskId"] === "string" ? marker["taskId"] : undefined;
  const task = taskId === undefined ? undefined : taskOf(await deps.store.get(taskKey(taskId)));
  if (task === undefined || task.companyId !== deps.companyId || task.closedAt !== undefined) return undefined;
  return { taskId: task.taskId, sessionId: taskSessionId(task.taskId), title: task.title, needsPerson: waitsOnPerson(task.workflow) || task.personStop !== undefined, chargedAt: typeof marker["chargedAt"] === "string" ? marker["chargedAt"] : "" };
}

export async function placeHoldersOf(deps: Pick<TaskFlowDeps, "store" | "companyId">, charge: WorkspaceCharge, max = PLACE_HOLDERS_MAX): Promise<PlaceHolder[]> {
  return (await placeHoldingOf(deps, charge)).holders.slice(0, max);
}

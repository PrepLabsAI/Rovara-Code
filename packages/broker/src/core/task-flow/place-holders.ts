// The tasks that hold a person's open-task places, as a waiting task is told of them (the queue answer names them so a person can open or close one).
import type { StoredDocument } from "@agentx/contracts";
import type { TaskFlowDeps } from "./deps.js";
import { chargeRows } from "./charge-rows.js";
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

export async function placeHoldersOf(deps: Pick<TaskFlowDeps, "store" | "companyId">, charge: WorkspaceCharge, max = PLACE_HOLDERS_MAX): Promise<PlaceHolder[]> {
  const markers = await chargeRows(deps, charge, "TASK#", max);
  const holders: Array<PlaceHolder & { chargedAt: string }> = [];
  for (const marker of markers) {
    const taskId = typeof marker["taskId"] === "string" ? marker["taskId"] : undefined;
    const task = taskId === undefined ? undefined : taskOf(await deps.store.get(taskKey(taskId)));
    if (task === undefined || task.companyId !== deps.companyId || task.closedAt !== undefined) continue;
    holders.push({ taskId: task.taskId, sessionId: taskSessionId(task.taskId), title: task.title, needsPerson: waitsOnPerson(task.workflow) || task.personStop !== undefined, chargedAt: typeof marker["chargedAt"] === "string" ? marker["chargedAt"] : "" });
  }
  // The ones that wait on a person first (they are what a person can act on), then the oldest.
  return holders.sort((left, right) => Number(right.needsPerson) - Number(left.needsPerson) || left.chargedAt.localeCompare(right.chargedAt)).map(({ taskId, sessionId, title, needsPerson }) => ({ taskId, sessionId, title, needsPerson }));
}


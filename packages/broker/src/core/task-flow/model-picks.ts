// What a task shows of the models its steps ran on and why: the newest pick of each job, from the operations that recorded one (`modelChoice.pick`), and the words for them (contracts `model-pick.ts`). Read only; a task
// that has no pick (an install with one model that nobody set, or a task from before the pick record) shows none.
import { latestPicks, modelPickLines, type ModelPick } from "@agentx/contracts";
import { personNameFor } from "../model-selection/company-accepts.js";
import { workspaceOperations } from "./reads.js";
import type { TaskFlowDeps } from "./deps.js";
import type { TaskRecord } from "./records.js";

/** The newest pick of each job of the task, in the order the page shows jobs. A task whose operations cannot be read shows none. */
export async function picksOfTask(deps: Pick<TaskFlowDeps, "store" | "companyId">, task: Pick<TaskRecord, "workspaceId">): Promise<ModelPick[]> {
  try {
    const picks = latestPicks((await workspaceOperations(deps, task.workspaceId)).flatMap((operation) => (operation.modelChoice?.pick === undefined ? [] : [operation.modelChoice.pick])));
    // A pin's person (and an owner's accept) is kept as an id in the company's record: it is shown as the name the company shows for them (a task's own change already holds a name).
    return await Promise.all(picks.map(async (pick) => (pick.by === "pin" && pick.who !== undefined ? { ...pick, who: { ...pick.who, by: await personNameFor(deps.companyId, pick.who.by) } } : pick)));
  } catch { return []; }
}

/** The task's picks as the task read shows them: the records, the plain lines, and a person's change for the task. Nothing for a task with no pick and no change. */
export async function modelMembersOf(deps: Pick<TaskFlowDeps, "store" | "companyId">, task: Pick<TaskRecord, "workspaceId" | "modelChange">): Promise<{ modelPicks?: ModelPick[]; modelLines?: string[]; modelChange?: NonNullable<TaskRecord["modelChange"]> }> {
  const picks = await picksOfTask(deps, task);
  return { ...(picks.length === 0 ? {} : { modelPicks: picks, modelLines: modelPickLines(picks) }), ...(task.modelChange === undefined ? {} : { modelChange: task.modelChange }) };
}

/** The pull request description's context for the picks (nothing when there are none): the one place the "no lines, no key" rule lives. */
export const modelPickContext = (lines: readonly string[]): { modelPickLines?: readonly string[] } => (lines.length === 0 ? {} : { modelPickLines: lines });

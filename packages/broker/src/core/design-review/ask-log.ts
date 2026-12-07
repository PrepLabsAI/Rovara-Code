// Design review stage: the question card a review puts to a person is also a line in the task log (the same `question` entries Understand's questions make), so a ticket thread and every other reader of the log can say
// "waiting for an answer". Kept apart from `actions.ts` so the review's own steps can write it in the commit that asks.
import { openAskOf, type TransactItem, type WorkflowSnapshot } from "@agentx/contracts";
import type { TaskRecord } from "../task-flow/records.js";
import { designAskLogQuestions, designAskLogRound, questionEntriesOf } from "../task-log/entries.js";
import { taskLogItems } from "../task-log/store.js";

/** The log entries for the question card a design review has just put to a person, so a ticket thread and every other reader of the log can say "waiting for an answer". Empty when this move asked nothing. */
export function designQuestionLogItems(task: Pick<TaskRecord, "companyId" | "taskId">, before: WorkflowSnapshot, next: WorkflowSnapshot, now: string): TransactItem[] {
  const asked = openAskOf(next);
  if (asked?.family !== "design" || openAskOf(before)?.family === "design") return [];
  try {
    return taskLogItems({ orgId: task.companyId, taskId: task.taskId, entries: questionEntriesOf({ round: designAskLogRound(asked.round), at: now, questions: designAskLogQuestions(asked.questions) }) });
  } catch { return []; }
}

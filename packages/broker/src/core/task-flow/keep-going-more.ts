// The approval of the card "Keep going?" (see `keep-going.ts`), kept apart from it because running the stopped step again is the Retry, which reads the stage machine.
import { agentXError, when, type KeepGoingAnswerer, type KeepGoingAnswerRole, type KeepGoingAuditFacts } from "@agentx/contracts";
import { stageAudit } from "./admission.js";
import type { TaskFlowDeps } from "./deps.js";
import { keepGoingOf, keepGoingOps, waitsForKeepGoing } from "./keep-going.js";
import { keepGoingAdminDone } from "./keep-going-admin.js";
import { readTask } from "./reads.js";
import { retryBlockedStep } from "./retry.js";
import { taskKey } from "./keys.js";

/** The audit action of one answer: who allowed how much, under which rule and with which standing (`KeepGoingAuditFacts`). */
export const KEEP_GOING_AUDIT_ACTION = "task.limit_lifted";
/** The refusal of an answer that would take the company over its budget, to a person who is not an admin (the task's owner included; D4: the owner may add any amount inside the company's budget). */
export const KEEP_GOING_NEEDS_ADMIN_WORDS = "This would take the company over its budget, so only a company owner or admin, or the project's administrator, can add more. Ask one of them, or close the task.";

/**
 * Adds one answer's amount to the task's limit and runs the stopped step again. Throws a refusal in words when the task no longer waits on the card or the maximum leaves no room. `answeredAs` says, for the rule the amount needs
 * (`KeepGoingAnswerer`), under which standing the person who pressed may give it (read live by the caller), or undefined when they may not: the answer is then refused and nothing is written. The standing is audited with the answer.
 */
export async function allowKeepGoing(deps: TaskFlowDeps, taskId: string, by: { personId: string; answeredAs: (answerer: KeepGoingAnswerer) => KeepGoingAnswerRole | undefined }): Promise<void> {
  const task = await readTask(deps, taskId);
  if (task === undefined || !waitsForKeepGoing(task) || task.workflow === undefined) throw agentXError("CHANGE_STALE", "This is no longer waiting for you.");
  const revision = task.workflow.revision;
  // Once per stop: pressing the card again for the same stop never adds a second amount, however many times it is pressed.
  if (task.keepGoingRevision !== revision) {
    const more = await keepGoingOf(deps, task);
    if (more === undefined) throw agentXError("BUDGET_EXCEEDED", "This task is already at the most it may be allowed. Close it, or start a new task.", { reason: "over_limit", writes: "none" });
    const answeredAs = by.answeredAs(more.answerer);
    if (answeredAs === undefined) throw agentXError("FORBIDDEN", KEEP_GOING_NEEDS_ADMIN_WORDS, { writes: "none" });
    const at = (deps.now?.() ?? new Date()).toISOString();
    const raised = await deps.store.transact([
      {
        kind: "update", key: taskKey(taskId), ops: keepGoingOps(task, more.limitMicros, more.moreMicros, revision, at),
        condition: when.and(task.taskLimitMicros === undefined ? when.notExists("taskLimitMicros") : when.eq("taskLimitMicros", task.taskLimitMicros), when.eq(["workflow", "revision"], revision), when.notExists("closedAt")),
      },
      ...stageAudit(deps, {
        eventId: `${KEEP_GOING_AUDIT_ACTION}:${taskId}:${String(revision)}`, actor: { type: "person", id: by.personId }, action: KEEP_GOING_AUDIT_ACTION, subject: { type: "task", id: taskId },
        details: { revision, limitBeforeMicros: more.limitMicros, limitAfterMicros: more.limitMicros + more.moreMicros, addedMicros: more.moreMicros, answerer: more.answerer, answeredAs } satisfies KeepGoingAuditFacts,
      }),
      // Answered: the admins' pointer to the card goes with the answer.
      ...(more.answerer === "company_admin" ? [keepGoingAdminDone(task.companyId, taskId)] : []),
    ]);
    if (!raised.applied) throw agentXError("CHANGE_STALE", "This changed since you read it. Read the latest and try again.");
  }
  await retryBlockedStep(deps, taskId, revision, undefined, by.personId);
}

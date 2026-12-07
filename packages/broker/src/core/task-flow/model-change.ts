// A person's change to the models for ONE task (model system design 6.5): one model for one job. It is kept on the task record beside the workflow (`modelChange`) and read only by the model choice of a step of this task
// (`core/model-selection`), never sent to a worker. Who may: the task's owner, or a company admin (the same standing that may stop the task). A change that is not the person's to make, or on a task that is closed, writes nothing.
// The change is recorded in the audit trail with who made it, and the next step of the task reads it; a step that already ran is not undone (the change takes hold at the next step).
import { agentXError, change as op, TaskModelChangeInputSchema, when, type TaskModelChange } from "@agentx/contracts";
import { stagedAudit } from "../second-review/mode.js";
import { taskNotFound } from "./access.js";
import { taskKey } from "./keys.js";
import { iso } from "./support.js";
import { readTask } from "./reads.js";
import { stopStandingOf, type StopCaller } from "./stop-request.js";
import type { TaskFlowDeps } from "./deps.js";
import { toDocument, type TaskRecord } from "./records.js";

export const MODEL_CHANGE_NOT_YOURS = "Only the task's owner or a company admin can change the models for this task.";
export const MODEL_CHANGE_NOT_VALID = "That is not a change the model setting offers for a task. Choose a model for one job.";
export const MODEL_CHANGE_CLOSED = "This task is closed, so its models cannot be changed.";

/** The body of the change route: a change, or `{ clear: true }` to go back to the company's own settings. */
export function readModelChangeBody(body: unknown): { clear: true } | { change: ReturnType<typeof TaskModelChangeInputSchema.parse> } {
  if (typeof body === "object" && body !== null && !Array.isArray(body) && Object.keys(body).length === 1 && (body as { clear?: unknown }).clear === true) return { clear: true };
  const parsed = TaskModelChangeInputSchema.safeParse(body);
  if (!parsed.success) throw agentXError("CONFIG_INVALID", MODEL_CHANGE_NOT_VALID, { writes: "none" });
  return { change: parsed.data };
}

/** Sets (or clears) the change for the task. Returns the task as it is now. Throws the missing task's refusal for someone who may not read it, and fixed words for a reader who may not change it. */
export async function setTaskModelChange(deps: TaskFlowDeps, caller: StopCaller, taskId: string, body: unknown): Promise<TaskRecord> {
  const task = await readTask(deps, taskId);
  const standing = await stopStandingOf(deps, caller, task);
  if (standing === undefined || task === undefined) throw taskNotFound();
  if (standing.authority === "reader") throw agentXError("FORBIDDEN", MODEL_CHANGE_NOT_YOURS, { reason: "not_yours", writes: "none" });
  const asked = readModelChangeBody(body);
  if (task.closedAt !== undefined) throw agentXError("CONFIG_INVALID", MODEL_CHANGE_CLOSED, { writes: "none" });
  const at = iso(deps);
  const atMs = Date.parse(at);
  const made: TaskModelChange | undefined = "clear" in asked ? undefined : { ...asked.change, by: caller.principal.displayName.trim().slice(0, 200) || caller.principal.personId, at };
  // What the task's models were set to before this change (the earlier change for this task, else the company's own settings), so the audit row says from and to.
  const before = task.modelChange;
  const from = before === undefined ? "company settings" : `${before.job}: ${before.model.provider}/${before.model.modelId}`.slice(0, 200);
  const details = made === undefined ? { cleared: true, from } : { mode: made.mode, job: made.job, model: `${made.model.provider}/${made.model.modelId}`.slice(0, 200), from };
  const committed = await deps.store.transact([
    { kind: "update", key: taskKey(taskId), condition: when.and(when.eq("companyId", deps.companyId), when.notExists("closedAt")), ops: [made === undefined ? op.remove("modelChange") : op.set("modelChange", toDocument(made))] },
    ...stagedAudit({ audit: deps.audit, companyId: deps.companyId }, { action: "task.model_changed", subject: { type: "task", id: taskId.slice(0, 100) }, details }, caller.principal.personId, atMs),
  ]);
  if (!committed.applied) throw agentXError("CONFIG_INVALID", MODEL_CHANGE_CLOSED, { writes: "none" });
  return (await readTask(deps, taskId)) ?? task;
}

// A person's change to the models for ONE task (model system design 6.5): one model for one job. It is kept on the task record beside the workflow (`modelChange`) and read only by the model choice of a step of this task
// (`core/model-selection`), never sent to a worker. Who may: the task's owner, or an admin (the same standing that may stop the task). A change that is not the person's to make, or on a task that is closed, writes nothing.
// The change is recorded in the audit trail with who made it, and the next step of the task reads it; a step that already ran is not undone (the change takes hold at the next step).
import { agentModelName, agentXError, change as op, modelDisplayName, TaskModelChangeInputSchema, when, type StageId, type TaskModelChange } from "@agentx/contracts";
import { readModelSelectionPolicy } from "../model-selection/policy-store.js";
import { stagedAudit } from "../second-review/mode.js";
import { taskNotFound } from "./access.js";
import { taskKey } from "./keys.js";
import { iso } from "./support.js";
import { readTask } from "./reads.js";
import { stopStandingOf, type StopCaller } from "./stop-request.js";
import type { TaskFlowDeps } from "./deps.js";
import { toDocument, type TaskRecord } from "./records.js";

export const MODEL_CHANGE_NOT_YOURS = "Only the task's owner or an admin can change the models for this task.";
export const MODEL_CHANGE_NOT_VALID = "That is not a change the model setting offers for a task. Choose a model for one job.";
export const MODEL_CHANGE_CLOSED = "This task is closed, so its models cannot be changed.";
/** Said when the company has locked the step to a model, so a change for it would never take hold. */
export const MODEL_CHANGE_LOCKED = (model: string): string => `The company has locked this step to ${model}, so a different model cannot be chosen for it on this task.`;
export const MODEL_CHANGE_BUSY = "The models for this task were changed by someone else at the same moment. Look at the task again and try your change once more.";

/** The body of the change route: a change, or `{ clear: true }` to go back to the company's own settings. */
export function readModelChangeBody(body: unknown): { clear: true } | { change: ReturnType<typeof TaskModelChangeInputSchema.parse> } {
  if (typeof body === "object" && body !== null && !Array.isArray(body) && Object.keys(body).length === 1 && (body as { clear?: unknown }).clear === true) return { clear: true };
  const parsed = TaskModelChangeInputSchema.safeParse(body);
  if (!parsed.success) throw agentXError("CONFIG_INVALID", MODEL_CHANGE_NOT_VALID, { writes: "none" });
  return { change: parsed.data };
}

/** The step a job's model runs, for the check at the time of a change. */
const STAGE_OF_JOB = { plan: "plan", plan_check: "plan_check", build: "build", code_review: "code_review", security_review: "security_review" } as const;
/** Every step a job's model runs on: the understand and plan steps share the job "plan", so a lock on either holds the change back. */
const STAGES_OF_JOB: Readonly<Record<keyof typeof STAGE_OF_JOB, readonly StageId[]>> = { plan: ["plan", "understand"], plan_check: ["plan_check"], build: ["build"], code_review: ["code_review"], security_review: ["security_review"] };

/** Said when a model has no price from the model gateway: a call on it could not be counted against the task's limit, so it is not chosen. */
export const MODEL_CHANGE_NOT_QUOTED = (model: string): string => `${model} has no price from the model gateway, so what a call on it would cost cannot be counted against this task's limit. Choose another model.`;
/** Said when the gateway could not be asked for the model's price just now (a failed read is not "no price"): nothing is written, and trying again may work. */
export const MODEL_CHANGE_QUOTE_UNREAD = (model: string): string => `The price of ${model} could not be read from the model gateway just now, so what a call on it would cost cannot be counted against this task's limit. Try your change again in a moment.`;
/** Said when the company's model setting could not be read at the time of the change, so a lock on the step cannot be ruled out: nothing is written. */
export const MODEL_CHANGE_UNCHECKED = "The company's model settings could not be checked just now, so this change could not be made. Try your change again in a moment.";
/** Said for the security review on every task: its reviewers run on the code review's model, so a choice for it would be accepted and then never used. */
export const MODEL_CHANGE_SECURITY_SHARES_REVIEW = "The security review runs on the code review's model, so a different model cannot be chosen for it. Choose the model for the code review instead.";

/**
 * The company's lock on the step(s) of the job, read from its model setting itself (never through a choice, which can fail for other reasons and then says nothing of the lock). Unreadable: throws (the change is
 * then refused as not checked: a lock cannot be ruled out, so a change is never accepted on it; the step's own choice still gives a lock the last word). The locked model's name, or undefined when the job is not locked.
 */
async function lockedModelOf(deps: TaskFlowDeps, job: keyof typeof STAGE_OF_JOB): Promise<string | undefined> {
  let policy: Awaited<ReturnType<typeof readModelSelectionPolicy>>;
  try { policy = await readModelSelectionPolicy(deps.store, deps.companyId); } catch { throw agentXError("CONFIG_INVALID", MODEL_CHANGE_UNCHECKED, { writes: "none" }); }
  for (const stage of STAGES_OF_JOB[job]) {
    const setting = policy.stepOverrides[stage];
    if (setting?.locked === true) return setting.model === undefined ? "its own model" : modelDisplayName(agentModelName(setting.model) ?? setting.model.modelId);
  }
  return undefined;
}

/**
 * A model the company does not allow, or its sources do not offer, or the gateway has no price for, is refused when the person makes the change, not at the next step. A job whose step the company has locked (or whose lock cannot be read just now), and the security
 * review of ANY task (its reviewers run on the code review's model, so a model chosen for it would never be used), are refused too: said now, never accepted and then quietly ignored. Where the rule cannot be asked (an install with no per-step rule), nothing is refused here.
 */
async function refuseUnusable(deps: TaskFlowDeps, change: TaskModelChange): Promise<void> {
  if (change.job === "security_review") throw agentXError("CONFIG_INVALID", MODEL_CHANGE_SECURITY_SHARES_REVIEW, { writes: "none" });
  const locked = await lockedModelOf(deps, change.job);
  if (locked !== undefined) throw agentXError("CONFIG_INVALID", MODEL_CHANGE_LOCKED(locked), { writes: "none" });
  const outcome = await deps.stepModels?.choose({ stage: STAGE_OF_JOB[change.job], change });
  if (outcome !== undefined) {
    if (!outcome.ok && (outcome.code === "maker_not_allowed" || outcome.code === "model_not_offered")) throw agentXError("CONFIG_INVALID", outcome.words, { writes: "none" });
    if (outcome.ok && outcome.step.reason === "COMPANY_LOCK") throw agentXError("CONFIG_INVALID", MODEL_CHANGE_LOCKED(modelDisplayName(outcome.step.model.modelId)), { writes: "none" });
  }
  // Where the install prices calls at the gateway: a model with no quote cannot be bounded for the task's limit, so it is not chosen.
  if (deps.modelQuoted !== undefined) {
    const quote = await deps.modelQuoted(change.model).catch(() => "read_failed" as const);
    if (quote === "not_priced") throw agentXError("CONFIG_INVALID", MODEL_CHANGE_NOT_QUOTED(modelDisplayName(change.model.modelId)), { writes: "none" });
    if (quote !== "quoted") throw agentXError("CONFIG_INVALID", MODEL_CHANGE_QUOTE_UNREAD(modelDisplayName(change.model.modelId)), { writes: "none" });
  }
}

/** The most times a change is read again when another change for the task lands between the read and the write. */
const WRITE_ATTEMPTS = 3;

/**
 * One try at the write, against the task as it was read. What the task's models were set to before (the earlier change, else the company's own settings) goes in the audit row as `from`, and the write holds only
 * while that is still what the task says. False: the task changed (it was closed, or another change landed first).
 */
async function writeChange(deps: TaskFlowDeps, caller: StopCaller, task: TaskRecord, made: TaskModelChange | undefined, atMs: number): Promise<boolean> {
  const before = task.modelChange;
  const from = before === undefined ? "company settings" : `${before.job}: ${before.model.provider}/${before.model.modelId}`.slice(0, 200);
  const details = made === undefined ? { cleared: true, from } : { mode: made.mode, job: made.job, model: `${made.model.provider}/${made.model.modelId}`.slice(0, 200), from };
  const unchanged = before === undefined ? when.notExists("modelChange") : when.eq("modelChange", toDocument(before));
  const committed = await deps.store.transact([
    { kind: "update", key: taskKey(task.taskId), condition: when.and(when.eq("companyId", deps.companyId), when.notExists("closedAt"), unchanged),
      ops: [made === undefined ? op.remove("modelChange") : op.set("modelChange", toDocument(made))] },
    ...stagedAudit({ audit: deps.audit, companyId: deps.companyId }, { action: "task.model_changed", subject: { type: "task", id: task.taskId.slice(0, 100) }, details }, caller.principal.personId, atMs),
  ]);
  return committed.applied;
}

/** Sets (or clears) the change for the task. Returns the task as it is now. Throws the missing task's refusal for someone who may not read it, and fixed words for a reader who may not change it. */
export async function setTaskModelChange(deps: TaskFlowDeps, caller: StopCaller, taskId: string, body: unknown): Promise<TaskRecord> {
  let task = await readTask(deps, taskId);
  const standing = await stopStandingOf(deps, caller, task);
  if (standing === undefined || task === undefined) throw taskNotFound();
  if (standing.authority === "reader") throw agentXError("FORBIDDEN", MODEL_CHANGE_NOT_YOURS, { reason: "not_yours", writes: "none" });
  const asked = readModelChangeBody(body);
  if (task.closedAt !== undefined) throw agentXError("CONFIG_INVALID", MODEL_CHANGE_CLOSED, { writes: "none" });
  const at = iso(deps);
  const made: TaskModelChange | undefined = "clear" in asked ? undefined : { ...asked.change, by: caller.principal.displayName.trim().slice(0, 200) || caller.principal.personId, at };
  if (made !== undefined) await refuseUnusable(deps, made);
  for (let attempt = 1; attempt <= WRITE_ATTEMPTS; attempt += 1) {
    if (await writeChange(deps, caller, task, made, Date.parse(at))) return (await readTask(deps, taskId)) ?? task;
    // Not applied: the task was closed, or another change landed after this one read it. Read again; a closed task is refused, a changed one is tried against what it says now.
    const fresh = await readTask(deps, taskId);
    if (fresh === undefined || fresh.closedAt !== undefined) throw agentXError("CONFIG_INVALID", MODEL_CHANGE_CLOSED, { writes: "none" });
    task = fresh;
  }
  throw agentXError("CONFIG_INVALID", MODEL_CHANGE_BUSY, { writes: "none" });
}

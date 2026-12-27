// Task actions (owner decision 198): what the three owner moves on a task already running (send back, review findings, continue) share. Host-neutral: the laptop's routes and Cloud's both call these through
// `createTaskActions` (`task-actions.ts`), over the same `TaskFlowDeps`.
//
// What is held here, once, for every move that starts one more round of paid work on a task:
//   - who acts: the task's owner or a co-owner (`TaskAccess.ownerActing`; Code's own rule when absent). Anyone else reads "no such task". A script token is never the owner acting.
//   - the money: the task's cap (`TaskActionsOptions.roundCap`: what the task may spend and what it has) must have room, and an unreadable spend refuses (never read as nothing spent); a task waiting for more spend to be
//     approved is not sent on by a person's move; and `Admission` is asked (`task.round`) before anything is written. Admission is a gate here: a reservation it hands back is given back at once, since the machine
//     start (`machine.start`) and the model proxy hold the money of the round itself.
//   - access: the person the task runs for must still be allowed to have it run (`TaskAccess.checkStep`), and an archived project takes no new work.
import {
  AgentXError,
  WORKFLOW_BLOCK_REASONS,
  agentXError,
  errorMessageOf,
  isRunLimitBlockReason,
  readStop,
  redactText,
  spendUnreadableWords,
  stopWords,
  type Principal,
  type TransactItem,
  type WorkflowOwnerAuthority,
  type WorkflowSnapshot,
} from "@agentx/contracts";
import type { ZodType } from "zod";
import { OWNER_ROLE, taskNotFound } from "./access.js";
import { admit, releaseAdmission } from "./admission.js";
import type { TaskCaller, TaskFlowDeps } from "./deps.js";
import { KEEP_GOING_REFUSED_WORDS, pausedAtLimit, waitsForKeepGoing } from "./keep-going.js";
import { loadOwnedTask, readTask } from "./reads.js";
import type { TaskRecord, WorkspaceRecord } from "./records.js";
import { reopenFailedRePrepare } from "./re-prepare.js";
import { repairWrongRelease } from "./wrong-release-repair.js";
import { blockTaskWorkflow } from "./stage-machine.js";
import { newId } from "./support.js";

/** The `Admission` action name of one more round of work on a task a person asked for. Cloud's adapter answers it; Code's default allows it. */
export const OWNER_ROUND_ADMISSION_ACTION = "task.round";

export const CLOSED_TASK = "This task is closed. Start a new one.";
export const NEVER_STARTED_TASK = "This task never started and its workspace was released. Start a new task, and close this one.";
/** A task whose workspace could not be set up again after it was released while the task waited for you (it has its work on a pull request). */
export const REPREPARE_FAILED_TASK = "Rovara couldn't set up this task's workspace again. Try again, or close the task.";

/**
 * The workspace a person's action may start work on. One whose preparation made again failed (`re-prepare.ts`) is opened again, so the action prepares it again; a workspace that never started is refused in words that say so, and
 * one that could not be opened (it changed meanwhile) in words that say to try again.
 */
export async function requireStartableWorkspace(deps: TaskFlowDeps, workspace: WorkspaceRecord): Promise<void> {
  if (workspace.status !== "PREPARATION_FAILED" || await reopenFailedRePrepare(deps, workspace) !== undefined) return;
  throw agentXError("CONFIG_INVALID", workspace.volumeReleasedAt === undefined ? NEVER_STARTED_TASK : REPREPARE_FAILED_TASK);
}
/** What a free-form turn on a workflow task is refused with (Cloud's words): its steps are moved by its approvals, a send back or its findings. */
export const GATED_TASK_TURN_REFUSAL = "This task is waiting on its own approval steps. Use its approval buttons or the task's decision tool instead of sending more instructions.";
export const WAITING_FOR_SPEND = "This task is waiting for more spend to be approved. Sending it on cannot skip that approval.";
/** The one sentence for a task whose spend cannot be read yet: the words table's (`spendUnreadable`), the same Approve says. */
export const SPEND_UNKNOWN = spendUnreadableWords();
export const TASK_PROJECT_GONE = (project: string): string => `project \`${project}\` no longer exists, so no new work starts on this task`;
export const TASK_ARCHIVED = (project: string): string => `project \`${project}\` is archived; unarchive it to start new work`;

/** What a host tells the actions about money. Optional: an install that holds no run limit (`ROVARA_RUN_LIMIT=0`) leaves `roundCap` out, and no round is refused for money by it (Admission still is asked). */
export interface TaskActionsOptions {
  /**
   * The cap the task is held to and what it has spent, in dollars; undefined when no cap is held for it. `spentUsd` undefined means the spend cannot be told (another currency, an unreadable ledger): the round is
   * refused, never started on a guess. A function that throws refuses the round the same way.
   */
  roundCap?: (task: TaskRecord) => Promise<{ limitUsd: number; spentUsd: number | undefined } | undefined>;
}

/** The person acting as the task's owner, as the workflow engine will check them. */
export interface OwnerActing { actorId: string; authority?: WorkflowOwnerAuthority; /** Steps the move adds to its own transaction (the live access fence). */ items?: readonly TransactItem[] }

/**
 * The task, when the caller is its owner or a co-owner, and who the engine records as acting. A task the caller may not act on is "no such task" (the task flow's own answer); a caller who may act on it but is
 * not an owner of it is refused the same way, so a task's existence is not told to someone who cannot move it. Never believes an id from a body.
 */
/** How an owner move reads its task and who acts: `loadTaskAsOwner` everywhere, except the one move a company owner or admin may make on a task that is not theirs (B3 + B5-HOLDS: Continue at a paused own AI account). */
export type OwnerLoad = (deps: TaskFlowDeps, caller: TaskCaller, taskId: string) => Promise<{ task: TaskRecord; acting: OwnerActing }>;

export async function loadTaskAsOwner(deps: TaskFlowDeps, caller: TaskCaller, taskId: string): Promise<{ task: TaskRecord; acting: OwnerActing }> {
  // A task a failed preparation made again once marked ended by mistake (OP-FIX 1227) is put back before the person's move reads it.
  const task = await repairWrongRelease(deps, await loadOwnedTask(deps, caller, taskId));
  // A script token is scoped to reading and starting tasks; it is never the owner acting on one.
  if (caller.scriptToken !== undefined) throw taskNotFound();
  const identity = { taskId: task.taskId, developerId: task.developerId, project: task.project, ownerKey: task.workflow?.ownerId ?? task.ownerKey };
  const acting = deps.access.ownerActing === undefined ? defaultOwnerActing(caller.principal, identity) : await deps.access.ownerActing(caller.principal, identity);
  if (acting === undefined) throw taskNotFound();
  return { task, acting };
}

/** The refusal of a findings answer from a person who may read the task but is not on its People list as its owner or a co-owner (owner decision G1206-256). Fixed words; nothing is written. */
export const FINDINGS_ACCEPT_PEOPLE_ONLY = "Only the task's owner or a co-owner on its People list can accept these findings. Nothing was accepted.";

/**
 * Who may answer a task's blocking review findings (accept a risk, a Danger dispute; owner decision G1206-256): ONLY the people on the task, its owner or a co-owner on its People list, read live (`loadTaskAsOwner`, the
 * owner moves' one rule). A company owner or a project administrator gets nothing from that role here: they accept only when they are on the task's People list as its owner or a co-owner. A person who may read the task
 * (the owner moves' `canAct`, as the stop and answer routes ask it) but is not on it that way is refused in fixed words (`FINDINGS_ACCEPT_PEOPLE_ONLY`); anyone who may not read it keeps "no such task".
 */
export async function loadTaskAsFindingsAcceptor(deps: TaskFlowDeps, caller: TaskCaller, taskId: string): Promise<{ task: TaskRecord; acting: OwnerActing }> {
  try {
    return await loadTaskAsOwner(deps, caller, taskId);
  } catch (error) {
    if (!(error instanceof AgentXError) || error.code !== "TASK_NOT_FOUND" || caller.scriptToken !== undefined) throw error;
    // Whether they may see the task at all, asked as the other owner moves ask it (the stop and the answer routes: `canAct`); a person who may not keeps "no such task".
    const task = await readTask(deps, taskId);
    if (task === undefined || caller.principal.companyId !== deps.companyId || task.companyId !== deps.companyId || !(await deps.access.canAct(caller.principal, task))) throw error;
    throw agentXError("FORBIDDEN", FINDINGS_ACCEPT_PEOPLE_ONLY, { reason: "not_yours", writes: "none" });
  }
}

/**
 * `loadTaskAsOwner`, with the company's two live questions asked together: `canAct` and `ownerActing` are the same live proof read twice and used to run one after the other, so a read paid it twice. Each answer is used exactly as the
 * sequence used it: a throw or a no from `canAct` first, then a throw or a no from `ownerActing`, so the outcome is the same in every case; only the waiting is shorter. A deployment with no `ownerActing` (Code's own rule: no read at all) takes the plain path.
 */
export async function loadTaskAsOwnerTogether(deps: TaskFlowDeps, caller: TaskCaller, taskId: string): Promise<{ task: TaskRecord; acting: OwnerActing }> {
  if (deps.access.ownerActing === undefined || caller.scriptToken !== undefined) return loadTaskAsOwner(deps, caller, taskId);
  const task = await readTask(deps, taskId);
  if (caller.principal.companyId !== deps.companyId || task === undefined || task.companyId !== deps.companyId) throw taskNotFound();
  const identity = { taskId: task.taskId, developerId: task.developerId, project: task.project, ownerKey: task.workflow?.ownerId ?? task.ownerKey };
  // Each question starts inside its own async function, so one that throws before it returns a promise is a rejection like any other: it is settled with the other, never left to reject on its own, and the first question's error is still the one reported.
  const [mayAct, acting] = await Promise.allSettled([(async () => deps.access.canAct(caller.principal, task))(), (async () => deps.access.ownerActing?.(caller.principal, identity))()]);
  if (mayAct.status === "rejected") throw mayAct.reason;
  if (!mayAct.value) throw taskNotFound();
  if (acting.status === "rejected") throw acting.reason;
  if (acting.value === undefined) throw taskNotFound();
  return { task, acting: acting.value };
}

/** Code's rule: the owner of the install, or the person the task runs for, acts as the task's owner. */
export function defaultOwnerActing(principal: Principal, task: { developerId: string; ownerKey: string }): OwnerActing | undefined {
  return principal.roles.includes(OWNER_ROLE) || principal.personId === task.developerId ? { actorId: task.ownerKey } : undefined;
}

/** A body read against its schema; the refusal names the field, never the value (the values are the owner's words). */
export function parseBody<T>(schema: ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  throw agentXError("CONFIG_INVALID", `${issue?.path.join(".") || "body"}: ${issue?.message ?? "invalid"}`);
}

/** The owner's words as the flow keeps them: redacted of anything key-shaped and trimmed. They are the owner's own instructions, so they are otherwise kept whole. */
export const ownerWords = (text: string): string => redactText(text).trim();

/** Whether the workflow waits for more spend to be approved (a budget pause, a run limit nobody accepted, or the task's own limit waiting for "Keep going"): a person's move never skips that. */
export const waitingForSpend = (workflow: Pick<WorkflowSnapshot, "state" | "blockReason" | "stop">): boolean =>
  workflow.state === "BLOCKED" && (workflow.blockReason === WORKFLOW_BLOCK_REASONS.budgetPaused || isRunLimitBlockReason(workflow.blockReason) || pausedAtLimit(workflow));
/** What a Retry (or any other move) on a task paused at its limit is told: it is not failed, and the one thing that moves it on. */
export const PAUSED_AT_LIMIT_REFUSAL = "This task is paused at its limit, so there is nothing to retry. Choose Keep going to add more (when the company's limit for one task leaves room), or close the task.";
/** A Retry from a session on a task paused at its limit: refused in the same words as the task page, before anything is written. (`allowKeepGoing` retries the paused step itself, so the guard is at the callers, not in `retryBlockedStep`.) */
export function refuseRetryWhilePausedAtLimit(workflow: Pick<WorkflowSnapshot, "state" | "blockReason" | "stop"> | undefined): void {
  if (workflow !== undefined && pausedAtLimit(workflow)) throw agentXError("CONFIG_INVALID", PAUSED_AT_LIMIT_REFUSAL, { writes: "none" });
}
/** The refusal for a task that waits for spend: the paused-at-limit sentence, or the general one. */
export const waitingForSpendWords = (workflow: Pick<WorkflowSnapshot, "state" | "blockReason" | "stop">): string => (pausedAtLimit(workflow) ? PAUSED_AT_LIMIT_REFUSAL : WAITING_FOR_SPEND);

/**
 * The first two of those checks, on their own: a step the system starts for the person (the draft pull request after the findings were accepted) needs the project to take new work and the person to be allowed
 * to have it run, but spends no model money of its own.
 */
export async function requireMayStartWork(deps: TaskFlowDeps, task: TaskRecord): Promise<void> {
  const project = await deps.projects.latest(task.project);
  // A project that no longer exists takes no new work, like an archived one.
  if (project === undefined) throw agentXError("CONFIG_INVALID", TASK_PROJECT_GONE(task.project));
  if (project.archived === true) throw agentXError("PROJECT_ARCHIVED", TASK_ARCHIVED(task.project));
  const permitted = await deps.access.checkStep(task);
  if (!permitted.allowed) throw agentXError("FORBIDDEN", permitted.message);
}

/**
 * The checks every round of new work passes before anything is written: the project takes new work, the person the task runs for may still have it run, the task's cap has room, and `Admission` agrees.
 * Throws the refusal otherwise; nothing has been written by then.
 */
export async function admitRound(deps: TaskFlowDeps, options: TaskActionsOptions, input: { task: TaskRecord; caller: TaskCaller; requestId: string }): Promise<void> {
  const { task, caller } = input;
  await requireMayStartWork(deps, task);
  await requireRoomUnderCap(options, task);
  const admitted = await admit(deps, {
    // Each ask has a key of its own: an adapter answers one key one way for good, so a refusal under the request id would refuse every retry of it. A repeat of a move that was accepted never gets here (it is answered first).
    idempotencyKey: `${OWNER_ROUND_ADMISSION_ACTION}:${task.taskId}:${input.requestId}:${newId(deps)}`, action: OWNER_ROUND_ADMISSION_ACTION, actor: caller.principal, projectName: task.project,
    subject: { type: "task", id: task.taskId },
  });
  // Asked before the round writes anything: whatever admission refused, nothing was written.
  if ("refusal" in admitted) throw agentXError(admitted.refusal.code, errorMessageOf(admitted.refusal), { ...admitted.refusal.detail, writes: "none" });
  // A reservation nobody settles would hold the allowance until it expires: the round's own money is held by the machine start and the model proxy.
  await releaseAdmission(deps, admitted.reservationId);
}

/**
 * A spend that cannot be read yet is NOT "over the run limit" (the web and Slack would say so by that reason): it is `unavailable`, the table's own words, and the read may have settled a run (it books), so `writes` is `maybe`.
 */
const spendUnreadable = () => agentXError("BUDGET_EXCEEDED", SPEND_UNKNOWN, { reason: "unavailable", writes: "maybe" });

/**
 * A person's Retry of a BLOCKED step of a task that has spent its limit, where the block names no limit (an unreported run's spend was booked up to the limit AFTER the step ended, so nothing could name the limit then; beta 2026-12-15: a review
 * that never reached a model read "The review step failed" at "$10.00 spent of $10.00", and Retry reviews was refused in words that told the owner to start a new task). The block is recorded as the task's own limit stop now, so the page,
 * Slack and Linear say which limit it is and offer "Keep going?" in place of a Retry the limit would refuse again. Answers whether it was recorded; any other refusal, and a task not blocked, is left as it was.
 */
export async function pauseAtSpentLimit(deps: TaskFlowDeps, options: Pick<TaskActionsOptions, "roundCap">, task: TaskRecord, refusal: unknown): Promise<boolean> {
  const workflow = task.workflow;
  if (!(refusal instanceof AgentXError) || refusal.code !== "BUDGET_EXCEEDED" || workflow === undefined || workflow.state !== "BLOCKED" || pausedAtLimit(workflow) || waitingForSpend(workflow)) return false;
  const cap = await options.roundCap?.(task).catch(() => undefined);
  const spent = cap?.spentUsd === undefined ? undefined : Math.round(cap.spentUsd * 1_000_000), limit = cap === undefined ? undefined : Math.round(cap.limitUsd * 1_000_000);
  if (spent === undefined || limit === undefined || !Number.isSafeInteger(spent) || !Number.isSafeInteger(limit) || spent < limit) return false;
  const stop = readStop({ limit: "keep_going", spentMicros: spent, limitMicros: limit });
  if (stop === undefined) return false;
  await blockTaskWorkflow(deps, task.taskId, workflow.revision, stopWords(stop), stop);
  return true;
}

/** The task's cap must have room: a task that has spent it (or whose spend cannot be told) is refused before a machine is woken. */
export async function requireRoomUnderCap(options: Pick<TaskActionsOptions, "roundCap">, task: TaskRecord): Promise<void> {
  if (options.roundCap === undefined) return;
  let cap: Awaited<ReturnType<NonNullable<TaskActionsOptions["roundCap"]>>>;
  try {
    cap = await options.roundCap(task);
  } catch {
    throw spendUnreadable();
  }
  if (cap === undefined) return;
  if (cap.spentUsd === undefined || !Number.isFinite(cap.spentUsd) || !Number.isFinite(cap.limitUsd)) throw spendUnreadable();
  if (cap.spentUsd >= cap.limitUsd) {
    // A task that waits on the "Keep going?" card: it, not a new task, is how more is allowed.
    const words = waitsForKeepGoing(task) ? KEEP_GOING_REFUSED_WORDS : "This task has used its run limit, so Rovara will not start more work on it. Start a new task.";
    throw agentXError("BUDGET_EXCEEDED", words, { reason: "over_limit", writes: "none" });
  }
}

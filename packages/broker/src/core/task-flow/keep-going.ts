// "Keep going" (owner decision 2026-12-06, "task ceiling"): a task that reaches its limit is never a dead end, it is a question to the right person. The limit is the task ceiling (project setting, company default or the bootstrap), raised
// by an approved plan to twice its up-to figure (`task-limit.ts`); when a run stops at it, the step is blocked with a typed stop (`keep_going`) whose words name the decision "Keep going?". Approving it adds half the task's ceiling, at
// least $5, to the one limit (`taskLimitMicros`) and runs the stopped step again (`keep-going-more.ts`); closing the card ends the task. The task's owner may answer up to the company's per-task maximum and nobody goes past it (owner decision D4,
// 2026-12-07, final: no admin path). The decision card that carries the question is `core-host/keep-going-card.ts`. This is the one question path for every money stop of a task: it replaces the planning allowance (a separate limit
// with its own card and its own adds) and is shaped so the Ask card can take it over: a stop, the amounts, who answers, and the facts one answer leaves in the audit trail.
import { MAX_RUN_LIMIT_USD, change, keepGoingMoreUsd, legacyWorkflowStopOf, readStop, workflowStopOf, type KeepGoingAnswerer, type Stop, type UpdateOp as ChangeOp, type WorkflowSnapshot } from "@agentx/contracts";
import type { TaskFlowDeps } from "./deps.js";
import type { TaskRecord } from "./records.js";

/** The stops a task's own limit makes (the task's cap, or its project's setting when that is what bound): the ones a person can answer by adding to the limit. */
const OWN_LIMIT_STOPS: ReadonlySet<string> = new Set(["task", "project_task"]);

export interface KeepGoing {
  /** What answering "Keep going" adds to the task's limit, in micro-dollars. */
  moreMicros: number;
  /** The limit the task is held to now. */
  limitMicros: number;
  /** Who answers: the task's owner (the only answerer; nobody goes past the company's per-task maximum). */
  answerer: KeepGoingAnswerer;
  /** The most a task's limit may be under the company's budget and the install's safety net, in micro-dollars; undefined when no maximum is known. */
  companyMaxMicros?: number;
}

/** The limit the task is held to now in micro-dollars: the cap the install reads (the stored limit, or the ceiling while it has none), else the stored limit; undefined when neither is known. */
async function limitMicrosOf(flow: Pick<TaskFlowDeps, "taskCapUsd">, task: TaskRecord): Promise<number | undefined> {
  const cap = await flow.taskCapUsd?.(task).catch(() => undefined);
  const micros = cap !== undefined && Number.isFinite(cap) && cap >= 0 ? Math.round(cap * 1_000_000) : task.taskLimitMicros;
  return micros !== undefined && Number.isSafeInteger(micros) && micros > 0 ? micros : undefined;
}

/**
 * A task with no limit stored on it (it started before the one ceiling) is held to the live ceiling, which what it has spent may already be past: its first answer adds what lifts the limit over that spend by one step (so the card does
 * not creep up a step at a time, each answer refused again at once). The amount that does it, or 0 when the task has a limit of its own, or its spend cannot be read (the ordinary step then stands).
 */
async function coveringSpend(flow: Pick<TaskFlowDeps, "taskSpendUsd">, task: TaskRecord, limitMicros: number, stepMicros: number): Promise<number> {
  if (task.taskLimitMicros !== undefined) return 0;
  const spentUsd = await flow.taskSpendUsd?.(task.taskId).catch(() => undefined);
  if (spentUsd === undefined || !Number.isFinite(spentUsd) || spentUsd < 0) return 0;
  return Math.max(0, Math.ceil(spentUsd * 1_000_000) + stepMicros - limitMicros);
}

/**
 * What one answer to "Keep going" adds and who must give it. Undefined when the task's limit is not known, or the most a limit may be (the install's safety net, the hard maximum) leaves no room: that limit is the task's real cap and
 * no card can raise it. An unreadable maximum leaves the hard maximum alone; the spend checks still hold the task to its real cap.
 */
export async function keepGoingOf(flow: Pick<TaskFlowDeps, "taskMaximumUsd" | "taskCapUsd" | "taskSpendUsd">, task: TaskRecord): Promise<KeepGoing | undefined> {
  const limitMicros = await limitMicrosOf(flow, task);
  if (limitMicros === undefined) return undefined;
  const added = task.keepGoingAddedMicros ?? 0;
  const maximumUsd = await flow.taskMaximumUsd?.(task).catch(() => undefined);
  const maximum = maximumUsd !== undefined && Number.isFinite(maximumUsd) && maximumUsd >= 0 ? Math.round(maximumUsd * 1_000_000) : Infinity;
  const room = Math.floor(Math.min(MAX_RUN_LIMIT_USD * 1_000_000, maximum) - limitMicros);
  const wanted = Math.round(keepGoingMoreUsd((limitMicros - added) / 1_000_000) * 1_000_000);
  const moreMicros = Math.min(Math.max(wanted, await coveringSpend(flow, task, limitMicros, wanted)), room);
  if (!Number.isSafeInteger(moreMicros) || moreMicros <= 0) return undefined;
  return {
    moreMicros, limitMicros, ...(Number.isFinite(maximum) ? { companyMaxMicros: maximum } : {}),
    answerer: "task_owner",
  };
}

/**
 * The stop a run that hit the task's limit ends with: the `keep_going` stop, whose words name the card, with the task's own figures (what it spent, the limit). Undefined (the stop stays as it was) for any other limit (the month's, a
 * person's, the day's); a task whose limit no card can raise keeps its own limit stop (still a pause: the card says there is no room).
 */
export async function keepGoingStopOf(flow: Pick<TaskFlowDeps, "taskMaximumUsd" | "taskCapUsd" | "taskSpendUsd">, task: TaskRecord, stop: Stop | undefined): Promise<Stop | undefined> {
  if (stop === undefined || !OWN_LIMIT_STOPS.has(stop.limit)) return undefined;
  // No room under the company's per-task maximum (D4: nobody goes past it): the stop stays the task's own limit stop ("Close it, or start a new task."), still a pause, and the card says so and offers only Close.
  if ((await keepGoingOf(flow, task)) === undefined) return readStop(stop);
  return readStop({ limit: "keep_going", ...(stop.overMicros === undefined ? {} : { overMicros: stop.overMicros }), ...(stop.spentMicros === undefined || stop.limitMicros === undefined ? {} : { spentMicros: stop.spentMicros, limitMicros: stop.limitMicros }) });
}

/**
 * Whether the task waits on the card now: open, blocked, and blocked by the keep-going stop's own words, or by one of the older stops the same card answers (the planning stop, and the task's own limit stops `task` and `project_task` a
 * task was blocked with before the one ceiling: a task stopped by them is still answered here, never left without a way on). Whether there is room to add is `keepGoingOf`'s answer: a task at the install's safety net has no card.
 */
export const waitsForKeepGoing = (task: Pick<TaskRecord, "closedAt" | "workflow">): boolean => task.closedAt === undefined && task.workflow !== undefined && pausedAtLimit(task.workflow);

/** Whether a BLOCKED workflow is held at the task's own limit (a stop the card "Keep going?" answers): paused, not failed. The workflow alone says it; no task record is read. */
export const pausedAtLimit = (workflow: Pick<WorkflowSnapshot, "state" | "blockReason" | "stop">): boolean => {
  if (workflow.state !== "BLOCKED") return false;
  const limit = (workflowStopOf(workflow) ?? legacyWorkflowStopOf(workflow))?.limit;
  return limit === "keep_going" || limit === "planning" || (limit !== undefined && OWN_LIMIT_STOPS.has(limit));
};

/** What a run that is refused for room is told when the task waits on the card: the card, never "start a new task". */
export const KEEP_GOING_REFUSED_WORDS = "This task reached its limit. If the decision \"Keep going?\" is waiting, open it to add more; otherwise close the task.";

/** The write that adds one answer's amount to the task's limit and keeps the sum added, so the ceiling (the limit without the additions) is never lost. The plan's shown figures follow the limit, as they do where an approval writes it. */
export const keepGoingOps = (task: TaskRecord, limitMicros: number, moreMicros: number, revision: number, at: string): ChangeOp[] => {
  const limit = limitMicros + moreMicros;
  const estimate = (task as unknown as Record<string, unknown>)["runEstimate"] as Record<string, unknown> | undefined;
  return [
    change.set("taskLimitMicros", limit), change.set("keepGoingAddedMicros", (task.keepGoingAddedMicros ?? 0) + moreMicros),
    change.set("keepGoingRevision", revision), ...(estimate === undefined ? [] : [change.set("runEstimate", { ...estimate, runLimitUsd: limit / 1_000_000, stopAtUsd: limit / 1_000_000 })]), change.set("updatedAt", at),
  ];
};

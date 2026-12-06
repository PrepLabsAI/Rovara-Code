// "Keep going" (owner decision 2026-12-06, "task ceiling"): a task that reaches its limit is never a dead end, it is a question to the right person. The limit is the task ceiling (project setting, company default or the bootstrap), raised
// by an approved plan to twice its up-to figure (`task-limit.ts`); when a run stops at it, the step is blocked with a typed stop (`keep_going`) whose words name the decision "Keep going?". Approving it adds half the task's ceiling, at
// least $5, to the one limit (`taskLimitMicros`) and runs the stopped step again (`keep-going-more.ts`); closing the card ends the task. The task's owner may answer until the limit would pass twice the ceiling; beyond that only a company
// owner or admin may (`keepGoingAnswerer`). The decision card that carries the question is `core-host/keep-going-card.ts`. This is the one question path for every money stop of a task: it replaces the planning allowance (a separate limit
// with its own card and its own adds) and is shaped so the Ask card can take it over: a stop, the amounts, who answers, and the facts one answer leaves in the audit trail.
import { MAX_RUN_LIMIT_USD, change, keepGoingAnswerer, keepGoingMoreUsd, readStop, workflowStopOf, type KeepGoingAnswerer, type Stop, type UpdateOp as ChangeOp } from "@agentx/contracts";
import type { TaskFlowDeps } from "./deps.js";
import type { TaskRecord } from "./records.js";

/** The stops a task's own limit makes (the task's cap, or its project's setting when that is what bound): the ones a person can answer by adding to the limit. */
const OWN_LIMIT_STOPS: ReadonlySet<string> = new Set(["task", "project_task"]);

export interface KeepGoing {
  /** What answering "Keep going" adds to the task's limit, in micro-dollars. */
  moreMicros: number;
  /** The limit the task is held to now. */
  limitMicros: number;
  /** Who has to answer: the task's owner, or (past twice the ceiling) a company owner or admin. */
  answerer: KeepGoingAnswerer;
}

/** The limit the task is held to now in micro-dollars: the cap the install reads (the stored limit, or the ceiling while it has none), else the stored limit; undefined when neither is known. */
async function limitMicrosOf(flow: Pick<TaskFlowDeps, "taskCapUsd">, task: TaskRecord): Promise<number | undefined> {
  const cap = await flow.taskCapUsd?.(task).catch(() => undefined);
  const micros = cap !== undefined && Number.isFinite(cap) && cap >= 0 ? Math.round(cap * 1_000_000) : task.taskLimitMicros;
  return micros !== undefined && Number.isSafeInteger(micros) && micros > 0 ? micros : undefined;
}

/**
 * What one answer to "Keep going" adds and who must give it. Undefined when the task's limit is not known, or the most a limit may be (the install's safety net, the hard maximum) leaves no room: that limit is the task's real cap and
 * no card can raise it. An unreadable maximum leaves the hard maximum alone; the spend checks still hold the task to its real cap.
 */
export async function keepGoingOf(flow: Pick<TaskFlowDeps, "taskMaximumUsd" | "taskCapUsd">, task: TaskRecord): Promise<KeepGoing | undefined> {
  const limitMicros = await limitMicrosOf(flow, task);
  if (limitMicros === undefined) return undefined;
  const added = task.keepGoingAddedMicros ?? 0;
  const maximumUsd = await flow.taskMaximumUsd?.(task).catch(() => undefined);
  const maximum = maximumUsd !== undefined && Number.isFinite(maximumUsd) && maximumUsd >= 0 ? Math.round(maximumUsd * 1_000_000) : Infinity;
  const room = Math.floor(Math.min(MAX_RUN_LIMIT_USD * 1_000_000, maximum) - limitMicros);
  const wanted = Math.round(keepGoingMoreUsd((limitMicros - added) / 1_000_000) * 1_000_000);
  const moreMicros = Math.min(wanted, room);
  if (!Number.isSafeInteger(moreMicros) || moreMicros <= 0) return undefined;
  return { moreMicros, limitMicros, answerer: keepGoingAnswerer({ limitUsd: limitMicros / 1_000_000, addedUsd: added / 1_000_000, moreUsd: moreMicros / 1_000_000 }) };
}

/**
 * The stop a run that hit the task's limit ends with: the `keep_going` stop, whose words name the card, with the task's own figures (what it spent, the limit). Undefined (the stop stays as it was) for any other limit (the month's, a
 * person's, the day's) or a task whose limit no card can raise.
 */
export async function keepGoingStopOf(flow: Pick<TaskFlowDeps, "taskMaximumUsd" | "taskCapUsd">, task: TaskRecord, stop: Stop | undefined): Promise<Stop | undefined> {
  if (stop === undefined || !OWN_LIMIT_STOPS.has(stop.limit) || (await keepGoingOf(flow, task)) === undefined) return undefined;
  return readStop({ limit: "keep_going", ...(stop.overMicros === undefined ? {} : { overMicros: stop.overMicros }), ...(stop.spentMicros === undefined || stop.limitMicros === undefined ? {} : { spentMicros: stop.spentMicros, limitMicros: stop.limitMicros }) });
}

/** Whether the task waits on the card now: open, blocked, and blocked by the keep-going stop's own words (or, for a task stopped before the one ceiling, the planning stop's: the same card answers it). */
export const waitsForKeepGoing = (task: Pick<TaskRecord, "closedAt" | "workflow">): boolean => {
  if (task.closedAt !== undefined || task.workflow === undefined || task.workflow.state !== "BLOCKED") return false;
  const limit = workflowStopOf(task.workflow)?.limit;
  return limit === "keep_going" || limit === "planning";
};

/** What a run that is refused for room is told when the task waits on the card: the card, never "start a new task". */
export const KEEP_GOING_REFUSED_WORDS = "This task reached its limit. Open the decision \"Keep going?\" to add more, or close the task.";

/** The write that adds one answer's amount to the task's limit and keeps the sum added, so the ceiling (the limit without the additions) is never lost. */
export const keepGoingOps = (task: TaskRecord, limitMicros: number, moreMicros: number, revision: number, at: string): ChangeOp[] => [
  change.set("taskLimitMicros", limitMicros + moreMicros), change.set("keepGoingAddedMicros", (task.keepGoingAddedMicros ?? 0) + moreMicros),
  change.set("keepGoingRevision", revision), change.set("updatedAt", at),
];

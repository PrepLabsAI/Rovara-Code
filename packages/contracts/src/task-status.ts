// UX2 slice 2 item 1: ONE status model. Every surface that says where a task or session stands (the task page header and pipeline strip, Home, Live, the sidebar, Slack, the MCP tools and
// the CLI) reads this one contract: a state, its one human word, a reason sentence where the state needs one, and the next step. No surface shows a raw code (STARTING, task_failed, CLOSED).
import { z } from "zod";
import { TASK_STATUS_NEXT_MAX, TASK_STATUS_REASON_MAX, taskStatusText } from "@preplabsai/rovara-code-api";
import { OUTCOME_LABEL, STATUS_LABEL, STATUS_LINES, TASK_STATUS_STATES, TASK_STATUS_WORDS, type TaskStatusState } from "./task-words.js";

// The words, the one line that says a status and the tolerant reader are the Code API package's (`@preplabsai/rovara-code-api`, `task-status.ts`): a client builds against the package, and Code says the status with the same functions, so there is one
// implementation. `tests/contract/code-api-standing.test.ts` proves the package's states and words equal `TASK_STATUS_STATES` and `TASK_STATUS_WORDS` here. The old names stay for the callers.
export { TASK_STATUS_NEXT_MAX, TASK_STATUS_REASON_MAX, TaskStatusReaderSchema, taskStatusNext, taskStatusText } from "@preplabsai/rovara-code-api";

/**
 * JOURNEY-CODE (J14): the older status line said in the ONE status vocabulary (`STATUS_LABEL`: Working, Needs you, Waiting on someone, Done, Stopped, Queued), for the surfaces that only hold the person-free status: DM, email and the inbox.
 * A ready pull request said "Ready to merge" there while Slack said "Needs you"; a step said "Planning" where the web said "Working". Now the first words are the same on every surface, and the step or the reason follows after a colon.
 */
export function taskStatusInViewWords(status: { state: string; reason?: string | undefined }): string {
  const word = (TASK_STATUS_WORDS as Record<string, string>)[status.state];
  if (word === undefined) return "Status unavailable";
  const lower = (text: string): string => `${text.charAt(0).toLowerCase()}${text.slice(1)}`;
  switch (status.state as TaskStatusState) {
    case "needs_you": case "failed": case "queued": return taskStatusText(status);
    case "understanding": case "planning": case "reviewing_design": case "building": case "checking": return `${STATUS_LABEL.working}: ${lower(word)}`;
    case "ready_to_merge": return `${STATUS_LABEL.needs_you}: ready to merge`;
    // The task page shows this as the owner's gate (Raise the limit and continue), so the line says Needs you, never Stopped.
    case "paused_budget": return `${STATUS_LABEL.needs_you}: it reached its spending limit`;
    case "finished_run": return `${STATUS_LABEL.stopped}: it finished its run`;
    case "merged": return `${STATUS_LABEL.done} · ${OUTCOME_LABEL.merged}`;
    case "closed": return `${STATUS_LABEL.done} · ${OUTCOME_LABEL.closed}`;
  }
}

/** The states that are over: nothing more happens on the task. */
export const TASK_STATUS_ENDED: readonly TaskStatusState[] = ["merged", "closed"];

const line = (max: number) => z.string().min(1).refine((value) => [...value].length <= max, `must be at most ${String(max)} characters`)
  .refine((value) => !/[\p{Cc}\p{Cf}]/u.test(value), "must not contain control characters");

/**
 * Where a task stands, as every surface says it. `reason` is a whole sentence (no codes) for `needs_you` and `failed`, and may say more for others; `next` is what happens next or what to do,
 * written for the task's owner; `nextOthers`, when present, is the same for anyone else reading (a teammate is not the one who approves). Fixed words from the broker, never task content.
 */
export const TaskStatusSchema = z.object({
  state: z.enum(TASK_STATUS_STATES),
  reason: line(TASK_STATUS_REASON_MAX).optional(),
  next: line(TASK_STATUS_NEXT_MAX).optional(),
  nextOthers: line(TASK_STATUS_NEXT_MAX).optional(),
  /** Set on a Closed that a run's own end made (a cancelled or failed run of an open task): the session can still be retried. Absent on a task its owner closed and on a merge. */
  retryable: z.literal(true).optional(),
}).strict();
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

/** What a failed run's category says to a person: a cause sentence, never the code. */
export const FAILURE_CAUSE_WORDS: Record<string, string> = {
  setup_failed: "the workspace could not be set up",
  worker_unavailable: "no worker was free to run it",
  task_failed: "the run stopped with an error",
  timed_out: "the run took too long and was stopped",
  interrupted: "the run was interrupted",
  publication_failed: "the pull request could not be opened",
  budget_exhausted: "it ran out of budget",
};
export const failureCause = (category: string | undefined): string => (category === undefined ? undefined : FAILURE_CAUSE_WORDS[category]) ?? FAILURE_CAUSE_WORDS["task_failed"]!;

/**
 * The status of a session from its plain session status, for a session whose summary was written before the status model (and for a chain or a Mac session, which have no task stage).
 * Every session status maps to one state; nothing reads as a raw code.
 */
export function taskStatusFromSession(summary: { status: string; lastRunFailed?: true | undefined; step?: string | undefined }, closed = false): TaskStatus {
  if (closed) return { state: "closed" };
  switch (summary.status) {
    case "starting": return { state: "understanding" };
    case "running": return { state: "building" };
    case "needs_person": return { state: "needs_you", reason: "a person needs to decide what happens next" };
    case "paused": return { state: "paused_budget", reason: "it reached its spending limit" };
    case "waiting": return summary.lastRunFailed === true ? { state: "failed", reason: "the last run stopped with an error", next: "Retry it, or close the task." } : { state: "finished_run", next: "Send more work, or close the task." };
    // A stop a person made: the legacy status has no "stopped" state, so it says the run finished and waits (`finished_run`), agreeing with the Stopped pill of the standing (F2-B). Not "Needs you": the person who pressed Stop is not asked.
    case "stopped": return { state: "finished_run", ...STATUS_LINES.stoppedByPerson };
    case "succeeded": return { state: "closed" };
    case "failed": return { state: "failed", reason: "the run stopped with an error" };
    case "cancelled": return { state: "closed" };
    default: return { state: "needs_you", reason: "its status could not be read" };
  }
}

/** The status a session shows: its summary's own (`display`) when it has one, else what its plain status says. */
export function sessionTaskStatus(summary: { status: string; lastRunFailed?: true | undefined; step?: string | undefined; display?: unknown }): TaskStatus {
  const parsed = TaskStatusSchema.safeParse(summary.display);
  return parsed.success ? parsed.data : taskStatusFromSession(summary);
}

/** Whether a status asks a person to act now (the one "needs you" list holds it). */
export const statusNeedsSomeone = (status: { state: string }): boolean => status.state === "needs_you" || status.state === "paused_budget" || status.state === "ready_to_merge" || status.state === "failed";

/** Who may raise the limit a budget pause reached, by the pause's scope kind: said to the person whose work waits (MoneyBanners, Home, notifications). Fixed words. */
const BUDGET_RAISERS: Record<string, string> = {
  task: "a project maintainer or an org admin", max_per_run: "a project maintainer or an org admin", planning: "a project maintainer or an org admin", keep_going: "the task's owner or a co-owner", test: "a project maintainer or an org admin",
  project: "a project maintainer or an org admin", agent: "the agent's owner or an org admin", chain: "the chain's owner or an org admin", org: "an org admin", member: "an org admin", testing: "an org admin",
};
export const budgetRaisers = (scopeKind: string | undefined): string => (scopeKind === undefined ? undefined : BUDGET_RAISERS[scopeKind]) ?? "an org admin";

/** What a budget pause's limit is called, by its scope kind (never the raw kind). */
const BUDGET_SCOPE_NAMES: Record<string, string> = {
  task: "this task's run limit", max_per_run: "the per-run limit", planning: "the planning limit", keep_going: "this task's limit", test: "the test run's cap", project: "the project's budget", agent: "the agent's budget",
  chain: "the chain's budget", org: "the organization's monthly budget", member: "your monthly limit", testing: "your testing budget",
};
export const budgetScopeName = (scopeKind: string | undefined): string => (scopeKind === undefined ? undefined : BUDGET_SCOPE_NAMES[scopeKind]) ?? "a spending limit";

/** The next step of a budget pause for the person reading: they may raise it themselves, or who can (and whether Rovara has asked them: a budget request is open). */
export const budgetPauseNext = (scopeKind: string | undefined, mayDecide: boolean, asked: boolean): string => (mayDecide
  ? "You can raise the limit: open the budget request and decide."
  : asked ? `Rovara asked ${budgetRaisers(scopeKind)} to raise the limit; the work goes on once they do.` : `Only ${budgetRaisers(scopeKind)} can raise the limit; the work goes on once they do.`);

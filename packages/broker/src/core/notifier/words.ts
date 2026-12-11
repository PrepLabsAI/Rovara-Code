// ONE-PLAN 1210 (PLAN.md 5.3, 5.4, 5.6 and Appendix C.7): the words every surface says about a task, in ONE place. The status word, the "done" outcome word, the stage names, and the plain sentence for each
// typed stop code (the contracts' words table: a cause and the one thing a person can do). Slack, Linear, the web notice and the pull request render these; none of them words a status or a stop on its own (P1, P3).
//
// There is ONE stop table, the contracts' (`STOP_TABLE`): it has a row for every code of the closed list (`STOP_CODES`), so a typed stop always has a cause and an action even when no task view exists yet (a stop raised
// before the task started: the ack path). This file only reads it.
import { stopOf, type StopCode, type StopFixer, type StopParams, type TaskView, type TaskViewAction, type TaskViewOutcome, type TaskViewStage, type TaskViewStatus, type TypedStop } from "@agentx/contracts";

/** The six status words (section 5.3), one table. */
export const STATUS_LABEL: Readonly<Record<TaskViewStatus, string>> = {
  queued: "Queued", working: "Working", needs_you: "Needs you", waiting: "Waiting on someone", done: "Done", stopped: "Stopped",
};
export const OUTCOME_LABEL: Readonly<Record<TaskViewOutcome, string>> = { merged: "Merged", answered: "Answered", closed: "Closed" };

/** The status word a reader sees: "Done · Merged" for a task that ended, else the plain word. The same on every surface. */
export function statusWordOf(view: Pick<TaskView, "status" | "outcome">): string {
  return view.status === "done" && view.outcome !== undefined ? `${STATUS_LABEL.done} · ${OUTCOME_LABEL[view.outcome]}` : STATUS_LABEL[view.status];
}

/** The four steps a task moves through before it is done, in order. */
export const STAGE_ORDER = ["plan", "build", "proof", "pull_request"] as const satisfies readonly TaskViewStage[];
export const STAGE_LABEL: Readonly<Record<TaskViewStage, string>> = { plan: "Plan", build: "Build", proof: "Proof", pull_request: "Pull request", done: "Done" };
/** What Linear's `action` activity calls the step (present tense, for the session's feed). */
export const STAGE_ACTION_LABEL: Readonly<Record<TaskViewStage, string>> = { plan: "Planning", build: "Building", proof: "Checking", pull_request: "Opening a pull request", done: "Finishing" };

export interface StopWords { cause: string; action: { id: string; label: string }; fixer: StopFixer }

/**
 * The cause, the fixer and the one action of a typed stop code: the contracts' words table (`STOP_TABLE`, through `stopOf`), the same row the task page reads. This file holds no stop wording of its own, so Slack, Linear and the web
 * cannot say different things about one stop. `params` fill a name in (a secret, a host); a missing one reads as a generic word, never a gap.
 */
export function stopWordsOf(code: StopCode, params: StopParams = {}): StopWords {
  const stop = stopOf(code, params);
  return { cause: stop.cause, action: { id: stop.action.id, label: stop.action.label }, fixer: stop.fixer };
}

const https = (url: string | undefined): string | undefined => (url !== undefined && /^https:\/\/[^\s<>|]{1,2000}$/u.test(url) ? url : undefined);

/**
 * What a chat says about an action it cannot press as a button. An action nobody here can take is its row's own words ("Waiting on an admin."), or, for one this reader may not press, the label and why. An action a person can take
 * is a link to the task page (`slack`: `<url|label>`, `plain`: `label: url`), and with no page address the words say where to go. Slack, Linear and the pull request all say an action through this one function.
 */
export function actionWords(action: Pick<TaskViewAction, "id" | "label" | "allowed" | "whyNot">, options: { linkUrl?: string | undefined; format?: "slack" | "plain" } = {}): string {
  const url = https(options.linkUrl);
  if (!action.allowed) {
    if (!action.id.startsWith("waiting.")) return `${action.label}: ${action.whyNot ?? "you can't do this one."}`;
    // Nobody here can act: whose move it is, and the task link so the person can follow it.
    return url === undefined ? `${action.label}.` : options.format === "slack" ? `${action.label}. <${url}|Open the task>` : `${action.label}. Open the task: ${url}`;
  }
  if (url === undefined) return `To ${action.label.toLowerCase()}, open the task in Rovara.`;
  return options.format === "slack" ? `<${url}|${action.label}>` : `${action.label}: ${url}`;
}

/** The incident reference of a stop as its own words, or nothing when the cause already names it (the last-resort stop's cause says "(ref INC-...)", so the reference is not printed a second time). */
export function stopRefWords(stop: Pick<TypedStop, "cause" | "incidentRef">): string | undefined {
  return stop.incidentRef === undefined || stop.cause.includes(stop.incidentRef) ? undefined : `Reference: ${stop.incidentRef}`;
}

/** The label of the link a stop sends a person to: "Link your account" for a person Rovara does not know yet (the link is the account link, not a task page), "Open the task" for a move nobody here can take, else the action's own label. */
export function stopLinkLabel(stop: Pick<TypedStop, "action"> & { code?: StopCode | undefined }): string {
  return stop.code === "ACCOUNT_NOT_LINKED" ? "Link your account" : stop.action.allowed ? stop.action.label : "Open the task";
}

/**
 * A stop as one chat sentence: "Stopped: <cause> <action words>" and the incident ref for the catch-all (once). The cause and the action are the typed stop's own (the words table), on every surface. A person Rovara does not
 * know yet (`ACCOUNT_NOT_LINKED`) is asked to link their account, with the link labelled so: never "Waiting on the person who asked" and never "Open the task" (the address is the account link).
 */
export function stopSentence(stop: Pick<TypedStop, "cause" | "action" | "incidentRef"> & { code?: StopCode | undefined }, options: { linkUrl?: string | undefined; format?: "slack" | "plain" } = {}): string {
  const ref = stopRefWords(stop);
  const refText = ref === undefined ? "" : ` ${ref}.`;
  if (stop.code === "ACCOUNT_NOT_LINKED") {
    const url = https(options.linkUrl);
    const label = stopLinkLabel(stop);
    return `${STATUS_LABEL.stopped}: ${stop.cause}${url === undefined ? "" : options.format === "slack" ? ` <${url}|${label}>` : ` ${label}: ${url}`}${refText}`;
  }
  return `${STATUS_LABEL.stopped}: ${stop.cause} ${actionWords(stop.action, options)}${refText}`;
}

/** The one sentence a person is told when they are not linked: never a promise to start later (nothing is held). */
export const NOT_LINKED_SENTENCE = "I don't know you in Rovara yet, so I haven't started. Link your account, then mention me again.";
/** What is said when the link has already been sent and is still good (a second mention must never meet silence). */
export const NOT_LINKED_REMINDER = "I don't know you in Rovara yet, so I haven't started. Use the link I sent you a moment ago, then mention me again.";

/** What a ticket is told when a task it started from stopped for a reason that has no typed stop and no spending limit (a block that waits for a person): the status word and one plain sentence, never the block's own words (they may name a check or a file). */
export const NEEDS_YOU_SENTENCE = `${STATUS_LABEL.needs_you}: Rovara can't go on with this task until someone looks at it.`;
/** The one line a ticket is told when a stopped task goes on again. */
export const RESUMED_SENTENCE = "Rovara is working on this again.";

// ONE-PLAN 1210 (PLAN.md 5.3, 5.4, 5.6 and Appendix C.7): the words every surface says about a task, in ONE place. The status word, the "done" outcome word, the stage names, and the plain sentence for each
// typed stop code (a cause and the one thing a person can do). Slack, Linear, the web notice and the pull request render these; none of them words a status or a stop on its own (P1, P3).
//
// The stop table is complete for the closed code list (`STOP_CODES`): a code a later release adds reads as `PLATFORM_ERROR` in the tolerant reader, and this table has a row for every code it knows, so a typed stop
// always has a cause and an action even when no task view exists yet (a stop raised before the task started: the ack path).
import type { StopCode, StopFixer, StopParams, TaskView, TaskViewOutcome, TaskViewStage, TaskViewStatus } from "@agentx/contracts";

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

const w = (cause: string, id: string, label: string, fixer: StopFixer): StopWords => ({ cause, action: { id, label }, fixer });
const str = (params: StopParams, name: string): string | undefined => {
  const value = params[name];
  return typeof value === "string" && value.trim() !== "" ? value.trim().slice(0, 80) : undefined;
};
const named = (params: StopParams, name: string, fallback: string): string => str(params, name) ?? fallback;

/** The plain cause, the fixer and the one action for each typed stop (Appendix A.2). `params` fill a name in (a secret, a host); a missing one reads as a generic word, never a gap. */
export function stopWordsOf(code: StopCode, params: StopParams = {}): StopWords {
  switch (code) {
    case "SECRET_MISSING": return w(`The install needs ${named(params, "secret", "a secret")} and it is not set.`, "secret.add", "Add it", "requester");
    case "SERVICE_MISSING": return w(`The project needs ${named(params, "service", "a service")} and none is set up.`, "service.add", "Add it", "requester");
    case "INSTALL_FAILED": return w("Installing the project's dependencies failed.", "setup.fix", "Fix setup", "requester");
    case "REPO_ACCESS_LOST": return w("Rovara lost access to the repository on GitHub.", "github.reconnect", "Reconnect GitHub", "admin");
    case "NETWORK_BLOCKED": return w(`The task could not reach ${named(params, "host", "a host")} because the network blocks it.`, "network.allow", "Allow host", "admin");
    case "PRIVATE_NETWORK_NEEDED": return w("The task needs a private network this install cannot reach.", "network.allow", "Allow host", "admin");
    case "COMPANY_LIMIT_REACHED": return w("Your company's spending limit is reached.", "limit.raise", "Raise the limit", "owner");
    case "AI_NOT_SET_UP": return w("No AI model is set up for this company yet.", "ai.choose", "Choose AI", "admin");
    case "MODEL_UNAVAILABLE": return w("The AI model is not available right now.", "model.switch", "Switch model", "rovara");
    case "MODEL_BAD_ANSWER": return w("The AI model gave an answer Rovara could not use.", "step.retry", "Retry now", "rovara");
    case "PROVIDER_ERROR": return w("The AI provider reported an error.", "step.retry", "Retry now", "rovara");
    case "RATE_LIMITED": return w("The AI provider is slowing requests down.", "step.retry", "Retry now", "rovara");
    case "CHECK_FAILING_NEW": return w("A check fails because of this change, and the automatic fixes did not solve it.", "check.see", "See the failure", "requester");
    case "REVIEW_COULD_NOT_RUN": return w("The review could not run.", "step.retry", "Retry the review", "rovara");
    case "CHECKS_COULD_NOT_RUN": return w("The checks could not run.", "step.retry", "Retry the checks", "rovara");
    case "CI_FAILING_AFTER_FIXES": return w("CI still fails after Rovara's fixes.", "ci.see", "See CI", "requester");
    case "MERGE_CONFLICT": return w("The pull request conflicts with the base branch.", "pull-request.open", "Resolve on GitHub", "requester");
    case "BRANCH_PROTECTED": return w("The branch is protected and the merge is not allowed yet.", "pull-request.open", "Open on GitHub", "outside");
    case "CI_AWAITING_APPROVAL": return w("CI is waiting for someone to approve its workflows on GitHub.", "pull-request.open", "Approve on GitHub", "outside");
    case "ACCOUNT_NOT_LINKED": return w("Your account is not linked to a Rovara member yet, so nothing was started.", "account.link", "Link your account", "requester");
    case "NOT_ALLOWED": return w(str(params, "why") ?? "You are not allowed to start work here.", "admin.ask", "Ask an admin", "admin");
    case "NO_PROGRESS": return w("The task made no progress for a while.", "step.retry", "Retry now", "rovara");
    case "PLATFORM_ERROR": return w("Something went wrong on Rovara's side.", "step.retry", "Retry now", "rovara");
  }
}

/** The one sentence a person is told when they are not linked: never a promise to start later (nothing is held). */
export const NOT_LINKED_SENTENCE = "I don't know you in Rovara yet, so I haven't started. Link your account, then mention me again.";
/** What is said when the link has already been sent and is still good (a second mention must never meet silence). */
export const NOT_LINKED_REMINDER = "I don't know you in Rovara yet, so I haven't started. Use the link I sent you a moment ago, then mention me again.";

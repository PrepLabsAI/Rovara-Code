// The words table of the typed stop (one-plan 1210, section 5.4 and Appendix A.2). The TYPE (`TypedStop`, `StopError`, the code list, the tolerant schema) is the contracts lane's (typed-stop.ts); this file adds what turns a
// code into a stop a person can act on: a plain CAUSE rendered from the code and its parameters, WHO can fix it, and an ACTION that changes the outcome (or, when nobody here can act, whose move it is, as an action that is
// not allowed and says why). Raised where the failure happens, carried unchanged to the task read, never rewritten by a later layer. Browser-safe: nothing here imports anything but zod and the contracts lane's types.
import { z } from "zod";
import { StopError, TypedStopSchema, type StopCode, type StopFixer, type StopParams, type TypedStop } from "./typed-stop.js";
import type { TaskViewAction } from "./task-view-action.js";

type Row = { fixer: StopFixer; action: { id: string; label: string } | { whose: StopFixer }; cause: (params: StopParams, extras: StopExtras) => string };
interface StopExtras { evidence?: string | undefined; attempts?: number | undefined; incidentRef?: string | undefined }

const button = (id: string, label: string) => ({ id, label });
const param = (params: StopParams, key: string): string | undefined => {
  const value = params[key];
  return typeof value === "string" || typeof value === "number" ? String(value) : undefined;
};
const modelNamed = (params: StopParams): string => param(params, "model") ?? "The model";
const WHOSE: Record<StopFixer, string> = { requester: "the person who asked", admin: "an admin", owner: "the company owner", rovara: "Rovara", outside: "someone outside Rovara" };

/** Why a review did not run, as a short phrase (the broker's wording of the recorded reasons, for the cause sentence). */
const REVIEW_REASON_WORDS: Record<string, string> = {
  RESPONSE_MISSING: "the reviewer gave no answer", RESPONSE_TOO_LARGE: "its answer was too long", INVALID_JSON: "its answer was not in the expected format", INVALID_SHAPE: "its answer was not in the expected format",
  TIMEOUT: "it ran out of time", INTERRUPTED: "it was stopped", CANDIDATE_CHANGED: "the workspace changed before the review could finish", SESSION_FAILED: "the reviewer could not start",
  USAGE_UNAVAILABLE: "its usage could not be recorded", BASE_UNAVAILABLE: "the task's starting point was not recorded", DIFF_UNAVAILABLE: "the change could not be compared with the task's starting point",
};

/** The words table: one row per code (Appendix A.2). */
export const STOP_TABLE: Record<StopCode, Row> = {
  SECRET_MISSING: {
    fixer: "admin", action: button("secret.add", "Add the project secret"),
    cause: (p) => {
      const names = param(p, "name") ?? "a project secret";
      const plural = names.includes(",");
      const who = param(p, "check") === undefined ? "Setup" : `The check "${param(p, "check")}"`;
      return `${who} needs the secret${plural ? "s" : ""} ${names}, and ${plural ? "they aren't" : "it isn't"} set. An admin can add ${plural ? "them" : "it"} in project settings.`;
    },
  },
  SERVICE_MISSING: { fixer: "requester", action: button("setup.fix", "Add a service"), cause: (p) => `The task needs ${param(p, "name") ?? "a service"} that this project does not have.` },
  INSTALL_FAILED: { fixer: "requester", action: button("setup.fix", "Fix setup"), cause: () => "Installing the project's dependencies failed, so nothing could be built." },
  REPO_ACCESS_LOST: { fixer: "admin", action: button("github.reconnect", "Reconnect GitHub"), cause: () => "Rovara can no longer reach the repository on GitHub." },
  NETWORK_BLOCKED: { fixer: "admin", action: button("network.allow", "Allow the host"), cause: (p) => `The task needed to reach ${param(p, "host") ?? "a website"}, which this project does not allow.` },
  PRIVATE_NETWORK_NEEDED: { fixer: "admin", action: { whose: "admin" }, cause: () => "The task needs a private network address that Rovara cannot reach from its sandbox." },
  COMPANY_LIMIT_REACHED: { fixer: "owner", action: button("limit.raise", "Raise the limit"), cause: (p) => (param(p, "state") === "not_set" ? "No monthly AI limit is set for your company." : "Your company reached its monthly AI limit.") },
  AI_NOT_SET_UP: { fixer: "owner", action: button("ai.choose", "Choose AI"), cause: () => "Your company has not chosen how Rovara pays for AI yet." },
  MODEL_UNAVAILABLE: { fixer: "rovara", action: button("step.retry", "Retry now"), cause: (p) => `${modelNamed(p)} is not available to your company right now.` },
  MODEL_BAD_ANSWER: { fixer: "rovara", action: button("step.retry", "Retry now"), cause: (p) => (param(p, "step") === "plan" ? "The plan the model wrote could not be read." : `${modelNamed(p)} gave an answer Rovara could not read.`) },
  PROVIDER_ERROR: { fixer: "rovara", action: button("step.retry", "Retry now"), cause: () => "The AI service had an error and did not answer." },
  RATE_LIMITED: { fixer: "rovara", action: button("step.retry", "Retry now"), cause: (p) => `${modelNamed(p)} is rate limited right now.` },
  CHECK_FAILING_NEW: { fixer: "rovara", action: button("step.retry", "Retry"), cause: (p) => `The check "${param(p, "check") ?? "A check"}" still fails after Rovara's fix attempts.` },
  REVIEW_COULD_NOT_RUN: {
    fixer: "rovara", action: button("step.retry", "Retry the review"),
    cause: (p) => {
      const who = param(p, "role") === "SECURITY" ? "The security review" : param(p, "role") === "CRITIC" ? "The code review" : "The review";
      return param(p, "reason") === "LOOP_CAP"
        ? `${who} was already run ${param(p, "calls") ?? "several"} times on this task, so Rovara stopped asking for it again. Retry the review to run it once more.`
        : `${who} could not run: ${REVIEW_REASON_WORDS[param(p, "reason") ?? ""] ?? "it gave no usable answer"}.`;
    },
  },
  CHECKS_COULD_NOT_RUN: { fixer: "rovara", action: button("step.retry", "Retry the checks"), cause: () => "The checks could not run." },
  CI_FAILING_AFTER_FIXES: { fixer: "requester", action: button("ci.open", "See CI"), cause: () => "The project's CI still fails after Rovara's fixes." },
  MERGE_CONFLICT: { fixer: "requester", action: button("merge.resolve", "Resolve"), cause: () => "The change conflicts with the branch it merges into." },
  BRANCH_PROTECTED: { fixer: "outside", action: { whose: "outside" }, cause: () => "GitHub's branch protection refused the merge." },
  CI_AWAITING_APPROVAL: { fixer: "outside", action: button("ci.open", "Open on GitHub"), cause: () => "GitHub is waiting for someone with write access to approve running the workflows." },
  ACCOUNT_NOT_LINKED: { fixer: "requester", action: button("account.link", "Link account"), cause: () => "Rovara does not know you yet." },
  NOT_ALLOWED: { fixer: "admin", action: button("admin.ask", "Ask an admin"), cause: () => "You are not allowed to do this here." },
  NO_PROGRESS: { fixer: "rovara", action: button("step.retry", "Retry now"), cause: () => "The task made no progress for a long time." },
  PLATFORM_ERROR: { fixer: "rovara", action: button("step.retry", "Retry now"), cause: (_p, extras) => `Something failed on Rovara's side${extras.incidentRef === undefined ? "" : ` (ref ${extras.incidentRef})`}. Retry, or contact support${extras.incidentRef === undefined ? "" : ` with that ref`}.` },
};

/** The stop for a code: its cause rendered from the table, the fixer and the action. Every code has an action; where nobody here can act it is an action that is not allowed and says whose move it is. */
export function stopOf(code: StopCode, params: StopParams = {}, extras: StopExtras = {}): TypedStop {
  const row = STOP_TABLE[code];
  const cause = row.cause(params, extras);
  const action: TaskViewAction = "whose" in row.action
    ? { id: `waiting.${row.action.whose}`, label: `Waiting on ${WHOSE[row.action.whose]}`, allowed: false, whyNot: `This is ${WHOSE[row.action.whose]}'s move.` }
    : { ...row.action, allowed: true };
  return {
    code, params, cause: cause.length > 300 ? `${cause.slice(0, 297)}...` : cause, fixer: row.fixer, action,
    ...(extras.evidence === undefined ? {} : { evidence: extras.evidence.slice(0, 2000) }),
    ...(extras.attempts === undefined ? {} : { attempts: extras.attempts }),
    ...(extras.incidentRef === undefined ? {} : { incidentRef: extras.incidentRef }),
  };
}

/** The stop a `StopError` stands for; undefined for any other error. */
export const stopOfError = (error: unknown): TypedStop | undefined => (error instanceof StopError ? stopOf(error.code, error.params) : undefined);

/** A stop together with the block reason it was written for: the stop holds only while the workflow is blocked with that reason (a task that moved on, or blocked again for another reason, has none). */
export const BlockStopSchema = z.object({ reason: z.string().min(1).max(500), stop: TypedStopSchema });
export type BlockStop = z.infer<typeof BlockStopSchema>;

/** The stop a blocked workflow carries, or undefined: only while BLOCKED with the very reason the stop was written for. */
export function typedStopOf(workflow: { state: string; blockReason?: string | undefined; blockStop?: BlockStop | undefined }): TypedStop | undefined {
  if (workflow.state !== "BLOCKED" || workflow.blockStop === undefined || workflow.blockStop.reason !== workflow.blockReason) return undefined;
  return workflow.blockStop.stop;
}

// ---- the review stop

/** The reasons a review that did not answer can carry (WORKFLOW_REVIEW_FAILURE_REASONS), most telling first: with two reviews failed, the first of these is the one the stop names. */
const REVIEW_REASON_ORDER = ["SESSION_FAILED", "TIMEOUT", "RESPONSE_MISSING", "RESPONSE_TOO_LARGE", "INVALID_JSON", "INVALID_SHAPE", "CANDIDATE_CHANGED", "BASE_UNAVAILABLE", "DIFF_UNAVAILABLE", "USAGE_UNAVAILABLE"] as const;

/**
 * The stop of a review step that ended with a review that did NOT answer (its recorded failure reason), or undefined. A review that answered with findings is a gate (Needs you), never a stop, and a review a person
 * stopped (INTERRUPTED) is not a failure. Read from the typed failure reason the worker recorded, never from any text.
 */
export function reviewStopOf(reports: ReadonlyArray<{ role: string; status: string; failureReason?: string | undefined }>): TypedStop | undefined {
  const failed = reports.filter((report) => (report.status === "UNKNOWN" || report.status === "FAILED") && report.failureReason !== undefined && report.failureReason !== "INTERRUPTED");
  if (failed.length === 0) return undefined;
  const rank = (reason: string | undefined): number => { const at = (REVIEW_REASON_ORDER as readonly string[]).indexOf(reason ?? ""); return at < 0 ? REVIEW_REASON_ORDER.length : at; };
  const [first] = [...failed].sort((left, right) => rank(left.failureReason) - rank(right.failureReason));
  return stopOf("REVIEW_COULD_NOT_RUN", { role: first!.role, reason: first!.failureReason! });
}

/** The `blockStop` member a block writes (the stop beside the exact reason it was written for), or nothing when the block has no typed stop. */
export const blockStopMember = (reason: string, stop: TypedStop | undefined): { blockStop?: BlockStop } => (stop === undefined ? {} : { blockStop: { reason, stop } });

/** The `blockStop` member of a review that is blocking the step: a review that did not answer is a stop with its true reason; one held back by findings (or by the second review) is a gate and has none. */
export function reviewBlockStop(state: { complete: boolean; failed: boolean; heldBySecond: boolean }, reason: string, reports: ReadonlyArray<{ role: string; status: string; failureReason?: string | undefined }>): { blockStop?: BlockStop } {
  return !state.complete && state.failed && !state.heldBySecond ? blockStopMember(reason, reviewStopOf(reports)) : {};
}

/**
 * The stop as one reader sees it: the action stays in the stop, but it is `allowed` only when THIS reader may press it (`mayPress` answers per action id, from the reader's own live roles). A reader who may not sees who can
 * ("An admin can do this.") instead of a button that would be refused. The code, cause and fixer never change.
 */
export function stopForReader(stop: TypedStop, mayPress: (actionId: string) => boolean): TypedStop {
  if (!stop.action.allowed || mayPress(stop.action.id)) return stop;
  const who = stop.fixer === "admin" ? "An admin" : stop.fixer === "owner" ? "The company owner" : "The person who asked, or an admin,";
  return { ...stop, action: { ...stop.action, allowed: false, whyNot: `${who} can do this.` } };
}

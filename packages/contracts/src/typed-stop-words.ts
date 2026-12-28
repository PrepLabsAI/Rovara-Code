// The words table of the typed stop (one-plan 1210, section 5.4 and Appendix A.2). The TYPE (`TypedStop`, `StopError`, the code list, the tolerant schema) is the contracts lane's (typed-stop.ts); this file adds what turns a
// code into a stop a person can act on: a plain CAUSE rendered from the code and its parameters, WHO can fix it, and an ACTION that changes the outcome (or, when nobody here can act, whose move it is, as an action that is
// not allowed and says why). Raised where the failure happens, carried unchanged to the task read, never rewritten by a later layer. Browser-safe: nothing here imports anything but zod and the contracts lane's types.
import { z } from "zod";
import { StopError, TypedStopSchema, type StopCode, type StopFixer, type StopParams, type TypedStop } from "./typed-stop.js";
import type { TaskViewAction } from "./task-view-action.js";
import { ROVARA_AI_PAUSED_MESSAGE } from "./model-sources.js";
import { RUN_PRICE_REFUSED_MESSAGE, RUN_PRICE_ROSE_MESSAGE } from "./run-price-rose.js";
import { CUSTOMER_SOURCE_HELD_CAUSE, CUSTOMER_SOURCE_STOP_CAUSE } from "./customer-source-stop.js";
import { budgetExhaustedWords } from "./limit-words.js";
import { legacyWorkflowStopOf, stopSentence, workflowStopOf, type StopLimit } from "./budget-stop.js";
import { INSTALL_PAUSED_WORDS, SPEND_READ_FAILED_STOP_REASON, SPEND_UNKNOWN_STOP_REASON } from "./stop-reason.js";
import { isKeptClosedHost } from "./setup-network-block.js";

/** AI-ALLOWANCE 1214: the `reason` of the AI_NOT_SET_UP stop a task paused at the company's used-up one-time Rovara AI allowance carries (the stop limit `rovara_allowance`). */
export const ROVARA_ALLOWANCE_REASON = "allowance_used";
/** Its cause: the work is kept, and the company's own AI key continues it. */
export const ROVARA_AI_ALLOWANCE_CAUSE = "Your company has used its Rovara AI allowance. The work so far is kept. A company admin can connect your own AI key in Admin, Models and spending; then choose Continue.";
/** The label of the link to the place a company AI key is connected. */
export const CONNECT_OWN_AI_LABEL = "Connect your own AI";
/** What a row does: a button the task's action door handles, or a move that is someone's and has no button here (`whose`: shown as waiting on them, not pressable). A fix that lives on a page this contract cannot name (limits, AI choice, GitHub, network, CI) is the second kind: the cause says where. */
type RowAction = { id: string; label: string } | { whose: StopFixer };
type Row = { fixer: StopFixer; action: RowAction; cause: (params: StopParams, extras: StopExtras) => string; /** The fixer and action of one state of the code, where a state of it is fixed another way (a price that moved is retried by the person, not raised by the owner). */ shape?: (params: StopParams) => { fixer: StopFixer; action: RowAction } | undefined };
interface StopExtras { evidence?: string | undefined; attempts?: number | undefined; incidentRef?: string | undefined }

const button = (id: string, label: string) => ({ id, label });
const param = (params: StopParams, key: string): string | undefined => {
  const value = params[key];
  return typeof value === "string" || typeof value === "number" ? String(value) : undefined;
};
const modelNamed = (params: StopParams): string => param(params, "model") ?? "The model";
const WHOSE: Record<StopFixer, string> = { requester: "the person who asked", admin: "an admin", owner: "the company owner", rovara: "Rovara", outside: "someone outside Rovara" };
/** Whom a reader who cannot fix a stop asks (ONE-PLAN 1210 UX): a role the reader can go and find, since the view does not name people. */
export const STOP_ASK_WORDS: Readonly<Record<StopFixer, string>> = { requester: "the person who asked for this task", admin: "a company admin", owner: "the company owner", rovara: "Rovara", outside: "someone with access to GitHub for this repository" };

/** Why a review did not run, as a short phrase (the broker's wording of the recorded reasons, for the cause sentence). */
const REVIEW_REASON_WORDS: Record<string, string> = {
  RESPONSE_MISSING: "the reviewer gave no answer", RESPONSE_TOO_LARGE: "its answer was too long", INVALID_JSON: "its answer was not in the expected format", INVALID_SHAPE: "its answer was not in the expected format",
  TIMEOUT: "it ran out of time", INTERRUPTED: "it was stopped", CANDIDATE_CHANGED: "the workspace changed before the review could finish", SESSION_FAILED: "the reviewer could not start",
  USAGE_UNAVAILABLE: "its usage could not be recorded", BASE_UNAVAILABLE: "the task's starting point was not recorded", DIFF_UNAVAILABLE: "the change could not be compared with the task's starting point",
};

/** What Rovara could not check when the code review left a changed test unanswered (`test` is the first such test, `count` how many): fixed words around the test's name, never the model's. */
export function changedTestUnchecked(test: string, count: number): string {
  const name = test.replace(/[\p{Cc}\p{Cf}`]+/gu, " ").replace(/\s+/gu, " ").trim().slice(0, 120);
  const which = count > 1 ? `the ${String(count)} changed tests (the first is \`${name}\`)` : `the changed test \`${name}\``;
  return `Rovara could not check whether ${which} still ${count > 1 ? "test the same thing" : "tests the same thing"}: the code review gave no answer to that question. Retry the review to ask again.`;
}

/** The stop in a few words, one phrase per code (the pill and the Stopped row say it; the long cause is beside it). */
export const STOP_SHORT_WORDS: Readonly<Record<StopCode, string>> = Object.freeze({
  SECRET_MISSING: "a secret is missing", INSTALL_FAILED: "setup failed", COMPANY_LIMIT_REACHED: "the company limit is reached", AI_NOT_SET_UP: "AI is not set up", MODEL_UNAVAILABLE: "the model is unavailable",
  MODEL_BAD_ANSWER: "the model gave a bad answer", PROVIDER_ERROR: "the AI provider failed", RATE_LIMITED: "the AI provider is rate limiting", CHECK_FAILING_NEW: "a check still fails",
  REVIEW_COULD_NOT_RUN: "the review couldn't run", CHECKS_COULD_NOT_RUN: "the checks couldn't run", CI_FAILING_AFTER_FIXES: "CI still fails", MERGE_CONFLICT: "a merge conflict", BRANCH_PROTECTED: "the branch is protected",
  CI_AWAITING_APPROVAL: "CI waits for approval", ACCOUNT_NOT_LINKED: "a GitHub account is not linked", NOT_ALLOWED: "it needs someone with more access", NO_PROGRESS: "no progress", PLATFORM_ERROR: "a Rovara error",
});

/** What Rovara tried, as lines, from the attempts the record holds (none when it holds none). */
export const stopTriedLines = (attempts: number | undefined): string[] | undefined => (attempts === undefined || attempts < 1 ? undefined : [`Rovara tried ${String(attempts)} ${attempts === 1 ? "time" : "times"}.`]);

/** The causes of a model stop that only the company can fix, by the `reason` param (`modelCallStopOf` sets it from the failed call's class and signal), each naming the admin and the page. */
const MODEL_COMPANY_CAUSE: Readonly<Record<string, (model: string) => string>> = {
  key_rejected: (model) => `${model} did not accept your company's AI key. A company admin can check the key in Admin, AI and spending.`,
  model_not_offered: (model) => `${model} is not offered by your company's AI account. A company admin can enable it, or choose another model, in Admin, AI and spending.`,
  quota: (model) => `Your company's AI account has used up its quota for ${model}. A company admin can raise it with the AI provider, or choose another source, in Admin, AI and spending.`,
};

/**
 * The spending limits a run is stopped at that the company's people can read about (the `state` of a COMPANY_LIMIT_REACHED stop): the company's month, the project's, a person's, the install's day and nightly upkeep. Their sentences are the
 * limits' own words (`BUDGET_LIMIT_WORDS`, without the leading "Stopped:"); a test keeps the two tables equal.
 */
export const SPEND_LIMIT_STATES = ["org", "project", "member", "company_day", "upkeep"] as const;
export type SpendLimitState = (typeof SPEND_LIMIT_STATES)[number];
/** B3: rendered from the limits' own words (one table, `BUDGET_LIMIT_WORDS`), so the task page, Slack and Linear can never say two different sentences for one limit. */
export const SPEND_LIMIT_CAUSE: Readonly<Record<SpendLimitState, string>> = Object.freeze(Object.fromEntries(SPEND_LIMIT_STATES.map((state) => [state, stopSentence(budgetExhaustedWords(state))])) as Record<SpendLimitState, string>);
const spendLimitOf = (params: StopParams): SpendLimitState | undefined => SPEND_LIMIT_STATES.find((state) => state === param(params, "state"));
/** The stop in a few words for each of those limits (the kicker, the Today row): which limit, never "the company limit" for a project's, a person's, the day's or upkeep's. */
export const SPEND_LIMIT_SHORT: Readonly<Record<SpendLimitState, string>> = Object.freeze({
  org: "the company's monthly limit is reached", project: "the project's monthly limit is reached", member: "your monthly limit is reached", company_day: "today's spending limit is reached", upkeep: "upkeep's monthly limit is reached",
});
/**
 * GATEWAY-LIMIT-1215: the `state` of the COMPANY_LIMIT_REACHED stop a run carries when the model gateway paused the project's use of the company's OWN AI account (stop limit `customer_source`). It is in the limit family (it stops the run
 * the same way, and Continue resumes it) but it is NOT a spending limit: not in SPEND_LIMIT_STATES, so it never links to Spending limits and never names an admin to raise anything.
 */
export const CUSTOMER_SOURCE_STATE = "customer_source";
/** The same stop when it does not end by itself (OpenRouter, an unexpected write): only Rovara's team clears it, so its words promise no time. */
export const CUSTOMER_SOURCE_HELD_STATE = "customer_source_held";
const CUSTOMER_SOURCE_CAUSES: ReadonlyMap<string, string> = new Map([[CUSTOMER_SOURCE_STATE, CUSTOMER_SOURCE_STOP_CAUSE], [CUSTOMER_SOURCE_HELD_STATE, CUSTOMER_SOURCE_HELD_CAUSE]]);
const customerSourceCauseOf = (params: StopParams): string | undefined => CUSTOMER_SOURCE_CAUSES.get(param(params, "state") ?? "");
const isCustomerSourceStop = (code: StopCode, params: StopParams): boolean => code === "COMPANY_LIMIT_REACHED" && customerSourceCauseOf(params) !== undefined;
/** B3 + B5-HOLDS: what a reader who is not a company owner or admin is told at a project's paused own AI account: only an owner or admin may choose Continue (it clears the pause, audited). */
export const SOURCE_STOP_ASK_ADMIN = "Ask a company owner or admin to choose Continue.";
/** Whether a typed stop is a project's paused own AI account, which an owner's or admin's Continue clears (never the held one, which only Rovara's team clears). */
export const isProjectSourceStop = (stop: Pick<TypedStop, "code" | "params"> | undefined): boolean => stop?.code === "COMPANY_LIMIT_REACHED" && stop.params["state"] === CUSTOMER_SOURCE_STATE;
/** Its few words (the kicker, the Today row): never "the company limit". */
export const CUSTOMER_SOURCE_SHORT = "your own AI account is paused";
/** B3: the few words of the stops a reason names that are no spending limit: Rovara's AI paused (by the operator or the emergency stop), and a budget no customer sets. */
const PAUSED_SHORT = "Rovara's AI is paused";
const BUDGET_SHORT = "the AI budget ran out";
/**
 * E2E-C r2 alarm 3 (HO-01): a restore stopped at a host Rovara keeps closed on purpose (`KEPT_CLOSED_HOSTS`, GitHub's API) is not "the registry", and an admin cannot allow it. Composer's case: it tried a `dist` zipball from GitHub's
 * API because its line had no `--prefer-source` (a project setup read before Rovara's Composer line changed); Get ready reads the project again and writes the line that installs from source.
 */
const closedHostCause = (registry: string, host: string): string => (registry === "Packagist"
  ? `Composer tried to download packages from GitHub's API (${host}), which Rovara keeps closed, so setup could not install the project's dependencies. Rovara installs them from source instead: run Get ready again to refresh the project's setup, then start the step again.`
  : `Setup tried to download the project's dependencies from ${host}, which Rovara keeps closed, so nothing was built. Change the project's setup so it installs without that host, then start the step again.`);
const shortOf = (code: StopCode, params: StopParams): string => {
  if (isCustomerSourceStop(code, params)) return CUSTOMER_SOURCE_SHORT;
  if (code === "AI_NOT_SET_UP" && (param(params, "reason") === "paused" || param(params, "reason") === MAINTENANCE_REASON)) return PAUSED_SHORT;
  if (code === "COMPANY_LIMIT_REACHED" && param(params, "state") === BUDGET_STATE) return BUDGET_SHORT;
  if (code === "INSTALL_FAILED" && param(params, "registry") !== undefined) return isKeptClosedHost(param(params, "host")) ? "setup tried a host Rovara keeps closed" : "a package registry can't be reached";
  const limit = code === "COMPANY_LIMIT_REACHED" ? spendLimitOf(params) : undefined;
  return limit === undefined ? STOP_SHORT_WORDS[code] : SPEND_LIMIT_SHORT[limit];
};
/** The label of the link to where a spending limit is raised. */
export const OPEN_SPENDING_LIMITS_LABEL = "Open spending limits";

/** B3: the `reason` of the AI_NOT_SET_UP stop the staff emergency stop is (stop kind `install_paused`): new AI work is paused on the install. Not a limit: no admin raises anything, the person tries again later. */
export const MAINTENANCE_REASON = "maintenance";
/** B3: the `state` of the COMPANY_LIMIT_REACHED stop a budget no customer sets is (stop kind `other`: an agent's, a chain's, a reviewer's ceiling, an eval stage's own budget, or a limit this release does not know). */
export const BUDGET_STATE = "budget";
/** B3: the `reason` of the PLATFORM_ERROR stops of the two money reads that fail closed (Rovara's side, with an incident ref): the pricing service did not answer, or the spend read is not usable. */
export const PRICING_UNREACHABLE_REASON = "pricing_unreachable";
export const SPEND_UNKNOWN_REASON = "spend_unknown";

/** What a stop reason is about (B3: code + scope + params): the task's own limit, its project's, the company's, a person's, the install's, the company's own AI account, or the one run. */
export const STOP_SCOPES = ["task", "project", "company", "member", "install", "source", "run"] as const;
export type StopScope = (typeof STOP_SCOPES)[number];
/** One row of the reason table: its scope, and either the planned gate it is (`wait`: the task's own limit is the "Keep going?" decision, never a stop) or the typed stop it renders as. */
type ReasonRow = { scope: StopScope; wait: "TASK_LIMIT_REACHED"; stop?: undefined } | { scope: StopScope; wait?: undefined; stop: { code: StopCode; params: StopParams } };
const waitRow = (scope: StopScope): ReasonRow => ({ scope, wait: "TASK_LIMIT_REACHED" });
const stopRow = (scope: StopScope, code: StopCode, params: StopParams = {}): ReasonRow => ({ scope, stop: { code, params } });

/**
 * B3: the ONE table from a stop reason's kind (`Stop.limit`, the closed list in stop-reason.ts) to what it is: its scope and the typed stop every surface renders (or the planned gate). A `Record` over every kind, so a kind
 * added without its row (an L2 money state) fails the build. Whatever the source (the worker's terminal stop, the gateway's refusal, the admission's refusal, the broker's own run stop), the kind decides the stop here and nowhere else.
 */
export const STOP_REASON_ROWS: Readonly<Record<StopLimit, ReasonRow>> = Object.freeze({
  task: waitRow("task"), project_task: waitRow("project"), keep_going: waitRow("task"), planning: waitRow("task"),
  org: stopRow("company", "COMPANY_LIMIT_REACHED", { state: "org" }), project: stopRow("project", "COMPANY_LIMIT_REACHED", { state: "project" }), member: stopRow("member", "COMPANY_LIMIT_REACHED", { state: "member" }),
  company_day: stopRow("company", "COMPANY_LIMIT_REACHED", { state: "company_day" }), upkeep: stopRow("project", "COMPANY_LIMIT_REACHED", { state: "upkeep" }),
  rovara_allowance: stopRow("company", "AI_NOT_SET_UP", { reason: ROVARA_ALLOWANCE_REASON }),
  customer_source: stopRow("source", "COMPANY_LIMIT_REACHED", { state: CUSTOMER_SOURCE_STATE }), customer_source_held: stopRow("source", "COMPANY_LIMIT_REACHED", { state: CUSTOMER_SOURCE_HELD_STATE }),
  ai_paused: stopRow("install", "AI_NOT_SET_UP", { reason: "paused" }), install_paused: stopRow("install", "AI_NOT_SET_UP", { reason: MAINTENANCE_REASON }),
  limit_not_set: stopRow("company", "COMPANY_LIMIT_REACHED", { state: "not_set" }), ai_not_confirmed: stopRow("company", "AI_NOT_SET_UP"),
  price_rose: stopRow("run", "COMPANY_LIMIT_REACHED", { state: "price_rose" }), price_changed: stopRow("run", "COMPANY_LIMIT_REACHED", { state: "price_changed" }),
  spend_unknown: stopRow("run", "PLATFORM_ERROR", { reason: SPEND_UNKNOWN_REASON }), spend_read_failed: stopRow("run", "PLATFORM_ERROR", { reason: PRICING_UNREACHABLE_REASON }),
  other: stopRow("run", "COMPANY_LIMIT_REACHED", { state: BUDGET_STATE }),
});
/** The row of a kind read off a record or the wire (a string): a kind this release does not know reads as `other`, never as no stop. */
const rowOf = (kind: string): ReasonRow => (Object.hasOwn(STOP_REASON_ROWS, kind) ? STOP_REASON_ROWS[kind as StopLimit] : STOP_REASON_ROWS.other);
/** The scope of a stop reason's kind. */
export const stopReasonScopeOf = (kind: string): StopScope => rowOf(kind).scope;
/** Whether a stop reason is the task's own limit (the "Keep going?" decision, a planned gate): it renders as no stop. */
export const isWaitReason = (stop: { limit: string }): boolean => rowOf(stop.limit).wait !== undefined;

/**
 * B3: the typed stop a stop reason renders as, the ONE renderer every surface uses (the task page, Slack, Linear, the web notice, the ticket): the code and params from the reason table, the cause and the action from the words
 * table. Undefined for the task's own limit (a planned gate) and for no reason. `incidentRef`: the ref support looks up, for the reasons that are Rovara's side (PLATFORM_ERROR).
 */
export function typedStopOfReason(stop: { limit: string } | undefined, extras: { incidentRef?: string | undefined } = {}): TypedStop | undefined {
  const row = stop === undefined ? undefined : rowOf(stop.limit);
  return row?.stop === undefined ? undefined : stopOf(row.stop.code, row.stop.params, row.stop.code === "PLATFORM_ERROR" && extras.incidentRef !== undefined ? { incidentRef: extras.incidentRef } : {});
}

/**
 * The typed stop a stopped step's reason stands for (`workflow.stop`, read by `workflowStopOf`): every kind but the task's own limit (the "Keep going?" question). Kept under its old name for its callers; it is `typedStopOfReason`.
 */
export const limitStopOf = (stop: { limit: string } | undefined): TypedStop | undefined => typedStopOfReason(stop);

/**
 * The cause of a Rovara-side stop. B3: a money read that failed closed says which (the pricing service did not answer; the spend could not be read), never only "something failed"; every one carries the incident ref when there is one.
 */
function platformCause(reason: string | undefined, incidentRef: string | undefined): string {
  const ref = incidentRef === undefined ? "" : ` (ref ${incidentRef})`;
  const withRef = incidentRef === undefined ? "" : " with that ref";
  if (reason === PRICING_UNREACHABLE_REASON) return `${SPEND_READ_FAILED_STOP_REASON.replace(/\. Try again\.$/u, "")}${ref}. Try again, or contact support${withRef}.`;
  if (reason === SPEND_UNKNOWN_REASON) return `${stopSentence(SPEND_UNKNOWN_STOP_REASON)}, so Rovara stopped the run to be safe${ref}. Try again, or contact support${withRef}.`;
  return `Something failed on Rovara's side${ref}. Retry, or contact support${withRef}.`;
}

/** The words table: one row per code (Appendix A.2). */
export const STOP_TABLE: Record<StopCode, Row> = {
  SECRET_MISSING: {
    fixer: "admin", action: button("secret.add", "Add the project secret"),
    cause: (p) => {
      const names = param(p, "secret") ?? param(p, "name") ?? "a project secret";
      const plural = names.includes(",");
      const who = param(p, "check") === undefined ? "Setup" : `The check "${param(p, "check")}"`;
      return `${who} needs the secret${plural ? "s" : ""} ${names}, and ${plural ? "they aren't" : "it isn't"} set. An admin can add ${plural ? "them" : "it"} in project settings.`;
    },
  },
  INSTALL_FAILED: {
    fixer: "requester", action: { whose: "requester" },
    cause: (p) => {
      // HO-03: a restore that could not reach its package registry says which registry, and that it is the machines' network that stopped it, never the project's code (`setupNetworkBlockOf`).
      const registry = param(p, "registry");
      if (registry !== undefined && isKeptClosedHost(param(p, "host"))) return closedHostCause(registry, param(p, "host")!);
      if (registry !== undefined) return `Rovara could not reach the ${registry} package registry${param(p, "host") === undefined ? "" : ` (${param(p, "host")})`}, so setup could not install the project's dependencies and nothing was built. An admin can allow it in the project's allowed domains, then start the step again.`;
      return "Installing the project's dependencies failed, so nothing could be built. Fix the project's setup, then start the step again.";
    },
    // An admin allows the host; anyone may start the step again once that is done.
    shape: (p) => (param(p, "registry") === undefined ? undefined : { fixer: "admin", action: button("step.retry", "Try again") }),
  },
  COMPANY_LIMIT_REACHED: {
    fixer: "owner", action: { whose: "owner" },
    cause: (p) => {
      // The price refusals are stops of the AI limit's family (the run's price grant no longer fits), kept in their stored words: the customer is told the price moved and that starting the step again approves it.
      if (param(p, "state") === "price_rose") return RUN_PRICE_ROSE_MESSAGE;
      if (param(p, "state") === "price_changed") return RUN_PRICE_REFUSED_MESSAGE;
      // GATEWAY-LIMIT-1215: the gateway paused the company's own AI account for this project: its own words, never a limit's.
      const sourceCause = customerSourceCauseOf(p);
      if (sourceCause !== undefined) return sourceCause;
      // A spending limit a run was stopped at (the limit's own state): the words say WHICH limit and how it is raised, the same sentences every surface says for that limit (`budgetExhaustedWords`, without its "Stopped:").
      const limit = spendLimitOf(p);
      if (limit !== undefined) return SPEND_LIMIT_CAUSE[limit];
      // B3: a budget no customer sets (an agent's, a chain's, a reviewer's ceiling): the generic budget words, never "your company's monthly limit".
      if (param(p, "state") === BUDGET_STATE) return stopSentence(budgetExhaustedWords(undefined));
      return param(p, "state") === "not_set" ? "No monthly AI limit is set for your company. The company owner can set one in Admin, AI and spending." : "Your company reached its monthly AI limit. The company owner can raise it in Admin, AI and spending.";
    },
    shape: (p) => {
      if (param(p, "state") === "price_rose" || param(p, "state") === "price_changed") return { fixer: "requester", action: button("step.retry", "Start the step again") };
      // Nobody raises anything. B3 + B5-HOLDS: a project's pause no longer ends by itself: a company owner's or admin's Continue clears it (the broker's audited `sourcestop.continue`) and resumes the step, so the fixer is an admin.
      // The held pause (an old company-wide row) is cleared by Rovara's team only; the task's own Continue then resumes it.
      if (param(p, "state") === CUSTOMER_SOURCE_STATE) return { fixer: "admin", action: button("step.retry", "Continue") };
      if (customerSourceCauseOf(p) !== undefined) return { fixer: "requester", action: button("step.retry", "Continue") };
      const limit = spendLimitOf(p);
      // The day's limit is the install's: nobody in the company can raise it here, and it starts again tomorrow. The month's, the project's, a person's and upkeep's are an admin's to raise.
      return limit === undefined ? undefined : limit === "company_day" ? { fixer: "rovara", action: { whose: "rovara" } } : { fixer: "admin", action: { whose: "admin" } };
    },
  },
  AI_NOT_SET_UP: {
    fixer: "owner", action: { whose: "owner" },
    cause: (p) => (param(p, "reason") === "paused" ? ROVARA_AI_PAUSED_MESSAGE : param(p, "reason") === MAINTENANCE_REASON ? INSTALL_PAUSED_WORDS : param(p, "reason") === ROVARA_ALLOWANCE_REASON ? ROVARA_AI_ALLOWANCE_CAUSE : "Your company has not chosen how Rovara pays for AI yet. The company owner can choose in Admin, AI and spending."),
    // A paused install (by the operator, or the staff emergency stop) is nobody's setup to finish: the person tries again later. A used-up Rovara AI allowance is a company admin's to fix (connect the company's own AI key); the task's owner then presses Continue.
    shape: (p) => (param(p, "reason") === "paused" || param(p, "reason") === MAINTENANCE_REASON ? { fixer: "rovara", action: button("step.retry", "Try again") } : param(p, "reason") === ROVARA_ALLOWANCE_REASON ? { fixer: "admin", action: { whose: "admin" } } : undefined),
  },
  MODEL_UNAVAILABLE: {
    fixer: "rovara", action: button("step.retry", "Retry now"),
    cause: (p) => MODEL_COMPANY_CAUSE[param(p, "reason") ?? ""]?.(modelNamed(p)) ?? `${modelNamed(p)} is not available to your company right now.`,
    // A rejected company key, a model the company's AI account does not offer and a used-up quota are the COMPANY's to fix (Admin, AI and spending), never Rovara's: the stop names the admin and carries the link.
    shape: (p) => (param(p, "reason") !== undefined && MODEL_COMPANY_CAUSE[param(p, "reason")!] !== undefined ? { fixer: "admin", action: { whose: "admin" } } : undefined),
  },
  MODEL_BAD_ANSWER: { fixer: "rovara", action: button("step.retry", "Retry now"), cause: (p) => (param(p, "step") === "plan" ? "The plan the model wrote could not be read." : `${modelNamed(p)} gave an answer Rovara could not read.`) },
  PROVIDER_ERROR: { fixer: "rovara", action: button("step.retry", "Retry now"), cause: () => "The AI service had an error and did not answer." },
  RATE_LIMITED: { fixer: "rovara", action: button("step.retry", "Retry now"), cause: (p) => `${modelNamed(p)} is rate limited right now.` },
  CHECK_FAILING_NEW: { fixer: "rovara", action: button("step.retry", "Run the checks again"), cause: (p) => `The check "${param(p, "check") ?? "A check"}" still fails after Rovara's fix attempts.` },
  REVIEW_COULD_NOT_RUN: {
    fixer: "rovara", action: button("step.retry", "Retry the review"),
    cause: (p) => {
      const who = param(p, "role") === "SECURITY" ? "The security review" : param(p, "role") === "CRITIC" ? "The code review" : "The review";
      // The code review gave no answer while a changed test was waiting for its yes or no: the sentence says what Rovara could not check, and that asking again is the way on (never "fix the code").
      if (param(p, "reason") === "RESPONSE_MISSING" && param(p, "test") !== undefined) return changedTestUnchecked(param(p, "test")!, Number(param(p, "tests") ?? 1));
      return param(p, "reason") === "LOOP_CAP"
        ? `${who} was already run ${param(p, "calls") ?? "several"} times on this task, so Rovara stopped asking for it again. Retry the review to run it once more.`
        : `${who} could not run: ${REVIEW_REASON_WORDS[param(p, "reason") ?? ""] ?? "it gave no usable answer"}${param(p, "usage") === "unrecorded" ? `, and ${REVIEW_REASON_WORDS["USAGE_UNAVAILABLE"]}` : ""}.`;
    },
  },
  CHECKS_COULD_NOT_RUN: { fixer: "rovara", action: button("step.retry", "Retry the checks"), cause: () => "The checks could not run." },
  CI_FAILING_AFTER_FIXES: { fixer: "requester", action: { whose: "requester" }, cause: () => "The project's CI still fails after Rovara's fixes. Open the pull request on GitHub to see the failure." },
  MERGE_CONFLICT: { fixer: "requester", action: { whose: "requester" }, cause: () => "The change conflicts with the branch it merges into. Resolve the conflict on GitHub." },
  BRANCH_PROTECTED: { fixer: "outside", action: { whose: "outside" }, cause: () => "GitHub's branch protection refused the merge." },
  CI_AWAITING_APPROVAL: { fixer: "outside", action: { whose: "outside" }, cause: () => "GitHub is waiting for someone with write access to approve running the workflows." },
  ACCOUNT_NOT_LINKED: { fixer: "requester", action: { whose: "requester" }, cause: () => "Rovara does not know you yet. Link your account from the link Rovara sends you." },
  NOT_ALLOWED: { fixer: "admin", action: { whose: "admin" }, cause: () => "You are not allowed to do this here. Ask an admin." },
  NO_PROGRESS: { fixer: "rovara", action: button("step.retry", "Retry now"), cause: () => "The task made no progress for a long time." },
  PLATFORM_ERROR: { fixer: "rovara", action: button("step.retry", "Retry now"), cause: (p, extras) => platformCause(param(p, "reason"), extras.incidentRef) },
};

/** What a reader needs to be given a link to the page that fixes a stop: the task's project (the addresses are the web app's own paths). */
export interface StopLinkFacts { project?: string | undefined }
/** The page where a stop is fixed, by the codes whose fix is on another page: the project's settings, or AI and spending. */
type FixPage = "project" | "ai_spending";
const FIX_PAGE: Partial<Record<StopCode, { page: FixPage; label: string }>> = {
  SECRET_MISSING: { page: "project", label: "Add the project secret" },
  COMPANY_LIMIT_REACHED: { page: "ai_spending", label: "Open AI and spending" },
  MODEL_UNAVAILABLE: { page: "ai_spending", label: "Open AI and spending" },
  AI_NOT_SET_UP: { page: "ai_spending", label: "Open AI and spending" },
};
/** The addresses of the web app's pages a stop sends the person to (`/app/projects/<name>?tab=environment` is the project's setup page, where a run's result is also read). */
export const projectSettingsPath = (project: string): string => `/app/projects/${encodeURIComponent(project)}?tab=environment`;
const FIX_PATH: Record<FixPage, (links: StopLinkFacts) => string | undefined> = {
  project: (links) => (links.project === undefined || links.project === "" ? undefined : projectSettingsPath(links.project)),
  ai_spending: () => "/app/admin/ai-spending",
};
/** The link that fixes a stop, for a reader who can fix it: its label and address. Undefined for a code whose fix is not on another page. */
export function stopFixLinkOf(code: StopCode, links: StopLinkFacts, params: StopParams = {}): { label: string; href: string } | undefined {
  const fix = FIX_PAGE[code];
  const href = fix === undefined ? undefined : FIX_PATH[fix.page](links);
  // A used-up Rovara AI allowance is fixed by connecting the company's own AI: the link says so.
  const label = code === "AI_NOT_SET_UP" && param(params, "reason") === ROVARA_ALLOWANCE_REASON ? CONNECT_OWN_AI_LABEL : code === "COMPANY_LIMIT_REACHED" && spendLimitOf(params) !== undefined ? OPEN_SPENDING_LIMITS_LABEL : fix?.label;
  // The install's day limit is raised by whoever runs the install, not on a page of the company's: no link. B3: nor is a budget no customer sets (an agent's, a chain's ceiling), nor the staff emergency stop.
  if (code === "COMPANY_LIMIT_REACHED" && (param(params, "state") === "company_day" || param(params, "state") === BUDGET_STATE)) return undefined;
  if (code === "AI_NOT_SET_UP" && param(params, "reason") === MAINTENANCE_REASON) return undefined;
  // GATEWAY-LIMIT-1215: a paused own AI account is no page's to fix (it ends by itself): no link, never "Open spending limits".
  if (isCustomerSourceStop(code, params)) return undefined;
  return fix === undefined || href === undefined || label === undefined ? undefined : { label, href };
}
/** "See what failed" (a failed install): the project's setup page, where the run and its result are read. Undefined when the project is not known. */
export const INSTALL_FAILED_LINK_LABEL = "See what failed";
export const installFailedLinkOf = (links: StopLinkFacts): { label: string; href: string } | undefined => (links.project === undefined || links.project === "" ? undefined : { label: INSTALL_FAILED_LINK_LABEL, href: projectSettingsPath(links.project) });

/** The merge-time stop codes that no code path raises yet (kept until merge tracking maps to stops): they stay in the table and in the Code API's code list (a client may read them); a test names them so a later producer removes the name from this list. */
export const STOP_CODES_WITHOUT_PRODUCER: readonly StopCode[] = ["MERGE_CONFLICT", "BRANCH_PROTECTED", "CI_AWAITING_APPROVAL"];

/** The stop for a code: its cause rendered from the table, the fixer and the action. Every code has an action; where nobody here can act it is an action that is not allowed and says whose move it is. */
export function stopOf(code: StopCode, params: StopParams = {}, extras: StopExtras = {}): TypedStop {
  const row = STOP_TABLE[code];
  const cause = row.cause(params, extras);
  const { fixer, action: rowAction } = { fixer: row.fixer, action: row.action, ...row.shape?.(params) };
  const action: TaskViewAction = "whose" in rowAction
    ? { id: `waiting.${rowAction.whose}`, label: `Waiting on ${WHOSE[rowAction.whose]}`, allowed: false, whyNot: `This is ${WHOSE[rowAction.whose]}'s move. Ask ${STOP_ASK_WORDS[rowAction.whose]}.` }
    : { ...rowAction, allowed: true };
  return {
    code, params, cause: cause.length > 300 ? `${cause.slice(0, 297)}...` : cause, fixer, action,
    ...(extras.evidence === undefined ? {} : { evidence: extras.evidence.slice(0, 2000) }),
    ...(extras.attempts === undefined ? {} : { attempts: extras.attempts }),
    short: shortOf(code, params),
    ...(stopTriedLines(extras.attempts) === undefined ? {} : { tried: stopTriedLines(extras.attempts)! }),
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

/**
 * B3: the ONE stop of a blocked workflow every surface reads: the typed stop written where the block happened, else the typed stop its stop reason renders as (`workflow.stop`, only while blocked with that reason's own words; a task
 * blocked before the one ceiling by the older words is read by them, `legacyWorkflowStopOf`). Undefined for no stop, and for the task's own limit (the "Keep going?" decision is a planned gate).
 */
export function stopOfWorkflow(workflow: Parameters<typeof workflowStopOf>[0] & { blockStop?: BlockStop | undefined }): TypedStop | undefined {
  return typedStopOf(workflow) ?? typedStopOfReason(workflowStopOf(workflow) ?? legacyWorkflowStopOf(workflow));
}

// ---- the review stop

/** The reasons a review that did not answer can carry (WORKFLOW_REVIEW_FAILURE_REASONS), most telling first: with two reviews failed, the first of these is the one the stop names. */
const REVIEW_REASON_ORDER = ["SESSION_FAILED", "TIMEOUT", "RESPONSE_MISSING", "RESPONSE_TOO_LARGE", "INVALID_JSON", "INVALID_SHAPE", "CANDIDATE_CHANGED", "BASE_UNAVAILABLE", "DIFF_UNAVAILABLE", "USAGE_UNAVAILABLE"] as const;

/**
 * The stop of a review step that ended with a review that did NOT answer (its recorded failure reason), or undefined. A review that answered with findings is a gate (Needs you), never a stop, and a review a person
 * stopped (INTERRUPTED) is not a failure. Read from the typed failure reason the worker recorded, never from any text.
 */
export function reviewStopOf(reports: ReadonlyArray<{ role: string; status: string; failureReason?: string | undefined; usageUnrecorded?: boolean | undefined }>, unanswered?: ReviewUnansweredTests): TypedStop | undefined {
  const failed = reports.filter((report) => (report.status === "UNKNOWN" || report.status === "FAILED") && report.failureReason !== undefined && report.failureReason !== "INTERRUPTED");
  if (failed.length === 0) return undefined;
  const rank = (reason: string | undefined): number => { const at = (REVIEW_REASON_ORDER as readonly string[]).indexOf(reason ?? ""); return at < 0 ? REVIEW_REASON_ORDER.length : at; };
  const [first] = [...failed].sort((left, right) => rank(left.failureReason) - rank(right.failureReason));
  const open = first!.role === "CRITIC" && first!.failureReason === "RESPONSE_MISSING" && unanswered !== undefined && unanswered.count > 0 ? { test: unanswered.first.slice(0, 200), tests: unanswered.count } : {};
  return stopOf("REVIEW_COULD_NOT_RUN", { role: first!.role, reason: first!.failureReason!, ...open, ...(first!.usageUnrecorded === true && first!.failureReason !== "USAGE_UNAVAILABLE" ? { usage: "unrecorded" } : {}) });
}

/** The changed tests the code review was asked about and has not answered on this code: the first one's name, and how many. */
export interface ReviewUnansweredTests { first: string; count: number }

/** The `blockStop` member a block writes (the stop beside the exact reason it was written for), or nothing when the block has no typed stop. */
export const blockStopMember = (reason: string, stop: TypedStop | undefined): { blockStop?: BlockStop } => (stop === undefined ? {} : { blockStop: { reason, stop } });

/** The `blockStop` member of a review that is blocking the step: a review that did not answer is a stop with its true reason; one held back by findings (or by the second review) is a gate and has none. */
export function reviewBlockStop(state: { complete: boolean; failed: boolean; heldBySecond: boolean }, reason: string, reports: ReadonlyArray<{ role: string; status: string; failureReason?: string | undefined; usageUnrecorded?: boolean | undefined }>, unanswered?: ReviewUnansweredTests): { blockStop?: BlockStop } {
  return !state.complete && state.failed && !state.heldBySecond ? blockStopMember(reason, reviewStopOf(reports, unanswered)) : {};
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

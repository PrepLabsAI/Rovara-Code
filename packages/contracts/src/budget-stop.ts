// W-STOP (b): a run that a spending limit stopped says which limit in a typed `stop: { limit }` beside its error text, from the worker to the broker, and nothing reads the text to find out. `limit` is a string union
// (the limits that have words, `BUDGET_LIMIT_KINDS`, plus `other` for a stop no customer-set limit explains: an agent's, a chain's, a reviewer's ceiling, an eval stage's own budget, or a limit this release does not know) so the
// limits table (LIMITS-1) can extend it. The words of every kind come from one function (`stopReasonWords`, stop-reason.ts).
import { z } from "zod";
import { BUDGET_LIMIT_KINDS, type BudgetLimitKind } from "./limit-words.js";
import { formatUsdMicros } from "./model-egress/cost.js";
import { isMoneyMicros, limitAmountWords, nextStepAmountWords, spentAmountWords, spentOfLimitWords, withFigureWords } from "./money-words.js";
import { STOP_REASON_KINDS, stopReasonWords } from "./stop-reason.js";

/** B3: every kind a stop reason names (stop-reason.ts): the spending limits, the pauses that are no limit, and `other`. The field keeps its W-STOP name `limit`, so every reader and record of it stays valid. */
export const STOP_LIMITS = STOP_REASON_KINDS;
export type StopLimit = (typeof STOP_LIMITS)[number];
export const StopLimitSchema = z.enum(STOP_LIMITS);
/**
 * `overMicros`: a call on the customer's OWN key is checked after it runs (OPENROUTER-LIVE), so a limit can be passed by what that call really cost; the gateway says by how much (`error.overMicros`, spent minus the limit) and
 * the stop carries it, so the words can say it ("went $X over"). Optional and additive: a reader that does not know it reads the limit alone (and an older broker shows the generic words).
 */
export interface Stop { limit: StopLimit; overMicros?: number; /** PRICING-REVIEW-1202 PR2: what the task had spent and the limit it was held to when it stopped (micro-dollars), only for the task's own limits (`task`, `project_task`): the words then say "($4.98 spent of $5.00)". Both or neither. */ spentMicros?: number; limitMicros?: number;
  /** TODAY-SPEED 1214: what the NEXT step would have cost (micro-dollars, an estimate), when the stop came from that estimate BEFORE anything was spent (the pre-call check refused a call that could carry the task past its limit). Only with the task's own figures; absent for a stop that real spend reached. */ nextMicros?: number }
/** The limits whose figures a person may be shown with the stop: the task's own (a company's or a person's month is not that task's to know, Z160). */
export const STOP_FIGURE_LIMITS: readonly StopLimit[] = ["task", "project_task", "keep_going"];
/** The most an over-limit figure may be (a safe, believable bound: $1,000,000 in micro-dollars). */
export const STOP_OVER_MAX_MICROS = 1_000_000_000_000;
const validOver = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= STOP_OVER_MAX_MICROS;

const isStopLimit = (value: unknown): value is StopLimit => typeof value === "string" && (STOP_LIMITS as readonly string[]).includes(value);
const isBudgetLimitKind = (value: unknown): value is BudgetLimitKind => typeof value === "string" && (BUDGET_LIMIT_KINDS as readonly string[]).includes(value);

/** The stop a worker's result carries, read tolerantly: a limit this release does not know is `other` (still a stop), and anything that is not a stop with a limit is none. */
export function readStop(value: unknown): Stop | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const { limit, overMicros, spentMicros, limitMicros, nextMicros } = value as { limit?: unknown; overMicros?: unknown; spentMicros?: unknown; limitMicros?: unknown; nextMicros?: unknown };
  if (typeof limit !== "string") return undefined;
  const kind = isStopLimit(limit) ? limit : "other";
  const figures = STOP_FIGURE_LIMITS.includes(kind) && isMoneyMicros(spentMicros) && isMoneyMicros(limitMicros) ? { spentMicros, limitMicros, ...(isMoneyMicros(nextMicros) && nextMicros > 0 ? { nextMicros } : {}) } : {};
  return validOver(overMicros) && kind !== "other" ? { limit: kind, overMicros, ...figures } : { limit: kind, ...figures };
}

/** The stop a run-side scope stands for (the model runtime's `ModelBudgetScope`): a limit a customer sets keeps its name, any other scope is `other`. */
export const stopLimitOfScope = (scope: string | undefined): StopLimit => (isBudgetLimitKind(scope) ? scope : "other");

/** The words a stop ends a run with: its limit's own, or the generic ones for `other`. */
export const stopWords = (stop: Stop): string => (stop.overMicros === undefined ? withFigureWords(stopReasonWords(stop.limit), STOP_FIGURE_LIMITS.includes(stop.limit) ? spentOfLimitWords(stop.spentMicros, stop.limitMicros) : undefined) : afterSpendWords(stop.limit, stop.overMicros));

/**
 * The line a task held at its own spending limit says on the task page, Slack and Linear (beta 2026-12-13: "The task is blocked. Retry it, or ask for changes." never named the limit): "Stopped: reached this task's $0.10 spending limit
 * (spent $0.03)." The limit and the spend are the task's own figures (to the nearest cent; spend under half a cent says "under $0.01", never "$0.00") and are shown only to a reader who may see them (`showFigures`); anyone else, and a stop
 * with no figures, reads "Stopped: reached this task's spending limit." Planning's own allowance says so.
 */
export function limitStopHeadline(stop: Stop | undefined, showFigures: boolean): string {
  if (stop?.limit === "planning") return "Stopped: planning reached its spending limit.";
  const limit = showFigures ? limitAmountWords(stop?.limitMicros) : undefined, spent = showFigures ? spentAmountWords(stop?.spentMicros) : undefined;
  // TODAY-SPEED 1214 (beta retest: "reached this task's $0.10 spending limit (spent under $0.01)" contradicted itself): a stop the estimate made before anything was spent says so, and what the next step would cost, never a "reached" with almost nothing spent.
  if (stop?.nextMicros !== undefined) {
    const next = showFigures ? nextStepAmountWords(stop.nextMicros) : undefined;
    return `Stopped before starting: this task's ${limit === undefined ? "spending " : `${limit} `}limit is below what the next step would cost${next === undefined ? "" : ` (${next})`}.`;
  }
  return `Stopped: reached this task's ${limit === undefined ? "" : `${limit} `}spending limit${limit === undefined || spent === undefined ? "" : ` (spent ${spent})`}.`;
}

/** What to do about a limit that was passed (the tail of the over-limit words), per limit a customer sets. */
const AFTER_SPEND_ACTION: Readonly<Partial<Record<StopLimit, string>>> = {
  task: "Close it, or start a new task.",
  keep_going: "Open the decision \"Keep going?\" to add more, or close the task.",
  project: "A company owner or admin can raise it on Spending limits; then choose Continue to resume.",
  org: "A company owner or admin can raise it on Spending limits; then choose Continue to resume.",
  member: "A company owner or admin can raise it on Spending limits; then choose Continue to resume.",
  upkeep: "A company owner or admin can raise it on Spending limits.",
  project_task: "A project admin, or a company owner or admin, can raise it in the project's settings.",
};
/**
 * The words a run ends with when a call on the customer's own key passed a limit (the call is checked after it runs, so its cost was not known in advance): the task's own limit says the task went over it; the others say
 * the limit was passed by the last call. The figure is rounded UP to the cent. A limit with no such words (`other`, the install's day limit) keeps its generic words.
 */
export function afterSpendWords(limit: StopLimit, overMicros: number): string {
  const action = AFTER_SPEND_ACTION[limit];
  if (action === undefined || !validOver(overMicros)) return stopReasonWords(limit);
  const amount = formatUsdMicros(overMicros);
  return limit === "task" || limit === "keep_going"
    ? `Stopped: this task went ${amount} over its limit because the last call's cost wasn't known in advance. ${action}`
    : `Stopped: your limit was passed by ${amount} by the last call, whose cost wasn't known in advance. ${action}`;
}

/**
 * Whether `words` are a stop's words: the current ones, or the ones written before 2026-12-13, which read a spend under half a cent as "about $0.00 spent of $0.10" (now "under $0.01 spent of $0.10"). A task blocked by the old words
 * (or a worker that still writes them) is still read as that stop, never stranded.
 */
export const sameStopWords = (words: string | undefined, stop: Stop, current: string = stopWords(stop)): boolean =>
  words !== undefined && (words === current || words === current.replace("(under $0.01 spent of", "(about $0.00 spent of"));

/**
 * The stop a blocked workflow carries (`workflow.stop`), read tolerantly: only while the step is BLOCKED with that stop's own words (`blockReason`). A workflow that moved on, or was blocked again for another reason, has none,
 * whatever a record left behind says. Every writer and reader of the field goes through this, so a stale stop is never shown.
 */
export function workflowStopOf(workflow: { state: string; blockReason?: string | undefined; stop?: { limit: string; overMicros?: number | undefined; spentMicros?: number | undefined; limitMicros?: number | undefined; nextMicros?: number | undefined } | undefined }): Stop | undefined {
  const stop = readStop(workflow.stop);
  return stop !== undefined && workflow.state === "BLOCKED" && sameStopWords(workflow.blockReason, stop) ? stop : undefined;
}

/**
 * The words the task's own limit stop and the planning stop were blocked with BEFORE the one task ceiling, which a task blocked then still carries (`blockReason`). The words of both changed with the ceiling (a task's limit is now raised
 * by the decision "Keep going?", not on Spending limits), so a task blocked by the old words no longer matches `stopWords`; `legacyWorkflowStopOf` reads it by these, so it is answered by the same card instead of stranded.
 */
const LEGACY_TASK_ACTION = "A project admin, or a company owner or admin, can raise it on Spending limits; then choose Continue to resume.";
const LEGACY_PLANNING_WORDS = "Stopped: planning needs more than expected. Open the decision \"Planning needs more than expected\" to allow more, or close the task.";
function legacyStopWords(stop: Stop): string | undefined {
  if (stop.limit === "planning") return LEGACY_PLANNING_WORDS;
  if (stop.limit !== "task") return undefined;
  if (stop.overMicros !== undefined) return afterSpendWords("task", stop.overMicros).replace(AFTER_SPEND_ACTION.task!, LEGACY_TASK_ACTION);
  return withFigureWords(`Stopped: this task reached its own spending limit. ${LEGACY_TASK_ACTION}`, spentOfLimitWords(stop.spentMicros, stop.limitMicros));
}
/** The task-limit or planning stop of a workflow blocked by the words those stops had before the one ceiling (see `legacyStopWords`); undefined for any other block. */
export function legacyWorkflowStopOf(workflow: { state: string; blockReason?: string | undefined; stop?: { limit: string; overMicros?: number | undefined; spentMicros?: number | undefined; limitMicros?: number | undefined; nextMicros?: number | undefined } | undefined }): Stop | undefined {
  const stop = readStop(workflow.stop);
  return stop !== undefined && workflow.state === "BLOCKED" && sameStopWords(workflow.blockReason, stop, legacyStopWords(stop)) ? stop : undefined;
}

/** A stop's words as the sentence that follows "Rovara stopped this run.": a leading "Stopped: " is dropped (the line already says it) and the first letter is a capital. The worker writes it and the broker's check for a line already said uses it. */
export const stopSentence = (words: string): string => {
  const rest = words.trim().replace(/^Stopped:\s*/u, "");
  return rest.charAt(0).toUpperCase() + rest.slice(1);
};

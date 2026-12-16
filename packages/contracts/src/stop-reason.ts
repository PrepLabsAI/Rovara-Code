// B3 (Batch B, one typed stop reason end to end): the stop reasons that are NOT a spending limit but travel and are stored the same way as one (the W-STOP `Stop`, `{ limit, ...figures }`, whose `limit` field is the reason's KIND).
// A source names the kind as data (the worker's terminal `stop`, the admission refusal's `stop`, the broker's own run stop); the broker keeps it on the operation and the step; every surface renders it from the ONE table
// (typed-stop-words.ts `STOP_REASON_ROWS`, `typedStopOfReason`) and the ONE words function here (`stopReasonWords`). Nothing reads the words back into a kind (the narrow fallbacks for older records are named where they live).
//
// ADDING A KIND (L2 money states plug in here or in BUDGET_LIMIT_KINDS): one value in the list, one sentence in the words table, and one row in `STOP_REASON_ROWS`. The row table is a `Record` over every kind, so the build fails
// until the row is written; the exhaustive table test (tests/contract/stop-reason-surfaces.test.ts) then renders the new kind on every surface.
import { BUDGET_LIMIT_KINDS, budgetExhaustedWords } from "./limit-words.js";
import { COMPANY_LIMIT_NOT_SET_MESSAGE, ROVARA_AI_NOT_CONFIRMED_MESSAGE } from "./gateway-stops.js";
import { RUN_PRICE_REFUSED_MESSAGE, RUN_PRICE_ROSE_MESSAGE } from "./run-price-rose.js";

/** The install's Rovara AI is paused by the operator (`ROVARA_AI_PAUSED_MESSAGE` in model-sources.ts: the same sentence, kept here so this module imports no model code). A test keeps the two equal. */
export const AI_PAUSED_WORDS = "Rovara's AI is paused on this install. Your work is safe; try again later or use your own AI source.";
/** The staff emergency stop (hosted admission's `install_paused`): new AI work is paused on the install. Not a spending limit, so it never says "limit" and never links to Spending limits. */
export const INSTALL_PAUSED_WORDS = "Rovara has paused new AI work for maintenance. Try again later.";
/** A run stopped because its spend could not be read as dollars (fails closed). */
export const SPEND_UNKNOWN_STOP_REASON = "Stopped: this task's spending could not be worked out";
/** A run that did not start because a read of the gateway FAILED (the pricing service did not answer). Nothing about the task's spending went wrong, so the words say nothing about spending or limits. */
export const SPEND_READ_FAILED_STOP_REASON = "Rovara couldn't reach its pricing service, so this run didn't start. Try again.";

/**
 * The kinds of stop that pause a run like a limit does (the run ends, Continue or Retry resumes it) but are no spending limit a customer sets: the operator's pause of Rovara AI (`ai_paused`) and the emergency stop
 * (`install_paused`), the gateway's fixed company stops (`limit_not_set`, `ai_not_confirmed`), the run's price grant no longer fitting (`price_rose`, `price_changed`), and the two money reads that fail closed
 * (`spend_unknown`, `spend_read_failed`: Rovara's side, with an incident ref).
 */
export const STOP_PAUSE_KINDS = ["ai_paused", "install_paused", "limit_not_set", "ai_not_confirmed", "price_rose", "price_changed", "spend_unknown", "spend_read_failed"] as const;
export type StopPauseKind = (typeof STOP_PAUSE_KINDS)[number];

/** Every kind a stop reason can name (the limits, the pauses above, and `other`: a limit no customer sets, or one this release does not know). */
export const STOP_REASON_KINDS = [...BUDGET_LIMIT_KINDS, ...STOP_PAUSE_KINDS, "other"] as const;
export type StopReasonKind = (typeof STOP_REASON_KINDS)[number];

const PAUSE_WORDS: Readonly<Record<StopPauseKind, string>> = Object.freeze({
  ai_paused: AI_PAUSED_WORDS,
  install_paused: INSTALL_PAUSED_WORDS,
  limit_not_set: COMPANY_LIMIT_NOT_SET_MESSAGE,
  ai_not_confirmed: ROVARA_AI_NOT_CONFIRMED_MESSAGE,
  price_rose: RUN_PRICE_ROSE_MESSAGE,
  price_changed: RUN_PRICE_REFUSED_MESSAGE,
  spend_unknown: SPEND_UNKNOWN_STOP_REASON,
  spend_read_failed: SPEND_READ_FAILED_STOP_REASON,
});

export const isStopPauseKind = (value: unknown): value is StopPauseKind => typeof value === "string" && (STOP_PAUSE_KINDS as readonly string[]).includes(value);
/**
 * Whether a run's end stopped at a budget (a spending limit, or `other`: a budget no customer sets), as opposed to a pause that is no limit (the emergency stop, paused AI, a failed money read, a moved price). A reader that treats
 * "the run had a stop" as "it reached its cap" (the design review's `stopped_at_cap`, the plan check's "stopped") asks this, so a pause is never told as a cap.
 */
export const isBudgetStop = (stop: { limit: string } | undefined): boolean => stop !== undefined && !isStopPauseKind(stop.limit);

/** The words a run stopped for `kind` ends with (and the step is blocked with): a pause's own sentence, a limit's own words, or the generic budget words for any other kind. The ONE place a stop reason becomes its sentence. */
export const stopReasonWords = (kind: string | undefined): string => (isStopPauseKind(kind) ? PAUSE_WORDS[kind] : budgetExhaustedWords(kind));

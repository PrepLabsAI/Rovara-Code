// W-STOP (b): a run that a spending limit stopped says which limit in a typed `stop: { limit }` beside its error text, from the worker to the broker, and nothing reads the text to find out. `limit` is a string union
// (the limits that have words, `BUDGET_LIMIT_KINDS`, plus `other` for a stop no customer-set limit explains: an agent's, a chain's, a reviewer's ceiling, an eval stage's own budget, or a limit this release does not know) so the
// limits table (LIMITS-1) can extend it. The words of every limit come from one table (`budgetExhaustedWords`).
import { z } from "zod";
import { BUDGET_LIMIT_KINDS, budgetExhaustedWords, type BudgetLimitKind } from "./developer-tasks-node.js";

export const STOP_LIMITS = [...BUDGET_LIMIT_KINDS, "other"] as const;
export type StopLimit = (typeof STOP_LIMITS)[number];
export const StopLimitSchema = z.enum(STOP_LIMITS);
export interface Stop { limit: StopLimit }

const isStopLimit = (value: unknown): value is StopLimit => typeof value === "string" && (STOP_LIMITS as readonly string[]).includes(value);
const isBudgetLimitKind = (value: unknown): value is BudgetLimitKind => typeof value === "string" && (BUDGET_LIMIT_KINDS as readonly string[]).includes(value);

/** The stop a worker's result carries, read tolerantly: a limit this release does not know is `other` (still a stop), and anything that is not a stop with a limit is none. */
export function readStop(value: unknown): Stop | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const limit = (value as { limit?: unknown }).limit;
  if (typeof limit !== "string") return undefined;
  return { limit: isStopLimit(limit) ? limit : "other" };
}

/** The stop a run-side scope stands for (the model runtime's `ModelBudgetScope`): a limit a customer sets keeps its name, any other scope is `other`. */
export const stopLimitOfScope = (scope: string | undefined): StopLimit => (isBudgetLimitKind(scope) ? scope : "other");

/** The words a stop ends a run with: its limit's own, or the generic ones for `other`. */
export const stopWords = (stop: Stop): string => budgetExhaustedWords(stop.limit);

/**
 * The stop a blocked workflow carries (`workflow.stop`), read tolerantly: only while the step is BLOCKED with that stop's own words (`blockReason`). A workflow that moved on, or was blocked again for another reason, has none,
 * whatever a record left behind says. Every writer and reader of the field goes through this, so a stale stop is never shown.
 */
export function workflowStopOf(workflow: { state: string; blockReason?: string | undefined; stop?: { limit: string } | undefined }): Stop | undefined {
  const stop = readStop(workflow.stop);
  return stop !== undefined && workflow.state === "BLOCKED" && workflow.blockReason === stopWords(stop) ? stop : undefined;
}

/** A stop's words as the sentence that follows "Rovara stopped this run.": a leading "Stopped: " is dropped (the line already says it) and the first letter is a capital. The worker writes it and the broker's check for a line already said uses it. */
export const stopSentence = (words: string): string => {
  const rest = words.trim().replace(/^Stopped:\s*/u, "");
  return rest.charAt(0).toUpperCase() + rest.slice(1);
};

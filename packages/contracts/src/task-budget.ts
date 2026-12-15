// How the refusal that a task has spent its own AI-budget cap begins (ruling R35); the worker tells the task scope from the member's by it.
// Split out of Cloud's org-budget-node.ts: the budget engine and its caps stay Cloud-only, only the words travel.

/** How the refusal that a task has spent its own cap begins (ruling R35). */
export const TASK_BUDGET_EXCEEDED_PREFIX = "This task has used its AI budget";

/**
 * How the refusal that the company has reached its DAY's spending limit on this install begins (admission's `company_day_cap`). The worker tells it from the company's month (`ORG_BUDGET_EXCEEDED` carries both) by it, the way it
 * tells the task's own limit by `TASK_BUDGET_EXCEEDED_PREFIX`, so the day cap is worded as the day's limit and never as the monthly one (beta 2026-12-15).
 */
export const COMPANY_DAY_CAP_PREFIX = "This company has reached today's spending limit";

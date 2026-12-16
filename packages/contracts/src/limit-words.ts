// The words of every spending limit a run is stopped at (moved here from developer-tasks-node.ts by B3, unchanged): a leaf module, so the typed stop words table and the stop reason module can read them without an import cycle.
// Browser-safe.
import { CUSTOMER_SOURCE_HELD_WORDS, CUSTOMER_SOURCE_STOP_WORDS } from "./customer-source-stop.js";

/**
 * Task 16: what a task says when its AI budget ran out and the limit is not named (an agent's, a chain's or a testing allowance, or a refusal that does not say which); the broker reads the category from it.
 * A refusal that names its limit ends with that limit's own words (`budgetExhaustedWords`); which limit stopped a run travels as a typed `stop` (budget-stop.ts), never read back out of these words.
 */
export const BUDGET_EXHAUSTED_FAILURE_MESSAGE = "Stopped: the AI budget for this task ran out. Raise the budget and choose Continue to resume.";

/**
 * Lead 4 TA12: which limit a stopped run reached. The first four are the gateway's refusals (Key= task, Project= project month, Team= company month, User= the person's month); `company_day` is the install's
 * own day limit. W-STOP adds `upkeep` (nightly upkeep's own monthly limit, the gateway's `Upkeep=` refusal) and `project_task` (the project's per-task limit, which lowers the task cap: the broker's own stop, worded the same
 * when a start is refused and when a run is stopped). Fixed words only, so a customer can tell which limit and what to do, never a figure of ours.
 */
export const BUDGET_LIMIT_KINDS = ["task", "project", "org", "member", "company_day", "upkeep", "project_task", "planning", "keep_going", "rovara_allowance", "customer_source", "customer_source_held"] as const;
export type BudgetLimitKind = typeof BUDGET_LIMIT_KINDS[number];
/** AI-ALLOWANCE 1214: what a task paused at the company's used-up Rovara AI allowance says on the task page, Today, Slack and Linear. */
export const ROVARA_AI_ALLOWANCE_STOP_WORDS = "Stopped: your company has used its Rovara AI allowance. The work so far is kept. Connect your own AI key in Admin, Models and spending, then choose Continue to resume.";
/** The project's per-task limit, in one sentence for the start's refusal and the run's stop alike (the words the start's refusal has always had). */
export const PROJECT_TASK_CAP_WORDS = "This task has reached its project's per-task spending limit. A project admin, or a company owner or admin, can raise it in the project's settings.";
const BUDGET_LIMIT_WORDS: Readonly<Record<BudgetLimitKind, string>> = {
  // The task's own limit (the gateway's task row: the task's limit, bounded by the company's per-task hard cap and the install's safety net). The worker says these words when that row refuses; where a card can still raise the
  // limit, the broker blocks the step with the "Keep going?" stop instead, so these words stand only where nothing can raise it (no Spending limits, no Continue).
  task: "Stopped: this task reached its own spending limit. Close it, or start a new task.",
  project: "Stopped: this project reached its monthly AI spending limit. A company owner or admin can raise it on Spending limits; then choose Continue to resume.",
  org: "Stopped: your company reached its monthly AI spending limit. A company owner or admin can raise it on Spending limits; then choose Continue to resume.",
  member: "Stopped: your monthly AI spending limit was reached. A company owner or admin can raise it on Spending limits; then choose Continue to resume.",
  company_day: "Stopped: your company reached today's AI spending limit. It starts again tomorrow (UTC); until then, ask whoever runs the install to raise it. Then choose Continue to resume.",
  upkeep: "Stopped: this project's nightly upkeep reached its monthly spending limit. It starts again next month, or a company owner or admin can raise it on Spending limits.",
  project_task: PROJECT_TASK_CAP_WORDS,
  // The task reached its limit (the task ceiling, or what an answer to "Keep going?" added to it): the stop names the decision, which is where more is allowed. No figure here: a member reads these words too.
  keep_going: "Stopped: this task reached its spending limit. Open the decision \"Keep going?\" to add more, or close the task.",
  // Kept so a task stopped before the one ceiling replaced the planning allowance still reads: the same decision answers it.
  planning: "Stopped: planning needs more than expected. Open the decision \"Keep going?\" to allow more, or close the task.",
  // AI-ALLOWANCE 1214: the company's one-time Rovara AI allowance is used up (the gateway's `allowance` row). A pause, not a failure: the work is kept, and once the company's own AI key is connected the task continues on it.
  rovara_allowance: ROVARA_AI_ALLOWANCE_STOP_WORDS,
  // GATEWAY-LIMIT-1215: the gateway paused the project's use of the company's own AI account. Not a limit anyone raises.
  customer_source: CUSTOMER_SOURCE_STOP_WORDS,
  // The same pause when it does not end by itself (OpenRouter, an unexpected write): until Rovara's team clears it.
  customer_source_held: CUSTOMER_SOURCE_HELD_WORDS,
};
const isBudgetLimitKind = (value: unknown): value is BudgetLimitKind => typeof value === "string" && (BUDGET_LIMIT_KINDS as readonly string[]).includes(value);
/** The words a run stopped at `limit` ends with; any other scope (an agent's, a chain's, a testing allowance) or none: the generic words. */
export const budgetExhaustedWords = (limit: string | undefined): string => (isBudgetLimitKind(limit) ? BUDGET_LIMIT_WORDS[limit] : BUDGET_EXHAUSTED_FAILURE_MESSAGE);


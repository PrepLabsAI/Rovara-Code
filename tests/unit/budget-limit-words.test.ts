// Lead 4 TA12: a run stopped at a spending limit ends with the words of THAT limit (task, project month, company month, person month, company day) and what to do, never the one generic sentence for all.
import { describe, expect, it } from "vitest";
import { BUDGET_EXHAUSTED_FAILURE_MESSAGE, BUDGET_LIMIT_KINDS, budgetExhaustedWords } from "@agentx/contracts";
import { ModelBudgetExhaustedError, budgetExhaustedFromMarker } from "../../packages/model-runtime/src/index.js";
import { budgetScopeOfProxyBody, budgetExhaustedMarker } from "../../packages/model-runtime/src/budget.js";
import { failedTurn } from "../../packages/worker/src/session-events.js";
import { SPEND_UNKNOWN_STOP_REASON, spendStopReason } from "../../packages/broker/src/core/task-flow/money-stop.js";

const WORDS = {
  // The task's own limit, as the worker and a stop no card can raise say it (no Spending limits, no Continue); a stop a card can raise is the keep_going stop.
  task: "Stopped: this task reached its own spending limit. Close it, or start a new task.",
  project: "Stopped: this project reached its monthly AI spending limit. A company owner or admin can raise it on Spending limits; then choose Continue to resume.",
  org: "Stopped: your company reached its monthly AI spending limit. A company owner or admin can raise it on Spending limits; then choose Continue to resume.",
  member: "Stopped: your monthly AI spending limit was reached. A company owner or admin can raise it on Spending limits; then choose Continue to resume.",
  company_day: "Stopped: your company reached today's AI spending limit. It starts again tomorrow (UTC); until then, ask whoever runs the install to raise it. Then choose Continue to resume.",
  // W-STOP: nightly upkeep's own monthly limit, and the project's per-task limit (the same sentence the start's refusal says).
  upkeep: "Stopped: this project's nightly upkeep reached its monthly spending limit. It starts again next month, or a company owner or admin can raise it on Spending limits.",
  project_task: "This task has reached its project's per-task spending limit. A project admin, or a company owner or admin, can raise it in the project's settings.",
  // The task reached its limit: the words name the decision card (never Spending limits, never a figure), and "planning" is the same card for a task stopped before the one ceiling.
  keep_going: "Stopped: this task reached its spending limit. Open the decision \"Keep going?\" to add more, or close the task.",
  planning: "Stopped: planning needs more than expected. Open the decision \"Keep going?\" to allow more, or close the task.",
  // AI-ALLOWANCE 1214: the company's one-time Rovara AI allowance is used up: the work is kept, and the company's own AI key continues it.
  rovara_allowance: "Stopped: your company has used its Rovara AI allowance. The work so far is kept. Connect your own AI key in Admin, Models and spending, then choose Continue to resume.",
  // GATEWAY-LIMIT-1215: the gateway paused the project's use of the company's own AI account: not a limit, nothing to raise, it ends by itself.
  customer_source: "Stopped: a call on your company's own AI account cost more than the most Rovara reserved for it, so Rovara paused this project's use of that account until a company owner or admin chooses Continue. No spending limit was reached. An owner or admin can choose Continue to resume.",
  customer_source_held: "Stopped: a call on your company's own AI account was billed in a way Rovara did not reserve for, so Rovara paused this project's use of that account until Rovara's team clears it. No spending limit was reached. Choose Continue to resume once it is cleared.",
} as const;

describe("the words a spent limit ends a run with", () => {
  it("each limit has its own fixed sentence, naming the limit and what to do", () => {
    expect([...BUDGET_LIMIT_KINDS].sort()).toEqual(Object.keys(WORDS).sort());
    for (const kind of BUDGET_LIMIT_KINDS) expect(budgetExhaustedWords(kind)).toBe(WORDS[kind]);
    expect(new Set(BUDGET_LIMIT_KINDS.map((kind) => budgetExhaustedWords(kind))).size).toBe(BUDGET_LIMIT_KINDS.length);
    for (const kind of ["project", "org", "member", "upkeep"] as const) expect(budgetExhaustedWords(kind)).toContain("Spending limits");
  });

  it("a scope no customer sets, or none, keeps the generic words", () => {
    for (const scope of ["agent", "chain", "test", "reviewer", "stage", "other", "", undefined, "constructor", "__proto__"]) expect(budgetExhaustedWords(scope)).toBe(BUDGET_EXHAUSTED_FAILURE_MESSAGE);
  });

  it("the gateway's refusal ends the run with the words of the limit it names (Key=, Project=, Team=, User=)", () => {
    for (const [message, scope] of [["Budget has been exceeded! Key=task", "task"], ["Budget has been exceeded! Project=p", "project"], ["Budget has been exceeded! Team=t", "org"], ["ExceededBudget: User=u", "member"]] as const) {
      const body = JSON.stringify({ error: { type: "budget_exceeded", message } });
      // The words alone decide only for a gateway that sends no limit (kept one release).
      expect(budgetScopeOfProxyBody(422, body)).toBe(scope);
      // The stream carries the scope as a marker; the worker's turn turns it into the run's error with that limit's words.
      const marker = budgetExhaustedMarker(scope);
      expect(budgetExhaustedFromMarker(marker)?.message).toBe(WORDS[scope]);
      expect(failedTurn({ stopReason: "error", errorMessage: marker })?.message).toBe(WORDS[scope]);
      expect(new ModelBudgetExhaustedError(scope).message).toBe(WORDS[scope]);
    }
    expect(failedTurn({ stopReason: "error", errorMessage: budgetExhaustedMarker("agent") })?.message).toBe(BUDGET_EXHAUSTED_FAILURE_MESSAGE);
  });

  it("a run stopped by its task's cap and one stopped by the company's day say which, and spend that could not be read keeps its own words", () => {
    expect(spendStopReason("task_cap")).toBe(WORDS.task);
    expect(spendStopReason("company_day_cap")).toBe(WORDS.company_day);
    // W-STOP: the project's per-task limit is its own stop, with the words the start's refusal uses.
    expect(spendStopReason("project_task_cap")).toBe(WORDS.project_task);
    expect(spendStopReason("spend_unknown")).toBe(SPEND_UNKNOWN_STOP_REASON);
  });
});

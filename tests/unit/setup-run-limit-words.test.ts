// W-STOP (b): a setup run that a spending limit stopped ends naming THAT limit (from the typed stop, or the summary's limit), not "the setup run's own limit"; the text of an error is no longer read as a stop.
import { describe, expect, it } from "vitest";
import { BUDGET_EXHAUSTED_FAILURE_MESSAGE, budgetExhaustedWords } from "@agentx/contracts";
import { SETUP_AGENT_FAILURES, resultOf, type SetupAgentEndOutcome } from "../../packages/broker/src/core/environment/run-state.js";

const task = { startingRevision: 1 };
const operation = { kind: "task" };
const repositories = { names: [], urls: {} };
const outcome = (over: Partial<SetupAgentEndOutcome>): SetupAgentEndOutcome => ({ status: "FAILED", result: undefined, error: undefined, repositories, ...over });
const summary = (over: Record<string, unknown> = {}) => ({ stop: "budget_used", commandsRun: 3, spendCents: 120, elapsedMs: 60_000, hostAsks: 0, partial: true, ...over });

describe("how a setup run's end names the limit that stopped it", () => {
  it("a failed run the gateway stopped at the company's month ends budget_used with the company limit's words, never the run's own", () => {
    const result = resultOf(task, operation, outcome({ error: "the model call failed", stop: { limit: "org" } }));
    expect(result).toMatchObject({ status: "failed", stop: "budget_used", failure: budgetExhaustedWords("org") });
    expect(result).not.toMatchObject({ failure: SETUP_AGENT_FAILURES.budget_used });
  });

  it("a run with no typed stop is not a budget stop, whatever its error text says (the text is no longer matched)", () => {
    for (const error of [budgetExhaustedWords("org"), BUDGET_EXHAUSTED_FAILURE_MESSAGE, budgetExhaustedWords("task")]) {
      expect(resultOf(task, operation, outcome({ error }))).toMatchObject({ status: "failed", stop: "infrastructure", failure: SETUP_AGENT_FAILURES.infrastructure });
    }
  });

  it("a stop whose limit has no words of its own (a reviewer's ceiling, an unknown limit) ends with the generic budget words", () => {
    expect(resultOf(task, operation, outcome({ stop: { limit: "other" } }))).toMatchObject({ stop: "budget_used", failure: BUDGET_EXHAUSTED_FAILURE_MESSAGE });
  });

  it("a run that was cancelled is a person's or the system's stop, never a budget one, even when a stop rides on it", () => {
    expect(resultOf(task, operation, outcome({ status: "CANCELLED", stop: { limit: "org" } }))).toMatchObject({ status: "failed", stop: "infrastructure" });
  });

  it("a run that ended itself with a limit stop and no proposal names the limit its summary carries; with none, the run's own limit", () => {
    expect(resultOf(task, operation, outcome({ status: "SUCCEEDED", result: { setupRunSummary: summary({ limit: "org" }) } }))).toMatchObject({ status: "failed", stop: "budget_used", failure: budgetExhaustedWords("org") });
    expect(resultOf(task, operation, outcome({ status: "SUCCEEDED", result: { setupRunSummary: summary() } }))).toMatchObject({ status: "failed", stop: "budget_used", failure: SETUP_AGENT_FAILURES.budget_used });
  });
});

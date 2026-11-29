// W-STOP (b): the typed stop on an operation's result. `stop.limit` is a string union (BUDGET_LIMIT_KINDS plus `other`) that the limits table (LIMITS-1) can extend; it is read tolerantly (a value this release does not know reads
// as `other`, never as a failure), and its words come from the one table (`budgetExhaustedWords`).
import { describe, expect, it } from "vitest";
import { BUDGET_EXHAUSTED_FAILURE_MESSAGE, BUDGET_LIMIT_KINDS, STOP_LIMITS, budgetExhaustedWords, readStop, stopLimitOfScope, stopWords } from "../../packages/contracts/src/index.js";
import { ModelBudgetExhaustedError } from "../../packages/model-runtime/src/budget.js";

describe("the typed stop", () => {
  it("is every limit that has words, and `other` for the one that has none", () => {
    expect([...STOP_LIMITS]).toEqual([...BUDGET_LIMIT_KINDS, "other"]);
    for (const limit of BUDGET_LIMIT_KINDS) expect(stopWords({ limit })).toBe(budgetExhaustedWords(limit));
    expect(stopWords({ limit: "other" })).toBe(BUDGET_EXHAUSTED_FAILURE_MESSAGE);
  });

  it("reads a worker's stop tolerantly: a limit it does not know is `other`, and anything that is not a stop is none", () => {
    expect(readStop({ limit: "org" })).toEqual({ limit: "org" });
    expect(readStop({ limit: "company_day", extra: 1 })).toEqual({ limit: "company_day" });
    expect(readStop({ limit: "from-the-future" })).toEqual({ limit: "other" });
    for (const value of [undefined, null, "org", 7, {}, { limit: 3 }, []]) expect(readStop(value)).toBeUndefined();
  });

  it("names the stop of a run-side scope: the limits a customer sets keep their name, any other scope is `other`", () => {
    for (const scope of ["org", "member", "task", "project", "upkeep"]) expect(stopLimitOfScope(scope)).toBe(scope);
    for (const scope of ["agent", "chain", "test", "reviewer", "stage", "other", "", undefined, "constructor"]) expect(stopLimitOfScope(scope)).toBe("other");
  });

  it("rides on the error a spent budget makes, so a wrapper that keeps the error keeps the stop", () => {
    expect(new ModelBudgetExhaustedError("org").stop).toEqual({ limit: "org" });
    expect(new ModelBudgetExhaustedError("agent").stop).toEqual({ limit: "other" });
  });
});

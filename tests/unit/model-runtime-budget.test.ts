import { describe, expect, it } from "vitest";
import { BUDGET_EXHAUSTED_FAILURE_MESSAGE } from "@agentx/contracts";
import { ModelBudgetExhaustedError, budgetExhaustedFromMarker, budgetExhaustedMarker, budgetScopeOfProxyBody } from "../../packages/model-runtime/src/budget.js";
describe("model gateway budget refusal", () => {
  it.each([
    [422, '{"error":{"type":"budget_exceeded","message":"Budget has been exceeded! Team=x"}}', "org"],
    [422, '{"error":{"type":"budget_exceeded","message":"ExceededBudget: User=x"}}', "member"],
    [422, '{"error":{"type":"budget_exceeded","message":"Budget has been exceeded! Key=x"}}', "task"],
    [400, '{"error":{"type":"budget_exceeded","message":"Budget has been exceeded! Team=x"}}', undefined],
    [422, "{", undefined], [422, "null", undefined], [422, "{}", undefined], [422, '{"error":null}', undefined],
    [422, '{"error":{"message":"Budget has been exceeded! Team=x"}}', undefined],
    [422, '{"error":{"type":"budget_exceeded","message":5}}', undefined],
    [422, '{"error":{"type":"budget_exceeded","message":"unknown"}}', undefined],
  ] as const)("golden: preserves the existing response classification (%s, %s)", (status, body, expected) => {
    expect(budgetScopeOfProxyBody(status, body)).toBe(expected);
  });
  it("recognizes the project cap without keeping the project or credential text", () => {
    expect(budgetScopeOfProxyBody(422, JSON.stringify({ error: { type: "budget_exceeded", message: "Budget has been exceeded! Project=private-marker" } }))).toBe("project");
  });
});

// W-STOP (a): the gateway's refusal names its limit in `error.limit`; the worker reads that first and the words only as the fallback for a gateway that does not send it (kept one release).
const refusal = (message: string, limit?: unknown) => JSON.stringify({ error: { type: "budget_exceeded", message, ...(limit === undefined ? {} : { limit }) } });
describe("the limit field of a budget refusal", () => {
  it("wins over the words: a limit says which row stopped the call, whatever the prefix says", () => {
    expect(budgetScopeOfProxyBody(422, refusal("Budget has been exceeded! Team=x", "task"))).toBe("task");
    expect(budgetScopeOfProxyBody(422, refusal("Budget has been exceeded! Key=x", "company"))).toBe("org");
    expect(budgetScopeOfProxyBody(422, refusal("Budget has been exceeded! Key=x", "person"))).toBe("member");
  });

  it.each([["task", "task"], ["person", "member"], ["project", "project"], ["company", "org"], ["upkeep", "upkeep"], ["reviewer", "reviewer"], ["stage", "stage"]] as const)("reads the gateway's %s as %s", (limit, scope) => {
    expect(budgetScopeOfProxyBody(422, refusal("anything at all", limit))).toBe(scope);
  });

  it("an unknown limit reads as the generic stop (never a guess at a customer-set limit)", () => {
    expect(budgetScopeOfProxyBody(422, refusal("Budget has been exceeded! Team=x", "a-limit-from-the-future"))).toBe("other");
    expect(new ModelBudgetExhaustedError("other").message).toBe(BUDGET_EXHAUSTED_FAILURE_MESSAGE);
    // Not a string: no limit at all, so the words decide (an older gateway).
    expect(budgetScopeOfProxyBody(422, refusal("Budget has been exceeded! Team=x", 7))).toBe("org");
  });

  it("a limit alone is not a budget refusal: the type must still be budget_exceeded", () => {
    expect(budgetScopeOfProxyBody(422, JSON.stringify({ error: { type: "other", message: "x", limit: "task" } }))).toBeUndefined();
    expect(budgetScopeOfProxyBody(400, refusal("x", "task"))).toBeUndefined();
  });
});

describe("the marker a stream carries a budget stop in (one versioned codec)", () => {
  it("is versioned, and reads back exactly what it wrote", () => {
    expect(budgetExhaustedMarker("org")).toBe("AI budget exhausted v1 (org)");
    for (const scope of ["org", "member", "task", "project", "upkeep", "reviewer", "stage", "agent", "chain", "test", "other"] as const) expect(budgetExhaustedFromMarker(budgetExhaustedMarker(scope))?.scope).toBe(scope);
  });

  it("still reads the unversioned form an earlier worker wrote, and nothing else", () => {
    expect(budgetExhaustedFromMarker("AI budget exhausted (task)")?.scope).toBe("task");
    for (const text of [undefined, "", "AI budget exhausted", "AI budget exhausted v2 (task)", "AI budget exhausted v1 (galaxy)", "x AI budget exhausted v1 (task)"]) expect(budgetExhaustedFromMarker(text)).toBeUndefined();
  });
});


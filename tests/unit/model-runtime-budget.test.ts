import { describe, expect, it } from "vitest";
import { BUDGET_EXHAUSTED_FAILURE_MESSAGE } from "@agentx/contracts";
import { ModelBudgetExhaustedError, budgetExhaustedFromMarker, budgetExhaustedMarker, budgetFiguresOfProxyBody, budgetOverOfProxyBody, budgetScopeOfProxyBody } from "../../packages/model-runtime/src/budget.js";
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


// OPENROUTER-LIVE PR3b: the gateway says a refusal came after spend, and by how much; the figure travels in the marker to the worker and on to the broker, and the task ends with the "went $X over" words.
describe("a refusal after spend", () => {
  const after = (extra: Record<string, unknown>) => JSON.stringify({ error: { type: "budget_exceeded", message: "Budget has been exceeded! Key=task", limit: "task", ...extra } });
  it("reads the figure only with afterSpend true and a believable whole number (nothing else of the body is kept)", () => {
    expect(budgetOverOfProxyBody(422, after({ afterSpend: true, overMicros: 4_200_000 }))).toBe(4_200_000);
    for (const extra of [{ overMicros: 5 }, { afterSpend: false, overMicros: 5 }, { afterSpend: true }, { afterSpend: true, overMicros: -1 }, { afterSpend: true, overMicros: 1.5 }, { afterSpend: true, overMicros: "5" }, { afterSpend: true, overMicros: 2e12 }]) expect(budgetOverOfProxyBody(422, after(extra))).toBeUndefined();
    expect(budgetOverOfProxyBody(400, after({ afterSpend: true, overMicros: 5 }))).toBeUndefined();
    expect(budgetOverOfProxyBody(422, "{")).toBeUndefined();
    // The scope is read exactly as before, with or without the extra fields (an older Code ignores them).
    expect(budgetScopeOfProxyBody(422, after({ afterSpend: true, overMicros: 5 }))).toBe("task");
  });
  it("the marker carries the figure and reads back the same error; a marker without one is unchanged", () => {
    const marker = budgetExhaustedMarker("task", 4_200_000);
    expect(marker).toBe("AI budget exhausted v1 (task) over 4200000");
    expect(budgetExhaustedFromMarker(marker)?.stop).toEqual({ limit: "task", overMicros: 4_200_000 });
    expect(budgetExhaustedFromMarker(marker)?.message).toContain("went $4.20 over");
    expect(budgetExhaustedMarker("task")).toBe("AI budget exhausted v1 (task)");
    expect(budgetExhaustedFromMarker("AI budget exhausted v1 (task) over -5")).toBeUndefined();
    expect(budgetExhaustedFromMarker("AI budget exhausted v1 (task) over 12345678901234")).toBeUndefined();
  });
});

// PRICING-REVIEW-1202 PR2: a refusal at the task's own row also names what the task had spent and its limit; they travel in the marker to the worker and on to the broker, and the stop's words say them.
describe("a refusal at the task's own row says what the task spent and its limit", () => {
  const at = (limit: string, extra: Record<string, unknown>) => JSON.stringify({ error: { type: "budget_exceeded", message: "Budget has been exceeded! Key=task", limit, ...extra } });
  it("reads the figures only for the task's own row and believable whole micro-dollar counts", () => {
    expect(budgetFiguresOfProxyBody(422, at("task", { spentMicros: 4_980_000, limitMicros: 5_000_000 }))).toEqual({ spentMicros: 4_980_000, limitMicros: 5_000_000 });
    for (const limit of ["company", "person", "project", "upkeep"]) expect(budgetFiguresOfProxyBody(422, at(limit, { spentMicros: 1, limitMicros: 2 }))).toBeUndefined();
    for (const extra of [{ spentMicros: 1 }, { limitMicros: 1 }, { spentMicros: -1, limitMicros: 1 }, { spentMicros: 1.5, limitMicros: 2 }, { spentMicros: "1", limitMicros: 2 }, { spentMicros: 1, limitMicros: 2e12 }]) expect(budgetFiguresOfProxyBody(422, at("task", extra))).toBeUndefined();
    expect(budgetFiguresOfProxyBody(400, at("task", { spentMicros: 1, limitMicros: 2 }))).toBeUndefined();
    expect(budgetFiguresOfProxyBody(422, "{")).toBeUndefined();
  });
  it("the marker carries them and reads back an error whose stop and words say them; a marker without them is unchanged", () => {
    const marker = budgetExhaustedMarker("task", undefined, { spentMicros: 4_980_000, limitMicros: 5_000_000 });
    expect(marker).toBe("AI budget exhausted v1 (task) spent 4980000 of 5000000");
    const error = budgetExhaustedFromMarker(marker);
    expect(error?.stop).toEqual({ limit: "task", spentMicros: 4_980_000, limitMicros: 5_000_000 });
    expect(error?.message).toContain("this task reached its own spending limit (about $4.98 spent of $5.00).");
    expect(budgetExhaustedMarker("task", 40_000, { spentMicros: 5_040_000, limitMicros: 5_000_000 })).toBe("AI budget exhausted v1 (task) over 40000 spent 5040000 of 5000000");
    expect(budgetExhaustedFromMarker("AI budget exhausted v1 (task) over 40000 spent 5040000 of 5000000")?.stop).toEqual({ limit: "task", overMicros: 40_000, spentMicros: 5_040_000, limitMicros: 5_000_000 });
    expect(budgetExhaustedFromMarker("AI budget exhausted v1 (task)")?.message).not.toContain("spent");
    expect(budgetExhaustedFromMarker("AI budget exhausted v1 (task) spent 1 of")).toBeUndefined();
  });
  // TODAY-SPEED 1214: a stop the pre-call check made (before the call, on an estimate) also carries what the next call was estimated to cost.
  it("the marker carries the pre-call estimate beside the figures and reads back the same stop; the words stay the same and the estimate is for the headline", () => {
    const marker = budgetExhaustedMarker("task", undefined, { spentMicros: 3_000, limitMicros: 100_000, nextMicros: 3_410_000 });
    expect(marker).toBe("AI budget exhausted v1 (task) spent 3000 of 100000 next 3410000");
    const error = budgetExhaustedFromMarker(marker);
    expect(error?.stop).toEqual({ limit: "task", spentMicros: 3_000, limitMicros: 100_000, nextMicros: 3_410_000 });
    expect(error?.message).toContain("(under $0.01 spent of $0.10)");
    // A marker with no estimate is unchanged, and an estimate with no figures is not a marker.
    expect(budgetExhaustedMarker("task", undefined, { spentMicros: 3_000, limitMicros: 100_000 })).toBe("AI budget exhausted v1 (task) spent 3000 of 100000");
    // An estimate with no figures beside it is not a marker of this version, and carries nothing.
    expect(budgetExhaustedFromMarker("AI budget exhausted v1 (task) next 3410000")?.stop.nextMicros).toBeUndefined();
    expect(budgetExhaustedFromMarker("AI budget exhausted v1 (task) spent 3000 of 100000 next")).toBeUndefined();
  });
  it("a limit that is not the task's own never carries figures, even if a marker says so", () => {
    expect(budgetExhaustedFromMarker("AI budget exhausted v1 (org) spent 1000000 of 2000000")?.stop).toEqual({ limit: "org" });
  });
});

// FABLE-FIX-DESIGN-1207 D3 on a ticket (Linear): a ticket cannot decide an approval, so its plan summary says what the person needs to know before they go to the Rovara page: the plan check doubted some checks, they
// run, and they count as proof only if the person trusts them there.
import { describe, expect, it } from "vitest";
import { TASK_LOG_PLAN_LINES_MAX, TASK_LOG_PLAN_LINE_MAX } from "@agentx/contracts";
import { withDoubtedLine } from "../../packages/broker/src/core/task-log/plan-summary-source.js";

const doubted = (id: string, label: string) => ({ checkId: id, label, text: "It passes whatever the file says." });

describe("the ticket's plan summary carries the doubt", () => {
  it("says nothing when no check is doubted, or every doubted check was trusted", () => {
    expect(withDoubtedLine(["one"], undefined)).toEqual(["one"]);
    expect(withDoubtedLine(["one"], { doubted: [doubted("proposed-1", "README line")], trustedDoubtedIds: ["proposed-1"] })).toEqual(["one"]);
  });
  it("names one doubted check, and says it counts as proof only if trusted on the Rovara page", () => {
    const lines = withDoubtedLine(["one", "two"], { doubted: [doubted("proposed-1", "README line")] });
    expect(lines).toHaveLength(3);
    expect(lines[2]).toBe('The plan check doubted the check "README line". It runs, but counts as proof only if you trust it when you approve on the Rovara page.');
  });
  it("counts several, and keeps the summary within its own limits (the line replaces the last one when it is full)", () => {
    const full = Array.from({ length: TASK_LOG_PLAN_LINES_MAX }, (_, index) => `line ${String(index)}`);
    const lines = withDoubtedLine(full, { doubted: [doubted("proposed-1", "x".repeat(300)), doubted("proposed-2", "b")] });
    expect(lines).toHaveLength(TASK_LOG_PLAN_LINES_MAX);
    expect(lines.at(-1)).toContain("doubted 2 checks");
    expect(Array.from(lines.at(-1)!).length).toBeLessThanOrEqual(TASK_LOG_PLAN_LINE_MAX);
    expect(lines.slice(0, -1)).toEqual(full.slice(0, -1));
  });
});

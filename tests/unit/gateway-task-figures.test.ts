// PRICING-REVIEW-1202 PR2 review: a gateway refusal adds the task's spent and limit figures only when the TASK's own row refused on its own spend (members may see their own task's figures, never another row's).
import { describe, expect, it } from "vitest";
import { taskFiguresOf } from "../../packages/model-gateway/src/limits.js";

describe("taskFiguresOf", () => {
  const row = (item: "task" | "person" | "project" | "company" | "upkeep", spentMicros = 4_980_000, capMicros = 5_000_000) => ({ item, spentMicros, capMicros });
  it("names the figures for a task-row refusal that was not other calls' holds", () => {
    expect(taskFiguresOf("task", false, row("task"))).toEqual({ spentMicros: 4_980_000, limitMicros: 5_000_000 });
  });
  it("names nothing for any other row, so no company, project, person or upkeep figure reaches a member", () => {
    for (const item of ["person", "project", "company", "upkeep"] as const) {
      expect(taskFiguresOf(item, false, row(item))).toBeUndefined();
      expect(taskFiguresOf(item, false, row("task"))).toBeUndefined();
    }
    expect(taskFiguresOf("task", false, row("company"))).toBeUndefined();
  });
  it("names nothing when other calls' holds caused the refusal, when the cap is $0, or when there is no row", () => {
    expect(taskFiguresOf("task", true, row("task"))).toBeUndefined();
    expect(taskFiguresOf("task", false, row("task", 0, 0))).toBeUndefined();
    expect(taskFiguresOf("task", false, undefined)).toBeUndefined();
  });
});

// The coding plan's prompt asks the planner for `filesChanged`; the requirements and design prompts do not. Ships one release after the readers that accept the member (rollback: an older strict reader refuses a stored plan that carries it).
import { describe, expect, it } from "vitest";
import { planDocumentInstructions } from "../../packages/broker/src/developer/plan-instructions.js";

describe("filesChanged in the planner's prompt", () => {
  it("is asked of the coding plan only", () => {
    const ask = (kind: "requirements" | "design" | "plan") => planDocumentInstructions({ kind, path: "FULL" });
    expect(ask("plan")).toContain("filesChanged");
    expect(ask("requirements")).not.toContain("filesChanged");
    expect(ask("design")).not.toContain("filesChanged");
  });
});

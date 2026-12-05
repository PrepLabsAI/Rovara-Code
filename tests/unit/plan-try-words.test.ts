// UX-PLANNING-BATCH-1202 item 4: the line the activity feed says when a planner is asked to write its plan again gives one plain reason (the broker's fixed category sentences, never the validator's words), says this is
// the one more try, and says plainly when that try failed too.
import { describe, expect, it } from "vitest";
import { PLAN_DESIGN_MISSING_REASON, PLAN_MISSING_DESIGN, PLAN_UNREADABLE_SENTENCES, planAskedAgainLine, planGaveUpLine, planTryReasons } from "@agentx/contracts";

describe("the planner's retry lines", () => {
  it("names the category of an unreadable plan in the fixed words, with no validator text", () => {
    const line = planAskedAgainLine({ readErrors: ["check Unit tests: arguments may not contain line breaks or control characters"], citationIssues: 0, tooLong: false });
    expect(line).toBe(`The plan could not be used: ${PLAN_UNREADABLE_SENTENCES["checks-shape"]}. The agent is asked to write it again, once.`);
    expect(line).not.toContain("Unit tests");
    expect(line).not.toContain("\n");
  });

  it("names each problem once, most telling first, and says a citation that does not match the files", () => {
    expect(planTryReasons({ readErrors: ["claim 1: text is empty"], citationIssues: 2, tooLong: true })).toEqual([PLAN_UNREADABLE_SENTENCES["claims-shape"], PLAN_UNREADABLE_SENTENCES["too-long"], "the plan cites code that does not match the files"]);
    expect(planTryReasons({ readErrors: ["the answer is too long"], citationIssues: 0, tooLong: true })).toEqual([PLAN_UNREADABLE_SENTENCES["too-long"]]);
    expect(planTryReasons({ readErrors: [], citationIssues: 0, tooLong: false })).toEqual([]);
  });

  it("stops with a clear line when the one more try failed too", () => {
    expect(planGaveUpLine({ readErrors: [], citationIssues: 1, tooLong: false })).toBe("The plan still could not be used: the plan cites code that does not match the files. The agent is not asked again in this step.");
  });

  it("says a design with no design section in its own words (the format was fine), and keeps other problems in their categories", () => {
    expect(planTryReasons({ readErrors: [PLAN_MISSING_DESIGN], citationIssues: 0, tooLong: false })).toEqual([PLAN_DESIGN_MISSING_REASON]);
    expect(planTryReasons({ readErrors: [PLAN_MISSING_DESIGN, "claim 1: text is empty"], citationIssues: 0, tooLong: false })).toEqual([PLAN_UNREADABLE_SENTENCES["claims-shape"]]);
  });

  it("uses no em dash", () => {
    expect(planAskedAgainLine({ readErrors: ["x"], citationIssues: 1, tooLong: true }) + planGaveUpLine({ readErrors: ["x"], citationIssues: 1, tooLong: true })).not.toContain("—");
  });
});

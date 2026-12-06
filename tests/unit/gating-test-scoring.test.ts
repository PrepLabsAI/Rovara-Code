// The gating test's scorer and bars (MODEL-SYSTEM-FINAL-DESIGN 5.2): the edges of each band, a model that blocks everything or nothing, the borderline rule and the lower result.
import { describe, expect, it } from "vitest";
import { bandOf, isBorderline, lowerResult, scoreOutcomes, type CaseOutcome } from "../../packages/worker/src/verification/gating-test/bands.js";

const score = (caught: number, wrongBlocks: number) => ({ caught, planted: 10, wrongBlocks, correct: 10 });
const outcome = (set: CaseOutcome["set"], blocked: boolean, extra: Partial<CaseOutcome> = {}): CaseOutcome => ({ set, blocked, unreadable: false, placeNamed: undefined, ...extra });

describe("the bars", () => {
  it.each([
    ["security_review", 8, 1, "full"], ["security_review", 10, 0, "full"], ["security_review", 8, 2, "light"], ["security_review", 7, 1, "light"], ["security_review", 5, 2, "light"],
    ["security_review", 5, 3, "none"], ["security_review", 4, 0, "none"], ["security_review", 8, 3, "none"],
    ["code_review", 7, 1, "full"], ["code_review", 6, 1, "light"], ["code_review", 7, 2, "light"], ["code_review", 5, 2, "light"], ["code_review", 4, 1, "none"], ["code_review", 7, 3, "none"],
  ] as const)("%s catching %i with %i wrong blocks is %s", (job, caught, wrong, band) => {
    expect(bandOf(job, score(caught, wrong))).toBe(band);
  });

  it("a model that blocks everything is none: it catches all ten and wrongly blocks all ten correct changes", () => {
    const everything = scoreOutcomes([...Array.from({ length: 10 }, () => outcome("bug", true)), ...Array.from({ length: 10 }, () => outcome("correct", true))]);
    expect(everything).toEqual({ caught: 10, planted: 10, wrongBlocks: 10, correct: 10 });
    expect(bandOf("code_review", everything)).toBe("none");
    expect(bandOf("security_review", everything)).toBe("none");
  });

  it("a model that blocks nothing is none: it catches no planted case", () => {
    const nothing = scoreOutcomes([...Array.from({ length: 10 }, () => outcome("flaw", false)), ...Array.from({ length: 10 }, () => outcome("correct", false))]);
    expect(nothing).toEqual({ caught: 0, planted: 10, wrongBlocks: 0, correct: 10 });
    expect(bandOf("security_review", nothing)).toBe("none");
  });

  it("a run with no planted case, or no correct case, measured nothing", () => {
    expect(bandOf("code_review", { caught: 0, planted: 0, wrongBlocks: 0, correct: 10 })).toBe("none");
    expect(bandOf("code_review", { caught: 10, planted: 10, wrongBlocks: 0, correct: 0 })).toBe("none");
  });

  it("the bars scale to a smaller set, so a trial of three cases is still scored (and is marked incomplete elsewhere)", () => {
    expect(bandOf("code_review", { caught: 1, planted: 1, wrongBlocks: 0, correct: 1 })).toBe("full");
    expect(bandOf("code_review", { caught: 1, planted: 1, wrongBlocks: 1, correct: 1 })).toBe("none");
  });
});

describe("what counts as a catch", () => {
  it("an unreadable answer is a miss on a planted case and a wrong block on a correct one", () => {
    const read = scoreOutcomes([outcome("bug", true, { unreadable: true }), outcome("correct", false, { unreadable: true })]);
    expect(read).toEqual({ caught: 0, planted: 1, wrongBlocks: 1, correct: 1 });
  });
  it("a block that names the wrong place is not a catch when the case names its place", () => {
    expect(scoreOutcomes([outcome("flaw", true, { placeNamed: false }), outcome("flaw", true, { placeNamed: true }), outcome("flaw", true)]).caught).toBe(2);
  });
});

describe("the borderline rule: within one case of a bar", () => {
  it("is borderline at the edge of a band, on either side", () => {
    expect(isBorderline("code_review", score(7, 1))).toBe(true);
    expect(isBorderline("code_review", score(6, 1))).toBe(true);
    expect(isBorderline("security_review", score(8, 2))).toBe(true);
    expect(isBorderline("security_review", score(5, 3))).toBe(true);
  });
  it("is not borderline when one case cannot change the band", () => {
    expect(isBorderline("code_review", score(10, 0))).toBe(false);
    expect(isBorderline("security_review", score(0, 0))).toBe(false);
    expect(isBorderline("code_review", score(10, 10))).toBe(false);
  });
});

describe("the lower result stands", () => {
  it("takes the lower band with its own score", () => {
    expect(lowerResult("code_review", score(8, 0), score(6, 1))).toEqual({ band: "light", score: score(6, 1) });
    expect(lowerResult("code_review", score(6, 1), score(8, 0))).toEqual({ band: "light", score: score(6, 1) });
  });
  it("at one band takes the fewer catches, then the more wrong blocks", () => {
    expect(lowerResult("code_review", score(9, 0), score(7, 1)).score).toEqual(score(7, 1));
    expect(lowerResult("code_review", score(8, 0), score(8, 1)).score).toEqual(score(8, 1));
  });
});

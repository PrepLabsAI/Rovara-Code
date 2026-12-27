// Prod smoke 12-27: "the heading is 48px" was measured 32 -> 48 and read "Not proven". The plan states an exact value as two expectations (at least 48, at most 48); the second passes on the old page (32), and the prompt told the
// reviewer that EVERY check had failed on the old code, so it read the pass as a contradiction (rule 4). The prompt now says what the proof rule holds (at least one failed) and what each measured entry measured, in words.
import { describe, expect, it } from "vitest";
import { DEFAULT_PAGE_MEASURE_POLICY, PageMeasureCheckSchema, type PageMeasureExpectation, type PageMeasureRun, type PageMeasureSide } from "../../packages/contracts/src/index.js";
import { PAGE_REVIEW_RULES, pageCheckReviewPrompt, pageMeasureReviewInputsOf } from "../../packages/broker/src/core/build-step/page-check-review.js";

const policy = DEFAULT_PAGE_MEASURE_POLICY;
const heading = { role: "heading", name: "Orders", exact: true } as const;
const button = { role: "button", name: "Export", exact: true } as const;
type Read = Extract<PageMeasureSide, { reads: unknown }>["reads"][number];
const side = (result: "pass" | "fail", value: number | Read): PageMeasureSide => { const read: Read = typeof value === "number" ? { type: "number", value } : value; return { result, reads: [read, read] }; };
/** The measured element `space` px under the other one, as a distance is really measured: two boxes. */
const under = (space: number): Read => ({ type: "boxes", subject: { x: 20, y: 60 + space, width: 200, height: 40 }, other: { x: 20, y: 20, width: 200, height: 40 }, viewport: { width: 1280, height: 720 } });
const viewport = { width: 1280, height: 720 };
const run = (before: number | Read, after: number | Read): PageMeasureRun => ({
  schemaVersion: "page-measure-run/v1", policyId: policy.id,
  outcomes: [{ id: "pm1.1", viewport, before: side("fail", before), after: side("pass", after), canary: "caught" }, { id: "pm1.2", viewport, before: side("pass", before), after: side("pass", after), canary: "caught" }],
});
const promptOf = (text: string, expectations: PageMeasureExpectation[], measured: PageMeasureRun): string => {
  const check = PageMeasureCheckSchema.parse({ id: "pm1", proves: ["1"], route: "/", expect: expectations });
  return pageCheckReviewPrompt(pageMeasureReviewInputsOf({ checks: [check], claims: [{ claimId: "1", text }], run: measured, policy }), "B");
};
const dataOf = (prompt: string) => JSON.parse(prompt.split("\n").at(-2)!) as { requirements: Array<{ measured: Array<{ id: string; says?: string }> }> };
const size = (op: "atLeast" | "atMost", by: typeof heading | { text: string } = heading): PageMeasureExpectation => ({ kind: "style", by, property: "font-size", test: { op, value: 48 } });
const gap = (op: "gapAtLeast" | "gapAtMost", by: typeof heading | typeof button, of: typeof heading | typeof button): PageMeasureExpectation => ({ kind: "layout", by, test: { op, side: "below", of, px: 24 } });

describe("the page-check reviewer is told what was measured, truly", () => {
  // Kills: the untrue sentence that every check failed on the old code (the cause of the false "Not proven").
  it("says at least one expectation failed on the old code, never that they all did", () => {
    const prompt = promptOf("The heading is 48px", [size("atLeast"), size("atMost")], run(32, 48));
    expect(prompt).toContain("at least one of each requirement's expectations failed on the old code");
    expect(prompt).not.toContain("the checks fail on the old code");
  });
  // Kills: the two-bounds sentence dropped, or widened to another property or part of the requirement.
  it("rule 4 reads the two bounds of one property together, and nothing wider", () => {
    expect(PAGE_REVIEW_RULES[3]).toContain("two expectations bound the SAME property of the same element");
    expect(PAGE_REVIEW_RULES[3]).toContain("never a different property or another part of the requirement, and every other rule still applies to both");
  });
  // Kills: the words matched to the wrong expectation, or missing.
  it("each measured entry says in words which expectation it measured", () => {
    const [requirement] = dataOf(promptOf("The heading is 48px", [size("atLeast"), size("atMost")], run(32, 48))).requirements;
    expect(requirement!.measured.map((entry) => [entry.id, entry.says])).toEqual([
      ["pm1.1", 'measures the font size of heading "Orders" (exact text): at least 48'], ["pm1.2", 'measures the font size of heading "Orders" (exact text): at most 48'],
    ]);
  });
  // Kills: a distance measured the wrong way round reading the same as the right one (the reviewer agreed with it).
  it("a distance says which element is on which side", () => {
    const says = (by: typeof heading | typeof button, of: typeof heading | typeof button) => dataOf(promptOf("24 px", [gap("gapAtLeast", by, of), gap("gapAtMost", by, of)], run(under(8), under(24)))).requirements[0]!.measured[0]!.says;
    expect(says(button, heading)).toBe('measures the space between heading "Orders" (exact text) and button "Export" (exact text) below it: at least 24 px');
    expect(says(heading, button)).toBe('measures the space between button "Export" (exact text) and heading "Orders" (exact text) below it: at least 24 px');
  });
  // Kills: the words built from the raw expectation, so a pasted secret in a locator reaches the reviewer model.
  it("the words are built from the redacted expectation", () => {
    const secret = `ghp_${"a".repeat(36)}`;
    const prompt = promptOf("The heading is 48px", [size("atLeast", { text: secret }), size("atMost", { text: secret })], run(32, 48));
    expect(prompt).not.toContain(secret);
    expect(dataOf(prompt).requirements[0]!.measured[0]!.says).toMatch(/^measures the font size of /u);
  });
});

// FX3 item 5 (DEEP-CHECK-FX2-1222 Issue 5). On beta 12-22 every BV-06 measured row read "an independent review found the check does not say what the requirement says": the reviewer was right (rule 4, the old page
// had no such element), but its rule number was dropped, so the row's words hid why. The reviewer's rule number (1 to 7, never free text) is now kept on a disagreement and the row is worded from it. The RESULT never changes: Not proven.
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_PAGE_MEASURE_POLICY, PAGE_MEASURE_PROOF_WORDS, PageMeasureCheckSchema, PageMeasureReviewVerdictSchema, pageMeasureProofOf, pageMeasureReviewReasonOf,
  type PageMeasureCheck, type PageMeasureOutcome, type PageMeasureReviewVerdict, type PageMeasureRun, type PageMeasureSide, type PageMeasuredValue,
} from "../../packages/contracts/src/index.js";
import { PAGE_REVIEW_RULES, pageCheckReviewPrompt, pageMeasureReviewInputsOf, pageReviewReadsOf, pageReviewerIdOf, reviewPageChecks, type PageCheckReviewInput } from "../../packages/broker/src/core/build-step/page-check-review.js";
import { buildProofTable, pageMeasureInputOf, type PageMeasureTableInput } from "../../packages/broker/src/core/proof/proof-table.js";
import type { TierReviewCall } from "../../packages/broker/src/core/build-step/tier-review-calls.js";

const policy = DEFAULT_PAGE_MEASURE_POLICY;
const PHONE = { width: 375, height: 812 };
const region = { role: "region", name: "Ingredients" } as const;
const check = PageMeasureCheckSchema.parse({ id: "pm1", proves: ["1"], route: "/", viewport: { preset: "phone" }, expect: [{ kind: "visible", by: region }] });
const side = (result: "pass" | "fail", read: PageMeasuredValue): PageMeasureSide => ({ result, reads: [read, read] });
const ABSENT: PageMeasuredValue = { type: "absent", what: "element" };
const YES: PageMeasuredValue = { type: "flag", value: true };
const outcome = (): PageMeasureOutcome => ({ id: "pm1.1", viewport: PHONE, before: side("fail", ABSENT), after: side("pass", YES), canary: "caught" });
const run = (): PageMeasureRun => ({ schemaVersion: "page-measure-run/v1", policyId: policy.id, outcomes: [outcome()] });
const claims = [{ claimId: "1", text: "The ingredients and the method panels sit side by side" }];
const disagrees = (rule?: number): PageMeasureReviewVerdict => ({ status: "reviewed", claimId: "1", reviewerId: "page-check-review:x/y", policyId: policy.id, verdict: "disagrees", ...(rule === undefined ? {} : { rule }), checkIds: ["pm1"] });
const proof = (reviews: PageMeasureReviewVerdict[]) => pageMeasureProofOf({ checks: [check], claims, run: run(), reviews, notReviewers: [], policy })[0]!;

describe("the reviewer's rule number is read, kept and bounded", () => {
  // Kills: the rule number dropped from the reply (the 12-22 gap), a free-text or out-of-range number kept, a rule kept on an agreement.
  it("reads a whole number from 1 to 7 on a disagreement, and nothing else", () => {
    const read = (answer: Record<string, unknown>) => pageReviewReadsOf({ answers: [{ id: "1", reason: "x", ...answer }] }, ["1"]).get("1");
    expect(read({ agrees: false, rule: 4 })).toEqual({ agrees: false, rule: 4 });
    expect(read({ agrees: false, rule: 0 })).toEqual({ agrees: false });
    expect(read({ agrees: false, rule: 8 })).toEqual({ agrees: false });
    expect(read({ agrees: false, rule: 2.5 })).toEqual({ agrees: false });
    expect(read({ agrees: false, rule: "4" })).toEqual({ agrees: false });
    expect(read({ agrees: false })).toEqual({ agrees: false });
    expect(read({ agrees: true, rule: 4 })).toEqual({ agrees: true });
  });
  // Kills: a rule the model got wrong making the whole reply unreadable (the review lost and paid for again).
  it("a rule that does not read never costs the answer", () => {
    expect(pageReviewReadsOf({ answers: [{ id: "1", agrees: false, rule: { not: "a number" }, reason: "x" }] }, ["1"]).get("1")).toEqual({ agrees: false });
  });
  // Kills: the prompt not asking for the number.
  it("the prompt asks for the rule number beside agrees", () => {
    const [input] = pageMeasureReviewInputsOf({ checks: [check], claims, run: run(), policy });
    expect(pageCheckReviewPrompt([input!], "B")).toMatch(/"rule": integer/u);
    expect(PAGE_REVIEW_RULES).toHaveLength(7);
  });
  // Kills: the verdict built without the rule (the reviewer's reason thrown away again), and an agreement carrying one.
  it("a disagreement keeps the rule on the verdict; an agreement keeps none", async () => {
    const [input] = pageMeasureReviewInputsOf({ checks: [check], claims, run: run(), policy });
    const model = { model: { provider: "anthropic", modelId: "checker" }, sameModelAsChecked: false } as PageCheckReviewInput["model"];
    const ask = (reply: unknown) => reviewPageChecks({ call: vi.fn<TierReviewCall>(async () => JSON.stringify(reply)), model, inputs: [input!], meter: async () => true as const, timeoutMs: 1_000 });
    expect(await ask({ answers: [{ id: "1", agrees: false, rule: 4, reason: "the old page had no such region" }] })).toEqual([{ status: "reviewed", claimId: "1", reviewerId: pageReviewerIdOf(model), policyId: policy.id, verdict: "disagrees", rule: 4, checkIds: ["pm1"] }]);
    const agreed = await ask({ answers: [{ id: "1", agrees: true, rule: 0, reason: "ok" }] });
    expect(agreed[0]).not.toHaveProperty("rule");
  });
  // Kills: the stored verdict schema refusing the new field (the kept row then does not read), or taking a free-text value.
  it("the verdict schema takes a rule from 1 to 7 only", () => {
    expect(PageMeasureReviewVerdictSchema.safeParse(disagrees(4)).success).toBe(true);
    expect(PageMeasureReviewVerdictSchema.safeParse(disagrees()).success).toBe(true);
    for (const rule of [0, 8, 1.5, "4"]) expect(PageMeasureReviewVerdictSchema.safeParse({ ...disagrees(), rule }).success, String(rule)).toBe(false);
  });
});

describe("the row says why the reviewer disagreed; the result stays Not proven", () => {
  // Kills: a rule's words missing, or two rules sharing words.
  it("each rule has its own words, the unknown has the generic words, and all of them read Not proven", () => {
    const words = [1, 2, 3, 4, 5, 6, 7].map((rule) => PAGE_MEASURE_PROOF_WORDS[pageMeasureReviewReasonOf(rule)]);
    expect(new Set(words).size).toBe(7);
    for (const sentence of words) expect(sentence.startsWith("Not proven: an independent review found")).toBe(true);
    for (const rule of [undefined, 0, 8, 2.5]) expect(pageMeasureReviewReasonOf(rule)).toBe("review_disagrees");
    expect(PAGE_MEASURE_PROOF_WORDS.review_disagrees).toBe("Not proven: an independent review found the check does not say what the requirement says");
  });
  // Kills: the result moving with the rule number (a specific rule lifting or lowering the row), or an older kept row (no number) changing.
  it("every rule gives checked_not_proven; no rule gives the generic reason", () => {
    for (const rule of [1, 2, 3, 4, 5, 6, 7]) expect(proof([disagrees(rule)])).toMatchObject({ result: "checked_not_proven", reason: pageMeasureReviewReasonOf(rule) });
    expect(proof([disagrees()])).toMatchObject({ result: "checked_not_proven", reason: "review_disagrees" });
  });
  // The BV-06 shape end to end: the old side only read an absent element, the reviewer named rule 4, and the card's row says the old state was not measured instead of the generic sentence.
  it("a BV-06-shaped row in the table reads the old-state words", () => {
    const input: PageMeasureTableInput = { run: run(), reviews: [disagrees(4)], notReviewers: [], policy };
    const plan = { claims: [{ id: "1", text: claims[0]!.text }], pageMeasures: [check] };
    const measures = pageMeasureInputOf(plan as never, input);
    expect(measures.pageMeasures?.[0]).toMatchObject({ result: "checked_not_proven", reason: "review_disagrees_old_state" });
    const table = buildProofTable({ plan: plan as never, checkResults: [], scenarioRows: [], candidateDigest: "d", ...measures } as never);
    const text = JSON.stringify(table.rows.find((row) => row.claimId === "1"));
    expect(text).toContain("the old page did not have what the check measures, so the old state was not measured");
    expect(text).not.toContain("does not say what the requirement says");
  });
});

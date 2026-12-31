// Owner 2026-12-30, rule 1 (live task W5, a refactor): for a requirement to KEEP, an old narrow check that ran none of the change's own tests and failed its review no longer beats the change's own tests that passed theirs.
import { describe, expect, it } from "vitest";
import { testRequirementProofOf, type PlanClaim, type TestRequirementInput } from "@agentx/contracts";
import { creditedIn, keyOf, oldTestsOnly, provenOf, reviewOf, ruleRowsOf, type RuleCheck, type RuleTask } from "../../support/proof-rules-1230.js";

const claims: PlanClaim[] = [
  { id: "1", kind: "keep", text: "Pricing an order gives the same amounts as before." },
  { id: "2", kind: "keep", text: "Loyalty discounts give the same results." },
  { id: "3", kind: "keep", text: "Tax for a region gives the same results." },
  { id: "4", kind: "keep", text: "Rounding gives the same results." },
];
const NEW_FILE = "test/pricing.characterization.test.js";
/** The project's old narrow check: two cases, in a file the change did not touch. */
const OLD: RuleCheck = { id: "proposed-1", command: { executable: "vitest", args: ["run", "test/pricing.test.js"] }, proves: ["1"], control: oldTestsOnly(2) };
/** The change's own characterization tests. */
const OWN: RuleCheck = { id: "proposed-2", command: { executable: "vitest", args: ["run", NEW_FILE] }, proves: ["1", "2", "3", "4"], testsRan: 5 };
const ownReviews = Object.fromEntries(claims.map((claim) => [keyOf("proposed-2", claim.id), reviewOf(true)]));
const W5: RuleTask = { claims, checks: [OLD, OWN], tests: { [NEW_FILE]: "test('prices', () => { assert.equal(price(gold).total, 9500); });" }, reviews: { ...ownReviews, [keyOf("proposed-1", "1")]: reviewOf(false) } };
const withOld = (over: Partial<RuleCheck>, task: RuleTask = W5): RuleTask => ({ ...task, checks: [{ ...OLD, ...over }, ...task.checks.slice(1)] });
const withOwn = (over: Partial<RuleCheck>): RuleTask => ({ ...W5, checks: [OLD, { ...OWN, ...over }] });
const all = { 1: true, 2: true, 3: true, 4: true };
const held = { ...all, 1: false };

describe("W5: four requirements to keep, an old two-case check that fails its review, the change's own tests that pass theirs", () => {
  it("all four are Proven (before: 2, 3 and 4 only)", () => {
    expect(provenOf(W5)).toEqual(all);
    expect(ruleRowsOf(W5)[0]!.ruleVerdict).toMatchObject({ result: "proven", review: { ran: true, verdict: { checks: { pass: true } } } });
  });
  it("the old check is shown as passed, never as the proof, and the record does not credit it", () => {
    expect(ruleRowsOf(W5)[0]!.evidence).toMatchObject([{ label: "check proposed-1", state: "passed", reviewSetAside: true }, { label: "check proposed-2", state: "proven" }]);
    expect(creditedIn(W5)[1]).toEqual(["check proposed-2"]);
    expect(creditedIn({ ...W5, reviews: { ...ownReviews, [keyOf("proposed-1", "1")]: reviewOf(true) } })[1]).toEqual(["check proposed-1", "check proposed-2"]);
  });
  it("in any language: what the change's tests are is read from the check's own report or its command, never from a name", () => {
    const go = { ...W5, tests: { "pricing/characterization_test.go": "func TestGold(t *testing.T) {}" }, checks: [{ ...OLD, command: { executable: "go", args: ["test", "./tax"] } }, { ...OWN, command: { executable: "go", args: ["test", "-run", "TestGold", "./pricing"] }, items: [{ test: "example.com/shop/pricing::TestGold", verdict: "does_not_prove", reason: "passed_on_old" }] }] } satisfies RuleTask;
    expect(provenOf(go)).toEqual(all);
    const python = { ...W5, tests: { "tests/test_characterization.py": "def test_gold(): assert price(GOLD) == 9500" }, checks: [{ ...OLD, command: { executable: "pytest", args: ["tests/test_pricing.py"] } }, { ...OWN, command: { executable: "pytest", args: ["tests/test_characterization.py"] } }] } satisfies RuleTask;
    expect(provenOf(python)).toEqual(all);
  });
});

describe("the old check stands aside only on measurements", () => {
  const cases: Record<string, RuleTask> = {
    "it did not pass on the new code": withOld({ result: "FAILED" }),
    "it could not run on the new code": withOld({ result: "UNKNOWN" }),
    "a test of it that passed before fails now": withOld({ control: oldTestsOnly(2, { regressedCount: 1 }) }),
    "the run does not say whether a test regressed": withOld({ control: oldTestsOnly(2, { regressedCount: undefined }) }),
    "it was not run on the old code with the old tests": withOld({ control: undefined }),
    "that run did not pass, though its failures are the same now": withOld({ control: oldTestsOnly(2, { after: "failed", exitCode: 1, controlFailedCount: 1, unrelatedFailuresSameOnHead: true }) }),
    "that run's reports could not be read": withOld({ control: oldTestsOnly(2, { tests: "report_cut" }) }),
    "no test passed in it": withOld({ control: oldTestsOnly(0) }),
    "it ran a test the old code does not have": withOld({ control: oldTestsOnly(2, { headPassedCount: 3 }) }),
    "more of its tests are skipped now": withOld({ weakening: { skippedBefore: 0, skippedAfter: 1, absentOnNewCount: 0 } }),
    "a test of it is gone": withOld({ weakening: { skippedBefore: 0, skippedAfter: 0, absentOnNewCount: 1 } }),
    "whether its tests were weakened was not measured": withOld({ weakening: null }),
    "its command names the change's own test file": withOld({ command: { executable: "vitest", args: ["run", "test/pricing.test.js", NEW_FILE] } }),
    "the measurements are of other code": { ...W5, proofOf: "0".repeat(64) },
    "the results are of other code": { ...W5, resultsOf: "0".repeat(64) },
  };
  for (const [name, task] of Object.entries(cases)) it(name, () => { expect(provenOf(task)[1]).toBe(false); });
  it("its review is still owed, or could not run: that is waited for, or said, as before", () => {
    expect(provenOf({ ...W5, reviews: ownReviews })).toEqual(held);
    expect(provenOf({ ...W5, reviews: { ...ownReviews, [keyOf("proposed-1", "1")]: { ran: false, failure: "no_model" } } })).toEqual(held);
  });
});

describe("only beside an undoubted check that ran the change's own tests and passed its review for the same requirement", () => {
  const cases: Record<string, RuleTask> = {
    "the other check's review failed": { ...W5, reviews: { ...W5.reviews, [keyOf("proposed-2", "1")]: reviewOf(false) } },
    "the other check's review could not run": { ...W5, reviews: { ...W5.reviews, [keyOf("proposed-2", "1")]: { ran: false, failure: "no_model" } } },
    "the other check's review passed another requirement only": { ...W5, reviews: Object.fromEntries(Object.entries(W5.reviews).filter(([key]) => key !== keyOf("proposed-2", "1"))) },
    "the other check covers other requirements": withOwn({ proves: ["2", "3", "4"] }),
    "the other check runs untouched tests too": withOwn({ command: { executable: "vitest", args: ["run", "test/other.test.js"] }, control: oldTestsOnly(3) }),
    "the other check is a run of the whole suite, which does not say it ran them": withOwn({ command: { executable: "npm", args: ["test"] } }),
    "the plan check doubted the other check": { ...W5, doubted: [{ checkId: "proposed-2", label: "check proposed-2", text: "Not real." }] },
    "the other check did not pass": withOwn({ result: "FAILED" }),
    "the other check failed on the old code": withOwn({ items: [{ verdict: "proves_change", reason: "assertion_failed_on_old" }] }),
  };
  for (const [name, task] of Object.entries(cases)) it(name, () => { expect(provenOf(task)[1]).toBe(false); });
  it("a check whose report shows none of the change's tests is not one that ran them, whatever its command names", () => {
    expect(provenOf(withOwn({ items: [{ test: "test/pricing.test.js::gold", verdict: "does_not_prove", reason: "passed_on_old" }] }))[1]).toBe(false);
  });
  it("a doubt on the other check that names only other requirements does not count against it for this one (owner 2026-12-30, rule 2); one that names this one, or nothing, does", () => {
    const doubted = (over: Record<string, unknown>) => provenOf({ ...W5, doubted: [{ checkId: "proposed-2", label: "check proposed-2", text: "Not real.", ...over }] });
    expect(doubted({ type: "cannot_prove", claimIds: ["4"] })).toEqual({ ...all, 4: false });
    expect(doubted({ type: "cannot_prove", claimIds: ["1"] })).toEqual(held);
    expect(doubted({ type: "cannot_prove", claimIds: ["4", "1"] })).toEqual({ ...held, 4: false });
    // Named wrongly, the doubt is about everything the check proves.
    expect(doubted({ type: "cannot_prove", claimIds: ["9"] })[1]).toBe(false);
    expect(doubted({ type: "broken" })[1]).toBe(false);
  });
  it("the check that stands aside must have no doubt at all, also not about another requirement", () => {
    const task: RuleTask = { ...withOld({ proves: ["1", "4"] }), reviews: { ...W5.reviews, [keyOf("proposed-1", "4")]: reviewOf(true) } };
    expect(provenOf(task)[1]).toBe(true);
    expect(provenOf({ ...task, doubted: [{ checkId: "proposed-1", label: "check proposed-1", text: "Not real.", type: "cannot_prove", claimIds: ["4"] }] })[1]).toBe(false);
  });
});

describe("requirements that ask for something new are read as before", () => {
  it("the weakest review still wins", () => {
    const NEW: PlanClaim[] = [{ id: "1", kind: "behaviour", text: "Gold orders get five percent off." }];
    const failedBefore = [{ verdict: "proves_change", reason: "assertion_failed_on_old" }];
    const task: RuleTask = { claims: NEW, tests: W5.tests, checks: [{ ...OLD, expect: "fail", items: failedBefore }, { ...OWN, expect: "fail", proves: ["1"], items: failedBefore }], reviews: { [keyOf("proposed-1", "1")]: reviewOf(false, { kind: "behaviour" }), [keyOf("proposed-2", "1")]: reviewOf(true, { kind: "behaviour" }) } };
    expect(provenOf(task)).toEqual({ 1: false });
    expect(provenOf({ ...task, reviews: { ...task.reviews, [keyOf("proposed-1", "1")]: reviewOf(true, { kind: "behaviour" }) } })).toEqual({ 1: true });
  });
  it("and so is one either reviewer read as something other than a requirement to keep", () => {
    expect(provenOf({ ...W5, reviews: { ...W5.reviews, [keyOf("proposed-1", "1")]: reviewOf(false, { kind: "behaviour" }) } })[1]).toBe(false);
  });
});

describe("the rule itself, on the old check's own doubt", () => {
  // (The table sets a doubted check aside on its own rule, `settleDoubts`, so this limit is only seen here.)
  const base: TestRequirementInput = {
    claims: [{ claimId: "1", text: claims[0]!.text, visual: false, keepsBehaviour: true }], checkProves: { "proposed-1": ["1"], "proposed-2": ["1"] },
    checkResults: [{ checkId: "proposed-1", status: "PASS" }, { checkId: "proposed-2", status: "PASS" }],
    proofItems: ["proposed-1", "proposed-2"].map((checkId) => ({ checkId, verdict: "does_not_prove", reason: "passed_on_old", granularity: "check" })),
    weakening: [{ checkId: "proposed-1", skippedBefore: 0, skippedAfter: 0, absentOnNewCount: 0 }], changedTests: [{ path: NEW_FILE, source: "" }], changedSources: [], reviews: W5.reviews,
    controlRuns: [{ checkId: "proposed-1", ...oldTestsOnly(2) }] as never, checksWithOwnTests: ["proposed-2"], checksWithNewTests: ["proposed-2"], doubtedChecks: [],
  };
  const reason = (over: Partial<TestRequirementInput>) => testRequirementProofOf({ ...base, ...over })[0]!.reason;
  it("a doubted check never stands aside here, and an input that does not say who ran the change's tests changes nothing", () => {
    expect(reason({})).toBe("test_unchanged_passes_both");
    expect(reason({ doubtedChecks: ["proposed-1"] })).toBe("review_failed");
    expect(reason({ doubtedChecks: ["proposed-1"], doubtedFor: { "proposed-1": [] } })).toBe("review_failed");
    // The better check: a doubt that does not say what it is about is about everything.
    expect([undefined, {}, { "proposed-2": ["1"] }, { "proposed-2": ["4"] }].map((doubtedFor) => reason({ doubtedChecks: ["proposed-2"], doubtedFor }))).toEqual(["review_failed", "review_failed", "review_failed", "test_unchanged_passes_both"]);
    expect(reason({ checksWithNewTests: undefined })).toBe("review_failed");
  });
  it("a check measured to have run old tests alone is never the better one, whatever else says it ran new ones", () => {
    expect(reason({ controlRuns: [...base.controlRuns!, { checkId: "proposed-2", ...oldTestsOnly(3) }] as never })).toBe("review_failed");
  });
  it("the row keeps saying the old check failed its review until the other check's review has passed", () => {
    expect(reason({ reviews: { [keyOf("proposed-1", "1")]: reviewOf(false) } })).toBe("review_failed");
  });
  it("a requirement that is not one to keep gets nothing from it, whatever the reviewers left unsaid", () => {
    const unsaid = Object.fromEntries(Object.entries(W5.reviews).map(([key, outcome]) => [key, outcome.ran ? { ran: true as const, verdict: { ...outcome.verdict, kind: undefined } } : outcome])) as TestRequirementInput["reviews"];
    expect(reason({ reviews: unsaid })).toBe("test_unchanged_passes_both");
    expect(reason({ reviews: unsaid, claims: [{ claimId: "1", text: "Gold orders get five percent off.", visual: false }], proofItems: base.proofItems.map((item) => ({ ...item, verdict: "proves_change", reason: "assertion_failed_on_old" })) as never })).toBe("review_failed");
  });
});

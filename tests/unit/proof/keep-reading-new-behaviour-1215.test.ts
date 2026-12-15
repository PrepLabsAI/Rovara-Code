// Beta E2E 1215, cells W1, W4 and X3: every row of a NEW function or route read "Not proven: the behaviour should stay the same, but the test did not pass on the unchanged code" (W1 6 of 7 -> 0 of 6; the oracles pass).
// Path: the plan's check selected the new tests by name (`node --test --test-name-pattern=slugify`, `cargo test -- tests::truncate_`), which matches no test on the unchanged code and exits 0, so the planner predicted `pass` there.
// `keepReadingOf` read every requirement whose checks are all predicted `pass` as one to KEEP, and N4 (#2206) then read the new test failing on the old code as "not shown unchanged". The shapes below are the plans and test proofs as
// they ran on beta (claim words, check ids, predictions and test-proof items copied; nothing else).
import { describe, expect, it } from "vitest";
import { PROOF_RULES_VERSION, testRequirementProofOf, testReviewKeyForRequirement, type PlanDocument, type TestProof, type TestRequirementInput, type TestRequirementItem } from "@agentx/contracts";
import type { TestReviewOutcome } from "../../../packages/contracts/src/test-review-verdict.js";
import { failedOnOldChecksOf, keepReadingOf, testRequirementInputOf, type ProofTableInput } from "../../../packages/broker/src/core/proof/proof-table.js";

const claim = (id: string, text: string, children: unknown[] = []) => ({ id, text, ...(children.length > 0 ? { children } : {}) });
const node = (args: string[]) => ({ executable: "node", args, cwd: "repo/fx" });

// W1 (fx-node-small#28): plan version 2, after the critique asked for a name filter; its own Risks line says the slugify check also passes on today's code.
const W1 = {
  claims: [
    claim("1", "Callers can turn text into a lowercase, hyphen-separated slug.", [claim("1.1", "Text is lowercased and each run of non-letter, non-digit characters becomes one hyphen."), claim("1.2", "Hyphens at the start and end of the result are removed.")]),
    claim("2", "A test shows slugify works through the package entry.", [claim("2.1", "Add tests beside the greet test: ' Hello, World! ' gives 'hello-world'; 'a   b--c' gives 'a-b-c'; '!!x1!!' gives 'x1'.")]),
  ],
  notChanging: ["The greet function and its test stay as they are."],
  checks: {
    proposed: [
      { id: "proposed-1", label: "The slugify tests pass", command: node(["--test", "--test-name-pattern=slugify", "test/index.test.js"]) },
      { id: "proposed-2", label: "The existing greet test still passes", command: node(["--test", "--test-name-pattern=greet says hello", "test/index.test.js"]) },
    ],
    proves: { "proposed-1": ["1", "1.1", "1.2", "2"], "proposed-2": ["nc1"] },
    expectOnBase: { "proposed-1": "pass", "proposed-2": "pass" },
  },
} as unknown as PlanDocument;
const W1_RECORDED = ["required-1", "proposed-1", "proposed-2"];
const W1_ITEMS = [
  { checkId: "readiness:0", label: "npm run test", granularity: "check", verdict: "proves_change", reason: "new_code_missing_on_old" },
  { checkId: "readiness:1", label: "node --test --test-name-pattern=slugify", granularity: "check", verdict: "proves_change", reason: "new_code_missing_on_old" },
  { checkId: "readiness:2", label: "node --test --test-name-pattern=greet says hello", granularity: "check", verdict: "does_not_prove", reason: "passed_on_old" },
] as TestProof["items"];

// W4 (fx-orders-web#14): a new route; the summary check is a name filter, predicted pass; on the old code the route answers 404, so the measurement is an assertion that failed (not a missing name).
const W4 = {
  claims: [
    claim("1", "A client can fetch a compact summary of an existing order.", [claim("1.1", "The summary gives the order id, the number of line items and the total in cents."), claim("1.2", "The summary is built from the stored order, so it always matches the order data.")]),
    claim("2", "A client asking for the summary of an unknown order gets 404 with error not_found.", [claim("2.1", "The unknown-order answer has the same JSON body the single-order route gives.")]),
  ],
  notChanging: ["Existing routes /orders and /orders/:id keep their behaviour."],
  checks: {
    proposed: [
      { id: "proposed-1", label: "summary tests", command: node(["--test", "--test-name-pattern=summar", "test/orders.test.js"]) },
      { id: "proposed-2", label: "existing order tests", command: node(["--test", "--test-name-pattern=lists orders|reads one order", "test/orders.test.js"]) },
    ],
    proves: { "proposed-1": ["1", "1.1", "1.2", "2", "2.1"], "proposed-2": ["nc1"] },
    expectOnBase: { "proposed-1": "pass", "proposed-2": "pass" },
  },
} as unknown as PlanDocument;
const W4_RECORDED = ["required-1", "proposed-1", "proposed-2"];
const W4_ITEMS = [
  { checkId: "readiness:0", label: "npm test", granularity: "check", verdict: "proves_change", reason: "assertion_failed_on_old" },
  { checkId: "readiness:1", label: "summary tests", granularity: "check", verdict: "proves_change", reason: "assertion_failed_on_old" },
  { checkId: "readiness:2", label: "existing order tests", granularity: "check", verdict: "does_not_prove", reason: "passed_on_old" },
] as TestProof["items"];

// X3 (fx-rust-small#4): a new truncate helper; claim 1 uses the word "unchanged" for the OUTPUT (the text comes back as it is; follow-up 1215b releases that shape), claim 4 too.
const X3 = {
  claims: [
    claim("1", "A text of at most max_chars characters comes back unchanged, including when its length equals max_chars.", [claim("1.1", "Length is counted in characters, so accented text is not cut early.")]),
    claim("2", "A longer text is cut to max_chars characters ending in three dots.", [claim("2.1", "The result keeps the first max_chars minus 3 characters, then the dots; \"héllo wörld\" with 8 gives \"héllo...\".")]),
    claim("3", "When max_chars is below 3, a longer text gives just its first max_chars characters, with no dots; \"hello\" with 2 gives \"he\".", [claim("3.1", "A max_chars of 0 gives an empty string.")]),
  ],
  notChanging: ["word_count and reverse keep their behaviour and their existing tests."],
  checks: {
    proposed: [
      { id: "proposed-1", label: "truncate tests", command: { executable: "cargo", args: ["test", "--lib", "--", "tests::truncate_"], cwd: "repo/fx" } },
      { id: "proposed-2", label: "existing tests", command: { executable: "cargo", args: ["test", "--lib", "--", "counts_words", "reverses_characters"], cwd: "repo/fx" } },
    ],
    proves: { "proposed-1": ["1", "1.1", "2", "2.1", "3", "3.1"], "proposed-2": ["nc1"] },
    expectOnBase: { "proposed-1": "pass", "proposed-2": "pass" },
  },
} as unknown as PlanDocument;
const X3_RECORDED = ["required-1", "proposed-1", "proposed-2"];
const X3_ITEMS = [
  { checkId: "readiness:0", label: "cargo test", granularity: "check", verdict: "proves_change", reason: "new_code_missing_on_old" },
  { checkId: "readiness:1", label: "truncate tests", granularity: "check", verdict: "proves_change", reason: "new_code_missing_on_old" },
  // As measured, the existing-tests filter also failed on the old code (the test file did not compile there without truncate).
  { checkId: "readiness:2", label: "existing tests", granularity: "check", verdict: "proves_change", reason: "new_code_missing_on_old" },
] as TestProof["items"];

const keeps = (plan: PlanDocument, items: TestProof["items"], recorded: string[], claimId: string) => {
  const passed = new Set(items.filter((item) => item.verdict === "does_not_prove" && item.reason === "passed_on_old").map((item) => recorded[Number(item.checkId.split(":")[1])]!));
  return keepReadingOf(plan, plan.checks!.proves, claimId, passed, failedOnOldChecksOf(items, recorded)).keeps;
};

describe("E2E 1215: a 'pass' prediction measured failing is no keep reading for new behaviour", () => {
  it("the test proof's failing checks: a check with no test passing on the old code, never one with a passing test beside a failing one", () => {
    expect([...failedOnOldChecksOf(W1_ITEMS, W1_RECORDED)].sort()).toEqual(["proposed-1", "required-1"]);
    expect([...failedOnOldChecksOf(W4_ITEMS, W4_RECORDED)].sort()).toEqual(["proposed-1", "required-1"]);
    // W10 / X5 shape: one check read per test, an existing test passing before and after beside the new one that failed: not a failing check (N4 reads its passing tests).
    const mixed = [
      { checkId: "readiness:0", label: "go test", granularity: "test", test: "si::TestInRange", verdict: "does_not_prove", reason: "passed_on_old" },
      { checkId: "readiness:0", label: "go test", granularity: "test", test: "si::TestOutOfRange", verdict: "proves_change", reason: "failed_on_old" },
    ] as TestProof["items"];
    expect([...failedOnOldChecksOf(mixed, ["proposed-1"])]).toEqual([]);
  });

  it("W1: the slugify requirements are new behaviour, so they are not read as ones to keep; the greet Not changing entry still is", () => {
    for (const id of ["1", "1.1", "1.2", "2"]) expect(keeps(W1, W1_ITEMS, W1_RECORDED, id), id).toBe(false);
    expect(keeps(W1, W1_ITEMS, W1_RECORDED, "nc1")).toBe(true);
    // Control: with no measurement the plan's "pass" prediction still reads as keep (unchanged behaviour for the other callers).
    expect(keepReadingOf(W1, W1.checks!.proves, "1", new Set(["proposed-2"]))).toEqual({ keeps: true, predictionWrong: false });
  });

  it("W4: a new route whose test failed on the old code by an assertion (404) is new behaviour too; the existing-routes entry still keeps", () => {
    for (const id of ["1", "1.1", "1.2", "2"]) expect(keeps(W4, W4_ITEMS, W4_RECORDED, id), id).toBe(false);
    expect(keeps(W4, W4_ITEMS, W4_RECORDED, "nc1")).toBe(true);
  });

  // ADVERSARIAL (false Proven): a requirement whose own words say behaviour stays, and a Not changing entry, are never released by the measurement.
  it("X3: requirements without keep words are released (so is 'comes back unchanged', follow-up 1215b); one whose words say behaviour is unchanged keeps the keep reading, and so does a Not changing entry", () => {
    for (const id of ["1", "1.1", "2", "2.1", "3", "3.1"]) expect(keeps(X3, X3_ITEMS, X3_RECORDED, id), id).toBe(false);
    expect(keeps(X3, X3_ITEMS, X3_RECORDED, "nc1")).toBe(true);
    const unchanged = { ...X3, claims: [claim("1", "The behaviour of word_count is unchanged."), claim("2", "A longer text is cut to max_chars characters ending in three dots.")] } as unknown as PlanDocument;
    expect(keeps(unchanged, X3_ITEMS, X3_RECORDED, "1")).toBe(true);
    const refactor = { ...W4, claims: [claim("1", "Pricing an order returns exactly the same amounts as before for every input.")] } as unknown as PlanDocument;
    expect(keeps(refactor, W4_ITEMS, W4_RECORDED, "1")).toBe(true);
  });
});

// ---- through the rule, from the table's own input (the path the card reads)

const REVIEWED: TestReviewOutcome = { ran: true, verdict: { checks: { pass: true, reason: "ok" }, failsForRightReason: { pass: true, reason: "ok" }, real: { pass: true, reason: "ok" } } };
const tableInput = (plan: PlanDocument, recorded: string[]): ProofTableInput => ({
  plan, checkResults: recorded.map((checkId) => ({ checkId, status: "PASS" as const, testsRan: 3 })), scenarioRows: [], testProof: undefined, candidateDigest: "d", recordedCheckIds: recorded, changedTestFiles: [],
  changeFileList: [{ repository: "o/r", path: "src/index.js" }, { repository: "o/r", path: "test/index.test.js" }],
});
const proofOf = (items: TestProof["items"]): TestProof => ({ schemaVersion: 1, proofRules: PROOF_RULES_VERSION, candidateDigest: "d", status: "checked", note: "completed", changedTests: { added: 0, changed: 1, deleted: 0 }, items, durationMs: 1 } as unknown as TestProof);
const ruleRows = (plan: PlanDocument, items: TestProof["items"], recorded: string[], reviews: Record<string, TestReviewOutcome> = {}) => {
  const ruleInput = testRequirementInputOf(tableInput(plan, recorded), proofOf(items))!;
  return new Map(testRequirementProofOf({ ...ruleInput, reviews }).map((verdict) => [verdict.claimId, verdict]));
};

describe("E2E 1215: the rows the card read", () => {
  it("W1: no row reads 'should stay the same'; each goes to the independent review of the new test (failed before, passes now)", () => {
    const rows = ruleRows(W1, W1_ITEMS, W1_RECORDED);
    for (const id of ["1", "1.1", "1.2", "2"]) {
      expect(rows.get(id)?.reason, id).not.toBe("test_keep_not_shown");
      expect(rows.get(id), id).toMatchObject({ result: "could_not_check", reason: "review_not_asked" });
    }
    // Reviewed and passed: Proven as a change (as in RERUN2, 6 of 7), never "behaviour unchanged".
    const reviewed = ruleRows(W1, W1_ITEMS, W1_RECORDED, { [testReviewKeyForRequirement("proposed-1", "1")]: REVIEWED });
    expect(reviewed.get("1")).toMatchObject({ result: "proven", reason: "test_failed_before_passes_now" });
  });

  it("W4: the new route rows are not read as keep either", () => {
    const rows = ruleRows(W4, W4_ITEMS, W4_RECORDED);
    for (const id of ["1", "1.1", "1.2", "2"]) expect(rows.get(id)?.reason, id).not.toBe("test_keep_not_shown");
  });

  it("X3: every row of the new helper goes to the review, 'comes back unchanged' included; a keep-worded row whose test only failed because the code it tests is new reads 'needed the new code', never 'should stay the same'", () => {
    const rows = ruleRows(X3, X3_ITEMS, X3_RECORDED);
    for (const id of ["1", "1.1", "2", "2.1", "3", "3.1"]) expect(rows.get(id), id).toMatchObject({ result: "could_not_check", reason: "review_not_asked" });
    const unchanged = { ...X3, claims: [claim("1", "The behaviour of word_count is unchanged."), ...X3.claims.slice(1)] } as unknown as PlanDocument;
    expect(ruleRows(unchanged, X3_ITEMS, X3_RECORDED).get("1")).toMatchObject({ result: "checked_not_proven", reason: "test_keep_needed_new_code" });
  });
});

// ---- the pure rule: a requirement to keep (N4 kept)

const KEEP = { claimId: "3", text: "Numbers inside the table range give the same results as before.", visual: false, keepsBehaviour: true };
const item = (verdict: TestRequirementItem["verdict"], reason: TestRequirementItem["reason"]): TestRequirementItem => ({ checkId: "proposed-2", verdict, reason, granularity: "check" });
const keepVerdict = (items: TestRequirementItem[]) => testRequirementProofOf({
  claims: [KEEP], checkProves: { "proposed-2": ["3"] }, checkResults: [{ checkId: "proposed-2", status: "PASS" }], proofItems: items, weakening: [],
  changedTests: [{ path: "si_test.go", source: "func TestInRange(t *testing.T) {}" }], changedSources: ["si.go"], reviews: { [testReviewKeyForRequirement("proposed-2", "3")]: REVIEWED },
} satisfies TestRequirementInput)[0]!;

describe("E2E 1215: a requirement to keep, with a test of code the change adds", () => {
  it("a test that failed on the old code only because the code it tests is new never reads as behaviour changed, and is never Proven", () => {
    expect(keepVerdict([item("proves_change", "new_code_missing_on_old")])).toMatchObject({ result: "checked_not_proven", reason: "test_keep_needed_new_code" });
  });
  // ADVERSARIAL (false Proven): N4 is unchanged for an assertion that failed, a test that needed the change to load, and a test that failed by the runner's report.
  it("an assertion that failed on the old code, or an existing test that needed the change to load, still reads not shown unchanged", () => {
    for (const reason of ["assertion_failed_on_old", "failed_on_old", "needs_change_to_load"] as const) expect(keepVerdict([item("proves_change", reason)]), reason).toMatchObject({ result: "checked_not_proven", reason: "test_keep_not_shown" });
    // The weakest wins: a missing-name item beside an assertion that failed is still not shown unchanged.
    expect(keepVerdict([item("proves_change", "new_code_missing_on_old"), { ...item("proves_change", "assertion_failed_on_old"), checkId: "proposed-2" }])).toMatchObject({ reason: "test_keep_not_shown" });
  });
});

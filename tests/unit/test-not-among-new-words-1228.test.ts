// OP-ROWS 1228, item 3 (words only): `test_not_among_new` said "the test linked to this requirement was not added or changed" when the change DID add tests and none of them has the name the plan gave. It now says that. The rule's
// reading, its code and every field are as they were: how a link is matched is the owner's decision, and the Cloud copy of the contracts must not see a new code.
import { describe, expect, it } from "vitest";
import { TEST_REQUIREMENT_REASONS, TEST_REQUIREMENT_WORDS, requirementProofWords, testRequirementProofOf, testRequirementSentence, testReviewKey, testReviewKeyForRequirement, type TestRequirementInput, type TestRequirementItem } from "../../packages/contracts/src/index.js";

const OLD_WORDS = "Not proven: the test linked to this requirement was not added or changed, so it was not shown failing before the change";
const FILE = "tests/orders.test.ts";

describe("the sentence", () => {
  it("says the change added tests and none has the name the plan gave, and no longer says the linked test was not added", () => {
    const words = TEST_REQUIREMENT_WORDS.test_not_among_new;
    expect(words).toBe("Not proven: none of the tests the change added or changed has the name the plan gave this requirement's test, so it was not shown failing before the change");
    expect(words).not.toContain("was not added or changed");
    expect(words).not.toBe(OLD_WORDS);
    expect(words.startsWith("Not proven: ")).toBe(true);
    expect(words.length).toBeLessThanOrEqual(200);
  });

  it("is the one sentence every surface reads: the rule's sentence, the requirement's words, the verdict's own", () => {
    expect(testRequirementSentence({ reason: "test_not_among_new" })).toBe(TEST_REQUIREMENT_WORDS.test_not_among_new);
    expect(requirementProofWords({ kind: "test", reason: "test_not_among_new" })).toBe(TEST_REQUIREMENT_WORDS.test_not_among_new);
  });

  it("adds no code and no other sentence: the reasons are the ones the Cloud copy knows", () => {
    expect([...TEST_REQUIREMENT_REASONS]).toEqual([
      "test_failed_before_passes_now", "test_unchanged_passes_both", "test_unchanged_prediction_wrong", "test_failed_now", "test_not_run", "test_passes_without_change", "test_needed_new_code", "test_keep_not_shown", "test_keep_needed_new_code",
      "test_old_run_unclear", "test_old_code_does_not_build", "test_weakened_existing", "test_does_not_name_requirement", "test_not_about_the_change", "test_negative_only", "test_not_a_refusal", "test_not_among_new", "no_pictures_to_judge",
      "review_not_asked", "review_not_checked", "review_not_set_up", "review_failed",
    ]);
    expect(Object.keys(TEST_REQUIREMENT_WORDS).sort()).toEqual([...TEST_REQUIREMENT_REASONS].sort());
    expect(TEST_REQUIREMENT_WORDS.test_passes_without_change).toBe("Not proven: the test also passes without the change");
    expect(TEST_REQUIREMENT_WORDS.test_needed_new_code).toBe("Not proven: on the unchanged code the test could not load, so it did not show the requirement failing");
  });
});

describe("when the rule says it: the change always has tests the plan's name did not match", () => {
  const claims = [{ claimId: "1", text: "An order is refused when it is empty", visual: false }];
  const answer = { pass: true, reason: "ok" };
  const reviewed = { ran: true as const, verdict: { checks: answer, failsForRightReason: answer, real: answer } };
  const item = (test: string | undefined, over: Partial<TestRequirementItem> = {}): TestRequirementItem => ({ checkId: "k", granularity: test === undefined ? "check" : "test", ...(test === undefined ? {} : { test }), verdict: "proves_change", reason: "assertion_failed_on_old", ...over });
  const input = (items: TestRequirementItem[], links: string[] | undefined): TestRequirementInput => ({
    claims, checkProves: { k: ["1"] }, checkResults: [{ checkId: "k", status: "PASS" }], proofItems: items, weakening: [], changedTests: [{ path: FILE, source: "x" }], changedSources: [],
    reviews: { [testReviewKey("k")]: reviewed, [testReviewKeyForRequirement("k", "1")]: reviewed }, ...(links === undefined ? {} : { testLinks: { "1": links } }),
  });
  const verdictOf = (items: TestRequirementItem[], links: string[] | undefined) => testRequirementProofOf(input(items, links))[0];

  it("new tests exist and none has the plan's name: the new sentence", () => {
    const verdict = verdictOf([item(`${FILE}::refuses an empty order`)], [`${FILE}::refuses a duplicate order`]);
    expect(verdict).toMatchObject({ result: "checked_not_proven", reason: "test_not_among_new" });
    expect(testRequirementSentence(verdict!)).toContain("none of the tests the change added or changed has the name the plan gave");
  });

  it("the plan's name matches a new test: no such sentence, the test is read", () => {
    expect(verdictOf([item(`${FILE}::refuses an empty order`)], [`${FILE}::refuses an empty order`])).toMatchObject({ result: "proven", reason: "test_failed_before_passes_now" });
  });

  it("no test of the change is read per test (none added or changed): never this reason, the whole check is read as it was", () => {
    for (const items of [[], [item(undefined)], [item(`${FILE}::x`, { verdict: "not_applicable" })]]) {
      const verdict = verdictOf(items, [`${FILE}::refuses an empty order`]);
      expect(verdict?.reason, JSON.stringify(items)).not.toBe("test_not_among_new");
    }
    expect(verdictOf([item(undefined)], undefined)?.reason).not.toBe("test_not_among_new");
  });

  it("property: whatever the items and links, the reason appears only beside at least one per-test item of the linked check", () => {
    let seed = 1228;
    const next = (): number => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const names = ["a", "b", "c"];
    const seen = new Set<string>();
    for (let round = 0; round < 400; round += 1) {
      const items = Array.from({ length: Math.floor(next() * 4) }, () => (next() < 0.25 ? item(undefined) : item(`${FILE}::${names[Math.floor(next() * 3)]!}`, { verdict: next() < 0.2 ? "not_applicable" : "proves_change" })));
      const links = next() < 0.2 ? undefined : next() < 0.1 ? [] : [`${FILE}::${names[Math.floor(next() * 3)]!}`];
      const verdict = verdictOf(items, links);
      seen.add(verdict?.reason ?? "none");
      if (verdict?.reason === "test_not_among_new") expect(items.some((entry) => entry.granularity === "test" && entry.verdict !== "not_applicable"), JSON.stringify({ items, links })).toBe(true);
    }
    expect(seen.has("test_not_among_new")).toBe(true);
  });
});

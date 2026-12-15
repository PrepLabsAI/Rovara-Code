// Follow-up to the E2E 1215 keep fix (W1, W4, X3): three stricter-or-more-accurate changes, each pinned here.
//   1. "unchanged" that describes OUTPUT or data ("text shorter than the limit comes back unchanged", "tests cover unchanged ... cases") is not a requirement to keep behaviour.
//   2. The planner and the plan critic never prove NEW behaviour with a name filter that matches nothing on today's code (`node --test-name-pattern`, `cargo test -- <name>`) and a "pass" prediction.
//   3. A requirement worded as one to keep whose test needed the new code has its own reason, `test_keep_needed_new_code`, and it holds Ready like `test_keep_not_shown`.
// Also `FILTER_ARG`: `--test-name-pattern` and `cargo test -- <name>` run part of a suite; node's plain `--test` does not.
import { describe, expect, it } from "vitest";
import { TEST_REQUIREMENT_REASONS, TEST_REQUIREMENT_WORDS, isKeepBehaviourRequirement, testRequirementProofOf, testReviewKeyForRequirement, type PlanClaim, type PlanDocument, type TestRequirementInput, type TestRequirementItem } from "@agentx/contracts";
import type { TestReviewOutcome } from "../../../packages/contracts/src/test-review-verdict.js";
import { buildProofSummary } from "../../../packages/broker/src/core/proof/proof-summary.js";
import { isImplementationDetail, keepReadingOf, wholeSuiteRunsOf, type ProofRow } from "../../../packages/broker/src/core/proof/proof-table.js";
import { NEW_BEHAVIOUR_CHECK_GUIDANCE, planChecksInstructions } from "../../../packages/broker/src/developer/plan-instructions.js";
import { CHECK_READING_RULES, planCritiquePrompt } from "../../../packages/broker/src/rovara-code/critic.js";

// ---- 1. keep words

describe("follow-up 1215: 'unchanged' describing output is not a requirement to keep", () => {
  // Kills: the keep matcher reading any "unchanged" as keep (X3 claims 1 and 4 read "should stay the same" for a new helper).
  it.each([
    "A text of at most max_chars characters comes back unchanged, including when its length equals max_chars.",
    "Text shorter than the limit comes back unchanged.",
    "The input is returned unchanged when it already fits.",
    "The function returns the text unchanged if it is short enough.",
    "Unit tests cover unchanged, truncated, multi-byte and tiny-limit cases.",
    "Unchanged input is passed back as it is.",
    "Unchanged text is not cut.",
    "Short values pass through unchanged.",
  ])("released: %s", (text) => {
    expect(isKeepBehaviourRequirement(text), text).toBe(false);
  });

  // ADVERSARIAL (false Proven): every real keep shape stays a keep; nothing here loosens.
  it.each([
    "Existing behaviour of src/app.js is unchanged.",
    "The behaviour of word_count is unchanged.",
    "The parseDuration function in src/duration.ts keeps working as before.",
    "Numbers inside the table range give the same results as before.",
    "The response shape stays the same.",
    "The summary route is unchanged.",
    "The Export CSV button on the orders page is unchanged",
    "No change to the behaviour of the existing routes.",
    "The public API is unchanged.",
    // A keep sentence beside an output sentence is still a keep.
    "The text comes back unchanged, and the behaviour of existing callers is unchanged.",
  ])("still a keep: %s", (text) => {
    expect(isKeepBehaviourRequirement(text), text).toBe(true);
  });

  // ADVERSARIAL (combined review 1215, false Proven): an output shape that names TODAY's output kept for callers is a keep. Released, a test that failed on the unchanged code (the payload changed) would read as new behaviour shown.
  it.each([
    "The API returns the existing payload unchanged.",
    "GET /orders returns the current response body unchanged.",
    "Other requests pass through unchanged.",
    "Without the flag, the response comes back unchanged.",
    "Otherwise the text is returned unchanged.",
    "Callers get their data back: the function returns it unchanged as today.",
    "Responses for old clients are returned unchanged.",
  ])("keep context holds the keep: %s", (text) => {
    expect(isKeepBehaviourRequirement(text), text).toBe(true);
  });
  it("keepReadingOf: a keep with an output shape measured failing on the old code stays a keep (never read as new and proven)", () => {
    expect(keepReadingOf(plan("The API returns the existing payload unchanged."), { "proposed-1": ["1"] }, "1", new Set(), new Set(["proposed-1"])).keeps).toBe(true);
  });

  it("an 'unchanged' requirement that also asks for something new is not a keep, as before", () => {
    expect(isKeepBehaviourRequirement("The API is unchanged but adds a total field.")).toBe(false);
  });

  // Kills: the release leaking into the detail classifier of 5c7293251 (a keep that names a file or a code name is never a detail).
  it.each([
    "Existing behaviour of src/app.js is unchanged",
    "The parseDuration function in src/duration.ts keeps working as before",
    "src/app.js behaves as before",
  ])("a keep wording naming code is never an implementation detail: %s", (text) => {
    const claim: PlanClaim = { id: "1.2", text };
    expect(isImplementationDetail(claim, false), text).toBe(false);
  });

  // The path the card reads: a plan whose check is predicted pass and measured failing (W1/X3 shape); only the real keep wording stays a keep.
  const plan = (text: string): PlanDocument => ({
    claims: [{ id: "1", text }],
    notChanging: [],
    checks: { proposed: [{ id: "proposed-1", label: "t", command: { executable: "cargo", args: ["test"], cwd: "repo" } }], proves: { "proposed-1": ["1"] }, expectOnBase: { "proposed-1": "pass" } },
  }) as unknown as PlanDocument;
  it("keepReadingOf: 'comes back unchanged' measured failing on the old code is new behaviour; 'the behaviour is unchanged' is still a keep", () => {
    const failed = new Set(["proposed-1"]);
    const proves = { "proposed-1": ["1"] };
    expect(keepReadingOf(plan("A short text comes back unchanged."), proves, "1", new Set(), failed).keeps).toBe(false);
    expect(keepReadingOf(plan("The behaviour of truncate callers is unchanged."), proves, "1", new Set(), failed).keeps).toBe(true);
  });
});

// ---- 3. the keep row's own reason

const REVIEWED: TestReviewOutcome = { ran: true, verdict: { checks: { pass: true, reason: "ok" }, failsForRightReason: { pass: true, reason: "ok" }, real: { pass: true, reason: "ok" } } };
const item = (verdict: TestRequirementItem["verdict"], reason: TestRequirementItem["reason"]): TestRequirementItem => ({ checkId: "proposed-2", verdict, reason, granularity: "check" });
const verdictOf = (claimText: string, keepsBehaviour: boolean, items: TestRequirementItem[]) => testRequirementProofOf({
  claims: [{ claimId: "3", text: claimText, visual: false, keepsBehaviour }], checkProves: { "proposed-2": ["3"] }, checkResults: [{ checkId: "proposed-2", status: "PASS" }], proofItems: items, weakening: [],
  changedTests: [{ path: "si_test.go", source: "func TestInRange(t *testing.T) {}" }], changedSources: ["si.go"], reviews: { [testReviewKeyForRequirement("proposed-2", "3")]: REVIEWED },
} satisfies TestRequirementInput)[0]!;

describe("follow-up 1215: a keep row whose test needed the new code has its own reason", () => {
  // Kills: the keep row sharing `test_needed_new_code` with a row for new behaviour (which WEAKENED_REASONS cannot hold without holding every such row).
  it("keep reading: new_code_missing_on_old and a load failure read test_keep_needed_new_code", () => {
    const text = "Numbers inside the table range give the same results as before.";
    expect(verdictOf(text, true, [item("proves_change", "new_code_missing_on_old")])).toMatchObject({ result: "checked_not_proven", reason: "test_keep_needed_new_code" });
    expect(verdictOf(text, true, [item("could_not_run_on_old", "load_failure_on_old")])).toMatchObject({ result: "checked_not_proven", reason: "test_keep_needed_new_code" });
  });
  it("a row that is not a keep reads as before", () => {
    const text = "The table gives a new answer.";
    expect(verdictOf(text, false, [item("proves_change", "new_code_missing_on_old")])).toMatchObject({ result: "proven", reason: "test_failed_before_passes_now" });
    expect(verdictOf(text, false, [item("could_not_run_on_old", "load_failure_on_old")])).toMatchObject({ result: "checked_not_proven", reason: "test_needed_new_code" });
  });
  // ADVERSARIAL (false Proven): the other keep readings are untouched, and the weakest still wins.
  it("an assertion that failed on the old code stays 'not shown unchanged', and beats the new reason", () => {
    const text = "Numbers inside the table range give the same results as before.";
    expect(verdictOf(text, true, [item("proves_change", "assertion_failed_on_old")])).toMatchObject({ reason: "test_keep_not_shown" });
    expect(verdictOf(text, true, [item("proves_change", "new_code_missing_on_old"), item("proves_change", "assertion_failed_on_old")])).toMatchObject({ reason: "test_keep_not_shown" });
    expect(verdictOf(text, true, [item("does_not_prove", "passed_on_old")])).toMatchObject({ result: "proven" });
  });
  it("has fixed words that say Not proven and name the new code", () => {
    expect(TEST_REQUIREMENT_REASONS).toContain("test_keep_needed_new_code");
    expect(TEST_REQUIREMENT_WORDS.test_keep_needed_new_code).toBe("Not proven: the behaviour should stay the same, but the test needed the new code, so staying the same is not shown");
  });

  // Kills: the reason missing from WEAKENED_REASONS (a keep marked by the plan's prediction, not its words, could be a detail and read Ready).
  it("a detail row held by it is never left out of the merge", () => {
    const parent: ProofRow = { claimId: "1", requirement: "It works", evidence: [{ kind: "check", label: "unit", state: "proven" }], result: "proven" };
    const row = (extra: Partial<ProofRow>): ProofRow => ({ claimId: "1.2", requirement: "foo() is defined in src/a.js", evidence: [], result: "passed", implementationDetail: true, ...extra });
    const flagOf = (detail: ProofRow): boolean | undefined => buildProofSummary({ table: { rows: [parent, detail], notTested: [] }, checkResults: [] }).requirements.find((entry) => entry.id === "1.2")?.implementationDetail;
    const held = (reason: string) => ({ result: "checked_not_proven", reason, kind: "test", provenBy: [], words: "Not proven", simulatedSignIn: false }) as unknown as NonNullable<ProofRow["ruleVerdict"]>;
    expect(flagOf(row({}))).toBe(true);
    expect(flagOf(row({ ruleVerdict: held("test_keep_needed_new_code") }))).toBeUndefined();
    expect(flagOf(row({ ruleVerdict: held("test_keep_not_shown") }))).toBeUndefined();
    // The plain reason for a row that is not a keep still lets a detail go, as before.
    expect(flagOf(row({ ruleVerdict: held("test_needed_new_code") }))).toBe(true);
  });
});

// ---- FILTER_ARG: what runs only part of a suite

const suite = (executable: string, args: string[], kind = "test") => ({ id: "required-1", kind, label: "Tests", command: { executable, args, cwd: "repo/fx", timeoutSeconds: 600 } });
const wholeOf = (executable: string, args: string[]): string[] => [...wholeSuiteRunsOf({ claims: [], checks: { alsoRun: [suite(executable, args)] } } as unknown as PlanDocument)];

describe("follow-up 1215: which test commands run the whole suite", () => {
  // Kills: --test-name-pattern missing from the filters (a name-pattern run counted as the project's whole suite).
  it("a name pattern, a cargo name filter and cargo's --test target run part of the suite", () => {
    expect(wholeOf("node", ["--test", "--test-name-pattern=slugify"])).toEqual([]);
    expect(wholeOf("node", ["--test", "--test-name-pattern", "slugify"])).toEqual([]);
    expect(wholeOf("cargo", ["test", "--lib", "--", "tests::truncate_"])).toEqual([]);
    expect(wholeOf("cargo", ["test", "--", "--nocapture", "truncate"])).toEqual([]);
    expect(wholeOf("cargo", ["test", "--test", "integration"])).toEqual([]);
    expect(wholeOf("sh", ["-c", "cargo test --lib -- tests::truncate_"])).toEqual([]);
    // Combined review 1215: the name before any `--` is the same libtest filter; node's other selecting options too.
    expect(wholeOf("cargo", ["test", "truncate_"])).toEqual([]);
    expect(wholeOf("cargo", ["test", "-p", "core", "truncate_"])).toEqual([]);
    expect(wholeOf("node", ["--test", "--test-only"])).toEqual([]);
    expect(wholeOf("node", ["--test", "--test-skip-pattern=slow"])).toEqual([]);
    expect(wholeOf("node", ["--test", "--test-shard=1/2"])).toEqual([]);
  });
  // Kills: node's plain `--test` (the test runner) read as a filter, and cargo flags after `--` read as names.
  it("node's plain --test and cargo with no name are the whole suite", () => {
    expect(wholeOf("node", ["--test"])).toEqual(["required-1"]);
    expect(wholeOf("cargo", ["test"])).toEqual(["required-1"]);
    expect(wholeOf("cargo", ["test", "--lib"])).toEqual(["required-1"]);
    expect(wholeOf("cargo", ["test", "--", "--nocapture"])).toEqual(["required-1"]);
    expect(wholeOf("cargo", ["test", "--", "--test-threads", "1"])).toEqual(["required-1"]);
    expect(wholeOf("cargo", ["test", "-p", "core"])).toEqual(["required-1"]);
    expect(wholeOf("cargo", ["test", "--features", "full", "--workspace"])).toEqual(["required-1"]);
    expect(wholeOf("npm", ["run", "test"])).toEqual(["required-1"]);
  });
  it("the older filters still run part of the suite", () => {
    expect(wholeOf("pytest", ["-k", "slow"])).toEqual([]);
    expect(wholeOf("npx", ["vitest", "run", "--testNamePattern=x"])).toEqual([]);
    expect(wholeOf("go", ["test", "-run", "TestX", "./..."])).toEqual([]);
    expect(wholeOf("npm", ["test", "--", "--grep", "x"])).toEqual([]);
  });
});

// ---- 2. planner and critique wording

describe("follow-up 1215: a check of new behaviour must fail on today's code", () => {
  // Kills: the planner never told (W1, W4, X3 all predicted "pass" for a name filter that matches nothing).
  it("the planner is told, in the checks guidance", () => {
    expect(planChecksInstructions(["repo/x"])).toContain(NEW_BEHAVIOUR_CHECK_GUIDANCE);
    expect(NEW_BEHAVIOUR_CHECK_GUIDANCE).toMatch(/must actually FAIL on today's code/u);
    for (const filter of ["node --test-name-pattern", "pytest -k", "cargo test -- <name>", "--grep"]) expect(NEW_BEHAVIOUR_CHECK_GUIDANCE, filter).toContain(filter);
    expect(NEW_BEHAVIOUR_CHECK_GUIDANCE).toMatch(/NEW test file/u);
    expect(NEW_BEHAVIOUR_CHECK_GUIDANCE).toMatch(/Never select the new tests by a name filter/u);
  });
  // Kills: the critic's own advice ("target the test by name, for example --test-name-pattern=slugify") staying consistent with nothing.
  it("the plan critic never asks for a name filter that matches nothing today, and reports one", () => {
    const prompt = planCritiquePrompt({ plan: "plan", request: "r" });
    expect(prompt).toContain(CHECK_READING_RULES);
    expect(CHECK_READING_RULES).toMatch(/must FAIL on today's code/u);
    expect(CHECK_READING_RULES).toMatch(/Never ask for, or accept, a name filter that matches nothing on today's code/u);
    expect(CHECK_READING_RULES).toMatch(/report such a check as blocking/u);
    // It must not itself recommend the filter.
    expect(CHECK_READING_RULES).not.toMatch(/target the test by name/iu);
    // Combined review 1215: a name filter of tests that exist today, for a keep predicted to pass, is never reported (else the critic and keep-claim-expects-fail could send the planner back and forth).
    expect(CHECK_READING_RULES).toMatch(/already exist today, for a requirement that behaviour stays the same and predicted to pass, is correct: never report that one/u);
  });
});

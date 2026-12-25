// Batch P, lane P2 (DEEP-DIVE-PROVEN-RATE C3a, C3b, C3c): a requirement to KEEP behaviour is read from the control run C (the original code with its OWN tests) beside head's own report H, per test id, plus the independent review.
// Trust-critical: every case that must NOT read Proven is pinned beside the case the fix opens (false Proven stays 0):
//   C3b  a keep row is shown by tests that passed in C AND in H (P1's `keptPassed`), when both reports are trusted and read and C passed as a whole; B (old code + the change's new tests) no longer sinks it (L1, R1, W10).
//   C3c  a keep row whose only check is the project's suite with no new test in it has the same keep path (W6).
//   C3a  the reviewer of that keep row is sent the tests the control run measured, with their source, not only the lines the change added (W1, R4).
// Never: an untrusted or missing report (tests != "read"), a C that failed on the original code's own tests, no shared passing id, a linked test that is not among the kept ones, a weakening, a failed check, or no passed review.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PROOF_RULES_VERSION, ruleReadsAsKeep, controlKeepReadingOf, controlKeptChecksOf, keepShownByControl, testRequirementControlRunsOf, testRequirementProofOf, testReviewKeyForRequirement, type PlanDocument, type TestRequirementControlRun, type TestRequirementInput, type TestRequirementItem, type TestReviewOutcome } from "@agentx/contracts";
import { TestProofSchema, TestProofWriteSchema } from "../../../packages/contracts/src/test-proof.js";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../../packages/contracts/src/task-workflow-node.js";
import { KEPT_TESTS_RULE, testReviewPrompt } from "../../../packages/broker/src/core/build-step/test-review.js";
import { REVIEW_CONTEXT_FILE_MAX_CHARS, REVIEW_CONTEXT_FILES_MAX, REVIEW_CONTEXT_MAX_CHARS } from "../../../packages/broker/src/core/build-step/test-review-context.js";
import { keptTestFilesOf, readKeptTestRules, runTestReviews, withTestRules } from "../../../packages/broker/src/core/build-step/test-review-run.js";
import { proofParts } from "../../../packages/broker/src/core/proof/proof-section.js";
import { MemoryDocumentStore } from "../../../packages/broker/src/ports/memory-document-store.js";
import { workspaceKeys } from "../../../packages/broker/src/core/task-flow/workspace-location.js";
import { ORG } from "../../support/service-host.js";
import { promptRequirements } from "../../support/test-review-replies.js";

const pass = { pass: true, reason: "ok" };
const REVIEWED: TestReviewOutcome = { ran: true, verdict: { checks: pass, failsForRightReason: pass, real: pass } };
const FAILED_REVIEW: TestReviewOutcome = { ran: true, verdict: { checks: { pass: false, reason: "no kept test calls greet" }, failsForRightReason: pass, real: pass } };
const KEEP = { claimId: "2", text: "Existing Map and Filter behaviour is unchanged.", visual: false, keepsBehaviour: true };
const NEW = { claimId: "2", text: "Chunk splits a slice into parts of size n.", visual: false };
const CHECK = "proposed-2";

const control = (over: Partial<TestRequirementControlRun> = {}): TestRequirementControlRun => ({ checkId: CHECK, after: "passed", tests: "read", keptPassed: ["example.com/m/sliceutil::TestMap", "example.com/m/sliceutil::TestFilter"], controlFailedCount: 0, regressedCount: 0, ...over });
const checkItem = (verdict: TestRequirementItem["verdict"], reason: TestRequirementItem["reason"], checkId = CHECK): TestRequirementItem => ({ checkId, verdict, reason, granularity: "check" });
const testItem = (test: string, verdict: TestRequirementItem["verdict"], reason: TestRequirementItem["reason"], checkId = CHECK): TestRequirementItem => ({ checkId, verdict, reason, granularity: "test", test });
// L1 as measured: B (old code + the change's new chunk_test.go) does not compile, so the whole check reads "could not load" on the old code.
const L1_B = [checkItem("could_not_run_on_old", "load_failure_on_old")];

function input(over: Partial<TestRequirementInput> = {}): TestRequirementInput {
  return {
    claims: [KEEP], checkProves: { [CHECK]: ["2"] }, checkResults: [{ checkId: CHECK, status: "PASS" }], proofItems: L1_B, weakening: [],
    changedTests: [{ path: "sliceutil/chunk_test.go", source: "func TestChunk(t *testing.T) {}" }], changedSources: ["sliceutil/chunk.go"], reviews: { [testReviewKeyForRequirement(CHECK, "2")]: REVIEWED }, ...over,
  };
}
const verdictOf = (over: Partial<TestRequirementInput> = {}) => testRequirementProofOf(input(over))[0];

describe("C3b: a requirement to keep reads C and H by test id", () => {
  // Kills: the keep reading still taken from B (L1 read "the test needed the new code").
  it("L1: B does not compile (the new test file), C and H passed TestMap and TestFilter: proven once reviewed, 'review pending' before", () => {
    expect(verdictOf()).toMatchObject({ result: "checked_not_proven", reason: "test_keep_needed_new_code" });
    expect(verdictOf({ controlRuns: [control()] })).toMatchObject({ result: "proven", reason: "test_unchanged_passes_both" });
    expect(verdictOf({ controlRuns: [control()], reviews: {} })).toMatchObject({ result: "could_not_check", reason: "review_not_asked" });
    expect(verdictOf({ controlRuns: [control()], reviews: { [testReviewKeyForRequirement(CHECK, "2")]: FAILED_REVIEW } })).toMatchObject({ result: "checked_not_proven", reason: "review_failed" });
  });

  it("W10: B per test holds the new out-of-range test that failed on the old code; C and H passed the in-range ones: proven by C", () => {
    const items = [testItem("example.com/si::TestBug106", "proves_change", "failed_on_old")];
    expect(verdictOf({ proofItems: items })).toMatchObject({ result: "checked_not_proven", reason: "test_keep_not_shown" });
    expect(verdictOf({ proofItems: items, controlRuns: [control({ keptPassed: ["example.com/si::TestSI"] })] })).toMatchObject({ result: "proven", reason: "test_unchanged_passes_both" });
  });

  // ADVERSARIAL: missing or untrusted reports never prove (tests != "read").
  it.each(["no_control_report", "no_head_report", "report_cut", "not_trusted"] as const)("tests %s: the control run says nothing; the keep row reads B as before (never proven)", (tests) => {
    expect(verdictOf({ controlRuns: [control({ tests })] })).toMatchObject({ result: "checked_not_proven", reason: "test_keep_needed_new_code" });
  });

  // ADVERSARIAL: C must PASS as a whole; a C that failed on the original code's own tests never shows the behaviour unchanged, even when B alone would have proven it.
  it("C failed on the old code's own tests: not shown unchanged, whatever B and keptPassed say", () => {
    const bProves = [checkItem("does_not_prove", "passed_on_old")];
    expect(verdictOf({ proofItems: bProves })).toMatchObject({ result: "proven" });
    expect(verdictOf({ proofItems: bProves, controlRuns: [control({ after: "failed", controlFailedCount: 2 })] })).toMatchObject({ result: "checked_not_proven", reason: "test_keep_not_shown" });
    // The same failures on head (D5) are not about the change: C then says nothing (B's reading stands), and it never proves by itself.
    expect(verdictOf({ proofItems: bProves, controlRuns: [control({ after: "failed", controlFailedCount: 2, unrelatedFailuresSameOnHead: true })] })).toMatchObject({ result: "proven" });
    expect(verdictOf({ controlRuns: [control({ after: "failed", controlFailedCount: 2, unrelatedFailuresSameOnHead: true })] })).toMatchObject({ result: "checked_not_proven", reason: "test_keep_needed_new_code" });
    // A C that failed with no failing test listed (it did not build) says nothing either.
    expect(verdictOf({ controlRuns: [control({ after: "failed", controlFailedCount: 0 })] })).toMatchObject({ reason: "test_keep_needed_new_code" });
  });

  it.each(["timed_out", "unknown", "not_run"] as const)("C %s: says nothing (never proven by it)", (after) => {
    expect(verdictOf({ controlRuns: [control({ after })] })).toMatchObject({ reason: "test_keep_needed_new_code" });
  });

  it("no test id passed in both (all in files the change touched, or none ran): says nothing", () => {
    expect(verdictOf({ controlRuns: [control({ keptPassed: [] })] })).toMatchObject({ reason: "test_keep_needed_new_code" });
    expect(verdictOf({ controlRuns: [control({ keptPassed: ["  "] })] })).toMatchObject({ reason: "test_keep_needed_new_code" });
  });

  // ADVERSARIAL: a requirement linked to its own tests is shown only by ITS tests among the kept ones.
  it("a requirement with links: only a kept test the links name shows it; a link to the change's new test never does", () => {
    expect(verdictOf({ controlRuns: [control()], testLinks: { "2": ["example.com/m/sliceutil::TestMap"] } })).toMatchObject({ result: "proven" });
    expect(verdictOf({ controlRuns: [control()], testLinks: { "2": ["sliceutil/chunk_test.go::TestChunk"] } })).not.toMatchObject({ result: "proven" });
  });

  // ADVERSARIAL (review P2 1216): a linked test of the requirement's own that failed on the original code by an ASSERTION shows that behaviour different there; the requirement's other, kept tests never hide it.
  it("a requirement with links: a linked new test that failed on the old code by an assertion keeps the row from Proven, and so does one that ran there and stopped at missing new code; one that could not load there does not", () => {
    const links = { "2": ["example.com/m/sliceutil::TestMap", "sliceutil/chunk_test.go::TestMapNil"] };
    const newTest = (verdict: TestRequirementItem["verdict"], reason: TestRequirementItem["reason"]) => [testItem("sliceutil/chunk_test.go::TestMapNil", verdict, reason)];
    expect(verdictOf({ controlRuns: [control()], testLinks: links, proofItems: newTest("proves_change", "assertion_failed_on_old") })).toMatchObject({ result: "checked_not_proven", reason: "test_keep_not_shown" });
    expect(verdictOf({ controlRuns: [control()], testLinks: links, proofItems: newTest("proves_change", "failed_on_old") })).toMatchObject({ result: "checked_not_proven", reason: "test_keep_not_shown" });
    expect(verdictOf({ controlRuns: [control()], testLinks: links, proofItems: newTest("proves_change", "new_code_missing_on_old") })).toMatchObject({ result: "checked_not_proven", reason: "test_keep_needed_new_code" });
    expect(verdictOf({ controlRuns: [control()], testLinks: links, proofItems: newTest("could_not_run_on_old", "load_failure_on_old") })).toMatchObject({ result: "proven" });
    // The same new test NOT linked (W10: the change's new test beside the kept ones) says nothing of the behaviour to keep.
    expect(verdictOf({ controlRuns: [control()], testLinks: { "2": ["example.com/m/sliceutil::TestMap"] }, proofItems: newTest("proves_change", "assertion_failed_on_old") })).toMatchObject({ result: "proven" });
  });

  it("a weakening, a check that failed or did not run on head still decides", () => {
    expect(verdictOf({ controlRuns: [control()], weakening: [{ checkId: CHECK, skippedBefore: 0, skippedAfter: 1, absentOnNewCount: 0 }] })).toMatchObject({ result: "checked_not_proven", reason: "test_weakened_existing" });
    expect(verdictOf({ controlRuns: [control()], weakening: [{ checkId: CHECK, skippedBefore: 0, skippedAfter: 0, absentOnNewCount: 3 }] })).toMatchObject({ reason: "test_weakened_existing" });
    expect(verdictOf({ controlRuns: [control()], checkResults: [{ checkId: CHECK, status: "FAILED" }] })).toMatchObject({ result: "failed" });
    expect(verdictOf({ controlRuns: [control()], checkResults: [{ checkId: CHECK, status: "UNKNOWN" }] })).toMatchObject({ result: "could_not_check", reason: "test_not_run" });
  });

  it("one weak link blocks: a second linked check that was not shown keeps the row from Proven", () => {
    const over = { checkProves: { [CHECK]: ["2"], "proposed-3": ["2"] }, checkResults: [{ checkId: CHECK, status: "PASS" as const }, { checkId: "proposed-3", status: "PASS" as const }], reviews: { [testReviewKeyForRequirement(CHECK, "2")]: REVIEWED, [testReviewKeyForRequirement("proposed-3", "2")]: REVIEWED } };
    expect(verdictOf({ ...over, controlRuns: [control()], proofItems: [...L1_B, checkItem("proves_change", "assertion_failed_on_old", "proposed-3")] })).toMatchObject({ reason: "test_keep_not_shown" });
    expect(verdictOf({ ...over, controlRuns: [control(), control({ checkId: "proposed-3" })], proofItems: L1_B })).toMatchObject({ result: "proven" });
    // Two runs on one check: one that shows it and one that does not, never proven.
    expect(verdictOf({ controlRuns: [control(), control({ after: "failed", controlFailedCount: 1 })] })).toMatchObject({ reason: "test_keep_not_shown" });
  });

  // ADVERSARIAL: only a requirement to keep reads C; one that asks for something new is never proven by old tests passing.
  it("a requirement of new behaviour never reads the control run", () => {
    expect(verdictOf({ claims: [NEW], controlRuns: [control()] })).toMatchObject({ result: "checked_not_proven", reason: "test_needed_new_code" });
    expect(verdictOf({ claims: [{ ...KEEP, text: "Map is unchanged and now also accepts nil." }], controlRuns: [control()] })).toMatchObject({ reason: "test_needed_new_code" });
  });
});

describe("C3c: a requirement to keep proven only by the project's suite (W6)", () => {
  const suiteOnly = { checkProves: { "proposed-1": ["2"] }, checkResults: [{ checkId: "proposed-1", status: "PASS" as const }], proofItems: [checkItem("not_applicable", "not_a_test_check", "proposed-1")], reviews: { [testReviewKeyForRequirement("proposed-1", "2")]: REVIEWED } } satisfies Partial<TestRequirementInput>;
  it("the suite has no item of its own: with no control run the rule has no verdict (as before); with one that shows it, proven once reviewed", () => {
    expect(testRequirementProofOf(input(suiteOnly))).toEqual([]);
    expect(verdictOf({ ...suiteOnly, controlRuns: [control({ checkId: "proposed-1" })] })).toMatchObject({ result: "proven", reason: "test_unchanged_passes_both", checkIds: ["proposed-1"] });
    expect(verdictOf({ ...suiteOnly, controlRuns: [control({ checkId: "proposed-1" })], reviews: {} })).toMatchObject({ reason: "review_not_asked" });
  });
  it("an untrusted or failing control run does not bring the suite under the rule as a proof", () => {
    expect(testRequirementProofOf(input({ ...suiteOnly, controlRuns: [control({ checkId: "proposed-1", tests: "not_trusted" })] }))).toEqual([]);
    expect(verdictOf({ ...suiteOnly, controlRuns: [control({ checkId: "proposed-1", after: "failed", controlFailedCount: 1 })] })).toMatchObject({ result: "checked_not_proven", reason: "test_keep_not_shown" });
    // A requirement of new behaviour on the same suite: no verdict, as before.
    expect(testRequirementProofOf(input({ ...suiteOnly, claims: [NEW], controlRuns: [control({ checkId: "proposed-1" })] }))).toEqual([]);
  });
});

describe("the control helpers", () => {
  it("maps readiness ids to the plan's check ids, dropping a run that maps to none", () => {
    const runs = testRequirementControlRunsOf([{ ...control({ checkId: "readiness:0" }) }, { ...control({ checkId: "readiness:9" }) }], (id) => (id === "readiness:0" ? "proposed-1" : undefined));
    expect(runs.map((run) => run.checkId)).toEqual(["proposed-1"]);
    expect(testRequirementControlRunsOf(undefined, () => "x")).toEqual([]);
  });
  it("controlKeptChecksOf names only checks every run shows", () => {
    expect([...controlKeptChecksOf([control(), control({ checkId: "b", tests: "report_cut" }), control({ checkId: "c" }), control({ checkId: "c", after: "failed", controlFailedCount: 1 })])]).toEqual([CHECK]);
  });
  it("controlKeepReadingOf de-duplicates ids", () => {
    expect(controlKeepReadingOf(control({ keptPassed: ["a::t", "a::t"] }), undefined)).toEqual({ shown: true, tests: ["a::t"] });
  });
});

// ---- T4 property: a keep row is Proven only with per-test evidence on both sides (C and H, or B's passed_on_old) and a passed review; untrusted control evidence alone never proves.

function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => { state = (state * 1664525 + 1013904223) >>> 0; return state / 2 ** 32; };
}
const pick = <T,>(next: () => number, values: readonly T[]): T => values[Math.floor(next() * values.length)]!;
const ITEM_SHAPES: ReadonlyArray<Pick<TestRequirementItem, "verdict" | "reason">> = [
  { verdict: "does_not_prove", reason: "passed_on_old" }, { verdict: "proves_change", reason: "failed_on_old" }, { verdict: "proves_change", reason: "assertion_failed_on_old" }, { verdict: "proves_change", reason: "new_code_missing_on_old" },
  { verdict: "could_not_run_on_old", reason: "load_failure_on_old" }, { verdict: "could_not_run_on_old", reason: "old_code_does_not_build" }, { verdict: "could_not_run_on_old", reason: "unrecognized_failure_on_old" }, { verdict: "not_applicable", reason: "not_a_test_check" },
];
const REVIEWS: ReadonlyArray<TestReviewOutcome | undefined> = [REVIEWED, REVIEWED, FAILED_REVIEW, { ran: false, failure: "timeout" }, undefined];

describe("property (T4): never a false Proven for a requirement to keep", () => {
  it("over 6000 random measurements, every Proven keep row has a passed review, a passing check and per-test evidence on both sides for every linked check", () => {
    const next = rng(20261216);
    let provenByControlOnly = 0;
    for (let round = 0; round < 6000; round += 1) {
      const checks = ["c1", "c2"].slice(0, 1 + Math.floor(next() * 2));
      const items: TestRequirementItem[] = checks.flatMap((checkId) => (next() < 0.25 ? [] : [{ checkId, ...pick(next, ITEM_SHAPES), granularity: "check" as const }]));
      const runs: TestRequirementControlRun[] = checks.flatMap((checkId) => (next() < 0.3 ? [] : [{ checkId, after: pick(next, ["passed", "failed", "timed_out", "unknown", "not_run"] as const), tests: pick(next, ["read", "no_control_report", "no_head_report", "report_cut", "not_trusted"] as const), keptPassed: next() < 0.3 ? [] : ["x::kept"], controlFailedCount: Math.floor(next() * 2), ...(next() < 0.3 ? { unrelatedFailuresSameOnHead: true as const } : {}), ...(next() < 0.85 ? { regressedCount: 0 } : next() < 0.5 ? { regressedCount: 1 } : {}) }]));
      const reviews = Object.fromEntries(checks.map((checkId) => [testReviewKeyForRequirement(checkId, "2"), pick(next, REVIEWS)]));
      const weakening = next() < 0.15 ? [{ checkId: checks[0]!, skippedBefore: 0, skippedAfter: 1, absentOnNewCount: 0 }] : [];
      const checkResults = checks.map((checkId) => ({ checkId, status: next() < 0.9 ? "PASS" as const : pick(next, ["FAILED", "UNKNOWN"] as const) }));
      const run = (controlRuns: TestRequirementControlRun[]) => testRequirementProofOf({ claims: [KEEP], checkProves: Object.fromEntries(checks.map((checkId) => [checkId, ["2"]])), checkResults, proofItems: items, weakening, changedTests: [], changedSources: [], reviews, controlRuns })[0];
      const verdict = run(runs);
      if (verdict?.result !== "proven") continue;
      const context = JSON.stringify({ items, runs, reviews, weakening, checkResults });
      if (verdict.checkIds.every((checkId) => !items.some((item) => item.checkId === checkId && item.verdict === "does_not_prove"))) provenByControlOnly += 1;
      expect(weakening.filter((entry) => verdict.checkIds.includes(entry.checkId)), context).toEqual([]);
      for (const checkId of verdict.checkIds) {
        expect(reviews[testReviewKeyForRequirement(checkId, "2")], context).toEqual(REVIEWED);
        expect(checkResults.find((result) => result.checkId === checkId)?.status, context).toBe("PASS");
        const mine = runs.filter((entry) => entry.checkId === checkId);
        const byControl = keepShownByControl(runs, checkId, undefined)?.shown === true;
        const byB = items.some((item) => item.checkId === checkId && item.verdict === "does_not_prove" && item.reason === "passed_on_old");
        expect(byControl || byB, context).toBe(true);
        // A control run that shows it is trusted, passed and names a test that passed in both.
        if (byControl) expect(mine.every((entry) => entry.tests !== "read" || entry.after !== "passed" || entry.keptPassed.length > 0), context).toBe(true);
        if (byControl) expect(mine.some((entry) => entry.tests === "read" && entry.after === "passed" && entry.keptPassed.length > 0), context).toBe(true);
        // A trusted control run that saw the original code's own tests fail (not the same on head) always blocks.
        expect(mine.some((entry) => entry.tests === "read" && entry.after === "failed" && entry.controlFailedCount > 0 && entry.unrelatedFailuresSameOnHead !== true), context).toBe(false);
        // Combine review: a trusted run with a test that passed in C and failed in H always blocks; a run that does not say shows nothing.
        expect(mine.some((entry) => entry.tests === "read" && entry.after === "passed" && (entry.regressedCount ?? 0) > 0), context).toBe(false);
        if (byControl) expect(mine.some((entry) => entry.tests === "read" && entry.after === "passed" && entry.regressedCount === 0), context).toBe(true);
      }
      // Untrusted control evidence never proves on its own: with every run made untrusted, the row is proven only where B alone proves it.
      const untrusted = run(runs.map((entry) => ({ ...entry, tests: "not_trusted" as const })));
      if (untrusted?.result === "proven") expect(untrusted.checkIds.every((checkId) => items.some((item) => item.checkId === checkId && item.verdict === "does_not_prove" && item.reason === "passed_on_old")), context).toBe(true);
    }
    // The generator reaches the new path (a row proven by control runs alone), so the property is not vacuous.
    expect(provenByControlOnly).toBeGreaterThan(20);
  });
});

describe("C3a: the reviewer is shown the tests the keep check ran", () => {
  it("the prompt carries keptTests and their files as untrusted data, redacted, and says how to read them only when present", () => {
    const base = { requirements: [{ id: "2", text: KEEP.text, keepsBehaviour: true as const }], testDiff: "+func TestChunk(t *testing.T) {}", results: { candidate: "passed" as const, original: { verdict: "could_not_run_on_old", reason: "load_failure_on_old" } } };
    const without = testReviewPrompt(base, "B");
    expect(without).not.toContain(KEPT_TESTS_RULE);
    const prompt = testReviewPrompt({ ...base, results: { ...base.results, keptTests: ["test/index.test.js::greet says hello"] }, keptTestFiles: [{ path: "test/index.test.js", text: "test('greet says hello', () => assert.equal(greet('a'), 'Hello, a')) // AKIAIOSFODNN7EXAMPLE" }] }, "B");
    expect(prompt.split("--- BEGIN UNTRUSTED DATA")[0]).toContain(KEPT_TESTS_RULE);
    const data = JSON.parse(prompt.split("\n").at(-2)!) as { keptTestFiles: Array<{ path: string; text: string }>; results: { keptTests: string[] } };
    expect(data.results.keptTests).toEqual(["test/index.test.js::greet says hello"]);
    expect(data.keptTestFiles[0]!.text).toContain("greet says hello");
    expect(data.keptTestFiles[0]!.text).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(KEPT_TESTS_RULE).toMatch(/never count for a requirement without keepsBehaviour/u);
    // Stricter, never looser: kept tests never excuse an edit of an existing test of the behaviour in the diff.
    expect(KEPT_TESTS_RULE).toMatch(/test diff still counts against the requirement: if it edits or removes an existing test of this behaviour/u);
    // A kept test id is the author's words too: its format characters are written out and a secret in it is redacted.
    const odd = testReviewPrompt({ ...base, results: { ...base.results, keptTests: ["test/a.test.js::ok\u202e AKIAIOSFODNN7EXAMPLE"] } }, "B");
    expect(odd).not.toContain("\u202e");
    expect(odd).not.toContain("AKIAIOSFODNN7EXAMPLE");
  });

  it("keptTestFilesOf reads each named test file once, skips ids with no test file (Go packages, JUnit classes), and is bounded like the review's context", async () => {
    const asked: string[] = [];
    const big = "x".repeat(REVIEW_CONTEXT_FILE_MAX_CHARS + 50);
    const read = async (_repository: string | undefined, path: string) => { asked.push(path); return path === "test/missing.test.js" ? undefined : big; };
    const ids = ["test/a.test.js::one", "test/a.test.js::two", "example.com/m/sliceutil::TestMap", "demo/CalcTest::adds", "src/app.js::not a test", "test/missing.test.js::x", ...Array.from({ length: REVIEW_CONTEXT_FILES_MAX + 3 }, (_, index) => `test/f${index}.test.js::t`)];
    const files = await keptTestFilesOf(ids, read, "app");
    expect(asked.filter((path) => path === "test/a.test.js")).toHaveLength(1);
    expect(asked).not.toContain("example.com/m/sliceutil");
    expect(asked).not.toContain("src/app.js");
    expect(files.length).toBeLessThanOrEqual(REVIEW_CONTEXT_FILES_MAX);
    expect(files.every((file) => file.text.length <= REVIEW_CONTEXT_FILE_MAX_CHARS)).toBe(true);
    expect(files.reduce((total, file) => total + file.text.length, 0)).toBeLessThanOrEqual(REVIEW_CONTEXT_MAX_CHARS);
    expect(await keptTestFilesOf(ids, undefined, "app")).toEqual([]);
    // A host that throws is not a gate: the file is left out.
    expect(await keptTestFilesOf(["test/a.test.js::one"], async () => { throw new Error("rate limit"); }, "app")).toEqual([]);
  });
});

describe("C3a + C3b through the run and the table (W1 shape)", () => {
  const taskId = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6e";
  const now = "2026-12-16T06:00:00.000Z";
  const CODE = createCandidateManifest([{ repositoryId: "app", commitSha: "d".repeat(40), treeSha: "e".repeat(40), baseCommitSha: "f".repeat(40) }]);
  const SLUG = { id: "proposed-1", label: "Slug tests pass", command: { cwd: "app", executable: "node", args: ["--test", "test/slugify.test.js"], timeoutSeconds: 60 } };
  const GREET = { id: "proposed-2", label: "Greet tests pass", command: { cwd: "app", executable: "node", args: ["--test", "test/index.test.js"], timeoutSeconds: 60 } };
  const PLAN: PlanDocument = {
    schemaVersion: 1, title: "Slugify", why: [{ text: "Slugs.", author: "Owner" }], notChanging: [], risks: [], decisions: [],
    claims: [{ id: "1", text: "slugify turns text into a lower-case slug" }, { id: "2", text: "Existing greet behaviour is unchanged" }],
    checks: { proposed: [SLUG, GREET], proves: { "proposed-1": ["1"], "proposed-2": ["2"] }, expectOnBase: { "proposed-1": "fail", "proposed-2": "pass" } },
  };
  const workflowOf = (): WorkflowSnapshot => WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }), stage: "PULL_REQUEST", state: "READY", candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [SLUG, GREET] },
    verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: "ws-1", recordedAt: now, results: [{ checkId: "proposed-1", status: "PASS" }, { checkId: "proposed-2", status: "PASS" }] },
    reviews: (["CRITIC", "SECURITY"] as const).map((role) => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now })),
    flow: { rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: now } },
  });
  const controlRun = (tests: "read" | "not_trusted") => ({ checkId: "readiness:1", command: "check", after: "passed", exitCode: 0, tests, keptPassed: tests === "read" ? ["test/index.test.js::greet says hello"] : [], keptPassedCount: tests === "read" ? 1 : 0, controlPassedCount: 1, headPassedCount: 1, controlFailed: [], controlFailedCount: 0, ...(tests === "read" ? { regressedCount: 0 } : {}) });
  const testProofOf = (tests: "read" | "not_trusted") => ({
    schemaVersion: 1, candidateDigest: CODE.digest, status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, durationMs: 1, proofRules: PROOF_RULES_VERSION,
    items: [{ checkId: "readiness:0", label: SLUG.label, granularity: "check", verdict: "proves_change", reason: "assertion_failed_on_old" }, { checkId: "readiness:1", label: GREET.label, granularity: "check", verdict: "not_applicable", reason: "not_a_test_check" }],
    controlRuns: [controlRun(tests)],
  });
  const files = [{ repository: "app", path: "test/slugify.test.js", status: "added", patch: "@@ -0,0 +1 @@\n+test('slugify', () => assert.equal(slugify('A B'), 'a-b'));" }, { repository: "app", path: "src/index.js", status: "modified", patch: "@@ -1 +1 @@\n+export const slugify = (t) => t;" }];
  const REPO: Record<string, string> = { "test/index.test.js": "test('greet says hello', () => { assert.equal(greet('Ann'), 'Hello, Ann'); });", "test/slugify.test.js": "test('slugify', () => assert.equal(slugify('A B'), 'a-b'));" };

  async function runWith(tests: "read" | "not_trusted", over: { plan?: PlanDocument; greetItem?: { verdict: string; reason: string }; members?: unknown[] } = {}) {
    const store = new MemoryDocumentStore();
    const prompts: string[] = [];
    const deps = {
      store, companyId: ORG, now: () => new Date(now), log: () => undefined, installModel: async () => ({ provider: "test", modelId: "reviewer" }), codeHosts: {}, projects: { revision: async () => undefined }, tierReviewMeter: async () => true,
      // The reviewer passes a keep row only when it is shown the greet test that the keep check ran (W1 failed "nothing in the diff calls greet").
      tierReviewCall: async ({ prompt }: { prompt: string }) => {
        prompts.push(prompt);
        const seesGreet = prompt.includes("Hello, Ann") && prompt.includes("greet says hello");
        return JSON.stringify({ answers: promptRequirements(prompt).map((requirement) => ({ id: requirement.id, checks: requirement.keepsBehaviour !== true || seesGreet ? pass : { pass: false, reason: "The test diff only exercises slugify" }, failsForRightReason: pass, real: pass, members: requirement.keepsBehaviour === true ? over.members ?? [] : [], conditions: [] })) });
      },
    } as never;
    const raw = testProofOf(tests);
    const testProof = TestProofSchema.parse(over.greetItem === undefined ? raw : { ...raw, items: [raw.items[0], { ...raw.items[1], ...over.greetItem }] });
    const read = { files: files.map((file) => ({ repository: "app", path: file.path, added: 1, removed: 0 })), complete: true };
    const proof = { plan: over.plan ?? PLAN, planOnly: true, testProof, checkBaseRuns: { "proposed-1": "failed", "proposed-2": "passed" } } as never;
    await runTestReviews(deps, { taskId, workspaceId: "ws-1" } as never, { workflow: workflowOf(), proof, read, files, readHeadFile: async (_repository, path) => REPO[path] });
    const kept = await readKeptTestRules(deps, (await workspaceKeys(deps, "ws-1")).workspaceKey, CODE.digest);
    const rows = proofParts(workflowOf(), withTestRules(proof, kept), read)?.table.rows ?? [];
    return { prompts, kept, rows };
  }

  it("the worker's fields write and read back", () => {
    expect(TestProofWriteSchema.safeParse(testProofOf("read")).success).toBe(true);
    expect(TestProofSchema.parse(testProofOf("read")).controlRuns?.[0]?.keptPassed).toEqual(["test/index.test.js::greet says hello"]);
  });

  // Kills: the reviewer still shown only the added lines (C3a), the suite check not brought under the rule (C3c), or the table not taking C as "passed on the unchanged code" (row stays "passed").
  it("trusted C and H: the greet row is reviewed on the greet test and reads Proven", async () => {
    const { prompts, kept, rows } = await runWith("read");
    const keepPrompt = prompts.find((prompt) => promptRequirements(prompt).some((requirement) => requirement.id === "2"));
    expect(keepPrompt).toContain(KEPT_TESTS_RULE);
    expect(kept!.reviews[testReviewKeyForRequirement("proposed-2", "2")]).toMatchObject({ ran: true, verdict: { checks: { pass: true } } });
    expect(rows.find((row) => row.claimId === "2")).toMatchObject({ result: "proven" });
    expect(rows.find((row) => row.claimId === "1")).toMatchObject({ result: "proven" });
  });

  // Kills: the run not saying that the kept tests show this requirement (`shownByKeptTests`), so a member it names, shown by an untouched test, fails every time (review 1224, B1).
  it("a named member quoted from the untouched test file reads Proven through the whole run; one no test holds does not", async () => {
    const line = "assert.equal(greet('Ann'), 'Hello, Ann');";
    const shown = await runWith("read", { members: [{ member: "greet", line, masked: false }] });
    expect(shown.rows.find((row) => row.claimId === "2")).toMatchObject({ result: "proven" });
    const missing = await runWith("read", { members: [{ member: "greet", line, masked: false }, { member: "wave", line: "assert.equal(wave('Ann'), 'Bye, Ann');", masked: false }] });
    expect(missing.rows.find((row) => row.claimId === "2")!.result).not.toBe("proven");
  });

  // ADVERSARIAL: an untrusted control run (the coding run's sandbox) never brings the row under the keep path; it stays not proven and no keep review is paid for.
  it("untrusted C: no keep review is asked for the greet row and it is not Proven", async () => {
    const { prompts, rows } = await runWith("not_trusted");
    expect(prompts.some((prompt) => promptRequirements(prompt).some((requirement) => requirement.id === "2"))).toBe(false);
    expect(rows.find((row) => row.claimId === "2")?.result).not.toBe("proven");
  });

  // ADVERSARIAL (review P2 1216): the review is sent the kept tests only for a requirement the RULE reads as one to keep. A tagged keep row whose words ask for something new is read by the rule from the change's tests (B), so its
  // review must judge those, never the old tests (else a review of the old tests would stand for a proof of new behaviour).
  // Combine with P3 (owner D3): the planner's keep tag makes the RULE read the row as one to keep whatever its words (the table then needs the reviewer's own `keep`), so the review follows the rule's reading: kept tests are sent.
  // The guard itself is unchanged: with no tag, words that ask for something new are never read as a keep, and then no kept tests reach the review.
  it("the review's kept tests follow the rule's keep reading: a keep-tagged row gets them (P3), an untagged row whose words ask for something new never would", async () => {
    const plan: PlanDocument = { ...PLAN, claims: [PLAN.claims[0]!, { id: "2", text: "greet now also accepts a title", kind: "keep" }] };
    const { prompts } = await runWith("read", { plan, greetItem: { verdict: "proves_change", reason: "assertion_failed_on_old" } });
    const keepPrompt = prompts.find((prompt) => promptRequirements(prompt).some((requirement) => requirement.id === "2"));
    expect(keepPrompt).toBeDefined();
    expect(keepPrompt).toContain(KEPT_TESTS_RULE);
    expect(ruleReadsAsKeep({ keepsBehaviour: true, text: "greet now also accepts a title", keepTagged: true })).toBe(true);
    expect(ruleReadsAsKeep({ keepsBehaviour: true, text: "greet now also accepts a title" })).toBe(false);
    expect(ruleReadsAsKeep({ keepsBehaviour: false, text: "Existing greet behaviour is unchanged", keepTagged: true })).toBe(false);
    expect(ruleReadsAsKeep({ keepsBehaviour: true, text: "Existing greet behaviour is unchanged" })).toBe(true);
  });
});

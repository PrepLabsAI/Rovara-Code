// Batch PROOF-PER-TEST (owner 2026-12-13, Fable finding 3): proof is per requirement, not per command. A requirement the plan links to its own tests is judged by THOSE tests' before-and-after results only; an extra new test that passes
// on both sides never sinks another requirement; a requirement whose linked test did not change is Not proven; a check with no per-test report (or a requirement with no link) is read as before, with the review matching it, and says so.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { MATCHED_BY_REVIEWER_NOTE, PROOF_RULES_VERSION, parsePlanDocument, planBlockFromWire, planFromWire, proofLine, requirementProofOf, testMatchesLink, testRequirementProofOf, testReviewKey, type PlanDocument, type TestRequirementInput, type TestRequirementItem } from "@agentx/contracts";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import type { TestReviewOutcome } from "../../packages/contracts/src/test-review-verdict.js";
import { buildProofSummary } from "../../packages/broker/src/core/proof/proof-summary.js";
import { proofParts, type ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import { testSourcesOf } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { testReviewPrompt } from "../../packages/broker/src/core/build-step/test-review.js";

const WRONG = "tests/auth.test.ts::rejects a wrong password";
const UNKNOWN = "tests/auth.test.ts::rejects an unknown user";
const LOCKED = "tests/auth.test.ts::rejects a locked account";
const answer = (pass: boolean) => ({ pass, reason: pass ? "ok" : "no good" });
const REVIEWED: TestReviewOutcome = { ran: true, verdict: { checks: answer(true), failsForRightReason: answer(true), real: answer(true) } };

describe("the rule reads a requirement's own tests", () => {
  const claims = ["1", "2", "3"].map((claimId) => ({ claimId, text: `Requirement ${claimId} is rejected`, visual: false }));
  const perTest = (test: string, verdict: TestRequirementItem["verdict"], reason: TestRequirementItem["reason"]): TestRequirementItem => ({ checkId: "k", granularity: "test", test, verdict, reason });
  const input = (items: TestRequirementItem[], links: Record<string, string[]> | undefined): TestRequirementInput => ({
    claims, checkProves: { k: ["1", "2", "3"] }, checkResults: [{ checkId: "k", status: "PASS" }], proofItems: items, weakening: [],
    changedTests: [{ path: "tests/auth.test.ts", source: "x" }], changedSources: [], reviews: { [testReviewKey("k")]: REVIEWED }, ...(links === undefined ? {} : { testLinks: links }),
  });
  const LINKS = { "1": [WRONG], "2": [UNKNOWN], "3": [LOCKED] };
  const resultsOf = (verdicts: ReturnType<typeof testRequirementProofOf>) => verdicts.map((verdict) => [verdict.claimId, verdict.result, verdict.reason]);

  // Kills: one verdict per command: only the wrong-password test changed, and requirements 2 and 3 read Proven from it.
  it("three requirements, one command: only the wrong-password test changed, so 1 is Proven and 2 and 3 are Not proven", () => {
    const verdicts = testRequirementProofOf(input([perTest(WRONG, "proves_change", "assertion_failed_on_old")], LINKS));
    expect(resultsOf(verdicts)).toEqual([["1", "proven", "test_failed_before_passes_now"], ["2", "checked_not_proven", "test_not_among_new"], ["3", "checked_not_proven", "test_not_among_new"]]);
    expect(verdicts[0]!.matchedByReviewer).toBeUndefined();
  });

  // Kills: one extra new test that passes on both sides sinking every requirement of the check (A4).
  it("an extra new test that passes on both sides does not sink the requirement whose own test failed before", () => {
    const items = [perTest(WRONG, "proves_change", "assertion_failed_on_old"), perTest("tests/auth.test.ts::still logs in", "does_not_prove", "passed_on_old")];
    expect(resultsOf(testRequirementProofOf(input(items, { "1": [WRONG] })).filter((verdict) => verdict.claimId === "1"))).toEqual([["1", "proven", "test_failed_before_passes_now"]]);
    // Without the link the whole check is read, as before, and the extra test does sink it: that is the fallback, labelled.
    expect(resultsOf(testRequirementProofOf(input(items, undefined)).filter((verdict) => verdict.claimId === "1"))).toEqual([["1", "checked_not_proven", "test_passes_without_change"]]);
  });

  // Kills: a link to a test that passed on both sides still reading Proven.
  it("a requirement whose own test passed on the original code too is Not proven, and one whose test failed before is Proven", () => {
    const items = [perTest(WRONG, "proves_change", "assertion_failed_on_old"), perTest(UNKNOWN, "does_not_prove", "passed_on_old"), perTest(LOCKED, "could_not_run_on_old", "test_missing_on_old")];
    expect(resultsOf(testRequirementProofOf(input(items, LINKS)))).toEqual([["1", "proven", "test_failed_before_passes_now"], ["2", "checked_not_proven", "test_passes_without_change"], ["3", "checked_not_proven", "test_needed_new_code"]]);
  });

  // Kills: a linked requirement still reading Proven with no review (T6 stays).
  it("the review is still needed: an unreviewed requirement with a failing-before test of its own is Couldn't check", () => {
    const unreviewed = { ...input([perTest(WRONG, "proves_change", "assertion_failed_on_old")], LINKS), reviews: {} };
    expect(resultsOf(testRequirementProofOf(unreviewed))).toEqual([["1", "could_not_check", "review_not_asked"], ["2", "checked_not_proven", "test_not_among_new"], ["3", "checked_not_proven", "test_not_among_new"]]);
  });

  // Kills: reading a check that wrote no per-test report as if it were scoped (a command with no report): today's reading, and the label.
  it("a check with no per-test report is read as before and says it was matched by the reviewer", () => {
    const wholeCheck: TestRequirementItem = { checkId: "k", granularity: "check", verdict: "proves_change", reason: "assertion_failed_on_old" };
    const verdicts = testRequirementProofOf(input([wholeCheck], LINKS));
    expect(verdicts.map((verdict) => verdict.result)).toEqual(["proven", "proven", "proven"]);
    expect(verdicts.every((verdict) => verdict.matchedByReviewer === true)).toBe(true);
    const [combined] = requirementProofOf({ tests: input([wholeCheck], LINKS) });
    expect(combined).toMatchObject({ result: "proven", matchedByReviewer: true });
    // And a requirement with no link at all, in a check that wrote a per-test report, is read from the whole check, also labelled.
    expect(testRequirementProofOf(input([perTest(WRONG, "proves_change", "assertion_failed_on_old")], { "1": [WRONG] }))[1]).toMatchObject({ claimId: "2", result: "proven", matchedByReviewer: true });
  });

  it("a link names a test file, a test name or file::name", () => {
    expect(testMatchesLink(WRONG, WRONG)).toBe(true);
    expect(testMatchesLink(WRONG, "tests/auth.test.ts")).toBe(true);
    expect(testMatchesLink(WRONG, "./tests/auth.test.ts")).toBe(true);
    expect(testMatchesLink(`packages/app/${WRONG.slice(0)}`, WRONG)).toBe(true);
    expect(testMatchesLink(WRONG, "rejects a wrong password")).toBe(true);
    expect(testMatchesLink(WRONG, "rejects")).toBe(false);
    expect(testMatchesLink(WRONG, "auth.test.ts")).toBe(true);
    expect(testMatchesLink(WRONG, "other.test.ts")).toBe(false);
    expect(testMatchesLink(WRONG, "")).toBe(false);
  });
});

describe("the proof table and the record, from a per-test report", () => {
  const taskId = "7b1c52e3-1d53-4a53-9d3b-0b6e9d0e2c22";
  const now = "2026-12-13T09:00:00.000Z";
  const CODE = createCandidateManifest([{ repositoryId: "app", commitSha: "f".repeat(40), treeSha: "9".repeat(40), baseCommitSha: "6".repeat(40) }]);
  const SUITE = { id: "proposed-1", label: "Auth tests pass", command: { cwd: "app", executable: "vitest", args: ["run", "--reporter=json", "--outputFile=r.json"], timeoutSeconds: 120 } };
  const item = (test: string | undefined, verdict: string, reason: string) => ({ checkId: "readiness:0", label: SUITE.label, granularity: test === undefined ? "check" : "test", ...(test === undefined ? {} : { test }), verdict, reason });
  const workflow = (): WorkflowSnapshot => {
    const review = (role: "CRITIC" | "SECURITY") => ({ operationId: randomUUID(), candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: now });
    return WorkflowSnapshotSchema.parse({
      ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }),
      stage: "PULL_REQUEST", state: "READY", candidate: CODE,
      checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [SUITE] },
      verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: "ws-1", recordedAt: now, results: [{ checkId: "proposed-1", status: "PASS" }] },
      reviews: [review("CRITIC"), review("SECURITY")], flow: { rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at: now } },
    });
  };
  const plan = (links: boolean): PlanDocument => ({
    schemaVersion: 1, title: "Login rejections", why: [{ text: "Bad logins must be refused.", author: "Priya" }], notChanging: [], risks: [], decisions: [],
    claims: [{ id: "1", text: "A wrong password is rejected" }, { id: "2", text: "An unknown user is rejected" }, { id: "3", text: "A locked account is rejected" }],
    checks: { proposed: [SUITE], proves: { "proposed-1": ["1", "2", "3"] }, expectOnBase: { "proposed-1": "fail" } },
    ...(links ? { provesTests: { "1": [WRONG], "2": [UNKNOWN], "3": [LOCKED] } } : {}),
  });
  const rows = (links: boolean, items: object[]) => {
    const patched = [{ path: "tests/auth.test.ts", status: "modified", patch: "@@ -1 +1,2 @@\n+it(\"rejects a wrong password\", () => { expect(login(\"bad\")).toBe(false); });" }];
    const proof: ProofContext = {
      plan: plan(links), planOnly: true, checkBaseRuns: { "proposed-1": "failed" },
      testProof: { schemaVersion: 1, candidateDigest: CODE.digest, status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, durationMs: 10, proofRules: PROOF_RULES_VERSION, items } as never,
      testRules: { reviews: { [testReviewKey("proposed-1")]: REVIEWED }, testSources: testSourcesOf(patched) },
    };
    const files = { files: [{ repository: "app", path: "src/auth.ts", added: 6, removed: 1 }, { repository: "app", path: "tests/auth.test.ts", added: 9, removed: 0 }], complete: true };
    return proofParts(workflow(), proof, files)!.table.rows;
  };

  // Kills: the table giving every requirement of the command the one proving test's verdict (the 3-requirement example of the owner's call).
  it("only the wrong-password test changed: 1 is Proven, 2 and 3 are Not proven, on the table and the record", () => {
    const built = rows(true, [item(WRONG, "proves_change", "assertion_failed_on_old")]);
    expect(built.map((row) => [row.claimId, row.result])).toEqual([["1", "proven"], ["2", "passed"], ["3", "passed"]]);
    expect(built[1]!.ruleVerdict).toMatchObject({ reason: "test_not_among_new", words: expect.stringContaining("not added or changed") });
    const record = buildProofSummary({ table: { rows: built, notTested: [] }, checkResults: [], pictures: [] });
    expect(record.requirements.map((requirement) => [requirement.id, requirement.status])).toEqual([["1", "proven"], ["2", "not_proven"], ["3", "not_proven"]]);
    expect(record.requirements[0]!.notes).toBeUndefined();
  });

  // Kills: one extra new passing test sinking the others through the check's weakest item.
  it("an extra new test that passes before and after leaves the other requirements as they were", () => {
    const built = rows(true, [item(WRONG, "proves_change", "assertion_failed_on_old"), item(UNKNOWN, "proves_change", "assertion_failed_on_old"), item("tests/auth.test.ts::still logs in", "does_not_prove", "passed_on_old")]);
    expect(built.map((row) => [row.claimId, row.result])).toEqual([["1", "proven"], ["2", "proven"], ["3", "passed"]]);
  });

  it("with no links the whole check is read, and the proven rows say they were matched by the reviewer", () => {
    const built = rows(false, [item(undefined, "proves_change", "assertion_failed_on_old")]);
    expect(built.map((row) => row.result)).toEqual(["proven", "proven", "proven"]);
    expect(built[0]!.ruleVerdict?.notes).toEqual([MATCHED_BY_REVIEWER_NOTE]);
    const record = buildProofSummary({ table: { rows: built, notTested: [] }, checkResults: [], pictures: [] });
    expect(record.requirements[0]!.notes).toEqual([MATCHED_BY_REVIEWER_NOTE]);
    expect(proofLine({ ...record, checks: [] })).toContain(`Note: ${MATCHED_BY_REVIEWER_NOTE}.`);
  });

  // Kills: the reviewer not being told which tests changed when it must match the requirement itself.
  it("the review is told which tests changed", () => {
    const prompt = testReviewPrompt({ requirement: "- A wrong password is rejected", testDiff: "+it(...)", results: { candidate: "passed", original: { verdict: "proves_change", reason: "assertion_failed_on_old" }, changedTests: [WRONG, "tests/auth.test.ts::still logs in"] } }, "b");
    expect(prompt).toContain("results.changedTests");
    expect(prompt).toContain("rejects a wrong password");
  });
});

describe("the planner can link a requirement to its tests", () => {
  const wire = {
    title: "Login rejections", why: [{ text: "Bad logins must be refused.", author: "Priya" }], notChanging: ["None"], risks: ["A rejected login could lock a person out"], decisions: [],
    claims: [{ id: "1", text: "A wrong password is rejected" }],
    provesTests: [{ claimId: "1", tests: [WRONG] }, { claimId: "1", tests: ["ignored: the first entry for a claim wins"] }],
  };
  it("the wire form becomes `provesTests` on the document, and the document reads back with it", () => {
    const document = planFromWire(wire);
    expect(document["provesTests"]).toEqual({ "1": [WRONG] });
    const read = parsePlanDocument(planBlockFromWire(wire), { kind: "requirements" });
    expect(read.ok ? read.plan.provesTests : read.errors).toEqual({ "1": [WRONG] });
  });
});

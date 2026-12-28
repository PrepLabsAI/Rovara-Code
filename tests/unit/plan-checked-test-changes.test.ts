// Plan-checked changes to existing tests (owner design 2026-12-03, no pause for a person). The plan names the tests it expects to change; the build is checked against the list; a change the plan did not name gets
// ONE extra builder turn, then the code reviewer's yes or no.
//   1. The plan carries an optional `expectedTestChanges`; a plan without it still reads and reads the same (backward compatible).
//   2. A planned change (same test, same kind) is allowed with no extra turn, and is listed with the plan's reason.
//   3. An unplanned delete gets one extra turn, then goes to the reviewer: a "no" (or no answer) blocks, a "yes" is allowed and highlighted.
//   4. A skip with no stated reason is never allowed; a skip always needs the reviewer's yes.
//   5. With no approved plan (Quick) the request stands in for the plan's list, with the same steps.
//   6. The extra turn is an ordinary send-back to coding: the same limits as any code fault, never a second one.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  AUTO_FIX_CODE_CLASS, EXPECTED_TEST_CHANGES_MAX, ExpectedTestChangeSchema, WORKFLOW_BLOCK_REASONS, WorkflowSnapshotSchema, WorkflowTestChangesSchema, autoFixDecision, blockWorkflow, createCandidateManifest,
  createWorkflowSnapshot, parsePlanDocument, planDocumentMarkdown, sendBackProblems, statedReasonsOf, unplannedTestChangeProblem, wholeTaskSpendUsd, workflowFindingFingerprint, workflowSendBackOffered,
  type EvidencePack, type WorkflowSnapshot, type WorkflowTestChanges,
} from "@agentx/contracts";
import { EXPECTED_TEST_CHANGES_GUIDANCE, planDocumentInstructions, withoutPlanQualityText } from "../../packages/broker/src/developer/plan-instructions.js";
import {
  decideTestChanges, entryFor, judgeTestChanges, kindCovers, observedTestChanges, readReviewerAnswers, recordOfStep, reviewerQuestion, sameTest, settleReviewFindings, testChangeSectionLines,
  type ObservedTestChange,
} from "../../packages/broker/src/core/proof/test-change-check.js";
import { applyTestChangeAnswers, builtTestChanges, judgeBuiltTestChanges, type TestChangeFacts } from "../../packages/broker/src/core/build-step/test-change-gate.js";
import { reviewPrompt } from "../../packages/broker/src/core/build-step/prompts.js";
import { testChangeSection } from "../../packages/broker/src/core/proof/pull-request-body.js";
import { workflowPullRequestBody } from "../../packages/broker/src/core/proof/workflow-pull-request-body.js";
import type { ChangedFileEntry } from "../../packages/broker/src/core/proof/verification-report.js";
import type { TaskFlowDeps } from "../../packages/broker/src/core/task-flow/deps.js";
import type { TaskRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { planAnswer, planDocument } from "../support/plan-documents.js";
import { TEST_COMPANY } from "../support/test-owner.js";

const NOW = "2026-12-03T10:00:00.000Z";
const taskId = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
const code = createCandidateManifest([{ repositoryId: "demo", commitSha: "1".repeat(40), treeSha: "1".repeat(40), baseCommitSha: "e".repeat(40) }]);

const ENTRY = { test: "tests/test_retry.py::test_timeout_throws", change: "update", reason: "Timeouts are now retried instead of thrown." } as const;
const file = (path: string, more: Partial<ChangedFileEntry> = {}): ChangedFileEntry => ({ repository: "demo", path, ...more });

// ---- 1. the plan format

describe("the plan's expected test changes", () => {
  it("is read from the planner's answer and kept", () => {
    const read = parsePlanDocument(planAnswer(planDocument({ expectedTestChanges: [ENTRY] })), { kind: "plan" });
    expect(read.ok && read.plan.expectedTestChanges).toEqual([ENTRY]);
  });

  it("is optional: a plan written before the member (or one that expects no test to change) reads exactly as it did", () => {
    const read = parsePlanDocument(planAnswer(planDocument()), { kind: "plan" });
    expect(read.ok).toBe(true);
    expect(read.ok && Object.hasOwn(read.plan, "expectedTestChanges")).toBe(false);
    const markdown = planDocumentMarkdown(planDocument(), { kind: "plan", version: 1, sha256: "a".repeat(64) });
    expect(markdown).not.toContain("Expected test changes");
  });

  it("refuses an empty list, an unknown kind, an empty reason, a reason with a line break, an unknown key and more entries than a plan may list", () => {
    const parse = (value: unknown) => parsePlanDocument(planAnswer(planDocument({ expectedTestChanges: value as never })), { kind: "plan" }).ok;
    expect(parse([])).toBe(false);
    expect(parse([{ ...ENTRY, change: "rename" }])).toBe(false);
    expect(parse([{ ...ENTRY, reason: " " }])).toBe(false);
    expect(parse([{ ...ENTRY, reason: "two\nlines" }])).toBe(false);
    expect(parse([{ ...ENTRY, extra: 1 }])).toBe(false);
    expect(parse(Array.from({ length: EXPECTED_TEST_CHANGES_MAX + 1 }, (_, index) => ({ ...ENTRY, test: `tests/t${String(index)}.py` })))).toBe(false);
    expect(ExpectedTestChangeSchema.safeParse(ENTRY).success).toBe(true);
  });

  it("is shown to the person in the plan's Markdown, and is absent when there is none", () => {
    const plan = planDocument({ expectedTestChanges: [ENTRY, { test: "tests/legacy/", change: "remove", reason: "The legacy importer is removed by this request." }] });
    const markdown = planDocumentMarkdown(plan, { kind: "plan", version: 1, sha256: "a".repeat(64) });
    expect(markdown).toContain("## Expected test changes\n- update tests/test_retry.py::test_timeout_throws: Timeouts are now retried instead of thrown.\n- remove tests/legacy/: The legacy importer is removed by this request.");
    expect(planDocumentMarkdown(planDocument(), { kind: "plan", version: 1, sha256: "a".repeat(64) })).not.toContain("Expected test changes");
  });

  it("is asked of the planner in generic words, and not of a worker that cannot read it", () => {
    const asked = planDocumentInstructions({ kind: "plan", path: "QUICK", planQuality: true });
    expect(asked).toContain(EXPECTED_TEST_CHANGES_GUIDANCE);
    expect(asked).toContain("`expectedTestChanges`");
    expect(asked).toContain("when the request changes behaviour that existing tests check, list each existing test that must change");
    // No language, runner or tool is named.
    expect(EXPECTED_TEST_CHANGES_GUIDANCE).not.toMatch(/pytest|jest|vitest|junit|mocha|cargo|go test|npm|\.py|\.ts/iu);
    expect(planDocumentInstructions({ kind: "design", path: "FULL", planQuality: true })).not.toContain("expectedTestChanges");
    expect(withoutPlanQualityText(asked)).not.toContain("expectedTestChanges");
  });
});

// ---- what the diff and the test report show

describe("the changes to existing tests the diff and the test report show", () => {
  it("reads a deleted, skipped, changed and moved test file, and the test ids that are gone from the new report", () => {
    const observed = observedTestChanges([
      file("tests/test_deleted.py", { added: 0, removed: 12, testsRemoved: true }),
      file("tests/test_skipped.py", { added: 1, removed: 1, testsSkipped: true }),
      file("tests/test_changed.py", { added: 3, removed: 2 }),
      file("tests/test_net_loss.py", { added: 1, removed: 6, testsRemoved: true }),
      file("tests/test_moved.py", { renamedFrom: "tests/test_old_name.py", added: 0, removed: 0 }),
      file("tests/test_new.py", { added: 20, removed: 0 }),
      file("src/app.py", { added: 5, removed: 5 }),
    ], ["tests/test_other.py::test_gone", "tests/test_other.py::test_gone"]);
    expect(observed).toEqual([
      { test: "tests/test_deleted.py", change: "remove" },
      { test: "tests/test_skipped.py", change: "skip" },
      { test: "tests/test_changed.py", change: "update" },
      { test: "tests/test_net_loss.py", change: "update" },
      { test: "tests/test_old_name.py", change: "update" },
      { test: "tests/test_other.py::test_gone", change: "remove" },
    ]);
  });

  it("says nothing for a change that touches no test, and a skip stands for the whole file", () => {
    expect(observedTestChanges([file("src/app.py", { added: 1, removed: 1 }), file("tests/test_new.py", { added: 9, removed: 0 })])).toEqual([]);
    expect(observedTestChanges([file("tests/test_both.py", { added: 2, removed: 2, testsSkipped: true })])).toEqual([{ test: "tests/test_both.py", change: "skip" }]);
  });
});

// ---- matching a change to a plan entry

describe("matching an observed change to a plan entry", () => {
  it("is the same test: equal, a file and a test in it, a test's own name, or a folder", () => {
    expect(sameTest("tests/test_retry.py", "tests/test_retry.py")).toBe(true);
    expect(sameTest("tests/test_retry.py", "tests/test_retry.py::test_timeout_throws")).toBe(true);
    expect(sameTest("tests/test_retry.py::test_timeout_throws", "tests/test_retry.py")).toBe(true);
    expect(sameTest("test_timeout_throws", "tests/test_retry.py::test_timeout_throws")).toBe(true);
    expect(sameTest("RetryTest.testTimeoutThrows", "com.shop.RetryTest.testTimeoutThrows")).toBe(true);
    expect(sameTest("tests/legacy/", "tests/legacy/test_importer.py")).toBe(true);
    expect(sameTest(".\\tests\\test_retry.py", "tests/test_retry.py")).toBe(true);
    expect(sameTest("  tests/test_retry.py  ", "tests/test_retry.py")).toBe(true);
  });

  it("is not the same test for a different test, a name that only starts the same, a name too short to be a part, or a different case", () => {
    expect(sameTest("tests/test_retry.py", "tests/test_retry_more.py")).toBe(false);
    expect(sameTest("tests/test_retry.py::test_a", "tests/test_retry.py::test_b")).toBe(false);
    expect(sameTest("tests/test_retry", "tests/test_retryx.py")).toBe(false);
    expect(sameTest("a", "tests/a.py::a")).toBe(false);
    expect(sameTest("ab", "tests/ab")).toBe(false);
    expect(sameTest("Tests/test_retry.py", "tests/test_retry.py")).toBe(false);
    expect(sameTest("", "tests/test_retry.py")).toBe(false);
    expect(sameTest("tests/legacy", "tests/legacy2/test_importer.py")).toBe(false);
    expect(sameTest("test_retry.py", "tests/mytest_retry.py")).toBe(false);
    expect(sameTest("retry.py::test_a", "tests/test_retry.py::test_a")).toBe(false);
  });

  it("covers the kind it names, and a removal also covers an update of the same file; nothing else is excused", () => {
    expect(kindCovers("update", "update")).toBe(true);
    expect(kindCovers("remove", "remove")).toBe(true);
    expect(kindCovers("skip", "skip")).toBe(true);
    expect(kindCovers("remove", "update")).toBe(true);
    expect(kindCovers("update", "remove")).toBe(false);
    expect(kindCovers("update", "skip")).toBe(false);
    expect(kindCovers("remove", "skip")).toBe(false);
    expect(kindCovers("skip", "update")).toBe(false);
    expect(kindCovers("skip", "remove")).toBe(false);
  });

  it("finds the first entry that covers a change, and none for another test or another kind", () => {
    const expected = [ENTRY, { test: "tests/test_retry.py", change: "remove", reason: "The feature is removed." } as const];
    expect(entryFor(expected, { test: "tests/test_retry.py::test_timeout_throws", change: "update" })).toBe(expected[0]);
    expect(entryFor(expected, { test: "tests/test_retry.py::test_other", change: "update" })).toBe(expected[1]);
    expect(entryFor(expected, { test: "tests/test_retry.py::test_other", change: "skip" })).toBeUndefined();
    expect(entryFor(expected, { test: "tests/test_billing.py", change: "update" })).toBeUndefined();
  });

  it("sorts the changes into planned (with the plan's reason) and unplanned; a planned skip still goes to the reviewer", () => {
    const judged = judgeTestChanges(
      [ENTRY, { test: "tests/test_slow.py", change: "skip", reason: "Needs a service this request retires." }],
      [{ test: "tests/test_retry.py::test_timeout_throws", change: "update" }, { test: "tests/test_slow.py", change: "skip" }, { test: "tests/test_gone.py", change: "remove" }],
    );
    expect(judged.planned).toEqual([
      { test: "tests/test_retry.py::test_timeout_throws", change: "update", reason: ENTRY.reason },
      { test: "tests/test_slow.py", change: "skip", reason: "Needs a service this request retires." },
    ]);
    expect(judged.unplanned).toEqual([{ test: "tests/test_gone.py", change: "remove" }]);
    expect(judged.plannedSkips).toEqual([{ test: "tests/test_slow.py", change: "skip", stated: "Needs a service this request retires." }]);
  });
});

// ---- 2 and 3. the decision

const UPDATE: ObservedTestChange = { test: "tests/test_retry.py::test_timeout_throws", change: "update" };
const DELETE: ObservedTestChange = { test: "tests/test_importer.py", change: "remove" };
const SKIP: ObservedTestChange = { test: "tests/test_slow.py", change: "skip" };

describe("what to do about the tests the build changed", () => {
  it("allows a planned update with no extra turn, and lists it with the plan's reason", () => {
    const step = decideTestChanges({ basis: "plan", expected: [ENTRY], observed: [UPDATE] });
    expect(step.step).toBe("clear");
    expect(step.planned).toEqual([{ ...UPDATE, reason: ENTRY.reason }]);
  });

  it("is clear when the build changed no existing test", () => {
    expect(decideTestChanges({ basis: "plan", expected: [ENTRY], observed: [] })).toEqual({ step: "clear", planned: [], accepted: [] });
  });

  it("gives an unplanned delete the coder's one extra turn, with the exact test", () => {
    const step = decideTestChanges({ basis: "plan", expected: [ENTRY], observed: [UPDATE, DELETE] });
    expect(step).toMatchObject({ step: "builder_turn", turn: [{ test: "tests/test_importer.py", change: "remove" }] });
    expect(unplannedTestChangeProblem({ test: "tests/test_importer.py", change: "remove" })).toBe(
      "You removed the test tests/test_importer.py, which the plan didn't mention. Restore it and fix the code, or state why this change follows from the request: end your final message with a line \"Test change reason: tests/test_importer.py :: <why>\".",
    );
  });

  it("never gives a second turn: after the turn, what is still unplanned goes to the reviewer with what the coder said", () => {
    const previous: WorkflowTestChanges = { turnGiven: true };
    const stated = [{ test: "tests/test_importer.py", reason: "The importer is removed by this request." }];
    const step = decideTestChanges({ basis: "plan", expected: [], observed: [DELETE], previous, stated });
    expect(step).toMatchObject({ step: "review", asked: [{ test: "tests/test_importer.py", change: "remove", stated: "The importer is removed by this request." }], mustBlock: [] });
    // Even with something new unplanned in the next round, the turn stays used.
    expect(decideTestChanges({ basis: "plan", expected: [], observed: [DELETE, UPDATE], previous }).step).toBe("review");
  });

  it("asks the reviewer with no stated reason for an unplanned delete the coder did not explain (the reviewer sees that nothing was said)", () => {
    const step = decideTestChanges({ basis: "plan", expected: [], observed: [DELETE], previous: { turnGiven: true } });
    expect(step).toMatchObject({ step: "review", asked: [{ test: "tests/test_importer.py", change: "remove" }] });
    expect((step as { asked: Array<{ stated?: string }> }).asked[0]!.stated).toBeUndefined();
  });

  it("never allows a skip with no stated reason: it blocks with no question, and the reviewer cannot rescue it", () => {
    const step = decideTestChanges({ basis: "plan", expected: [], observed: [SKIP], previous: { turnGiven: true } });
    expect(step).toMatchObject({ step: "review", asked: [], mustBlock: [{ test: "tests/test_slow.py", change: "skip" }] });
    const settled = settleReviewFindings({
      asked: [], unacceptable: [{ test: "tests/test_slow.py", change: "skip" }], accepted: [],
      findings: [{ text: "TEST-CHANGE-YES: tests/test_slow.py :: fine by me", origin: "INTRODUCED", advisory: true }],
    });
    expect(settled.blocking).toEqual([{ entry: { test: "tests/test_slow.py", change: "skip" }, why: "a skip needs a stated reason and none was given" }]);
    // Our refusal is said plainly (no marker), and the reviewer's yes about it does not stand beside it.
    expect(settled.findings).toEqual([{ text: "The skipped test `tests/test_slow.py` does not follow from the request: a skip needs a stated reason and none was given.", origin: "INTRODUCED" }]);
  });

  it("asks the reviewer about a skip that has a stated reason, and about a skip the plan listed (a skip always needs the reviewer)", () => {
    const withReason = decideTestChanges({ basis: "plan", expected: [], observed: [SKIP], previous: { turnGiven: true }, stated: [{ test: "tests/test_slow.py", reason: "It needs the retired service." }] });
    expect(withReason).toMatchObject({ step: "review", asked: [{ test: "tests/test_slow.py", change: "skip", stated: "It needs the retired service." }], mustBlock: [] });
    const planned = decideTestChanges({ basis: "plan", expected: [{ test: "tests/test_slow.py", change: "skip", reason: "Needs a service this request retires." }], observed: [SKIP] });
    expect(planned).toMatchObject({ step: "review", asked: [{ test: "tests/test_slow.py", change: "skip", stated: "Needs a service this request retires." }] });
  });

  it("does not ask again about a change a reviewer already accepted, and drops an acceptance for a change the code no longer has", () => {
    const previous: WorkflowTestChanges = { turnGiven: true, accepted: [{ test: "tests/test_importer.py", change: "remove", why: "The request removes the importer." }] };
    expect(decideTestChanges({ basis: "plan", expected: [], observed: [DELETE], previous })).toEqual({ step: "clear", planned: [], accepted: previous.accepted });
    expect(decideTestChanges({ basis: "plan", expected: [], observed: [UPDATE], previous }).accepted).toEqual([]);
  });

  it("an accepted update of a test file never excuses a removal of a test in it", () => {
    const previous: WorkflowTestChanges = { turnGiven: true, accepted: [{ test: "tests/test_retry.py", change: "update", why: "Timeouts are now retried." }] };
    const removedCase: ObservedTestChange = { test: "tests/test_retry.py::test_timeout_throws", change: "remove" };
    const step = decideTestChanges({ basis: "plan", expected: [], observed: [{ test: "tests/test_retry.py", change: "update" }, removedCase], previous });
    expect(step).toMatchObject({ step: "review", asked: [removedCase] });
  });

  it("judges a Quick change (no approved plan) against the request: the plan's list is not trusted, with the same turn and question", () => {
    const quick = decideTestChanges({ basis: "request", expected: [ENTRY], observed: [UPDATE] });
    expect(quick.step).toBe("builder_turn");
    expect(decideTestChanges({ basis: "request", expected: [ENTRY], observed: [UPDATE], previous: { turnGiven: true } }).step).toBe("review");
    const question = reviewerQuestion({ basis: "request", asked: [{ test: "tests/test_retry.py::test_timeout_throws", change: "update" }], request: "Retry timed out payments." });
    expect(question).toContain("There is no approved plan for this change");
    expect(question).toContain("Retry timed out payments.");
    expect(reviewerQuestion({ basis: "plan", asked: [{ test: "tests/test_a.py", change: "remove" }] })).toContain("The approved plan did not list these changes");
  });
});

// ---- 3. the reviewer's answers

describe("the code review's answer on an unplanned test change", () => {
  const asked = [{ test: "tests/test_importer.py", change: "remove" as const, stated: "The importer is removed by this request." }];
  const finding = (text: string, more: Record<string, unknown> = {}) => ({ text, origin: "INTRODUCED", ...more });

  it("asks one yes-or-no question per change, in fixed words with the request quoted, and says how to answer", () => {
    const question = reviewerQuestion({ basis: "plan", asked, request: "Remove the importer." });
    expect(question).toContain("does this test change follow from the request? Answer yes or no, with why");
    expect(question).toContain('This question is the one exception to "never list what passed": give an answer for every test listed, also when it is yes and you have no other finding. A review that leaves one out has not answered, and is run again.');
    expect(question).toContain("TEST-CHANGE-YES: <number> :: <why>");
    expect(question).toContain("TEST-CHANGE-NO: <number> :: <why>");
    expect(question).toContain("1. removed \"tests/test_importer.py\" (the coder said: \"The importer is removed by this request.\")");
    expect(question).toContain("Removing a test is yes only when the request removes the feature or behaviour it checks");
    expect(reviewerQuestion({ basis: "plan", asked: [] })).toBe("");
    expect(reviewPrompt({ candidateDigest: code.digest, roles: ["CRITIC", "SECURITY"], testChangeQuestion: question })).toContain(question);
    expect(reviewPrompt({ candidateDigest: code.digest, roles: ["CRITIC", "SECURITY"] })).not.toContain("TEST-CHANGE");
  });

  it("reads a yes with its reason, and a test id that holds '::' is not cut in two", () => {
    const [verdict] = readReviewerAnswers([{ test: "tests/test_retry.py::test_a", change: "update" }], [finding("TEST-CHANGE-YES: tests/test_retry.py::test_a :: the retry changes the expected status")]);
    expect(verdict).toEqual({ entry: { test: "tests/test_retry.py::test_a", change: "update" }, answer: "yes", why: "the retry changes the expected status" });
  });

  it("reads a no; a no beats a yes for the same test; a no that names only its test is still a no", () => {
    expect(readReviewerAnswers(asked, [finding("TEST-CHANGE-NO: tests/test_importer.py :: the request does not remove it")])[0]).toMatchObject({ answer: "no", why: "the request does not remove it" });
    expect(readReviewerAnswers(asked, [finding("TEST-CHANGE-YES: tests/test_importer.py :: ok"), finding("TEST-CHANGE-NO: tests/test_importer.py :: no")])[0]!.answer).toBe("no");
    expect(readReviewerAnswers(asked, [finding("TEST-CHANGE-NO: tests/test_importer.py")])[0]).toMatchObject({ answer: "no", why: "no reason was given" });
  });

  it("no answer, an answer for another test, or a yes with no reason is silence: never a yes, and not a no either", () => {
    expect(readReviewerAnswers(asked, [])[0]).toMatchObject({ answer: "silent" });
    expect(readReviewerAnswers(asked, [finding("TEST-CHANGE-YES: tests/test_other.py :: ok")])[0]!.answer).toBe("silent");
    expect(readReviewerAnswers(asked, [finding("TEST-CHANGE-YES: tests/test_importer.py")])[0]!.answer).toBe("silent");
    expect(readReviewerAnswers(asked, [finding("TEST-CHANGE-YES: tests/test_importer.py :: ")])[0]!.answer).toBe("silent");
    expect(readReviewerAnswers(asked, [finding("an ordinary finding about the code")])[0]!.answer).toBe("silent");
  });

  it("reads an answer the way a model writes it: a bullet, bold, backticks or quotes around the marker or the test, line breaks, another path form", () => {
    for (const text of [
      "- TEST-CHANGE-YES: `tests/test_importer.py` :: the request removes it", "**TEST-CHANGE-YES:** tests/test_importer.py :: the request removes it", "TEST-CHANGE-YES: \"tests/test_importer.py\" :: the request removes it",
      "test-change-yes: tests/test_importer.py ::\nthe request removes it", "TEST-CHANGE-YES: repo/app/tests/test_importer.py :: the request removes it", "1. TEST-CHANGE-YES: ./tests/test_importer.py :: the request removes it",
    ]) expect(readReviewerAnswers(asked, [finding(text)])[0], text).toMatchObject({ answer: "yes", why: "the request removes it" });
  });

  it("a yes is allowed: accepted with its reason, and its finding is advisory so it never blocks", () => {
    const settled = settleReviewFindings({ asked, unacceptable: [], accepted: [], findings: [finding("TEST-CHANGE-YES: tests/test_importer.py :: the request removes the importer")] });
    expect(settled.accepted).toEqual([{ test: "tests/test_importer.py", change: "remove", why: "the request removes the importer" }]);
    expect(settled.blocking).toEqual([]);
    expect(settled.findings).toHaveLength(1);
    expect(settled.findings[0]!.advisory).toBe(true);
  });

  it("a no blocks: the reviewer's own finding is made a blocking one even when it marked it advisory", () => {
    const settled = settleReviewFindings({ asked, unacceptable: [], accepted: [], findings: [finding("TEST-CHANGE-NO: tests/test_importer.py :: not asked for", { advisory: true })] });
    expect(settled.accepted).toEqual([]);
    expect(settled.blocking).toHaveLength(1);
    expect(settled.findings).toHaveLength(1);
    expect(settled.findings[0]).toMatchObject({ origin: "INTRODUCED" });
    expect(settled.findings[0]!.advisory).toBeUndefined();
  });

  it("no answer is no finding: the change is returned as unanswered, never accepted, never blocking; a full list is left as it was", () => {
    const full = Array.from({ length: 20 }, (_, index) => finding(`note ${String(index)}`, { advisory: true }));
    const settled = settleReviewFindings({ asked, unacceptable: [], accepted: [], findings: full });
    expect(settled.findings).toEqual(full);
    expect(settled.unanswered).toEqual(asked);
    expect(settled.accepted).toEqual([]);
    expect(settled.blocking).toEqual([]);
  });

  it("says every answer in plain words: no marker is kept, a yes stays advisory, a no names the test and the reason", () => {
    const yes = settleReviewFindings({ asked, unacceptable: [], accepted: [], findings: [finding("- TEST-CHANGE-YES: `tests/test_importer.py` :: the request removes the importer", { advisory: true })] });
    expect(yes.findings).toEqual([{ text: "The removed test `tests/test_importer.py` follows from the request: the request removes the importer.", origin: "INTRODUCED", advisory: true }]);
    const no = settleReviewFindings({ asked, unacceptable: [], accepted: [], findings: [finding("TEST-CHANGE-NO: tests/test_importer.py :: the request keeps the importer", { advisory: true })] });
    expect(no.findings).toEqual([{ text: "The removed test `tests/test_importer.py` does not follow from the request: the request keeps the importer.", origin: "INTRODUCED" }]);
    const bare = settleReviewFindings({ asked, unacceptable: [], accepted: [], findings: [finding("TEST-CHANGE-NO: tests/test_importer.py")] });
    expect(bare.findings).toEqual([{ text: "The removed test `tests/test_importer.py` does not follow from the request: no reason was given.", origin: "INTRODUCED" }]);
    expect(bare.blocking).toHaveLength(1);
    for (const settled of [yes, no, bare]) expect(JSON.stringify(settled.findings)).not.toMatch(/TEST-CHANGE/iu);
  });

  it("keeps what was accepted before and adds only the new yes", () => {
    const earlier = [{ test: "tests/test_a.py", change: "update" as const, why: "earlier" }];
    const settled = settleReviewFindings({ asked, unacceptable: [], accepted: earlier, findings: [finding("TEST-CHANGE-YES: tests/test_importer.py :: yes")] });
    expect(settled.accepted.map((entry) => entry.test)).toEqual(["tests/test_a.py", "tests/test_importer.py"]);
  });
});

// ---- the words the coder says

describe("what the coder says after its extra turn", () => {
  it("reads one reason per marked line and ignores the rest", () => {
    expect(statedReasonsOf("Done.\nTest change reason: tests/test_retry.py::test_timeout_throws :: the request changes timeouts to retry\n  test change reason: tests/test_old.py :: the old format is gone\nRovara result: done")).toEqual([
      { test: "tests/test_retry.py::test_timeout_throws", reason: "the request changes timeouts to retry" },
      { test: "tests/test_old.py", reason: "the old format is gone" },
    ]);
    expect(statedReasonsOf(undefined)).toEqual([]);
    expect(statedReasonsOf("Test change reason: nothing")).toEqual([]);
    expect(statedReasonsOf("Test change reason: tests/a.py :: ")).toEqual([]);
  });
});

// ---- the record and the lists on the pull request

describe("what the task keeps and the pull request lists", () => {
  it("keeps the turn for the whole task, the plan's changes and the reviewer's yes; keeps nothing when no test changed", () => {
    expect(recordOfStep({ step: "clear", planned: [], accepted: [] }, { previous: undefined, basis: "plan", candidateDigest: code.digest })).toBeUndefined();
    const turn = recordOfStep({ step: "builder_turn", planned: [], accepted: [], turn: [{ test: "tests/a.py", change: "remove" }] }, { previous: undefined, basis: "plan", candidateDigest: code.digest });
    expect(turn).toMatchObject({ turnGiven: true, turn: [{ test: "tests/a.py", change: "remove" }] });
    const later = recordOfStep({ step: "clear", planned: [{ ...UPDATE, reason: "r" }], accepted: [] }, { previous: turn, basis: "plan", candidateDigest: code.digest });
    expect(later).toMatchObject({ turnGiven: true, planned: [{ ...UPDATE, reason: "r" }] });
    expect(later).not.toHaveProperty("turn");
    expect(WorkflowTestChangesSchema.safeParse(later).success).toBe(true);
    expect(WorkflowTestChangesSchema.safeParse({ turnGiven: true, extra: 1 }).success).toBe(false);
  });

  it("lists the two sections with their reasons, only when there is something to list", () => {
    expect(testChangeSectionLines(undefined)).toEqual([]);
    expect(testChangeSectionLines({})).toEqual([]);
    const lines = testChangeSectionLines({
      planned: [{ ...UPDATE, reason: ENTRY.reason }],
      accepted: [{ test: "tests/test_importer.py", change: "remove", why: "The request removes the importer." }],
    });
    expect(lines).toEqual([
      "## Tests changed as planned", "- update `tests/test_retry.py::test_timeout_throws`: Timeouts are now retried instead of thrown.", "",
      "## Tests changed without a plan entry (reviewer accepted)", "- remove `tests/test_importer.py`: The request removes the importer.", "",
    ]);
    expect(testChangeSectionLines({ accepted: [{ test: "tests/a.py", change: "skip", why: "w" }] })).toEqual(["## Tests changed without a plan entry (reviewer accepted)", "- skip `tests/a.py`: w", ""]);
    const many = testChangeSectionLines({ planned: Array.from({ length: 25 }, (_, index) => ({ test: `tests/t${String(index)}.py`, change: "update" as const, reason: "r" })) });
    expect(many.filter((line) => line.startsWith("- ")).length).toBe(21);
    expect(many).toContain("- and 5 more (see the task page)");
  });

  it("is in the pull request's description for the code the record was made for, and for no other code", () => {
    const record: WorkflowTestChanges = { turnGiven: true, candidateDigest: code.digest, planned: [{ ...UPDATE, reason: ENTRY.reason }], accepted: [{ test: "tests/test_importer.py", change: "remove", why: "The request removes the importer." }] };
    const workflow = (testChanges: WorkflowTestChanges | undefined): WorkflowSnapshot => WorkflowSnapshotSchema.parse({
      ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0" }), stage: "PULL_REQUEST", state: "READY", candidate: code, ...(testChanges === undefined ? {} : { testChanges }),
      checkPolicy: { required: [{ id: "unit", label: "Unit", command: { cwd: "repo/demo", executable: "npm", args: ["test"], timeoutSeconds: 30 } }], optional: [], selectedOptionalIds: [], proposed: [] },
      verification: { candidateDigest: code.digest, producer: "agentx-broker", environmentId: "ci", recordedAt: NOW, results: [{ checkId: "unit", status: "PASS" }] },
      reviews: (["CRITIC", "SECURITY"] as const).map((role) => ({ operationId: randomUUID(), candidateDigest: code.digest, role, provider: "first-co", version: "first-v1", status: "PASS", findings: [], readOnly: true, recordedAt: NOW })),
    });
    expect(testChangeSection(workflow(record)).join("\n")).toContain("## Tests changed as planned");
    expect(testChangeSection(workflow(undefined))).toEqual([]);
    expect(testChangeSection(workflow({ ...record, candidateDigest: "f".repeat(64) }))).toEqual([]);
    expect(testChangeSection(workflow({ turnGiven: true }))).toEqual([]);
    const body = workflowPullRequestBody({ title: "Retry payments" }, workflow(record), "Approved plan", undefined);
    expect(body).toContain("## Tests changed as planned");
    expect(body).toContain("- update `tests/test_retry.py::test_timeout_throws`: Timeouts are now retried instead of thrown.");
    expect(body).toContain("## Tests changed without a plan entry (reviewer accepted)");
    expect(workflowPullRequestBody({ title: "Retry payments" }, workflow(undefined), "Approved plan", undefined)).not.toContain("Tests changed");
  });

  it("makes a name a model or a person wrote inert: no link, mention or line break gets into the description", () => {
    const record: WorkflowTestChanges = { turnGiven: true, candidateDigest: code.digest, planned: [{ test: "tests/a`b.py", change: "update", reason: "see https://example.com/x and @someone" }] };
    const workflow = WorkflowSnapshotSchema.parse({ ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0" }), stage: "REVIEW", state: "WAITING", candidate: code, testChanges: record });
    const text = testChangeSection(workflow).join("\n");
    expect(text).not.toContain("@someone");
    expect(text).not.toContain("a`b");
    expect(text.split("\n").filter((line) => line.startsWith("- "))).toHaveLength(1);
  });
});

// ---- 6. the extra turn is an ordinary send-back to coding

const blockedAfterBuild = (testChanges: WorkflowTestChanges): WorkflowSnapshot => {
  const verifying = WorkflowSnapshotSchema.parse({ ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0" }), stage: "VERIFY", state: "RUNNING" });
  return WorkflowSnapshotSchema.parse({ ...blockWorkflow(verifying, WORKFLOW_BLOCK_REASONS.unplannedTestChanges, NOW), testChanges });
};
const budget = { enabled: true, spend: { spentUsd: wholeTaskSpendUsd(1), roundEstimateUsd: 3, capUsd: 15 }, dayBudgetHasRoom: true, baselineRequests: 1 };

describe("the extra turn is a send-back to coding, in the same limits as any code fault", () => {
  const turn = { turnGiven: true, turn: [{ test: "tests/test_importer.py", change: "remove" as const }] };

  it("is classed as a fault the code fixes and is sent back by Rovara itself", () => {
    expect(AUTO_FIX_CODE_CLASS["unplanned-test-change"]).toBe("code");
    expect(autoFixDecision(blockedAfterBuild(turn), {}, budget)).toEqual({ action: "SEND_BACK", codes: ["unplanned-test-change"] });
    expect(workflowSendBackOffered(blockedAfterBuild(turn))).toBe(true);
  });

  it("tells the coder each test by name, in the problems of the send-back", () => {
    expect(sendBackProblems(blockedAfterBuild(turn))).toEqual([{ source: "check", text: unplannedTestChangeProblem({ test: "tests/test_importer.py", change: "remove" }) }]);
    const plain = WorkflowSnapshotSchema.parse({ ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0" }) });
    expect(sendBackProblems(plain)).toEqual([]);
  });

  it("counts against the task's existing spend cap and limits: over them Rovara asks instead of sending back", () => {
    const over = { ...budget, spend: { spentUsd: wholeTaskSpendUsd(14), roundEstimateUsd: 3, capUsd: 15 } };
    expect(autoFixDecision(blockedAfterBuild(turn), {}, over)).toMatchObject({ action: "ASK", reason: "spend-cap" });
    expect(autoFixDecision(blockedAfterBuild(turn), {}, { ...budget, dayBudgetHasRoom: false })).toMatchObject({ action: "ASK", reason: "day-budget" });
  });
});

// ---- the build step: judging a finished build against the plan

const factsOf = (input: { expected?: Array<{ test: string; change: "update" | "remove" | "skip"; reason: string }>; files?: ChangedFileEntry[]; pack?: EvidencePack | undefined; broken?: "plan" | "files" }): TestChangeFacts => ({
  plan: async () => { if (input.broken === "plan") return undefined; return { sha256: "a".repeat(64), ...(input.expected === undefined ? {} : { expectedTestChanges: input.expected }) }; },
  files: async () => (input.broken === "files" ? undefined : { files: input.files ?? [], complete: true }),
  pack: async () => input.pack,
});
const logged: unknown[] = [];
const deps = { companyId: TEST_COMPANY, log: (entry: unknown) => { logged.push(entry); } } as unknown as TaskFlowDeps;
const task = { taskId } as unknown as TaskRecord;
const approved = (extra: Record<string, unknown> = {}): WorkflowSnapshot => WorkflowSnapshotSchema.parse({ ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.1.0" }), ...extra });

describe("a finished build is judged against the approved plan", () => {
  const deleted = file("tests/test_importer.py", { added: 0, removed: 30, testsRemoved: true });

  it("allows a planned update with no extra turn and keeps the plan's reason", async () => {
    const judged = await judgeBuiltTestChanges(deps, task, approved(), code.digest, {}, factsOf({ expected: [ENTRY], files: [file("tests/test_retry.py", { added: 2, removed: 2 })] }));
    expect(judged?.step.step).toBe("clear");
    expect(judged?.record).toMatchObject({ planned: [{ test: "tests/test_retry.py", change: "update", reason: ENTRY.reason }], candidateDigest: code.digest, basis: "plan" });
  });

  it("gives an unplanned delete one extra turn, then asks the reviewer, with what the coder said", async () => {
    const first = await judgeBuiltTestChanges(deps, task, approved(), code.digest, {}, factsOf({ files: [deleted] }));
    expect(first?.step.step).toBe("builder_turn");
    expect(first?.record).toMatchObject({ turnGiven: true, turn: [{ test: "tests/test_importer.py", change: "remove" }] });
    const second = await judgeBuiltTestChanges(
      deps, task, approved({ testChanges: first!.record }), "b".repeat(64), { testChangeReasons: [{ test: "tests/test_importer.py", reason: "The importer is removed by this request." }] }, factsOf({ files: [deleted] }),
    );
    expect(second?.step).toMatchObject({ step: "review", asked: [{ test: "tests/test_importer.py", change: "remove", stated: "The importer is removed by this request." }] });
    expect(second?.record).toMatchObject({ turnGiven: true, asked: [{ test: "tests/test_importer.py" }], candidateDigest: "b".repeat(64) });
    expect(second?.record).not.toHaveProperty("turn");
  });

  it("asks the reviewer when the coder answers its extra turn with a reason only (the code, and so its digest, is unchanged)", async () => {
    const first = await judgeBuiltTestChanges(deps, task, approved(), code.digest, {}, factsOf({ files: [deleted] }));
    expect(first?.record).toMatchObject({ turnGiven: true, candidateDigest: code.digest, turn: [{ test: "tests/test_importer.py" }] });
    // Same code after the turn: the pending turn means it was not judged yet, so the change goes to the reviewer with what the coder said.
    const again = await builtTestChanges(
      deps, task, approved({ testChanges: first!.record }), code.digest, { testChangeReasons: [{ test: "tests/test_importer.py", reason: "The importer is removed by this request." }] }, factsOf({ files: [deleted] }),
    );
    expect(again?.turn).toBe(false);
    expect(again?.record).toMatchObject({ turnGiven: true, candidateDigest: code.digest, asked: [{ test: "tests/test_importer.py", change: "remove", stated: "The importer is removed by this request." }] });
    expect(again?.record).not.toHaveProperty("turn");
    // A record already judged for this code (no turn pending) is kept as it is: a rerun of its checks changes nothing.
    expect(await builtTestChanges(deps, task, approved({ testChanges: again!.record }), code.digest, {}, factsOf({ files: [deleted] }))).toBeUndefined();
  });

  it("reads the test ids that are gone from the evidence pack's report", async () => {
    const pack = { checks: [{ checkId: "unit", label: "Unit", tests: { absentOnNew: ["tests/test_importer.py::test_import"], absentOnNewCount: 1 } }] } as unknown as EvidencePack;
    const judged = await judgeBuiltTestChanges(deps, task, approved(), code.digest, {}, factsOf({ files: [], pack }));
    expect(judged?.step).toMatchObject({ step: "builder_turn", turn: [{ test: "tests/test_importer.py::test_import", change: "remove" }] });
  });

  it("judges against the request when no plan was approved (Quick): the plan's list does not excuse the change", async () => {
    const quick = approved({ flow: { rulesVersion: 1, skippedSteps: ["plan_approval"] } });
    const judged = await judgeBuiltTestChanges(deps, task, quick, code.digest, {}, factsOf({ expected: [ENTRY], files: [file("tests/test_retry.py", { added: 2, removed: 2 })] }));
    expect(judged?.basis).toBe("request");
    expect(judged?.step.step).toBe("builder_turn");
  });

  it("ignores a malformed stated reason instead of trusting it", async () => {
    const judged = await judgeBuiltTestChanges(deps, task, approved({ testChanges: { turnGiven: true } }), code.digest, { testChangeReasons: "not a list" }, factsOf({ files: [deleted] }));
    expect(judged?.step).toMatchObject({ step: "review", asked: [{ test: "tests/test_importer.py" }] });
    expect((judged!.step as { asked: Array<{ stated?: string }> }).asked[0]!.stated).toBeUndefined();
  });

  it("with no diff reader the build is unjudged and logged; a plan that cannot be read excuses nothing (a change is judged against the request)", async () => {
    logged.length = 0;
    expect(await judgeBuiltTestChanges(deps, task, approved(), code.digest, {}, factsOf({ broken: "files" }))).toBeUndefined();
    expect(logged).toHaveLength(1);
    const noPlan = await judgeBuiltTestChanges(deps, task, approved(), code.digest, {}, factsOf({ broken: "plan", files: [deleted] }));
    expect(noPlan).toMatchObject({ basis: "request", step: { step: "builder_turn" } });
  });
});

// ---- the review step: reading the code review's answers

describe("the code review's report is read for its answers", () => {
  const record: WorkflowTestChanges = { turnGiven: true, candidateDigest: code.digest, basis: "plan", asked: [{ test: "tests/test_importer.py", change: "remove", stated: "The request removes it." }] };
  const workflow = (testChanges: WorkflowTestChanges | undefined): WorkflowSnapshot => approved({ stage: "REVIEW", state: "RUNNING", candidate: code, ...(testChanges === undefined ? {} : { testChanges }) });
  const critic = (status: string, findings: Array<Record<string, unknown>>) => ({ role: "CRITIC", status, findings });
  const security = { role: "SECURITY", status: "PASS", findings: [] };

  it("a yes keeps a passing review passing, records the acceptance and clears the question", () => {
    const answered = applyTestChangeAnswers(workflow(record), code.digest, [critic("PASS", [{ text: "TEST-CHANGE-YES: tests/test_importer.py :: the request removes the importer", origin: "INTRODUCED", advisory: true }]), security]);
    expect(answered.reports[0]).toMatchObject({ status: "PASS" });
    expect(answered.record).toMatchObject({ turnGiven: true, accepted: [{ test: "tests/test_importer.py", change: "remove", why: "the request removes the importer" }] });
    expect(answered.record).not.toHaveProperty("asked");
  });

  // Kills: an acceptance read whatever review it was about, and an accepted change asked about again as a review that gave no answer.
  it("silence on a change a person accepted passes; accepting another review's finding about it does not", () => {
    const held = workflow(record);
    const note = (applyTestChangeAnswers(held, code.digest, [critic("PASS", []), security], true).reports[0]!["findings"] as Array<{ text: string }>)[0]!;
    const acceptedBy = (role: "CRITIC" | "SECURITY") => WorkflowSnapshotSchema.parse({ ...held, acceptedFindings: [{ candidateDigest: code.digest, role, fingerprint: workflowFindingFingerprint(role, { ...note, origin: "INTRODUCED" } as never), text: note.text, reason: "I checked it by hand", actorId: "a".repeat(64), at: held.updatedAt }] });
    expect(applyTestChangeAnswers(acceptedBy("CRITIC"), code.digest, [critic("PASS", []), security]).reports[0]).toMatchObject({ status: "PASS", findings: [] });
    expect(applyTestChangeAnswers(acceptedBy("SECURITY"), code.digest, [critic("PASS", []), security]).reports[0]).toMatchObject({ status: "UNKNOWN", failureReason: "RESPONSE_MISSING" });
  });

  it("a yes the reviewer forgot to mark advisory does not turn the review into a block", () => {
    const answered = applyTestChangeAnswers(workflow(record), code.digest, [critic("FINDINGS", [{ text: "TEST-CHANGE-YES: tests/test_importer.py :: fine", origin: "INTRODUCED" }]), security]);
    expect(answered.reports[0]).toMatchObject({ status: "PASS" });
  });

  it("a no turns a passing review into one with a blocking finding, which the normal send-back loop returns to coding", () => {
    const answered = applyTestChangeAnswers(workflow(record), code.digest, [critic("PASS", [{ text: "TEST-CHANGE-NO: tests/test_importer.py :: the request does not remove it", origin: "INTRODUCED" }]), security]);
    expect(answered.reports[0]).toMatchObject({ status: "FINDINGS" });
    expect(answered.record?.accepted).toBeUndefined();
  });

  it("a no the reviewer marked as a note (blocking false, as the review loop allows) or advisory still blocks", () => {
    const answered = applyTestChangeAnswers(workflow(record), code.digest, [critic("PASS", [{ text: "TEST-CHANGE-NO: tests/test_importer.py :: the request does not remove it", origin: "INTRODUCED", advisory: true, blocking: false }]), security]);
    expect(answered.reports[0]).toMatchObject({ status: "FINDINGS" });
    const refused = (answered.reports[0]!["findings"] as Array<Record<string, unknown>>)[0]!;
    expect(refused).toMatchObject({ origin: "INTRODUCED" });
    expect(refused).not.toHaveProperty("advisory");
    expect(refused).not.toHaveProperty("blocking");
  });

  it("no answer at all is no finding about the code: the code review is recorded as one that gave no answer, and the question stays open for the next review of this code", () => {
    const answered = applyTestChangeAnswers(workflow(record), code.digest, [critic("PASS", []), security]);
    expect(answered.reports[0]).toMatchObject({ status: "UNKNOWN", failureReason: "RESPONSE_MISSING", findings: [] });
    expect(answered.reports[1]).toEqual(security);
    expect(answered.record).toMatchObject({ turnGiven: true, asked: record.asked });
    expect(answered.record?.accepted).toBeUndefined();
  });

  it("a no keeps its change open on this code: the same question is put to any review of this code, so a rerun cannot pass it unasked", () => {
    const answered = applyTestChangeAnswers(workflow(record), code.digest, [critic("PASS", [{ text: "TEST-CHANGE-NO: tests/test_importer.py :: the request does not remove it", origin: "INTRODUCED" }]), security]);
    expect(answered.reports[0]).toMatchObject({ status: "FINDINGS", findings: [{ text: "The removed test `tests/test_importer.py` does not follow from the request: the request does not remove it.", origin: "INTRODUCED" }] });
    expect(answered.record).toMatchObject({ asked: record.asked });
  });

  it("silence beside a real finding is not a second problem: the review is blocked by the finding (the coder is sent only that), and the silent change stays open", () => {
    const real = { text: "The retry loop never stops", origin: "INTRODUCED", file: "src/retry.py", line: 4 };
    const answered = applyTestChangeAnswers(workflow(record), code.digest, [critic("FINDINGS", [real]), security]);
    expect(answered.reports[0]).toMatchObject({ status: "FINDINGS", findings: [real] });
    expect(answered.reports[0]).not.toHaveProperty("failureReason");
    expect(answered.record).toMatchObject({ asked: record.asked });
  });

  it("with two changes asked, a yes for one is kept and only the silent one stays open; the review is still a review that gave no answer", () => {
    const two: WorkflowTestChanges = { ...record, asked: [{ test: "tests/test_importer.py", change: "remove" }, { test: "tests/test_other.py", change: "update" }] };
    const answered = applyTestChangeAnswers(workflow(two), code.digest, [critic("PASS", [{ text: "TEST-CHANGE-YES: tests/test_other.py :: the request changes it", origin: "INTRODUCED", advisory: true }]), security]);
    expect(answered.reports[0]).toMatchObject({ status: "UNKNOWN", failureReason: "RESPONSE_MISSING" });
    expect(answered.record?.accepted).toEqual([{ test: "tests/test_other.py", change: "update", why: "the request changes it" }]);
    expect(answered.record?.asked).toEqual([{ test: "tests/test_importer.py", change: "remove" }]);
  });

  it("an earlier acceptance of an update of a test never closes the open question about its removal", () => {
    const both: WorkflowTestChanges = { ...record, accepted: [{ test: "tests/test_importer.py", change: "update", why: "the request changes it" }] };
    const answered = applyTestChangeAnswers(workflow(both), code.digest, [critic("PASS", []), security]);
    expect(answered.record?.asked).toEqual(record.asked);
    expect(answered.record?.accepted).toEqual(both.accepted);
  });

  it("a change that cannot be accepted stays on the record, so a rerun of the same code blocks it again", () => {
    const unacceptable: WorkflowTestChanges = { turnGiven: true, candidateDigest: code.digest, unacceptable: [{ test: "tests/test_slow.py", change: "skip" }] };
    expect(applyTestChangeAnswers(workflow(unacceptable), code.digest, [critic("PASS", []), security]).record).toMatchObject({ unacceptable: unacceptable.unacceptable });
  });

  it("leaves everything as it was when the code review did not run, so the question is asked again, and for code the record was not made for", () => {
    const unchanged = (reports: Array<Record<string, unknown>>, kept: WorkflowSnapshot, digest = code.digest) => {
      const answered = applyTestChangeAnswers(kept, digest, reports);
      expect(answered.record).toBeUndefined();
      expect(answered.reports).toEqual(reports);
    };
    unchanged([critic("FAILED", []), security], workflow(record));
    unchanged([critic("PASS", []), security], workflow(record), "f".repeat(64));
    unchanged([critic("PASS", []), security], workflow(undefined));
    unchanged([critic("PASS", []), security], workflow({ turnGiven: true, candidateDigest: code.digest }));
  });

  it("a change that cannot be accepted blocks even when the reviewer says yes", () => {
    const unacceptable: WorkflowTestChanges = { turnGiven: true, candidateDigest: code.digest, unacceptable: [{ test: "tests/test_slow.py", change: "skip" }] };
    const answered = applyTestChangeAnswers(workflow(unacceptable), code.digest, [critic("PASS", [{ text: "TEST-CHANGE-YES: tests/test_slow.py :: fine", origin: "INTRODUCED", advisory: true }]), security]);
    expect(answered.reports[0]).toMatchObject({ status: "FINDINGS" });
    expect(answered.record?.accepted).toBeUndefined();
  });
});

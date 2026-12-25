// DEEP-CHECK 1220 Issue 3 (Batch PS): while the check results of the task's code, or a review a requirement waits on, are not in yet, the proof says Checking ("Still checking: results for 6 of 8 requirements; 4 proven."), never Couldn't check and never a
// "not checked" line. Couldn't check is said only on a final outcome (a check that could not run, or a task that stopped). Merge asks exactly what it asked before (a result not in yet still blocks it), nothing reads Proven or Ready
// that is not, and a record an older Code stored reads as it always did.
import { describe, expect, it } from "vitest";
import {
  CHECKS_STILL_RUNNING_WORDS, ProofSummarySchema, TEST_REQUIREMENT_WORDS, mergeAskOf, mergeProofStandingOf, proofCountLine, proofMergeCounts, proofRequirementsSentence, proofSafeSentence, proofShownCounts, proofSummaryLineOf,
  type PlanDocument, type ProofRequirement, type ProofSummary,
} from "../../packages/contracts/src/index.js";
import { uncheckedCount } from "../../packages/contracts/src/merge-proof-rules.js";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { checkResultsNotInYet, proofParts } from "../../packages/broker/src/core/proof/proof-section.js";
import { buildProofSummary } from "../../packages/broker/src/core/proof/proof-summary.js";
import type { ProofRow } from "../../packages/broker/src/core/proof/proof-table.js";
import { proofSummaryOfParts } from "../../packages/broker/src/core/build-step/requirement-proof.js";
import { mergeApprovalOf } from "../../packages/broker/src/core/task-view/view-more.js";
import { TaskViewMergeApprovalSchema } from "../../packages/contracts/src/task-view.js";
import { failedOnBase } from "../support/recorded-base-runs.js";

const taskId = "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6";
const now = "2026-12-20T12:00:00.000Z";
const CODE = createCandidateManifest([{ repositoryId: "sample", commitSha: "1".repeat(40), treeSha: "1".repeat(40), baseCommitSha: "e".repeat(40) }]);
const cwd = "repo/sample";
const testCheck = (id: string, file: string) => ({ id, label: `The ${id} test passes`, command: { cwd, executable: "node", args: ["--test", file], timeoutSeconds: 60 } });
const checks = [testCheck("t1", "test/orders.test.mjs"), testCheck("t2", "test/export.test.mjs")];
const plan: PlanDocument = {
  schemaVersion: 1, title: "Change", why: [{ text: "Do it.", author: "Priya" }], notChanging: [], risks: [], decisions: [],
  claims: [{ id: "1", text: "Orders can be exported" }, { id: "2", text: "The export has the table's columns" }],
  checks: { proposed: checks, proves: { t1: ["1"], t2: ["2"] }, expectOnBase: { t1: "fail", t2: "fail" } },
};
const proof = { plan, planOnly: true, checkBaseRuns: failedOnBase(plan) } as never;
const files = { files: [{ repository: "sample", path: "src/orders.ts", added: 3, removed: 1 }], complete: true };

/** A workflow whose candidate exists; `results` absent: no result is recorded for it yet. */
function workflowOf(extra: Record<string, unknown>, results?: Array<Record<string, unknown>>): WorkflowSnapshot {
  return WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now, definitionVersion: "1.1.0" }),
    stage: "VERIFY", state: "WAITING", candidate: CODE,
    checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: checks },
    ...(results === undefined ? {} : { verification: { candidateDigest: CODE.digest, producer: "agentx-broker", environmentId: "ci", recordedAt: now, results } }),
    ...extra,
  });
}
const recordOf = (workflow: WorkflowSnapshot): ProofSummary => proofSummaryOfParts(workflow, proofParts(workflow, proof, files), proof, files);

describe("the one 'not in yet' rule", () => {
  it("is true only while the candidate's checks are still running: no result for it, not review only, and the task has not stopped", () => {
    expect(checkResultsNotInYet(workflowOf({}))).toBe(true);
    expect(checkResultsNotInYet(workflowOf({}, [{ checkId: "t1", status: "PASS" }, { checkId: "t2", status: "PASS" }]))).toBe(false);
    // A stopped task waits on nothing more: what did not run is final.
    expect(checkResultsNotInYet(workflowOf({ state: "BLOCKED", blockReason: "The checks could not start" }))).toBe(false);
    expect(checkResultsNotInYet(workflowOf({ stage: "CLOSED", state: "COMPLETE" }))).toBe(false);
    // Results recorded for earlier code are not this code's: still running.
    expect(checkResultsNotInYet(workflowOf({ verification: { candidateDigest: "d".repeat(64), producer: "agentx-broker", environmentId: "ci", recordedAt: now, results: [{ checkId: "t1", status: "FAILED" }] } }))).toBe(true);
  });
});

describe("mid-run: the checks are still running", () => {
  const record = recordOf(workflowOf({}));

  it("every requirement waiting on a check reads Checking with that reason, never Couldn't check, and adds no 'not checked' line", () => {
    expect(record.requirements.map((requirement) => [requirement.id, requirement.state, requirement.reason])).toEqual([["1", "checking", CHECKS_STILL_RUNNING_WORDS], ["2", "checking", CHECKS_STILL_RUNNING_WORDS]]);
    expect(record.requirements.every((requirement) => requirement.status !== "proven")).toBe(true);
    expect(record.notChecked).toEqual([]);
  });

  it("the counts and the sentences say Checking honestly; nothing says couldn't check, Proven or safe", () => {
    expect(record.summary?.counts).toEqual({ total: 2, proven: 0, notProven: 0, couldNotCheck: 0, failed: 0, checking: 2 });
    expect(proofRequirementsSentence(record)).toBe("Still checking: results for 0 of 2 requirements.");
    expect(proofCountLine(record)).toBe("Still checking: results for 0 of 2 requirements");
    expect(record.summary?.tone).toBe("check");
    expect(record.summary?.safe).toBe("Still checking: results for 0 of 2 requirements. Wait for the rest before you merge.");
    expect(proofSafeSentence(record)).toEqual({ tone: "check", sentence: "Still checking: results for 0 of 2 requirements. Wait for the rest before you merge." });
    expect(JSON.stringify(record.summary)).not.toMatch(/couldn't|Couldn't|Safe to merge/u);
  });

  it("Merge stays blocked and asks exactly what it asked before (the rows counted as Couldn't check): no false Ready", () => {
    const standing = mergeProofStandingOf(record);
    expect(standing.couldNotCheck).toBe(2);
    expect(uncheckedCount(standing)).toBeGreaterThan(0);
    expect(proofMergeCounts(record)).toEqual({ total: 2, proven: 0, notProven: 0, couldNotCheck: 2, failed: 0 });
    // The same record as an older Code wrote it (the rows Couldn't check) asks the same.
    const older: ProofSummary = { ...record, requirements: record.requirements.map((requirement) => ({ ...requirement, state: "could_not_check" as const })) };
    expect(standing).toEqual(mergeProofStandingOf(older));
    expect(mergeAskOf(record).state).toBe(mergeAskOf(older).state);
    expect(mergeAskOf(record).state).not.toBe("proven");
  });
});

describe("a final outcome reads Couldn't check", () => {
  it("a check that could not run is Couldn't check with its 'not checked' line", () => {
    const record = recordOf(workflowOf({ state: "BLOCKED", blockReason: "checks broken" }, [{ checkId: "t1", status: "FAILED", broken: true }, { checkId: "t2", status: "FAILED", broken: true }]));
    expect(record.requirements.map((requirement) => requirement.state)).toEqual(["could_not_check", "could_not_check"]);
    expect(record.summary?.counts.checking).toBeUndefined();
    expect(record.summary?.counts.couldNotCheck).toBe(2);
    expect(record.notChecked.length).toBeGreaterThan(0);
  });

  it("a task that stopped before any result is Couldn't check, never Checking forever", () => {
    const record = recordOf(workflowOf({ state: "BLOCKED", blockReason: "The checks could not start" }));
    expect(record.requirements.map((requirement) => requirement.state)).toEqual(["could_not_check", "could_not_check"]);
    expect(record.summary?.counts).toEqual({ total: 2, proven: 0, notProven: 0, couldNotCheck: 2, failed: 0 });
  });
});

describe("a requirement waiting on the review of Rovara's test", () => {
  const proven: ProofRow = { claimId: "1", requirement: "Orders can be exported", result: "proven", evidence: [{ kind: "check", label: "The t1 test passes", state: "proven" }] };
  const reviewed: ProofRow = {
    claimId: "2", requirement: "The export has the table's columns", result: "proven", evidence: [{ kind: "check", label: "The t2 test passes", state: "proven" }],
    ruleVerdict: { result: "could_not_check", reason: "review_not_asked", kind: "test", provenBy: [], words: TEST_REQUIREMENT_WORDS.review_not_asked, simulatedSignIn: false },
  };
  const results = [{ checkId: "t1", status: "PASS" as const }, { checkId: "t2", status: "PASS" as const }];
  const record = buildProofSummary({ table: { rows: [proven, reviewed], notTested: [] }, checkResults: results });

  it("reads Checking with what it waits on, keeps the merge refusal flag, and is not a 'not checked' line", () => {
    expect(record.requirements[1]).toMatchObject({ id: "2", status: "not_checked", state: "checking", reason: TEST_REQUIREMENT_WORDS.review_not_asked, reviewPending: true });
    expect(record.notChecked).toEqual([]);
  });

  it("the counts say results for 1 of 2, and Merge still refuses while the review is owed", () => {
    expect(proofShownCounts(record)).toEqual({ total: 2, proven: 1, notProven: 0, couldNotCheck: 0, failed: 0, checking: 1 });
    expect(proofRequirementsSentence(record)).toBe("Still checking: results for 1 of 2 requirements; 1 proven.");
    expect(proofCountLine(record)).toBe("Still checking: results for 1 of 2 requirements · 1 proven by test");
    expect(proofSafeSentence(record).tone).toBe("check");
    expect(mergeProofStandingOf(record)).toMatchObject({ reviewPending: 1, couldNotCheck: 1 });
    expect(mergeAskOf(record).state).toBe("checking");
    expect(record.level).not.toBe("proven");
  });

  it("a failure is final even while a review is owed: it reads Failed, never Checking", () => {
    const failing: ProofRow = { ...reviewed, result: "failed", evidence: [{ kind: "check", label: "The t2 test passes", state: "failed" }] };
    const after = buildProofSummary({ table: { rows: [proven, failing], notTested: [] }, checkResults: [results[0]!, { checkId: "t2", status: "FAILED" }] });
    expect(after.requirements[1]?.state).toBe("failed");
    expect(proofShownCounts(after)).toEqual({ total: 2, proven: 1, notProven: 0, couldNotCheck: 0, failed: 1 });
  });

  it("a failed review is final: it reads Not proven, never Checking", () => {
    const failed: ProofRow = { ...reviewed, ruleVerdict: { ...reviewed.ruleVerdict!, result: "checked_not_proven", reason: "review_failed", words: TEST_REQUIREMENT_WORDS.review_failed } };
    const after = buildProofSummary({ table: { rows: [proven, failed], notTested: [] }, checkResults: results });
    expect(after.requirements[1]?.state).toBe("not_proven");
    expect(proofShownCounts(after).checking).toBeUndefined();
  });
});

describe("the compact count line folds how into the count", () => {
  it("says 'Proven 1 of 2 by test · 1 not proven', not a separate 'Proven: test.'", () => {
    const requirements: ProofRequirement[] = [
      { id: "1", text: "One", status: "proven", provenBy: "test", evidence: [{ kind: "check", label: "t1", link: "" }], state: "proven" },
      { id: "2", text: "Two", status: "not_proven", evidence: [], state: "not_proven", reason: "no check covers it" },
    ];
    expect(proofCountLine({ level: "partly_proven", requirements, checks: [], pictures: [], notChecked: [] })).toBe("Proven 1 of 2 by test · 1 not proven");
  });
});

describe("a record an older Code stored reads as it always did", () => {
  const older: ProofSummary = {
    level: "could_not_run", checks: [], pictures: [], notChecked: [{ what: "Check: The t1 test passes", why: "it could not run" }],
    requirements: [{ id: "1", text: "Orders can be exported", status: "not_checked", evidence: [], state: "could_not_check", reason: "its check couldn't run" }],
    summary: { counts: { total: 1, proven: 0, notProven: 0, couldNotCheck: 1, failed: 0 }, safe: "Look before you merge: 0 of 1 requirement proven; 1 couldn't be checked.", tone: "check" },
  };

  it("its counts, sentences and merge ask are unchanged, and a new record's Checking survives the tolerant read", () => {
    const read = ProofSummarySchema.parse(older);
    expect(read.summary).toEqual(older.summary);
    expect(proofShownCounts(read)).toEqual({ total: 1, proven: 0, notProven: 0, couldNotCheck: 1, failed: 0 });
    expect(proofSummaryLineOf(read)).toEqual(older.summary);
    expect(proofRequirementsSentence(read)).toBe("Couldn't check: no check could run for 1 requirement.");
    expect(mergeProofStandingOf(read)).toEqual({ couldNotCheck: 1, failed: 0, uncheckedIds: ["1"] });
    // The record Code writes now keeps its fifth state through the same read.
    const current = recordOf(workflowOf({}));
    expect(ProofSummarySchema.parse(current).requirements.map((requirement) => requirement.state)).toEqual(["checking", "checking"]);
    expect(ProofSummarySchema.parse(current).summary?.counts.checking).toBe(2);
  });
});


describe("review PS-2307: failed wins, no Checking forever, the merge card keeps four states", () => {
  const proven: ProofRequirement = { id: "1", text: "One", status: "proven", provenBy: "test", evidence: [{ kind: "check", label: "t1", link: "" }], state: "proven" };
  const failed: ProofRequirement = { id: "2", text: "Two", status: "not_proven", evidence: [], state: "failed", reason: "a check that asserts it failed" };
  const checking: ProofRequirement = { id: "3", text: "Three", status: "not_checked", evidence: [], state: "checking", reason: TEST_REQUIREMENT_WORDS.review_not_asked, reviewPending: true };

  it("a failed requirement is never hidden behind the Checking sentence", () => {
    const record: ProofSummary = { level: "partly_proven", requirements: [proven, failed, checking], checks: [], pictures: [], notChecked: [] };
    expect(proofRequirementsSentence(record)).not.toMatch(/^Checking/u);
    expect(proofSafeSentence(record).tone).toBe("blocked");
  });

  it("a stopped task's owed review reads its final Couldn't check, never Checking forever (the merge refusal flag stays)", () => {
    const reviewed: ProofRow = {
      claimId: "2", requirement: "The export has the table's columns", result: "proven", evidence: [{ kind: "check", label: "The t2 test passes", state: "proven" }],
      ruleVerdict: { result: "could_not_check", reason: "review_not_asked", kind: "test", provenBy: [], words: TEST_REQUIREMENT_WORDS.review_not_asked, simulatedSignIn: false },
    };
    const live = buildProofSummary({ table: { rows: [reviewed], notTested: [] }, checkResults: [{ checkId: "t2", status: "PASS" }] });
    const stopped = buildProofSummary({ table: { rows: [reviewed], notTested: [] }, checkResults: [{ checkId: "t2", status: "PASS" }], stopped: true });
    expect(live.requirements[0]?.state).toBe("checking");
    expect(stopped.requirements[0]).toMatchObject({ state: "could_not_check", reviewPending: true });
    expect(mergeProofStandingOf(stopped)).toEqual(mergeProofStandingOf(live));
    // The task view passes it for every stopped workflow.
    const closed = recordOf(workflowOf({ stage: "CLOSED", state: "COMPLETE" }));
    expect(closed.requirements.every((requirement) => requirement.state !== "checking")).toBe(true);
  });

  it("while results are pending, only the test rule's 'did not run' waits; any other rule verdict keeps its final state", () => {
    const row = (reason: "test_not_run" | "test_old_code_does_not_build"): ProofRow => ({
      claimId: "1", requirement: "Orders can be exported", result: "not_tested", evidence: [{ kind: "check", label: "The t1 test passes", state: "not_checked" }],
      ruleVerdict: { result: "could_not_check", reason, kind: "test", provenBy: [], words: TEST_REQUIREMENT_WORDS[reason], simulatedSignIn: false },
    });
    const notRun = buildProofSummary({ table: { rows: [row("test_not_run")], notTested: [] }, checkResults: [], checksPending: true });
    const noBuild = buildProofSummary({ table: { rows: [row("test_old_code_does_not_build")], notTested: [] }, checkResults: [], checksPending: true });
    expect(notRun.requirements[0]?.state).toBe("checking");
    expect(noBuild.requirements[0]?.state).toBe("could_not_check");
  });

  it("the merge card lists a row still being checked as Couldn't check, so a reader that knows four states keeps it", () => {
    const core = { action: { id: "task.merge", label: "Merge", allowed: true, binding: { revision: 7, digest: "a".repeat(16) } } } as never;
    const record: ProofSummary = { level: "partly_proven", requirements: [proven, checking], checks: [], pictures: [], notChecked: [] };
    const approval = mergeApprovalOf(core, record, []);
    expect(approval?.notProven?.map((row) => [row.id, row.state, row.reason])).toEqual([["3", "could_not_check", TEST_REQUIREMENT_WORDS.review_not_asked]]);
    expect(TaskViewMergeApprovalSchema.parse(approval).notProven?.length).toBe(1);
  });
});

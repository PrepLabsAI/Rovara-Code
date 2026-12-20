// Batch CW (DEEP-CHECK 1220 Issue 3, parts 3a and 3c): wording only. A merge card row that is still being checked says so (`checking: true`, beside its unchanged `could_not_check` state, so Merge and an older reader do not move),
// and a task page served while a fix round builds says its counts are the LAST version's. Nothing here moves the merge gate.
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  ProofSummarySchema, TEST_REQUIREMENT_WORDS, earlierVersionWords, mergeAskOf, mergeDecidingCounts, mergeProofStandingOf, proofCountLine, proofMergeCounts,
  type ProofRequirement, type ProofSummary,
} from "../../packages/contracts/src/index.js";
import { TaskViewMergeApprovalSchema } from "../../packages/contracts/src/task-view.js";
import { createCandidateManifest, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import { proofIsOfEarlierVersion } from "../../packages/broker/src/core/proof/proof-section.js";
import { mergeApprovalOf, servedProofOf } from "../../packages/broker/src/core/task-view/view-more.js";

const proven: ProofRequirement = { id: "1", text: "One", status: "proven", provenBy: "test", evidence: [{ kind: "check", label: "t1", link: "" }], state: "proven" };
const checking: ProofRequirement = { id: "3", text: "Three", status: "not_checked", evidence: [], state: "checking", reason: TEST_REQUIREMENT_WORDS.review_not_asked, reviewPending: true };
const final: ProofRequirement = { id: "4", text: "Four", status: "not_checked", evidence: [], state: "could_not_check", reason: "the check could not run" };
const core = { action: { id: "task.merge", label: "Merge", allowed: true, binding: { revision: 7, digest: "a".repeat(16) } } } as never;
const recordOf = (...requirements: ProofRequirement[]): ProofSummary => ({ level: "partly_proven", requirements, checks: [], pictures: [], notChecked: [] });

describe("the merge card list: a row still being checked says Checking", () => {
  it("marks a checking row `checking: true` and leaves a final could_not_check row unmarked, both in the state an older reader knows", () => {
    const approval = TaskViewMergeApprovalSchema.parse(mergeApprovalOf(core, recordOf(proven, checking, final), []));
    expect(approval.notProven?.map((row) => [row.id, row.state, row.checking])).toEqual([["3", "could_not_check", true], ["4", "could_not_check", undefined]]);
    expect(approval.notProven?.[0]?.reason).toBe(TEST_REQUIREMENT_WORDS.review_not_asked);
  });

  it("gating does not move: the counts, the merge standing and the ask are exactly what they were with the row read as Couldn't check", () => {
    const now = recordOf(proven, checking);
    const before = recordOf(proven, { ...checking, state: "could_not_check" });
    expect(proofMergeCounts(now)).toEqual(proofMergeCounts(before));
    expect(mergeDecidingCounts(now)).toEqual(mergeDecidingCounts(before));
    expect(mergeProofStandingOf(now)).toEqual(mergeProofStandingOf(before));
    expect(mergeAskOf(now)).toEqual(mergeAskOf(before));
    expect(proofMergeCounts(now).couldNotCheck).toBe(1);
    const a = mergeApprovalOf(core, now, []), b = mergeApprovalOf(core, before, []);
    expect({ ...a, notProven: undefined, summary: undefined }).toEqual({ ...b, notProven: undefined, summary: undefined });
  });

  it("an older Cloud's reader (four states, a loose row) reads the new row unchanged: Couldn't check, with its reason", () => {
    const older = z.looseObject({ id: z.string(), text: z.string(), state: z.enum(["not_proven", "could_not_check", "failed"]), reason: z.string().optional() });
    const rows = mergeApprovalOf(core, recordOf(proven, checking), [])?.notProven ?? [];
    expect(older.parse(rows[0])).toMatchObject({ id: "3", state: "could_not_check", reason: TEST_REQUIREMENT_WORDS.review_not_asked });
  });
});

describe("a fix round: the counts are the last version's", () => {
  const record = recordOf(proven, final, { ...final, id: "5" });
  it("says 'Last version: ... · building a fix' only on a record marked as the earlier version's; an unmarked record reads as it always did", () => {
    const plain = proofCountLine(record);
    expect(plain).toBe("Proven 1 of 3 by test · 2 couldn't check");
    expect(proofCountLine({ ...record, earlierVersion: true })).toBe(`Last version: ${plain} · building a fix`);
    expect(earlierVersionWords("Proven 1 of 3")).toBe("Last version: Proven 1 of 3 · building a fix");
  });

  it("the mark survives the record's schema (and an older record without it parses as before)", () => {
    expect(ProofSummarySchema.parse({ ...record, earlierVersion: true }).earlierVersion).toBe(true);
    expect(ProofSummarySchema.parse(record).earlierVersion).toBeUndefined();
  });

  const CODE = createCandidateManifest([{ repositoryId: "sample", commitSha: "1".repeat(40), treeSha: "1".repeat(40), baseCommitSha: "e".repeat(40) }]);
  // Only the three facts the rule reads (a full snapshot cannot be built at every stage).
  const workflowOf = (extra: Record<string, unknown>) => ({ candidate: CODE, stage: "IMPLEMENT", state: "RUNNING", ...extra }) as Pick<WorkflowSnapshot, "state" | "stage" | "candidate">;
  it("is the earlier version's while a candidate exists and its replacement is being built; not once the new code is in, and not for a stopped task", () => {
    expect(proofIsOfEarlierVersion(workflowOf({ stage: "IMPLEMENT", state: "RUNNING" }))).toBe(true);
    expect(proofIsOfEarlierVersion(workflowOf({ stage: "PLAN", state: "WAITING" }))).toBe(true);
    for (const stage of ["VERIFY", "REVIEW", "PULL_REQUEST", "WAIT_FOR_MERGE"]) expect(proofIsOfEarlierVersion(workflowOf({ stage, state: "WAITING" }))).toBe(false);
    expect(proofIsOfEarlierVersion(workflowOf({ stage: "IMPLEMENT", state: "BLOCKED", blockReason: "The build could not finish" }))).toBe(false);
    expect(proofIsOfEarlierVersion(workflowOf({ stage: "CLOSED", state: "COMPLETE" }))).toBe(false);
    // The first build has no candidate yet, so there is no earlier version to name.
    expect(proofIsOfEarlierVersion({ ...workflowOf({ stage: "IMPLEMENT", state: "RUNNING" }), candidate: undefined })).toBe(false);
  });

  it("the page is served the marked copy while a fix round builds, and the stored record is not touched", () => {
    const stored = recordOf(proven, final);
    const served = servedProofOf(stored, workflowOf({}));
    expect(served?.earlierVersion).toBe(true);
    expect(stored.earlierVersion).toBeUndefined();
    expect(servedProofOf(stored, workflowOf({ stage: "WAIT_FOR_MERGE", state: "WAITING" }))).toBe(stored);
    expect(servedProofOf(undefined, workflowOf({}))).toBeUndefined();
    expect(servedProofOf(stored, undefined)).toBe(stored);
  });
});

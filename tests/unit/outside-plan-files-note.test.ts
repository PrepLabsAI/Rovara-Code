// FABLE-FIX-DESIGN-1207 2.3: the planner no longer writes an "only the planned files changed" git check. Rovara compares the finished diff with the plan's files itself and says so as a NOTE: it
// names the unplanned files for the reviewers and the proof, and never blocks. A new test file beside a planned file is expected.
import { describe, expect, it } from "vitest";
import { OUTSIDE_PLAN_FILES_MAX, WorkflowFlowSchema, createCandidateManifest, createWorkflowSnapshot, outsidePlanNote, recordWorkflowVerification } from "@agentx/contracts";
import { reviewPrompt } from "../../packages/broker/src/core/build-step/prompts.js";

describe("the note", () => {
  it("names the unplanned files in plain words, and says nothing when there are none", () => {
    expect(outsidePlanNote({ outsidePlanFiles: ["src/extra.ts"] })).toBe("Changed 1 file the plan did not name: src/extra.ts.");
    expect(outsidePlanNote({ outsidePlanFiles: ["a.ts", "b.ts"] })).toBe("Changed 2 files the plan did not name: a.ts, b.ts.");
    expect(outsidePlanNote({})).toBe("");
    expect(outsidePlanNote(undefined)).toBe("");
  });
  it("is a field of the flow record, bounded", () => {
    expect(WorkflowFlowSchema.safeParse({ rulesVersion: 1, outsidePlanFiles: ["src/extra.ts"] }).success).toBe(true);
    expect(WorkflowFlowSchema.safeParse({ rulesVersion: 1, outsidePlanFiles: Array.from({ length: OUTSIDE_PLAN_FILES_MAX + 1 }, (_, index) => `f${String(index)}.ts`) }).success).toBe(false);
  });
  it("the reviewers' request carries it, and asks them for a finding on a change the task does not need", () => {
    const prompt = reviewPrompt({ candidateDigest: "d".repeat(64), roles: ["CRITIC"], outsidePlanNote: "Changed 1 file the plan did not name: test/orders.test.mjs." });
    expect(prompt).toContain("Changed 1 file the plan did not name: test/orders.test.mjs.");
    expect(prompt).toContain("report a finding for any of them that the task does not need");
    expect(prompt).not.toContain("not a failure");
    expect(reviewPrompt({ candidateDigest: "d".repeat(64), roles: ["CRITIC"] })).not.toContain("did not name");
  });
});

describe("it never blocks", () => {
  it("a task with an unplanned file and passing checks goes to review", () => {
    const candidate = createCandidateManifest([{ repositoryId: "demo", commitSha: "1".repeat(40), treeSha: "2".repeat(40), baseCommitSha: "3".repeat(40) }]);
    const base = { ...createWorkflowSnapshot({ taskId: "11111111-1111-4111-8111-111111111111", ownerId: "a".repeat(64), now: "2026-12-07T12:00:00.000Z" }), stage: "VERIFY" as const, state: "BLOCKED" as const };
    const withNote = { ...base, flow: { rulesVersion: 1, outsidePlanFiles: ["test/orders.test.mjs"] } };
    const after = recordWorkflowVerification(withNote, { candidate, checks: { candidateDigest: candidate.digest, producer: "w", environmentId: "e", recordedAt: "2026-12-07T12:01:00.000Z", results: [{ checkId: "proposed-1", status: "PASS" }] }, now: "2026-12-07T12:01:00.000Z" });
    expect(after).toMatchObject({ stage: "REVIEW", state: "WAITING" });
  });
});

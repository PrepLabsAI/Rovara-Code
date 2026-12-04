// Owner decisions 2026-12-03 on the review loop, through the broker's own flow: the review step sends the reviewers the request, the capped check summary and, in a follow-up round, the earlier blocking
// findings; the pull request lists the reviewer's notes; the task's review row lists them apart from the findings.
import { describe, expect, it } from "vitest";
import { change, WorkflowSnapshotSchema, type EvidencePack } from "@agentx/contracts";
import { reviewWorld, startReviewStep, TASK_ID, workflowAt, CODE } from "../support/f4-pins-world.js";
import { plain } from "../support/second-review-world.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { checksViewOf } from "../../packages/broker/src/core/task-view/checks.js";
import { workflowPullRequestStatusLines } from "../../packages/broker/src/core/proof/workflow-pull-request-body.js";
import { createWorkflowSnapshot } from "@agentx/contracts";

const NOW = "2026-12-03T12:00:00.000Z";
const pack = { checks: [{ checkId: "unit", kind: "unit", label: "Unit", before: "passed", after: "passed", class: "passing", durationMs: 5, exitCode: 0, tests: { total: 3, passed: 3, failed: 0, skipped: 0, errored: 0, names: [], newTests: ["a::b"] } }] } as unknown as EvidencePack;

async function started(extra: Record<string, unknown>, requestText: string | undefined, evidence?: () => Promise<EvidencePack | undefined>) {
  const w = await reviewWorld({ mode: "off" });
  await w.h.store.update({ key: taskKey(TASK_ID), ops: [change.set("workflow", plain(workflowAt(extra))), ...(requestText === undefined ? [] : [change.set("requestText", requestText)])] });
  if (evidence !== undefined) w.h.deps.reviewEvidence = evidence;
  const { operation } = await startReviewStep(w.h);
  return operation!.dispatch.payload as Record<string, unknown>;
}

describe("the review step's payload", () => {
  it("carries the request, the summarised check results and, in round two, the earlier blocking findings", async () => {
    const earlierReview = { findings: [{ role: "CRITIC", text: "Null deref on empty cart", file: "src/cart.ts", line: 4 }] };
    const payload = await started({ earlierReview }, "Add a retry flag to the payment job", async () => pack);
    expect(payload["workflowReviewContext"]).toEqual({
      request: "Add a retry flag to the payment job",
      checkOutput: "Unit: passed; exit 0; passing; tests 3 passed, 0 failed, 0 errored, 0 skipped; new tests (1): a::b",
      earlier: earlierReview.findings,
    });
  });

  it("a first round has no earlier part, and with no pack the summary is the recorded outcomes", async () => {
    const payload = await started({}, "Add a retry flag", async () => undefined);
    expect(payload["workflowReviewContext"]).toEqual({ request: "Add a retry flag", checkOutput: "Unit: passed" });
  });

  it("a pack that cannot be read never stops the review", async () => {
    const payload = await started({}, undefined, async () => { throw new Error("store down"); });
    expect(payload["workflowReviewContext"]).toEqual({ checkOutput: "Unit: passed" });
  });
});

describe("the pull request and the task list the notes", () => {
  const withNotes = () => WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId: TASK_ID, ownerId: "a".repeat(64), now: NOW, definitionVersion: "1.0.0" }),
    stage: "PULL_REQUEST", state: "READY", candidate: CODE,
    verification: { candidateDigest: CODE.digest, producer: "broker", environmentId: "ci", recordedAt: NOW, results: [{ checkId: "unit", status: "PASS" }] },
    reviews: [
      { operationId: "11111111-1111-4111-8111-111111111111", candidateDigest: CODE.digest, role: "CRITIC", provider: "p", version: "1", status: "PASS", readOnly: true, recordedAt: NOW,
        findings: [{ text: "Rename x to total", origin: "INTRODUCED", severity: "LOW", blocking: false, file: "src/cart.ts", line: 9 }, { text: "Pre-existing smell", origin: "PRE_EXISTING" }] },
      { operationId: "11111111-1111-4111-8111-111111111111", candidateDigest: CODE.digest, role: "SECURITY", provider: "p", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: NOW },
    ],
  });

  it("the description lists a note by its words and place, and does not list a finding that was never marked a note", () => {
    const lines = workflowPullRequestStatusLines(withNotes());
    expect(lines).toContain("Reviewer notes (not blocking, no change needed to merge): 1");
    expect(lines).toContain("- [code] Rename x to total (src/cart.ts:9)");
    expect(lines.join("\n")).not.toContain("Pre-existing smell");
  });

  it("a review with no notes adds no notes lines", () => {
    const clean = WorkflowSnapshotSchema.parse({ ...withNotes(), reviews: withNotes().reviews!.map((review) => ({ ...review, findings: [] })) });
    expect(workflowPullRequestStatusLines(clean).join("\n")).not.toMatch(/Reviewer notes/);
  });

  it("the description does not carry a secret a note quotes", () => {
    const secret = `ghp_${"A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"}`;
    const snapshot = withNotes();
    const reviews = snapshot.reviews!.map((review, index) => index === 0 ? { ...review, findings: [{ text: `Token ${secret} in a log line`, origin: "INTRODUCED" as const, blocking: false }] } : review);
    expect(workflowPullRequestStatusLines(WorkflowSnapshotSchema.parse({ ...snapshot, reviews })).join("\n")).not.toContain(secret);
  });

  it("the task's review row lists a note apart from the findings, and adds no notes member when there are none", () => {
    const row = checksViewOf({ taskId: "t1", workflow: withNotes(), plan: undefined, pack: undefined, links: undefined, codeDetails: true, evidenceLinks: true }).reviews[0]!;
    expect(row).toMatchObject({ role: "code", state: "passed", findings: [], notes: [{ file: "src/cart.ts", line: 9, severity: "low", text: "Rename x to total" }] });
    const clean = checksViewOf({ taskId: "t1", workflow: WorkflowSnapshotSchema.parse({ ...withNotes(), reviews: withNotes().reviews!.map((review) => ({ ...review, findings: [] })) }), plan: undefined, pack: undefined, links: undefined, codeDetails: true, evidenceLinks: true }).reviews[0]!;
    expect(clean).not.toHaveProperty("notes");
  });
});

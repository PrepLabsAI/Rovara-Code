// PV2: a pull request Rovara opened is recorded UNKNOWN (opened, never observed). The code host's word that it is open at exactly the recorded head is a fact (`confirmWorkflowPullRequestOpen`): it makes that one pull request OPEN
// and moves nothing else (no revision, stage or state). The rules that need strict OPEN (the release of a parked volume, the stale-wait close) are unchanged and still refuse UNKNOWN; they see the pull request only once the fact
// is written.
import { describe, expect, it } from "vitest";
import {
  WorkflowSnapshotSchema, WorkflowTransitionError, confirmWorkflowPullRequestOpen, createCandidateManifest, createWorkflowSnapshot, registerWorkflowPullRequest, type WorkflowSnapshot,
} from "@agentx/contracts";
import { releaseReasonOf } from "../../packages/broker/src/core/task-flow/parked-volumes.js";
import { recordedAsPublished } from "../../packages/broker/src/core/stale-wait/published-work.js";

const at = (minute: number) => `2026-12-23T12:${String(minute).padStart(2, "0")}:00.000Z`;
const HEAD = "d".repeat(40);
const candidate = createCandidateManifest([{ repositoryId: "demo", commitSha: "a".repeat(40), treeSha: "1".repeat(40), baseCommitSha: "e".repeat(40) }]);

/** A task's pull request as Rovara opens it: the real registration from a ready candidate, so it is recorded UNKNOWN and the task waits for the merge. */
function opened(): WorkflowSnapshot {
  const ready = WorkflowSnapshotSchema.parse({
    ...createWorkflowSnapshot({ taskId: "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6", ownerId: "a".repeat(64), now: at(0) }), revision: 9, stage: "PULL_REQUEST", state: "READY", candidate,
    verification: { candidateDigest: candidate.digest, producer: "agentx-broker", environmentId: "ci", recordedAt: at(1), results: [{ checkId: "unit", status: "PASS" as const }] },
    reviews: (["CRITIC", "SECURITY"] as const).map((role) => ({ operationId: "11111111-1111-4111-8111-111111111111", candidateDigest: candidate.digest, role, provider: "scripted", version: "1", status: "PASS" as const, findings: [], readOnly: true as const, recordedAt: at(2) })),
  });
  return registerWorkflowPullRequest(ready, { repositoryId: "demo", number: 42, url: "https://github.com/example/demo/pull/42", headSha: HEAD, headTreeSha: "1".repeat(40), candidateDigest: candidate.digest, required: true }, at(3));
}

describe("the code host's word that a pull request Rovara opened is open at the recorded head", () => {
  it("makes that pull request OPEN and moves nothing else: the revision, stage and state stay, so a decision on this revision is still current", () => {
    const before = opened();
    expect(before).toMatchObject({ stage: "WAIT_FOR_MERGE", state: "WAITING", pullRequests: [{ state: "UNKNOWN" }] });
    const after = confirmWorkflowPullRequestOpen(before, { repositoryId: "demo", number: 42, headSha: HEAD, observedAt: at(5) }, at(5));
    expect(after).toMatchObject({ revision: before.revision, stage: before.stage, state: before.state, pullRequests: [{ state: "OPEN", observedAt: at(5), headSha: HEAD, headTreeSha: "1".repeat(40) }] });
    expect({ ...after, pullRequests: undefined, updatedAt: undefined }).toEqual({ ...before, pullRequests: undefined, updatedAt: undefined });
  });

  it("is refused for another head, a pull request already observed (open, closed or merged), one not recorded, or one with no recorded head", () => {
    const before = opened();
    const confirm = (workflow: WorkflowSnapshot, input: Partial<{ repositoryId: string; number: number; headSha: string }> = {}) =>
      () => confirmWorkflowPullRequestOpen(workflow, { repositoryId: "demo", number: 42, headSha: HEAD, observedAt: at(5), ...input }, at(5));
    expect(confirm(before, { headSha: "f".repeat(40) })).toThrow(WorkflowTransitionError);
    expect(confirm(before, { number: 43 })).toThrow(WorkflowTransitionError);
    expect(confirm(before, { repositoryId: "other" })).toThrow(WorkflowTransitionError);
    for (const state of ["OPEN", "CLOSED", "MERGED"] as const) {
      expect(confirm({ ...before, pullRequests: [{ ...before.pullRequests![0]!, state }] }), state).toThrow(WorkflowTransitionError);
    }
    const { headSha: _head, ...noHead } = before.pullRequests![0]!;
    void _head;
    expect(confirm({ ...before, pullRequests: [noHead] })).toThrow(WorkflowTransitionError);
  });

  it("the strict rules stay strict: UNKNOWN is never releasable or closeable as published, and the same pull request is once the fact is written", () => {
    const before = opened();
    expect(releaseReasonOf(before as never)).toBeUndefined();
    expect(recordedAsPublished(before as never)).toBeUndefined();
    const after = confirmWorkflowPullRequestOpen(before, { repositoryId: "demo", number: 42, headSha: HEAD, observedAt: at(5) }, at(5));
    expect(releaseReasonOf(after as never)).toBe("work_published");
    expect(recordedAsPublished(after as never)).toBe("work_published");
  });
});

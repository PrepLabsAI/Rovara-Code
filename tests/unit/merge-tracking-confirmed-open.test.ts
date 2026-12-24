// PV2: the merge observation of the tracking sweep (services/merge-tracking.ts), over the fake code host that answers as GitHub does. A pull request Rovara opened and never observed (UNKNOWN) that the host shows open at exactly
// the recorded head is written OPEN, with no revision, stage or state change. Open at another head, closed, or merged: never confirmed open (a closed or merged one is recorded as before).
import { beforeEach, expect, it } from "vitest";
import { change, type JsonValue } from "@agentx/contracts";
import { feedbackWorld, type FeedbackWorld } from "../support/pr-feedback-world.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { forgetFeedbackCollections } from "../../packages/broker/src/services/merge-tracking.js";
import { releaseReasonOf } from "../../packages/broker/src/core/task-flow/parked-volumes.js";
import { recordedAsPublished } from "../../packages/broker/src/core/stale-wait/published-work.js";
import { recoveryRowKey } from "../../packages/broker/src/core/merge/store.js";

beforeEach(() => { forgetFeedbackCollections(); });

/** The world's task, its one pull request recorded as Rovara records a new one: UNKNOWN. Feedback reads fail, so nothing but the observation can move the workflow. */
async function unobserved(): Promise<FeedbackWorld> {
  const w = await feedbackWorld();
  w.read.mockRejectedValue(new Error("feedback unavailable"));
  const task = (await readTask(w.h.deps, w.task.taskId))!;
  const workflow = { ...task.workflow!, pullRequests: task.workflow!.pullRequests!.map((pullRequest) => ({ ...pullRequest, state: "UNKNOWN" })) };
  await w.h.store.update({ key: taskKey(task.taskId), ops: [change.set("workflow", JSON.parse(JSON.stringify(workflow)) as JsonValue)] });
  return w;
}
const workflowOf = async (w: FeedbackWorld) => (await readTask(w.h.deps, w.task.taskId))!.workflow!;

it("open at the recorded head: written OPEN, the revision, stage and state unchanged; the strict release and stale-wait rules then see it", async () => {
  const w = await unobserved();
  const before = await workflowOf(w);
  expect(releaseReasonOf(before)).toBeUndefined();
  await w.tracking.sweep();
  const after = await workflowOf(w);
  expect(after).toMatchObject({ revision: before.revision, stage: before.stage, state: before.state, pullRequests: [{ state: "OPEN", headSha: before.pullRequests![0]!.headSha, observedAt: expect.any(String) as string }] });
  expect(recordedAsPublished(after)).toBe("work_published");
});

it("open at another head (someone pushed): stays UNKNOWN, never confirmed", async () => {
  const w = await unobserved();
  const pr = w.world.prs[0]!;
  pr.model.commit(pr.model.getChangeRequest(String(pr.number)).sourceBranch, { "src/other.ts": "x\n" });
  await w.tracking.sweep();
  expect((await workflowOf(w)).pullRequests![0]!.state).toBe("UNKNOWN");
});

it("closed or merged: recorded as the host says (as before), never as open", async () => {
  for (const hostState of ["closed", "merged"] as const) {
    forgetFeedbackCollections();
    const w = await unobserved();
    const pr = w.world.prs[0]!;
    if (hostState === "closed") pr.model.update(String(pr.number), { state: "closed" });
    else expect(pr.model.merge(String(pr.number), { revision: pr.head, method: "squash" }).outcome).toBe("merged");
    await w.tracking.sweep();
    expect((await workflowOf(w)).pullRequests![0]!.state, hostState).not.toBe("OPEN");
    expect((await workflowOf(w)).pullRequests![0]!.state, hostState).not.toBe("UNKNOWN");
  }
});

it("already OPEN at the recorded head: its record is left as it is and the pass does not fail (the fact is only for a pull request never observed)", async () => {
  const w = await feedbackWorld();
  w.read.mockRejectedValue(new Error("feedback unavailable"));
  const before = await workflowOf(w);
  expect(before.pullRequests![0]!.state).toBe("OPEN");
  await w.tracking.sweep();
  expect((await workflowOf(w)).pullRequests).toEqual(before.pullRequests);
  expect((await w.h.store.get(recoveryRowKey(w.task.taskId)))?.["attempts"] ?? 0).toBe(0);
});

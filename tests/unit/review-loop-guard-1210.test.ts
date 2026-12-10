// Stops lane (one-plan 1210, section 9.5): the review loop guard. The real overrun was 813 background reviewer calls on one task. A review Rovara starts on its own runs at most twice for the same change (and at most
// eight times for a task); the request after that is a typed stop with a "Retry the review" action, and a person's own Retry always runs and starts the count again.
import { describe, expect, it } from "vitest";
import { REVIEW_AUTOMATIC_PER_TASK_MAX, REVIEW_SAME_CHANGE_MAX, change, reviewStartDecision, typedStopOf, type ReviewStarts } from "@agentx/contracts";
import { startReview } from "../../packages/broker/src/core/build-step/start.js";
import { readTask } from "../../packages/broker/src/core/task-flow/reads.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { CODE, TASK_ID, reviewWorld, startReviewStep, workflowAt } from "../support/f4-pins-world.js";
import { plain } from "../support/second-review-world.js";

const DIGEST = CODE.digest;

describe("reviewStartDecision (pure)", () => {
  it("allows a review, then one more, and refuses the third request for the same change", () => {
    const first = reviewStartDecision(undefined, DIGEST, true);
    expect(first).toMatchObject({ allowed: true, starts: { candidateDigest: DIGEST, sameChange: 1, total: 1 } });
    const second = reviewStartDecision(first.starts, DIGEST, true);
    expect(second).toMatchObject({ allowed: true, starts: { sameChange: 2, total: 2 } });
    const third = reviewStartDecision(second.starts, DIGEST, true);
    expect(third.allowed).toBe(false);
    if (third.allowed) return;
    expect(third.starts).toEqual(second.starts);
    expect(third.stop).toMatchObject({ code: "REVIEW_COULD_NOT_RUN", params: { reason: "LOOP_CAP", calls: REVIEW_SAME_CHANGE_MAX }, fixer: "rovara", action: { id: "step.retry", label: "Retry the review", allowed: true } });
  });

  it("counts a changed candidate as a new change, but still caps the task", () => {
    let starts: ReviewStarts | undefined;
    for (let round = 0; round < REVIEW_AUTOMATIC_PER_TASK_MAX; round += 1) {
      const decision = reviewStartDecision(starts, `digest-${String(round)}`, true);
      expect(decision.allowed, `round ${String(round)}`).toBe(true);
      starts = decision.starts;
    }
    const over = reviewStartDecision(starts, "digest-new", true);
    expect(over.allowed).toBe(false);
    if (!over.allowed) expect(over.stop.params).toMatchObject({ reason: "LOOP_CAP", calls: REVIEW_AUTOMATIC_PER_TASK_MAX });
  });

  it("a person's own start always runs and starts the count again", () => {
    const refused = reviewStartDecision({ candidateDigest: DIGEST, sameChange: 2, total: 8 }, DIGEST, true);
    expect(refused.allowed).toBe(false);
    expect(reviewStartDecision({ candidateDigest: DIGEST, sameChange: 2, total: 8 }, DIGEST, false)).toEqual({ allowed: true, starts: { candidateDigest: DIGEST, sameChange: 1, total: 1 } });
  });
});

describe("the broker's review start", () => {
  it("counts each automatic start on the task, and the next request after the cap is a typed stop that starts no review", async () => {
    const w = await reviewWorld({ mode: "off" });
    // Two reviews of this code were already started by Rovara itself.
    await w.h.store.update({ key: taskKey(TASK_ID), ops: [change.set("workflow", plain(workflowAt({ reviewStarts: { candidateDigest: DIGEST, sameChange: 2, total: 2 } })))] });
    const { result, operation } = await startReviewStep(w.h);
    expect(result).toBe("STALE");
    expect(operation).toBeUndefined();
    const workflow = (await readTask(w.h.deps, TASK_ID))!.workflow!;
    expect(workflow.state).toBe("BLOCKED");
    expect(workflow.stage).toBe("REVIEW");
    const stop = typedStopOf(workflow);
    expect(stop).toMatchObject({ code: "REVIEW_COULD_NOT_RUN", params: { reason: "LOOP_CAP", calls: 2 }, action: { id: "step.retry", label: "Retry the review", allowed: true } });
    expect(workflow.blockReason).toBe(stop?.cause);
  });

  it("a first automatic start runs and records the count", async () => {
    const w = await reviewWorld({ mode: "off" });
    const { result, operation } = await startReviewStep(w.h);
    expect(result).toBe("STARTED");
    expect(operation).toBeDefined();
    expect((await readTask(w.h.deps, TASK_ID))!.workflow!.reviewStarts).toEqual({ candidateDigest: DIGEST, sameChange: 1, total: 1 });
  });

  it("the person's Retry on the stopped review runs the review again, and starts the count again", async () => {
    const w = await reviewWorld({ mode: "off" });
    await w.h.store.update({ key: taskKey(TASK_ID), ops: [change.set("workflow", plain(workflowAt({ reviewStarts: { candidateDigest: DIGEST, sameChange: 2, total: 2 } })))] });
    await startReviewStep(w.h);
    const blocked = (await readTask(w.h.deps, TASK_ID))!.workflow!;
    expect(blocked.state).toBe("BLOCKED");
    const result = await startReview(w.h.deps, { taskId: TASK_ID, workflowRevision: blocked.revision }, { retry: true });
    expect(result).toBe("STARTED");
    const after = (await readTask(w.h.deps, TASK_ID))!.workflow!;
    expect(after.state).toBe("RUNNING");
    expect(after.reviewStarts).toEqual({ candidateDigest: DIGEST, sameChange: 1, total: 1 });
    expect(typedStopOf(after)).toBeUndefined();
  });
});

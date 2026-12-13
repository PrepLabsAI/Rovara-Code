// The design card's "Design check" (mock frame 04): what the design review found, as the lines the card draws beside the design, from the stored review alone. A blocker is a blocking line, a major and a place where the
// planner and a reviewer differ are notes, a clean review says so in one line, a review that did not run says so in the one fixed line, and a review still running shows nothing.
import { describe, expect, it } from "vitest";
import { closeUnstartedCheck } from "../../packages/broker/src/core/design-review/check-ends.js";
import { planCheckOf } from "../../packages/broker/src/core/task-view/plan-card.js";
import { answerRound, mintKeys, nextJob, taskOf, toRound, waitingWithBlocker, world } from "../support/design-review-flow-world.js";

describe("the design card's check lines", () => {
  it("a design with an open blocker: the blocker is a blocking line, named by its section", async () => {
    const w = await world({ holdAnswerable: true });
    const waiting = await waitingWithBlocker(w);
    const check = planCheckOf(waiting);
    expect(check?.lines.some((line) => line.blocking && line.text.includes("Nothing bounds the retry."))).toBe(true);
    expect(check?.lines.every((line) => line.text.length > 0 && line.text.length <= 200)).toBe(true);
  });

  it("a clean review says so in one non-blocking line", async () => {
    const w = await world({ holdAnswerable: true });
    await toRound(w);
    const round1 = await nextJob(w);
    await mintKeys(w, round1.operation);
    await answerRound(w, round1.operation, () => []);
    const done = (await taskOf(w)).workflow;
    expect(done).toMatchObject({ stage: "PLAN_REVIEW", state: "WAITING", reviewPhase: "DESIGN", designReview: { status: "done" } });
    const check = planCheckOf(done);
    expect(check?.lines).toHaveLength(1);
    expect(check?.lines[0]).toMatchObject({ blocking: false });
    expect(check?.lines[0]?.text).toMatch(/found no open problems/u);
  });

  it("a review that did not run says so in the fixed line, never as a clean one", async () => {
    const w = await world({ holdAnswerable: true });
    await toRound(w);
    const closed = closeUnstartedCheck((await taskOf(w)).workflow, "2026-12-11T12:00:00.000Z", "no_model_source");
    expect(planCheckOf(closed)).toEqual({ lines: [{ text: "Design review did not run: no model was available for it.", blocking: false }], verdict: "The design check did not run." });
  });

  it("a review still running shows nothing, and a task with no design review keeps the plan check's own lines (none here)", async () => {
    const w = await world({ holdAnswerable: true });
    await toRound(w);
    expect(planCheckOf((await taskOf(w)).workflow)).toBeUndefined();
    expect(planCheckOf(undefined)).toBeUndefined();
  });
});

// Beta 2026-12-15 (stop words): a task stopped at its $10.00 limit during its REVIEW read "The review step failed." with a Retry reviews that did nothing. Two gaps:
//   1. a review run the task's own limit stopped (its typed stop, with the figures) was worded "Close it, or start a new task" with no "Keep going?" stop, and kept a Retry the spent limit refuses: it is now the keep_going stop, as a planning step's is;
//   2. a blocked step whose block names no limit (an unreported run's spend was booked up to the limit after the step ended) was retried at a spent limit and refused in words that said to start a new task: the press now records the
//      task's limit stop, tells the owner to use Keep going, and the page offers Keep going in place of the Retry.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { WorkflowSnapshotSchema, stopWords, workflowStopOf, type ActionResult, type Stop } from "@agentx/contracts";
import { performRegistryAction, stateOffers, type ActionCaller, type ActionEnv } from "../../packages/broker/src/core/task-actions/index.js";
import { recordReviewed } from "../../packages/broker/src/core/build-step/results.js";
import { reviewTaskOnRequest } from "../../packages/broker/src/core/task-flow/manual-review.js";
import { pausedAtLimit } from "../../packages/broker/src/core/task-flow/keep-going.js";
import type { OperationRecord } from "../../packages/broker/src/core/task-flow/records.js";
import { TASK_ID, blockedReview, report, seed, taskOf, type Seeded } from "../support/task-actions-world.js";

const ownerCaller = (world: Seeded): ActionCaller => ({ ...world.h.owner, companyRole: undefined });
const envOf = (world: Seeded, options: ActionEnv["options"] = {}): ActionEnv => ({ deps: world.h.deps, options });
let counter = 0;
const press = (actionId: string, binding: unknown) => ({ actionId, taskId: TASK_ID, binding, requestKey: `op-review-limit-${String(++counter)}`, via: "web" });
const TASK_STOP: Stop = { limit: "task", spentMicros: 10_000_000, limitMicros: 10_000_000 };

/** A workflow whose reviews are RUNNING at revision 6, with the run that is about to end. */
const running = (stage: "REVIEW") => blockedReview({ stage, state: "RUNNING", blockReason: undefined, reviews: [] });
const runOf = (mode: "REVIEW"): OperationRecord => ({ id: randomUUID(), workflowMode: mode, workflowRevision: 6, kind: "task" }) as unknown as OperationRecord;

describe("a review the task's own limit stopped waits on Keep going, never a Retry reviews the limit would refuse", () => {
  it("the typed stop of a review run that hit the task's limit is the keep_going stop, with the figures, and Retry reviews is not offered", async () => {
    const world = await seed({ workflow: running("REVIEW") });
    await recordReviewed(world.h.deps, await taskOf(world.h), runOf("REVIEW"), { status: "FAILED", error: "AI budget exhausted", stop: TASK_STOP });
    const task = await taskOf(world.h);
    const workflow = task.workflow!;
    expect({ stage: workflow.stage, state: workflow.state }).toEqual({ stage: "REVIEW", state: "BLOCKED" });
    expect(workflowStopOf(workflow)).toEqual({ limit: "keep_going", spentMicros: 10_000_000, limitMicros: 10_000_000 });
    expect(workflow.blockReason).toBe(stopWords({ limit: "keep_going", spentMicros: 10_000_000, limitMicros: 10_000_000 }));
    expect(workflow.blockReason).toContain("Keep going?");
    expect(workflow.blockReason).not.toMatch(/review step failed|start a new task/iu);
    expect(pausedAtLimit(workflow)).toBe(true);
    const offered = (await stateOffers(envOf(world), task)).map((offer) => offer.id);
    expect(offered, "a Retry the spent limit refuses is not offered").not.toContain("task.review");
  });

  it("the company's month, reached during the reviews, is that limit's own stop (not the generic words), as for any step", async () => {
    const world = await seed({ workflow: running("REVIEW") });
    await recordReviewed(world.h.deps, await taskOf(world.h), runOf("REVIEW"), { status: "FAILED", error: "AI budget exhausted", stop: { limit: "org" } });
    const workflow = (await taskOf(world.h)).workflow!;
    expect(workflowStopOf(workflow)).toEqual({ limit: "org" });
    expect(workflow.blockReason).not.toBe("The review step failed.");
    expect(workflow.blockReason).toMatch(/monthly AI spending limit/u);
  });

  it("a review run that failed with no limit behind it is still 'The review step failed.'", async () => {
    const world = await seed({ workflow: running("REVIEW") });
    await recordReviewed(world.h.deps, await taskOf(world.h), runOf("REVIEW"), { status: "FAILED", error: "RUNTIME_UNAVAILABLE: the model proxy key could not be obtained" });
    const workflow = (await taskOf(world.h)).workflow!;
    expect({ reason: workflow.blockReason, stop: workflow.stop }).toEqual({ reason: "The review step failed.", stop: undefined });
  });
});

describe("Retry reviews pressed at a spent limit whose block names no limit (the beta task)", () => {
  const unfinished = () => blockedReview({ blockReason: "The review step failed." }, [report("CRITIC", "FAILED", []), report("SECURITY", "PASS", [])]);
  const spentCap = { roundCap: async () => ({ limitUsd: 10, spentUsd: 10 }) };

  it("records the task's limit stop, answers with Keep going, and the page then offers Keep going and no Retry reviews", async () => {
    const world = await seed({ workflow: WorkflowSnapshotSchema.parse(unfinished()) });
    const before = await taskOf(world.h);
    const offered = (await stateOffers(envOf(world, spentCap), before)).find((offer) => offer.id === "task.review")!;
    expect(offered, "offered while nothing says the limit is spent").toBeDefined();
    const result = await performRegistryAction(envOf(world, spentCap), ownerCaller(world), press("task.review", offered.binding)) as Extract<ActionResult, { status: "refused" }>;
    expect(result.status).toBe("refused");
    expect(result).toMatchObject({ code: "CONFIG_INVALID", reason: "over_limit", writes: "done" });
    const after = await taskOf(world.h);
    expect(workflowStopOf(after.workflow!)).toEqual({ limit: "keep_going", spentMicros: 10_000_000, limitMicros: 10_000_000 });
    expect(pausedAtLimit(after.workflow!)).toBe(true);
    expect((await stateOffers(envOf(world, spentCap), after)).map((offer) => offer.id)).not.toContain("task.review");
    // Pressing it again (a stale page) is the same answer and writes nothing more.
    const again = await performRegistryAction(envOf(world, spentCap), ownerCaller(world), press("task.review", offered.binding));
    expect(again.status).toBe("refused");
    expect((await taskOf(world.h)).workflow!.revision).toBe(after.workflow!.revision);
  });

  it("the refusal tells the owner to use Keep going, never to start a new task", async () => {
    const world = await seed({ workflow: WorkflowSnapshotSchema.parse(unfinished()) });
    const task = await taskOf(world.h);
    const body = { requestId: randomUUID(), instructions: "Run the reviews again.", expectedRevision: task.workflow!.revision, candidateDigest: task.workflow!.candidate!.digest };
    await expect(reviewTaskOnRequest(world.h.deps, spentCap, world.h.owner, TASK_ID, body)).rejects.toThrow(/Choose Keep going/u);
    expect(pausedAtLimit((await taskOf(world.h)).workflow!)).toBe(true);
  });

  it("a task with room under its limit is retried as before, and nothing is recorded", async () => {
    const world = await seed({ workflow: WorkflowSnapshotSchema.parse(unfinished()) });
    const roomy = { roundCap: async () => ({ limitUsd: 10, spentUsd: 4 }) };
    const offered = (await stateOffers(envOf(world, roomy), await taskOf(world.h))).find((offer) => offer.id === "task.review")!;
    const result = await performRegistryAction(envOf(world, roomy), ownerCaller(world), press("task.review", offered.binding));
    expect(result.status).toBe("started");
    expect((await taskOf(world.h)).workflow!.stop).toBeUndefined();
  });
});

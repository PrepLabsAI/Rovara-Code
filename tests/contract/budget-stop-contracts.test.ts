// W-STOP (b): the typed stop on an operation's result. `stop.limit` is a string union (BUDGET_LIMIT_KINDS plus `other`) that the limits table (LIMITS-1) can extend; it is read tolerantly (a value this release does not know reads
// as `other`, never as a failure), and its words come from the one table (`budgetExhaustedWords`).
import { describe, expect, it } from "vitest";
import { BUDGET_EXHAUSTED_FAILURE_MESSAGE, BUDGET_LIMIT_KINDS, STOP_LIMITS, WorkflowSnapshotSchema, blockWorkflow, budgetExhaustedWords, createWorkflowSnapshot, readStop, stopLimitOfScope, stopSentence, stopWords, workflowStopOf } from "../../packages/contracts/src/index.js";
import { workflowWriteOps } from "../../packages/broker/src/core/task-flow/flow-guard.js";
import { ModelBudgetExhaustedError } from "../../packages/model-runtime/src/budget.js";

describe("the typed stop", () => {
  it("is every limit that has words, and `other` for the one that has none", () => {
    expect([...STOP_LIMITS]).toEqual([...BUDGET_LIMIT_KINDS, "other"]);
    for (const limit of BUDGET_LIMIT_KINDS) expect(stopWords({ limit })).toBe(budgetExhaustedWords(limit));
    expect(stopWords({ limit: "other" })).toBe(BUDGET_EXHAUSTED_FAILURE_MESSAGE);
  });

  it("reads a worker's stop tolerantly: a limit it does not know is `other`, and anything that is not a stop is none", () => {
    expect(readStop({ limit: "org" })).toEqual({ limit: "org" });
    expect(readStop({ limit: "company_day", extra: 1 })).toEqual({ limit: "company_day" });
    expect(readStop({ limit: "from-the-future" })).toEqual({ limit: "other" });
    for (const value of [undefined, null, "org", 7, {}, { limit: 3 }, []]) expect(readStop(value)).toBeUndefined();
  });

  it("names the stop of a run-side scope: the limits a customer sets keep their name, any other scope is `other`", () => {
    for (const scope of ["org", "member", "task", "project", "upkeep"]) expect(stopLimitOfScope(scope)).toBe(scope);
    for (const scope of ["agent", "chain", "test", "reviewer", "stage", "other", "", undefined, "constructor"]) expect(stopLimitOfScope(scope)).toBe("other");
  });

  it("rides on the error a spent budget makes, so a wrapper that keeps the error keeps the stop", () => {
    expect(new ModelBudgetExhaustedError("org").stop).toEqual({ limit: "org" });
    expect(new ModelBudgetExhaustedError("agent").stop).toEqual({ limit: "other" });
  });
});

describe("the stop a blocked workflow carries", () => {
  const at = "2026-11-29T12:00:00.000Z";
  const running = WorkflowSnapshotSchema.parse({ ...createWorkflowSnapshot({ taskId: "8b579b4b-eaa7-4bf2-87bc-6da86b97c9e6", ownerId: "a".repeat(64), now: at }), state: "RUNNING" });

  it("is written with the block it belongs to, beside the unchanged words, and any other block drops it", () => {
    const blocked = blockWorkflow(running, budgetExhaustedWords("project_task"), at, { stop: { limit: "project_task" } });
    expect(blocked).toMatchObject({ state: "BLOCKED", blockReason: budgetExhaustedWords("project_task"), stop: { limit: "project_task" } });
    expect(workflowStopOf(blocked)).toEqual({ limit: "project_task" });
    const again = blockWorkflow({ ...blocked, state: "RUNNING" }, "The checks stopped.", at);
    expect(again).not.toHaveProperty("stop");
  });

  it("is shown only while the step is blocked with that stop's own words (a stale one is never shown), and an unknown limit reads as `other`", () => {
    const stopped = { state: "BLOCKED", blockReason: budgetExhaustedWords("task"), stop: { limit: "task" } };
    expect(workflowStopOf(stopped)).toEqual({ limit: "task" });
    expect(workflowStopOf({ ...stopped, state: "READY" })).toBeUndefined();
    expect(workflowStopOf({ ...stopped, blockReason: "The checks stopped." })).toBeUndefined();
    expect(workflowStopOf({ state: "BLOCKED", blockReason: BUDGET_EXHAUSTED_FAILURE_MESSAGE, stop: { limit: "from-the-future" } })).toEqual({ limit: "other" });
    expect(workflowStopOf({ state: "BLOCKED", blockReason: budgetExhaustedWords("task") })).toBeUndefined();
  });

  it("the broker's write drops a stop once the workflow has moved on, and keeps it for the block that made it", () => {
    const blocked = blockWorkflow(running, budgetExhaustedWords("project_task"), at, { stop: { limit: "project_task" } });
    const kept = workflowWriteOps({ ...running }, blocked);
    expect(kept.ops).toContainEqual(expect.objectContaining({ op: "set", path: ["workflow", "stop"] }));
    const moved = { ...blocked, revision: blocked.revision + 1, state: "RUNNING" as const };
    const moveOps = workflowWriteOps(blocked, moved).ops;
    expect(moveOps).toContainEqual(expect.objectContaining({ op: "remove", path: ["workflow", "stop"] }));
    const unrelated = { ...blocked, revision: blocked.revision + 1, blockReason: "The checks stopped." };
    expect(workflowWriteOps(blocked, unrelated as never).ops).toContainEqual(expect.objectContaining({ op: "remove", path: ["workflow", "stop"] }));
  });
});

describe("a stop's words as the sentence after \"Rovara stopped this run.\"", () => {
  it("drops a leading \"Stopped:\" so it is not said twice, keeps a capital, and leaves other words as they are", () => {
    expect(stopSentence("Stopped: this task reached its own spending limit.")).toBe("This task reached its own spending limit.");
    expect(stopSentence("This task has reached its project's per-task spending limit.")).toBe("This task has reached its project's per-task spending limit.");
    for (const limit of [...BUDGET_LIMIT_KINDS, "other"]) expect(stopSentence(budgetExhaustedWords(limit))).not.toMatch(/^stopped:/iu);
  });
});

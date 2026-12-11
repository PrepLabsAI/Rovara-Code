// Matrix v0 (scripts/matrix/normalize.ts): a task read becomes the one Snapshot the scorer reads, from Code's current wire and from the one-plan TaskView.
import { describe, expect, it } from "vitest";
import { listRowOf, snapshotOf, surfaceOf, taskOf } from "../../scripts/matrix/normalize.js";

describe("snapshotOf on the current task read", () => {
  it("reads a building task as Working with no stop", () => {
    const snapshot = snapshotOf({ status: "RUNNING", statusView: { state: "building" }, spent: { usd: 0.4 } });
    expect(snapshot).toMatchObject({ word: "working", stopped: false, claimsDone: false, spentUsd: 0.4, line: "Building" });
  });

  it("reads a blocked task (Needs you with a block) as a stop, with its reason and its next step", () => {
    const snapshot = snapshotOf({ statusView: { state: "needs_you", reason: "the checks did not pass", next: "Retry the step" }, blocked: { reason: "x" } });
    expect(snapshot).toMatchObject({ word: "stopped", stopped: true, hasReason: true, hasAction: true });
  });

  it("reads a stop with no reason and no action as both missing (the 12-05 'Blocked / Needs a person' shape)", () => {
    const snapshot = snapshotOf({ statusView: { state: "failed" } });
    expect(snapshot).toMatchObject({ stopped: true, hasReason: false, hasAction: false });
  });

  it("counts a page action flag as an action", () => {
    expect(snapshotOf({ statusView: { state: "failed", reason: "r" }, pageActions: { checksRetry: { canRetry: true } } }).hasAction).toBe(true);
    expect(snapshotOf({ statusView: { state: "failed", reason: "r" }, pageActions: { checksRetry: { canRetry: false } } }).hasAction).toBe(false);
  });

  it("reads finished_run as Done: Rovara claims the task is finished", () => {
    expect(snapshotOf({ statusView: { state: "finished_run" } })).toMatchObject({ word: "done", claimsDone: true });
  });

  it("treats a planned gate (needs_you, paused_budget, ready_to_merge) as Needs you, not a stop", () => {
    for (const state of ["needs_you", "paused_budget", "ready_to_merge"]) expect(snapshotOf({ statusView: { state } })).toMatchObject({ word: "needs_you", stopped: false });
  });

  it("collects pull request urls, cost, limit, estimate, updated time and the task's own page", () => {
    const snapshot = snapshotOf({ statusView: { state: "ready_to_merge" }, pullRequests: [{ url: "https://github.com/o/r/pull/3" }], spent: { usd: 1.2 }, runEstimate: { highUsd: 2, runLimitUsd: 4 }, updatedAt: "2026-12-10T10:00:00.000Z", sessionUrl: "https://app.beta.example.test/s/ses_1" });
    expect(snapshot).toMatchObject({ pullRequestUrls: ["https://github.com/o/r/pull/3"], spentUsd: 1.2, limitUsd: 4, estimateHighUsd: 2, updatedAtMs: Date.parse("2026-12-10T10:00:00.000Z"), sessionUrl: "https://app.beta.example.test/s/ses_1" });
  });

  it("reads the proof a task claims from its testing result, then from its proof table", () => {
    expect(snapshotOf({ testing: { result: "verified" } }).proof).toBe("proven");
    expect(snapshotOf({ testing: { result: "partially_verified" } }).proof).toBe("partly_proven");
    expect(snapshotOf({ testing: { result: "code_failed" } }).proof).toBe("not_proven");
    expect(snapshotOf({ proofTable: { rows: [{ result: "proven" }, { result: "passed" }] } }).proof).toBe("proven");
    expect(snapshotOf({ proofTable: { rows: [{ result: "proven" }, { result: "not_tested" }] } }).proof).toBe("partly_proven");
    expect(snapshotOf({ proofTable: { rows: [{ result: "failed" }] } }).proof).toBe("not_proven");
    expect(snapshotOf({}).proof).toBe("none");
  });
});

describe("snapshotOf on the one-plan TaskView", () => {
  it("reads the six words, the stop code, the action, the proof level, the cost and the pull requests", () => {
    const snapshot = snapshotOf({
      status: "stopped", headline: "Stopped: a secret is missing", stop: { code: "SECRET_MISSING", cause: "needs API_KEY", action: { id: "add_secret", label: "Add secret", allowed: true } },
      proof: { level: "could_not_run" }, cost: { spentUsd: 0.5, limitUsd: 2, estimate: { lowUsd: 0.2, highUsd: 0.9 } }, prs: [{ url: "https://github.com/o/r/pull/9" }], dropped: 0,
    });
    expect(snapshot).toMatchObject({ word: "stopped", stopped: true, stopCode: "SECRET_MISSING", hasReason: true, hasAction: true, proof: "not_proven", spentUsd: 0.5, limitUsd: 2, pullRequestUrls: ["https://github.com/o/r/pull/9"], dropped: 0, line: "Stopped: a secret is missing" });
  });

  it("reads a Done task and a Working task", () => {
    expect(snapshotOf({ status: "done" })).toMatchObject({ word: "done", claimsDone: true });
    expect(snapshotOf({ status: "working" })).toMatchObject({ word: "working", stopped: false });
  });
});

describe("surfaces", () => {
  it("finds a task's row in a list answer by taskId or id, and compares word, line and pull request count", () => {
    const task = { statusView: { state: "building" }, pullRequests: [] };
    const list = { tasks: [{ taskId: "a", statusView: { state: "planning" } }, { id: "b", statusView: { state: "building" }, pullRequests: [] }] };
    expect(listRowOf(list, "b")).toEqual(list.tasks[1]);
    expect(listRowOf(list, "zzz")).toBeUndefined();
    expect(surfaceOf("task", task)).toEqual({ name: "task", word: "working", line: "Building", pullRequestCount: 0 });
    expect(surfaceOf("list", list.tasks[0])).toEqual({ name: "list", word: "working", line: "Planning" });
  });

  it("opens the task member of an answer, or the answer itself", () => {
    expect(taskOf({ task: { a: 1 } })).toEqual({ a: 1 });
    expect(taskOf({ a: 1 })).toEqual({ a: 1 });
  });
});

describe("the action a stop offers, and the model of each step", () => {
  const stop = (action: unknown) => ({ status: "stopped", stop: { code: "CHECKS_COULD_NOT_RUN", cause: "x", action } });

  it("reads the id of a stop's action only when a reader can press it", () => {
    expect(snapshotOf(stop({ id: "step.retry", label: "Retry", allowed: true }))).toMatchObject({ hasAction: true, actionId: "step.retry" });
    expect(snapshotOf(stop({ id: "step.retry", allowed: false })).actionId).toBeUndefined();
    expect(snapshotOf(stop({ id: "open.docs", href: "https://example.test/docs" })).actionId).toBeUndefined();
    expect(snapshotOf(stop({ id: "has space" })).actionId).toBeUndefined();
    expect(snapshotOf({ status: "needs_you", action: { id: "plan.approve", label: "Approve" } }).actionId).toBe("plan.approve");
  });

  it("reads the model of each step from a record, a list or the steps, and drops anything that is not a plain step and model name", () => {
    expect(snapshotOf({ status: "working", models: { plan: "model-a", build: "model-b" } }).models).toEqual([{ step: "plan", model: "model-a" }, { step: "build", model: "model-b" }]);
    expect(snapshotOf({ status: "working", models: [{ step: "plan", model: "model-a" }] }).models).toEqual([{ step: "plan", model: "model-a" }]);
    expect(snapshotOf({ status: "working", steps: [{ name: "review", model: "model-c" }, { name: "bad step!", model: "model-d" }, { name: "x", model: "has a sentence in it" }] }).models).toEqual([{ step: "review", model: "model-c" }]);
    expect(snapshotOf({ status: "working" }).models).toBeUndefined();
  });
});

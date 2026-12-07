// A Quick plan card says the figure the task started with (one source for the start box and the plan card), and the limit follows it; a plan that has to be priced afresh says "updated after planning". A Full plan is priced from its own size instead (plan-pricing-from-plan.test.ts): its Start covers planning alone.
import { describe, expect, it } from "vitest";
import { RunEstimateSchema, type PreviewV2 } from "@agentx/contracts";
import { developerTaskView } from "../../packages/broker/src/core-host/app/task-view.js";
import { taskViewOf } from "../../packages/broker/src/core/task-flow/reads.js";
import { blockedReview, seed, taskOf as actionTaskOf } from "../support/task-actions-world.js";
import { finish, nextJob, plannedStructured, taskOf, world, BASE } from "../support/design-review-flow-world.js";
import { planDocument } from "../support/plan-documents.js";
import { sonnetStages } from "../support/estimate-stages.js";
import { runEstimateFromStart, runEstimateOf, limitAfterApproval } from "../../packages/broker/src/core/cost/estimate.js";
import { cardOfItem, type DecisionItem } from "../../packages/broker/src/core/decisions/project.js";
import { costLine } from "../../packages/broker/src/developer/plan-one-screen.js";

const av = <T>(value: T) => ({ state: "available" as const, value });
const basis = (kind: "default" | "history", samples: number) => ({ kind, samples });
const option = (path: "QUICK" | "FULL", low: number, high: number, kind: "default" | "history" = "default", samples = 0) => ({ path, scope: "whole_task", range: av({ lowMicros: low, highMicros: high }), basis: basis(kind, samples) });
const comparison = (selectedPath: "QUICK" | "FULL") => ({
  quoteVersion: 2, kind: "comparison", currency: "USD", selectedPath,
  options: [option("QUICK", 4_000_000, 9_860_000, "history", 7), option("FULL", 1_000_000, 3_000_000)],
}) as unknown as PreviewV2 & { selectedPath: "QUICK" | "FULL" };

describe("the plan's estimate from the quote the task started with", () => {
  it("is the start figure for the path the task started on, and the limit is the ceiling or twice the up-to figure when that is higher", () => {
    const estimate = runEstimateFromStart(comparison("QUICK"), "QUICK")!;
    expect(estimate).toEqual({ lowUsd: 4, highUsd: 9.86, runLimitUsd: 19.72, stopAtUsd: 19.72, basis: "history", samples: 7 });
    expect(estimate.runLimitUsd).toBe(limitAfterApproval({ highUsd: 9.86 }, undefined)!.usd);
    expect(estimate.updatedAfterPlanning).toBeUndefined();
  });

  it("never exceeds the task's maximum, and a small estimate leaves the limit at the ceiling the task has", () => {
    expect(runEstimateFromStart(comparison("QUICK"), "QUICK", { maximumUsd: 12 })!.runLimitUsd).toBe(12);
    expect(runEstimateFromStart(comparison("QUICK"), "QUICK", { currentLimitUsd: 25 })!.runLimitUsd).toBe(25);
  });

  it("is nothing when no quote was kept, the plan's path is not the one it started on, or the path has no range", () => {
    expect(runEstimateFromStart(undefined, "QUICK")).toBeUndefined();
    expect(runEstimateFromStart(comparison("FULL"), "QUICK")).toBeUndefined();
    const unreadable = { ...comparison("QUICK"), options: [{ ...option("QUICK", 1, 2), range: { state: "unavailable", reason: "not_measured" } }, option("FULL", 1, 2)] } as unknown as PreviewV2 & { selectedPath: "QUICK" | "FULL" };
    expect(runEstimateFromStart(unreadable, "QUICK")).toBeUndefined();
  });

  it("is never the start figure for a Full path: that quote prices planning alone, and the plan is priced from its own size", () => {
    expect(runEstimateFromStart(comparison("FULL"), "FULL")).toBeUndefined();
  });
});

describe("the words of an estimate that was updated after planning", () => {
  const plan = (cost: { lowUsd: number; highUsd: number; updatedAfterPlanning?: true }): DecisionItem => ({
    kind: "approve_plan", subjectId: "t1", project: "p", title: "Health route", createdAt: "2026-11-06T10:00:00.000Z", contentVersion: "v1", openPath: "/app/projects/p", path: "full",
    files: ["README.md"], claims: 1, untestedClaims: 0, revealMoney: true, cost,
  });

  it("the card names the start figure plainly and an updated one as updated", () => {
    expect(cardOfItem(plan({ lowUsd: 4, highUsd: 9.86 }))!.card.next.text).toContain("usually about $4.00, up to $9.86");
    expect(cardOfItem(plan({ lowUsd: 4, highUsd: 9.86 }))!.card.next.text).not.toContain("updated after planning");
    expect(cardOfItem(plan({ lowUsd: 4, highUsd: 9.96, updatedAfterPlanning: true }))!.card.next.text).toContain("updated after planning: usually about $4.00, up to $9.96");
  });

  it("the plan page says the same", () => {
    const base = runEstimateOf({ typicalMicros: 4_000_000, upToMicros: 9_960_000, modelPriced: true, basis: { kind: "default", samples: 0 }, path: "FULL", stages: [] });
    expect(costLine(base)).toBe("usually about $4.00, up to $9.96");
    expect(costLine({ ...base, updatedAfterPlanning: true })).toBe("updated after planning: usually about $4.00, up to $9.96");
  });
});

describe("a start figure priced at a model or price table that no longer holds", () => {
  const stage = (name: string, modelId: string, hash: string | undefined) => ({
    stage: name, included: true, model: av({ provider: "anthropic", modelId }),
    price: hash === undefined ? { state: "unavailable" as const, reason: "missing_price" as const } : av({ authority: "gateway" as const, version: "v1", hash, fetchedAt: "2026-12-03T00:00:00.000Z" }),
  });
  const priced = (stages: ReturnType<typeof stage>[]) => {
    const base = comparison("QUICK");
    return { ...base, options: [{ ...base.options[0], stages }, base.options[1]] } as unknown as PreviewV2 & { selectedPath: "QUICK" | "FULL" };
  };
  const started = priced([stage("plan", "sonnet", "a".repeat(64)), stage("build", "sonnet", "a".repeat(64))]);

  it("stands while every included stage runs on the same model at the same price table", () => {
    expect(runEstimateFromStart(started, "QUICK", undefined, [stage("plan", "sonnet", "a".repeat(64)), stage("build", "sonnet", "a".repeat(64))])?.highUsd).toBe(9.86);
  });

  it("is nothing when a stage's price table or model changed since Start: the plan is priced afresh, so the limit is not frozen from old rates", () => {
    expect(runEstimateFromStart(started, "QUICK", undefined, [stage("plan", "sonnet", "a".repeat(64)), stage("build", "sonnet", "b".repeat(64))])).toBeUndefined();
    expect(runEstimateFromStart(started, "QUICK", undefined, [stage("plan", "sonnet", "a".repeat(64)), stage("build", "opus", "a".repeat(64))])).toBeUndefined();
  });

  it("stands when today's rate read failed (the start figure was priced at real rates), and a quote with no stages cannot be compared", () => {
    expect(runEstimateFromStart(started, "QUICK", undefined, [stage("plan", "sonnet", undefined), stage("build", "sonnet", undefined)])?.highUsd).toBe(9.86);
    expect(runEstimateFromStart(comparison("QUICK"), "QUICK", undefined, [stage("plan", "sonnet", "a".repeat(64))])).toBeUndefined();
  });
});

describe("the plan in a running task", () => {
  const plan = async (after: (w: Awaited<ReturnType<typeof world>>) => void) => {
    const w = await world({ mode: "never", quote: true });
    const prepare = await nextJob(w);
    await finish(w, prepare.operation, { kind: "prepared", base: [{ repositoryId: "demo", baseCommitSha: BASE }] });
    const understand = await nextJob(w);
    await finish(w, understand.operation, { kind: "understood", assessment: { kind: "ready", path: "QUICK", restatement: "Add refunds.", assumptions: [], design: { needed: true, reasons: ["money"], note: "Money" } } });
    after(w);
    const planning = await nextJob(w);
    await finish(w, planning.operation, plannedStructured(w, planning.operation, planDocument({ claims: [{ id: "1", text: "x" }] }), 1));
    return (await taskOf(w)) as unknown as { runEstimate: { lowUsd: number; highUsd: number; updatedAfterPlanning?: true }; startComparison: { options: Array<{ path: string; range: { value: { highMicros: number } } }> } };
  };

  it("a stage moved to a dearer model after Start: the plan is priced afresh at today's model and says it was updated", async () => {
    const stored = await plan((w) => { w.h.deps.estimateContext = async () => ({ stages: sonnetStages("claude-opus-4-6", { input: 15_000_000, output: 75_000_000, cacheRead: 1_500_000, cacheWrite: 18_750_000 }) }); });
    const startHigh = stored.startComparison.options.find((option) => option.path === "QUICK")!.range.value.highMicros / 1e6;
    expect(stored.runEstimate.highUsd).toBeGreaterThan(startHigh);
    expect(stored.runEstimate.updatedAfterPlanning).toBe(true);
  });

  it("today's pricing unreadable: the start figure stands", async () => {
    const stored = await plan((w) => { w.h.deps.estimateContext = async () => { throw new Error("down"); }; });
    expect(stored.runEstimate.highUsd).toBe(stored.startComparison.options.find((option) => option.path === "QUICK")!.range.value.highMicros / 1e6);
    expect(stored.runEstimate.updatedAfterPlanning).toBeUndefined();
  });
});

describe("the task as a CLI or tool reads it", () => {
  it("never carries updatedAfterPlanning: a client from before the field reads runEstimate as a strict object", async () => {
    const { h } = await seed({ workflow: blockedReview({ stage: "PLAN", state: "RUNNING", blockReason: undefined }) });
    const task = { ...(await actionTaskOf(h)), runEstimate: { lowUsd: 1, highUsd: 2, runLimitUsd: 4, stopAtUsd: 4, basis: "default" as const, samples: 0, updatedAfterPlanning: true as const } };
    const out = await developerTaskView(task, await taskViewOf(h.deps, task), { get: async () => undefined } as never, undefined, undefined, true);
    expect(out["runEstimate"]).toEqual({ lowUsd: 1, highUsd: 2, runLimitUsd: 4, stopAtUsd: 4, basis: "default", samples: 0 });
    expect(RunEstimateSchema.omit({ updatedAfterPlanning: true }).safeParse(out["runEstimate"]).success).toBe(true);
  });
});

// The plan card says the figure the task started with (one source for the start box and the plan card), and the limit follows it; a plan that has to be priced afresh says "updated after planning".
import { describe, expect, it } from "vitest";
import type { PreviewV2 } from "@agentx/contracts";
import { runEstimateFromStart, runEstimateOf, frozenTaskLimit } from "../../packages/broker/src/core/cost/estimate.js";
import { cardOfItem, type DecisionItem } from "../../packages/broker/src/core/decisions/project.js";
import { costLine } from "../../packages/broker/src/developer/plan-one-screen.js";

const av = <T>(value: T) => ({ state: "available" as const, value });
const basis = (kind: "default" | "history", samples: number) => ({ kind, samples });
const option = (path: "QUICK" | "FULL", low: number, high: number, kind: "default" | "history" = "default", samples = 0) => ({ path, scope: "whole_task", range: av({ lowMicros: low, highMicros: high }), basis: basis(kind, samples) });
const comparison = (selectedPath: "QUICK" | "FULL") => ({
  quoteVersion: 2, kind: "comparison", currency: "USD", selectedPath,
  options: [option("QUICK", 1_000_000, 3_000_000), option("FULL", 4_000_000, 9_860_000, "history", 7)],
}) as unknown as PreviewV2 & { selectedPath: "QUICK" | "FULL" };

describe("the plan's estimate from the quote the task started with", () => {
  it("is the start figure for the path the task started on, and the limit follows it (twice the up-to figure)", () => {
    const estimate = runEstimateFromStart(comparison("FULL"), "FULL")!;
    expect(estimate).toEqual({ lowUsd: 4, highUsd: 9.86, runLimitUsd: 19.72, stopAtUsd: 19.72, basis: "history", samples: 7 });
    expect(estimate.runLimitUsd).toBe(frozenTaskLimit({ highUsd: 9.86 }, undefined)!.usd);
    expect(estimate.updatedAfterPlanning).toBeUndefined();
  });

  it("never exceeds the task's maximum", () => {
    expect(runEstimateFromStart(comparison("FULL"), "FULL", 12)!.runLimitUsd).toBe(12);
  });

  it("is nothing when no quote was kept, the plan's path is not the one it started on, or the path has no range", () => {
    expect(runEstimateFromStart(undefined, "FULL")).toBeUndefined();
    expect(runEstimateFromStart(comparison("QUICK"), "FULL")).toBeUndefined();
    const unreadable = { ...comparison("FULL"), options: [option("QUICK", 1, 2), { ...option("FULL", 1, 2), range: { state: "unavailable", reason: "not_measured" } }] } as unknown as PreviewV2 & { selectedPath: "QUICK" | "FULL" };
    expect(runEstimateFromStart(unreadable, "FULL")).toBeUndefined();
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

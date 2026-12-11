// PRICING-REVIEW-1202 PR2: the shared money words (an estimate, what a task spent against its limit) and a stop's figures. Words only: no figure here is computed or enforced.
import { describe, expect, it } from "vitest";
import { budgetExhaustedWords, estimateWords, readStop, spendWarningReached, spentOfLimitWords, stopWords, withFigureWords, workflowStopOf } from "@agentx/contracts";

describe("the shared money words", () => {
  it("says an estimate as one phrase, two places, the same everywhere", () => {
    expect(estimateWords(0.5, 2)).toBe("usually about $0.50, up to $2.00");
    expect(estimateWords(3, 3)).toBe("about $3.00");
    // Typical to the nearest cent, up to rounded UP: the words never promise less than the estimate; a card that knows only its up-to figure says that one.
    expect(estimateWords(1.204, 2.801)).toBe("usually about $1.20, up to $2.81");
    expect(estimateWords(undefined, 2.5)).toBe("about $2.50");
    expect(estimateWords(5, 3)).toBe("about $3.00");
  });

  it("says spent against a limit, both rounded up to the cent, and nothing for a figure that is not a whole micro-dollar count", () => {
    expect(spentOfLimitWords(4_980_000, 5_000_000)).toBe("about $4.98 spent of $5.00");
    expect(spentOfLimitWords(4_980_001, 5_000_000)).toBe("about $4.98 spent of $5.00");
    // Never rounded UP: $0.0228 against a $0.01 limit is about $0.02, not $0.03.
    expect(spentOfLimitWords(22_765, 10_000)).toBe("about $0.02 spent of $0.01");
    expect(spentOfLimitWords(0, 10_000)).toBe("about $0.00 spent of $0.01");
    expect(spentOfLimitWords(4_985_000, 5_000_000)).toBe("about $4.99 spent of $5.00");
    expect(spentOfLimitWords(undefined, 5_000_000)).toBeUndefined();
    expect(spentOfLimitWords(-1, 5)).toBeUndefined();
    expect(spentOfLimitWords(1.5, 5)).toBeUndefined();
    expect(spentOfLimitWords("4", 5)).toBeUndefined();
  });

  it("puts the figures after the first sentence, or at the end of a one-sentence line", () => {
    expect(withFigureWords("Stopped: it stopped. Raise it.", "$1.00 spent of $2.00")).toBe("Stopped: it stopped ($1.00 spent of $2.00). Raise it.");
    expect(withFigureWords("It stopped.", "$1.00 spent of $2.00")).toBe("It stopped ($1.00 spent of $2.00).");
    expect(withFigureWords("It stopped.", undefined)).toBe("It stopped.");
  });
});

describe("a stop's figures", () => {
  const figures = { spentMicros: 4_980_000, limitMicros: 5_000_000 };

  it("are kept only for the task's own limits and only as a pair", () => {
    expect(readStop({ limit: "task", ...figures })).toEqual({ limit: "task", ...figures });
    expect(readStop({ limit: "project_task", ...figures })).toEqual({ limit: "project_task", ...figures });
    for (const limit of ["org", "member", "project", "company_day", "upkeep", "other"]) expect(readStop({ limit, ...figures })).toEqual({ limit });
    expect(readStop({ limit: "task", spentMicros: 1 })).toEqual({ limit: "task" });
    expect(readStop({ limit: "task", spentMicros: -1, limitMicros: 5 })).toEqual({ limit: "task" });
  });

  it("are in the words of the task's own limits, and the other limits' words are what they were", () => {
    expect(stopWords({ limit: "task", ...figures })).toBe("Stopped: this task reached its own spending limit (about $4.98 spent of $5.00). Close it, or start a new task.");
    expect(stopWords({ limit: "keep_going", ...figures })).toBe("Stopped: this task reached its spending limit (about $4.98 spent of $5.00). Open the decision \"Keep going?\" to add more, or close the task.");
    expect(stopWords({ limit: "task" })).toBe(budgetExhaustedWords("task"));
    expect(stopWords({ limit: "company_day", ...figures })).toBe(budgetExhaustedWords("company_day"));
  });

  it("a stop that went over keeps its own over-limit words", () => {
    expect(stopWords({ limit: "task", overMicros: 40_000, ...figures })).toContain("went $0.04 over its limit");
  });

  it("a blocked step shows its stop only with the very words (figures included) it was blocked with", () => {
    const stop = { limit: "task", ...figures };
    const state = "BLOCKED";
    expect(workflowStopOf({ state, blockReason: stopWords({ limit: "task", ...figures }), stop })).toEqual(stop);
    expect(workflowStopOf({ state, blockReason: budgetExhaustedWords("task"), stop })).toBeUndefined();
  });
});

describe("spend warning shares (D7: 75% and 90% of a task's own limit)", () => {
  it("names the highest share reached, exactly at the boundary, and none below the first, at the limit or on unreadable figures", () => {
    expect(spendWarningReached(0, 1_000_000)).toBeUndefined();
    expect(spendWarningReached(749_999, 1_000_000)).toBeUndefined();
    expect(spendWarningReached(750_000, 1_000_000)).toBe(75);
    expect(spendWarningReached(899_999, 1_000_000)).toBe(75);
    expect(spendWarningReached(900_000, 1_000_000)).toBe(90);
    expect(spendWarningReached(999_999, 1_000_000)).toBe(90);
    // At or past the limit is the hard stop's, never a warning.
    expect(spendWarningReached(1_000_000, 1_000_000)).toBeUndefined();
    expect(spendWarningReached(2_000_000, 1_000_000)).toBeUndefined();
    expect(spendWarningReached(1, 0)).toBeUndefined();
    expect(spendWarningReached(Number.NaN, 1_000_000)).toBeUndefined();
    expect(spendWarningReached("750000", 1_000_000)).toBeUndefined();
    expect(spendWarningReached(-1, 1_000_000)).toBeUndefined();
  });
});

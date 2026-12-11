// The Wilson score interval kept in packages/contracts/src/eval-stats.ts for comparing eval arms (the standing-eval plan names it). Known textbook values at 95%.
import { describe, expect, it } from "vitest";
import { wilsonInterval } from "@agentx/contracts";

describe("Wilson interval (known values)", () => {
  it("matches the textbook numbers at 95%", () => {
    const close = (got: { low: number; high: number }, low: number, high: number): void => { expect(got.low).toBeCloseTo(low, 3); expect(got.high).toBeCloseTo(high, 3); };
    close(wilsonInterval(8, 10), 0.4902, 0.9433);
    close(wilsonInterval(0, 10), 0, 0.2775);
    close(wilsonInterval(10, 10), 0.7225, 1);
    close(wilsonInterval(5, 10), 0.2366, 0.7634);
    close(wilsonInterval(50, 100), 0.4038, 0.5962);
    expect(wilsonInterval(0, 0)).toEqual({ low: 0, high: 1 });
  });
});

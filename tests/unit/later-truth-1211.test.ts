// LATER lane 1 (stops and reviews tell the truth): the plan dry run's progress line carries counts, a review that lost its usage record keeps its first reason and says so, and the stop codes nothing raises are gone.
import { describe, expect, it } from "vitest";
import { PLAN_DRY_RUN_SCHEMA_VERSION, STOP_CODES, STOP_CODES_WITHOUT_PRODUCER, STOP_TABLE, reviewStopOf, stopOf, type PlanDryRunReport } from "@agentx/contracts";
import { planDryRunWords } from "../../packages/worker/src/plan-dry-run.js";

const SHA = "a".repeat(64);
const complete = (...classes: Array<"passed" | "failed" | "broken" | "not-run" | "not-checked">): PlanDryRunReport => ({
  schemaVersion: PLAN_DRY_RUN_SCHEMA_VERSION, status: "COMPLETE", planSha256: SHA, totalMs: 10, checks: classes.map((entry) => ({ commandSha256: SHA, class: entry, durationMs: 1 })),
});

describe("the plan dry run's progress line says how many checks were tried and how many could not run", () => {
  it("counts the tried checks and the ones that could not run", () => {
    expect(planDryRunWords(complete("passed", "failed", "broken", "not-run", "not-checked"))).toBe("Rovara tried 4 of the proposed checks on the code as the task started; 2 could not run.");
    expect(planDryRunWords(complete("passed", "passed"))).toBe("Rovara tried 2 of the proposed checks on the code as the task started.");
  });
  it("does not claim a try when the checks could not be tried at all", () => {
    expect(planDryRunWords({ schemaVersion: PLAN_DRY_RUN_SCHEMA_VERSION, status: "UNAVAILABLE", planSha256: SHA, reason: "sandbox-unavailable" })).toBe("Rovara could not try the proposed checks on the code as the task started.");
  });
});

describe("a review stop names the first reason and the lost usage record beside it", () => {
  it("keeps TIMEOUT as the reason and adds the usage note", () => {
    const stop = reviewStopOf([{ role: "CRITIC", status: "UNKNOWN", failureReason: "TIMEOUT", usageUnrecorded: true }])!;
    expect(stop.params).toMatchObject({ role: "CRITIC", reason: "TIMEOUT", usage: "unrecorded" });
    expect(stop.cause).toBe("The code review could not run: it ran out of time, and its usage could not be recorded.");
  });
  it("says nothing extra when the usage record is the only reason, or was not lost", () => {
    expect(reviewStopOf([{ role: "CRITIC", status: "UNKNOWN", failureReason: "USAGE_UNAVAILABLE", usageUnrecorded: true }])!.cause).toBe("The code review could not run: its usage could not be recorded.");
    expect(reviewStopOf([{ role: "CRITIC", status: "UNKNOWN", failureReason: "TIMEOUT" }])!.cause).toBe("The code review could not run: it ran out of time.");
  });
});

describe("the stop codes nothing raises are gone", () => {
  it("the four setup codes no code path produced are not in the list or the table", () => {
    for (const code of ["SERVICE_MISSING", "REPO_ACCESS_LOST", "NETWORK_BLOCKED", "PRIVATE_NETWORK_NEEDED"]) {
      expect(STOP_CODES as readonly string[]).not.toContain(code);
      expect(Object.keys(STOP_TABLE)).not.toContain(code);
    }
  });
  it("the three merge-time codes stay, and are the only ones named as having no producer", () => {
    expect([...STOP_CODES_WITHOUT_PRODUCER].sort()).toEqual(["BRANCH_PROTECTED", "CI_AWAITING_APPROVAL", "MERGE_CONFLICT"]);
    for (const code of STOP_CODES_WITHOUT_PRODUCER) expect(stopOf(code).cause.length).toBeGreaterThan(10);
  });
});

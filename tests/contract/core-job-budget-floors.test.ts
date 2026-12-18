// The notify-deliver pass carries work that starts only with a floor of time left (the task-end reconcile, the "waiting on you" index's reconcile and backfill). On beta the pass was 10 s (the 30 s function less the default
// 20 s exit margin), below both floors, so neither ever ran: the backfill never started and every decisions listing kept reading the old, slow way. This holds the numbers on the DEPLOYED function's timeout.
import { CORE_BROKER_TIMEOUT_SECONDS } from "@agentx/contracts";
import { describe, expect, it } from "vitest";
import { TASK_END_RECONCILE_MIN_MS } from "../../packages/broker/src/aws/task-end-reconcile.js";
import { CORE_JOBS, CORE_JOB_RUN_MS, JOB_EXIT_MARGIN_MS, scheduledJobBudgetMs } from "../../packages/broker/src/core-host/index.js";
import { TEST_REVIEW_PASS_MAX_MS } from "../../packages/broker/src/core/build-step/test-review-pass.js";
import { jobPeriodMs } from "../../packages/broker/src/core-host/jobs.js";
import { DECISIONS_RECONCILE_MAX_MS, DECISIONS_RECONCILE_MIN_MS, withDecisionsReconcile } from "../../packages/broker/src/core-host/decisions-reconcile.js";

const DEPLOYED_REMAINING_MS = CORE_BROKER_TIMEOUT_SECONDS * 1_000;
const budgetOf = (name: string): number => scheduledJobBudgetMs(CORE_JOBS.find((job) => job.name === name)!, 50_000, DEPLOYED_REMAINING_MS);

describe("the budget of the notify-deliver pass on the deployed function", () => {
  it("is at least each floor of the work that runs in it", () => {
    const budget = budgetOf("notify-deliver");
    expect(budget).toBeGreaterThanOrEqual(TASK_END_RECONCILE_MIN_MS);
    // The reconcile runs after the notices and the task-end reconcile, so the pass has room for the reconcile's floor on top of a quiet pass's own work (a second each is generous for an empty queue).
    expect(budget).toBeGreaterThanOrEqual(DECISIONS_RECONCILE_MIN_MS + 2_000);
    expect(DECISIONS_RECONCILE_MIN_MS).toBeLessThanOrEqual(DECISIONS_RECONCILE_MAX_MS);
  });

  it("would have been below the floors with the default exit margin (the bug)", () => {
    // The notices pass is sized for a 30 s run (`CORE_JOB_RUN_MS`, Batch TR), whatever the broker's own timeout.
    const old = Math.min(50_000, CORE_JOB_RUN_MS - JOB_EXIT_MARGIN_MS);
    expect(old).toBeLessThan(DECISIONS_RECONCILE_MIN_MS + 2_000 + TASK_END_RECONCILE_MIN_MS);
    expect(old).toBeLessThan(TASK_END_RECONCILE_MIN_MS + 1);
  });

  it("leaves the function its own time to end", () => {
    for (const job of CORE_JOBS) {
      if (job.trigger.kind === "schedule") expect(DEPLOYED_REMAINING_MS - budgetOf(job.name), job.name).toBeGreaterThanOrEqual(10_000);
    }
  });

  it("starts the decisions reconcile in a quiet pass of the deployed budget", async () => {
    const budgets: number[] = [];
    let clock = 0;
    const wrapped = withDecisionsReconcile(
      { "notify-deliver": { pass: async () => { clock += 1_500; return {}; } } },
      { reconcile: { pass: async ({ budgetMs }) => { budgets.push(budgetMs); return { persons: 1 }; } }, companyId: "org_x", now: () => clock, log: () => undefined },
    )["notify-deliver"]!;
    const report = await wrapped.pass({ budgetMs: budgetOf("notify-deliver") });
    expect(budgets).toEqual([DECISIONS_RECONCILE_MAX_MS]);
    expect(report).toHaveProperty("decisionsReconcile");
  });
});

// Batch TR (E2E-C r16c7): the test reviews pass alone has a long pass of its own; every other job's budget is what it was on the 30 s function.
describe("the deployed budgets after the broker's timeout was raised for the test reviews pass", () => {
  it("the test reviews pass is TEST_REVIEW_PASS_MAX_MS (50 s), ends inside its one-minute schedule, and leaves the function its exit margin", () => {
    const job = CORE_JOBS.find((entry) => entry.name === "test-reviews")!;
    expect(CORE_BROKER_TIMEOUT_SECONDS).toBe(60);
    expect(budgetOf("test-reviews")).toBe(TEST_REVIEW_PASS_MAX_MS);
    expect(TEST_REVIEW_PASS_MAX_MS).toBe(50_000);
    expect(budgetOf("test-reviews") + (job.exitMarginMs ?? JOB_EXIT_MARGIN_MS)).toBeLessThanOrEqual(jobPeriodMs(job.trigger));
    expect(DEPLOYED_REMAINING_MS - budgetOf("test-reviews")).toBeGreaterThanOrEqual(10_000);
  });

  it("every other scheduled job's budget is exactly what the 30 s function gave it", () => {
    const others = CORE_JOBS.filter((job) => job.trigger.kind === "schedule" && job.name !== "test-reviews");
    expect(others.length).toBeGreaterThan(10);
    for (const job of others) {
      expect(job.runMs, job.name).toBeUndefined();
      expect(budgetOf(job.name), job.name).toBe(Math.max(0, Math.min(50_000, 30_000 - (job.exitMarginMs ?? JOB_EXIT_MARGIN_MS))));
    }
    // The 20 s passes are still 20 s (merge tracking, tier checks, notices, get ready starts), the default-margin jobs still 10 s.
    expect(["merge-tracking", "tier-checks", "notify-deliver", "get-ready-starts"].map(budgetOf)).toEqual([20_000, 20_000, 20_000, 20_000]);
    expect(budgetOf("session-sweep")).toBe(10_000);
    // A cold start (less time left than the whole function) still caps every budget.
    for (const job of CORE_JOBS) expect(scheduledJobBudgetMs(job, 50_000, 25_000), job.name).toBeLessThanOrEqual(25_000 - (job.exitMarginMs ?? JOB_EXIT_MARGIN_MS));
  });
});

// The notify-deliver pass carries work that starts only with a floor of time left (the task-end reconcile, the "waiting on you" index's reconcile and backfill). On beta the pass was 10 s (the 30 s function less the default
// 20 s exit margin), below both floors, so neither ever ran: the backfill never started and every decisions listing kept reading the old, slow way. This holds the numbers on the DEPLOYED function's timeout.
import { CORE_BROKER_TIMEOUT_SECONDS } from "@agentx/contracts";
import { describe, expect, it } from "vitest";
import { TASK_END_RECONCILE_MIN_MS } from "../../packages/broker/src/aws/task-end-reconcile.js";
import { CORE_JOBS, JOB_EXIT_MARGIN_MS, scheduledJobBudgetMs } from "../../packages/broker/src/core-host/index.js";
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
    const old = Math.min(50_000, DEPLOYED_REMAINING_MS - JOB_EXIT_MARGIN_MS);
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

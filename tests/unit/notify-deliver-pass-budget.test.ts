// The notify-deliver pass (aws/notify-deliver-pass.ts) on a clock: the milestone sweep is bounded and the notices are given the time LEFT after it, never the time the pass began with. Before, the notices' deadline was computed
// before the sweep (up to 25 tasks, one after another, each a chat post of up to 10 s) and a notice started on it could end after the 30 s function did, and was sent again.
import { describe, expect, it } from "vitest";
import type { DocumentStore, OrgId } from "@agentx/contracts";
import type { CoreService } from "../../packages/broker/src/core-host/core-runtime.js";
import { DECISIONS_RECONCILE_MAX_MS, DECISIONS_RECONCILE_MIN_MS } from "../../packages/broker/src/core-host/decisions-reconcile.js";
import { MILESTONE_SWEEP_MAX_MS, MILESTONE_SWEEP_SEND_MS, NOTICES_RESERVED_MS, milestoneSweepStartMs } from "../../packages/broker/src/aws/milestone-home.js";
import { TASK_END_RECONCILE_MAX_MS } from "../../packages/broker/src/aws/task-end-reconcile.js";
import { withNotifyDeliverWork } from "../../packages/broker/src/aws/notify-deliver-pass.js";
import type { DocumentMilestones } from "../../packages/broker/src/core/milestones/milestones.js";

const ORG = "org_aaaaaaaaaaaaaaaaaaaa" as OrgId;
const DEPLOYED_PASS_MS = 20_000;

/** The pass over a clock: `sweepTasks` tasks due, each delivery taking `deliveryMs`; the sweep obeys `startWithinMs` as the real one does. */
function world(options: { sweepTasks: number; deliveryMs: number; noticesMs?: number; reconcile?: boolean }) {
  let clock = 1_000_000;
  const events: string[] = [];
  const seen = { startWithinMs: undefined as number | undefined, noticesBudgetMs: undefined as number | undefined, reconcileBudgetMs: undefined as number | undefined, started: 0 };
  const milestones = {
    deliverDue: async (sweep?: { startWithinMs?: number }) => {
      events.push("sweep");
      seen.startWithinMs = sweep?.startWithinMs;
      const began = clock;
      for (let task = 0; task < options.sweepTasks; task += 1) {
        if (sweep?.startWithinMs !== undefined && clock - began >= sweep.startWithinMs) break;
        seen.started += 1;
        clock += options.deliveryMs;
      }
      return { attempted: seen.started };
    },
  } as unknown as DocumentMilestones;
  const notices: CoreService = { pass: async ({ budgetMs }) => { events.push("notices"); seen.noticesBudgetMs = budgetMs; clock += options.noticesMs ?? 1_000; return { delivered: 1 }; } };
  const reconcile: CoreService = { pass: async ({ budgetMs }) => { events.push("reconcile"); seen.reconcileBudgetMs = budgetMs; return { persons: 0 }; } };
  const services = withNotifyDeliverWork({ "notify-deliver": notices }, {
    milestones, linear: false, store: {} as DocumentStore, audit: { record: async () => undefined }, flow: { deps: {} } as never, companyId: ORG, now: () => clock, log: () => undefined,
    reconcile: options.reconcile === false ? undefined : reconcile,
  });
  return { pass: (budgetMs: number) => services["notify-deliver"]!.pass({ budgetMs }), events, seen, now: () => clock, start: clock };
}

describe("the notify-deliver pass's budgets", () => {
  it("gives the notices the time LEFT after the sweep, not the time the pass began with", async () => {
    const w = world({ sweepTasks: 1, deliveryMs: 4_000 });
    await w.pass(DEPLOYED_PASS_MS);
    // The pass began with 20 s; the sweep took 4 s.
    expect(w.seen.noticesBudgetMs).toBe(DEPLOYED_PASS_MS - 4_000);
  });

  it("bounds the sweep: with 25 slow tasks due it starts none past its share, and the notices keep their reserved time even when the last delivery runs its longest", async () => {
    const w = world({ sweepTasks: 25, deliveryMs: MILESTONE_SWEEP_SEND_MS });
    await w.pass(DEPLOYED_PASS_MS);
    expect(w.seen.startWithinMs).toBe(milestoneSweepStartMs(DEPLOYED_PASS_MS));
    // A task starts at 0 s (and at 10 s: past the 5 s) so one only: the notices have the 10 s that is left, and never less than the reserve.
    expect(w.seen.started).toBe(1);
    expect(w.seen.noticesBudgetMs).toBe(DEPLOYED_PASS_MS - MILESTONE_SWEEP_SEND_MS);
    expect(w.seen.noticesBudgetMs!).toBeGreaterThanOrEqual(NOTICES_RESERVED_MS);
    // Fast tasks: more of them start, but none later than the sweep's own start window.
    const fast = world({ sweepTasks: 25, deliveryMs: 700 });
    await fast.pass(DEPLOYED_PASS_MS);
    expect(fast.seen.started).toBe(Math.ceil(milestoneSweepStartMs(DEPLOYED_PASS_MS) / 700));
    expect(fast.seen.noticesBudgetMs!).toBeGreaterThanOrEqual(NOTICES_RESERVED_MS + MILESTONE_SWEEP_SEND_MS - 700);
  });

  it("a deployed-size pass leaves the sweep a real window, and the worst case the notices their reserve (the numbers, whatever the pass)", () => {
    // Literal numbers: one chat post is cut at 10 s, the notices keep at least 5 s, so on the deployed 20 s pass the sweep may start tasks for 5 s.
    expect(MILESTONE_SWEEP_SEND_MS).toBeGreaterThanOrEqual(10_000);
    expect(NOTICES_RESERVED_MS).toBeGreaterThanOrEqual(5_000);
    expect(milestoneSweepStartMs(DEPLOYED_PASS_MS)).toBe(5_000);
    for (let pass = 0; pass <= 120_000; pass += 500) {
      const start = milestoneSweepStartMs(pass);
      expect(start).toBeLessThanOrEqual(MILESTONE_SWEEP_MAX_MS);
      // The latest a task starts, plus one delivery at its slowest, leaves the notices the reserve (or the sweep has no window).
      if (start > 0) expect(pass - (start + MILESTONE_SWEEP_SEND_MS)).toBeGreaterThanOrEqual(NOTICES_RESERVED_MS);
    }
  });

  it("the task-end reconcile's own bound leaves the sweep a real window on the deployed pass (a gateway that is down cannot starve it)", () => {
    // The sweep needs more than 15 s of the pass left (10 s for one send, 5 s for the notices): the reconcile may take its whole bound and a task is still started.
    expect(TASK_END_RECONCILE_MAX_MS).toBeGreaterThanOrEqual(3_000);
    expect(milestoneSweepStartMs(DEPLOYED_PASS_MS - TASK_END_RECONCILE_MAX_MS)).toBeGreaterThanOrEqual(1_000);
    // The old way: three tries of 3 s and their waits (over 10 s), every pass: no sweep at all.
    expect(milestoneSweepStartMs(DEPLOYED_PASS_MS - 10_250)).toBe(0);
  });

  it("a pass too short for the sweep and the reserve runs no sweep at all: the notices come first with all of it", async () => {
    const w = world({ sweepTasks: 25, deliveryMs: 3_000 });
    await w.pass(MILESTONE_SWEEP_SEND_MS + NOTICES_RESERVED_MS);
    expect(w.events).not.toContain("sweep");
    expect(w.seen.noticesBudgetMs).toBe(MILESTONE_SWEEP_SEND_MS + NOTICES_RESERVED_MS);
  });

  it("runs in this order in the real composition: sweep, notices, then the reconcile with what is left (at most its maximum)", async () => {
    const w = world({ sweepTasks: 1, deliveryMs: 1_000, noticesMs: 2_000 });
    const report = await w.pass(DEPLOYED_PASS_MS);
    expect(w.events).toEqual(["sweep", "notices", "reconcile"]);
    expect(report).toMatchObject({ delivered: 1, milestones: 1, decisionsReconcile: { persons: 0 } });
    expect(w.seen.reconcileBudgetMs).toBe(DECISIONS_RECONCILE_MAX_MS);
    // A pass whose sweep and notices left the reconcile less than its floor does not start it.
    const tight = world({ sweepTasks: 1, deliveryMs: 5_000, noticesMs: DEPLOYED_PASS_MS - 5_000 - (DECISIONS_RECONCILE_MIN_MS - 1) });
    await tight.pass(DEPLOYED_PASS_MS);
    expect(tight.events).toEqual(["sweep", "notices"]);
  });
});

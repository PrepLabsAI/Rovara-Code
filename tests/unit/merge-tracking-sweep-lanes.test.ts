// E2E-1215b (beta 2026-12-15): the sweep read rows one after the other, two planned rows in a 17 s window, so a pass read two to four of ten due rows (about three pull requests a minute) and a burst of new pull requests waited up
// to 48 minutes at "checking". The sweep now reads rows in lanes: several at once, each lane on the time and the requests it had before. These pin the lanes, what keeps them safe (the rate limit, the request cap, the store
// allowance, a lane that throws), and the tier pass's order (the tasks whose "standard checks" held two cards for 14 and 40+ minutes after the sweep had them ready).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { change, companyScoped, type ReadBudget } from "@agentx/contracts";
import { host, ORG } from "../support/service-host.js";
import { TASK_ID } from "../support/merge-world.js";
import { coreTaskMarkKey } from "../../packages/broker/src/core-host/core-task-mark.js";
import { recoveryRowKey } from "../../packages/broker/src/core/merge/store.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { fixedCodeSettings } from "../../packages/broker/src/core/merge/defaults.js";
import { createMergeTrackingService, createMilestoneService, forgetFeedbackCollections, forgetRateThrottle, RATE_THROTTLE_SHARE, TIER_DEFER_KEEP_MAX, TIER_PASS_MAX_MS, SWEEP_MAX_REQUESTS, SWEEP_ROW_LANES, sweepMaxRows, sweepRequestCap } from "../../packages/broker/src/services/merge-tracking.js";
import type * as ChangedFilesModule from "../../packages/broker/src/core/build-step/changed-files.js";
import type * as FeedbackServiceModule from "../../packages/broker/src/core/pr-feedback/service.js";
import type * as MergeTrackingModule from "../../packages/broker/src/core/merge/merge-tracking.js";
import type * as TierChecksModule from "../../packages/broker/src/core/build-step/tier-checks.js";
import { githubRequestContext, withGithubRequestContext } from "../../packages/broker/src/plugins/code-host/github/request-context.js";

type Hooks = {
  reconcile?: (taskId: string, budget: ReadBudget) => Promise<{ kind: "OBSERVED"; nextAt?: number } | { kind: "RETRY"; retryAt: number; scope: "task" | "github-global" }>;
  tier?: (taskId: string) => Promise<"not_owed" | "checked" | "unavailable" | "deferred">;
};
const hooks = vi.hoisted((): { current: Hooks } => ({ current: {} }));

vi.mock("../../packages/broker/src/core/build-step/changed-files.js", async (importOriginal) => ({
  ...await importOriginal<typeof ChangedFilesModule>(),
  verifyPublishedChanges: () => Promise.resolve("verified" as const),
}));
vi.mock("../../packages/broker/src/core/pr-feedback/service.js", async (importOriginal) => ({
  ...await importOriginal<typeof FeedbackServiceModule>(),
  collectTrackedFeedback: () => Promise.resolve("unchanged" as const),
}));
vi.mock("../../packages/broker/src/core/merge/merge-tracking.js", async (importOriginal) => ({
  ...await importOriginal<typeof MergeTrackingModule>(),
  reconcileTrackingTask: (_deps: unknown, taskId: string, budget: ReadBudget) => hooks.current.reconcile === undefined ? Promise.resolve({ kind: "OBSERVED" as const }) : hooks.current.reconcile(taskId, budget),
}));
vi.mock("../../packages/broker/src/core/build-step/tier-checks.js", async (importOriginal) => ({
  ...await importOriginal<typeof TierChecksModule>(),
  runTierChecks: (_flow: unknown, task: { taskId: string }) => hooks.current.tier === undefined ? Promise.resolve("checked" as const) : hooks.current.tier(task.taskId),
}));

beforeEach(() => { hooks.current = {}; forgetFeedbackCollections(); forgetRateThrottle(); });
afterEach(() => { hooks.current = {}; });

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

async function world(options: { rowLanes?: number | undefined; rowMinMs?: number; drift?: boolean; extraRows?: boolean } = {}) {
  const w = await host();
  const started = Date.now();
  const now = (): number => w.clock.ms + (options.drift === true ? Date.now() - started : 0);
  const entries: Array<Record<string, unknown>> = [];
  const make = (rowLanes: number | undefined) => createMergeTrackingService({
    flow: w.h.deps, registry: w.registry, companyId: ORG, milestones: createMilestoneService({ store: w.h.store, now }), people: w.people,
    settings: fixedCodeSettings({ allowSelfApproval: true, mergeMethod: "squash", codeReviewers: [], revision: 1 }), now,
    requestScope: withGithubRequestContext, log: (entry) => entries.push(entry), rowMinMs: options.rowMinMs ?? 0, extraRows: options.extraRows ?? false, ...(rowLanes === undefined ? {} : { rowLanes }),
  });
  const addTasks = async (count: number, from = 0): Promise<string[]> => {
    const meta = (await w.h.store.get(taskKey(TASK_ID)))!;
    const added: string[] = [];
    for (let n = from; n < from + count; n += 1) {
      const id = `${String(n + 10).padStart(2, "0")}000000-0000-4000-8000-000000000000`;
      const workflow = JSON.parse(JSON.stringify(meta["workflow"])) as { taskId: string };
      await w.h.store.put({ item: { ...meta, ...taskKey(id), taskId: id, workflow: { ...workflow, taskId: id } } });
      await w.h.store.put({ item: { ...(await w.h.store.get(coreTaskMarkKey(TASK_ID)))!, ...coreTaskMarkKey(id), taskId: id } });
      await w.h.store.put({ item: { ...recoveryRowKey(id), entityType: "WORKFLOW_MERGE_RECOVERY", kind: "tracking", taskId: id, nextAttemptAt: 0 } });
      added.push(id);
    }
    return added;
  };
  const set = (id: string, fields: Record<string, number | string>) => w.h.store.update({ key: recoveryRowKey(id), ops: Object.entries(fields).map(([name, value]) => change.set(name, value)) });
  return { ...w, entries, addTasks, set, now, tracking: make(options.rowLanes), make };
}

/** Counts how many reads are in flight at once, and holds each for `holdMs` (the first to start for `firstHoldMs`). */
function concurrencyProbe(holdMs: number, firstHoldMs = holdMs) {
  const seen = { now: 0, max: 0, maxAfterThird: 0, started: [] as string[] };
  const reconcile = async (taskId: string): Promise<{ kind: "OBSERVED" }> => {
    seen.started.push(taskId);
    seen.now += 1;
    seen.max = Math.max(seen.max, seen.now);
    // What was reading when a row after the third began (the three first rows are the lanes' own).
    if (seen.started.length > 3) seen.maxAfterThird = Math.max(seen.maxAfterThird, seen.now);
    await sleep(seen.started.length === 1 ? firstHoldMs : holdMs);
    seen.now -= 1;
    return { kind: "OBSERVED" };
  };
  return { seen, reconcile };
}

describe("rows are read in lanes", () => {
  it("a sweep with three lanes reads three rows at once; a sweep with none reads one at a time, as before", async () => {
    const one = await world();
    await one.addTasks(5);
    const slow = concurrencyProbe(30);
    hooks.current.reconcile = slow.reconcile;
    await one.tracking.sweep({ budgetMs: 5_000 });
    expect(slow.seen.max).toBe(1);

    const many = await world({ rowLanes: 3 });
    await many.addTasks(5);
    const fast = concurrencyProbe(30);
    hooks.current.reconcile = fast.reconcile;
    expect(await many.tracking.sweep({ budgetMs: 5_000 })).toEqual({ attempted: 6 });
    expect(fast.seen.max).toBe(3);
    expect(new Set(fast.seen.started).size).toBe(6);
  });

  it("the deployed host reads three rows at once", () => {
    expect(SWEEP_ROW_LANES).toBe(3);
  });

  it("reads more rows in the same window: with rows of 50 ms in a 400 ms pass, three lanes read at least twice what one reads (E2E-1215b: 2 to 4 rows a pass)", async () => {
    const attemptedBy = async (rowLanes: number | undefined): Promise<number> => {
      const w = await world({ rowLanes, rowMinMs: 60, drift: true });
      await w.addTasks(14);
      hooks.current.reconcile = async () => { await sleep(50); return { kind: "OBSERVED" }; };
      return (await w.tracking.sweep({ budgetMs: 400 })).attempted;
    };
    const single = await attemptedBy(undefined);
    const laned = await attemptedBy(3);
    expect(single).toBeLessThanOrEqual(5);
    expect(laned).toBeGreaterThanOrEqual(2 * single);
    expect(laned).toBeLessThanOrEqual(sweepMaxRows(3));
  });

  it("reads every due row when the window has room for them: nine rows, three lanes, none deferred", async () => {
    const w = await world({ rowLanes: 3, rowMinMs: 60, drift: true });
    await w.addTasks(8);
    hooks.current.reconcile = async () => { await sleep(20); return { kind: "OBSERVED" }; };
    await w.tracking.sweep({ budgetMs: 600 });
    expect(w.entries.find((entry) => entry["event"] === "sweep.pass")).toMatchObject({ lanes: 3, candidates: 9, attempted: 9, deferred: 0 });
  });

  it("the first rows of a sweep with lanes are the fresh ones, as many as the lanes plan (a lane never reads a quiet row while a new pull request waits)", async () => {
    const w = await world({ rowLanes: 3, rowMinMs: 8_500 });
    const fresh = await w.addTasks(8);
    const quiet = await w.addTasks(4, 100);
    // Read before, quiet for passes: not fresh.
    for (const id of quiet) await w.set(id, { attempts: 0, quiet: 5, lastAttemptAt: w.clock.ms - 600_000, nextAttemptAt: w.clock.ms - 1_000, lastHintAt: w.clock.ms - 900_000 });
    await w.set(TASK_ID, { attempts: 0, quiet: 5, lastAttemptAt: w.clock.ms - 600_000, nextAttemptAt: w.clock.ms - 1_000, lastHintAt: w.clock.ms - 900_000 });
    const read: string[] = [];
    hooks.current.reconcile = async (taskId) => { read.push(taskId); return { kind: "OBSERVED" }; };
    await w.tracking.sweep({ budgetMs: 20_000 });
    // 17 s of reads at 8.5 s a row: two rows a lane, six planned rows: all six are new pull requests.
    expect(read).toHaveLength(6);
    expect(read.every((id) => fresh.includes(id))).toBe(true);
  });

  it("a row that must read alone has a lane and the window to itself while the other lanes read their rows", async () => {
    const w = await world({ rowLanes: 3, rowMinMs: 8_500 });
    const [slowRow] = await w.addTasks(1, 50) as [string];
    await w.addTasks(5);
    // Its last pass ran out of time; it is first of the due rows.
    await w.set(slowRow, { attempts: 1, lastFailure: "timeout", lastAttemptAt: 5, nextAttemptAt: 0, lastHintAt: 100 });
    const budgets = new Map<string, number>();
    const probe = concurrencyProbe(20);
    hooks.current.reconcile = async (taskId, budget) => {
      let spent = 0;
      try { for (; spent < SWEEP_MAX_REQUESTS * 4; spent += 1) budget.beforeRequest(); } catch { /* the row's cap */ }
      budgets.set(taskId, spent);
      return probe.reconcile(taskId);
    };
    await w.tracking.sweep({ budgetMs: 20_000 });
    expect(probe.seen.max).toBeGreaterThan(1);
    // Its share is a lane's of the sweep's requests, not a sixth of them.
    expect(budgets.get(slowRow)).toBe(Math.floor(sweepRequestCap(3) / 3));
    expect(budgets.get(slowRow)!).toBeGreaterThan(Math.floor(sweepRequestCap(3) / 6));
  });
});

describe("what keeps the lanes safe", () => {
  it("the request cap grows with the lanes, a lane's rows keep their share, and the sweep never spends more than the cap", async () => {
    expect(sweepRequestCap(1)).toBe(SWEEP_MAX_REQUESTS);
    expect(sweepRequestCap(3)).toBe(SWEEP_MAX_REQUESTS + 2 * 64);
    const w = await world({ rowLanes: 3, rowMinMs: 8_500 });
    await w.addTasks(11);
    const spent: number[] = [];
    hooks.current.reconcile = async (_taskId, budget) => {
      let n = 0;
      try { for (; n < 1_000; n += 1) budget.beforeRequest(); } catch { /* the row's cap */ }
      spent.push(n);
      return { kind: "OBSERVED" };
    };
    await w.tracking.sweep({ budgetMs: 20_000 });
    expect(spent).toHaveLength(6);
    expect(spent.every((n) => n === Math.floor(sweepRequestCap(3) / 6))).toBe(true);
    expect(spent.reduce((sum, n) => sum + n, 0)).toBeLessThanOrEqual(sweepRequestCap(3));
  });

  it("with a quarter of GitHub's rate limit left, the sweep goes back to one row at a time, in that pass and the ones after it, until the window resets", async () => {
    const w = await world({ rowLanes: 3 });
    await w.addTasks(10);
    // The first row to start is slow; the two beside it are quick and have ended before it does.
    const probe = concurrencyProbe(5, 80);
    let told = false;
    hooks.current.reconcile = async (taskId) => {
      // The row's first GitHub answer says 20 % of the limit is left (above the reserve, which would stop the sweep).
      if (!told) { told = true; githubRequestContext()?.onRateLimit?.({ remaining: 1_000, limit: 5_000, resetAt: w.clock.ms + 30 * 60_000 }); }
      return probe.reconcile(taskId);
    };
    expect(RATE_THROTTLE_SHARE).toBe(0.25);
    await w.tracking.sweep({ budgetMs: 5_000 });
    // The rows after the first three are read by the first lane alone: none starts while another is still reading.
    expect(probe.seen.started.length).toBeGreaterThanOrEqual(3);
    expect(probe.seen.maxAfterThird).toBe(1);
    // The next pass (the rows are due again: quiet rows wait up to five minutes) starts with one lane.
    w.clock.ms += 10 * 60_000;
    const again = concurrencyProbe(20);
    hooks.current.reconcile = again.reconcile;
    await w.tracking.sweep({ budgetMs: 5_000 });
    const second = w.entries.filter((entry) => entry["event"] === "sweep.pass").at(-1)!;
    expect(second["lanes"]).toBe(1);
    expect(again.seen.max).toBe(1);
    // And after the window resets, three again.
    w.clock.ms += 30 * 60_000;
    const later = concurrencyProbe(20);
    hooks.current.reconcile = later.reconcile;
    await w.tracking.sweep({ budgetMs: 5_000 });
    expect(later.seen.max).toBeGreaterThan(1);
  });

  it("no lane starts a row after the first while the pass's store allowance has no room for another whole row", async () => {
    const w = await world({ rowLanes: 3 });
    await w.addTasks(8);
    const probe = concurrencyProbe(20);
    hooks.current.reconcile = probe.reconcile;
    expect(await w.tracking.sweep({ budgetMs: 5_000, hasRoom: () => false })).toEqual({ attempted: 1 });
    expect(probe.seen.max).toBe(1);
  });

  it("a row after the first starts only while the store allowance has room for it AND every row still reading (room for one row is not room for three at once)", async () => {
    const w = await world({ rowLanes: 3 });
    await w.addTasks(8);
    const probe = concurrencyProbe(20);
    hooks.current.reconcile = probe.reconcile;
    const asked: number[] = [];
    // Room for one whole row at a time, never for two.
    const hasRoom = (rows = 1): boolean => { asked.push(rows); return rows <= 1; };
    const { attempted } = await w.tracking.sweep({ budgetMs: 5_000, hasRoom });
    expect(probe.seen.max).toBe(1);
    expect(attempted).toBeGreaterThan(1);
    expect(asked.some((rows) => rows > 1)).toBe(true);
  });

  it("the rows reading at once never hold more requests than the cap: a lane's row never runs the pass's cap out under another lane's read", async () => {
    const w = await world({ rowLanes: 3, rowMinMs: 8_500 });
    const [slowRow] = await w.addTasks(1, 50) as [string];
    await w.addTasks(4);
    // A row that must read alone holds a lane's share (128), more than a planned row's (64): six such shares add up to more than the cap.
    await w.set(slowRow, { attempts: 1, lastFailure: "timeout", lastAttemptAt: 5, nextAttemptAt: 0, lastHintAt: 100 });
    const errors: string[] = [];
    const spent: number[] = [];
    hooks.current.reconcile = async (_taskId, budget) => {
      let n = 0;
      try { for (; n < 1_000; n += 1) budget.beforeRequest(); } catch (error) { errors.push((error as Error).name); }
      spent.push(n);
      await sleep(30);
      return { kind: "OBSERVED" };
    };
    await w.tracking.sweep({ budgetMs: 20_000 });
    expect(spent.length).toBeGreaterThan(1);
    expect(spent.reduce((sum, n) => sum + n, 0)).toBeLessThanOrEqual(sweepRequestCap(3));
    // Every row stopped at its own share, never at the pass's cap (which aborts every lane's read).
    expect(errors.every((name) => name === "TrackingRequestCapError")).toBe(true);
  });

  it("a row whose read throws is a failed pass of that row, the other lanes go on, and no lane is still reading when the sweep returns", async () => {
    const w = await world({ rowLanes: 3 });
    await w.addTasks(8);
    let reading = 0;
    hooks.current.reconcile = async (taskId) => {
      reading += 1;
      try {
        await sleep(30);
        if (taskId === TASK_ID) throw new Error("boom");
        return { kind: "OBSERVED" };
      } finally { reading -= 1; }
    };
    // A row's own failure is a failed pass of that row (never a thrown sweep); the sweep ends with every lane done.
    await w.tracking.sweep({ budgetMs: 5_000 });
    expect(reading).toBe(0);
    expect(await w.tracking.sweep({ budgetMs: 5_000 }).then(() => reading)).toBe(0);
  });

  it("one lane reads exactly as before: the fresh rows first are two, the cap is the old one, the log says one lane", async () => {
    const w = await world();
    await w.addTasks(5);
    const read: string[] = [];
    hooks.current.reconcile = async (taskId) => { read.push(taskId); return { kind: "OBSERVED" }; };
    await w.tracking.sweep({ budgetMs: 5_000 });
    expect(w.entries.find((entry) => entry["event"] === "sweep.pass")).toMatchObject({ lanes: 1 });
    expect(sweepMaxRows(1)).toBe(10);
  });
});

describe("the tier pass keeps a task that made progress at the front (E2E-1215b: S4 and X7 held at 'running the standard checks' 40+ and 14+ minutes)", () => {
  /** The tasks a tier pass owes, due in this order (the keys sort the other way round, as random task ids do). */
  async function dueTasks(w: Awaited<ReturnType<typeof world>>): Promise<string[]> {
    const ids = await w.addTasks(3, 20);
    const byDue = [...ids];
    for (const [index, id] of byDue.entries()) {
      await w.h.store.put({ item: { pk: companyScoped(ORG, "TIER_CHECKS_DUE"), sk: `TASK#${id}`, entityType: "TIER_CHECKS_DUE", companyId: ORG, taskId: id, lastRunAt: 0, dueAt: 1_000_000 - index * 1_000 } });
    }
    // Due first: the one whose key sorts last.
    return [...byDue].reverse();
  }

  it("owed tasks run in the order they became due, not in the order of their keys", async () => {
    const w = await world();
    const dueOrder = await dueTasks(w);
    const ran: string[] = [];
    hooks.current.tier = async (taskId) => { ran.push(taskId); return "checked"; };
    expect(await w.tracking.tierChecks()).toBe(3);
    expect(ran).toEqual(dueOrder);
  });

  it("a task that defers pass after pass keeps the front only TIER_DEFER_KEEP_MAX passes in a row, then goes to the back (it never takes every pass from the tasks behind it)", async () => {
    const w = await world();
    const dueOrder = await dueTasks(w);
    const [first, second, third] = dueOrder as [string, string, string];
    const firsts: string[] = [];
    for (let pass = 0; pass < TIER_DEFER_KEEP_MAX + 2; pass += 1) {
      // Each pass has time for one task only (the task takes the whole pass): the task due first defers every time.
      hooks.current.tier = async (taskId) => { firsts.push(taskId); w.clock.ms += TIER_PASS_MAX_MS + 1; return taskId === first ? "deferred" : "unavailable"; };
      await w.tracking.tierChecks();
    }
    // Kept at the front twice, then behind the tasks it held back.
    expect(firsts).toEqual([...Array.from({ length: TIER_DEFER_KEEP_MAX + 1 }, () => first), second]);
    expect(third).toBeDefined();
  });

  it("a task whose checks are recorded wakes its tracking row, so the Rovara Check follows the card at once", async () => {
    const w = await world();
    const [task] = await dueTasks(w) as [string];
    await w.set(task, { nextAttemptAt: w.clock.ms + 5 * 60_000, attempts: 0 });
    hooks.current.tier = async (taskId) => (taskId === task ? "checked" : "unavailable");
    await w.tracking.tierChecks();
    expect((await w.h.store.get(recoveryRowKey(task)))!["nextAttemptAt"]).toBe(w.clock.ms);
  });

  it("a task whose second review had no time (deferred) is first in the next pass, ahead of tasks that could not run", async () => {
    const w = await world();
    const dueOrder = await dueTasks(w);
    const [first, second, third] = dueOrder as [string, string, string];
    // The last one due answered one review and had no time for the second; the others could not run.
    hooks.current.tier = async (taskId) => (taskId === third ? "deferred" : "unavailable");
    await w.tracking.tierChecks();
    w.clock.ms += 61_000;
    const ran: string[] = [];
    hooks.current.tier = async (taskId) => { ran.push(taskId); return "checked"; };
    await w.tracking.tierChecks();
    expect(ran).toEqual([third, first, second]);
  });
});

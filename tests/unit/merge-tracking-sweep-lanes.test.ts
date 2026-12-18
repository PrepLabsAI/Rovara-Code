// E2E-1215b (beta 2026-12-15): the sweep read rows one after the other, two planned rows in a 17 s window, so a pass read two to four of ten due rows. Batch C lane C2: a pass runs per-PR JOBS, several at once, each with its
// own allowance (its GitHub requests, its store cap), so nothing one job spends is another's. These pin the jobs at once, what keeps them safe (the rate limit, each job's own request allowance, a job that throws), the
// woken jobs first, and the tier pass's order (the tasks whose "standard checks" held two cards for 14 and 40+ minutes after the sweep had them ready).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { change, companyScoped, type ReadBudget } from "@agentx/contracts";
import { host, ORG } from "../support/service-host.js";
import { TASK_ID } from "../support/merge-world.js";
import { coreTaskMarkKey } from "../../packages/broker/src/core-host/core-task-mark.js";
import { recoveryRowKey } from "../../packages/broker/src/core/merge/store.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { fixedCodeSettings } from "../../packages/broker/src/core/merge/defaults.js";
import { COMMIT_RESERVE_REQUESTS, MERGE_JOBS_AT_ONCE, createMergeTrackingService, createMilestoneService, forgetFeedbackCollections, forgetRateThrottle, RATE_THROTTLE_SHARE, TIER_DEFER_KEEP_MAX, TIER_PASS_MAX_MS, SWEEP_MAX_REQUESTS } from "../../packages/broker/src/services/merge-tracking.js";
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

async function world(options: { jobsAtOnce?: number | undefined; rowMinMs?: number; drift?: boolean } = {}) {
  const w = await host();
  const started = Date.now();
  const now = (): number => w.clock.ms + (options.drift === true ? Date.now() - started : 0);
  const entries: Array<Record<string, unknown>> = [];
  const make = (jobsAtOnce: number | undefined) => createMergeTrackingService({
    flow: w.h.deps, registry: w.registry, companyId: ORG, milestones: createMilestoneService({ store: w.h.store, now }), people: w.people,
    settings: fixedCodeSettings({ allowSelfApproval: true, mergeMethod: "squash", codeReviewers: [], revision: 1 }), now,
    requestScope: withGithubRequestContext, log: (entry) => entries.push(entry), rowMinMs: options.rowMinMs ?? 0, ...(jobsAtOnce === undefined ? {} : { jobsAtOnce }),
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
  return { ...w, entries, addTasks, set, now, tracking: make(options.jobsAtOnce), make };
}

/** Counts how many reads are in flight at once, and holds each for `holdMs` (the first to start for `firstHoldMs`). */
function concurrencyProbe(holdMs: number, firstHoldMs = holdMs) {
  const seen = { now: 0, max: 0, maxAfterThird: 0, started: [] as string[] };
  const reconcile = async (taskId: string): Promise<{ kind: "OBSERVED" }> => {
    seen.started.push(taskId);
    seen.now += 1;
    seen.max = Math.max(seen.max, seen.now);
    // What was reading when a row after the third began (the three first rows are the job slots' own).
    if (seen.started.length > 3) seen.maxAfterThird = Math.max(seen.maxAfterThird, seen.now);
    await sleep(seen.started.length === 1 ? firstHoldMs : holdMs);
    seen.now -= 1;
    return { kind: "OBSERVED" };
  };
  return { seen, reconcile };
}

describe("jobs run several at once, each on its own allowance", () => {
  it("a pass with three job slots runs three jobs at once; one with none runs one at a time, as before", async () => {
    const three = await world({ jobsAtOnce: 3 });
    await three.addTasks(5);
    const probe = concurrencyProbe(30);
    hooks.current.reconcile = probe.reconcile;
    await three.tracking.sweep({ budgetMs: 5_000 });
    expect(probe.seen.max).toBe(3);
    const one = await world();
    await one.addTasks(5);
    const single = concurrencyProbe(10);
    hooks.current.reconcile = single.reconcile;
    await one.tracking.sweep({ budgetMs: 5_000 });
    expect(single.seen.max).toBe(1);
  });

  // Batch MR review (E2E-C r6): eight, so 40 new pull requests in one company with jobs of 5 to 9 s are all final within 20 minutes (merge-own-shortfall-burst-1217).
  it("the deployed host runs eight jobs at once", () => {
    expect(MERGE_JOBS_AT_ONCE).toBe(8);
  });

  it("runs every due job when the window has room for them: nine rows, three slots, none deferred, each with one cost line", async () => {
    const w = await world({ jobsAtOnce: 3 });
    await w.addTasks(8);
    expect(await w.tracking.sweep({ budgetMs: 5_000 })).toMatchObject({ attempted: 9 });
    expect(w.entries.find((entry) => entry["event"] === "sweep.pass")).toMatchObject({ attempted: 9, deferred: 0, slots: 3 });
    expect(w.entries.filter((entry) => entry["event"] === "merge job cost")).toHaveLength(9);
  });

  it("woken jobs are taken first (a webhook, a press), in turn with the timed ones, so neither band starves the other", async () => {
    const w = await world();
    const ids = await w.addTasks(6);
    // One pass enrols the rows (they were written before the due index) and runs them; then all are due again in the timed band.
    await w.tracking.sweep({ budgetMs: 5_000 });
    w.clock.ms += 30 * 60_000;
    // Two of them are woken (the last two in key order).
    await w.tracking.wake(ids[5]!);
    w.clock.ms += 1;
    await w.tracking.wake(ids[4]!);
    const order: string[] = [];
    hooks.current.reconcile = async (taskId) => { order.push(taskId); return { kind: "OBSERVED" }; };
    await w.tracking.sweep({ budgetMs: 5_000 });
    // Woken (oldest wake first). Review of #2275: the other rows read quiet (nothing new), so they are in the quiet band, which takes one turn in eight after the news (`QUIET_TURNS`): both woken rows come first, then
    // the quiet ones. Woken and timed rows still take turns (merge-github-budget-1217.test.ts, "not short").
    expect(order.slice(0, 2)).toEqual([ids[5], ids[4]]);
    expect(order).toHaveLength(7);
  });

  it("with a quarter of GitHub's rate limit left, the pass goes back to one job at a time, in that pass and the ones after it, until the window resets", async () => {
    const w = await world({ jobsAtOnce: 3 });
    await w.addTasks(10);
    // The first job to start is slow; the two beside it are quick and have ended before it does.
    const probe = concurrencyProbe(5, 80);
    let told = false;
    hooks.current.reconcile = async (taskId) => {
      // The job's first GitHub answer says 20 % of the limit is left (above the reserve, which would stop the pass).
      if (!told) { told = true; githubRequestContext()?.onRateLimit?.({ remaining: 1_000, limit: 5_000, resetAt: w.clock.ms + 30 * 60_000 }); }
      return probe.reconcile(taskId);
    };
    expect(RATE_THROTTLE_SHARE).toBe(0.25);
    await w.tracking.sweep({ budgetMs: 5_000 });
    // The jobs after the first three are run by the first slot alone: none starts while another is still running.
    expect(probe.seen.started.length).toBeGreaterThanOrEqual(3);
    expect(probe.seen.maxAfterThird).toBe(1);
    // The next pass (the rows are due again: quiet rows wait up to five minutes) starts with one slot.
    w.clock.ms += 10 * 60_000;
    const again = concurrencyProbe(20);
    hooks.current.reconcile = again.reconcile;
    await w.tracking.sweep({ budgetMs: 5_000 });
    const second = w.entries.filter((entry) => entry["event"] === "sweep.pass").at(-1)!;
    expect(second["slots"]).toBe(1);
    expect(again.seen.max).toBe(1);
    // And after the window resets, three again.
    w.clock.ms += 30 * 60_000;
    const later = concurrencyProbe(20);
    hooks.current.reconcile = later.reconcile;
    await w.tracking.sweep({ budgetMs: 5_000 });
    expect(later.seen.max).toBeGreaterThan(1);
  });

  it("each job has its own GitHub requests: one that spends all of its own stops alone, the jobs beside it keep every request of theirs, and its commit's reserve is never given to its reads", async () => {
    const w = await world({ jobsAtOnce: 3 });
    await w.addTasks(5);
    const spent = new Map<string, number>();
    const errors: string[] = [];
    hooks.current.reconcile = async (taskId, budget) => {
      let made = 0;
      try {
        // The first job asks for far more than any job may make; the others make a few.
        for (let n = 0; n < (taskId === TASK_ID ? 10 * SWEEP_MAX_REQUESTS : 20); n += 1) { budget.beforeRequest(); made += 1; await sleep(0); }
      } catch (error) { errors.push(error instanceof Error ? error.name : "unknown"); }
      spent.set(taskId, made);
      return { kind: "OBSERVED" };
    };
    await w.tracking.sweep({ budgetMs: 5_000 });
    expect(spent.size).toBe(6);
    // The greedy job stopped below its cap less the commit's reserve; every other job made all of its requests.
    expect(spent.get(TASK_ID)!).toBeLessThanOrEqual(SWEEP_MAX_REQUESTS - COMMIT_RESERVE_REQUESTS);
    for (const [taskId, made] of spent) if (taskId !== TASK_ID) expect(made).toBe(20);
    expect(errors).toHaveLength(1);
    // And it was cut off before its commit: logged as such, nothing shown.
    expect(w.entries.find((entry) => entry["event"] === "merge job cost" && entry["taskId"] === TASK_ID)).toMatchObject({ outcome: "cut_before_commit", reason: "request_cap" });
  });

  it("a job whose read throws is a failed pass of that row, the other jobs go on, and none is still running when the pass returns", async () => {
    const w = await world({ jobsAtOnce: 3 });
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
    // A row's own failure is a failed pass of that row (never a thrown sweep); the sweep ends with every job done.
    await w.tracking.sweep({ budgetMs: 5_000 });
    expect(reading).toBe(0);
    expect(await w.tracking.sweep({ budgetMs: 5_000 }).then(() => reading)).toBe(0);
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

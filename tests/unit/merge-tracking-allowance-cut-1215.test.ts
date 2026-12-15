// Beta 2026-12-15 (E2E 15c, task R1): a new pull request's card said "checking whether this repository has CI to wait for" for 28 minutes. Its tracking row was read at 19:18:41 (CI pending, no checks seen), was
// fresh again at the end of its "is there CI here" wait and was read at 19:24:49, but that read was cut off by the PASS's store allowance (`sweep.allowance_spent`, attempts 1): the claim written before the read stayed
// (`lastFailure: "pass_allowance"`, `lastAttemptAt` moved past its recheck). The row was then neither fresh (its recheck was behind its last attempt, and only `budget_exhausted` / `timeout` were owed the prompt retry) nor
// first of the overdue rows (the claim had moved its due time to one minute later, behind every row deferred before it). With six fresh rows a pass and three to five rows read, it waited 19 minutes for its next read
// (19:43:48, cut off again) and was read at 19:46:42. The pass's allowance ran out in nearly every pass that half hour (45 cut-off rows in 40 passes), so this is any row, not this one.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { change, type ReadBudget } from "@agentx/contracts";
import { host, ORG } from "../support/service-host.js";
import { TASK_ID } from "../support/merge-world.js";
import { coreTaskMarkKey } from "../../packages/broker/src/core-host/core-task-mark.js";
import { recoveryRowKey } from "../../packages/broker/src/core/merge/store.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { fixedCodeSettings } from "../../packages/broker/src/core/merge/defaults.js";
import { PassBudgetExhausted } from "../../packages/broker/src/core/sessions/sweep.js";
import { createMergeTrackingService, createMilestoneService, forgetFeedbackCollections, forgetRateThrottle, SPENT_RETRIES_MAX, SWEEP_ROW_LANES } from "../../packages/broker/src/services/merge-tracking.js";
import type * as ChangedFilesModule from "../../packages/broker/src/core/build-step/changed-files.js";
import type * as FeedbackServiceModule from "../../packages/broker/src/core/pr-feedback/service.js";
import type * as MergeTrackingModule from "../../packages/broker/src/core/merge/merge-tracking.js";
import { withGithubRequestContext } from "../../packages/broker/src/plugins/code-host/github/request-context.js";

type Hooks = { reconcile?: (taskId: string, budget: ReadBudget) => Promise<{ kind: "OBSERVED"; nextAt?: number }> };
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

beforeEach(() => { hooks.current = {}; forgetFeedbackCollections(); forgetRateThrottle(); });
afterEach(() => { hooks.current = {}; });

const MINUTE = 60_000;

/** The beta host: three lanes, 8.5 s a row (two planned rows a lane, six a pass), the 20 s pass of the deployed sweep. */
async function world() {
  const w = await host();
  const now = (): number => w.clock.ms;
  const entries: Array<Record<string, unknown>> = [];
  const tracking = createMergeTrackingService({
    flow: w.h.deps, registry: w.registry, companyId: ORG, milestones: createMilestoneService({ store: w.h.store, now }), people: w.people,
    settings: fixedCodeSettings({ allowSelfApproval: true, mergeMethod: "squash", codeReviewers: [], revision: 1 }), now,
    requestScope: withGithubRequestContext, log: (entry) => entries.push(entry), rowMinMs: 8_500, extraRows: false, rowLanes: SWEEP_ROW_LANES,
  });
  const set = (id: string, fields: Record<string, number | string>) => w.h.store.update({ key: recoveryRowKey(id), ops: Object.entries(fields).map(([name, value]) => change.set(name, value)) });
  let next = 0;
  const addTasks = async (count: number): Promise<string[]> => {
    const meta = (await w.h.store.get(taskKey(TASK_ID)))!;
    const added: string[] = [];
    for (let k = 0; k < count; k += 1) {
      const id = `${String(next + 10).padStart(4, "0")}0000-0000-4000-8000-000000000000`;
      next += 1;
      const workflow = JSON.parse(JSON.stringify(meta["workflow"])) as { taskId: string };
      await w.h.store.put({ item: { ...meta, ...taskKey(id), taskId: id, workflow: { ...workflow, taskId: id } } });
      await w.h.store.put({ item: { ...(await w.h.store.get(coreTaskMarkKey(TASK_ID)))!, ...coreTaskMarkKey(id), taskId: id } });
      await w.h.store.put({ item: { ...recoveryRowKey(id), entityType: "WORKFLOW_MERGE_RECOVERY", kind: "tracking", taskId: id, nextAttemptAt: w.clock.ms, attempts: 0, quiet: 0, lastAttemptAt: 0, lastHintAt: 0 } });
      added.push(id);
    }
    return added;
  };
  /** Rows due for longer than R1 will be, never fresh: the 7 to 9 rows a pass deferred on beta, each due before R1's claim moved its due time. */
  const crowd = async (count: number): Promise<string[]> => {
    const ids = await addTasks(count);
    for (const [index, id] of ids.entries()) await set(id, { attempts: 0, quiet: 0, lastAttemptAt: w.clock.ms - 30 * MINUTE - index, nextAttemptAt: w.clock.ms - 20 * MINUTE + index, lastHintAt: w.clock.ms - 60 * MINUTE, changedAt: w.clock.ms - 30 * MINUTE });
    return ids;
  };
  /** The crowd is due again after every pass, at its old due time (a deferred row is never claimed, so it keeps the time it had). */
  const keepDue = async (ids: readonly string[], dueAt: Map<string, number>) => {
    for (const id of ids) await set(id, { nextAttemptAt: dueAt.get(id)! });
  };
  /** The pass's store allowance runs out on the first row read after `after` rows (beta: one to three rows a pass end with `sweep.allowance_spent`). */
  const passAllowanceAfter = (after: number, read: string[]) => {
    let started = 0;
    hooks.current.reconcile = async (taskId) => {
      started += 1;
      if (started > after) throw new PassBudgetExhausted();
      read.push(taskId);
      return { kind: "OBSERVED" };
    };
    return { reset: () => { started = 0; } };
  };
  return { ...w, entries, tracking, set, addTasks, crowd, keepDue, passAllowanceAfter };
}

describe("a row whose read the pass's allowance cut off is read again within a bounded time (beta 2026-12-15, E2E 15c R1)", () => {
  it("R1's row as the claim left it (attempts 1, pass_allowance, its recheck behind its last attempt) is read in the next pass after its wait, ahead of 30 overdue rows and a burst of new pull requests", async () => {
    const w = await world();
    const created = w.clock.ms - 7.5 * MINUTE;
    await w.crowd(30);
    const [r1] = await w.addTasks(1) as [string];
    // The real row one minute after its cut-off read at 19:24:49: claimed (attempts 1, pass_allowance, due one poll later), its "is there CI here" recheck at 19:23:41 now behind its last attempt.
    const claimAt = w.clock.ms - 61_000;
    await w.set(r1, { attempts: 1, lastFailure: "pass_allowance", quiet: 0, lastAttemptAt: claimAt, nextAttemptAt: claimAt + MINUTE, recheckAt: claimAt - 68_000, lastObservedAt: created + 27_000, changedAt: created + 27_000, lastHintAt: created - 2_000, createdAt: new Date(created).toISOString() });
    // Six new pull requests opened since (fresh: never read), the most a pass puts first.
    await w.addTasks(6);
    const read: string[] = [];
    hooks.current.reconcile = async (taskId) => { read.push(taskId); return { kind: "OBSERVED" }; };
    await w.tracking.sweep({ budgetMs: 20_000 });
    expect(read).toContain(r1);
    const after = (await w.h.store.get(recoveryRowKey(r1)))!;
    expect(after).toMatchObject({ attempts: 0 });
    expect(after["lastFailure"]).toBeUndefined();
  });

  // The other stuck cards of the run, as their rows were left after their last cut-off read (broker log `sweep.allowance_spent`), and the minutes they then waited for their next read on beta. X4's first failure was its own
  // share (`budget_exhausted`, retried three minutes later), and that retry was cut off by the pass; S4's Check stayed in_progress until its row finished a read (20:10:42), so it is the same wait.
  for (const [cell, attempts, waited] of [["X4 (19:34:48, then 16 min)", 2, 16], ["X6 (19:37:46, then 18 min)", 1, 18], ["W5 (19:30:50, then 19 min)", 1, 19], ["S4 (19:39:46, then 18 min)", 1, 18], ["S4 (19:57:46, then 9 min)", 2, 9], ["S4 (20:06:44, then 4 min)", 3, 4]] as const) {
    it(`${cell}: read in the next pass after its wait (attempts ${String(attempts)}, pass_allowance), ahead of 30 overdue rows and six new pull requests`, async () => {
      const w = await world();
      await w.crowd(30);
      const [row] = await w.addTasks(1) as [string];
      const claimAt = w.clock.ms - attempts * MINUTE - 1_000;
      await w.set(row, { attempts, lastFailure: "pass_allowance", quiet: 0, lastAttemptAt: claimAt, nextAttemptAt: claimAt + attempts * MINUTE, recheckAt: claimAt - 60_000, lastHintAt: claimAt - 5 * MINUTE, changedAt: claimAt - 5 * MINUTE });
      await w.addTasks(6);
      const read: string[] = [];
      hooks.current.reconcile = async (taskId) => { read.push(taskId); return { kind: "OBSERVED" }; };
      await w.tracking.sweep({ budgetMs: 20_000 });
      expect(read, `on beta it waited ${String(waited)} more minutes`).toContain(row);
    });
  }

  it("with the pass's allowance running out in every pass and three new pull requests a minute, the cut-off row is read again within three passes (it keeps its place in line)", async () => {
    const w = await world();
    const old = await w.crowd(30);
    const dueAt = new Map(await Promise.all(old.map(async (id) => [id, (await w.h.store.get(recoveryRowKey(id)))!["nextAttemptAt"] as number] as const)));
    const [r1] = await w.addTasks(1) as [string];
    // Its "is there CI here" wait ended: fresh, read first, and the pass's allowance runs out inside its read.
    await w.set(r1, { attempts: 0, quiet: 0, lastAttemptAt: w.clock.ms - 6 * MINUTE, nextAttemptAt: w.clock.ms - 1_000, recheckAt: w.clock.ms - 1_000, lastHintAt: w.clock.ms - 7 * MINUTE });
    const read: string[] = [];
    hooks.current.reconcile = async (taskId) => { if (taskId === r1) throw new PassBudgetExhausted(); read.push(taskId); return { kind: "OBSERVED" }; };
    await w.tracking.sweep({ budgetMs: 20_000 });
    expect(w.entries.some((entry) => entry["event"] === "sweep.allowance_spent" && entry["taskId"] === r1)).toBe(true);
    expect(await w.h.store.get(recoveryRowKey(r1))).toMatchObject({ attempts: 1, lastFailure: "pass_allowance" });
    // From here every pass reads three rows before its allowance runs out, and three new pull requests open each minute.
    const allowance = w.passAllowanceAfter(3, read);
    read.length = 0;
    let passes = 0;
    while (!read.includes(r1) && passes < 10) {
      await w.keepDue(old, dueAt);
      await w.addTasks(3);
      w.clock.ms += MINUTE;
      allowance.reset();
      await w.tracking.sweep({ budgetMs: 20_000 });
      passes += 1;
    }
    expect(read).toContain(r1);
    expect(passes).toBeLessThanOrEqual(3);
  });

  it("a row the pass's allowance keeps cutting off is owed the prompt retry only SPENT_RETRIES_MAX times, then goes back to the fairness order (it cannot take the front of every pass)", async () => {
    const w = await world();
    await w.crowd(30);
    const [big] = await w.addTasks(1) as [string];
    await w.set(big, { attempts: SPENT_RETRIES_MAX + 1, lastFailure: "pass_allowance", quiet: 0, lastAttemptAt: w.clock.ms - 5 * MINUTE, nextAttemptAt: w.clock.ms - 1_000, lastHintAt: w.clock.ms - 60 * MINUTE });
    await w.addTasks(6);
    const read: string[] = [];
    hooks.current.reconcile = async (taskId) => { read.push(taskId); return { kind: "OBSERVED" }; };
    await w.tracking.sweep({ budgetMs: 20_000 });
    expect(read).not.toContain(big);
  });
});

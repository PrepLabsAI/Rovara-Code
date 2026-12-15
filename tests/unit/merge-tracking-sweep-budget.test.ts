// W1: the merge-tracking sweep's budgets, fairness, settle and rate-limit rules. The three reads of a row (verify, feedback, reconcile) are replaced by hooks so a test can make any of them stall, fail or answer.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HostRateLimitError, change, companyScoped, when, type ReadBudget } from "@agentx/contracts";
import { host, ORG } from "../support/service-host.js";
import { TASK_ID } from "../support/merge-world.js";
import { coreTaskMarkKey } from "../../packages/broker/src/core-host/core-task-mark.js";
import { recoveryRowKey } from "../../packages/broker/src/core/merge/store.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { fixedCodeSettings } from "../../packages/broker/src/core/merge/defaults.js";
import { createMergeTrackingService, createMilestoneService, forgetFeedbackCollections, wakeMergeTracking, FEEDBACK_REUSE_MS, FINISHED_ROWS_PER_PASS, idleWaitMs, AGED_YIELD_EVERY, DUE_SCAN_MAX, EXTRA_ROW_REQUESTS, FRESH_FIRST_MAX, OVERDUE_FIRST_MAX, OVERDUE_FIRST_MS, SPENT_RETRIES_MAX, SWEEP_MAX_REQUESTS, SWEEP_MAX_ROWS, VERIFY_OWED_FIRST_MAX, VERIFY_OWED_REQUESTS } from "../../packages/broker/src/services/merge-tracking.js";
import type * as ChangedFilesModule from "../../packages/broker/src/core/build-step/changed-files.js";
import type * as FeedbackServiceModule from "../../packages/broker/src/core/pr-feedback/service.js";
import type * as MergeTrackingModule from "../../packages/broker/src/core/merge/merge-tracking.js";
import { PassBudgetExhausted } from "../../packages/broker/src/core/sessions/sweep.js";
import { hostReadCancelled } from "../../packages/broker/src/host-read-cancelled.js";
import { instrumentGithubFetch, githubRequestContext, withGithubRequestContext } from "../../packages/broker/src/plugins/code-host/github/request-context.js";

type Hooks = {
  verify?: (taskId: string, beforeRequest: () => void, pass?: ChangedFilesModule.VerifyPassOptions) => Promise<"verified" | "already" | "unavailable">;
  feedback?: (taskId: string, budget: ReadBudget) => Promise<"unchanged" | "collected" | "retry">;
  reconcile?: (taskId: string, budget: ReadBudget) => Promise<{ kind: "OBSERVED"; nextAt?: number } | { kind: "RETRY"; retryAt: number; scope: "task" | "github-global" }>;
};
const hooks = vi.hoisted((): { current: Hooks } => ({ current: {} }));

vi.mock("../../packages/broker/src/core/build-step/changed-files.js", async (importOriginal) => ({
  ...await importOriginal<typeof ChangedFilesModule>(),
  verifyPublishedChanges: (_flow: unknown, task: { taskId: string }, beforeRequest?: () => void, pass?: ChangedFilesModule.VerifyPassOptions) => hooks.current.verify === undefined ? Promise.resolve("verified" as const) : hooks.current.verify(task.taskId, beforeRequest ?? (() => undefined), pass),
}));
vi.mock("../../packages/broker/src/core/pr-feedback/service.js", async (importOriginal) => ({
  ...await importOriginal<typeof FeedbackServiceModule>(),
  collectTrackedFeedback: (_deps: unknown, task: { taskId: string }, budget: ReadBudget) => hooks.current.feedback === undefined ? Promise.resolve("unchanged" as const) : hooks.current.feedback(task.taskId, budget),
}));
vi.mock("../../packages/broker/src/core/merge/merge-tracking.js", async (importOriginal) => ({
  ...await importOriginal<typeof MergeTrackingModule>(),
  reconcileTrackingTask: (_deps: unknown, taskId: string, budget: ReadBudget) => hooks.current.reconcile === undefined ? Promise.resolve({ kind: "OBSERVED" as const }) : hooks.current.reconcile(taskId, budget),
}));

beforeEach(() => { hooks.current = {}; forgetFeedbackCollections(); });
afterEach(() => { hooks.current = {}; });

/** Waits until the phase that runs this read is ended by its own signal (what a hung GitHub request does under the request context). */
const stallUntilPhaseEnds = (): Promise<never> => new Promise((_resolve, reject) => {
  const signal = githubRequestContext()?.signal;
  if (signal === undefined) { reject(new Error("no phase signal")); return; }
  if (signal.aborted) { reject(new Error("phase ended")); return; }
  signal.addEventListener("abort", () => reject(new Error("phase ended")));
});

/** The real verify catches a read that failed and says "unavailable" (a rate limit excepted). */
const stallVerify = (): Promise<"unavailable"> => stallUntilPhaseEnds().catch(() => "unavailable" as const);

/** A store as a deployed pass bounds it (`aws/core-job-pass.ts`): once the pass is spent, every operation on it is refused. */
const boundedOver = <T extends object>(store: T, spent: { value: boolean }): T => new Proxy(store, {
  get(target, property) {
    const value = Reflect.get(target, property, target) as unknown;
    if (typeof value !== "function") return value;
    return async (...args: unknown[]) => { if (spent.value) throw new PassBudgetExhausted(); return await Reflect.apply(value, target, args) as unknown; };
  },
});

async function world(options: { pollMs?: number; drift?: boolean; rowMinMs?: number; extraRows?: boolean; bounded?: { value: boolean } } = {}) {
  const w = await host();
  // `drift`: the service's clock keeps running while the test waits (the harness clock is otherwise frozen, so a row's elapsed time would never show).
  const started = Date.now();
  const now = (): number => w.clock.ms + (options.drift === true ? Date.now() - started : 0);
  const entries: Array<Record<string, unknown>> = [];
  // `bounded`: the service reads and writes through the pass's bounded store, and is given the store it is built on as `paidStore` (as the deployed pass composer does).
  const flow = options.bounded === undefined ? w.h.deps : { ...w.h.deps, store: boundedOver(w.h.store, options.bounded) };
  const tracking = createMergeTrackingService({
    flow, registry: w.registry, ...(options.bounded === undefined ? {} : { paidStore: w.h.store }), companyId: ORG, milestones: createMilestoneService({ store: w.h.store, now }), people: w.people,
    settings: fixedCodeSettings({ allowSelfApproval: true, mergeMethod: "squash", codeReviewers: [], revision: 1 }), now,
    // These sweeps run over many rows in a few hundred fake milliseconds: the least time a row is given (`ROW_MIN_MS`) is off here, and tested in core-job-sweep-attempts.test.ts.
    requestScope: withGithubRequestContext, log: (entry) => entries.push(entry), rowMinMs: options.rowMinMs ?? 0, extraRows: options.extraRows ?? false, ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
  });
  const taskIds: string[] = [TASK_ID];
  // `from`: where the ids of this call start, so a later call adds tasks of its own.
  const addTasks = async (count: number, from = 0): Promise<string[]> => {
    const meta = (await w.h.store.get(taskKey(TASK_ID)))!;
    const added: string[] = [];
    for (let n = from; n < from + count; n += 1) {
      const id = `${String(n + 10).padStart(2, "0")}000000-0000-4000-8000-000000000000`;
      const workflow = JSON.parse(JSON.stringify(meta["workflow"])) as { taskId: string };
      await w.h.store.put({ item: { ...meta, ...taskKey(id), taskId: id, workflow: { ...workflow, taskId: id } } });
      // The sweep reads only tasks that carry the core's mark (D1-2).
      await w.h.store.put({ item: { ...(await w.h.store.get(coreTaskMarkKey(TASK_ID)))!, ...coreTaskMarkKey(id), taskId: id } });
      await w.h.store.put({ item: { ...recoveryRowKey(id), entityType: "WORKFLOW_MERGE_RECOVERY", kind: "tracking", taskId: id, nextAttemptAt: 0 } });
      added.push(id);
    }
    taskIds.push(...added);
    return added;
  };
  const row = async (taskId: string) => (await w.h.store.get(recoveryRowKey(taskId)))!;
  return { ...w, tracking, entries, addTasks, row };
}

it("a verify read that hangs ends at its own phase: the row settles with a truthful 'GitHub read incomplete', attempts advance, reconcile still runs, and the next pass completes", async () => {
  const w = await world();
  const seen: string[] = [];
  hooks.current.verify = stallVerify;
  hooks.current.reconcile = async (taskId, budget) => { seen.push(`${taskId}:${String(budget.signal.aborted)}`); return { kind: "OBSERVED" }; };
  const at = w.clock.ms;
  const started = Date.now();
  expect(await w.tracking.sweep({ budgetMs: 1_000 })).toEqual({ attempted: 1 });
  expect(Date.now() - started).toBeLessThan(900);
  // Reconcile ran, on a budget the stalled verify had not spent.
  expect(seen).toEqual([`${TASK_ID}:false`]);
  expect(await w.row(TASK_ID)).toMatchObject({ attempts: 1, readState: "github_read_incomplete", lastAttemptAt: at, nextAttemptAt: at + 60_000 });
  w.clock.ms += 61_000;
  hooks.current.verify = async () => "verified";
  await w.tracking.sweep({ budgetMs: 1_000 });
  const done = await w.row(TASK_ID);
  expect(done).toMatchObject({ attempts: 0, lastAttemptAt: w.clock.ms });
  expect(done["readState"]).toBeUndefined();
});

it("a feedback read that is slow, fails or says retry never blocks tracking: reconcile runs, the row keeps one poll, and feedback catches up", async () => {
  for (const kind of ["retry", "throws", "stalls"] as const) {
    const w = await world();
    const reconciled: string[] = [];
    hooks.current.feedback = kind === "retry" ? async () => "retry" : kind === "throws" ? async () => { throw new Error("feedback broke"); } : () => stallUntilPhaseEnds();
    hooks.current.reconcile = async (taskId) => { reconciled.push(taskId); return { kind: "OBSERVED" }; };
    const at = w.clock.ms;
    await w.tracking.sweep({ budgetMs: 1_000 });
    expect(reconciled, kind).toEqual([TASK_ID]);
    expect(await w.row(TASK_ID), kind).toMatchObject({ attempts: 0, readState: "feedback_incomplete", nextAttemptAt: at + 60_000 });
    expect(w.entries.some((entry) => entry["event"] === "sweep.feedback_failed") , kind).toBe(kind !== "retry");
    // Feedback catches up on the next pass: the row is read again and the state clears.
    w.clock.ms += 61_000;
    hooks.current.feedback = async () => "unchanged";
    await w.tracking.sweep({ budgetMs: 1_000 });
    expect((await w.row(TASK_ID))["readState"], kind).toBeUndefined();
    expect(reconciled, kind).toHaveLength(2);
  }
});

it("a rate limit during feedback still pauses the sweep until the time GitHub named", async () => {
  const w = await world();
  const until = w.clock.ms + 600_000;
  hooks.current.feedback = async () => { throw new HostRateLimitError(until); };
  await w.tracking.sweep({ budgetMs: 1_000 });
  expect(w.tracking.pausedUntil()).toBe(until);
  expect(await w.row(TASK_ID)).toMatchObject({ attempts: 1, nextAttemptAt: until });
});

it("the three phases never take each other's time: a stalled verify and a stalled feedback leave reconcile its own live budget", async () => {
  const w = await world();
  let reconcileSignalLive: boolean | undefined;
  hooks.current.verify = stallVerify;
  hooks.current.feedback = () => stallUntilPhaseEnds();
  hooks.current.reconcile = async (_taskId, budget) => { reconcileSignalLive = !budget.signal.aborted; budget.beforeRequest(); return { kind: "OBSERVED" }; };
  await w.tracking.sweep({ budgetMs: 1_200 });
  expect(reconcileSignalLive).toBe(true);
  expect(await w.row(TASK_ID)).toMatchObject({ readState: "github_read_incomplete", attempts: 1 });
});

it("more due rows than one sweep takes: ten stuck rows cannot starve the healthy ones, which are tracked within the next pass", async () => {
  const w = await world({ drift: true });
  const others = await w.addTasks(12);
  const all = [TASK_ID, ...others];
  expect(all.length).toBeGreaterThan(SWEEP_MAX_ROWS);
  const stuck = new Set([...all].sort().slice(0, SWEEP_MAX_ROWS));
  const healthy = all.filter((id) => !stuck.has(id));
  expect(healthy.length).toBeGreaterThan(0);
  const tracked: string[] = [];
  hooks.current.verify = (taskId) => stuck.has(taskId) ? stallVerify() : Promise.resolve("verified");
  hooks.current.reconcile = async (taskId) => { if (stuck.has(taskId)) await stallUntilPhaseEnds(); tracked.push(taskId); return { kind: "OBSERVED" }; };
  expect(await w.tracking.sweep({ budgetMs: 2_000 })).toEqual({ attempted: SWEEP_MAX_ROWS });
  expect(tracked.filter((id) => healthy.includes(id))).toEqual([]);
  for (const id of stuck) expect(await w.row(id)).toMatchObject({ attempts: 1, lastAttemptAt: expect.any(Number) as number });
  // The next pass (the stuck rows' one-poll wait is over): the healthy rows come first.
  w.clock.ms += 61_000;
  await w.tracking.sweep({ budgetMs: 2_000 });
  expect(tracked.slice(0, healthy.length).sort()).toEqual([...healthy].sort());
  for (const id of healthy) expect((await w.row(id))["attempts"]).toBe(0);
});

it("orders the due rows by failed attempts, then by the longest since the last attempt (round robin), whatever their keys", async () => {
  const w = await world();
  const [a, b, c] = await w.addTasks(3);
  const set = (id: string, attempts: number, lastAttemptAt: number) => w.h.store.update({ key: recoveryRowKey(id), ops: [change.set("attempts", attempts), change.set("lastAttemptAt", lastAttemptAt), change.set("nextAttemptAt", 0)] });
  await set(TASK_ID, 3, 100);
  await set(a!, 0, 900);
  await set(b!, 0, 200);
  await set(c!, 1, 50);
  const order: string[] = [];
  hooks.current.reconcile = async (taskId) => { order.push(taskId); return { kind: "OBSERVED" }; };
  await w.tracking.sweep({ budgetMs: 2_000 });
  expect(order).toEqual([b, a, c, TASK_ID]);
});

it("reads a row that changed on its last read before the rows that have been quiet for passes, so a no-CI pull request is not made to wait a whole round between its reads (beta 2026-12-13)", async () => {
  const w = await world();
  const [a, b, c] = await w.addTasks(3);
  // Last attempted: TASK_ID longest ago, then a, b, c. TASK_ID and a have been quiet; b and c changed on their last read (c is the newest of all).
  const set = (id: string, quiet: number, lastAttemptAt: number) => w.h.store.update({ key: recoveryRowKey(id), ops: [change.set("attempts", 0), change.set("quiet", quiet), change.set("lastAttemptAt", lastAttemptAt), change.set("nextAttemptAt", 0)] });
  await set(TASK_ID, 4, 10);
  await set(a!, 2, 20);
  await set(b!, 0, 30);
  await set(c!, 0, 40);
  const order: string[] = [];
  hooks.current.reconcile = async (taskId) => { order.push(taskId); return { kind: "OBSERVED" }; };
  await w.tracking.sweep({ budgetMs: 2_000 });
  expect(order).toEqual([b, c, a, TASK_ID]);
});

// Beta 2026-12-08: a row whose `/files` read failed (attempts 1) sorted behind every row with fewer attempts, eight rows were deferred every pass, and its changed files were never read again (the description said "not tested").
describe("a row whose changed files were not read is read again first (beta 2026-12-08)", () => {
  const owe = (w: Awaited<ReturnType<typeof world>>, taskId: string, attempts: number, lastAttemptAt: number) =>
    w.h.store.update({ key: recoveryRowKey(taskId), ops: [change.set("attempts", attempts), change.set("lastAttemptAt", lastAttemptAt), change.set("nextAttemptAt", 0), change.set("readState", "github_read_incomplete")] });

  it("goes first in the next pass, ahead of twelve rows that have failed less, and is read at all", async () => {
    const w = await world();
    const others = await w.addTasks(12);
    // The beta row: one failed attempt, tried just now; the rest never failed. By the fairness order alone it is the last of thirteen, and the pass reads ten.
    await owe(w, others[11]!, 1, w.clock.ms);
    const verifyOrder: string[] = [];
    hooks.current.verify = async (taskId) => { verifyOrder.push(taskId); return "verified"; };
    expect(await w.tracking.sweep({ budgetMs: 3_000 })).toEqual({ attempted: SWEEP_MAX_ROWS });
    expect(verifyOrder[0]).toBe(others[11]);
    expect(verifyOrder).toHaveLength(SWEEP_MAX_ROWS);
    // The read finished: it is no longer owed.
    expect((await w.row(others[11]!))["readState"]).toBeUndefined();
  });

  it("is read again however many other rows are deferred, pass after pass, until its read finishes", async () => {
    const w = await world();
    const others = await w.addTasks(12);
    const owed = others[11]!;
    await owe(w, owed, 1, w.clock.ms);
    let finishes = false;
    const reads: string[] = [];
    hooks.current.verify = async (taskId) => { if (taskId === owed) { reads.push(taskId); return finishes ? "verified" : "unavailable"; } return "verified"; };
    await w.tracking.sweep({ budgetMs: 3_000 });
    expect(await w.row(owed)).toMatchObject({ attempts: 2, readState: "github_read_incomplete" });
    w.clock.ms += 300_000;
    await w.tracking.sweep({ budgetMs: 3_000 });
    w.clock.ms += 300_000;
    finishes = true;
    await w.tracking.sweep({ budgetMs: 3_000 });
    expect(reads).toHaveLength(3);
    expect(await w.row(owed)).toMatchObject({ attempts: 0 });
  });

  it("reads on an allowance of its own: more requests than a plain row's half-share, from the sweep's own total", async () => {
    const w = await world();
    const others = await w.addTasks(12);
    await owe(w, others[3]!, 2, w.clock.ms);
    const allowed = new Map<string, number>();
    hooks.current.verify = async (taskId, beforeRequest) => {
      let count = 0;
      try { for (let n = 0; n < 500; n += 1) { beforeRequest(); count += 1; } } catch { /* the allowance ended */ }
      allowed.set(taskId, count);
      return "verified";
    };
    await w.tracking.sweep({ budgetMs: 3_000 });
    expect(allowed.get(others[3]!)).toBe(VERIFY_OWED_REQUESTS);
    const plain = [...allowed.entries()].filter(([taskId]) => taskId !== others[3]).map(([, count]) => count);
    expect(plain.length).toBeGreaterThan(0);
    for (const count of plain) expect(count).toBeLessThan(VERIFY_OWED_REQUESTS / 2);
  });

  it("cannot take the whole pass: only the first owed rows go before the others, the rest follow the fairness order", async () => {
    const w = await world();
    const others = await w.addTasks(5);
    for (const [index, taskId] of others.entries()) await owe(w, taskId, 7, 1_000 + index);
    await w.h.store.update({ key: recoveryRowKey(TASK_ID), ops: [change.set("nextAttemptAt", 0), change.set("attempts", 0)] });
    const order: string[] = [];
    hooks.current.verify = async (taskId) => { order.push(taskId); return "verified"; };
    await w.tracking.sweep({ budgetMs: 3_000 });
    expect(VERIFY_OWED_FIRST_MAX).toBe(1);
    // The overdue slot is second (all rows are due since 0: the first of the others in fairness order, an owed row); then the plain row (no failure, never read: fresh); the other owed rows come after it, by the fairness order.
    expect(order).toEqual([others[0], others[1], TASK_ID, ...others.slice(2)]);
  });
});

it("reads every row of the index up to DUE_SCAN_MAX before it picks, so the best due row is picked wherever its key sorts, and still tracks only SWEEP_MAX_ROWS", async () => {
  const w = await world();
  const others = await w.addTasks(120);
  const now = w.clock.ms;
  // Every row read before and quiet, except the one whose key sorts last (on the second page of the index): it is new.
  const last = [...others].sort().at(-1)!;
  for (const id of [TASK_ID, ...others]) if (id !== last) await w.h.store.update({ key: recoveryRowKey(id), ops: [change.set("lastAttemptAt", now - 600_000), change.set("quiet", 20), change.set("nextAttemptAt", now - 300_000)] });
  const order: string[] = [];
  hooks.current.reconcile = async (taskId) => { order.push(taskId); return { kind: "OBSERVED" }; };
  expect(await w.tracking.sweep({ budgetMs: 3_000 })).toEqual({ attempted: SWEEP_MAX_ROWS });
  expect(order).toHaveLength(SWEEP_MAX_ROWS);
  expect(order[0]).toBe(last);
  expect(DUE_SCAN_MAX).toBeGreaterThanOrEqual(150);
});

// D1-2 (ruling g): a task of the retired old workflow (same company, an open pull request, a WORKFLOW_MERGE_RECOVERY row, no core mark) is left exactly as it is: the sweep neither reads GitHub
// for it nor settles or deletes its row.
it("leaves an old task's row alone: no mark, the same company, an open pull request: nothing is observed, nothing is written, the row stays", async () => {
  const w = await world();
  const [old, marked] = await w.addTasks(2);
  await w.h.store.delete({ key: coreTaskMarkKey(old!) });
  const before = JSON.stringify(await w.row(old!));
  const seen: string[] = [];
  hooks.current.reconcile = async (taskId) => { seen.push(taskId); return { kind: "OBSERVED" }; };
  const writes: unknown[] = [];
  const put = vi.spyOn(w.h.store, "update"); const del = vi.spyOn(w.h.store, "delete"); const tx = vi.spyOn(w.h.store, "transact");
  // The harness task itself and the marked one are tracked; the old one is not even attempted.
  expect(await w.tracking.sweep({ budgetMs: 3_000 })).toEqual({ attempted: 2 });
  expect(seen.sort()).toEqual([TASK_ID, marked!].sort());
  expect(seen).not.toContain(old!);
  expect(JSON.stringify(await w.row(old!))).toBe(before);
  expect(await w.h.store.get(recoveryRowKey(old!))).toBeDefined();
  for (const call of [...put.mock.calls, ...del.mock.calls, ...tx.mock.calls]) writes.push(JSON.stringify(call).includes(old!) ? call : undefined);
  expect(writes.filter((call) => call !== undefined)).toEqual([]);
});

it("a wake does not skip a failing row's backoff, only lowers, and always records its time", async () => {
  const w = await world();
  const [healthy, failing, longAgo, dueNow] = await w.addTasks(4);
  const now = w.clock.ms;
  const put = (id: string, fields: Record<string, number>) => w.h.store.update({ key: recoveryRowKey(id), ops: Object.entries(fields).map(([name, value]) => change.set(name, value)) });
  await put(healthy!, { nextAttemptAt: now + 240_000, attempts: 0 });
  await put(failing!, { nextAttemptAt: now + 170_000, attempts: 3, lastAttemptAt: now - 10_000 });
  await put(longAgo!, { nextAttemptAt: now + 500_000, attempts: 3, lastAttemptAt: now - 300_000 });
  await put(dueNow!, { nextAttemptAt: now - 5_000, attempts: 3, lastAttemptAt: now - 1_000 });
  for (const id of [healthy!, failing!, longAgo!, dueNow!]) await w.tracking.wake(id);
  expect(await w.row(healthy!)).toMatchObject({ nextAttemptAt: now, lastHintAt: now });
  // Failing, last tried 10 s ago, 3 failures = a 180 s wait: the wake leaves it at its own earlier time and never moves it forward.
  expect(await w.row(failing!)).toMatchObject({ nextAttemptAt: now + 170_000, lastHintAt: now });
  expect(await w.row(longAgo!)).toMatchObject({ nextAttemptAt: now, lastHintAt: now });
  expect((await w.row(dueNow!))["nextAttemptAt"]).toBe(now - 5_000);
  // A failing row whose wait is still running is not made due by the wake; the person-initiated caller can ask for it.
  await put(failing!, { nextAttemptAt: now + 900_000, attempts: 3, lastAttemptAt: now - 10_000 });
  await w.tracking.wake(failing!);
  expect((await w.row(failing!))["nextAttemptAt"]).toBe(now + 170_000);
  await put(failing!, { nextAttemptAt: now + 900_000 });
  await wakeMergeTracking(w.h.store, failing!, now, { bypassBackoff: true });
  expect((await w.row(failing!))["nextAttemptAt"]).toBe(now);
  // A wake of a task with no tracking row, or a row of another kind, writes nothing.
  await wakeMergeTracking(w.h.store, "99999999-9999-4999-8999-999999999999", now);
  expect(await w.h.store.get(recoveryRowKey("99999999-9999-4999-8999-999999999999"))).toBeUndefined();
});

it("a hint that arrives while a pass reads the row is merged: the pass's write keeps it, for a clean pass and for a failing one", async () => {
  for (const failing of [false, true]) {
    const w = await world();
    const at = w.clock.ms;
    hooks.current.verify = async () => { w.clock.ms += 5_000; await w.tracking.wake(TASK_ID); return failing ? "unavailable" : "verified"; };
    await w.tracking.sweep({ budgetMs: 1_000 });
    const row = await w.row(TASK_ID);
    expect(row["lastHintAt"], String(failing)).toBe(at + 5_000);
    if (failing) expect(row, "failing keeps its wait").toMatchObject({ attempts: 1, nextAttemptAt: at + 5_000 + 60_000, lastAttemptAt: at + 5_000 });
    else expect(row, "clean: due again at once").toMatchObject({ attempts: 0, nextAttemptAt: at + 5_000, quiet: 0 });
  }
  // Control: no hint, the normal wait.
  const w = await world();
  const at = w.clock.ms;
  await w.tracking.sweep({ budgetMs: 1_000 });
  expect((await w.row(TASK_ID))["nextAttemptAt"]).toBe(at + 60_000);
});

it("a settle that cannot write is logged and counted, never swallowed, and the sweep goes on", async () => {
  const w = await world();
  const [other] = await w.addTasks(1);
  const update = w.h.store.update.bind(w.h.store);
  vi.spyOn(w.h.store, "update").mockImplementation(async (request) => {
    if (request.key.pk === "WORKFLOW_MERGE_RECOVERY") throw new Error("write refused");
    return update(request);
  });
  expect(await w.tracking.sweep({ budgetMs: 1_000 })).toEqual({ attempted: 2 });
  const failed = w.entries.filter((entry) => entry["event"] === "sweep.settle_failed");
  // Two attempts per row (the guarded write, then the plain one) only when the guard failed; a throw is logged once per row.
  expect(failed.map((entry) => entry["taskId"]).sort()).toEqual([TASK_ID, other].sort());
  expect(failed.every((entry) => entry["error"] === "Error" && entry["component"] === "merge_tracking")).toBe(true);
  expect(JSON.stringify(failed)).not.toContain("write refused");
});

it("rows the pass had no time for are logged as deferred", async () => {
  const w = await world();
  await w.addTasks(2);
  hooks.current.verify = async () => { w.clock.ms += 10_000; return "verified"; };
  expect(await w.tracking.sweep({ budgetMs: 1_000 })).toEqual({ attempted: 1 });
  expect(w.entries.find((entry) => entry["event"] === "sweep.rows_deferred")).toMatchObject({ deferred: 2 });
});

it("reads end before the pass does, so the settle writes of the last row always fit inside it", async () => {
  const w = await world();
  await w.addTasks(1);
  // The first row's reads end 900 ms into a 1000 ms pass: the 150 ms kept for settle writes is already inside them, so the second row is not started.
  hooks.current.verify = async () => { w.clock.ms += 900; return "verified"; };
  expect(await w.tracking.sweep({ budgetMs: 1_000 })).toEqual({ attempted: 1 });
  expect(w.entries.find((entry) => entry["event"] === "sweep.rows_deferred")).toMatchObject({ deferred: 1 });
});

/** A GitHub answer with the rate-limit headers `remaining` of `limit`, read inside the phase the way a client's fetch reads it. */
const readWithLimit = async (remaining: number, limit: number, resetAt: number): Promise<"verified"> => {
  const fetchImplementation = instrumentGithubFetch(async () => new Response("{}", { headers: { "x-ratelimit-remaining": String(remaining), "x-ratelimit-limit": String(limit), "x-ratelimit-reset": String(Math.floor(resetAt / 1000)) } }));
  await fetchImplementation("https://api.github.com/repos/acme/app/pulls/1");
  return "verified";
};

it("pauses the background sweep at the rate-limit reserve (5 % of the limit, at least 200), until X-RateLimit-Reset, and not at ten requests", async () => {
  const cases: Array<{ remaining: number; paused: boolean }> = [
    { remaining: 10, paused: true }, { remaining: 240, paused: true }, { remaining: 249, paused: true }, { remaining: 250, paused: false }, { remaining: 400, paused: false }, { remaining: 4_000, paused: false },
  ];
  for (const { remaining, paused } of cases) {
    const w = await world();
    await w.addTasks(1);
    const resetAt = Math.floor((w.clock.ms + 900_000) / 1000) * 1000;
    hooks.current.verify = () => readWithLimit(remaining, 5_000, resetAt);
    const report = await w.tracking.sweep({ budgetMs: 2_000 });
    expect(report.attempted, `remaining ${remaining}`).toBe(paused ? 1 : 2);
    expect(w.tracking.pausedUntil(), `remaining ${remaining}`).toBe(paused ? resetAt : undefined);
    if (paused) {
      expect(w.entries.find((entry) => entry["event"] === "sweep.rate_reserve")).toMatchObject({ resetAt });
      // The pause is kept, so the next pass (even a new process) does not ask GitHub again before the reset.
      expect(await w.h.store.get({ pk: companyScoped(ORG, "WORKFLOW_MERGE_SWEEP"), sk: "COOLDOWN" })).toMatchObject({ until: resetAt });
      expect(await w.tracking.sweep({ budgetMs: 2_000 })).toEqual({ attempted: 0 });
    }
  }
});

it("times every request of the sweep: method, a template without ids, status, milliseconds, rate-limit headers", async () => {
  const w = await world();
  const resetAt = Math.floor((w.clock.ms + 900_000) / 1000) * 1000;
  hooks.current.verify = () => readWithLimit(4_900, 5_000, resetAt);
  await w.tracking.sweep({ budgetMs: 1_000 });
  expect(w.entries.find((entry) => entry["event"] === "github.request")).toMatchObject({ method: "GET", pathTemplate: "/repos/:owner/:repo/pulls/:id", status: 200, remaining: 4_900, limit: 5_000, resetAt });
});

it("REVIEW (Opus W1): the reserve never falls below 200 requests, even when 5 % of the limit is less (a 1,000-request installation pauses at 150 left)", async () => {
  for (const { remaining, paused } of [{ remaining: 150, paused: true }, { remaining: 199, paused: true }, { remaining: 200, paused: false }]) {
    const w = await world();
    await w.addTasks(1);
    const resetAt = Math.floor((w.clock.ms + 900_000) / 1000) * 1000;
    hooks.current.verify = () => readWithLimit(remaining, 1_000, resetAt);
    await w.tracking.sweep({ budgetMs: 2_000 });
    expect(w.tracking.pausedUntil(), `remaining ${remaining} of 1000`).toBe(paused ? resetAt : undefined);
  }
});

// Prod 2026-12-10: a new pull request whose first pass timed out (attempts 1, `lastFailure` timeout) sorted behind about ten healthy rows that were due again every minute, and was never read again: a fresh PR stayed
// draft "checking for CI". The fewest-attempts-first order must not beat a long wait.
describe("a row that failed once is not starved by healthy rows that are due again every minute", () => {
  it("11 rows, two read per pass: the row with one timed-out attempt is read within the pass its wait passes OVERDUE_FIRST_MS", async () => {
    const w = await world();
    // Two rows fit the reads window (rowMinMs 6 s here, as on prod, against a 20 s sweep).
    const tracking = createMergeTrackingService({
      flow: w.h.deps, registry: w.registry, companyId: ORG, milestones: createMilestoneService({ store: w.h.store, now: () => w.clock.ms }), people: w.people,
      settings: fixedCodeSettings({ allowSelfApproval: true, mergeMethod: "squash", codeReviewers: [], revision: 1 }), now: () => w.clock.ms, requestScope: withGithubRequestContext, rowMinMs: 6_000, extraRows: false,
    });
    const others = await w.addTasks(10);
    const starved = others[9]!;
    const at = w.clock.ms;
    await w.h.store.update({ key: recoveryRowKey(starved), ops: [change.set("attempts", 1), change.set("lastAttemptAt", at), change.set("nextAttemptAt", at + 60_000), change.set("lastFailure", "timeout")] });
    const healthy = [TASK_ID, ...others.slice(0, 9)];
    const read: string[] = [];
    hooks.current.reconcile = async (taskId) => { read.push(taskId); return { kind: "OBSERVED" }; };
    let passes = 0;
    // A pass every 30 s: ten healthy rows, each due again a poll after it was read, and two read per pass, so the healthy rows are always due and the attempts order alone never reaches the row that failed.
    while (!read.includes(starved) && passes < 60) {
      w.clock.ms += 30_000;
      passes += 1;
      await tracking.sweep({ budgetMs: 20_000 });
      // What a busy pull request does on prod: its row is due again one poll after it was read (a change keeps it from backing off).
      for (const id of healthy) {
        const row = (await w.row(id));
        if (typeof row["lastAttemptAt"] === "number") await w.h.store.update({ key: recoveryRowKey(id), ops: [change.set("nextAttemptAt", row["lastAttemptAt"] + 60_000), change.set("quiet", 0)] });
      }
    }
    expect(read).toContain(starved);
    // Due at +60 s, overdue past the bound at +60 s + OVERDUE_FIRST_MS, so within the next pass or two (30 s apart), not never.
    expect(w.clock.ms - at).toBeLessThanOrEqual(60_000 + OVERDUE_FIRST_MS + 60_000);
  });

  it("reads the overdue rows first, the longest overdue first and at most OVERDUE_FIRST_MAX, whatever their attempts, and leaves the rest in the fairness order", async () => {
    const w = await world();
    const [a, b, c, d] = await w.addTasks(4);
    const now = w.clock.ms;
    const set = (id: string, fields: Record<string, number>) => w.h.store.update({ key: recoveryRowKey(id), ops: Object.entries(fields).map(([name, value]) => change.set(name, value)) });
    await set(TASK_ID, { attempts: 0, lastAttemptAt: 10, nextAttemptAt: now - 1_000 });
    await set(a!, { attempts: 5, lastAttemptAt: now - 900_000, nextAttemptAt: now - OVERDUE_FIRST_MS - 1_000 });
    await set(b!, { attempts: 1, lastAttemptAt: now - 900_000, nextAttemptAt: now - OVERDUE_FIRST_MS - 50_000 });
    await set(c!, { attempts: 2, lastAttemptAt: now - 900_000, nextAttemptAt: now - OVERDUE_FIRST_MS + 1_000 });
    await set(d!, { attempts: 0, lastAttemptAt: 20, nextAttemptAt: now - 5_000 });
    const order: string[] = [];
    hooks.current.reconcile = async (taskId) => { order.push(taskId); return { kind: "OBSERVED" }; };
    await w.tracking.sweep({ budgetMs: 2_000 });
    // b and a are past the bound: b (overdue the longest) first and a after one other row, whatever their attempts (beta 2026-12-14: one overdue place a pass left a quiet row 35+ minutes behind older overdue rows). The
    // others keep the fairness order: no failures (longest tried first), then c's two attempts. A row that is not that late (c) gets no place of its own.
    expect(OVERDUE_FIRST_MAX).toBe(2);
    expect(order).toEqual([b, TASK_ID, a, d, c]);
  });

  it("the overdue places cannot take the whole pass: with more rows overdue than OVERDUE_FIRST_MAX only that many go first, the longest overdue first", async () => {
    const w = await world();
    const others = await w.addTasks(3);
    const now = w.clock.ms;
    // Read before (not fresh: a fresh row goes before the overdue one, tested below).
    await w.h.store.update({ key: recoveryRowKey(TASK_ID), ops: [change.set("nextAttemptAt", now - 1_000), change.set("lastAttemptAt", now - 61_000)] });
    for (const [index, id] of others.entries()) await w.h.store.update({ key: recoveryRowKey(id), ops: [change.set("attempts", 3), change.set("lastAttemptAt", now - 600_000 + index), change.set("nextAttemptAt", now - OVERDUE_FIRST_MS - 10_000 * (3 - index))] });
    const order: string[] = [];
    hooks.current.reconcile = async (taskId) => { order.push(taskId); return { kind: "OBSERVED" }; };
    await w.tracking.sweep({ budgetMs: 2_000 });
    expect(order).toEqual([others[0], TASK_ID, others[1], others[2]]);
  });
});

describe("a row whose read alone spends the pass's whole allowance (beta 2026-12-13: ten new pull requests waited 30 minutes unread)", () => {
  /** What the bounded pass does once it is spent: every store write after it is refused. */
  const spendPassOn = (w: Awaited<ReturnType<typeof world>>, spent: { value: boolean }): void => {
    const update = w.h.store.update.bind(w.h.store);
    w.h.store.update = (async (...args: Parameters<typeof update>) => { if (spent.value) throw new PassBudgetExhausted(); return update(...args); });
  };

  it("is moved back before it is read, so the settle that cannot land does not leave it first for ever: the other rows are read in the next pass", async () => {
    const w = await world();
    await w.addTasks(3);
    const spent = { value: false };
    spendPassOn(w, spent);
    const read: string[] = [];
    let poison: string | undefined;
    hooks.current.reconcile = async (taskId) => {
      read.push(taskId);
      poison ??= taskId;
      if (taskId === poison) { spent.value = true; throw new PassBudgetExhausted(); }
      return { kind: "OBSERVED" };
    };
    await w.tracking.sweep({ budgetMs: 1_000 });
    spent.value = false;
    expect(read).toEqual([poison]);
    const claimed = await w.row(poison!);
    // It stays claimed: one failed attempt, the wait a failure gets, and why.
    expect(claimed).toMatchObject({ attempts: 1, lastFailure: "pass_allowance" });
    expect(Number(claimed["nextAttemptAt"])).toBeGreaterThan(w.clock.ms);
    expect(w.entries.some((entry) => entry["event"] === "sweep.allowance_spent" && entry["taskId"] === poison)).toBe(true);
    // The next passes read the others first; none of them waits behind the poison row.
    read.length = 0;
    await w.tracking.sweep({ budgetMs: 1_000 });
    expect(read).not.toContain(poison);
    expect(read.length).toBeGreaterThan(0);
    for (const id of read) expect(await w.row(id)).toMatchObject({ attempts: 0, lastAttemptAt: w.clock.ms });
  });

  it("is never starved: once due it is read again, and a read that finishes settles it; one that never finishes is said each time with its count", async () => {
    const w = await world();
    await w.addTasks(3);
    const spent = { value: false };
    spendPassOn(w, spent);
    let poison: string | undefined;
    let poisonFixed = false;
    const read: string[] = [];
    hooks.current.reconcile = async (taskId) => {
      read.push(taskId);
      poison ??= taskId;
      if (taskId === poison && !poisonFixed) { spent.value = true; throw new PassBudgetExhausted(); }
      return { kind: "OBSERVED" };
    };
    await w.tracking.sweep({ budgetMs: 1_000 });
    spent.value = false;
    // Still wedged when it comes due again: the healthy rows are read first, it is read after them (never skipped), claimed again, and the count goes up.
    w.clock.ms = Number((await w.row(poison!))["nextAttemptAt"]) + OVERDUE_FIRST_MS + 1;
    read.length = 0;
    await w.tracking.sweep({ budgetMs: 1_000 });
    spent.value = false;
    expect(read.at(-1)).toBe(poison);
    expect(read.length).toBe(4);
    expect(await w.row(poison!)).toMatchObject({ attempts: 2, lastFailure: "pass_allowance" });
    expect(w.entries.filter((entry) => entry["event"] === "sweep.allowance_spent" && entry["taskId"] === poison).map((entry) => entry["attempts"])).toEqual([1, 2]);
    // Its read finishes now: it settles, and the claim is gone.
    poisonFixed = true;
    w.clock.ms = Number((await w.row(poison!))["nextAttemptAt"]) + OVERDUE_FIRST_MS + 1;
    read.length = 0;
    await w.tracking.sweep({ budgetMs: 1_000 });
    expect(read).toContain(poison);
    const settled = await w.row(poison!);
    expect(settled).toMatchObject({ attempts: 0, lastAttemptAt: w.clock.ms });
    expect(settled["lastFailure"]).toBeUndefined();
  });

  it("a claim the store refuses is said, never swallowed", async () => {
    const w = await world();
    const spent = { value: true };
    spendPassOn(w, spent);
    hooks.current.reconcile = async () => { throw new PassBudgetExhausted(); };
    await w.tracking.sweep({ budgetMs: 1_000 });
    expect(w.entries.some((entry) => entry["event"] === "sweep.claim_failed" && entry["taskId"] === TASK_ID && entry["error"] === "PassBudgetExhausted")).toBe(true);
  });

  // Kills: the settle written through the pass's bounded store (beta 1214, X7: the row was ready at 8.3 minutes, `sweep.settle_failed PassBudgetExhausted` left it claimed, and the card came at 25 minutes).
  it("a read that spends the pass and still answers is settled on the store the pass is built on: no settle failure, no claim left", async () => {
    const spent = { value: false };
    const w = await world({ bounded: spent });
    hooks.current.reconcile = async () => { spent.value = true; return { kind: "OBSERVED" }; };
    const at = w.clock.ms;
    await w.tracking.sweep({ budgetMs: 1_000 });
    expect(w.entries.filter((entry) => entry["event"] === "sweep.settle_failed" || entry["event"] === "sweep.claim_failed")).toEqual([]);
    const settled = await w.row(TASK_ID);
    expect(settled).toMatchObject({ attempts: 0, lastAttemptAt: at, lastObservedAt: at });
    expect(settled["lastFailure"]).toBeUndefined();
  });

  // Kills: a review of Rovara's own test that waits for a later pass (too little time left, another asker's claim) leaving the row to the slow round robin, where it is read last and never has the time to start it.
  it("a test review that waits for a later pass has the row read again in one poll, as a fresh row; the verify is given the pass's end and the store it is built on", async () => {
    const w = await world({ bounded: { value: false } });
    const passes: Array<ChangedFilesModule.VerifyPassOptions | undefined> = [];
    hooks.current.verify = async (_taskId, _beforeRequest, pass) => { passes.push(pass); pass?.onReviewWaiting?.(); return "already"; };
    const at = w.clock.ms;
    await w.tracking.sweep({ budgetMs: 1_000 });
    expect(passes).toHaveLength(1);
    expect(passes[0]?.paidStore).toBe(w.h.store);
    expect(passes[0]?.endsAt).toBe(at + 1_000);
    const waiting = await w.row(TASK_ID);
    expect(waiting).toMatchObject({ attempts: 0, nextAttemptAt: at + 60_000, recheckAt: at + 60_000 });
    // Positive control: with no review waiting, a row read once names no recheck of its own.
    hooks.current.verify = async () => "already";
    w.clock.ms += 61_000;
    await w.tracking.sweep({ budgetMs: 1_000 });
    expect((await w.row(TASK_ID))["recheckAt"]).toBeUndefined();
  });

  it("a finished read replaces the claim: nothing of it stays on a row that was read", async () => {
    const w = await world();
    await w.tracking.sweep({ budgetMs: 1_000 });
    const done = await w.row(TASK_ID);
    expect(done).toMatchObject({ attempts: 0, lastAttemptAt: w.clock.ms });
    expect(done["lastFailure"]).toBeUndefined();
  });

  it("a row left claimed twice in a row is read alone, with the whole pass (once can be the rows before it in the same pass: it shares)", async () => {
    const w = await world();
    const [other] = await w.addTasks(1) as [string];
    await w.h.store.update({ key: recoveryRowKey(other), ops: [change.set("lastFailure", "pass_allowance"), change.set("attempts", 2)], condition: when.present() });
    await w.h.store.update({ key: recoveryRowKey(TASK_ID), ops: [change.set("attempts", 3)], condition: when.present() });
    const read: string[] = [];
    hooks.current.reconcile = async (taskId) => { read.push(taskId); return { kind: "OBSERVED" }; };
    await w.tracking.sweep({ budgetMs: 1_000 });
    expect(read).toEqual([other]);
  });
});

// Beta 2026-12-13: 126 open sessions, 94 tracking rows, 89 of them due at once; a pass read one or two rows, and each new pull request was read once, cut off by the pass's allowance (claimed: one failed attempt,
// `pass_allowance`), then sorted behind 38 old quiet rows and not read again for 30 to 75 minutes. These model 150 open pull requests with two rows read a pass, as on prod (rowMinMs 6 s, a 20 s sweep), and the old rows
// always due (more rows want a read than a pass can give).
describe("150 open pull requests, two rows read a pass", () => {
  const prodLike = (w: Awaited<ReturnType<typeof world>>) => createMergeTrackingService({
    flow: w.h.deps, registry: w.registry, companyId: ORG, milestones: createMilestoneService({ store: w.h.store, now: () => w.clock.ms }), people: w.people,
    settings: fixedCodeSettings({ allowSelfApproval: true, mergeMethod: "squash", codeReviewers: [], revision: 1 }), now: () => w.clock.ms, requestScope: withGithubRequestContext, rowMinMs: 6_000, extraRows: false, log: (entry) => w.entries.push(entry),
  });
  const set = (w: Awaited<ReturnType<typeof world>>, id: string, fields: Record<string, number | string>) => w.h.store.update({ key: recoveryRowKey(id), ops: Object.entries(fields).map(([name, value]) => change.set(name, value)) });
  /** 150 rows read before, quiet for passes, due for minutes: pull requests that wait for a person. */
  const crowd = async (w: Awaited<ReturnType<typeof world>>): Promise<string[]> => {
    const old = [TASK_ID, ...await w.addTasks(149)];
    for (const [index, id] of old.entries()) await set(w, id, { attempts: 0, quiet: 20 + (index % 7), lastAttemptAt: w.clock.ms - 600_000 - index, nextAttemptAt: w.clock.ms - 300_000 - index, lastHintAt: w.clock.ms - 900_000 });
    return old;
  };
  /** After a pass: every old row is due again (on beta the due rows outnumbered what passes read, all day). */
  const keepDue = async (w: Awaited<ReturnType<typeof world>>, old: readonly string[]) => {
    for (const id of old) await set(w, id, { nextAttemptAt: w.clock.ms - 300_000 });
  };

  it("a new pull request is read in the first pass, ahead of 150 rows that are due", async () => {
    const w = await world();
    const tracking = prodLike(w);
    await crowd(w);
    const [fresh] = await w.addTasks(1, 500) as [string];
    const read: string[] = [];
    hooks.current.reconcile = async (taskId) => { read.push(taskId); return { kind: "OBSERVED" }; };
    expect(await tracking.sweep({ budgetMs: 20_000 })).toEqual({ attempted: 2 });
    expect(read[0]).toBe(fresh);
    expect(w.entries.find((entry) => entry["event"] === "sweep.pass")).toMatchObject({ candidates: SWEEP_MAX_ROWS, fresh: 1, slots: 2, attempted: 2 });
  });

  it("a no-CI pull request is read again within a pass each time it comes due, and settles about a pass after its wait ends, not after a round of 150 rows", async () => {
    const w = await world();
    const tracking = prodLike(w);
    const old = await crowd(w);
    const pushedAt = w.clock.ms;
    const settleEnds = pushedAt + 5 * 60_000;
    const [fresh] = await w.addTasks(1, 500) as [string];
    const reads: number[] = [];
    let settledAt: number | undefined;
    // What `readCi` answers for a head with nothing reported: "look again when the wait ends" until it has ended, then the answer (no CI).
    hooks.current.reconcile = async (taskId) => {
      if (taskId !== fresh) return { kind: "OBSERVED" };
      reads.push(w.clock.ms);
      if (w.clock.ms < settleEnds) return { kind: "OBSERVED", nextAt: settleEnds };
      settledAt ??= w.clock.ms;
      return { kind: "OBSERVED" };
    };
    for (let pass = 0; pass < 15 && settledAt === undefined; pass += 1) {
      await tracking.sweep({ budgetMs: 20_000 });
      await keepDue(w, old);
      w.clock.ms += 60_000;
    }
    expect(reads[0]).toBe(pushedAt);
    expect(settledAt).toBeDefined();
    // Read in the first pass at which it was due again after the wait: within a minute (one pass) of it.
    expect(settledAt! - settleEnds).toBeLessThanOrEqual(60_000);
  });

  it("new pull requests that a pass's allowance cut off (claimed, one attempt, pass_allowance) are read before the old quiet rows", async () => {
    const w = await world();
    const tracking = prodLike(w);
    const old = await crowd(w);
    const cut = await w.addTasks(5, 500);
    for (const [index, id] of cut.entries()) await set(w, id, { attempts: 1, lastFailure: "pass_allowance", quiet: 0, lastAttemptAt: w.clock.ms - 120_000 - index, nextAttemptAt: w.clock.ms - 60_000, lastHintAt: w.clock.ms - 900_000 });
    const read: string[] = [];
    hooks.current.reconcile = async (taskId) => { read.push(taskId); return { kind: "OBSERVED" }; };
    for (let pass = 0; pass < 5; pass += 1) {
      await tracking.sweep({ budgetMs: 20_000 });
      await keepDue(w, old);
      w.clock.ms += 60_000;
    }
    // Five rows, two a pass with one of them the overdue slot (an old row): all five within five passes. Before, they waited behind every old row with no failure: 30 to 75 minutes on beta.
    expect(cut.every((id) => read.includes(id))).toBe(true);
    for (const id of cut) expect(await w.row(id)).toMatchObject({ attempts: 0 });
  });

  it("CI that finished (a webhook's wake) on an old quiet pull request is read in the next pass", async () => {
    const w = await world();
    const tracking = prodLike(w);
    const old = await crowd(w);
    const woken = old[77]!;
    // Read a minute ago and not due for minutes: the wake makes it due now (no failures, so nothing holds it back).
    await set(w, woken, { lastAttemptAt: w.clock.ms - 60_000, nextAttemptAt: w.clock.ms + 240_000 });
    await wakeMergeTracking(w.h.store, woken, w.clock.ms);
    const read: string[] = [];
    hooks.current.reconcile = async (taskId) => { read.push(taskId); return { kind: "OBSERVED" }; };
    await tracking.sweep({ budgetMs: 20_000 });
    expect(read[0]).toBe(woken);
  });

  it("beta's CI-gated pull request: read once and cut off by the allowance (claimed), then its CI finished: the webhook's wake makes it due once its one-minute failure wait ends, and that pass reads it first", async () => {
    const w = await world();
    const tracking = prodLike(w);
    await crowd(w);
    const [gated] = await w.addTasks(1, 500) as [string];
    await set(w, gated, { attempts: 1, lastFailure: "pass_allowance", quiet: 0, lastAttemptAt: w.clock.ms - 30_000, nextAttemptAt: w.clock.ms + 30_000, lastHintAt: w.clock.ms - 900_000 });
    await wakeMergeTracking(w.h.store, gated, w.clock.ms);
    const read: string[] = [];
    hooks.current.reconcile = async (taskId) => { read.push(taskId); return { kind: "OBSERVED" }; };
    w.clock.ms += 30_000;
    await tracking.sweep({ budgetMs: 20_000 });
    expect(read[0]).toBe(gated);
    expect(await w.row(gated)).toMatchObject({ attempts: 0 });
  });

  it("fresh rows cannot take every pass: at most FRESH_FIRST_MAX go first, the rest follow, and a pass still reads the longest-overdue row when it has a slot for it", async () => {
    const w = await world();
    await crowd(w);
    const fresh = await w.addTasks(4, 500);
    // Opened a moment ago (due since then, not overdue).
    for (const id of fresh) await set(w, id, { nextAttemptAt: w.clock.ms - 1_000 });
    const order: string[] = [];
    hooks.current.reconcile = async (taskId) => { order.push(taskId); return { kind: "OBSERVED" }; };
    // A poll at which the healthy overdue row keeps its slot (it gives it away every AGED_YIELD_EVERY polls: tested below).
    if (Math.floor(w.clock.ms / 60_000) % AGED_YIELD_EVERY === 0) w.clock.ms += 60_000;
    await w.tracking.sweep({ budgetMs: 3_000 });
    expect(FRESH_FIRST_MAX).toBe(2);
    // The second read is the longest-overdue old row (the aged slot), before the other fresh rows.
    expect(fresh.includes(order[0]!)).toBe(true);
    expect(fresh.includes(order[1]!)).toBe(false);
    expect(order.slice(2, 2 + FRESH_FIRST_MAX - 1).every((id) => fresh.includes(id))).toBe(true);
  });

  it("beta 2026-12-14: 200+ open rows, a new pull request every pass and four quiet rows overdue for 35 minutes: every overdue row is read within two passes, the new ones in their first pass", async () => {
    const w = await world();
    // As on beta: a row reads in about 4.5 s (two rows took 9 to 10 s of a pass's 17 s reads window), so the pass reads its two planned rows and then more while a row's minimum time is left.
    const tracking = createMergeTrackingService({
      flow: w.h.deps, registry: w.registry, companyId: ORG, milestones: createMilestoneService({ store: w.h.store, now: () => w.clock.ms }), people: w.people,
      settings: fixedCodeSettings({ allowSelfApproval: true, mergeMethod: "squash", codeReviewers: [], revision: 1 }), now: () => w.clock.ms, requestScope: withGithubRequestContext, rowMinMs: 6_000,
      log: (entry) => w.entries.push(entry),
    });
    const old = [...await crowd(w), ...await w.addTasks(60, 300)];
    for (const id of old.slice(150)) await set(w, id, { attempts: 0, quiet: 20, lastAttemptAt: w.clock.ms - 600_000, nextAttemptAt: w.clock.ms - 300_000, lastHintAt: w.clock.ms - 900_000 });
    // Read once after their no-CI wait with no time named to look again (quiet 1), due 35 minutes ago and not read since.
    const stuck = old.slice(40, 44);
    for (const [index, id] of stuck.entries()) await set(w, id, { quiet: 1, lastAttemptAt: w.clock.ms - 37 * 60_000 - index, nextAttemptAt: w.clock.ms - 35 * 60_000 - index, lastHintAt: w.clock.ms - 40 * 60_000 });
    const others = old.filter((id) => !stuck.includes(id));
    const read: string[] = [];
    const requests: number[] = [];
    hooks.current.reconcile = async (taskId, budget) => {
      read.push(taskId);
      // About 17 requests and 4.5 s a row.
      for (let n = 0; n < 17; n += 1) budget.beforeRequest();
      w.clock.ms += 4_500;
      return { kind: "OBSERVED" };
    };
    const newReadFirstPass: boolean[] = [];
    for (let pass = 0; pass < 2; pass += 1) {
      const [opened] = await w.addTasks(1, 600 + pass) as [string];
      await set(w, opened, { nextAttemptAt: w.clock.ms });
      const before = read.length;
      const passStart = w.clock.ms;
      await tracking.sweep({ budgetMs: 20_000 });
      newReadFirstPass.push(read.slice(before).includes(opened));
      requests.push((read.length - before) * 17);
      expect(w.clock.ms - passStart).toBeLessThanOrEqual(20_000);
      await keepDue(w, others);
      w.clock.ms = passStart + 60_000;
    }
    expect(stuck.filter((id) => !read.includes(id))).toEqual([]);
    expect(newReadFirstPass).toEqual([true, true]);
    // More than the two planned rows a pass, and the requests stay inside the pass's allowance.
    const passes = w.entries.filter((entry) => entry["event"] === "sweep.pass");
    expect(passes.every((entry) => (entry["attempted"] as number) > (entry["slots"] as number))).toBe(true);
    expect(requests.every((count) => count <= SWEEP_MAX_REQUESTS)).toBe(true);
  });

  it("a row past the planned ones reads on at most EXTRA_ROW_REQUESTS, and none starts once the pass has fewer than that left", async () => {
    const w = await world({ rowMinMs: 6_000, extraRows: true });
    await w.addTasks(9);
    const caps: number[] = [];
    // Each row spends what it may: the first planned row's share is half the sweep's requests, the second's the rest of its half.
    hooks.current.reconcile = async (taskId, budget) => {
      let n = 0;
      try { for (; n < SWEEP_MAX_REQUESTS; n += 1) budget.beforeRequest(); } catch { /* the row's cap */ }
      caps.push(n);
      w.clock.ms += 1_000;
      return { kind: "OBSERVED" };
    };
    await w.tracking.sweep({ budgetMs: 20_000 });
    // Two planned rows spend the whole allowance between them: no row past them starts.
    expect(caps.length).toBe(2);
    hooks.current.reconcile = async (_taskId, budget) => {
      let n = 0;
      try { for (; n < 30; n += 1) budget.beforeRequest(); } catch { /* the row's cap */ }
      caps.push(n);
      w.clock.ms += 1_000;
      return { kind: "OBSERVED" };
    };
    caps.length = 0;
    w.clock.ms += 10 * 60_000;
    await w.tracking.sweep({ budgetMs: 20_000 });
    expect(caps.length).toBeGreaterThan(2);
    expect(caps.reduce((sum, n) => sum + n, 0)).toBeLessThanOrEqual(SWEEP_MAX_REQUESTS);
    expect(EXTRA_ROW_REQUESTS).toBeLessThan(SWEEP_MAX_REQUESTS / 2);
  });

  it("REVIEW: a webhook-heavy repository (rows woken after every read) and new no-CI pull requests cannot take both slots of every pass: the longest-overdue row is still read (prod 2026-12-10)", async () => {
    const w = await world();
    const tracking = prodLike(w);
    const old = await crowd(w);
    // Due three hours ago and never read since: the row the overdue slot exists for.
    const stale = old[100]!;
    await set(w, stale, { nextAttemptAt: w.clock.ms - 3 * 3_600_000 });
    const crowdRest = old.filter((id) => id !== stale);
    // Three busy pull requests: CI events wake each of them after every read.
    const busy = old.slice(0, 3);
    for (const id of busy) await wakeMergeTracking(w.h.store, id, w.clock.ms);
    const read: string[] = [];
    const newReadFirstPass: boolean[] = [];
    hooks.current.reconcile = async (taskId) => { read.push(taskId); return { kind: "OBSERVED", nextAt: w.clock.ms + 5 * 60_000 }; };
    let passes = 0;
    while (!read.includes(stale) && passes < 10) {
      passes += 1;
      // A new pull request with no CI every pass.
      const [opened] = await w.addTasks(1, 500 + passes) as [string];
      const before = read.length;
      await tracking.sweep({ budgetMs: 20_000 });
      newReadFirstPass.push(read.slice(before).includes(opened));
      await keepDue(w, crowdRest.filter((id) => !busy.includes(id)));
      w.clock.ms += 60_000;
      for (const id of busy) await wakeMergeTracking(w.h.store, id, w.clock.ms);
    }
    // Read within AGED_YIELD_EVERY passes: the overdue slot is the second of the pass, after one fresh row, except that a healthy overdue row gives it to a second fresh row every other poll while two or more are fresh (web 2026-12-14).
    expect(read).toContain(stale);
    expect(passes).toBeLessThanOrEqual(AGED_YIELD_EVERY);
    // And every new pull request is still read in the pass it first appears in.
    expect(newReadFirstPass.every(Boolean)).toBe(true);
  });
  describe("web-started pull requests under load (beta 2026-12-14: no-CI pull requests ready 22 to 25 minutes after they opened)", () => {
    /** Writes the pull request's tracking item, as a real first read does: the row CHANGED (quiet 0, due again in one poll). */
    const writeItem = async (w: Awaited<ReturnType<typeof world>>, id: string, version: number) => {
      await w.h.store.put({ item: { pk: `DEVTASK#${id}`, sk: "MERGE_TRACKING#app#1", entityType: "MERGE_TRACKING", taskId: id, version } });
    };
    /** Opens a pull request now, as the hosted app does (its row is due from the moment it is made). */
    const open = async (w: Awaited<ReturnType<typeof world>>, from: number): Promise<string> => {
      const [id] = await w.addTasks(1, from) as [string];
      await set(w, id, { nextAttemptAt: w.clock.ms });
      return id;
    };

    it("a no-CI pull request whose first read came at once (it changed the row) is read again in the first pass after its five-minute wait ends, while new pull requests and woken old ones keep arriving", async () => {
      const w = await world();
      const tracking = prodLike(w);
      const old = await crowd(w);
      const webPr = await open(w, 500);
      const settleEnds = w.clock.ms + 5 * 60_000;
      let settledAt: number | undefined;
      let reads = 0;
      hooks.current.reconcile = async (taskId) => {
        if (taskId !== webPr) return { kind: "OBSERVED" };
        reads += 1;
        // The first read writes the item (CI pending, "is there CI here" until the wait ends) and names the end of the wait.
        if (reads === 1) { await writeItem(w, webPr, 1); return { kind: "OBSERVED", nextAt: settleEnds }; }
        if (w.clock.ms < settleEnds) return { kind: "OBSERVED", nextAt: settleEnds };
        settledAt ??= w.clock.ms;
        await writeItem(w, webPr, 2);
        return { kind: "OBSERVED" };
      };
      let opened = 0;
      for (let pass = 0; pass < 30 && settledAt === undefined; pass += 1) {
        await tracking.sweep({ budgetMs: 20_000 });
        await keepDue(w, old);
        w.clock.ms += 60_000;
        // Other runners' work: a new pull request every pass, and every other pass an old pull request whose CI finished (a webhook's wake; its last read is older than the web pull request's).
        await open(w, 600 + opened); opened += 1;
        if (opened % 2 === 0) await wakeMergeTracking(w.h.store, old[opened]!, w.clock.ms);
      }
      expect(reads).toBeGreaterThanOrEqual(2);
      expect(settledAt).toBeDefined();
      // Ready within a pass of the wait's end: about six minutes after it opened, not 22.
      expect(settledAt! - settleEnds).toBeLessThanOrEqual(60_000);
    });

    it("fresh rows are read first come, first read: a row whose wait ended first goes before rows woken later, whatever their last reads", async () => {
      const w = await world();
      const tracking = prodLike(w);
      const old = await crowd(w);
      const [waited] = await w.addTasks(1, 500) as [string];
      // Read 4 minutes ago; its wait ended 2 minutes ago.
      await set(w, waited, { quiet: 0, lastAttemptAt: w.clock.ms - 240_000, nextAttemptAt: w.clock.ms - 180_000, recheckAt: w.clock.ms - 120_000, lastHintAt: 0 });
      // Two old pull requests read an hour ago, woken a minute ago (CI finished).
      for (const id of old.slice(0, 2)) await set(w, id, { quiet: 0, lastAttemptAt: w.clock.ms - 3_600_000, lastHintAt: w.clock.ms - 60_000, nextAttemptAt: w.clock.ms - 60_000 });
      const read: string[] = [];
      hooks.current.reconcile = async (taskId) => { read.push(taskId); return { kind: "OBSERVED" }; };
      await tracking.sweep({ budgetMs: 20_000 });
      expect(read[0]).toBe(waited);
    });

    it("a wait that has not ended does not make a row fresh: it is not read ahead of fresh rows until then", async () => {
      const w = await world();
      const tracking = prodLike(w);
      await crowd(w);
      const [waiting] = await w.addTasks(1, 500) as [string];
      await set(w, waiting, { quiet: 0, lastAttemptAt: w.clock.ms - 60_000, nextAttemptAt: w.clock.ms - 1_000, recheckAt: w.clock.ms + 180_000, lastHintAt: 0 });
      const fresh = await open(w, 600);
      const read: string[] = [];
      hooks.current.reconcile = async (taskId) => { read.push(taskId); return { kind: "OBSERVED" }; };
      await tracking.sweep({ budgetMs: 20_000 });
      expect(read[0]).toBe(fresh);
      expect(read).not.toContain(waiting);
      expect(w.entries.find((entry) => entry["event"] === "sweep.pass")).toMatchObject({ fresh: 1 });
    });

    it("the end of the wait is kept on the row even when the read changed it, and when feedback asked for another poll", async () => {
      const w = await world();
      const tracking = prodLike(w);
      const [id] = await w.addTasks(1, 500) as [string];
      await set(w, id, { nextAttemptAt: w.clock.ms });
      const settleEnds = w.clock.ms + 5 * 60_000;
      hooks.current.feedback = async () => "retry";
      hooks.current.reconcile = async (taskId) => { await writeItem(w, taskId, 1); return { kind: "OBSERVED", nextAt: settleEnds }; };
      await tracking.sweep({ budgetMs: 20_000 });
      expect(await w.row(id)).toMatchObject({ quiet: 0, nextAttemptAt: w.clock.ms + 60_000, recheckAt: settleEnds });
    });

    it("a burst of fresh rows (new pull requests, finished CI) is read at two a pass every other poll; a failing overdue row still keeps the second slot every pass", async () => {
      const w = await world();
      const tracking = prodLike(w);
      const old = await crowd(w);
      const burst: string[] = [];
      for (let n = 0; n < 4; n += 1) { burst.push(await open(w, 500 + n)); w.clock.ms += 1; }
      // A poll at which the healthy overdue row gives its slot away.
      while (Math.floor(w.clock.ms / 60_000) % AGED_YIELD_EVERY !== 0) w.clock.ms += 60_000;
      for (const id of burst) await set(w, id, { nextAttemptAt: w.clock.ms - 1_000 });
      await keepDue(w, old);
      const read: string[] = [];
      hooks.current.reconcile = async (taskId) => { read.push(taskId); return { kind: "OBSERVED" }; };
      await tracking.sweep({ budgetMs: 20_000 });
      expect(read).toEqual(burst.slice(0, 2));
      // The next poll: the overdue row is second again.
      w.clock.ms += 60_000;
      await keepDue(w, old);
      read.length = 0;
      await tracking.sweep({ budgetMs: 20_000 });
      expect(read[0]).toBe(burst[2]);
      expect(old).toContain(read[1]);
      // A failing overdue row is never made to wait for a burst: at a yielding poll it is still second.
      w.clock.ms += 60_000;
      const failing = old[60]!;
      await set(w, failing, { attempts: 1, lastFailure: "github_unavailable", nextAttemptAt: w.clock.ms - 6 * 3_600_000 });
      await keepDue(w, old.filter((id) => id !== failing));
      for (const id of [await open(w, 700), await open(w, 701)]) void id;
      read.length = 0;
      await tracking.sweep({ budgetMs: 20_000 });
      expect(read[1]).toBe(failing);
    });
  });

  // Beta 2026-12-15 (E2E): X2, W9's second version and LIN each had ONE read that ran out of its own share (the verify phase took the row's 8 s, or the row was an extra one on 1.3 s), failed once (`attempts` 1,
  // `budget_exhausted` / `timeout`) and went behind every healthy row with no failure: 68 of 79 rows were due, three rows a pass were read, and each of them sat at "checking" for 25 to 47 minutes.
  describe("a row whose own share was spent is read again at the next pass (beta 2026-12-15)", () => {
    for (const failure of ["budget_exhausted", "timeout"] as const) {
      it(`${failure}: read first and alone in the pass after its failure wait, ahead of 150 due rows, and its card settles`, async () => {
        const w = await world();
        const tracking = prodLike(w);
        const old = await crowd(w);
        const [spent] = await w.addTasks(1, 500) as [string];
        await set(w, spent, { attempts: 1, lastFailure: failure, readState: "feedback_incomplete", quiet: 0, lastAttemptAt: w.clock.ms - 61_000, nextAttemptAt: w.clock.ms - 1_000, lastHintAt: w.clock.ms - 900_000 });
        const read: string[] = [];
        hooks.current.reconcile = async (taskId) => { read.push(taskId); return { kind: "OBSERVED" }; };
        await tracking.sweep({ budgetMs: 20_000 });
        expect(read[0]).toBe(spent);
        // Alone with the whole window: the row had run out of its share, so it is not given half of one again.
        expect(w.entries.find((entry) => entry["event"] === "sweep.pass")).toMatchObject({ slots: 1 });
        const done = await w.row(spent);
        expect(done).toMatchObject({ attempts: 0 });
        expect(done["readState"]).toBeUndefined();
        expect(done["lastFailure"]).toBeUndefined();
        await keepDue(w, old);
      });
    }

    it("the read that failed in its pass because the row's phase budget ended is named budget_exhausted, not runtime_unavailable, and the row is owed the prompt retry", async () => {
      const w = await world();
      const tracking = prodLike(w);
      await crowd(w);
      const [cut] = await w.addTasks(1, 500) as [string];
      hooks.current.reconcile = async (taskId) => { if (taskId === cut) throw hostReadCancelled(); return { kind: "OBSERVED" }; };
      await set(w, cut, { nextAttemptAt: w.clock.ms - 1_000 });
      await tracking.sweep({ budgetMs: 20_000 });
      expect(await w.row(cut)).toMatchObject({ attempts: 1, lastFailure: "budget_exhausted" });
      expect(w.entries.find((entry) => entry["event"] === "sweep.pass_failed" && entry["taskId"] === cut)).toMatchObject({ reason: "budget_exhausted" });
      // One minute later (its failure wait): first again, though 150 rows are due.
      w.clock.ms += 61_000;
      const read: string[] = [];
      hooks.current.reconcile = async (taskId) => { read.push(taskId); return { kind: "OBSERVED" }; };
      await tracking.sweep({ budgetMs: 20_000 });
      expect(read[0]).toBe(cut);
      expect(await w.row(cut)).toMatchObject({ attempts: 0 });
    });

    it("a row is not started on what the row before it left of the pass (beta 2026-12-15: LIN began on 1.3 s and timed out): it stays due, unclaimed, and is read first in the next pass", async () => {
      const w = await world();
      const tracking = prodLike(w);
      const [second] = await w.addTasks(1, 500) as [string];
      const read: string[] = [];
      // The first row's verify overran its slice (a model call is not ended by the phase): 14 s of the 17 s window.
      hooks.current.reconcile = async (taskId) => { read.push(taskId); if (read.length === 1) w.clock.ms += 14_000; return { kind: "OBSERVED" }; };
      const before = await w.row(second);
      await tracking.sweep({ budgetMs: 20_000 });
      expect(read).toHaveLength(1);
      expect(read).not.toContain(second);
      const untouched = await w.row(second);
      expect(untouched["attempts"] ?? 0).toBe(before["attempts"] ?? 0);
      expect(untouched["lastFailure"]).toBeUndefined();
      expect(w.entries.find((entry) => entry["event"] === "sweep.pass")).toMatchObject({ attempted: 1, deferred: 1 });
      w.clock.ms += 61_000;
      await tracking.sweep({ budgetMs: 20_000 });
      expect(read).toContain(second);
    });

    it("a row that keeps running out of its share goes back to the fairness order after SPENT_RETRIES_MAX tries, so it cannot take the first place of every pass", async () => {
      const w = await world();
      const tracking = prodLike(w);
      await crowd(w);
      const [big] = await w.addTasks(1, 500) as [string];
      await set(w, big, { attempts: SPENT_RETRIES_MAX + 1, lastFailure: "budget_exhausted", quiet: 0, lastAttemptAt: w.clock.ms - 120_000, nextAttemptAt: w.clock.ms - 1_000, lastHintAt: w.clock.ms - 900_000 });
      const read: string[] = [];
      hooks.current.reconcile = async (taskId) => { read.push(taskId); return { kind: "OBSERVED" }; };
      await tracking.sweep({ budgetMs: 20_000 });
      expect(read).not.toContain(big);
    });

    it("rows owed this retry go first at most FRESH_FIRST_MAX a pass, so a burst of them cannot hold the pass: every one is read within six passes, and so is a new pull request", async () => {
      const w = await world();
      const tracking = prodLike(w);
      const old = await crowd(w);
      const spent = await w.addTasks(5, 500);
      for (const [index, id] of spent.entries()) await set(w, id, { attempts: 1, lastFailure: "budget_exhausted", quiet: 0, lastAttemptAt: w.clock.ms - 61_000 - index, nextAttemptAt: w.clock.ms - 1_000 - index, lastHintAt: w.clock.ms - 900_000 });
      const [opened] = await w.addTasks(1, 600) as [string];
      await set(w, opened, { nextAttemptAt: w.clock.ms });
      const read: string[] = [];
      hooks.current.reconcile = async (taskId) => { read.push(taskId); return { kind: "OBSERVED" }; };
      await tracking.sweep({ budgetMs: 20_000 });
      expect(read.filter((id) => spent.includes(id)).length).toBeLessThanOrEqual(FRESH_FIRST_MAX);
      for (let pass = 0; pass < 6; pass += 1) {
        await keepDue(w, old);
        w.clock.ms += 60_000;
        await tracking.sweep({ budgetMs: 20_000 });
      }
      expect([...spent, opened].filter((id) => !read.includes(id))).toEqual([]);
    });
  });
});

// Beta 2026-12-14: 125 of 128 rows due at once, nearly all of them old test work read every five minutes for ever, at about two rows a pass; rows of closed tasks waited in the same line.
describe("old rows, finished rows and rows nothing woke (beta 2026-12-14)", () => {
  const HOUR = 3_600_000;
  const isoAgo = (w: { clock: { ms: number } }, ms: number): string => new Date(w.clock.ms - ms).toISOString();

  it("a row nothing has happened to for a day waits an hour after a pass that changed nothing, one for a week waits six hours, and a recent row keeps the quiet backoff", async () => {
    expect(idleWaitMs(HOUR)).toBe(0);
    expect(idleWaitMs(25 * HOUR)).toBe(HOUR);
    expect(idleWaitMs(8 * 24 * HOUR)).toBe(6 * HOUR);
    const w = await world();
    const [day, week, recent] = await w.addTasks(3);
    const aged = async (taskId: string, ago: number, more: Record<string, unknown> = {}) => w.h.store.update({ key: recoveryRowKey(taskId), ops: Object.entries({ createdAt: isoAgo(w, ago), ...more }).map(([name, value]) => change.set(name, value as string | number)) });
    await aged(TASK_ID, 30 * 24 * HOUR);
    await aged(day!, 25 * HOUR);
    await aged(week!, 8 * 24 * HOUR);
    await aged(recent!, 2 * HOUR);
    const at = w.clock.ms;
    await w.tracking.sweep({ budgetMs: 5_000 });
    expect((await w.row(day!))["nextAttemptAt"]).toBe(at + HOUR);
    expect((await w.row(week!))["nextAttemptAt"]).toBe(at + 6 * HOUR);
    // A row two hours old is on the quiet backoff: a minute after its first quiet pass.
    expect((await w.row(recent!))["nextAttemptAt"]).toBeLessThanOrEqual(at + 5 * 60_000);
    // An hour-long wait means the row is not due in the next passes.
    w.clock.ms += 30 * 60_000;
    const rows = await w.tracking.sweep({ budgetMs: 5_000 });
    expect(rows.attempted).toBeLessThanOrEqual(2);
    expect((await w.row(day!))["lastAttemptAt"]).toBe(at);
  });

  it("a wake (a webhook: a push, a review, a finished check, a person's press) puts an old row back on the normal pace, and a pass that changes the row records when", async () => {
    const w = await world();
    const [old] = await w.addTasks(1);
    await w.h.store.update({ key: recoveryRowKey(old!), ops: [change.set("createdAt", isoAgo(w, 10 * 24 * HOUR))] });
    await w.tracking.sweep({ budgetMs: 5_000 });
    expect((await w.row(old!))["nextAttemptAt"]).toBe(w.clock.ms + 6 * HOUR);
    w.clock.ms += 1_000;
    await wakeMergeTracking(w.h.store, old!, w.clock.ms, { pollMs: 60_000 });
    expect((await w.row(old!))["nextAttemptAt"]).toBeLessThanOrEqual(w.clock.ms);
    // The pass after the wake: the idle time counts from the wake, so the wait is the quiet backoff again, not six hours.
    w.clock.ms += 1_000;
    await w.tracking.sweep({ budgetMs: 5_000 });
    expect((await w.row(old!))["nextAttemptAt"]).toBeLessThan(w.clock.ms + HOUR);
    // A pass that changes something writes `changedAt`.
    hooks.current.reconcile = async (taskId) => { await w.h.store.update({ key: taskKey(taskId), ops: [change.set("updatedAt", "2026-12-14T10:00:00.000Z")] }); await w.h.store.put({ item: { pk: `DEVTASK#${taskId}`, sk: "MERGE_TRACKING#app#1", version: Date.now() } }); return { kind: "OBSERVED" }; };
    w.clock.ms += 5 * 60_000;
    await w.tracking.sweep({ budgetMs: 5_000 });
    expect((await w.row(old!))["changedAt"]).toBe(w.clock.ms);
  });

  it("rows of closed tasks are settled without a slot, so they never wait behind the rows that can be read", async () => {
    const w = await world({ rowMinMs: 2_000 });
    const closed = await w.addTasks(6, 0);
    for (const id of closed) await w.h.store.update({ key: taskKey(id), ops: [change.set("closedAt", "2026-12-10T10:00:00.000Z")] });
    const open = await w.addTasks(3, 20);
    const reads: string[] = [];
    // The real reconcile ends the row of a closed task (`TERMINAL`: the row goes); here it is the hook that says so.
    hooks.current.reconcile = (async (taskId: string) => { reads.push(taskId); return closed.includes(taskId) ? { kind: "TERMINAL", release: "confirmed" } : { kind: "OBSERVED" }; }) as never;
    // Two slots (the reads window holds two rows of two seconds): both go to rows that can be read, and every closed row is settled on top of them.
    expect(await w.tracking.sweep({ budgetMs: 5_000 })).toEqual({ attempted: 2 });
    const gone = (await Promise.all(closed.map(async (id) => await w.h.store.get(recoveryRowKey(id))))).filter((row) => row === undefined);
    expect(gone).toHaveLength(6);
    expect(reads.filter((id) => closed.includes(id))).toHaveLength(6);
    expect(reads.filter((id) => open.includes(id) || id === TASK_ID)).toHaveLength(2);
    expect(FINISHED_ROWS_PER_PASS).toBeGreaterThanOrEqual(6);
  });

  it("every phase of one row shares the row's kept reads, and another row has its own", async () => {
    const w = await world();
    const seen: Array<{ phase: string; taskId: string; reads: Map<string, unknown> | undefined }> = [];
    hooks.current.verify = async (taskId) => { seen.push({ phase: "verify", taskId, reads: githubRequestContext()?.rowReads }); return "verified"; };
    hooks.current.feedback = async (taskId) => { seen.push({ phase: "feedback", taskId, reads: githubRequestContext()?.rowReads }); return "unchanged"; };
    hooks.current.reconcile = async (taskId) => { seen.push({ phase: "reconcile", taskId, reads: githubRequestContext()?.rowReads }); return { kind: "OBSERVED" }; };
    await w.addTasks(1);
    await w.tracking.sweep({ budgetMs: 5_000 });
    const mine = seen.filter((entry) => entry.taskId === TASK_ID);
    expect(mine.map((entry) => entry.phase)).toEqual(["verify", "feedback", "reconcile"]);
    expect(mine[0]!.reads).toBeInstanceOf(Map);
    expect(new Set(mine.map((entry) => entry.reads)).size).toBe(1);
    const other = seen.filter((entry) => entry.taskId !== TASK_ID);
    expect(other).toHaveLength(3);
    expect(other[0]!.reads).not.toBe(mine[0]!.reads);
  });

  it("feedback is not collected again within five minutes when the row found nothing to do and nothing woke it; a wake, a collection that did something and the five minutes each bring it back", async () => {
    const w = await world({ pollMs: 1_000 });
    let calls = 0;
    let answer: "unchanged" | "collected" = "unchanged";
    hooks.current.feedback = async () => { calls += 1; return answer; };
    await w.tracking.sweep({ budgetMs: 5_000 });
    expect(calls).toBe(1);
    w.clock.ms += 10_000;
    await w.tracking.sweep({ budgetMs: 5_000 });
    expect(calls).toBe(1);
    // A webhook (a comment, a review) wakes the row: collected at once.
    await wakeMergeTracking(w.h.store, TASK_ID, w.clock.ms + 1, { pollMs: 60_000 });
    w.clock.ms += 2_000;
    await w.tracking.sweep({ budgetMs: 5_000 });
    expect(calls).toBe(2);
    w.clock.ms += 10_000;
    await w.tracking.sweep({ budgetMs: 5_000 });
    expect(calls).toBe(2);
    // Five minutes pass with no wake: collected again, as a lost webhook is.
    w.clock.ms += FEEDBACK_REUSE_MS;
    answer = "collected";
    await w.tracking.sweep({ budgetMs: 5_000 });
    expect(calls).toBe(3);
    // A collection that did something is not kept: the next pass collects again.
    w.clock.ms += 10_000;
    await w.tracking.sweep({ budgetMs: 5_000 });
    expect(calls).toBe(4);
  });
});

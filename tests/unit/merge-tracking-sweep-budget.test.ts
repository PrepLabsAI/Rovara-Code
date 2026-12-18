// W1: the merge-tracking sweep's budgets, fairness, settle and rate-limit rules. The three reads of a row (verify, feedback, reconcile) are replaced by hooks so a test can make any of them stall, fail or answer.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeDue } from "../support/merge-due.js";
import { mergeDuePk, mergeDueSk } from "../../packages/broker/src/core/merge/merge-due.js";
import { HostRateLimitError, change, companyScoped, type ReadBudget } from "@agentx/contracts";
import { host, ORG } from "../support/service-host.js";
import { TASK_ID } from "../support/merge-world.js";
import { coreTaskMarkKey } from "../../packages/broker/src/core-host/core-task-mark.js";
import { recoveryRowKey } from "../../packages/broker/src/core/merge/store.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { fixedCodeSettings } from "../../packages/broker/src/core/merge/defaults.js";
import { createMergeTrackingService, createMilestoneService, forgetFeedbackCollections, forgetRateThrottle, wakeMergeTracking, FEEDBACK_REUSE_MS, idleWaitMs, VERIFY_OWED_REQUESTS, ENROL_RESCAN_MS } from "../../packages/broker/src/services/merge-tracking.js";
import { testReviewDueKey } from "../../packages/broker/src/core/build-step/test-review-pass.js";
import type * as ChangedFilesModule from "../../packages/broker/src/core/build-step/changed-files.js";
import type * as FeedbackServiceModule from "../../packages/broker/src/core/pr-feedback/service.js";
import type * as MergeTrackingModule from "../../packages/broker/src/core/merge/merge-tracking.js";
import { PassBudgetExhausted } from "../../packages/broker/src/core/sessions/sweep.js";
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

// Batch GH: the rate-limit pace is kept in the process, by company, as the old throttle mark was: each test starts with none.
beforeEach(() => { hooks.current = {}; forgetFeedbackCollections(); forgetRateThrottle(); });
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
    requestScope: withGithubRequestContext, log: (entry) => entries.push(entry), rowMinMs: options.rowMinMs ?? 0, ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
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
  expect(await w.tracking.sweep({ budgetMs: 1_000 })).toMatchObject({ attempted: 1 });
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


// Beta 2026-12-08: a row whose `/files` read failed (attempts 1) sorted behind every row with fewer attempts, eight rows were deferred every pass, and its changed files were never read again (the description said "not tested").
describe("a row whose changed files were not read is read again first (beta 2026-12-08)", () => {
  const owe = (w: Awaited<ReturnType<typeof world>>, taskId: string, attempts: number, lastAttemptAt: number) =>
    w.h.store.update({ key: recoveryRowKey(taskId), ops: [change.set("attempts", attempts), change.set("lastAttemptAt", lastAttemptAt), change.set("nextAttemptAt", 0), change.set("readState", "github_read_incomplete")] });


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

  it("reads on an allowance of its own: never fewer than VERIFY_OWED_REQUESTS, and never fewer than a plain row's verify gets (C2: each job's own requests)", async () => {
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
    const owed = allowed.get(others[3]!)!;
    expect(owed).toBeGreaterThanOrEqual(VERIFY_OWED_REQUESTS);
    const plain = [...allowed.entries()].filter(([taskId]) => taskId !== others[3]).map(([, count]) => count);
    expect(plain.length).toBeGreaterThan(0);
    for (const count of plain) expect(owed).toBeGreaterThanOrEqual(count);
  });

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
  expect(await w.tracking.sweep({ budgetMs: 3_000 })).toMatchObject({ attempted: 2 });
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
    // Batch MR: a verify that did not finish is the job's own shortfall: due one poll after the pass began (`ownRetryAt`), so the next pass reads it.
    if (failing) expect(row, "failing keeps its wait").toMatchObject({ attempts: 1, nextAttemptAt: at + 60_000, lastAttemptAt: at + 5_000, lastFailure: "verify_unfinished" });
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
  // C2: a settle is one transaction of the row and its due entry (the claim before it is too, and is let through).
  const transact = w.h.store.transact.bind(w.h.store);
  vi.spyOn(w.h.store, "transact").mockImplementation(async (items) => {
    if (JSON.stringify(items).includes("WORKFLOW_MERGE_RECOVERY") && JSON.stringify(items).includes("\"quiet\"")) throw new Error("write refused");
    return transact(items);
  });
  expect(await w.tracking.sweep({ budgetMs: 1_000 })).toMatchObject({ attempted: 2 });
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
  expect(await w.tracking.sweep({ budgetMs: 1_000 })).toMatchObject({ attempted: 1 });
  expect(w.entries.find((entry) => entry["event"] === "sweep.rows_deferred")).toMatchObject({ deferred: 2 });
});

it("reads end before the pass does, so the settle writes of the last row always fit inside it", async () => {
  const w = await world();
  await w.addTasks(1);
  // The first row's reads end 900 ms into a 1000 ms pass: the 150 ms kept for settle writes is already inside them, so the second row is not started.
  hooks.current.verify = async () => { w.clock.ms += 900; return "verified"; };
  expect(await w.tracking.sweep({ budgetMs: 1_000 })).toMatchObject({ attempted: 1 });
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
    // Each case is a fresh process (Batch GH: the rate-limit pace is kept in the process).
    forgetRateThrottle();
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
      expect(await w.tracking.sweep({ budgetMs: 2_000 })).toMatchObject({ attempted: 0 });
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

describe("a row whose read alone spends the pass's whole allowance (beta 2026-12-13: ten new pull requests waited 30 minutes unread)", () => {


  it("a claim the store refuses is said, never swallowed, and the row is not read without it", async () => {
    const w = await world();
    const transact = w.h.store.transact.bind(w.h.store);
    vi.spyOn(w.h.store, "transact").mockImplementation(async (items) => { if (JSON.stringify(items).includes("job_cut")) throw new PassBudgetExhausted(); return transact(items); });
    const read: string[] = [];
    hooks.current.reconcile = async (taskId) => { read.push(taskId); return { kind: "OBSERVED" }; };
    await w.tracking.sweep({ budgetMs: 1_000 });
    expect(w.entries.some((entry) => entry["event"] === "sweep.claim_failed" && entry["taskId"] === TASK_ID && entry["error"] === "PassBudgetExhausted")).toBe(true);
    expect(read).toEqual([]);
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

  // Kills (Lane R, E2E-C r3): the merge job starting a review of Rovara's own test in its own window (put off on almost every pass, cards on "Checking" for 20 to 40 minutes), and a job that re-reads its row every pass for a
  // review it does not ask (each such visit is a slot taken from the other rows). The job only puts the task on the review pass's list; that pass wakes the row when the answer is kept.
  it("the verify is given the store the pass is built on and the review pass's list, never an end to start a review by; the row keeps its normal wait", async () => {
    const w = await world({ bounded: { value: false } });
    const passes: Array<ChangedFilesModule.VerifyPassOptions | undefined> = [];
    hooks.current.verify = async (_taskId, _beforeRequest, pass) => { passes.push(pass); await pass?.reviewsOwed?.(); return "already"; };
    const at = w.clock.ms;
    await w.tracking.sweep({ budgetMs: 1_000 });
    expect(passes).toHaveLength(1);
    expect(passes[0]?.paidStore).toBe(w.h.store);
    expect(passes[0]?.endsAt).toBeUndefined();
    expect(passes[0]?.onReviewWaiting).toBeUndefined();
    expect(passes[0]?.onReviewAsked).toBeUndefined();
    // On the review pass's list, written to the store the pass is built on.
    expect(await w.h.store.get(testReviewDueKey(ORG, TASK_ID))).toMatchObject({ entityType: "TEST_REVIEWS_DUE", companyId: ORG, taskId: TASK_ID, dueAt: at });
    // The row is not put back for a review: its normal wait, in the timed band (Batch GH: the quiet band, when the read found nothing new), no recheck of its own.
    const read = await w.row(TASK_ID);
    expect(read).toMatchObject({ attempts: 0 });
    expect(read["nextAttemptAt"]).toBeGreaterThanOrEqual(at + 60_000);
    expect(read["recheckAt"]).toBeUndefined();
    expect(read["dueSk"]).toBe(mergeDueSk(Number(read["quiet"]) > 0 ? "Q" : "T", read["nextAttemptAt"] as number, TASK_ID));
  });

  it("a finished read replaces the claim: nothing of it stays on a row that was read", async () => {
    const w = await world();
    await w.tracking.sweep({ budgetMs: 1_000 });
    const done = await w.row(TASK_ID);
    expect(done).toMatchObject({ attempts: 0, lastAttemptAt: w.clock.ms });
    expect(done["lastFailure"]).toBeUndefined();
  });

});

// Beta 2026-12-13: 126 open sessions, 94 tracking rows, 89 of them due at once; a pass read one or two rows, and each new pull request was read once, cut off by the pass's allowance (claimed: one failed attempt,
// `pass_allowance`), then sorted behind 38 old quiet rows and not read again for 30 to 75 minutes. These model 150 open pull requests with two rows read a pass, as on prod (rowMinMs 6 s, a 20 s sweep), and the old rows
// always due (more rows want a read than a pass can give).
describe("150 open pull requests, two rows read a pass", () => {
  const prodLike = (w: Awaited<ReturnType<typeof world>>) => createMergeTrackingService({
    flow: w.h.deps, registry: w.registry, companyId: ORG, milestones: createMilestoneService({ store: w.h.store, now: () => w.clock.ms }), people: w.people,
    settings: fixedCodeSettings({ allowSelfApproval: true, mergeMethod: "squash", codeReviewers: [], revision: 1 }), now: () => w.clock.ms, requestScope: withGithubRequestContext, rowMinMs: 6_000, log: (entry) => w.entries.push(entry),
  });
  const set = (w: Awaited<ReturnType<typeof world>>, id: string, fields: Record<string, number | string>) => w.h.store.update({ key: recoveryRowKey(id), ops: Object.entries(fields).map(([name, value]) => change.set(name, value)) });
  /** 150 rows read before, quiet for passes, due for minutes: pull requests that wait for a person. */
  const crowd = async (w: Awaited<ReturnType<typeof world>>): Promise<string[]> => {
    const old = [TASK_ID, ...await w.addTasks(149)];
    for (const [index, id] of old.entries()) await set(w, id, { attempts: 0, quiet: 20 + (index % 7), lastAttemptAt: w.clock.ms - 600_000 - index, nextAttemptAt: w.clock.ms - 300_000 - index, lastHintAt: w.clock.ms - 900_000 });
    return old;
  };

  it("a new pull request is read in the first pass, ahead of 150 rows that are due (C2: the publish step enrols it in the woken band)", async () => {
    const w = await world();
    const tracking = prodLike(w);
    const old = await crowd(w);
    for (const id of old) await makeDue(w.h.store, ORG, id, Number((await w.h.store.get(recoveryRowKey(id)))!["nextAttemptAt"]), "T");
    const [fresh] = await w.addTasks(1, 500) as [string];
    await makeDue(w.h.store, ORG, fresh, w.clock.ms, "W");
    await w.h.store.put({ item: { pk: companyScoped(ORG, "MERGE_DUE_ENROL"), sk: "STATE", done: true, at: w.clock.ms } });
    const read: string[] = [];
    hooks.current.reconcile = async (taskId) => { read.push(taskId); return { kind: "OBSERVED" }; };
    expect(await tracking.sweep({ budgetMs: 20_000 })).toMatchObject({ attempted: 2 });
    expect(read[0]).toBe(fresh);
    expect(w.entries.find((entry) => entry["event"] === "sweep.pass")).toMatchObject({ fresh: 1, slots: 1, attempted: 2 });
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


  describe("web-started pull requests under load (beta 2026-12-14: no-CI pull requests ready 22 to 25 minutes after they opened)", () => {
    /** Writes the pull request's tracking item, as a real first read does: the row CHANGED (quiet 0, due again in one poll). */
    const writeItem = async (w: Awaited<ReturnType<typeof world>>, id: string, version: number) => {
      await w.h.store.put({ item: { pk: `DEVTASK#${id}`, sk: "MERGE_TRACKING#app#1", entityType: "MERGE_TRACKING", taskId: id, version } });
    };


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

    // E2E-C r2 (2026-12-17, S1): a read 57 s before the end of the no-CI wait used to put the row one poll on (at + 60 s), just past the next pass, and the result came two minutes after the wait ended.
    it("a wait that ends sooner than the row's own poll is due EXACTLY at its end, and the first pass at or after it reads the row", async () => {
      const w = await world();
      const tracking = prodLike(w);
      const [id] = await w.addTasks(1, 500) as [string];
      await set(w, id, { nextAttemptAt: w.clock.ms });
      const start = w.clock.ms;
      const settleEnds = start + 57_000;
      const reads: number[] = [];
      hooks.current.reconcile = async (taskId) => { if (taskId === id) reads.push(w.clock.ms); return { kind: "OBSERVED", ...(w.clock.ms < settleEnds ? { nextAt: settleEnds } : {}) }; };
      await tracking.sweep({ budgetMs: 20_000 });
      expect(reads).toEqual([start]);
      const row = await w.row(id);
      expect(row).toMatchObject({ recheckAt: settleEnds });
      expect(row["dueSk"]).toBe(mergeDueSk("W", settleEnds, id));
      // A pass a second before the end does not read it (its answer cannot have changed); the pass at the end does.
      w.clock.ms = settleEnds - 1_000;
      await tracking.sweep({ budgetMs: 20_000 });
      expect(reads).toEqual([start]);
      w.clock.ms = settleEnds;
      await tracking.sweep({ budgetMs: 20_000 });
      expect(reads).toEqual([start, settleEnds]);
    });

  });

  // Beta 2026-12-15 (E2E): X2, W9's second version and LIN each had ONE read that ran out of its own share (the verify phase took the row's 8 s, or the row was an extra one on 1.3 s), failed once (`attempts` 1,
  // `budget_exhausted` / `timeout`) and went behind every healthy row with no failure: 68 of 79 rows were due, three rows a pass were read, and each of them sat at "checking" for 25 to 47 minutes.
  describe("a row whose own share was spent is read again at the next pass (beta 2026-12-15)", () => {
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

describe("C2: rows the due index keeps consistent", () => {
  const entries = async (w: Awaited<ReturnType<typeof world>>) => (await w.h.store.query({ pk: mergeDuePk(ORG) })).items.map((item) => String(item["sk"]));

  it("rows of closed tasks are ended by their job (the row and its entry, in one write) in the same pass as the open rows due beside them", async () => {
    const w = await world();
    const closed = await w.addTasks(3, 40);
    const open = await w.addTasks(2, 60);
    hooks.current.reconcile = (async (taskId: string) => (closed.includes(taskId) ? { kind: "TERMINAL", release: "confirmed" } : { kind: "OBSERVED" })) as never;
    await w.tracking.sweep({ budgetMs: 5_000 });
    for (const id of closed) expect(await w.h.store.get(recoveryRowKey(id))).toBeUndefined();
    for (const id of [TASK_ID, ...open]) expect(Number((await w.h.store.get(recoveryRowKey(id)))!["lastAttemptAt"])).toBe(w.clock.ms);
    // Every entry left is named by a row, and every row names one.
    const left = await entries(w);
    expect(left.sort()).toEqual((await Promise.all([TASK_ID, ...open].map(async (id) => (await w.h.store.get(recoveryRowKey(id)))!["dueSk"] as string))).sort());
  });

  it("a closed task's end that the store refuses (a throw) leaves the row, its claim and its entry together, and the next job ends them", async () => {
    const w = await world();
    hooks.current.reconcile = (async () => ({ kind: "TERMINAL", release: "confirmed" })) as never;
    const transact = w.h.store.transact.bind(w.h.store);
    let refuse = true;
    vi.spyOn(w.h.store, "transact").mockImplementation(async (items) => { if (refuse && items.some((item) => item.kind === "delete" && item.key.pk === "WORKFLOW_MERGE_RECOVERY")) throw new Error("refused"); return transact(items); });
    await w.tracking.sweep({ budgetMs: 5_000 });
    const row = (await w.h.store.get(recoveryRowKey(TASK_ID)))!;
    expect(await entries(w)).toEqual([row["dueSk"]]);
    refuse = false;
    w.clock.ms = Number(row["nextAttemptAt"]);
    await w.tracking.sweep({ budgetMs: 5_000 });
    expect(await w.h.store.get(recoveryRowKey(TASK_ID))).toBeUndefined();
    expect(await entries(w)).toEqual([]);
  });

  it("a row whose task is not this company's core task loses its entry and stops naming it, together, and nothing else of it is written", async () => {
    const w = await world();
    await w.tracking.sweep({ budgetMs: 5_000 });
    const before = (await w.h.store.get(recoveryRowKey(TASK_ID)))!;
    await w.h.store.delete({ key: coreTaskMarkKey(TASK_ID) });
    w.clock.ms = Number(before["nextAttemptAt"]);
    await w.tracking.sweep({ budgetMs: 5_000 });
    const after = (await w.h.store.get(recoveryRowKey(TASK_ID)))!;
    expect(after["dueSk"]).toBeUndefined();
    expect({ ...after, dueSk: before["dueSk"] }).toEqual(before);
    expect(await entries(w)).toEqual([]);
  });

  it("a row an older release wrote with no entry after the company's enrolment finished is enrolled within ENROL_RESCAN_MS and a pass", async () => {
    const w = await world();
    await w.tracking.sweep({ budgetMs: 5_000 });
    expect((await w.h.store.get({ pk: companyScoped(ORG, "MERGE_DUE_ENROL"), sk: "STATE" }))?.["done"]).toBe(true);
    // An older release's publish step: the row alone.
    const [late] = await w.addTasks(1, 80) as [string];
    w.clock.ms += 10 * 60_000;
    await w.tracking.sweep({ budgetMs: 5_000 });
    expect((await w.h.store.get(recoveryRowKey(late)))!["dueSk"]).toBeUndefined();
    w.clock.ms += ENROL_RESCAN_MS;
    await w.tracking.sweep({ budgetMs: 5_000 });
    expect((await w.h.store.get(recoveryRowKey(late)))!["dueSk"]).toBeDefined();
    expect(Number((await w.h.store.get(recoveryRowKey(late)))!["lastAttemptAt"] ?? 0)).toBeGreaterThan(0);
  });

  it("a no-CI pull request is read again no later than the first pass after each named wait ends, ahead of 150 rows due in the timed band", async () => {
    const w = await world({ rowMinMs: 6_000 });
    const crowd = await w.addTasks(150, 100);
    for (const id of crowd) await makeDue(w.h.store, ORG, id, w.clock.ms - 300_000, "T");
    await makeDue(w.h.store, ORG, TASK_ID, w.clock.ms, "W");
    await w.h.store.put({ item: { pk: companyScoped(ORG, "MERGE_DUE_ENROL"), sk: "STATE", done: true, at: w.clock.ms } });
    const reads: Array<[string, number]> = [];
    // The pull request's read names when its "is there CI here" answer changes by itself: five minutes on, each time.
    hooks.current.reconcile = async (taskId) => { reads.push([taskId, w.clock.ms]); return taskId === TASK_ID ? { kind: "OBSERVED", nextAt: w.clock.ms + 5 * 60_000 } : { kind: "OBSERVED" }; };
    const start = w.clock.ms;
    for (let pass = 0; pass < 16; pass += 1) {
      w.clock.ms = start + pass * 60_000;
      await w.tracking.sweep({ budgetMs: 20_000 });
    }
    const own = reads.filter(([taskId]) => taskId === TASK_ID).map(([, at]) => at - start);
    // Read at once, then never later than the first pass at or after the end of the wait its last read named (it may be read sooner, at its own poll): never behind the 150 timed rows.
    expect(own[0]).toBe(0);
    expect(own.length).toBeGreaterThanOrEqual(4);
    for (let index = 1; index < own.length; index += 1) expect(own[index]! - own[index - 1]!).toBeLessThanOrEqual(5 * 60_000);
    // The 150 timed rows are each read at most once in those 16 passes (a pass runs one or two jobs): the pull request's reads are not theirs.
    expect(reads.filter(([taskId]) => taskId !== TASK_ID).length).toBeLessThanOrEqual(2 * 16);
  });
});

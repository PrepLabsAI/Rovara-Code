// Batch MR (E2E-C r6, INV6): in a 40-task burst in one company, 10 of 40 cards went final 20.6 to 25 minutes after their pull request opened. The time went to the gaps between merge-job visits: a job whose verify did not finish
// (`verify_unfinished`) or that was cut (`pass_allowance`, `job_cut`) is the job's OWN shortfall, yet its row waited one poll times its failures in a row (1+2+3+4+5 minutes), and a wake that carried news (a webhook, a kept
// test review) did not shorten that wait.
//
// What these show:
//   1. The wait after the job's own shortfall is one poll (for `OWN_SHORTFALL_FAST_MAX` failures in a row, then it grows again), recorded as `lastFailure` on the settle path; a code host's rate limit and a real error still
//      wait one poll times their failures; a wake after the job's own shortfall makes the row due one poll after its last attempt (never sooner), after a real error at the end of its growing wait.
//   2. On the DEPLOYED composition (`createBrokerCoreServices`: per-PR jobs, the real due index, reconcile, standing, Check, the `test-reviews` pass and its wake) under the REAL per-company runner (`runPerCompany`, the jobs'
//      own share floors), 40 pull requests opened within 3 minutes in one company, with mixed verify outcomes (0 to 6 visits that do not finish, some a verify slow enough to cut the job before its commit) and owed reviews of
//      Rovara's own tests: every card is final in under 20 minutes of simulated time. On the code before this change the same burst has cards over 20 minutes.
//      Batch TR (E2E-C r16c7): the reviews take what beta measured (9 to 15 s for a 14 to 20 KB prompt, 18 to 25 s for a 26 KB one), the review pass has its deployed budget (50 s on the 60 s function) and runs at the same
//      time as the merge pass, and a review starts only under the real rules (its call cap covers its estimate); still every card is final in under 20 minutes and no call is started that its time cannot cover.
import { appendFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HostRateLimitError, change, companyScoped, type CodeHost } from "@agentx/contracts";
import { host, ORG } from "../support/service-host.js";
import { TASK_ID } from "../support/merge-world.js";
import { coreTaskMarkKey } from "../../packages/broker/src/core-host/core-task-mark.js";
import { recoveryRowKey } from "../../packages/broker/src/core/merge/store.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { linkedChangeRequestStep } from "../../packages/broker/src/core/proof/revert/linked-change-requests.js";
import { mergeDueEnrolment, mergeDueEntryOf, mergeDueMoveItems } from "../../packages/broker/src/core/merge/merge-due.js";
import { createBrokerCoreServices, sweepLogEntryOf } from "../../packages/broker/src/aws/core-job-services.js";
import { COMMIT_RESERVE_MS, OWN_SHORTFALL_FAST_MAX, RATE_RESERVE_MIN, RATE_RESERVE_SHARE, ROW_MIN_MS, failureWaitMs, forgetFeedbackCollections, forgetRateThrottle, isOwnShortfall, wakeMergeTracking } from "../../packages/broker/src/services/merge-tracking.js";
import { TEST_REVIEW_COMMIT_MARGIN_MS, TEST_REVIEW_START_MIN_MS, reviewCallEstimateMs, reviewCallFits } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { CORE_JOBS, MORE_BATCHES_MAX, companyShareMinMs, companyStartMinMs, rotationAt, runPerCompany } from "../../packages/broker/src/core-host/jobs.js";
import { createCoreHostApp, scheduleEventOf, scheduledJobBudgetMs } from "../../packages/broker/src/core-host/index.js";
import { CORE_BROKER_TIMEOUT_SECONDS } from "@agentx/contracts";
import { createOwnerTaskAccess } from "../../packages/broker/src/core/task-flow/access.js";
import { FAKE_COMPANY, createFakeWorld } from "../support/core-host-fakes.js";
import type * as ChangedFilesModule from "../../packages/broker/src/core/build-step/changed-files.js";
import { githubRequestContext } from "../../packages/broker/src/plugins/code-host/github/request-context.js";

/** The simulated burst: per task its verify (visits that do not finish, how long a visit takes, a first visit slow enough to cut the job) and its owed reviews; what each merge visit saw. */
const sim = vi.hoisted(() => ({
  on: false,
  clock: { ms: 0 },
  pending: [] as Array<{ t: number; resolve: () => void }>,
  pumping: false,
  tasks: new Map<string, { failVisits: number; verifyMs: number; slowFirstMs: number; visits: number; owed: number; reviewMs: number; promptBytes?: number; keptAt?: number; asked: number; cuts?: number; putOff?: number }>(),
  /** Batch TR: every review call started: its cap (the time left less the commit margin) and its estimate. */
  starts: [] as Array<{ taskId: string; capMs: number; estimateMs: number }>,
  /** The last merge visit of each task: when, and whether it read a verified change with no review owed (a visit that can make the card final). */
  lastVisit: new Map<string, { at: number; ok: boolean }>(),
  /**
   * Batch GH: GitHub's request limit, as the installation's hourly window: each merge visit costs `cold` requests the first time its pull request is read and `warm` after (the r3/r7 measures: about 35 and 17), is refused
   * (GitHub's rate-limit answer) when fewer are left, and tells the sweep what is left after it (GitHub's rate-limit headers). Off: no limit, as before.
   */
  github: { on: false, limit: 0, remaining: 0, resetAt: 0, windowMs: 3_600_000, cold: 35, warm: 17, minRemaining: Number.POSITIVE_INFINITY, refused: 0, spent: 0, read: new Set<string>() },
}));

/** One merge visit's GitHub requests against the installation's window (`sim.github`): refused with GitHub's rate-limit answer when fewer are left; otherwise counted on the job's own allowance and told to the sweep. */
function spendGithub(taskId: string, beforeRequest: (() => void) | undefined): void {
  const g = sim.github;
  while (sim.clock.ms >= g.resetAt) { g.remaining = g.limit; g.resetAt += g.windowMs; }
  const cost = g.read.has(taskId) ? g.warm : g.cold;
  if (g.remaining < cost) { g.refused += 1; throw new HostRateLimitError(g.resetAt); }
  g.read.add(taskId);
  g.remaining -= cost;
  g.spent += cost;
  g.minRemaining = Math.min(g.minRemaining, g.remaining);
  for (let n = 0; n < cost; n += 1) beforeRequest?.();
  githubRequestContext()?.onRateLimit?.({ remaining: g.remaining, limit: g.limit, resetAt: g.resetAt });
}

/** Sleeps `ms` of simulated time (a review's model call): the clock moves to the earliest sleeper's end once every runnable task reached its own sleep, so the pass's lanes run at the same time as on the deployed function. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { sim.pending.push({ t: sim.clock.ms + ms, resolve }); pump(); });
}
function pump(): void {
  if (sim.pumping) return;
  sim.pumping = true;
  setImmediate(() => setImmediate(() => {
    sim.pumping = false;
    if (sim.pending.length === 0) return;
    sim.pending.sort((left, right) => left.t - right.t);
    const next = sim.pending.shift()!;
    sim.clock.ms = Math.max(sim.clock.ms, next.t);
    next.resolve();
    if (sim.pending.length > 0) pump();
  }));
}

vi.mock("../../packages/broker/src/core/build-step/changed-files.js", async (importOriginal) => {
  const real = await importOriginal<typeof ChangedFilesModule>();
  return {
    ...real,
    // The merge job's verify: it takes its time, does not finish for the task's first `failVisits` visits (the code host's files not read within the job's share), and puts a task that owes reviews on the review pass's list.
    verifyPublishedChanges: async (deps: Parameters<typeof real.verifyPublishedChanges>[0], task: { taskId: string }, beforeRequest?: () => void, pass: ChangedFilesModule.VerifyPassOptions = {}) => {
      const entry = sim.on ? sim.tasks.get(task.taskId) : undefined;
      if (entry === undefined) return await real.verifyPublishedChanges(deps, task as never, beforeRequest, pass);
      const at = sim.clock.ms;
      if (sim.github.on) spendGithub(task.taskId, beforeRequest);
      // The verify's own reads take simulated time as a sleep (jobs that run at once overlap, as on the deployed function).
      await sleep(entry.visits === 0 ? entry.slowFirstMs || entry.verifyMs : entry.verifyMs);
      entry.visits += 1;
      if (entry.visits <= entry.failVisits) { sim.lastVisit.set(task.taskId, { at, ok: false }); return "unavailable"; }
      if (entry.owed > 0 && pass.reviewsOwed !== undefined) await pass.reviewsOwed();
      sim.lastVisit.set(task.taskId, { at, ok: entry.owed === 0 });
      // The simulation keeps no review rows, so the real verify would read every task's reviews as never kept and put it on the review pass's list on every visit: it is told the simulated state instead (a task that owes
      // nothing has its reviews settled), as the kept row would say.
      const owedOnly = pass.reviewsOwed === undefined ? pass : { ...pass, reviewsOwed: async () => { if (entry.owed > 0) await pass.reviewsOwed!(); } };
      return await real.verifyPublishedChanges(deps, task as never, beforeRequest, owedOnly);
    },
    // The review pass's one entry: the owed reviews one after another, each started only under the real rules (`TEST_REVIEW_START_MIN_MS` before `endsAt`, and Batch TR's: the call's cap covers the estimate from its prompt), each a
    // model call of `reviewMs`, cut at its cap when slower (kept as cut short, asked again by a later pass).
    reviewOwedTestsOfTask: async (_deps: unknown, task: { taskId: string }, pass: ChangedFilesModule.VerifyPassOptions) => {
      const entry = sim.tasks.get(task.taskId);
      if (entry === undefined || entry.owed === 0) return "settled";
      let asked = 0;
      while (entry.owed > 0) {
        const estimateMs = reviewCallEstimateMs(entry.promptBytes ?? 16_000);
        if (pass.endsAt !== undefined && (pass.endsAt - sim.clock.ms < TEST_REVIEW_START_MIN_MS || !reviewCallFits(pass.endsAt, sim.clock.ms, estimateMs))) { entry.putOff = (entry.putOff ?? 0) + 1; pass.onReviewNeedsTime?.(); pass.onReviewWaiting?.(); break; }
        const capMs = pass.endsAt === undefined ? Number.POSITIVE_INFINITY : pass.endsAt - sim.clock.ms - TEST_REVIEW_COMMIT_MARGIN_MS;
        sim.starts.push({ taskId: task.taskId, capMs, estimateMs });
        asked += 1;
        if (entry.reviewMs > capMs) { await sleep(capMs); entry.cuts = (entry.cuts ?? 0) + 1; break; }
        await sleep(entry.reviewMs);
        entry.owed -= 1;
        entry.asked += 1;
        if (entry.owed === 0) entry.keptAt = sim.clock.ms;
      }
      return asked > 0 ? "reviewed" : "waiting";
    },
  };
});

beforeEach(() => { forgetFeedbackCollections(); forgetRateThrottle(); Object.assign(sim, { on: false, pending: [], pumping: false, starts: [] }); sim.tasks.clear(); sim.lastVisit.clear(); Object.assign(sim.github, { on: false, minRemaining: Number.POSITIVE_INFINITY, refused: 0, spent: 0, read: new Set<string>() }); });

const MINUTE = 60_000;
const STORE_OP_MS = 40;
const idOf = (n: number): string => `${String(n + 10).padStart(4, "0")}0000-0000-4000-8000-000000000000`;

describe("the wait after a failed merge job", () => {
  it("is one poll for the job's own shortfall (up to OWN_SHORTFALL_FAST_MAX in a row, then it grows again), one poll times the failures for a code host's limit or a real error", () => {
    for (const reason of ["verify_unfinished", "pass_allowance", "budget_exhausted", "request_cap", "job_cut"]) {
      expect(isOwnShortfall(reason), reason).toBe(true);
      for (let attempts = 1; attempts <= OWN_SHORTFALL_FAST_MAX; attempts += 1) expect(failureWaitMs(MINUTE, attempts, reason)).toBe(MINUTE);
      expect(failureWaitMs(MINUTE, OWN_SHORTFALL_FAST_MAX + 1, reason)).toBe(2 * MINUTE);
      expect(failureWaitMs(MINUTE, OWN_SHORTFALL_FAST_MAX + 100, reason)).toBe(15 * MINUTE);
    }
    for (const reason of ["rate_limited", "github_unavailable", "timeout", "forbidden", "unknown", undefined]) {
      expect(isOwnShortfall(reason), String(reason)).toBe(false);
      expect([1, 2, 3, 5].map((attempts) => failureWaitMs(MINUTE, attempts, reason))).toEqual([MINUTE, 2 * MINUTE, 3 * MINUTE, 5 * MINUTE]);
      expect(failureWaitMs(MINUTE, 40, reason)).toBe(15 * MINUTE);
    }
  });
});

describe("more merge batches in a run (runPerCompany `again`)", () => {
  const job = CORE_JOBS.find((entry) => entry.name === "merge-tracking")!;
  /** Companies whose passes each take `ms` of a simulated clock and say they still have rows due while `due` is above 0 (each pass runs `per` of them). */
  function run(companies: Record<string, { due: number; per: number; ms: number; throws?: boolean }>, budgetMs = 20_000) {
    const clock = { ms: 0 };
    const calls: Array<{ companyId: string; at: number; share: number }> = [];
    const work = async (companyId: string, share: number): Promise<Record<string, unknown>> => {
      const entry = companies[companyId]!;
      calls.push({ companyId, at: clock.ms, share });
      if (entry.throws === true && calls.filter((call) => call.companyId === companyId).length > 1) throw new Error("x");
      clock.ms += Math.min(share, entry.ms);
      const attempted = Math.min(entry.due, entry.per);
      entry.due -= attempted;
      return { attempted, complete: entry.due === 0, ...(entry.due > 0 && attempted > 0 ? { moreDue: true } : {}) };
    };
    return { calls, clock, go: () => runPerCompany(Object.keys(companies), work, { rotation: 0, budgetMs, nowMs: () => clock.ms, minShareMs: companyShareMinMs(job), minStartMs: companyStartMinMs(job), again: job.moreDue! }) };
  }

  it("the merge job asks for more batches only on its pass's own `moreDue`", () => {
    expect(job.moreDue!({ moreDue: true, complete: false })).toBe(true);
    expect(job.moreDue!({ complete: false, attempted: 3 })).toBe(false);
    expect(CORE_JOBS.filter((entry) => entry.moreDue !== undefined).map((entry) => entry.name)).toEqual(["merge-tracking"]);
  });

  it("a company with rows still due gets more batches from the time left, its report counting every batch's jobs; one with none due gets none", async () => {
    const r = run({ org_a: { due: 30, per: 8, ms: 4_000 }, org_b: { due: 2, per: 8, ms: 1_000 } });
    const reports = await r.go();
    expect(r.calls.filter((call) => call.companyId === "org_b")).toHaveLength(1);
    expect(r.calls.filter((call) => call.companyId === "org_a").length).toBeGreaterThan(1);
    const a = reports.find((entry) => entry.companyId === "org_a")!;
    expect(a.report).toMatchObject({ batches: r.calls.filter((call) => call.companyId === "org_a").length, attempted: 30 });
    expect(a.report!["batches"]).toBeGreaterThan(2);
    // Never past the run's budget, and no batch begins with less than a whole job's least time left.
    for (const call of r.calls.slice(2)) expect(20_000 - call.at).toBeGreaterThanOrEqual(ROW_MIN_MS);
    expect(r.clock.ms).toBeLessThanOrEqual(20_000);
  });

  it("no more batches when a company was deferred (it was deferred for want of a whole job's least time, so none is left for a batch)", async () => {
    const r = run({ org_a: { due: 30, per: 8, ms: 9_000 }, org_b: { due: 30, per: 8, ms: 9_000 }, org_c: { due: 30, per: 8, ms: 9_000 }, org_d: { due: 30, per: 8, ms: 9_000 } });
    const reports = await r.go();
    expect(reports.some((entry) => entry.outcome === "deferred")).toBe(true);
    expect(r.calls).toHaveLength(new Set(r.calls.map((call) => call.companyId)).size);
  });

  it("two companies with rows due share the time left in turn; a batch that throws ends that company's batches only", async () => {
    const r = run({ org_a: { due: 40, per: 4, ms: 2_000, throws: true }, org_b: { due: 40, per: 4, ms: 2_000 } });
    const reports = await r.go();
    expect(r.calls.filter((call) => call.companyId === "org_a")).toHaveLength(2);
    expect(r.calls.filter((call) => call.companyId === "org_b").length).toBeGreaterThan(2);
    expect(reports.find((entry) => entry.companyId === "org_a")).toMatchObject({ outcome: "ran", report: { attempted: 4 } });
    // At most MORE_BATCHES_MAX more each.
    expect(r.calls.filter((call) => call.companyId === "org_b").length).toBeLessThanOrEqual(1 + MORE_BATCHES_MAX);
  });
});

describe("the host gives the merge job more batches", () => {
  it("a scheduled merge run calls the company's pass again while it says rows are still due, within the run's time, and reports every batch", async () => {
    const world = createFakeWorld();
    let calls = 0;
    const app = createCoreHostApp({
      modules: world.modules, context: () => world.context(), nowMs: () => world.clock.now, servedCompanies: async () => [FAKE_COMPANY],
      runtime: () => ({
        callbackSigningKey: Buffer.alloc(32, 7), access: createOwnerTaskAccess(), repositoryGrantKey: Buffer.alloc(32, 5), repositoryCredential: async () => ({ token: "unused" }), now: () => new Date(world.clock.now), log: () => undefined,
        ciReporting: { honest: true as const, ciMode: () => "their_ci_fix" as const },
        services: () => ({ "session-sweep": { pass: async () => ({}) }, "notify-deliver": { pass: async () => ({}) }, "admission-hold-sweep": { pass: async () => ({}) }, "merge-tracking": { pass: async () => { calls += 1; world.clock.now += 3_000; return { attempted: 4, complete: false, ...(calls < 3 ? { moreDue: true } : {}) }; } } }),
      }),
    });
    const result = await app.handleScheduledJob(scheduleEventOf(CORE_JOBS.find((entry) => entry.name === "merge-tracking")!), { remainingMs: 30_000 }) as { companies: Array<{ report: Record<string, unknown> }> };
    expect(calls, JSON.stringify(result)).toBe(3);
    expect(result.companies[0]!.report).toMatchObject({ batches: 3, attempted: 12 });
  });
});

describe("the test reviews pass's lines reach the deployed log", () => {
  it("`test_review.pass` keeps its counts and `test_review.look_failed` its task and error class; free text is dropped", () => {
    expect(sweepLogEntryOf({ component: "test_review_pass", event: "test_review.pass", due: 7, looked: 6, reviewed: 4, waiting: 1, left: 1, message: "free text" })).toEqual({ component: "test_review_pass", event: "test_review.pass", due: 7, looked: 6, reviewed: 4, waiting: 1, left: 1 });
    expect(sweepLogEntryOf({ component: "test_review_pass", event: "test_review.look_failed", taskId: "t1", error: "TypeError", detail: { a: 1 } })).toEqual({ component: "test_review_pass", event: "test_review.look_failed", taskId: "t1", error: "TypeError" });
  });
});

describe("a merge job's own shortfall, on one row", () => {
  async function world() {
    const w = await host();
    w.h.deps.codeHosts = w.registry;
    const codeHost = w.registry.get("code-host", "github") as CodeHost;
    return { ...w, codeHost };
  }
  /** A code host whose changed files never end (every verify spends its allowance and does not finish). */
  const endless = (codeHost: CodeHost): void => {
    let pages = 0;
    codeHost.fileAtRevision = async () => undefined;
    codeHost.changedFiles = async () => { pages += 1; return { files: Array.from({ length: 30 }, (_, n) => ({ path: `docs/f${String(pages)}-${String(n)}/intro.md`, status: "modified" as const, additions: 1, deletions: 1, patch: "-old\n+new" })), nextPage: 2 }; };
  };
  const rowOf = async (w: Awaited<ReturnType<typeof world>>) => (await w.h.store.get(recoveryRowKey(TASK_ID)))!;

  it("a verify that did not finish is read again one poll later, three times in a row, and the settle records why (`lastFailure`)", async () => {
    const w = await world();
    endless(w.codeHost);
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const at = w.clock.ms;
      await w.tracking.sweep();
      const row = await rowOf(w);
      expect(row).toMatchObject({ attempts: attempt, lastFailure: "verify_unfinished", readState: "github_read_incomplete", nextAttemptAt: at + MINUTE });
      w.clock.ms = row["nextAttemptAt"] as number;
    }
  });

  it("a real error (the code host answers 500) still backs off: one poll times its failures in a row", async () => {
    const w = await world();
    vi.spyOn(w.codeHost, "changeRequestStatus").mockRejectedValue(new Error("HTTP 503"));
    for (const [attempt, wait] of [[1, 1], [2, 2], [3, 3], [4, 4]] as const) {
      const at = w.clock.ms;
      await w.tracking.sweep();
      const row = await rowOf(w);
      expect(row["attempts"]).toBe(attempt);
      expect(isOwnShortfall(row["lastFailure"])).toBe(false);
      expect(row["nextAttemptAt"]).toBe(at + wait * MINUTE);
      w.clock.ms = row["nextAttemptAt"] as number;
    }
  });

  it("a code host's rate limit still pauses the sweep and the row waits at least until the limit resets", async () => {
    const w = await world();
    const until = w.clock.ms + 10 * MINUTE;
    vi.spyOn(w.codeHost, "changeRequestStatus").mockRejectedValue(new HostRateLimitError(until));
    await w.tracking.sweep();
    expect(w.tracking.pausedUntil()).toBe(until);
    const row = await rowOf(w);
    expect(row["lastFailure"]).toBe("rate_limited");
    expect(row["nextAttemptAt"]).toBeGreaterThanOrEqual(until);
  });

  /** The row as a failed job (or a claim a job never settled) left it: `attempts` failures in a row, the last for `lastFailure`, due one poll times its failures after its last attempt, in the timed band. */
  async function failing(w: Awaited<ReturnType<typeof world>>, lastFailure: string, attempts: number): Promise<number> {
    const lastAttemptAt = w.clock.ms;
    const waitEnd = lastAttemptAt + attempts * MINUTE;
    const row = await rowOf(w);
    expect((await w.h.store.transact(mergeDueMoveItems({ companyId: ORG, taskId: TASK_ID, fromSk: row["dueSk"] as string | undefined, to: { band: "T", atMs: waitEnd }, ops: [change.set("attempts", attempts), change.set("lastAttemptAt", lastAttemptAt), change.set("nextAttemptAt", waitEnd), change.set("lastFailure", lastFailure)] }).items)).applied).toBe(true);
    return lastAttemptAt;
  }

  for (const reason of ["verify_unfinished", "job_cut", "pass_allowance"]) {
    it(`a wake that carries news after the job's own shortfall (${reason}) skips what is left of its wait: due one poll after its last attempt, never sooner`, async () => {
      const w = await world();
      const lastAttemptAt = await failing(w, reason, 4);
      // A webhook 10 s after the last attempt: due one poll after it (the minimum), not four polls.
      await wakeMergeTracking(w.h.store, TASK_ID, lastAttemptAt + 10_000);
      expect(mergeDueEntryOf((await rowOf(w))["dueSk"])).toMatchObject({ band: "W", atMs: lastAttemptAt + MINUTE });
      expect((await rowOf(w))["nextAttemptAt"]).toBe(lastAttemptAt + MINUTE);
      // A wake two polls after it: due at once.
      await wakeMergeTracking(w.h.store, TASK_ID, lastAttemptAt + 2 * MINUTE);
      expect(mergeDueEntryOf((await rowOf(w))["dueSk"])!.atMs).toBeLessThanOrEqual(lastAttemptAt + 2 * MINUTE);
    });
  }

  for (const reason of ["github_unavailable", "rate_limited", "forbidden", "unknown"]) {
    it(`a wake after a real error or a code host's limit (${reason}) keeps the growing wait`, async () => {
      const w = await world();
      const lastAttemptAt = await failing(w, reason, 4);
      await wakeMergeTracking(w.h.store, TASK_ID, lastAttemptAt + 10_000);
      expect(mergeDueEntryOf((await rowOf(w))["dueSk"])!.atMs).toBe(lastAttemptAt + 4 * MINUTE);
      expect((await rowOf(w))["nextAttemptAt"]).toBe(lastAttemptAt + 4 * MINUTE);
    });
  }

  it("a wake that comes while a job runs, the job then failing for a real error: the row keeps its growing wait (the wake saw only the claim's `job_cut`)", async () => {
    const w = await world();
    const lastBefore = await failing(w, "github_unavailable", 3);
    // Due now (its wait over), in the timed band.
    const row = await rowOf(w);
    w.clock.ms = lastBefore + 3 * MINUTE;
    expect((await w.h.store.transact(mergeDueMoveItems({ companyId: ORG, taskId: TASK_ID, fromSk: row["dueSk"] as string, to: { band: "T", atMs: w.clock.ms }, ops: [change.set("nextAttemptAt", w.clock.ms)] }).items)).applied).toBe(true);
    vi.spyOn(w.codeHost, "changeRequestStatus").mockImplementation(async () => { await wakeMergeTracking(w.h.store, TASK_ID, w.clock.ms + 5_000); throw new Error("HTTP 503"); });
    await w.tracking.sweep();
    const after = await rowOf(w);
    expect(after).toMatchObject({ attempts: 4, lastFailure: "github_unavailable" });
    const due = mergeDueEntryOf(after["dueSk"])!;
    expect(due.band).toBe("T");
    expect(due.atMs).toBeGreaterThanOrEqual((after["lastAttemptAt"] as number) + 4 * MINUTE);
  });

  it("a row no job has read yet (a new pull request) is taken before every other due row, however many are due before it; once read it waits its turn", async () => {
    const w = await world();
    const others = Array.from({ length: 12 }, (_, n) => idOf(n));
    const meta = (await w.h.store.get(taskKey(TASK_ID)))!;
    for (const [index, id] of others.entries()) {
      await w.h.store.put({ item: { ...meta, ...taskKey(id), taskId: id } });
      await w.h.store.put({ item: { ...(await w.h.store.get(coreTaskMarkKey(TASK_ID)))!, ...coreTaskMarkKey(id), taskId: id } });
      await w.h.store.put({ item: { ...recoveryRowKey(id), entityType: "WORKFLOW_MERGE_RECOVERY", kind: "tracking", taskId: id, nextAttemptAt: 0, attempts: 0, lastAttemptAt: 1 } });
      expect((await w.h.store.transact(mergeDueMoveItems({ companyId: ORG, taskId: id, fromSk: undefined, to: { band: index % 2 === 0 ? "W" : "T", atMs: w.clock.ms - 60 * MINUTE + index } }).items)).applied).toBe(true);
    }
    // The world's own task: a row no job has read, its entry in the timed band (no mark), then woken by its webhook: the wake moves it to the woken band with the first-read mark, due last of all.
    const row = await rowOf(w);
    await w.h.store.update({ key: recoveryRowKey(TASK_ID), ops: [change.remove("lastAttemptAt")] });
    expect((await w.h.store.transact(mergeDueMoveItems({ companyId: ORG, taskId: TASK_ID, fromSk: row["dueSk"] as string | undefined, to: { band: "T", atMs: w.clock.ms + MINUTE } }).items)).applied).toBe(true);
    await wakeMergeTracking(w.h.store, TASK_ID, w.clock.ms);
    // Batch GH: in the first-read band, with the mark.
    expect((await w.h.store.query({ pk: companyScoped(ORG, "MERGE_DUE"), sk: { op: "beginsWith", prefix: "F#" } })).items.find((item) => item["taskId"] === TASK_ID)?.["firstRead"]).toBe(true);
    // The order the pass claims its rows in (a claim is the transaction that writes the claim's `job_cut`).
    const claimed: string[] = [];
    const transact = w.h.store.transact.bind(w.h.store);
    vi.spyOn(w.h.store, "transact").mockImplementation(async (items) => {
      const first = items[0];
      if (first?.kind === "update" && JSON.stringify(first.ops).includes("job_cut")) claimed.push(JSON.stringify(first.key));
      return await transact(items);
    });
    await w.tracking.sweep({ budgetMs: 20_000 });
    // The new row was claimed first, before the twelve rows due an hour earlier, and its entry no longer has the mark.
    expect(claimed.length).toBeGreaterThan(1);
    expect(claimed[0]).toBe(JSON.stringify(recoveryRowKey(TASK_ID)));
    expect(typeof (await rowOf(w))["lastAttemptAt"]).toBe("number");
    expect((await w.h.store.query({ pk: companyScoped(ORG, "MERGE_DUE"), sk: { op: "beginsWith", prefix: "" } })).items.filter((item) => item["firstRead"] === true)).toEqual([]);
  });

  it("a wake never makes a row due later than its own next attempt", async () => {
    const w = await world();
    const lastAttemptAt = await failing(w, "github_unavailable", 4);
    // The row's own next attempt brought forward (a person's press, say): a background wake does not push it back to the end of the failure wait.
    const row = await rowOf(w);
    expect((await w.h.store.transact(mergeDueMoveItems({ companyId: ORG, taskId: TASK_ID, fromSk: row["dueSk"] as string, to: { band: "T", atMs: lastAttemptAt + MINUTE }, ops: [change.set("nextAttemptAt", lastAttemptAt + MINUTE)] }).items)).applied).toBe(true);
    await wakeMergeTracking(w.h.store, TASK_ID, lastAttemptAt + 10_000);
    expect(mergeDueEntryOf((await rowOf(w))["dueSk"])!.atMs).toBe(lastAttemptAt + MINUTE);
  });
});

/** `open` pull requests in one company, each a task with its own head and green CI, not yet tracked: `openPr` writes the tracking row and its due entry as the publish step does, when the pull request opens. Store calls take simulated time. */
async function burstWorld(open: number, tracked = false, background = 0) {
  const w = await host();
  w.h.deps.codeHosts = w.registry;
  const meta = (await w.h.store.get(taskKey(TASK_ID)))!;
  const ids = [TASK_ID];
  const backgroundIds: string[] = [];
  for (let n = 0; n < open - 1 + background; n += 1) {
    const id = idOf(n);
    const model = w.world.prs[0]!.model;
    const branch = `agentx/${id}`;
    const head = model.commit(branch, { [`src/t${String(n)}.ts`]: `export const t = ${String(n)};\n` });
    const { cr } = model.reconcile({ sourceBranch: branch, targetBranch: "main", title: `Task ${String(n)}` });
    model.setChecks(head, [{ name: "unit", state: "completed", conclusion: "success", required: false, url: "", runId: String(100 + n) }]);
    const workflow = JSON.parse(JSON.stringify(meta["workflow"])) as { taskId: string; pullRequests: Array<Record<string, unknown>> };
    const pullRequests = workflow.pullRequests.map((pr) => ({ ...pr, number: Number(cr.id), headSha: head, url: model.crUrl(cr.id) }));
    await w.h.store.put({ item: { ...meta, ...taskKey(id), taskId: id, sessionId: `ses_${String(n).padStart(20, "0")}`, workflow: { ...workflow, taskId: id, pullRequests } } });
    await w.h.store.transact([linkedChangeRequestStep({ hostKind: "github", repositoryAddress: "https://github.com/acme/app", changeRequestId: cr.id, repositoryId: "app", number: Number(cr.id), url: model.crUrl(cr.id), taskId: id, workspaceId: "ws-1", candidateDigest: "c".repeat(64), createdAt: new Date(w.clock.ms).toISOString() })!]);
    await w.h.store.put({ item: { ...(await w.h.store.get(coreTaskMarkKey(TASK_ID)))!, ...coreTaskMarkKey(id), taskId: id } });
    (n < open - 1 ? ids : backgroundIds).push(id);
  }
  // Batch GH: `background` open pull requests of earlier work (E2E-C r7: about 190), read before, woken by webhooks, quiet for three hours; their next safety-net reads are spread over the coming hour.
  const ago = w.clock.ms - 3 * 3_600_000;
  for (const [index, id] of backgroundIds.entries()) {
    await w.h.store.put({ item: { ...recoveryRowKey(id), entityType: "WORKFLOW_MERGE_RECOVERY", kind: "tracking", taskId: id, createdAt: new Date(ago).toISOString(), changedAt: ago, nextAttemptAt: 0, attempts: 0, quiet: 5, lastAttemptAt: w.clock.ms - 30 * MINUTE, lastHintAt: ago, lastHintKind: "pull_request" } });
    expect((await w.h.store.transact(mergeDueMoveItems({ companyId: ORG, taskId: id, fromSk: undefined, to: { band: "T", atMs: w.clock.ms + Math.floor((index * 60 * MINUTE) / backgroundIds.length) } }).items)).applied).toBe(true);
  }
  // `tracked`: rows already read before (quiet, due an hour on), as open pull requests that a webhook wakes.
  if (tracked) for (const [index, id] of ids.entries()) {
    await w.h.store.put({ item: { ...recoveryRowKey(id), entityType: "WORKFLOW_MERGE_RECOVERY", kind: "tracking", taskId: id, nextAttemptAt: 0, attempts: 0, quiet: 3, lastAttemptAt: 1, lastHintAt: 1, lastHintKind: "pull_request" } });
    expect((await w.h.store.transact(mergeDueMoveItems({ companyId: ORG, taskId: id, fromSk: undefined, to: { band: "T", atMs: w.clock.ms + 60 * MINUTE + index } }).items)).applied).toBe(true);
  }
  await w.h.store.put({ item: { pk: companyScoped(ORG, "MERGE_DUE_ENROL"), sk: "STATE", done: true, at: w.clock.ms } });
  for (const method of ["get", "getMany", "query", "put", "update", "delete", "transact"] as const) {
    const original = (w.h.store[method] as (...args: unknown[]) => Promise<unknown>).bind(w.h.store);
    // A store call is a sleep of simulated time: the jobs that run at once overlap their calls, as on the deployed function (several jobs at once; a shared clock that adds every call would make them run one after another).
    (w.h.store as unknown as Record<string, unknown>)[method] = async (...args: unknown[]) => { if (sim.on) await sleep(STORE_OP_MS); else w.clock.ms += STORE_OP_MS; return await original(...args); };
  }
  // Every line is stamped with the simulated time it was logged at (a job's "merge job cost" line is logged at its end).
  const lines: Array<Record<string, unknown>> = [];
  const services = createBrokerCoreServices({ companyId: ORG, flow: w.h.flow, registry: w.registry, ciMode: async () => "their_ci_fix" as const, people: w.people, summary: { facts: w.sessions.deps.facts, cost: w.sessions.deps.cost }, notification: { companyOf: async () => ORG }, now: () => new Date(w.clock.ms), log: (entry) => { lines.push({ ...entry, loggedAt: w.clock.ms }); } });
  sim.clock = w.clock;
  return { ...w, ids, backgroundIds, lines, services };
}

/** A pull request opens: the publish step writes the task's tracking row and its due entry in one commit (`publish.ts` `trackingRowItems`), then GitHub's webhook wakes the row. */
async function openPr(w: Awaited<ReturnType<typeof burstWorld>>, taskId: string, at: number): Promise<void> {
  const due = mergeDueEnrolment(ORG, taskId, at);
  const now = new Date(at).toISOString();
  expect((await w.h.store.transact([{ kind: "put", item: { ...recoveryRowKey(taskId), entityType: "WORKFLOW_MERGE_RECOVERY", taskId, kind: "tracking", createdAt: now, updatedAt: now, attempts: 0, nextAttemptAt: at, ...due.rowFields } }, ...due.items])).applied).toBe(true);
  await wakeMergeTracking(w.h.store, taskId, at);
}

/** The deployed budget of a scheduled job's run (core-host/app.ts `scheduledJobBudgetMs` on the broker's own timeout): 20 s for the merge pass, Batch TR: 50 s for the review pass. */
const deployedBudgetMs = (name: string): number => scheduledJobBudgetMs(CORE_JOBS.find((entry) => entry.name === name)!, 50_000, CORE_BROKER_TIMEOUT_SECONDS * 1_000);

/**
 * The minute's two scheduled jobs for this one company, each under the real per-company runner, its own share floor and its deployed budget, at the same time as on the deployed function: the merge jobs, and the review pass 20 s on (the
 * worst case for a review kept this minute).
 */
async function minute(w: Awaited<ReturnType<typeof burstWorld>>, begun: number): Promise<{ mergePassMs: number }> {
  let mergePassMs = 0;
  w.clock.ms = Math.max(w.clock.ms, begun);
  await Promise.all(([["merge-tracking", 0], ["test-reviews", 20_000]] as const).map(async ([name, offset]) => {
    const job = CORE_JOBS.find((entry) => entry.name === name)!;
    if (offset > 0) await sleep(offset);
    const at = w.clock.ms;
    // As the host runs it (core-host/app.ts `handleScheduledJob`): the job's floors and, for the merge job, more batches while its pass says rows are still due.
    await runPerCompany([ORG], async (_companyId, leftMs) => ({ ...(await w.services[name].pass({ budgetMs: leftMs })) }), { rotation: rotationAt(job.trigger, w.clock.ms), budgetMs: deployedBudgetMs(name), nowMs: () => w.clock.ms, minShareMs: companyShareMinMs(job), minStartMs: companyStartMinMs(job), ...(job.moreDue === undefined ? {} : { again: job.moreDue }) });
    if (name === "merge-tracking") mergePassMs = w.clock.ms - at;
  }));
  return { mergePassMs };
}

describe("Batch MR: 40 pull requests opened within 3 minutes in one company", () => {
  it("a pass that reads more of what was due keeps to its company's share: with a 12 s share among several companies, no job starts once less than a whole job's least time is left, and the pass ends by its share", async () => {
    const w = await burstWorld(40, true);
    for (const taskId of w.ids) sim.tasks.set(taskId, { failVisits: 0, verifyMs: 300, slowFirstMs: 0, visits: 0, owed: 0, reviewMs: 0, asked: 0 });
    for (const taskId of w.ids) await wakeMergeTracking(w.h.store, taskId, w.clock.ms);
    sim.on = true;
    const begun = w.clock.ms;
    await w.services["merge-tracking"].pass({ budgetMs: 12_000 });
    const jobs = w.lines.filter((entry) => entry["event"] === "merge job cost");
    expect(jobs.length).toBeGreaterThan(0);
    for (const job of jobs.slice(1)) expect((job["loggedAt"] as number) - (job["ms"] as number) - begun).toBeLessThanOrEqual(12_000 - ROW_MIN_MS);
    expect(w.clock.ms - begun).toBeLessThanOrEqual(12_000);
    expect(new Set(jobs.map((job) => job["taskId"])).size).toBe(jobs.length);
  }, 300_000);

  it("mixed verify outcomes (0 to 6 visits that do not finish, slow verifies that cut the job) and owed reviews: every card is final in under 20 minutes, under the real per-company runner", async () => {
    const w = await burstWorld(40);
    const start = w.clock.ms;
    const openedAt = new Map<string, number>();
    for (const [index, taskId] of w.ids.entries()) {
      // Mixed: 0 to 6 verify visits that do not finish (the job's own shortfall, `verify_unfinished`); verifies of 3 to 7 s, so a job takes 5 to 9 s as on the deployed function (E2E-C r3 measured 3.5 to 17 s a job; with
      // verifies of 0.4 to 4 s the pass looked twice as fast as it is); every 8th a first verify slow enough to cut the job before its commit (put back, hotfix H);
      // every 3rd owes 2 to 4 reviews of Rovara's own tests; Batch TR: 9 to 15 s each for a 14 to 20 KB prompt, and every 4th of those a 26 KB prompt of 18 to 25 s (E2E-C r16c7's measurements).
      const large = index % 12 === 9;
      sim.tasks.set(taskId, { failVisits: index % 7, verifyMs: 3_000 + (index % 5) * 1_000, slowFirstMs: index % 8 === 5 ? 20_000 - COMMIT_RESERVE_MS - 1_000 : 0, visits: 0, owed: index % 3 === 0 ? 2 + ((index / 3) % 3) : 0, reviewMs: large ? 18_000 + (index % 8) * 1_000 : 9_000 + (index % 7) * 1_000, promptBytes: large ? 26_433 : 14_000 + (index % 7) * 1_000, asked: 0 });
      // Opened within 3 minutes: one every 4.5 s.
      openedAt.set(taskId, start + index * 4_500);
    }
    sim.on = true;
    const finalAt = new Map<string, number>();
    const opened = new Set<string>();
    let mostJobs = 0;
    let longestPassMs = 0;
    for (let n = 0; n < 30 && finalAt.size < w.ids.length; n += 1) {
      const begun = Math.max(w.clock.ms, start + n * MINUTE);
      // Every pull request opened by now: GitHub's webhook wakes its row (the woken band) at its open time.
      for (const [taskId, at] of openedAt) if (!opened.has(taskId) && at <= begun) { opened.add(taskId); await openPr(w, taskId, at); }
      const from = w.lines.length;
      const { mergePassMs } = await minute(w, begun);
      // The pass keeps to its 20 s (its company's whole share here): no job starts once less than a whole job's least time is left (the simulated slow verify ignores its phase's own time, so a job begun late may end past
      // the pass; the real verify stops at its share). It never runs a row twice.
      const jobs = w.lines.slice(from).filter((entry) => entry["event"] === "merge job cost");
      const ran = jobs.map((entry) => String(entry["taskId"]));
      longestPassMs = Math.max(longestPassMs, mergePassMs);
      // (A batch begins only while a whole job's least time is left; its first job starts after the batch's own reads of its due index: a second at most.)
      for (const job of jobs) expect((job["loggedAt"] as number) - (job["ms"] as number) - begun).toBeLessThanOrEqual(20_000 - ROW_MIN_MS + 1_000);
      expect(new Set(ran).size, JSON.stringify(ran)).toBe(ran.length);
      mostJobs = Math.max(mostJobs, ran.length);
      // Final: a merge job that committed after a visit that read a verified change with every review kept.
      for (const line of w.lines.slice(from).filter((entry) => entry["event"] === "merge job cost")) {
        const taskId = String(line["taskId"]);
        const visit = sim.lastVisit.get(taskId);
        const outcome = line["outcome"];
        if (finalAt.has(taskId) || visit === undefined || !visit.ok || (outcome !== "committed" && outcome !== "no_commit")) continue;
        finalAt.set(taskId, line["loggedAt"] as number);
      }
    }
    // The first merge visit after each pull request opened (the GitHub "Rovara" Check starts with it).
    const firstVisit = w.ids.map((taskId) => { const first = w.lines.find((line) => line["event"] === "merge job cost" && line["taskId"] === taskId && (line["loggedAt"] as number) >= openedAt.get(taskId)!); return first === undefined ? Number.NaN : Number((((first["loggedAt"] as number) - openedAt.get(taskId)!) / MINUTE).toFixed(2)); });
    const firstSorted = [...firstVisit].sort((left, right) => left - right);
    const minutes = w.ids.map((taskId) => Number((((finalAt.get(taskId) ?? Number.NaN) - openedAt.get(taskId)!) / MINUTE).toFixed(2)));
    const sorted = [...minutes].sort((left, right) => left - right);
    const median = (sorted[19]! + sorted[20]!) / 2;
    const failures = w.lines.filter((line) => line["event"] === "sweep.pass_failed").reduce<Record<string, number>>((counts, line) => ({ ...counts, [String(line["reason"])]: (counts[String(line["reason"])] ?? 0) + 1 }), {});
    const cuts = w.lines.filter((line) => line["event"] === "merge job cost" && line["outcome"] === "cut_before_commit").length;
    const reviewCuts = [...sim.tasks.values()].reduce((total, entry) => total + (entry.cuts ?? 0), 0);
    const reviewsPutOff = [...sim.tasks.values()].reduce((total, entry) => total + (entry.putOff ?? 0), 0);
    if (process.env["TR_PROOF_FILE"] !== undefined) appendFileSync(process.env["TR_PROOF_FILE"], `${JSON.stringify({ test: "burst-40", maxOpenToFinalMin: sorted.at(-1), medianOpenToFinalMin: median, over20: minutes.filter((value) => !(value < 20)).length, reviewCalls: sim.starts.length, reviewCuts, reviewsPutOff, largeTasks: [...sim.tasks.values()].filter((entry) => entry.owed >= 0 && entry.promptBytes === 26_433 && entry.asked > 0).length })}\n`);
    console.log(JSON.stringify({ tasks: w.ids.length, mostJobsInAPass: mostJobs, longestPassMs, reviewCalls: sim.starts.length, reviewCuts, reviewsPutOff, maxOpenToFirstVisitMin: firstSorted.at(-1), medianOpenToFirstVisitMin: (firstSorted[19]! + firstSorted[20]!) / 2, maxOpenToFinalMin: sorted.at(-1), medianOpenToFinalMin: median, over20: minutes.filter((value) => !(value < 20)).length, failures, cuts, minutes }));
    // The burst exercised what it claims: verifies that did not finish, cuts before the commit, owed reviews.
    expect(failures["verify_unfinished"] ?? 0).toBeGreaterThan(40);
    expect(cuts).toBeGreaterThan(0);
    // A minute ran more jobs than four slots could (8: four at once, a whole job's least time each): `MERGE_JOBS_AT_ONCE` slots, and more batches while rows were still due.
    expect(mostJobs).toBeGreaterThan(8);
    expect([...sim.tasks.values()].filter((entry) => entry.asked > 0).length).toBeGreaterThan(10);
    for (const [index, value] of minutes.entries()) expect(value, `${w.ids[index]!}: ${String(value)} min`).toBeLessThan(20);
    // The first merge visit (the "Rovara" Check starts) comes in the first passes after the pull request opens: new rows go first (`firstRead`). On the code before this change it came up to 6 minutes later.
    for (const [index, value] of firstVisit.entries()) expect(value, `${w.ids[index]!}: first visit ${String(value)} min`).toBeLessThan(4);
    // The review pass's own line reaches the deployed log (the host's allow-list): one a pass, with its counts.
    const reviewPasses = w.lines.filter((line) => line["event"] === "test_review.pass");
    expect(reviewPasses.length).toBeGreaterThan(10);
    for (const line of reviewPasses) for (const field of ["due", "looked", "reviewed", "waiting", "left"]) expect(typeof line[field], field).toBe("number");
    expect(reviewPasses.some((line) => (line["reviewed"] as number) > 0)).toBe(true);
    // Batch TR: no review call was started that its time left could not cover, and the large prompts were reviewed too.
    for (const call of sim.starts) expect(call.capMs, JSON.stringify(call)).toBeGreaterThanOrEqual(call.estimateMs);
    expect([...sim.tasks.values()].filter((entry) => entry.promptBytes === 26_433 && entry.asked > 0).length).toBeGreaterThan(0);
    expect([...sim.tasks.values()].filter((entry) => entry.owed > 0)).toEqual([]);
  }, 900_000);
});

/**
 * Batch GH (E2E-C r7, beta 2026-12-17): the same burst on an installation with GitHub's request limit (8,450 an hour, the beta test org's), with about 190 open pull requests of earlier work polled in the background. The
 * background has been open and polled for `HISTORY_MIN` minutes before (no limit counted then); the window then starts full; the background runs alone for `WARMUP_MIN` minutes (beta's first press came 29 minutes into its window), then 40 pull requests open within 3 minutes. A merge visit costs 35 requests the first time its
 * pull request is read and 17 after. Every card must be final in under 20 minutes, every first visit (the "Rovara" Check starts) under 2, and no request GitHub would refuse.
 */
describe("Batch GH: the burst on an installation with GitHub's request limit and 190 open pull requests in the background", () => {
  const LIMIT = 8_450;
  const WARMUP_MIN = 29;
  const BACKGROUND = 190;
  const HISTORY_MIN = 180;

  // Review of #2275: also with slower verifies (4-12 s, so jobs of about 6-14 s): beta has been slower than the simulation before (REVIEW-LANE-MR-2267), and the realistic profile alone left little margin.
  it.each([["realistic verifies (3-7 s)", 3_000, 1_000], ["slow verifies (4-12 s)", 4_000, 2_000]] as const)("spends GitHub's requests on news first and paces itself by what is left, %s: every card final in under 20 minutes, every first Check under 2, never past the limit", async (_profile, verifyBase, verifyStep) => {
    const w = await burstWorld(40, false, BACKGROUND);
    for (const [index, taskId] of w.ids.entries()) {
      sim.tasks.set(taskId, { failVisits: index % 7, verifyMs: verifyBase + (index % 5) * verifyStep, slowFirstMs: index % 8 === 5 ? 20_000 - COMMIT_RESERVE_MS - 1_000 : 0, visits: 0, owed: index % 3 === 0 ? 2 + ((index / 3) % 3) : 0, reviewMs: 6_000 + (index % 4) * 1_000, asked: 0 });
    }
    for (const [index, taskId] of w.backgroundIds.entries()) {
      sim.tasks.set(taskId, { failVisits: 0, verifyMs: 3_000 + (index % 4) * 1_000, slowFirstMs: 0, visits: 1, owed: 0, reviewMs: 0, asked: 0 });
      sim.github.read.add(taskId);
    }
    sim.on = true;
    // Their history: three hours of the background alone with no limit, so each row's polling is what the code gives an old, quiet pull request (its first read here writes its tracking items, which is a change).
    const h0 = w.clock.ms;
    for (let n = 0; n < HISTORY_MIN; n += 1) await minute(w, Math.max(w.clock.ms, h0 + n * MINUTE));
    const t0 = Math.max(w.clock.ms, h0 + HISTORY_MIN * MINUTE);
    const historyJobs = w.lines.filter((line) => line["event"] === "merge job cost").length;
    Object.assign(sim.github, { on: true, limit: LIMIT, remaining: LIMIT, resetAt: t0 + 60 * MINUTE });
    // The background alone (the window's first minutes).
    for (let n = 0; n < WARMUP_MIN; n += 1) await minute(w, Math.max(w.clock.ms, t0 + n * MINUTE));
    const start = Math.max(w.clock.ms, t0 + WARMUP_MIN * MINUTE);
    const leftAtStart = sim.github.remaining;
    const warmupJobs = w.lines.filter((line) => line["event"] === "merge job cost").length - historyJobs;
    const fromLine = w.lines.length;
    const openedAt = new Map<string, number>(w.ids.map((taskId, index) => [taskId, start + index * 4_500]));
    const finalAt = new Map<string, number>();
    const opened = new Set<string>();
    for (let n = 0; n < 40 && finalAt.size < w.ids.length; n += 1) {
      const begun = Math.max(w.clock.ms, start + n * MINUTE);
      for (const [taskId, at] of openedAt) if (!opened.has(taskId) && at <= begun) { opened.add(taskId); await openPr(w, taskId, at); }
      const from = w.lines.length;
      await minute(w, begun);
      for (const line of w.lines.slice(from).filter((entry) => entry["event"] === "merge job cost")) {
        const taskId = String(line["taskId"]);
        const visit = sim.lastVisit.get(taskId);
        if (!openedAt.has(taskId) || finalAt.has(taskId) || visit === undefined || !visit.ok || (line["outcome"] !== "committed" && line["outcome"] !== "no_commit")) continue;
        finalAt.set(taskId, line["loggedAt"] as number);
      }
    }
    const burstLines = w.lines.slice(fromLine);
    const firstVisit = w.ids.map((taskId) => { const first = burstLines.find((line) => line["event"] === "merge job cost" && line["taskId"] === taskId); return first === undefined ? Number.NaN : Number((((first["loggedAt"] as number) - openedAt.get(taskId)!) / MINUTE).toFixed(2)); });
    const firstSorted = [...firstVisit].sort((left, right) => left - right);
    const minutes = w.ids.map((taskId) => Number((((finalAt.get(taskId) ?? Number.NaN) - openedAt.get(taskId)!) / MINUTE).toFixed(2)));
    const sorted = [...minutes].sort((left, right) => left - right);
    const passes = burstLines.filter((line) => line["event"] === "sweep.pass");
    const backgroundSet = new Set(w.backgroundIds);
    const summary = {
      limitPerHour: LIMIT, backgroundOpen: BACKGROUND, historyMin: HISTORY_MIN, historyJobs, warmupMin: WARMUP_MIN, warmupJobs, requestsLeftAtBurstStart: leftAtStart, minutesToResetAtBurstStart: (t0 + 60 * MINUTE - start) / MINUTE,
      minRequestsLeft: sim.github.minRemaining, refusedByGitHub: sim.github.refused, requestsSpent: sim.github.spent,
      burstJobs: burstLines.filter((line) => line["event"] === "merge job cost" && !backgroundSet.has(String(line["taskId"]))).length, backgroundJobsDuringBurst: burstLines.filter((line) => line["event"] === "merge job cost" && backgroundSet.has(String(line["taskId"]))).length,
      pacedPasses: passes.filter((line) => line["pacedPerMinute"] !== undefined).length, fewestPacedPerMinute: Math.min(...passes.map((line) => Number(line["pacedPerMinute"] ?? Number.POSITIVE_INFINITY))),
      maxOpenToFirstVisitMin: firstSorted.at(-1), medianOpenToFirstVisitMin: (firstSorted[19]! + firstSorted[20]!) / 2, maxOpenToFinalMin: sorted.at(-1), medianOpenToFinalMin: (sorted[19]! + sorted[20]!) / 2, over20: minutes.filter((value) => !(value < 20)).length, minutes,
    };
    console.log(JSON.stringify(summary));
    // Never a request GitHub would refuse, and the reserve people's own actions need was never touched.
    expect(sim.github.refused).toBe(0);
    expect(sim.github.minRemaining).toBeGreaterThanOrEqual(Math.max(RATE_RESERVE_MIN, Math.ceil(LIMIT * RATE_RESERVE_SHARE)));
    for (const [index, value] of minutes.entries()) expect(value, `${w.ids[index]!}: ${String(value)} min`).toBeLessThan(20);
    for (const [index, value] of firstVisit.entries()) expect(value, `${w.ids[index]!}: first visit ${String(value)} min`).toBeLessThan(2);
  }, 900_000);
});

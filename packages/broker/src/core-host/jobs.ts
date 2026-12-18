// Engine host (lane E2): the core's timers as schedules. On a laptop Code runs these from `setInterval` in one process (relay and dispatch every 2 s, merge tracking every 5 s); a deployed
// install runs each from an EventBridge schedule (1-minute minimum, accepted latency) or from the State table's stream reader.
//
// One table names every job: how it is triggered, and what it calls. It runs for every company the root serves. A new job is one row.
//
// Per-company isolation: each company runs in its own try/catch, so one company's failure never skips the others, and the order rotates by the run's own time (`rotationAt`: no counter in memory, because a
// deployed run is usually a cold or different function instance) so a time budget never defers the same tail companies every time.
import { CORE_BROKER_TIMEOUT_SECONDS, CORE_JOB_EVENT_SOURCE, EVENT_STREAM_RELAY_LIMIT, UPKEEP_NIGHT_JOB } from "@agentx/contracts";
import { sweepStaleWaits } from "../core/stale-wait/sweep.js";
import { ROW_MIN_MS } from "../services/merge-tracking.js";
import { TEST_REVIEW_COMPANY_SHARE_MIN_MS, TEST_REVIEW_TASK_MIN_MS } from "../core/build-step/test-review-pass.js";
import { REVIEW_START_MIN_MS } from "../core/build-step/tier-checks.js";
import { TASK_END_RECONCILE_MIN_MS } from "../aws/task-end-reconcile.js";
import { NOTICES_RESERVED_MS } from "../aws/milestone-home.js";
import { DECISIONS_RECONCILE_MIN_MS } from "./decisions-reconcile.js";
import { PENDING_START_NEEDS_MS } from "../core/environment/pending-start.js";
import type { CoreRuntime, CoreServiceName } from "./core-runtime.js";

export type JobTrigger = { kind: "schedule"; rate: string } | { kind: "stream"; on: "outbox-insert" };

export interface CoreJob {
  name: string;
  trigger: JobTrigger;
  /** What a scheduled run leaves of its function's time for its own end, when this job needs less than `JOB_EXIT_MARGIN_MS`. */
  exitMarginMs?: number;
  /** Batch TR: the run this job's budget is sized for, when it is not the 30 s every other job has (`CORE_JOB_RUN_MS`, core-host/app.ts `scheduledJobBudgetMs`): only the test reviews pass uses the whole function. */
  runMs?: number;
  /** Batch MR: whether a company's report says it still had work due when its turn ended, so the run gives it another batch from the time every company left unused (`runPerCompany`'s `again`). */
  moreDue?: (report: Record<string, unknown>) => boolean;
  run(runtime: CoreRuntime, budgetMs: number): Promise<Record<string, unknown>>;
}

const service = (name: CoreServiceName) => async (runtime: CoreRuntime, budgetMs: number): Promise<Record<string, unknown>> => {
  const wired = runtime.services[name];
  if (wired === undefined) return { skipped: "service_not_wired" };
  return await wired.pass({ budgetMs });
};

export const CORE_JOBS: readonly CoreJob[] = [
  // The outbox relay. The stream reader runs it on an outbox insert (at most a few event-log rows, so the stream path stays inside its time budget); the schedule is the backstop for a missed insert and the one that retries event rows.
  { name: "outbox-relay", trigger: { kind: "stream", on: "outbox-insert" }, run: async (runtime) => ({ ...(await runtime.flow.relayOnce({ eventLimit: EVENT_STREAM_RELAY_LIMIT })) }) },
  { name: "outbox-relay-backstop", trigger: { kind: "schedule", rate: "rate(1 minute)" }, run: async (runtime) => ({ ...(await runtime.flow.relayOnce()) }) },
  // The recovery sweep over due workflow dispatch rows (laptop: every 2 s).
  { name: "dispatch-sweep", trigger: { kind: "schedule", rate: "rate(1 minute)" }, run: async (runtime) => ({ ...(await runtime.flow.sweepOnce()) }) },
  // The run-lost watchdog: an operation whose worker machine is lost or unhealthy past the grace period ends INTERRUPTED (the laptop runs it with the sweep).
  { name: "run-watch", trigger: { kind: "schedule", rate: "rate(1 minute)" }, run: async (runtime) => ({ ...(await runtime.flow.sweepRunsOnce()) }) },
  // The task queue (core/machine-queue): slots whose machine stopped or whose task closed are given back, then the runs waiting for a machine are granted one in fair order and sent to their dispatch queue again.
  { name: "machine-queue", trigger: { kind: "schedule", rate: "rate(1 minute)" }, run: async (runtime) => ({ ...(await runtime.flow.machineQueueOnce()) }) },
  // Batch C (C5): the projects a create made are started here (`get-ready-starts`, one row each; core/environment/pending-start.ts), a few at a time within this pass's time, in a job of its own so a company with many starts never takes
  // time from the machine queue of any company. Its exit margin (10 s of the 30 s function) leaves the pass 20 s, two rounds of the starts (each takes about ten seconds); each company is given what is left of the run's budget in turn.
  { name: "get-ready-starts", trigger: { kind: "schedule", rate: "rate(1 minute)" }, exitMarginMs: 10_000, run: service("get-ready-starts") },
  // Merge tracking's sweep. Its own exit margin (10 s of the 30 s function) gives the sweep a 20 s pass: reads, then its settle writes.
  // Batch MR (E2E-C r6): a pass plans its jobs at a whole job's least time each (8 at four at once; 16 at the eight of `MERGE_JOBS_AT_ONCE` since its review), so quick jobs left most of the 20 s unused while 40 rows of one company waited (10 of 40 cards over 20 minutes). A company whose
  // pass ran jobs and still had rows due (`moreDue`) gets more batches from the time left once every company had its turn and none was deferred: never time another company's due rows needed.
  { name: "merge-tracking", trigger: { kind: "schedule", rate: "rate(1 minute)" }, exitMarginMs: 10_000, run: service("merge-tracking"), moreDue: (report) => report["moreDue"] === true },
  // The lighter flow's checks and the grown change's code and security reviews (model calls that take most of a pass): a pass of their own, so a busy sweep never starves them and they never take the sweep's time. Its exit margin (10 s of
  // the 30 s function) gives the reviews a 20 s pass of their own; a review that outlasts the pass is kept when it returns (`tier-review-budget.ts`) and its record is written by the next pass.
  { name: "tier-checks", trigger: { kind: "schedule", rate: "rate(1 minute)" }, exitMarginMs: 10_000, run: service("tier-checks") },
  // Lane R (E2E-C r3, owner choice (a)): the reviews of Rovara's own tests, in a pass of their own as the tier checks are. The merge job never starts one: it puts the task on this pass's due list and reads only kept answers; this
  // pass asks them (several tasks at once, each its own request allowance) and wakes the task's merge row when an answer is kept.
  // Batch TR (E2E-C r16c7): a review is a non-streaming model call of 9 to 25 s, so a 20 s pass cut the large ones every minute and never kept them. This job alone is sized for the whole 60 s function (`runMs`): its exit margin
  // (10 s) gives it a 50 s pass (`TEST_REVIEW_PASS_MAX_MS`, held equal by tests/contract/core-job-budget-floors.test.ts), inside its one-minute schedule, so one pass ends before the next begins.
  { name: "test-reviews", trigger: { kind: "schedule", rate: "rate(1 minute)" }, exitMarginMs: 10_000, runMs: CORE_BROKER_TIMEOUT_SECONDS * 1_000, run: service("test-reviews") },
  // Every minute: a pass over sessions whose task did not change is a list read and a batch read of the task records (`core/sessions/sweep.ts`), so the minute is what a changed session waits for (its requirements, design or plan card in the thread).
  { name: "session-sweep", trigger: { kind: "schedule", rate: "rate(1 minute)" }, run: service("session-sweep") },
  // Its own exit margin (10 s of the 30 s function): the default margin left a pass of 10 s, below the floors of the work that runs in this pass after the notices (the task-end reconcile's 12 s, the "waiting on you"
  // reconcile's `DECISIONS_RECONCILE_MIN_MS`), so neither ever started on the deployed function (tests/contract/core-job-budget-floors.test.ts holds the numbers).
  { name: "notify-deliver", trigger: { kind: "schedule", rate: "rate(5 minutes)" }, exitMarginMs: 10_000, run: service("notify-deliver") },
  // A hold whose caller died is closed by the admission adapter's own sweep, on a schedule.
  { name: "admission-hold-sweep", trigger: { kind: "schedule", rate: "rate(15 minutes)" }, run: service("admission-hold-sweep") },
  // With automations off, the runs already started are stopped at a safe point (optional service). Does nothing while they are on.
  { name: "automation-stop", trigger: { kind: "schedule", rate: "rate(1 minute)" }, run: service("automation-stop") },
  // Owed person erases: learning first, then the bounded evidence walk, in this runtime's company.
  { name: "person-erase-resume", trigger: { kind: "schedule", rate: "rate(15 minutes)" }, run: service("person-erase-resume") },
  // Lessons (optional service, wired only where `ROVARA_CORE_LESSONS` covers the company): milestones due, the shared reflection queue, and once a day the upkeep (`lessons.ts`).
  { name: "lessons", trigger: { kind: "schedule", rate: "rate(5 minutes)" }, run: service("lessons") },
  // The after-merge watcher's pass (optional service, M7 slice 2): windows that ended close, a report that could not be sent goes out again, and the deploy read backs up a deployment event that never came. The service is the
  // one `createAfterMergeService` makes for this company (`core/after-merge/service.ts`); it does nothing for a project whose own `afterMergeWatch` setting is off, and a runtime that wires none skips this job.
  { name: "after-merge", trigger: { kind: "schedule", rate: "rate(1 minute)" }, run: service("after-merge") },
  // L4-P1 (owner DEC 254zzl 6): the upkeep night. Each hour it starts the projects that are due (their hash hour inside 07:00-11:00 UTC, upkeep on, not claimed today) through the system starter. Optional service: wired only
  // where the company's `ROVARA_CORE_SYSTEM_RUNS` flag covers it, so a runtime without one skips this job (`service_not_wired`) and the schedule is enabled only with that flag (infra/lib/core-engine.ts).
  { name: UPKEEP_NIGHT_JOB, trigger: { kind: "schedule", rate: "rate(1 hour)" }, run: service("upkeep") },
  // Tasks that wait on a person for days (core/stale-wait): reminders at 1 and 3 days, a notice a day before, and the close at 14 days (with the task's open Rovara pull request, and never a task whose work may not be published).
  // Each pass reads pages of the company's open sessions until its time budget or 20 pages (2,000 sessions) are used (the place is kept in the store), so a long list is covered over a few passes; every 15 minutes is far inside the one-day granularity of what it does.
  { name: "stale-waits", trigger: { kind: "schedule", rate: "rate(15 minutes)" }, run: async (runtime, budgetMs) => ({ ...(await sweepStaleWaits({ flow: runtime.flow.deps, budgetMs })) }) },
];

/**
 * C2: a scheduled job's least useful time for one company (`runPerCompany` never gives a company less): the merge pass needs a whole job (Lane R: it no longer starts a test review); the tier pass the time to start a review;
 * the test reviews pass the time to take one task and start its largest review (Batch TR: `TEST_REVIEW_COMPANY_SHARE_MIN_MS`, so a company it runs can start any review it owes);
 * the notices pass the floors of the reconciles that run after its notices; the Get ready starts pass the time one start needs (a pass begins a start only with `PENDING_START_NEEDS_MS` left, so an even split below it starts
 * nothing for any company). Others have none.
 */
export function companyShareMinMs(job: Pick<CoreJob, "name">): number {
  // Read when asked, never at load (the modules these come from may load after this one).
  if (job.name === "merge-tracking") return ROW_MIN_MS;
  if (job.name === "tier-checks") return REVIEW_START_MIN_MS;
  if (job.name === "test-reviews") return TEST_REVIEW_COMPANY_SHARE_MIN_MS;
  if (job.name === "notify-deliver") return Math.max(TASK_END_RECONCILE_MIN_MS, DECISIONS_RECONCILE_MIN_MS);
  if (job.name === "get-ready-starts") return PENDING_START_NEEDS_MS;
  return 0;
}

/**
 * C2: the least time left that still lets a company's job do its ESSENTIAL first step, so a company is deferred only below it (distinct from `companyShareMinMs`, which sizes a share). The merge pass and the tier pass have nothing
 * smaller than their share floor. The notices pass delivers notices first (`NOTICES_RESERVED_MS`, what a pass always leaves them) and runs its reconciles only above their own minimums, so a company with that much left is run, never
 * made to wait for the next 5-minute run behind the companies before it.
 */
export function companyStartMinMs(job: Pick<CoreJob, "name">): number {
  if (job.name === "notify-deliver") return Math.min(companyShareMinMs(job), NOTICES_RESERVED_MS);
  // Batch TR: a company with the time to take one task and start its smallest review is run (its larger reviews wait for its next turn, which has `TEST_REVIEW_COMPANY_SHARE_MIN_MS`).
  if (job.name === "test-reviews") return TEST_REVIEW_TASK_MIN_MS;
  return companyShareMinMs(job);
}

/** The `source` of the event a core job schedule sends to the broker: `{ source: "agentx.core-job", job: <name> }`. */
export const CORE_SCHEDULE_SOURCE: typeof CORE_JOB_EVENT_SOURCE = CORE_JOB_EVENT_SOURCE;

export function scheduleEventOf(job: CoreJob): { source: typeof CORE_SCHEDULE_SOURCE; job: string } {
  return { source: CORE_SCHEDULE_SOURCE, job: job.name };
}

export function isCoreJobEvent(event: unknown): event is { source: typeof CORE_SCHEDULE_SOURCE; job: string } {
  return event !== null && typeof event === "object" && (event as { source?: unknown }).source === CORE_SCHEDULE_SOURCE && typeof (event as { job?: unknown }).job === "string";
}

const RATE_PERIOD = /^rate\((\d+) (minute|minutes|hour|hours|day|days)\)$/u;
const UNIT_MS = { minute: 60_000, hour: 3_600_000, day: 86_400_000 } as const;
/** A stream job has no period: it runs when rows arrive, so its turns are told apart by the second. */
const STREAM_TURN_MS = 1_000;

/** How far apart one job's runs are (its schedule's rate), so that the run before and the run after fall in neighbouring turns. A rate this table cannot read counts as one minute (the schedules' minimum). */
export function jobPeriodMs(trigger: JobTrigger): number {
  if (trigger.kind === "stream") return STREAM_TURN_MS;
  const found = RATE_PERIOD.exec(trigger.rate);
  const count = found === null ? 0 : Number(found[1]);
  return found === null || count < 1 ? UNIT_MS.minute : count * UNIT_MS[found[2]!.replace(/s$/u, "") as keyof typeof UNIT_MS];
}

/**
 * Which turn a run is, from its clock alone: the number of whole job periods since the epoch. Consecutive runs of a job get consecutive numbers on any instance, warm or cold, so `runPerCompany` (which
 * starts at that number modulo the companies) hands every company the first place in turn, and a budget that runs out defers a different tail each time. An in-memory counter did not: a cold instance
 * always began with 0, and a deployed schedule is usually served by a cold or a different instance.
 */
export const rotationAt = (trigger: JobTrigger, nowMs: number): number => Math.floor(nowMs / jobPeriodMs(trigger));

export interface CompanyRunReport {
  companyId: string;
  outcome: "ran" | "failed" | "deferred";
  report?: Record<string, unknown>;
  /** The error's class name only (never its message: it may carry customer text). */
  error?: string;
}

/**
 * Runs `work` for each company, isolated: a throw is recorded for that company only. The companies are put in one fixed order (sorted: two instances given the same list agree), the start rotates by
 * `rotation` (the caller passes `rotationAt`'s turn number, never a counter it keeps), and a company not reached before the budget runs out is `deferred`, not failed. Each company's work is told the
 * time that is LEFT of the budget, not the whole of it: its fair share of what is left (that time split over the companies not yet run; what a company leaves unused goes to the ones after it).
 */
export async function runPerCompany(companies: readonly string[], work: (companyId: string, leftMs: number) => Promise<Record<string, unknown>>, options: { rotation: number; budgetMs: number; nowMs: () => number; minShareMs?: number; minStartMs?: number; again?: (report: Record<string, unknown>) => boolean }): Promise<CompanyRunReport[]> {
  const count = companies.length;
  if (count === 0) return [];
  const fixed = [...companies].sort();
  const start = ((options.rotation % count) + count) % count;
  const ordered = [...fixed.slice(start), ...fixed.slice(0, start)];
  const deadline = options.nowMs() + options.budgetMs;
  const reports: CompanyRunReport[] = [];
  const floor = Math.max(0, options.minShareMs ?? 0);
  // A company is deferred only when less than this is left (the job's essential first step does not fit); never above the share floor. Default: the share floor.
  const startMin = Math.min(floor, Math.max(0, options.minStartMs ?? floor));
  for (const [index, companyId] of ordered.entries()) {
    const left = deadline - options.nowMs();
    // Batch C lane C2: each company's fair share of what is left: the time left split evenly over the companies not yet run, but never less than the job's least useful time (`minShareMs`) while that much is left: a share below it
    // only cuts the job off every run. A company with less left than `minStartMs` (the job's essential first step; default the floor) is deferred to a later run, where the rotating start puts them first; one with
    // more than that but less than the floor is run with what is left (its optional work skips itself below its own minimums); the first company of a run always runs. The time a
    // company does not use goes on to the next ones (each share is taken from what is left when its turn comes).
    if (left <= 0 || (index > 0 && left < startMin)) { reports.push({ companyId, outcome: "deferred" }); continue; }
    const share = Math.min(left, Math.max(floor, Math.floor(left / (count - index))));
    try {
      reports.push({ companyId, outcome: "ran", report: await work(companyId, share) });
    } catch (error) {
      reports.push({ companyId, outcome: "failed", error: error instanceof Error ? error.name : "unknown" });
    }
  }
  if (options.again !== undefined) await moreBatches(reports, work, { again: options.again, deadline, nowMs: options.nowMs, floor, startMin });
  return reports;
}

/** A company's report after another batch: the latest batch's, with how many batches ran and the jobs of all of them (`attempted`, when both say). */
const batchReport = (before: Record<string, unknown>, latest: Record<string, unknown>, batches: number): Record<string, unknown> => ({
  ...latest, batches, ...(typeof before["attempted"] === "number" && typeof latest["attempted"] === "number" ? { attempted: before["attempted"] + latest["attempted"] } : {}),
});

/** At most this many more batches a company is given in one run (each already bounded by the time left and its floor). */
export const MORE_BATCHES_MAX = 4;

/**
 * Batch MR: after every company had its turn, the time left goes to the companies whose report says they still had work due (`again`), a fair share each of what is left (never less than the job's floor while that much is left),
 * in the same rotated order, round after round while one still has work and at least `startMin` is left. A company deferred in the first round was deferred for want of `startMin`, so no batch follows it. A company's report
 * becomes its last batch's, with `batches`: how many it ran (and `attempted` over all of them). A batch that throws ends that company's extra batches (its report before it stands).
 */
async function moreBatches(reports: CompanyRunReport[], work: (companyId: string, leftMs: number) => Promise<Record<string, unknown>>, options: { again: (report: Record<string, unknown>) => boolean; deadline: number; nowMs: () => number; floor: number; startMin: number }): Promise<void> {
  const failed = new Set<string>();
  const wants = (entry: CompanyRunReport): boolean => entry.outcome === "ran" && entry.report !== undefined && !failed.has(entry.companyId) && options.again(entry.report);
  for (let round = 1; round <= MORE_BATCHES_MAX; round += 1) {
    const due = reports.filter(wants);
    if (due.length === 0) return;
    for (const [index, entry] of due.entries()) {
      const left = options.deadline - options.nowMs();
      if (left < Math.max(1, options.startMin)) return;
      const share = Math.min(left, Math.max(options.floor, Math.floor(left / (due.length - index))));
      try {
        entry.report = batchReport(entry.report!, await work(entry.companyId, share), round + 1);
      } catch {
        failed.add(entry.companyId);
      }
    }
  }
}

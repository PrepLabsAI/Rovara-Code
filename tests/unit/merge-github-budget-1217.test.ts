// Batch GH (E2E-C r7, beta 2026-12-17): the beta test org's GitHub installation has 8,450 requests an hour. About 190 open pull requests of earlier runs were read by the safety net, and once less than a quarter of the hour
// was left the merge sweep dropped straight to one job at a time for 11 minutes, half of that one slot spent on quiet old rows: new pull requests waited 5 to 6 minutes for their first Check and cards 7 minutes and more.
//
// What these show:
//   F1  a sweep short of requests PACES its jobs by what is left (the requests left above a kept share, over the minutes to the reset, at the measured requests of a job), not one job at a time; the pace is kept on the
//       store so a fresh host paces from its first job; a later window ends it.
//   F2  short of requests, woken rows take three turns for each timed one (news first, never starving the timed band); rows whose webhooks wake them and that have been quiet a long time are read less often.
//   F3  first reads have their own band, read with their own page, so a new pull request is never hidden behind older woken rows.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { change, companyScoped, type ReadBudget } from "@agentx/contracts";
import { host, ORG } from "../support/service-host.js";
import { TASK_ID } from "../support/merge-world.js";
import { makeDue } from "../support/merge-due.js";
import { coreTaskMarkKey } from "../../packages/broker/src/core-host/core-task-mark.js";
import { recoveryRowKey } from "../../packages/broker/src/core/merge/store.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { fixedCodeSettings } from "../../packages/broker/src/core/merge/defaults.js";
import { isWokenBand, mergeDueEnrolment, mergeDueEntryOf, mergeDueMoveItems } from "../../packages/broker/src/core/merge/merge-due.js";
import {
  JOB_REQUESTS_DEFAULT, RATE_PACE_KEEP_SHARE, RATE_RESERVE_MIN, RATE_THROTTLE_SHARE, TRACKING_HOOKED_IDLE_TIERS, WOKEN_TURNS_WHEN_SHORT, QUIET_TURNS, createMergeTrackingService, createMilestoneService, forgetFeedbackCollections,
  forgetRateThrottle, idleWaitMs, inTurns, dueOrder, pacedJobsPerMinute, wakeMergeTracking,
} from "../../packages/broker/src/services/merge-tracking.js";
import type * as ChangedFilesModule from "../../packages/broker/src/core/build-step/changed-files.js";
import type * as FeedbackServiceModule from "../../packages/broker/src/core/pr-feedback/service.js";
import type * as MergeTrackingModule from "../../packages/broker/src/core/merge/merge-tracking.js";
import { githubRequestContext, withGithubRequestContext } from "../../packages/broker/src/plugins/code-host/github/request-context.js";

const hooks = vi.hoisted((): { reconcile: ((taskId: string, budget: ReadBudget) => Promise<{ kind: "OBSERVED" }>) | undefined } => ({ reconcile: undefined }));
vi.mock("../../packages/broker/src/core/build-step/changed-files.js", async (importOriginal) => ({ ...await importOriginal<typeof ChangedFilesModule>(), verifyPublishedChanges: () => Promise.resolve("verified" as const) }));
vi.mock("../../packages/broker/src/core/pr-feedback/service.js", async (importOriginal) => ({ ...await importOriginal<typeof FeedbackServiceModule>(), collectTrackedFeedback: () => Promise.resolve("unchanged" as const) }));
vi.mock("../../packages/broker/src/core/merge/merge-tracking.js", async (importOriginal) => ({
  ...await importOriginal<typeof MergeTrackingModule>(),
  reconcileTrackingTask: (_deps: unknown, taskId: string, budget: ReadBudget) => hooks.reconcile === undefined ? Promise.resolve({ kind: "OBSERVED" as const }) : hooks.reconcile(taskId, budget),
}));

beforeEach(() => { hooks.reconcile = undefined; forgetFeedbackCollections(); forgetRateThrottle(); });
afterEach(() => { hooks.reconcile = undefined; });

const MINUTE = 60_000;
const LIMIT = 8_450;
const PACE_KEY = { pk: companyScoped(ORG, "WORKFLOW_MERGE_SWEEP"), sk: "RATE_PACE" };

async function world(jobsAtOnce?: number) {
  const w = await host();
  const entries: Array<Record<string, unknown>> = [];
  const make = (slots = jobsAtOnce) => createMergeTrackingService({
    flow: w.h.deps, registry: w.registry, companyId: ORG, milestones: createMilestoneService({ store: w.h.store, now: () => w.clock.ms }), people: w.people,
    settings: fixedCodeSettings({ allowSelfApproval: true, mergeMethod: "squash", codeReviewers: [], revision: 1 }), now: () => w.clock.ms,
    requestScope: withGithubRequestContext, log: (entry) => entries.push(entry), rowMinMs: 0, ...(slots === undefined ? {} : { jobsAtOnce: slots }),
  });
  /** `count` more tasks, each with a tracking row its webhooks wake, read once before (`lastAttemptAt`), due in `band` at `atMs`. */
  const addTasks = async (count: number, from: number, band: "W" | "T", atMs: number): Promise<string[]> => {
    const meta = (await w.h.store.get(taskKey(TASK_ID)))!;
    const added: string[] = [];
    for (let n = from; n < from + count; n += 1) {
      const id = `${String(n + 10).padStart(2, "0")}000000-0000-4000-8000-000000000000`;
      const workflow = JSON.parse(JSON.stringify(meta["workflow"])) as { taskId: string };
      await w.h.store.put({ item: { ...meta, ...taskKey(id), taskId: id, workflow: { ...workflow, taskId: id } } });
      await w.h.store.put({ item: { ...(await w.h.store.get(coreTaskMarkKey(TASK_ID)))!, ...coreTaskMarkKey(id), taskId: id } });
      await w.h.store.put({ item: { ...recoveryRowKey(id), entityType: "WORKFLOW_MERGE_RECOVERY", kind: "tracking", taskId: id, nextAttemptAt: atMs, attempts: 0, quiet: 2, lastAttemptAt: atMs - MINUTE, lastHintAt: atMs - MINUTE, lastHintKind: "pull_request" } });
      await makeDue(w.h.store, ORG, id, atMs + n, band);
      added.push(id);
    }
    return added;
  };
  // The world's own task: read before, due long ago in the timed band; the company's enrolment is done.
  await w.h.store.update({ key: recoveryRowKey(TASK_ID), ops: [change.set("lastAttemptAt", 1), change.set("lastHintKind", "pull_request")] });
  await makeDue(w.h.store, ORG, TASK_ID, 0, "T");
  await w.h.store.put({ item: { pk: companyScoped(ORG, "MERGE_DUE_ENROL"), sk: "STATE", done: true, at: w.clock.ms } });
  const jobs = (from = 0) => entries.slice(from).filter((entry) => entry["event"] === "merge job cost").map((entry) => String(entry["taskId"]));
  const lastPass = () => entries.filter((entry) => entry["event"] === "sweep.pass").at(-1)!;
  return { ...w, entries, make, addTasks, jobs, lastPass, tracking: make() };
}

/** Each job makes `perJob` requests and reports what is left of GitHub's limit: a shared bucket, as GitHub's own answers would. */
function githubBucket(state: { remaining: number; resetAt: number }, perJob: number) {
  return async (_taskId: string, budget: ReadBudget): Promise<{ kind: "OBSERVED" }> => {
    for (let n = 0; n < perJob; n += 1) budget.beforeRequest();
    state.remaining -= perJob;
    githubRequestContext()?.onRateLimit?.({ remaining: state.remaining, limit: LIMIT, resetAt: state.resetAt });
    return { kind: "OBSERVED" };
  };
}

describe("F1: the jobs a minute the requests left pay for (pure)", () => {
  const at = 1_000_000;
  it("is nothing while more than a quarter of the limit is left, or the window has reset (full speed)", () => {
    expect(pacedJobsPerMinute({ remaining: Math.ceil(LIMIT * RATE_THROTTLE_SHARE), limit: LIMIT, resetAt: at + 10 * MINUTE }, 17, at)).toBeUndefined();
    expect(pacedJobsPerMinute({ remaining: 100, limit: LIMIT, resetAt: at }, 17, at)).toBeUndefined();
  });

  it("spreads the requests above the kept share over the minutes to the reset (beta 01:38: about 1,939 left, 11 minutes to go)", () => {
    const keep = Math.ceil(LIMIT * RATE_PACE_KEEP_SHARE);
    expect(pacedJobsPerMinute({ remaining: 1_939, limit: LIMIT, resetAt: at + 11 * MINUTE }, 17, at)).toBe(Math.floor((1_939 - keep) / (11 * 17)));
    // Fewer requests a job, more jobs; more minutes to go, fewer.
    expect(pacedJobsPerMinute({ remaining: 1_939, limit: LIMIT, resetAt: at + 11 * MINUTE }, 8, at)).toBe(12);
    expect(pacedJobsPerMinute({ remaining: 1_939, limit: LIMIT, resetAt: at + 44 * MINUTE }, 8, at)).toBe(3);
    // The last minute: everything above the kept share.
    expect(pacedJobsPerMinute({ remaining: 1_939, limit: LIMIT, resetAt: at + 20_000 }, 17, at)).toBe(Math.floor((1_939 - keep) / 17));
  });

  it("is never under one a minute while above the reserve, and keeps at least the reserve's minimum on a small limit", () => {
    expect(pacedJobsPerMinute({ remaining: 500, limit: LIMIT, resetAt: at + 30 * MINUTE }, 35, at)).toBe(1);
    // A 1,000-request limit: the kept share is the reserve's minimum (200), not 100.
    expect(pacedJobsPerMinute({ remaining: 240, limit: 1_000, resetAt: at + MINUTE }, 10, at)).toBe(Math.floor((240 - RATE_RESERVE_MIN) / 10));
  });
});

describe("F1: a sweep short of GitHub's requests paces its jobs", () => {
  /** A pace kept on the store by an earlier pass: `remaining` left, the window resetting in `minutes`, a job measured at `perJob` requests, and a full minute of jobs to start. */
  const keptPace = async (w: Awaited<ReturnType<typeof world>>, remaining: number, minutes: number, perJob: number) => {
    await w.h.store.put({ item: { ...PACE_KEY, entityType: "WORKFLOW_MERGE_SWEEP", remaining, limit: LIMIT, resetAt: w.clock.ms + minutes * MINUTE, credits: 0, creditsAt: w.clock.ms - MINUTE, perJob } });
  };

  it("runs as many jobs as the requests left pay for, not one at a time: 2,100 left, 11 minutes to the reset, 17 requests a job is 6 jobs this minute, on 6 slots", async () => {
    const w = await world(8);
    await w.addTasks(20, 0, "T", w.clock.ms - 10 * MINUTE);
    await keptPace(w, 2_100, 11, 17);
    const bucket = { remaining: 2_100, resetAt: w.clock.ms + 11 * MINUTE };
    hooks.reconcile = githubBucket(bucket, 17);
    const report = await w.tracking.sweep({ budgetMs: 20_000 });
    expect(report.attempted).toBe(6);
    expect(w.lastPass()).toMatchObject({ slots: 6, attempted: 6, pacedPerMinute: 6, perJob: 17 });
    // The pass says another batch would find nothing to start: the pace has no job left this minute.
    expect(report.moreDue).toBeUndefined();
    // Half a minute later, half a minute of jobs; a full minute caps at one minute of them (never a burst of saved-up jobs).
    w.clock.ms += 30_000;
    expect((await w.tracking.sweep({ budgetMs: 20_000 })).attempted).toBe(3);
    // Five minutes on: at most one minute of jobs, at the pace of now (closer to the reset, the same requests pay for more jobs a minute).
    w.clock.ms += 5 * MINUTE;
    const paceNow = pacedJobsPerMinute({ remaining: bucket.remaining, limit: LIMIT, resetAt: bucket.resetAt }, 17, w.clock.ms)!;
    expect((await w.tracking.sweep({ budgetMs: 20_000 })).attempted).toBeLessThanOrEqual(paceNow);
    // Never past what GitHub gave: the pace kept well above the reserve.
    expect(bucket.remaining).toBeGreaterThan(Math.ceil(LIMIT * RATE_PACE_KEEP_SHARE));
  });

  it("a pass follows the requests left as its jobs see them: when GitHub's answers say far fewer are left than the pass began with, it stops starting jobs at the new pace", async () => {
    const w = await world(1);
    await w.addTasks(20, 0, "T", w.clock.ms - 10 * MINUTE);
    // The pass begins with a pace of 6 this minute; the first job's answer says another caller has spent most of what was left (1,000 left: 1 a minute).
    await keptPace(w, 2_100, 11, 17);
    hooks.reconcile = githubBucket({ remaining: 1_000, resetAt: w.clock.ms + 11 * MINUTE }, 17);
    const report = await w.tracking.sweep({ budgetMs: 20_000 });
    expect(pacedJobsPerMinute({ remaining: 1_000 - 17, limit: LIMIT, resetAt: w.clock.ms + 11 * MINUTE }, 17, w.clock.ms)).toBe(1);
    expect(report.attempted).toBe(2);
  });

  it("the pace is kept on the store, so a fresh host (a new function instance) paces from its first job instead of starting every slot at once", async () => {
    const w = await world(8);
    await w.addTasks(20, 0, "T", w.clock.ms - 10 * MINUTE);
    const bucket = { remaining: 2_000, resetAt: w.clock.ms + 10 * MINUTE };
    hooks.reconcile = githubBucket(bucket, 20);
    // A host with no pace yet: its jobs' answers say less than a quarter is left, from then on it paces.
    await w.tracking.sweep({ budgetMs: 20_000 });
    const kept = (await w.h.store.get(PACE_KEY))!;
    expect(kept).toMatchObject({ limit: LIMIT, resetAt: bucket.resetAt, perJob: 20 });
    expect(kept["remaining"]).toBe(bucket.remaining);
    // A fresh process (nothing in memory) a minute later: it reads the kept pace before its first job.
    forgetRateThrottle();
    w.clock.ms += MINUTE;
    const before = w.entries.length;
    const fresh = w.make();
    await fresh.sweep({ budgetMs: 20_000 });
    const paced = pacedJobsPerMinute({ remaining: kept["remaining"] as number, limit: LIMIT, resetAt: bucket.resetAt }, 20, w.clock.ms)!;
    expect(paced).toBeLessThan(8);
    expect(w.jobs(before).length).toBeLessThanOrEqual(paced);
    expect(w.lastPass()["slots"]).toBe(paced);
  });

  it("a later window ends the pacing: every slot again", async () => {
    const w = await world(8);
    await w.addTasks(20, 0, "T", w.clock.ms - 10 * MINUTE);
    await keptPace(w, 1_000, 5, 35);
    hooks.reconcile = githubBucket({ remaining: 1_000, resetAt: w.clock.ms + 5 * MINUTE }, 35);
    await w.tracking.sweep({ budgetMs: 20_000 });
    expect(w.lastPass()["slots"]).toBe(1);
    w.clock.ms += 6 * MINUTE;
    hooks.reconcile = githubBucket({ remaining: LIMIT, resetAt: w.clock.ms + 60 * MINUTE }, 17);
    const after = await w.tracking.sweep({ budgetMs: 20_000 });
    expect(w.lastPass()["slots"]).toBe(8);
    expect(w.lastPass()["pacedPerMinute"]).toBeUndefined();
    expect(after.attempted).toBeGreaterThan(8);
  });

  it("review of #2275: a company with two installations is paced by the tighter one; the quiet installation's answers (a later reset, plenty left) never end the busy one's pacing before its window resets", async () => {
    const w = await world(8);
    await w.addTasks(20, 0, "T", w.clock.ms - 10 * MINUTE);
    await keptPace(w, 1_000, 5, 35);
    const busy = { remaining: 1_000, resetAt: w.clock.ms + 5 * MINUTE };
    const quiet = { remaining: LIMIT, resetAt: w.clock.ms + 40 * MINUTE };
    let calls = 0;
    const answer = async (_taskId: string, budget: ReadBudget): Promise<{ kind: "OBSERVED" }> => {
      for (let n = 0; n < 35; n += 1) budget.beforeRequest();
      const bucket = calls++ % 2 === 0 ? quiet : busy;
      bucket.remaining -= 35;
      githubRequestContext()?.onRateLimit?.({ remaining: bucket.remaining, limit: LIMIT, resetAt: bucket.resetAt });
      return { kind: "OBSERVED" };
    };
    hooks.reconcile = answer;
    await w.tracking.sweep({ budgetMs: 20_000 });
    w.clock.ms += MINUTE;
    await w.tracking.sweep({ budgetMs: 20_000 });
    expect(w.lastPass()["pacedPerMinute"]).toBeDefined();
    expect(w.lastPass()["slots"]).toBeLessThan(8);
    // The busy window resets: the next answer (of either installation) ends the pacing.
    w.clock.ms = busy.resetAt + 1;
    Object.assign(busy, { remaining: LIMIT, resetAt: w.clock.ms + 60 * MINUTE });
    await w.tracking.sweep({ budgetMs: 20_000 });
    expect(w.lastPass()["pacedPerMinute"]).toBeUndefined();
  });

  it("measures a job's requests as it goes: until one is measured a job counts as a cold one", async () => {
    const w = await world(8);
    await w.addTasks(3, 0, "T", w.clock.ms - 10 * MINUTE);
    hooks.reconcile = githubBucket({ remaining: 1_500, resetAt: w.clock.ms + 10 * MINUTE }, 10);
    await w.tracking.sweep({ budgetMs: 20_000 });
    const perJob = w.lastPass()["perJob"] as number;
    expect(perJob).toBeLessThan(JOB_REQUESTS_DEFAULT);
    expect(perJob).toBeGreaterThanOrEqual(10);
  });
});

describe("F2 and F3: what a pass reads first", () => {
  it("inTurns: the woken band takes its turns, the timed band one in so many, and whatever is left follows (pure)", () => {
    expect(inTurns(["w1", "w2", "w3"], ["t1", "t2", "t3"], 1)).toEqual(["w1", "t1", "w2", "t2", "w3", "t3"]);
    expect(inTurns(["w1", "w2", "w3", "w4", "w5"], ["t1", "t2", "t3"], 3)).toEqual(["w1", "w2", "w3", "t1", "w4", "w5", "t2", "t3"]);
    expect(inTurns([], ["t1", "t2"], 3)).toEqual(["t1", "t2"]);
    expect([WOKEN_TURNS_WHEN_SHORT, QUIET_TURNS]).toEqual([3, 7]);
    // A phase starts the pattern that many places in.
    expect(inTurns(["w1", "w2", "w3", "w4"], ["t1", "t2"], 3, 2)).toEqual(["w1", "t1", "w2", "w3", "w4", "t2"]);
    expect(inTurns(["w1", "w2", "w3", "w4"], ["t1", "t2"], 3, 3)).toEqual(["t1", "w1", "w2", "w3", "t2", "w4"]);
    expect(inTurns(["w1", "w2", "w3"], ["t1", "t2", "t3"], 1, 0)).toEqual(inTurns(["w1", "w2", "w3"], ["t1", "t2", "t3"], 1));
  });

  it("dueOrder (review of #2275): a pass that plans a whole cycle starts with the news; a smaller one moves the cycle on a place a minute, so in any 4 minutes the timed band, and in any 8 the quiet band, gets a turn (pure)", () => {
    const entry = (band: "W" | "T" | "Q", id: string) => ({ sk: `${band}#${"0".repeat(15)}#${id}`, band, atMs: 0, taskId: id });
    const woken = ["w1", "w2", "w3", "w4", "w5", "w6", "w7", "w8", "w9"].map((id) => entry("W", id));
    const timed = [entry("T", "t1")];
    const quiet = [entry("Q", "q1")];
    const ids = (at: number, most: number, short: boolean): string[] => dueOrder(at, most, short, woken, timed, quiet).slice(0, most).map((e) => e.taskId);
    // A page of a whole cycle: the news first, whatever the minute (not short: woken and timed in turn, the quiet band one in eight).
    for (let minute = 0; minute < 8; minute += 1) {
      expect(ids(minute * MINUTE, 16, true).slice(0, 5)).toEqual(["w1", "w2", "w3", "t1", "w4"]);
      expect(ids(minute * MINUTE, 16, false).slice(0, 8)).toEqual(["w1", "t1", "w2", "w3", "w4", "w5", "w6", "q1"]);
    }
    // A paced pass that plans one or two jobs: the timed row within any 4 minutes, the quiet row within any 8.
    for (const most of [1, 2]) {
      for (let start = 0; start < 8; start += 1) {
        const seen = new Set(Array.from({ length: 8 }, (_, n) => ids((start + n) * MINUTE, most, true)).flat());
        expect(seen.has("q1"), `most ${String(most)} from minute ${String(start)}`).toBe(true);
        const firstFour = new Set(Array.from({ length: 4 }, (_, n) => ids((start + n) * MINUTE, most, true)).flat());
        expect(firstFour.has("t1"), `most ${String(most)} from minute ${String(start)}`).toBe(true);
      }
    }
  });

  /** Six timed rows due an hour ago, six woken rows due a minute ago, and one new pull request (a first read) just now: the order one slot claims them in. */
  async function order(short: boolean) {
    const w = await world();
    await w.h.store.update({ key: recoveryRowKey(TASK_ID), ops: [change.set("lastAttemptAt", 1)] });
    await makeDue(w.h.store, ORG, TASK_ID, w.clock.ms + 100 * MINUTE, "T");
    const timed = await w.addTasks(6, 0, "T", w.clock.ms - 60 * MINUTE);
    const woken = await w.addTasks(6, 10, "W", w.clock.ms - MINUTE);
    const [fresh] = await w.addTasks(1, 20, "W", w.clock.ms);
    await w.h.store.update({ key: recoveryRowKey(fresh!), ops: [change.remove("lastAttemptAt")] });
    await makeDue(w.h.store, ORG, fresh!, w.clock.ms + 1, "T");
    await wakeMergeTracking(w.h.store, fresh!, w.clock.ms);
    if (short) await w.h.store.put({ item: { ...PACE_KEY, entityType: "WORKFLOW_MERGE_SWEEP", remaining: 2_000, limit: LIMIT, resetAt: w.clock.ms + 2 * MINUTE, credits: 100, creditsAt: w.clock.ms, perJob: 10 } });
    hooks.reconcile = githubBucket({ remaining: short ? 2_000 : LIMIT, resetAt: w.clock.ms + (short ? 2 : 60) * MINUTE }, 10);
    await w.tracking.sweep({ budgetMs: 20_000 });
    return { got: w.jobs(), timed, woken, fresh: fresh! };
  }

  it("short of requests, news first: the new pull request, then three woken rows for each timed one", async () => {
    const { got, timed, woken, fresh } = await order(true);
    expect(got.slice(0, 9)).toEqual([fresh, woken[0], woken[1], woken[2], timed[0], woken[3], woken[4], woken[5], timed[1]]);
    // The timed rows still run, after the woken ones ran out.
    expect(got).toEqual(expect.arrayContaining(timed));
  });

  it("not short: the new pull request, then woken and timed in turn, as before", async () => {
    const { got, timed, woken, fresh } = await order(false);
    expect(got.slice(0, 5)).toEqual([fresh, woken[0], timed[0], woken[1], timed[1]]);
  });

  it("review of #2275: passes that plan one or two jobs, with more woken rows due than that every pass, still read the timed row within four minutes", async () => {
    const w = await world(8);
    const [timed] = await w.addTasks(1, 0, "T", w.clock.ms - 10 * MINUTE);
    await w.addTasks(12, 10, "W", w.clock.ms - 30_000);
    await w.h.store.put({ item: { ...PACE_KEY, entityType: "WORKFLOW_MERGE_SWEEP", remaining: 1_600, limit: LIMIT, resetAt: w.clock.ms + 10 * MINUTE, credits: 2, creditsAt: w.clock.ms, perJob: 35 } });
    const bucket = { remaining: 1_600, resetAt: w.clock.ms + 10 * MINUTE };
    hooks.reconcile = githubBucket(bucket, 35);
    const start = w.clock.ms;
    for (let minute = 0; minute < 4; minute += 1) {
      w.clock.ms = start + minute * MINUTE;
      await w.tracking.sweep({ budgetMs: 20_000 });
      expect(w.lastPass()["pacedPerMinute"]).toBeDefined();
      expect(Number(w.lastPass()["candidates"])).toBeLessThanOrEqual(2);
    }
    expect(w.jobs()).toContain(timed);
  });

  it("F3: a new pull request is read first however many older woken rows are due, even when the pass plans two jobs (its band has its own page)", async () => {
    const w = await world(8);
    await w.addTasks(20, 0, "W", w.clock.ms - 30 * MINUTE);
    // A pace that allows two jobs this minute: the pass plans two.
    await w.h.store.put({ item: { ...PACE_KEY, entityType: "WORKFLOW_MERGE_SWEEP", remaining: 1_600, limit: LIMIT, resetAt: w.clock.ms + 10 * MINUTE, credits: 2, creditsAt: w.clock.ms, perJob: 35 } });
    // The new pull request: the publish step enrols it, its webhook wakes it.
    const [fresh] = await w.addTasks(1, 30, "T", w.clock.ms);
    const row = (await w.h.store.get(recoveryRowKey(fresh!)))!;
    await w.h.store.transact([{ kind: "delete", key: { pk: companyScoped(ORG, "MERGE_DUE"), sk: row["dueSk"] as string } }, { kind: "update", key: recoveryRowKey(fresh!), ops: [change.remove("lastAttemptAt"), change.remove("dueSk")] }]);
    const enrolment = mergeDueEnrolment(ORG, fresh!, w.clock.ms);
    expect(mergeDueEntryOf(enrolment.rowFields.dueSk)?.band).toBe("F");
    await w.h.store.transact([{ kind: "update", key: recoveryRowKey(fresh!), ops: [change.set("dueSk", enrolment.rowFields.dueSk)] }, ...enrolment.items]);
    await wakeMergeTracking(w.h.store, fresh!, w.clock.ms + 1);
    expect(mergeDueEntryOf((await w.h.store.get(recoveryRowKey(fresh!)))!["dueSk"])).toMatchObject({ band: "F", atMs: w.clock.ms });
    expect(pacedJobsPerMinute({ remaining: 1_600, limit: LIMIT, resetAt: w.clock.ms + 10 * MINUTE }, 35, w.clock.ms)).toBe(2);
    hooks.reconcile = githubBucket({ remaining: 1_600, resetAt: w.clock.ms + 10 * MINUTE }, 35);
    await w.tracking.sweep({ budgetMs: 20_000 });
    expect(w.jobs()[0]).toBe(fresh);
    expect(w.jobs()).toHaveLength(2);
    // Once read it is no longer a first read.
    expect(mergeDueEntryOf((await w.h.store.get(recoveryRowKey(fresh!)))!["dueSk"])?.band).not.toBe("F");
  });

  it("F3: a move to the woken band of a row no job has read goes to the first-read band; a wake never moves a due first read later", () => {
    const first = mergeDueMoveItems({ companyId: ORG, taskId: TASK_ID, fromSk: undefined, to: { band: "W", atMs: 5 }, firstRead: true });
    expect(mergeDueEntryOf(first.sk)).toMatchObject({ band: "F", atMs: 5 });
    expect(first.items.at(-1)).toMatchObject({ kind: "put", item: { band: "F", firstRead: true } });
    expect(mergeDueEntryOf(mergeDueMoveItems({ companyId: ORG, taskId: TASK_ID, fromSk: undefined, to: { band: "T", atMs: 5 }, firstRead: true }).sk)?.band).toBe("T");
    expect(mergeDueEntryOf(mergeDueMoveItems({ companyId: ORG, taskId: TASK_ID, fromSk: undefined, to: { band: "W", atMs: 5 } }).sk)?.band).toBe("W");
    expect([isWokenBand("F"), isWokenBand("W"), isWokenBand("T"), isWokenBand(undefined)]).toEqual([true, true, false, false]);
  });
});

describe("F2: quiet rows its webhooks wake are read less often", () => {
  it("the hooked idle tiers: half an hour quiet, every half hour; two hours quiet, every hour; a row whose webhooks never came keeps its five-minute poll until a day", () => {
    expect(TRACKING_HOOKED_IDLE_TIERS).toEqual([{ idleMs: 2 * 3_600_000, waitMs: 3_600_000 }, { idleMs: 30 * MINUTE, waitMs: 30 * MINUTE }]);
    expect(idleWaitMs(29 * MINUTE, true)).toBe(0);
    expect(idleWaitMs(30 * MINUTE, true)).toBe(30 * MINUTE);
    expect(idleWaitMs(3 * 3_600_000, true)).toBe(3_600_000);
    expect(idleWaitMs(8 * 24 * 3_600_000, true)).toBe(6 * 3_600_000);
    expect(idleWaitMs(3 * 3_600_000, false)).toBe(0);
    expect(idleWaitMs(3 * 3_600_000)).toBe(0);
  });

  it("a quiet row its webhooks woke three hours ago is due again in an hour; the same row of an install with no webhooks in its quiet wait", async () => {
    const w = await world();
    const ago = w.clock.ms - 3 * 3_600_000;
    const due = async (hooked: boolean): Promise<number> => {
      await w.h.store.update({ key: recoveryRowKey(TASK_ID), ops: [change.set("lastHintAt", ago), change.set("changedAt", ago), change.set("createdAt", new Date(ago).toISOString()), change.set("quiet", 4), hooked ? change.set("lastHintKind", "pull_request") : change.remove("lastHintKind")] });
      await makeDue(w.h.store, ORG, TASK_ID, w.clock.ms - 1, "T");
      await w.tracking.sweep({ budgetMs: 20_000 });
      const entry = mergeDueEntryOf((await w.h.store.get(recoveryRowKey(TASK_ID)))!["dueSk"])!;
      // Batch GH: a read that found nothing new is the quiet band's (the slow safety net).
      expect(entry.band).toBe("Q");
      return entry.atMs - w.clock.ms;
    };
    expect(await due(true)).toBeGreaterThanOrEqual(3_600_000 - 5_000);
    expect(await due(false)).toBeLessThanOrEqual(5 * MINUTE);
  });
});

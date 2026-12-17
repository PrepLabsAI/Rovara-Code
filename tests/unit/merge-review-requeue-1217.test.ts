// E2E-C r2 alarm 1 (HO-09, 2026-12-17): the card stayed on "Checking" for 24 minutes at about 60 open pull requests. A merge job whose time ran out before its commit (`commit_reserve`) was claimed into the TIMED band one poll
// on, where it sorted behind every overdue quiet row and ran 7 and 9 minutes later.
//
// What these show, on the deployed composition (`createBrokerCoreServices`: per-PR jobs, four at once here (`mergeJobsAtOnce`, below), the real reconcile, standing and Check) with 60 open pull requests and store calls that take time: a job cut before its
// commit is put back at the front of the WOKEN band, due at its pass's end, so the company's NEXT pass runs it and commits, however soon that starts (the companies' passes rotate): never after the queue. Past
// `CUT_REQUEUE_MAX` cuts in a row it waits in the timed band as a failed job does, and the other rows keep their share of every pass (the bands are taken in turn).
// Lane R (E2E-C r3): the job's time is used up here by a slow verify (a slow code host read); the reviews of Rovara's own tests are no longer the job's at all (they run in the `test-reviews` pass: test-review-pass-1217 and
// test-review-pass-load-1217), so the job is never given a time to start one.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { change, companyScoped } from "@agentx/contracts";
import { TEST_REVIEW_STALL_MS, testReviewDueKey } from "../../packages/broker/src/core/build-step/test-review-pass.js";
import { host, ORG } from "../support/service-host.js";
import { TASK_ID } from "../support/merge-world.js";
import { coreTaskMarkKey } from "../../packages/broker/src/core-host/core-task-mark.js";
import { recoveryRowKey } from "../../packages/broker/src/core/merge/store.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { linkedChangeRequestStep } from "../../packages/broker/src/core/proof/revert/linked-change-requests.js";
import { mergeDueEntryOf, mergeDueMoveItems } from "../../packages/broker/src/core/merge/merge-due.js";
import { createBrokerCoreServices } from "../../packages/broker/src/aws/core-job-services.js";
import { COMMIT_RESERVE_MS, CUT_REQUEUE_MAX, forgetFeedbackCollections, forgetRateThrottle } from "../../packages/broker/src/services/merge-tracking.js";
import type * as ChangedFilesModule from "../../packages/broker/src/core/build-step/changed-files.js";

/** The slow verify of the task under test: how long its first visit takes, whether it was done, and what each visit did; and whether any visit was given a time to start a review. */
const review = vi.hoisted(() => ({ taskId: "", ms: 0, kept: false, offsetMs: 0, clock: undefined as undefined | { ms: number }, visits: [] as Array<"asked" | "waited" | "kept">, reviewTimes: 0 }));

vi.mock("../../packages/broker/src/core/build-step/changed-files.js", async (importOriginal) => {
  const real = await importOriginal<typeof ChangedFilesModule>();
  return {
    ...real,
    verifyPublishedChanges: async (deps: Parameters<typeof real.verifyPublishedChanges>[0], task: { taskId: string }, beforeRequest?: () => void, pass: ChangedFilesModule.VerifyPassOptions = {}) => {
      // Lane R: the job never has a time to start a review, nor anything to tell it one waits or was asked.
      if (pass.endsAt !== undefined || pass.onReviewWaiting !== undefined || pass.onReviewAsked !== undefined) review.reviewTimes += 1;
      if (task.taskId === review.taskId && review.clock !== undefined) {
        if (review.visits.length === 0) review.clock.ms += review.offsetMs;
        if (review.kept) review.visits.push("kept");
        else { review.clock.ms += review.ms; review.kept = true; review.visits.push("asked"); }
      }
      return await real.verifyPublishedChanges(deps, task as never, beforeRequest, pass);
    },
  };
});

beforeEach(() => { forgetFeedbackCollections(); forgetRateThrottle(); Object.assign(review, { taskId: "", ms: 0, kept: false, offsetMs: 0, clock: undefined, visits: [], reviewTimes: 0 }); });
/** A verify that takes the job's time past its commit's reserve (the commit cannot fit): what a review inside the job used to take. */
const SLOW_VERIFY_MS = 20_000 - COMMIT_RESERVE_MS - 2_300;

const MINUTE = 60_000;
/** Simulated time one store call takes (DynamoDB plus the GitHub round trips around it), as in merge-sweep-load-1216. */
const STORE_OP_MS = 40;

/** 60 open pull requests, each a task with its own head and green CI. Every row is due in the timed band (quiet rows past their poll); `woken` are put in the woken band, in that order. */
async function world(open: number, woken: readonly string[] = [], othersDueAt = 0) {
  const w = await host();
  w.h.deps.codeHosts = w.registry;
  const meta = (await w.h.store.get(taskKey(TASK_ID)))!;
  const ids = [TASK_ID];
  for (let n = 0; n < open - 1; n += 1) {
    const id = `${String(n + 10).padStart(4, "0")}0000-0000-4000-8000-000000000000`;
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
    ids.push(id);
  }
  for (const [index, id] of ids.entries()) {
    await w.h.store.put({ item: { ...recoveryRowKey(id), entityType: "WORKFLOW_MERGE_RECOVERY", kind: "tracking", taskId: id, nextAttemptAt: 0, attempts: 0, quiet: 3, lastAttemptAt: 1, lastHintAt: 1, lastHintKind: "pull_request" } });
    const at = woken.includes(id) ? woken.indexOf(id) : (othersDueAt === 0 ? 0 : w.clock.ms + othersDueAt) + index;
    expect((await w.h.store.transact(mergeDueMoveItems({ companyId: ORG, taskId: id, fromSk: undefined, to: { band: woken.includes(id) ? "W" : "T", atMs: at } }).items)).applied).toBe(true);
  }
  await w.h.store.put({ item: { pk: companyScoped(ORG, "MERGE_DUE_ENROL"), sk: "STATE", done: true, at: w.clock.ms } });
  for (const method of ["get", "getMany", "query", "put", "update", "delete", "transact"] as const) {
    const original = (w.h.store[method] as (...args: unknown[]) => Promise<unknown>).bind(w.h.store);
    (w.h.store as unknown as Record<string, unknown>)[method] = async (...args: unknown[]) => { w.clock.ms += STORE_OP_MS; return await original(...args); };
  }
  const lines: Array<Record<string, unknown>> = [];
  // Batch MR review: this clock moves for every store call of every job, so jobs that run together share its time; more slots here would only slow each job (the deployed function's store calls overlap). The pass keeps the four
  // slots these numbers were measured at; the deployed slot count is proven on overlapping time in merge-own-shortfall-burst-1217.
  const services = createBrokerCoreServices({ companyId: ORG, flow: w.h.flow, registry: w.registry, ciMode: async () => "their_ci_fix" as const, people: w.people, summary: { facts: w.sessions.deps.facts, cost: w.sessions.deps.cost }, notification: { companyOf: async () => ORG }, mergeJobsAtOnce: 4, now: () => new Date(w.clock.ms), log: (entry) => { lines.push(entry); } });
  review.clock = w.clock;
  return { ...w, ids, lines, services };
}
type World = Awaited<ReturnType<typeof world>>;

/** One pass a simulated minute; answers, per pass, when it began and the target's job outcome in it (if it ran). */
async function passes(w: World, taskId: string, count: number, start = w.clock.ms) {
  const seen: Array<{ at: number; outcome?: string; reason?: string; ms?: number }> = [];
  for (let minute = 0; minute < count; minute += 1) {
    w.clock.ms = Math.max(w.clock.ms, start + minute * MINUTE);
    const at = w.clock.ms;
    const from = w.lines.length;
    await w.services["merge-tracking"].pass({ budgetMs: 20_000 });
    const job = w.lines.slice(from).find((line) => line["event"] === "merge job cost" && line["taskId"] === taskId);
    seen.push({ at, ...(job === undefined ? {} : { outcome: job["outcome"] as string, ...(job["reason"] === undefined ? {} : { reason: job["reason"] as string }), ms: job["ms"] as number }) });
  }
  return seen;
}
const committed = (outcome: string | undefined): boolean => outcome === "committed" || outcome === "no_commit";
const dueOf = async (w: World, taskId: string) => mergeDueEntryOf((await w.h.store.get(recoveryRowKey(taskId)))?.["dueSk"]);

describe("a job cut before its commit is committed by the next pass, under load", () => {
  it("60 open pull requests: a verify that outruns its time cuts the commit; the row is due at the front of the woken band at its pass's end, and the next pass commits it (60 to 90 s after the cut)", async () => {
    const target = TASK_ID;
    const w = await world(60, [target]);
    // A verify that takes the job's time past the commit's reserve: the commit cannot fit.
    Object.assign(review, { taskId: target, ms: SLOW_VERIFY_MS });
    const start = w.clock.ms;
    const seen = await passes(w, target, 1, start);
    expect(seen[0]).toMatchObject({ outcome: "cut_before_commit", reason: "commit_reserve" });
    expect(review.visits).toEqual(["asked"]);
    const cutAt = start + seen[0]!.ms!;
    // Put back at the front of the woken band: at the pass's end (its 20 s window), or just after the job when the job ran past it, never inside the pass and well before the next minute. The claim's attempt stays (one cut in a row).
    const putBack = (await dueOf(w, target))!;
    expect(putBack.band).toBe("W");
    expect(putBack.atMs).toBeGreaterThanOrEqual(start + 20_000);
    expect(putBack.atMs).toBeLessThan(start + 30_000);
    expect(await w.h.store.get(recoveryRowKey(target))).toMatchObject({ attempts: 1, nextAttemptAt: putBack.atMs });
    const fromNext = w.lines.length;
    // The next pass of the minute schedule runs it first, and the card is committed.
    const next = await passes(w, target, 1, start + MINUTE);
    // No starvation: the put-back row takes one woken slot, first, and the pass runs timed rows beside it (the bands are taken in turn).
    const ranNext = w.lines.slice(fromNext).filter((line) => line["event"] === "merge job cost").map((line) => line["taskId"]);
    expect(ranNext).toContain(target);
    expect(ranNext.filter((id) => id !== target).length).toBeGreaterThanOrEqual(2);
    expect(next[0]!.outcome, JSON.stringify(next)).toSatisfy(committed);
    expect(review.visits).toEqual(["asked", "kept"]);
    const committedAt = next[0]!.at + next[0]!.ms!;
    // The bound: the row is run again by the next pass, and committed within that job: at most one minute plus one job (20 s) after the cut job began, whatever else is due.
    console.log(JSON.stringify({ open: 60, cutJobEndedMs: cutAt - start, rerunAtMs: next[0]!.at - start, committedAtMs: committedAt - start }));
    expect(next[0]!.at - start).toBeLessThanOrEqual(MINUTE);
    expect(committedAt - start).toBeGreaterThanOrEqual(MINUTE);
    expect(committedAt - start).toBeLessThanOrEqual(MINUTE + 20_000);
    expect(await w.h.store.get(recoveryRowKey(target))).toMatchObject({ attempts: 0 });
  }, 600_000);

  it("the company's next pass starts well under one poll later (its passes rotate behind other companies': third in one minute, first in the next): the put-back row is still read by that next pass", async () => {
    const target = TASK_ID;
    const w = await world(60, [target]);
    Object.assign(review, { taskId: target, ms: SLOW_VERIFY_MS });
    // This minute the company ran third (40 s into the scheduled run); the next minute it runs first (0 s in): 20 s after this pass began.
    const start = w.clock.ms + 40_000;
    const seen = await passes(w, target, 1, start);
    expect(seen[0]).toMatchObject({ outcome: "cut_before_commit", reason: "commit_reserve" });
    const next = await passes(w, target, 1, Math.max(w.clock.ms, start + 20_000));
    // Well under one poll after this pass began: a row due one poll on (less a few seconds) would have waited for the pass after.
    expect(next[0]!.at - start).toBeLessThan(MINUTE - 20_000);
    expect(next[0]!.outcome, JSON.stringify(next)).toSatisfy(committed);
    expect(review.visits).toEqual(["asked", "kept"]);
  }, 600_000);

  // A job cut before its commit every time (its verify takes the commit's reserve).
  for (const [kind, reviewMs, outcome] of [["cut before its commit", 20_000 - COMMIT_RESERVE_MS + 500, "cut_before_commit"]] as const) {
    it(`past CUT_REQUEUE_MAX failures in a row (${kind}), the row waits one poll in the timed band (Batch MR: a cut is the job's own shortfall): a row that fails every time cannot take a woken slot each minute`, async () => {
      const target = TASK_ID;
      // The other 59 are open and quiet (due an hour on): the row under test is the one job of each pass.
      const w = await world(60, [target], 60 * MINUTE);
      Object.assign(review, { taskId: target });
      const start = w.clock.ms;
      const bands: Array<string | undefined> = [];
      const outcomes: unknown[] = [];
      let passBegan = start;
      for (let minute = 0; minute <= CUT_REQUEUE_MAX; minute += 1) {
        w.clock.ms = Math.max(w.clock.ms, start + minute * MINUTE);
        passBegan = w.clock.ms;
        const from = w.lines.length;
        // Every visit is slow again.
        Object.assign(review, { kept: false, ms: reviewMs });
        await w.services["merge-tracking"].pass({ budgetMs: 20_000 });
        outcomes.push(w.lines.slice(from).find((line) => line["event"] === "merge job cost" && line["taskId"] === target)?.["outcome"]);
        bands.push((await dueOf(w, target))?.band);
      }
      expect(outcomes).toEqual(Array.from({ length: CUT_REQUEUE_MAX + 1 }, () => outcome));
      // The first CUT_REQUEUE_MAX are put back for the next pass, in the woken band; the next waits in the timed band, behind the woken rows: one poll after its pass began, for the next pass (Batch MR: a cut is the job's own
      // shortfall, so the wait does not grow by a poll each cut until OWN_SHORTFALL_FAST_MAX of them).
      expect(bands).toEqual([...Array.from({ length: CUT_REQUEUE_MAX }, () => "W"), "T"]);
      const row = (await w.h.store.get(recoveryRowKey(target)))!;
      expect(row["attempts"]).toBe(CUT_REQUEUE_MAX + 1);
      expect(row["nextAttemptAt"]).toBe(passBegan + MINUTE);
      expect(row["nextAttemptAt"]).toBeGreaterThan(row["lastAttemptAt"] as number);
    }, 600_000);
  }
});

describe("Lane R: the job is never given a time to start a review", () => {
  it("60 open pull requests over several passes: no visit of any row is given an end to start a review by, or told one waits or was asked", async () => {
    const w = await world(60, [TASK_ID]);
    await passes(w, TASK_ID, 3);
    expect(review.reviewTimes).toBe(0);
  }, 600_000);
});

describe("Lane R review (L1): a task that waits for a review pass that never runs is said loudly", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  // Kills: a host that marks tasks for the `test-reviews` pass but never runs it (a missing or disabled schedule): every card stays on "Checking" for good and nothing says why (the tier pass says `tier_checks.not_running`).
  it("a task on the due list past TEST_REVIEW_STALL_MS with no pass progress logs test_reviews.not_running at error level, once an hour; a task just marked, or one the pass woke, logs nothing", async () => {
    const target = TASK_ID;
    const w = await world(2, [target]);
    Object.assign(review, { taskId: target, kept: true });
    // The alarm goes to the error output, as the tier pass's does (the pass logger's allow-list drops an event it does not know).
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const errors = () => spy.mock.calls.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>).filter((entry) => entry["event"] === "test_reviews.not_running" && entry["taskId"] === TASK_ID);
    const start = w.clock.ms;
    // A fresh mark: the row is new (dueAt now), nothing to say.
    await passes(w, target, 1, start);
    expect(await w.h.store.get(testReviewDueKey(ORG, target))).toMatchObject({ taskId: target, lastRunAt: 0 });
    expect(errors()).toEqual([]);
    // The pass has not run for longer than the stall time: said, once, with the task and how long it has waited.
    await passes(w, target, 1, start + TEST_REVIEW_STALL_MS + MINUTE);
    expect(errors()).toEqual([expect.objectContaining({ component: "merge_tracking", level: "error", taskId: target })]);
    expect(errors()[0]!["waitingMs"] as number).toBeGreaterThan(TEST_REVIEW_STALL_MS);
    // Not again within the hour, but again after it.
    await passes(w, target, 1, start + TEST_REVIEW_STALL_MS + 2 * MINUTE);
    expect(errors()).toHaveLength(1);
    await passes(w, target, 1, start + TEST_REVIEW_STALL_MS + 62 * MINUTE);
    expect(errors()).toHaveLength(2);
    // A pass that woke the row (or looked and moved it back) since is progress: nothing is said while it keeps going.
    await w.h.store.update({ key: testReviewDueKey(ORG, target), ops: [change.set("wokeAt", w.clock.ms + 61 * MINUTE)] });
    await passes(w, target, 1, w.clock.ms + 62 * MINUTE);
    expect(errors()).toHaveLength(2);
  }, 600_000);
});

// E2E-C r2 alarm 1 (HO-09, 2026-12-17): the card stayed on "Checking" for 24 minutes at about 60 open pull requests. The merge job runs the reviews of Rovara's own tests inside its 20 s window: a review started with just over its
// own least time left used the commit's reserve, the job was cut before its commit (`commit_reserve`), and the cut row was claimed into the TIMED band one poll on, where it sorted behind every overdue quiet row and ran 7 and
// 9 minutes later.
//
// What these show, on the deployed composition (`createBrokerCoreServices`: per-PR jobs, four at once, the real reconcile, standing and Check) with 60 open pull requests and store calls that take time:
//   1. a job cut before its commit is put back at the front of the WOKEN band, due at its pass's end, so the company's NEXT pass runs it and commits, however soon that starts (the companies' passes rotate): never
//      after the queue. Past `CUT_REQUEUE_MAX` cuts in a row it waits in the timed band as a failed job does, and the other rows keep their share of every pass (the bands are taken in turn);
//   2. a review starts only while its own time AND the commit after it are left (`REVIEW_COMMIT_RESERVE_MS`); otherwise it waits for the next pass, at the front of the woken band. A review that takes its whole time never
//      cuts its own job's commit, wherever the job falls in the pass;
//   3. a job that asked a review is read again by the next pass too (the answer's words reach the card a minute later).
// The review is simulated where the real one is called (`verifyPublishedChanges`, given the pass's `endsAt`): it takes simulated time, starts only under the same rule as `runTestReviews` (`TEST_REVIEW_START_MIN_MS` before
// `endsAt`), is kept once answered (`paidStore`), and then the real verify runs.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { companyScoped } from "@agentx/contracts";
import { host, ORG } from "../support/service-host.js";
import { makeDue } from "../support/merge-due.js";
import { TASK_ID } from "../support/merge-world.js";
import { coreTaskMarkKey } from "../../packages/broker/src/core-host/core-task-mark.js";
import { recoveryRowKey } from "../../packages/broker/src/core/merge/store.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { linkedChangeRequestStep } from "../../packages/broker/src/core/proof/revert/linked-change-requests.js";
import { mergeDueEntryOf, mergeDueMoveItems } from "../../packages/broker/src/core/merge/merge-due.js";
import { createBrokerCoreServices } from "../../packages/broker/src/aws/core-job-services.js";
import { COMMIT_RESERVE_MS, CUT_REQUEUE_MAX, REVIEW_COMMIT_RESERVE_MS, forgetFeedbackCollections, forgetRateThrottle } from "../../packages/broker/src/services/merge-tracking.js";
import { TEST_REVIEW_START_MIN_MS } from "../../packages/broker/src/core/build-step/test-review-run.js";
import type * as ChangedFilesModule from "../../packages/broker/src/core/build-step/changed-files.js";

/** The simulated review of the task under test: how long it takes, whether it was kept, and what each visit did. */
const review = vi.hoisted(() => ({ taskId: "", ms: 0, kept: false, offsetMs: 0, clock: undefined as undefined | { ms: number }, visits: [] as Array<"asked" | "waited" | "kept"> }));

vi.mock("../../packages/broker/src/core/build-step/changed-files.js", async (importOriginal) => {
  const real = await importOriginal<typeof ChangedFilesModule>();
  return {
    ...real,
    verifyPublishedChanges: async (deps: Parameters<typeof real.verifyPublishedChanges>[0], task: { taskId: string }, beforeRequest?: () => void, pass: ChangedFilesModule.VerifyPassOptions = {}) => {
      if (task.taskId === review.taskId && review.clock !== undefined) {
        // `offsetMs`: the first visit's job starts this late in its pass (the jobs before it in its slot, its own reads before the review).
        if (review.visits.length === 0) review.clock.ms += review.offsetMs;
        if (review.kept) review.visits.push("kept");
        // The same rule as `runTestReviews` (`timeToStartReview`): a review starts only with `TEST_REVIEW_START_MIN_MS` before the pass's `endsAt`.
        else if (pass.endsAt === undefined || pass.endsAt - review.clock.ms >= TEST_REVIEW_START_MIN_MS) { review.clock.ms += review.ms; review.kept = true; review.visits.push("asked"); pass.onReviewAsked?.(); }
        else { review.visits.push("waited"); pass.onReviewWaiting?.(); }
      }
      return await real.verifyPublishedChanges(deps, task as never, beforeRequest, pass);
    },
  };
});

beforeEach(() => { forgetFeedbackCollections(); forgetRateThrottle(); Object.assign(review, { taskId: "", ms: 0, kept: false, offsetMs: 0, clock: undefined, visits: [] }); });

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
  const services = createBrokerCoreServices({ companyId: ORG, flow: w.h.flow, registry: w.registry, ciMode: async () => "their_ci_fix" as const, people: w.people, summary: { facts: w.sessions.deps.facts, cost: w.sessions.deps.cost }, notification: { companyOf: async () => ORG }, now: () => new Date(w.clock.ms), log: (entry) => { lines.push(entry); } });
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
  it("60 open pull requests: a review that outruns its time cuts the commit; the row is due at the front of the woken band at its pass's end, and the next pass commits it (60 to 90 s after the cut)", async () => {
    const target = TASK_ID;
    const w = await world(60, [target]);
    // A review that takes longer than its own time and the reserve together (a slow model call): the commit cannot fit.
    Object.assign(review, { taskId: target, ms: 20_000 - REVIEW_COMMIT_RESERVE_MS + 1_000 });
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
    // The next pass of the minute schedule runs it first: the kept answer is read, and the card is committed.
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
    Object.assign(review, { taskId: target, ms: 20_000 - REVIEW_COMMIT_RESERVE_MS + 1_000 });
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

  // Two ways a job fails after a review: cut before its commit (the review took the commit's reserve), and a job whose read failed (this world's verify answers "could not read", a task failure).
  for (const [kind, reviewMs, outcome] of [["cut before its commit", 20_000 - COMMIT_RESERVE_MS + 500, "cut_before_commit"], ["failed after its review", 20_000 - REVIEW_COMMIT_RESERVE_MS + 1_000, "committed"]] as const) {
    it(`past CUT_REQUEUE_MAX failures in a row (${kind}), the row waits in the timed band as a failed job does: a row that fails every time cannot take a woken slot each minute`, async () => {
      const target = TASK_ID;
      // The other 59 are open and quiet (due an hour on): the row under test is the one job of each pass.
      const w = await world(60, [target], 60 * MINUTE);
      Object.assign(review, { taskId: target });
      const start = w.clock.ms;
      const bands: Array<string | undefined> = [];
      const outcomes: unknown[] = [];
      for (let minute = 0; minute <= CUT_REQUEUE_MAX; minute += 1) {
        w.clock.ms = Math.max(w.clock.ms, start + minute * MINUTE);
        const from = w.lines.length;
        // Every visit asks a slow review again (never kept).
        Object.assign(review, { kept: false, ms: reviewMs });
        await w.services["merge-tracking"].pass({ budgetMs: 20_000 });
        outcomes.push(w.lines.slice(from).find((line) => line["event"] === "merge job cost" && line["taskId"] === target)?.["outcome"]);
        bands.push((await dueOf(w, target))?.band);
      }
      expect(outcomes).toEqual(Array.from({ length: CUT_REQUEUE_MAX + 1 }, () => outcome));
      // The first CUT_REQUEUE_MAX are put back for the next pass, in the woken band; the next is left to its failure wait in the timed band (one poll times its attempts).
      expect(bands).toEqual([...Array.from({ length: CUT_REQUEUE_MAX }, () => "W"), "T"]);
      const row = (await w.h.store.get(recoveryRowKey(target)))!;
      expect(row["attempts"]).toBe(CUT_REQUEUE_MAX + 1);
      expect(row["nextAttemptAt"]).toBeGreaterThanOrEqual((row["lastAttemptAt"] as number) + CUT_REQUEUE_MAX * MINUTE);
    }, 600_000);
  }
});

describe("a review never cuts its own job's commit", () => {
  // The pull request under test is the one due; the other 59 are open and quiet (due an hour on), so the simulated clock is this job's own time. Its job starts 0 to 15 s into its pass. A row's FIRST job (its cold reads:
  // its first standing and Check, about 6 s in this harness) can still be cut after a review: that is test 1's case, committed by the next pass.
  for (const reviewMs of [TEST_REVIEW_START_MIN_MS / 2, TEST_REVIEW_START_MIN_MS - 1_000, TEST_REVIEW_START_MIN_MS]) {
    it(`a review of ${String(reviewMs / 1000)} s (within its own time), its job starting anywhere in the pass: never cut for the commit's reserve; a review with no room waits for the next pass, at the front, and the card is committed`, async () => {
      for (let offsetMs = 0; offsetMs <= 15_000; offsetMs += 1_000) {
        const w = await world(60, [TASK_ID], 60 * MINUTE);
        // A row read before (as HO-09's was: its standing and Check stand): the first job's cold reads (its first standing and Check) are not the review's. Then a new head wakes it, and its review is owed.
        await passes(w, TASK_ID, 1);
        const start = w.clock.ms + MINUTE;
        await makeDue(w.h.store, ORG, TASK_ID, start, "W");
        Object.assign(review, { taskId: TASK_ID, ms: reviewMs, kept: false, offsetMs, visits: [] });
        const seen = await passes(w, TASK_ID, 3, start);
        const where = `job ${String(offsetMs / 1000)} s into its pass: ${JSON.stringify(seen)} ${JSON.stringify(review.visits)}`;
        expect(seen.filter((pass) => pass.outcome === "cut_before_commit"), where).toEqual([]);
        // Asked in the first pass when the review and the commit after it fit, else waited once and asked by the next pass (the row is at the front of the woken band then).
        expect([["asked", "kept"], ["waited", "asked"]], where).toContainEqual(review.visits.slice(0, 2));
        // Positive control: a job at the front of its pass has the room, and asks it at once.
        if (offsetMs === 0) expect(review.visits[0], where).toBe("asked");
        // The row ran in each of the first two passes (a job that asked a review, or whose review waited, is read again by the next pass), and every job committed.
        expect(seen.slice(0, 2).map((pass) => committed(pass.outcome)), where).toEqual([true, true]);
      }
    }, 900_000);
  }
});

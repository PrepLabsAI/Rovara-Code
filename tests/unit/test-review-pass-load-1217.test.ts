// Lane R (E2E-C r3, owner choice (a)): the reviews of Rovara's own tests run in a pass of their own, and a card never waits on "Checking" behind the merge job's time.
//
// The root cause (E2E-C-R3-INV1): the merge job asked the owed reviews inside its 20 s window, and since hotfix H's commit reserve a review could start only in the first ~3.7 s of a job, so it was put off on almost every pass
// (`test_review.waiting deferred=1`) and cards sat on "Checking" for 20 to 41 minutes.
//
// What these show, on the DEPLOYED composition (`createBrokerCoreServices`: the per-PR merge jobs, four at once, the real due index, wake, standing and Check, and the new `test-reviews` pass) with 60 open pull requests and store
// calls that take time:
//   1. 12 pull requests opened at once, each owing 2 to 5 reviews of Rovara's own tests (two of them get a "strengthen a test" push after their first round, owing new reviews again), each reach a final card (a merge job that
//      committed after the last of its reviews was kept) in under 20 minutes of simulated time from the pull request's open. The merge job never starts a review (`verifyPublishedChanges` is given no `endsAt`, only `reviewsOwed`).
//   2. The pass is fair across companies: with several companies owing reviews at once, under the real per-company runner (`runPerCompany`, the job's own share floor), every company's reviews are asked and none waits behind another for good.
//
// The review itself is simulated where the real one is called (`reviewOwedTestsOfTask`, the pass's one entry): its owed reviews are asked one after another, each starting only under the real rule (`TEST_REVIEW_START_MIN_MS` before
// the pass's `endsAt`), each taking 6 to 9 s of simulated time. Time is simulated by a discrete-event clock: a review sleeps until its end, so the pass's tasks run at the same time as on the deployed function.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { companyScoped } from "@agentx/contracts";
import { host, ORG } from "../support/service-host.js";
import { TASK_ID } from "../support/merge-world.js";
import { coreTaskMarkKey } from "../../packages/broker/src/core-host/core-task-mark.js";
import { recoveryRowKey } from "../../packages/broker/src/core/merge/store.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { linkedChangeRequestStep } from "../../packages/broker/src/core/proof/revert/linked-change-requests.js";
import { mergeDueMoveItems } from "../../packages/broker/src/core/merge/merge-due.js";
import { createBrokerCoreServices } from "../../packages/broker/src/aws/core-job-services.js";
import { forgetFeedbackCollections, forgetRateThrottle, wakeMergeTracking } from "../../packages/broker/src/services/merge-tracking.js";
import { TEST_REVIEW_START_MIN_MS } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { markTestReviewDue, runTestReviewPass, testReviewDueKey, TEST_REVIEW_TASK_MIN_MS } from "../../packages/broker/src/core/build-step/test-review-pass.js";
import { CORE_JOBS, companyShareMinMs, companyStartMinMs, rotationAt, runPerCompany } from "../../packages/broker/src/core-host/jobs.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import type * as ChangedFilesModule from "../../packages/broker/src/core/build-step/changed-files.js";

/** The simulated reviews: per task, the reviews still owed and how long each takes; when the last was kept; what the merge job did. */
const sim = vi.hoisted(() => ({
  clock: { ms: 0 },
  pending: [] as Array<{ t: number; resolve: () => void }>,
  pumping: false,
  tasks: new Map<string, { owed: number; ms: number; keptAt?: number; asked: number; marks: number }>(),
  inJob: [] as Array<{ taskId: string; endsAt: unknown; waiting: boolean; asked: boolean }>,
}));

/** Sleeps `ms` of simulated time: the clock moves to the earliest sleeper's end only once every runnable task has reached its own sleep (one macrotask turn with nothing else to run). */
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
    // The merge job: a task with reviews still owed is put on the review pass's list (as `noteReviewsOwed` does); the job is never given a time to start one.
    verifyPublishedChanges: async (deps: Parameters<typeof real.verifyPublishedChanges>[0], task: { taskId: string }, beforeRequest?: () => void, pass: ChangedFilesModule.VerifyPassOptions = {}) => {
      const owed = sim.tasks.get(task.taskId);
      sim.inJob.push({ taskId: task.taskId, endsAt: pass.endsAt, waiting: pass.onReviewWaiting !== undefined, asked: pass.onReviewAsked !== undefined });
      if (owed !== undefined && owed.owed > 0 && pass.reviewsOwed !== undefined) { owed.marks += 1; await pass.reviewsOwed(); }
      return await real.verifyPublishedChanges(deps, task as never, beforeRequest, pass);
    },
    // The review pass's one entry: the owed reviews one after another, each started only with `TEST_REVIEW_START_MIN_MS` before `endsAt` (the real `runTestReviews` rule), each kept when answered.
    reviewOwedTestsOfTask: async (_deps: unknown, task: { taskId: string }, pass: ChangedFilesModule.VerifyPassOptions) => {
      const owed = sim.tasks.get(task.taskId);
      if (owed === undefined || owed.owed === 0) return "settled";
      let asked = 0;
      while (owed.owed > 0) {
        if (pass.endsAt !== undefined && pass.endsAt - sim.clock.ms < TEST_REVIEW_START_MIN_MS) { pass.onReviewWaiting?.(); break; }
        await sleep(owed.ms);
        owed.owed -= 1;
        owed.asked += 1;
        asked += 1;
        if (owed.owed === 0) owed.keptAt = sim.clock.ms;
      }
      return asked > 0 ? "reviewed" : "waiting";
    },
  };
});

beforeEach(() => { forgetFeedbackCollections(); forgetRateThrottle(); sim.pending = []; sim.pumping = false; sim.tasks.clear(); sim.inJob = []; });

const MINUTE = 60_000;
/** Simulated time one store call takes (DynamoDB plus the GitHub round trips around it), as in merge-sweep-load-1216 and merge-review-requeue-1217. */
const STORE_OP_MS = 40;
const idOf = (n: number): string => `${String(n + 10).padStart(4, "0")}0000-0000-4000-8000-000000000000`;

/** `open` open pull requests, each a task with its own head and green CI. Every row is due in the timed band (quiet rows past their poll); none is woken yet. */
async function world(open: number) {
  const w = await host();
  w.h.deps.codeHosts = w.registry;
  const meta = (await w.h.store.get(taskKey(TASK_ID)))!;
  const ids = [TASK_ID];
  for (let n = 0; n < open - 1; n += 1) {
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
    ids.push(id);
  }
  for (const [index, id] of ids.entries()) {
    await w.h.store.put({ item: { ...recoveryRowKey(id), entityType: "WORKFLOW_MERGE_RECOVERY", kind: "tracking", taskId: id, nextAttemptAt: 0, attempts: 0, quiet: 3, lastAttemptAt: 1, lastHintAt: 1, lastHintKind: "pull_request" } });
    expect((await w.h.store.transact(mergeDueMoveItems({ companyId: ORG, taskId: id, fromSk: undefined, to: { band: "T", atMs: index } }).items)).applied).toBe(true);
  }
  await w.h.store.put({ item: { pk: companyScoped(ORG, "MERGE_DUE_ENROL"), sk: "STATE", done: true, at: w.clock.ms } });
  for (const method of ["get", "getMany", "query", "put", "update", "delete", "transact"] as const) {
    const original = (w.h.store[method] as (...args: unknown[]) => Promise<unknown>).bind(w.h.store);
    (w.h.store as unknown as Record<string, unknown>)[method] = async (...args: unknown[]) => { w.clock.ms += STORE_OP_MS; return await original(...args); };
  }
  const lines: Array<Record<string, unknown>> = [];
  const services = createBrokerCoreServices({ companyId: ORG, flow: w.h.flow, registry: w.registry, ciMode: async () => "their_ci_fix" as const, people: w.people, summary: { facts: w.sessions.deps.facts, cost: w.sessions.deps.cost }, notification: { companyOf: async () => ORG }, now: () => new Date(w.clock.ms), log: (entry) => { lines.push(entry); } });
  sim.clock = w.clock;
  return { ...w, ids, lines, services };
}
type World = Awaited<ReturnType<typeof world>>;

/** A pull request opened (or pushed): GitHub's webhook wakes its row (the woken band, due now). */
const webhook = async (w: World, taskId: string): Promise<void> => { await wakeMergeTracking(w.h.store, taskId, w.clock.ms); };
const committed = (outcome: unknown): boolean => outcome === "committed" || outcome === "no_commit";

describe("Lane R: owed test reviews in their own pass, at 60 open pull requests", () => {
  for (const count of [12, 24]) it(`${String(count)} pull requests opened at once (2 with a 'strengthen a test' push after their first round): each reaches a final card in under 20 minutes from its open; the merge job never starts a review`, async () => {
    const w = await world(60);
    // `count` of the 60 owe reviews of Rovara's own tests: 2 to 5 each, 6 to 9 s each (a review asks the model once per check, or once per requirement read from its own tests).
    const owing = [TASK_ID, ...Array.from({ length: count - 1 }, (_, n) => idOf(n * 2 + 1))];
    const strengthened = new Set([owing[3]!, owing[8]!]);
    const start = w.clock.ms;
    const openedAt = new Map<string, number>();
    for (const [index, taskId] of owing.entries()) {
      sim.tasks.set(taskId, { owed: 2 + (index % 4), ms: 6_000 + (index % 4) * 1_000, asked: 0, marks: 0 });
      openedAt.set(taskId, w.clock.ms);
      await webhook(w, taskId);
    }
    const finalAt = new Map<string, number>();
    const pushedAt = new Map<string, number>();
    const waitingFinal = new Set(owing);
    for (let minute = 0; minute < 25 && waitingFinal.size > 0; minute += 1) {
      // The minute's schedule: the merge jobs first (the worst case for a review kept in this minute: its commit waits for the next minute's pass), then the review pass.
      w.clock.ms = Math.max(w.clock.ms, start + minute * MINUTE);
      const from = w.lines.length;
      const begun = w.clock.ms;
      await w.services["merge-tracking"].pass({ budgetMs: 20_000 });
      for (const line of w.lines.slice(from).filter((entry) => entry["event"] === "merge job cost")) {
        const taskId = String(line["taskId"]);
        const owed = sim.tasks.get(taskId);
        // Final: a merge job that committed and began after the last of the task's reviews was kept.
        if (owed === undefined || !waitingFinal.has(taskId) || owed.owed > 0 || owed.keptAt === undefined || owed.keptAt > begun || !committed(line["outcome"])) continue;
        const ended = begun + Number(line["ms"]);
        // The "strengthen a test" round: Rovara's own push after the first round's answers, with new reviews owed for the new head.
        if (strengthened.has(taskId) && !pushedAt.has(taskId)) {
          pushedAt.set(taskId, ended);
          Object.assign(owed, { owed: 2, keptAt: undefined });
          w.clock.ms = Math.max(w.clock.ms, ended);
          await webhook(w, taskId);
          continue;
        }
        finalAt.set(taskId, ended);
        waitingFinal.delete(taskId);
      }
      w.clock.ms = Math.max(w.clock.ms, begun + 20_000);
      await w.services["test-reviews"].pass({ budgetMs: 20_000 });
    }
    const minutes = owing.map((taskId) => ({ taskId: taskId.slice(0, 4), strengthened: strengthened.has(taskId), openToFinalMin: Number((((finalAt.get(taskId) ?? Number.NaN) - openedAt.get(taskId)!) / MINUTE).toFixed(2)), pushToFinalMin: pushedAt.has(taskId) ? Number(((finalAt.get(taskId)! - pushedAt.get(taskId)!) / MINUTE).toFixed(2)) : undefined, reviews: sim.tasks.get(taskId)!.asked }));
    console.log(JSON.stringify({ open: 60, owing: owing.length, slowestOpenToFinalMin: Math.max(...minutes.map((entry) => entry.openToFinalMin)), minutes }));
    for (const entry of minutes) expect(entry.openToFinalMin, JSON.stringify(entry)).toBeLessThan(20);
    // The merge job never had a review to start: no time was given it for one, and nothing told it a review waits or was asked.
    expect(sim.inJob.length).toBeGreaterThan(0);
    expect(sim.inJob.filter((visit) => visit.endsAt !== undefined || visit.waiting || visit.asked)).toEqual([]);
    // Every owed task was put on the review pass's list by its merge job, and once every answer was kept its row left the list.
    for (const taskId of owing) expect(sim.tasks.get(taskId)!.marks, taskId).toBeGreaterThan(0);
    await w.services["test-reviews"].pass({ budgetMs: 20_000 });
    for (const taskId of owing) expect(await w.h.store.get(testReviewDueKey(ORG, taskId)), taskId).toBeUndefined();
  }, 900_000);
});

describe("Lane R: the review pass is fair across companies", () => {
  const job = CORE_JOBS.find((entry) => entry.name === "test-reviews")!;
  /** One company's due tasks and the pass over them, on its own store (each company's runtime has its own). */
  function company(companyId: string, tasks: number, reviews: number) {
    const store = new MemoryDocumentStore();
    const ids = Array.from({ length: tasks }, (_, n) => `${companyId.slice(-4)}${String(n).padStart(4, "0")}-0000-4000-8000-000000000000`);
    const wakes: string[] = [];
    return {
      companyId, ids, wakes, store,
      async seed() {
        for (const id of ids) {
          await store.put({ item: { ...taskKey(id), taskId: id, companyId, workspaceId: "ws-1" } });
          await markTestReviewDue(store, companyId, id, sim.clock.ms);
          sim.tasks.set(id, { owed: reviews, ms: 7_000, asked: 0, marks: 1 });
        }
      },
      pass: (budgetMs: number) => runTestReviewPass({
        flow: { store, companyId, now: () => new Date(sim.clock.ms) } as never, paidStore: store, companyId, now: () => sim.clock.ms, endsAt: sim.clock.ms + budgetMs, log: () => undefined,
        readBudget: () => ({ beforeRequest: () => undefined, stop: () => undefined }), wake: async (taskId) => { wakes.push(taskId); }, pausedUntil: async () => undefined, pause: async () => undefined,
      }),
    };
  }

  it("the job's share floor lets a company it runs start its first review (a share of exactly the floor is never only reads)", () => {
    expect(companyShareMinMs(job)).toBe(TEST_REVIEW_TASK_MIN_MS);
    expect(companyStartMinMs(job)).toBe(TEST_REVIEW_TASK_MIN_MS);
    expect(TEST_REVIEW_TASK_MIN_MS).toBeGreaterThan(TEST_REVIEW_START_MIN_MS);
  });

  // The per-company runner rotates its first place over every company the job serves (idle ones too), and a company with work needs the job's floor at its start, so the bound is one turn of that rotation: a company that owes
  // reviews has one kept at least once every N minutes (N = the companies served), never later, and all of them end.
  for (const count of [2, 3, 5, 8]) {
    it(`${String(count)} companies each owing 6 tasks of 3 reviews (and 4 idle companies), under the real per-company runner: no company waits more than one rotation for a kept review, and every review is kept within 20 minutes`, async () => {
      sim.clock.ms = Date.parse("2026-12-17T10:00:00.000Z");
      const start = sim.clock.ms;
      const companies = Array.from({ length: count }, (_, n) => company(`org_lanercompany${String(n).padStart(4, "0")}`, 6, 3));
      // Idle companies too (served, nothing due): they take no share from the ones with work.
      const idle = Array.from({ length: 4 }, (_, n) => `org_laneridle${String(n).padStart(4, "0")}`);
      for (const entry of companies) await entry.seed();
      const firstKept = new Map<string, number>();
      const allKept = new Map<string, number>();
      // The longest a company that still owed reviews went without one kept (minutes): the starvation measure.
      const lastKept = new Map<string, { minute: number; asked: number }>(companies.map((entry) => [entry.companyId, { minute: 0, asked: 0 }]));
      const longestGap = new Map<string, number>();
      for (let minute = 0; minute < 30 && allKept.size < count; minute += 1) {
        sim.clock.ms = Math.max(sim.clock.ms, start + minute * MINUTE);
        await runPerCompany([...companies.map((entry) => entry.companyId), ...idle], async (companyId, leftMs) => {
          const entry = companies.find((candidate) => candidate.companyId === companyId);
          return entry === undefined ? {} : { ...(await entry.pass(leftMs)) };
        }, { rotation: rotationAt(job.trigger, sim.clock.ms), budgetMs: 20_000, nowMs: () => sim.clock.ms, minShareMs: companyShareMinMs(job), minStartMs: companyStartMinMs(job) });
        for (const entry of companies) {
          const asked = entry.ids.map((id) => sim.tasks.get(id)!);
          const count = asked.reduce((total, task) => total + task.asked, 0);
          const last = lastKept.get(entry.companyId)!;
          if (!allKept.has(entry.companyId)) longestGap.set(entry.companyId, Math.max(longestGap.get(entry.companyId) ?? 0, minute + 1 - last.minute));
          if (count > last.asked) lastKept.set(entry.companyId, { minute: minute + 1, asked: count });
          if (!firstKept.has(entry.companyId) && asked.some((task) => task.asked > 0)) firstKept.set(entry.companyId, minute + 1);
          if (!allKept.has(entry.companyId) && asked.every((task) => task.owed === 0)) allKept.set(entry.companyId, minute + 1);
        }
      }
      console.log(JSON.stringify({ companies: count, firstKeptMinute: [...firstKept.values()], allKeptMinute: [...allKept.values()], longestGapMinutes: [...longestGap.values()] }));
      expect(firstKept.size).toBe(count);
      expect(allKept.size).toBe(count);
      const served = count + idle.length;
      for (const minute of firstKept.values()) expect(minute).toBeLessThanOrEqual(served);
      for (const gap of longestGap.values()) expect(gap).toBeLessThanOrEqual(served);
      for (const minute of allKept.values()) expect(minute).toBeLessThanOrEqual(20);
      // Each kept answer woke its task's merge row.
      for (const entry of companies) expect(new Set(entry.wakes)).toEqual(new Set(entry.ids));
    }, 300_000);
  }
});

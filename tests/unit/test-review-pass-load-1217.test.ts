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
// TR2 (review of TR, P3): 3. "a review that needs more time than a late look has" runs on the REAL review path (the real `reviewOwedTestsOfTask`, so the real start and call gates, claim, meter, call cap and kept row); only the
// model call is simulated, on the simulated clock, and the review's own deadline runs on that clock too. Turning the real call gate off (`callFitsPass`) fails it. Sections 1 and 2 test the merge job's hand-off, the pass's
// ordering and the per-company share floors; for them (only) the review is a stand-in that applies the same rules, so they are not proof of the gate.
//
// In sections 1 and 2 the review is simulated where the real one is called (`reviewOwedTestsOfTask`, the pass's one entry): its owed reviews are asked one after another, each starting only under the real rules (`TEST_REVIEW_START_MIN_MS` before
// the pass's `endsAt`, and Batch TR's: the call's cap, the time left less the commit margin, covers the estimate from its prompt, `reviewCallFits`), each cut at that cap when it is slower. Batch TR: each takes the time measured on beta
// (E2E-C r16c7): 9 to 15 s for a 14 to 20 KB prompt, 18 to 25 s for a 26 KB one, in the deployed pass (`test-reviews` on the 60 s function: 50 s). Time is simulated by a discrete-event clock: a review sleeps until its end, so the
// pass's tasks run at the same time as on the deployed function.
import { appendFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { companyScoped, CORE_BROKER_TIMEOUT_SECONDS, PROOF_RULES_VERSION, testReviewKeyForRequirement, type PlanDocument } from "@agentx/contracts";
import { host, ORG } from "../support/service-host.js";
import { TASK_ID } from "../support/merge-world.js";
import { coreTaskMarkKey } from "../../packages/broker/src/core-host/core-task-mark.js";
import { recoveryRowKey } from "../../packages/broker/src/core/merge/store.js";
import { taskKey } from "../../packages/broker/src/core/task-flow/keys.js";
import { linkedChangeRequestStep } from "../../packages/broker/src/core/proof/revert/linked-change-requests.js";
import { mergeDueMoveItems } from "../../packages/broker/src/core/merge/merge-due.js";
import { createBrokerCoreServices } from "../../packages/broker/src/aws/core-job-services.js";
import { forgetFeedbackCollections, forgetRateThrottle, wakeMergeTracking } from "../../packages/broker/src/services/merge-tracking.js";
import { TEST_REVIEW_CALL_ESTIMATE_MAX_MS, TEST_REVIEW_COMMIT_MARGIN_MS, TEST_REVIEW_START_MIN_MS, readKeptTestRules, reviewCallEstimateMs, reviewCallFits, runTestReviews } from "../../packages/broker/src/core/build-step/test-review-run.js";
import { markTestReviewDue, runTestReviewPass, testReviewDueKey, TEST_REVIEW_COMPANY_SHARE_MIN_MS, TEST_REVIEW_READS_MS, TEST_REVIEW_TASK_MIN_MS } from "../../packages/broker/src/core/build-step/test-review-pass.js";
import { CORE_JOBS, companyShareMinMs, companyStartMinMs, rotationAt, runPerCompany } from "../../packages/broker/src/core-host/jobs.js";
import { scheduledJobBudgetMs } from "../../packages/broker/src/core-host/app.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { publishedDiffKey, verifiedFilesKey } from "../../packages/broker/src/core/build-step/changed-files.js";
import type * as ChangedFilesModule from "../../packages/broker/src/core/build-step/changed-files.js";
import { WorkflowSnapshotSchema, createCandidateManifest, createWorkflowSnapshot, type WorkflowSnapshot } from "../../packages/contracts/src/task-workflow-node.js";
import type { ProofContext } from "../../packages/broker/src/core/proof/proof-section.js";
import { createAdapterRegistry } from "../../packages/broker/src/ports/adapter-registry.js";
import { workspaceKeys } from "../../packages/broker/src/core/task-flow/workspace-location.js";
import { replyForEach } from "../support/test-review-replies.js";

/** The simulated reviews: per task, the reviews still owed and how long each takes; when the last was kept; what the merge job did. */
const sim = vi.hoisted(() => ({
  on: false,
  clock: { ms: 0 },
  pending: [] as Array<{ t: number; resolve: () => void }>,
  pumping: false,
  /** Per task: the reviews still owed, how long each call takes, its prompt's size (default 16 KB), when the last was kept, how many were asked, marked, cut at the pass's end, and put off for want of time. */
  tasks: new Map<string, { owed: number; ms: number; promptBytes?: number; keptAt?: number; asked: number; marks: number; cuts?: number; putOff?: number }>(),
  inJob: [] as Array<{ taskId: string; endsAt: unknown; waiting: boolean; asked: boolean }>,
  /** Every call started: the task, the call's cap (the time left less the commit margin) and its estimate. */
  starts: [] as Array<{ taskId: string; capMs: number; estimateMs: number; at: number }>,
  /** TR2: the review pass's one entry is the REAL one (`reviewOwedTestsOfTask`: the real gate, claim, meter, call cap and kept row); only the model call is simulated. */
  real: false,
  /** The end of the pass that runs now (the call's cap is the time left to it less the commit margin). */
  passEndsAt: 0,
  /** Per task: the bytes of the prompt its review sent. */
  prompts: new Map<string, number>(),
}));

/** Sleeps `ms` of simulated time: the clock moves to the earliest sleeper's end only once every runnable task has reached its own sleep (one macrotask turn with nothing else to run). */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { sim.pending.push({ t: sim.clock.ms + ms, resolve }); pump(); });
}
/** Sleeps `ms` of simulated time, or rejects when `signal` aborts first (the review's own deadline cancelled the call): the sleeper is then taken off the clock. */
function sleepUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const entry = { t: sim.clock.ms + ms, resolve: () => { signal.removeEventListener("abort", onAbort); resolve(); } };
    const onAbort = () => { const index = sim.pending.indexOf(entry); if (index >= 0) sim.pending.splice(index, 1); reject(new Error("aborted")); };
    if (signal.aborted) { onAbort(); return; }
    signal.addEventListener("abort", onAbort, { once: true });
    sim.pending.push(entry);
    pump();
  });
}
/** The code's own timers (a review's deadline, a retry's wait) on the simulated clock, while a real-path pass runs: a deadline fires at its simulated time, before any sleeper that ends later. */
function simSetTimeout(callback: (...args: unknown[]) => void, ms = 0, ...args: unknown[]): unknown {
  const entry = { t: sim.clock.ms + Math.max(0, ms), resolve: () => callback(...args) };
  sim.pending.push(entry);
  pump();
  return entry;
}
function simClearTimeout(handle: unknown): void {
  const index = sim.pending.indexOf(handle as (typeof sim.pending)[number]);
  if (index >= 0) sim.pending.splice(index, 1);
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
    // The review pass's one entry: the owed reviews one after another, each started only under the real rules (`TEST_REVIEW_START_MIN_MS` before `endsAt`, and a call cap that covers the estimate from its prompt), each kept when
    // answered, or cut at its cap (the time left less the commit margin) when slower: then kept as cut short and asked again by a later pass, as `runTestReviews` does.
    reviewOwedTestsOfTask: async (deps: Parameters<typeof real.reviewOwedTestsOfTask>[0], task: { taskId: string }, pass: ChangedFilesModule.VerifyPassOptions) => {
      if (sim.real) return await real.reviewOwedTestsOfTask(deps, task as never, pass);
      const owed = sim.tasks.get(task.taskId);
      if (owed === undefined || owed.owed === 0) return "settled";
      let asked = 0;
      while (owed.owed > 0) {
        const estimateMs = reviewCallEstimateMs(owed.promptBytes ?? 16_000);
        if (pass.endsAt !== undefined && (pass.endsAt - sim.clock.ms < TEST_REVIEW_START_MIN_MS || !reviewCallFits(pass.endsAt, sim.clock.ms, estimateMs))) { owed.putOff = (owed.putOff ?? 0) + 1; pass.onReviewNeedsTime?.(); pass.onReviewWaiting?.(); break; }
        const capMs = pass.endsAt === undefined ? Number.POSITIVE_INFINITY : pass.endsAt - sim.clock.ms - TEST_REVIEW_COMMIT_MARGIN_MS;
        sim.starts.push({ taskId: task.taskId, capMs, estimateMs, at: sim.clock.ms });
        asked += 1;
        if (owed.ms > capMs) { await sleep(capMs); owed.cuts = (owed.cuts ?? 0) + 1; break; }
        await sleep(owed.ms);
        owed.owed -= 1;
        owed.asked += 1;
        if (owed.owed === 0) owed.keptAt = sim.clock.ms;
      }
      return asked > 0 ? "reviewed" : "waiting";
    },
  };
});

beforeEach(() => { forgetFeedbackCollections(); forgetRateThrottle(); Object.assign(sim, { on: false, pending: [], pumping: false, inJob: [], starts: [], real: false, passEndsAt: 0 }); sim.tasks.clear(); sim.prompts.clear(); });

const MINUTE = 60_000;
/** Batch TR: the deployed review pass's budget: the `test-reviews` job on the 60 s broker function, less its exit margin. */
const REVIEW_BUDGET_MS = scheduledJobBudgetMs(CORE_JOBS.find((entry) => entry.name === "test-reviews")!, 50_000, CORE_BROKER_TIMEOUT_SECONDS * 1_000);
/** Measured on beta (E2E-C r16c7): a review of a 14 to 20 KB prompt answers in 9 to 15 s; X11's 26.4 KB prompt needs 18 to 25 s. */
/** Writes a test's numbers to `TR_PROOF_FILE` when it is set (the lane's proof numbers; a passing test's console is not shown). */
const proof = (entry: Record<string, unknown>): void => { if (process.env["TR_PROOF_FILE"] !== undefined) appendFileSync(process.env["TR_PROOF_FILE"], `${JSON.stringify(entry)}\n`); };
const normalReview = (n: number): { ms: number; promptBytes: number } => ({ ms: 9_000 + (n % 7) * 1_000, promptBytes: 14_000 + (n % 7) * 1_000 });
const largeReview = (n: number): { ms: number; promptBytes: number } => ({ ms: 18_000 + (n % 8) * 1_000, promptBytes: 26_433 });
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
    // A store call is a sleep of simulated time while the passes run (the merge pass and the review pass run at the same time, as their schedules do on the deployed function).
    (w.h.store as unknown as Record<string, unknown>)[method] = async (...args: unknown[]) => { if (sim.on) await sleep(STORE_OP_MS); else w.clock.ms += STORE_OP_MS; return await original(...args); };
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
    // `count` of the 60 owe reviews of Rovara's own tests: 2 to 5 each (a review asks the model once per check, or once per requirement read from its own tests); Batch TR: 9 to 15 s each, and every 6th task's prompt is 26 KB
    // (18 to 25 s), as measured on beta.
    const owing = [TASK_ID, ...Array.from({ length: count - 1 }, (_, n) => idOf(n * 2 + 1))];
    const strengthened = new Set([owing[3]!, owing[8]!]);
    const start = w.clock.ms;
    const openedAt = new Map<string, number>();
    for (const [index, taskId] of owing.entries()) {
      sim.tasks.set(taskId, { owed: 2 + (index % 4), ...(index % 6 === 5 ? largeReview(index) : normalReview(index)), asked: 0, marks: 0 });
      openedAt.set(taskId, w.clock.ms);
      await webhook(w, taskId);
    }
    const finalAt = new Map<string, number>();
    const pushedAt = new Map<string, number>();
    const waitingFinal = new Set(owing);
    for (let minute = 0; minute < 25 && waitingFinal.size > 0; minute += 1) {
      // The minute's schedule: the merge jobs, and the review pass 20 s on (the worst case for a review kept in this minute: its commit waits for the next minute's pass), at the same time as on the deployed function.
      w.clock.ms = Math.max(w.clock.ms, start + minute * MINUTE);
      const from = w.lines.length;
      const begun = w.clock.ms;
      sim.on = true;
      await Promise.all([w.services["merge-tracking"].pass({ budgetMs: 20_000 }), (async () => { await sleep(20_000); await w.services["test-reviews"].pass({ budgetMs: REVIEW_BUDGET_MS }); })()]);
      sim.on = false;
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
    }
    const minutes = owing.map((taskId) => ({ taskId: taskId.slice(0, 4), strengthened: strengthened.has(taskId), openToFinalMin: Number((((finalAt.get(taskId) ?? Number.NaN) - openedAt.get(taskId)!) / MINUTE).toFixed(2)), pushToFinalMin: pushedAt.has(taskId) ? Number(((finalAt.get(taskId)! - pushedAt.get(taskId)!) / MINUTE).toFixed(2)) : undefined, reviews: sim.tasks.get(taskId)!.asked }));
    const cuts = [...sim.tasks.values()].reduce((total, entry) => total + (entry.cuts ?? 0), 0);
    proof({ test: "lane-r-load", open: 60, owing: owing.length, slowestOpenToFinalMin: Math.max(...minutes.map((entry) => entry.openToFinalMin)), calls: sim.starts.length, cuts });
    console.log(JSON.stringify({ open: 60, owing: owing.length, slowestOpenToFinalMin: Math.max(...minutes.map((entry) => entry.openToFinalMin)), calls: sim.starts.length, cuts, minutes }));
    for (const entry of minutes) expect(entry.openToFinalMin, JSON.stringify(entry)).toBeLessThan(20);
    // Batch TR: no call was started whose cap did not cover its estimate.
    for (const call of sim.starts) expect(call.capMs, JSON.stringify(call)).toBeGreaterThanOrEqual(call.estimateMs);
    // The merge job never had a review to start: no time was given it for one, and nothing told it a review waits or was asked.
    expect(sim.inJob.length).toBeGreaterThan(0);
    expect(sim.inJob.filter((visit) => visit.endsAt !== undefined || visit.waiting || visit.asked)).toEqual([]);
    // Every owed task was put on the review pass's list by its merge job, and once every answer was kept its row left the list.
    for (const taskId of owing) expect(sim.tasks.get(taskId)!.marks, taskId).toBeGreaterThan(0);
    await w.services["test-reviews"].pass({ budgetMs: REVIEW_BUDGET_MS });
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
          sim.tasks.set(id, { owed: reviews, ...normalReview(sim.tasks.size), asked: 0, marks: 1 });
        }
      },
      pass: (budgetMs: number) => runTestReviewPass({
        flow: { store, companyId, now: () => new Date(sim.clock.ms) } as never, paidStore: store, companyId, now: () => sim.clock.ms, endsAt: sim.clock.ms + budgetMs, log: () => undefined,
        readBudget: () => ({ beforeRequest: () => undefined, stop: () => undefined }), wake: async (taskId) => { wakes.push(taskId); }, pausedUntil: async () => undefined, pause: async () => undefined,
      }),
    };
  }

  it("the job's share floor lets a company it runs start its first review (a share of exactly the floor is never only reads), and Batch TR: its largest one", () => {
    expect(companyShareMinMs(job)).toBe(TEST_REVIEW_COMPANY_SHARE_MIN_MS);
    expect(companyStartMinMs(job)).toBe(TEST_REVIEW_TASK_MIN_MS);
    expect(TEST_REVIEW_TASK_MIN_MS).toBeGreaterThan(TEST_REVIEW_START_MIN_MS);
    expect(TEST_REVIEW_COMPANY_SHARE_MIN_MS - TEST_REVIEW_READS_MS - TEST_REVIEW_COMMIT_MARGIN_MS).toBeGreaterThanOrEqual(TEST_REVIEW_CALL_ESTIMATE_MAX_MS);
    expect(TEST_REVIEW_COMPANY_SHARE_MIN_MS).toBeLessThanOrEqual(REVIEW_BUDGET_MS);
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
        }, { rotation: rotationAt(job.trigger, sim.clock.ms), budgetMs: REVIEW_BUDGET_MS, nowMs: () => sim.clock.ms, minShareMs: companyShareMinMs(job), minStartMs: companyStartMinMs(job) });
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
      proof({ test: "fairness", companies: count, firstKeptMinute: [...firstKept.values()], allKeptMinute: [...allKept.values()], longestGapMinutes: [...longestGap.values()] });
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

describe("Batch TR: a review that needs more time than a late look has, under a 40-task load, on the REAL review path", () => {
  // TR2 (review of TR, P3): these runs ask every review through the real pass entry (`reviewOwedTestsOfTask`: the real `askOwedReviews`, its start gate `TEST_REVIEW_START_MIN_MS`, the call gate `callFitsPass` on the exact
  // prompt it sends, the claim, the meter, the call's own cap and the kept row). Only the model call is simulated: it answers after the time measured on beta for its task, on the simulated clock, and is cancelled when the
  // review's own deadline (the real `callWithDeadline` timer, run on the same clock) fires first. So turning the real gate off fails them: a review started late is cut, and a call starts whose cap does not cover its estimate.
  const job = CORE_JOBS.find((entry) => entry.name === "test-reviews")!;
  const HEAD = "e".repeat(40);
  const CODE = createCandidateManifest([{ repositoryId: "fx-node", commitSha: HEAD, treeSha: "9".repeat(40), baseCommitSha: "6".repeat(40) }]);
  const SUITE = { id: "proposed-1", label: "The new route test passes", command: { cwd: "fx-node", executable: "npx", args: ["vitest", "run", "test/route.test.ts"], timeoutSeconds: 120 } };
  const PLAN: PlanDocument = {
    schemaVersion: 1, title: "Route", why: [{ text: "Clients need the route.", author: "Owner" }], notChanging: [], risks: [], decisions: [],
    claims: [{ id: "1", text: "GET /status answers 200" }, { id: "2", text: "GET /status names the service" }],
    checks: { proposed: [SUITE], proves: { "proposed-1": ["1", "2"] }, expectOnBase: { "proposed-1": "fail" } },
  };
  const testProof = {
    schemaVersion: 1, candidateDigest: CODE.digest, status: "checked", note: "completed", changedTests: { added: 1, changed: 0, deleted: 0 }, durationMs: 10, proofRules: PROOF_RULES_VERSION,
    items: [{ checkId: "readiness:0", label: SUITE.label, granularity: "check", verdict: "proves_change", reason: "assertion_failed_on_old" }],
  } as never;
  const proofContext: ProofContext = { plan: PLAN, planOnly: true, testProof, checkBaseRuns: { "proposed-1": "failed" } };
  const pullRequest = { repositoryId: "fx-node", number: 49, url: "https://github.com/acme/fx-node/pull/49", headSha: HEAD, candidateDigest: CODE.digest, required: true, state: "OPEN" };
  const at = "2026-12-17T10:00:00.000Z";
  const workflowOf = (taskId: string): WorkflowSnapshot => {
    const review = (role: "CRITIC" | "SECURITY") => ({ operationId: `${taskId.slice(0, 8)}-0000-4000-8000-${role === "CRITIC" ? "000000000001" : "000000000002"}`, candidateDigest: CODE.digest, role, provider: "test", version: "1", status: "PASS", findings: [], readOnly: true, recordedAt: at });
    return WorkflowSnapshotSchema.parse({
      ...createWorkflowSnapshot({ taskId, ownerId: "a".repeat(64), now: at, definitionVersion: "1.1.0" }),
      stage: "WAIT_FOR_MERGE", state: "WAITING", candidate: CODE,
      checkPolicy: { required: [], optional: [], selectedOptionalIds: [], proposed: [SUITE] },
      verification: { candidateDigest: CODE.digest, producer: "agentx-worker-checks", environmentId: "ws-1", recordedAt: at, results: [{ checkId: "proposed-1", status: "PASS" }] },
      reviews: [review("CRITIC"), review("SECURITY")], flow: { rulesVersion: 1, tier: { level: "standard", kinds: ["code_config"], source: "diff", reasons: [], at } },
      pullRequests: [pullRequest],
    });
  };
  /** A task's test patch: the route test, a line naming the task (how the simulated model knows whose call it is), and `padBytes` more lines of assertions (the prompt's size). */
  const patchOf = (marker: string, padBytes: number): string => [
    "@@ -0,0 +1,5 @@", "+import { app } from '../src/app';", `+// ${marker}`, "+test('status', async () => {", "+  const response = await app.inject('/status');", "+  expect(response.statusCode).toBe(200);",
    ...Array.from({ length: Math.ceil(padBytes / 64) }, (_, n) => `+  expect(response.headers['x-check-${String(n).padStart(4, "0")}']).toBe('value ${String(n).padStart(4, "0")}');`), "+});",
  ].join("\n");

  /** One company with 41 due tasks of one review each (a normal one: 9 to 15 s, a 14 to 20 KB prompt) and X11 (a 26 KB-plus prompt, `x11Ms`), due at `x11At` in the due order. Store calls take simulated time. */
  async function load(x11At: number, x11Ms: number) {
    const store = new MemoryDocumentStore();
    const ids = Array.from({ length: 41 }, (_, n) => `${String(n + 10).padStart(4, "0")}aaaa-0000-4000-8000-000000000000`);
    const x11 = ids[x11At]!;
    const reply = replyForEach({ checks: { pass: true, reason: "asserts the status" }, failsForRightReason: { pass: true, reason: "the route was missing" }, real: { pass: true, reason: "calls the app" }, members: [], conditions: [] });
    const durations = new Map(ids.map((id, n) => [id, id === x11 ? x11Ms : normalReview(n).ms]));
    const registry = createAdapterRegistry();
    registry.register("code-host", "fake", { kind: "fake", getChangeRequest: async () => ({ state: "open", headRevision: HEAD, body: "", sourceBranch: "rovara/x", targetBranch: "main", ref: { url: pullRequest.url } }), changedFiles: async () => ({ files: [] }), updateChangeRequest: async () => undefined } as never);
    const definition = { repositories: [{ name: "fx-node", url: "https://github.com/acme/fx-node", host: { kind: "fake" } }] };
    const deps: Record<string, unknown> = {
      store, companyId: ORG, now: () => new Date(sim.clock.ms), log: () => undefined, installModel: async () => ({ provider: "test", modelId: "reviewer" }),
      codeHosts: registry, projects: { revision: async () => ({ definition }) }, designReview: { proofContext: async () => proofContext },
      tierReviewMeter: async () => true,
      // The model call: the task's measured time on the simulated clock, unless the review's own deadline cancels it first (then nothing is answered, as on the gateway).
      tierReviewCall: async ({ prompt, signal }: { prompt: string; signal: AbortSignal }) => {
        const taskId = ids.find((id) => prompt.includes(`// task ${id}`))!;
        sim.starts.push({ taskId, capMs: sim.passEndsAt - sim.clock.ms - TEST_REVIEW_COMMIT_MARGIN_MS, estimateMs: reviewCallEstimateMs(Buffer.byteLength(prompt)), at: sim.clock.ms });
        sim.prompts.set(taskId, Buffer.byteLength(prompt));
        await sleepUnlessAborted(durations.get(taskId)!, signal);
        return reply(prompt);
      },
    };
    for (const [n, id] of ids.entries()) {
      const task = { taskId: id, companyId: ORG, workspaceId: `ws-${String(n)}`, project: "fx-node", startingRevision: 1, title: "Add a status route", workflow: workflowOf(id) };
      await store.put({ item: { ...taskKey(id), ...task } as never });
      const workspace = (await workspaceKeys(deps as never, task.workspaceId)).workspaceKey;
      const patched = [{ path: "test/route.test.ts", status: "added", patch: patchOf(`task ${id}`, id === x11 ? 14_500 : 2_000 + (n % 7) * 1_000) }, { path: "src/app.ts", status: "modified", patch: "@@ -1 +1,2 @@\n+app.get('/status', () => ({ service: 'fx' }))" }];
      const read = { files: [{ repository: "fx-node", path: "src/app.ts", added: 1, removed: 0 }, { repository: "fx-node", path: "test/route.test.ts", added: 5, removed: 0 }], complete: true };
      await store.put({ item: { ...publishedDiffKey(workspace, CODE.digest, "fx-node"), entityType: "PUBLISHED_DIFF", candidateDigest: CODE.digest, repositoryId: "fx-node", number: 49, headSha: HEAD, complete: true, files: patched.map((file) => ({ ...file, additions: 1, deletions: 0 })), facts: { documents: [], instructionImports: [], links: [], submodules: [], unchecked: [] } } });
      await store.put({ item: { ...verifiedFilesKey(workspace, CODE.digest), entityType: "VERIFIED_FILES", candidateDigest: CODE.digest, complete: true, verifiedAt: new Date(sim.clock.ms).toISOString(), files: read.files, testReviewsByPass: true } });
      // The merge job's verify noted the review owed and asked none (no time given).
      expect(await runTestReviews(deps as never, task as never, { workflow: task.workflow, proof: proofContext, read, files: patched, endsAt: sim.clock.ms })).toBe("waiting");
      await markTestReviewDue(store, ORG, id, sim.clock.ms + n);
    }
    for (const method of ["get", "getMany", "query", "put", "update", "delete", "transact"] as const) {
      const original = (store[method] as (...args: unknown[]) => Promise<unknown>).bind(store);
      (store as unknown as Record<string, unknown>)[method] = async (...args: unknown[]) => { if (sim.on) await sleep(STORE_OP_MS); return await original(...args); };
    }
    const pass = (budgetMs: number) => runTestReviewPass({
      flow: deps as never, paidStore: store, companyId: ORG, now: () => sim.clock.ms, endsAt: sim.clock.ms + budgetMs, log: () => undefined,
      readBudget: () => ({ beforeRequest: () => undefined, stop: () => undefined }), wake: async () => undefined, pausedUntil: async () => undefined, pause: async () => undefined,
    });
    /** The kept outcome of the task's two requirements, or undefined while one is still owed. */
    const kept = async (id: string) => {
      const rules = await readKeptTestRules(deps as never, (await workspaceKeys(deps as never, `ws-${String(ids.indexOf(id))}`)).workspaceKey, CODE.digest);
      return ["1", "2"].map((requirement) => rules?.reviews[testReviewKeyForRequirement("proposed-1", requirement)]);
    };
    return { store, ids, x11, pass, kept, deps };
  }
  /** Runs one minute's pass under the real per-company runner with `budgetMs`, with the code's timers on the simulated clock; returns the pass's report. */
  async function minuteOf(l: Awaited<ReturnType<typeof load>>, start: number, minute: number, budgetMs: number): Promise<Record<string, unknown>> {
    sim.clock.ms = Math.max(sim.clock.ms, start + minute * MINUTE);
    sim.on = true;
    vi.stubGlobal("setTimeout", simSetTimeout);
    vi.stubGlobal("clearTimeout", simClearTimeout);
    try {
      const [ran] = await runPerCompany([ORG], async (_companyId, leftMs) => { sim.passEndsAt = sim.clock.ms + leftMs; return { ...(await l.pass(leftMs)) }; }, { rotation: rotationAt(job.trigger, sim.clock.ms), budgetMs, nowMs: () => sim.clock.ms, minShareMs: companyShareMinMs(job), minStartMs: companyStartMinMs(job) });
      return ran!.report!;
    } finally {
      vi.unstubAllGlobals();
      sim.on = false;
    }
  }

  for (const [x11At, x11Ms] of [[12, 18_000], [17, 18_000], [17, 25_000], [25, 18_000], [40, 25_000]] as const) {
    it(`X11 (26 KB-plus, ${String(x11Ms / 1_000)} s), due ${String(x11At + 1)} of 41: kept within 2 passes of the first that looked at it; no call is started that its time left cannot cover; every task is reviewed`, async () => {
      sim.clock.ms = Date.parse(at);
      sim.real = true;
      const start = sim.clock.ms;
      const l = await load(x11At, x11Ms);
      const x11Starts = () => sim.starts.filter((call) => call.taskId === l.x11).length;
      let firstLook: number | undefined;
      let keptIn: number | undefined;
      const reports: Array<Record<string, unknown>> = [];
      const owedLeft = async () => (await Promise.all(l.ids.map(async (id) => (await l.kept(id)).some((outcome) => outcome === undefined)))).filter(Boolean).length;
      for (let minute = 0; minute < 20 && await owedLeft() > 0; minute += 1) {
        const before = x11Starts();
        const report = await minuteOf(l, start, minute, REVIEW_BUDGET_MS);
        reports.push(report);
        const keptNow = (await l.kept(l.x11)).every((outcome) => outcome !== undefined);
        // Looked at: its call was started, or its review was put off for want of time (its row then has the first claim at the next pass's start).
        const putOff = (await l.store.get(testReviewDueKey(ORG, l.x11)))?.["startFirst"] === true;
        if (firstLook === undefined && (x11Starts() > before || putOff)) firstLook = minute;
        if (keptIn === undefined && keptNow) keptIn = minute;
      }
      const x11Bytes = sim.prompts.get(l.x11);
      const x11Kept = await l.kept(l.x11);
      proof({ realPath: true, x11At, x11Ms, x11Bytes, firstLook, keptIn, x11Calls: x11Starts() });
      console.log(JSON.stringify({ realPath: true, x11At, x11Ms, x11Bytes, firstLook, keptIn, x11Calls: x11Starts(), passes: reports.map((report) => ({ looked: report["looked"], reviewed: report["reviewed"], needTime: report["needTime"], left: report["left"] })) }));
      // As large as X11's prompt on beta, and the normal ones in the 14 to 20 KB range measured there.
      expect(x11Bytes).toBeGreaterThan(25_000);
      for (const [id, bytes] of sim.prompts) if (id !== l.x11) expect(bytes, id).toBeGreaterThan(12_000);
      expect(firstLook).toBeDefined();
      expect(keptIn).toBeDefined();
      expect(keptIn! - firstLook!).toBeLessThanOrEqual(1);
      // Never started and cut: its one call is the one whose answer was kept (a review that ran).
      expect(x11Starts()).toBe(1);
      expect(x11Kept).toEqual([expect.objectContaining({ ran: true }), expect.objectContaining({ ran: true })]);
      // No call was started whose cap (the time left less the commit margin) did not cover its estimate from the exact prompt it sent: the real gate decided every start.
      expect(sim.starts.length).toBeGreaterThanOrEqual(l.ids.length);
      for (const call of sim.starts) expect(call.capMs, JSON.stringify(call)).toBeGreaterThanOrEqual(call.estimateMs);
      // Every task's review was asked and kept as a review that ran (none cut three times into a final "couldn't check").
      for (const id of l.ids) expect(await l.kept(id), id).toEqual([expect.objectContaining({ ran: true }), expect.objectContaining({ ran: true })]);
      // Put off for time: the pass said so in its own line, and the row had the first claim at the next pass's start.
      if (firstLook !== keptIn) expect(reports.some((report) => (report["needTime"] as number) > 0)).toBe(true);
    }, 300_000);
  }
});

// Lane R (E2E-C r3, owner choice (a)): the reviews of Rovara's own tests in a pass of their own.
//
// WHAT WENT WRONG   The merge job asked the owed reviews inside its 20 s window. Since hotfix H kept the commit's reserve out of that window, a review could start only in about the first 3.7 s of a job, and the verify reads
//                   before it took 3.5 to 17 s, so the review was put off on almost every pass (`test_review.waiting deferred=1`) and cards sat on "Checking" for 20 to 40 minutes (E2E-C r3: TW-01 41 minutes after a
//                   "strengthen a test" push).
// WHAT THIS DOES    The merge job never starts a review: it puts the task on this company's due list (`markTestReviewDue`) and reads only the answers kept. This pass (the `test-reviews` job, every minute, its own 20 s) takes
//                   the due tasks, several at once, each with its own request allowance, and asks their reviews exactly as the sweep did (`reviewOwedTestsOfTask`: the same reviews, the publication's quiet time, the looks,
//                   W9/D2's end at two hours, the task's own meter and call caps). When an answer is kept (or the owed reviews were ended), the task's merge row is woken (the woken band of its due index), so the next merge
//                   pass commits the card and the Check.
import { change, companyScoped, hostRateLimitRetryAt, queryAll, when, type DocumentStore } from "@agentx/contracts";
import type { TaskFlowDeps } from "../task-flow/deps.js";
import { readTask } from "../task-flow/reads.js";
import { reviewOwedTestsOfTask, type TaskReviewsOutcome } from "./changed-files.js";
import { reviewCallEstimateMs, TEST_REVIEW_CALL_ESTIMATE_MAX_MS, TEST_REVIEW_COMMIT_MARGIN_MS } from "./test-review-run.js";

/** The entity of one task's row on its company's due list. */
export const TEST_REVIEWS_DUE = "TEST_REVIEWS_DUE";
/** What every row of the due list is (named here, as a record, for the company inventory). */
const DUE_ROW = { entityType: "TEST_REVIEWS_DUE" } as const;
/** One task's row on its company's due list: `ORG#<company>#TEST_REVIEWS_DUE`, `TASK#<task>` (companyScoped: the company purge removes it). */
export const testReviewDueKey = (companyId: string, taskId: string): { pk: string; sk: string } => ({ pk: companyScoped(companyId, TEST_REVIEWS_DUE), sk: `TASK#${taskId}` });

/** How many due tasks one pass looks at the same time: a review is a model call of several seconds (waiting on the network), so one task at a time asked two or three reviews a minute for the whole company. */
export const TEST_REVIEW_TASKS_AT_ONCE = 6;
/**
 * Batch TR (E2E-C r16c7): the pass's own length. A review is a non-streaming model call of 9 to 25 s (longer for a large prompt); in the 20 s every other core pass has, a review that needed more than the 13 to 15 s left at the
 * gateway was started and cut every minute and never kept (X11's 26 KB prompt, cut three passes running). The `test-reviews` job alone is sized for the whole 60 s broker function (core-host/jobs.ts `runMs`): less its 10 s exit
 * margin, a 50 s pass inside its one-minute schedule.
 */
export const TEST_REVIEW_PASS_MAX_MS = 50_000;
/**
 * The time a task's look takes before its first review can start: the task, its verified code, its kept reviews, the proof's inputs and the diff. A task is taken only while this, the commit margin and the least any review call is
 * expected to take (the estimate of the smallest prompt a review sends, `TEST_REVIEW_PROMPT_LEAST_BYTES`) are left, so a task taken is never read only to find that no review of it could start.
 */
export const TEST_REVIEW_READS_MS = 3_000;
/** Batch TR: no review prompt is smaller than this: the reviewer's fixed instructions alone are about 11.3 KB (held as a lower bound by tests/unit/test-review-time-1217.test.ts). */
export const TEST_REVIEW_PROMPT_LEAST_BYTES = 11_000;
export const TEST_REVIEW_TASK_MIN_MS = TEST_REVIEW_READS_MS + TEST_REVIEW_COMMIT_MARGIN_MS + reviewCallEstimateMs(TEST_REVIEW_PROMPT_LEAST_BYTES);
/**
 * Batch TR: the least share of a run a company is given (core-host/jobs.ts `companyShareMinMs`): room, at its start, for a look's reads, the commit margin and the largest estimate of a review call
 * (`TEST_REVIEW_CALL_ESTIMATE_MAX_MS`). A smaller share would leave a company whose reviews have large prompts unable to start any of them whenever other companies share the run, every run. A company is still run with less (down to
 * `TEST_REVIEW_TASK_MIN_MS`, `companyStartMinMs`): its smaller reviews start, its larger ones wait for its next turn.
 */
export const TEST_REVIEW_COMPANY_SHARE_MIN_MS = TEST_REVIEW_READS_MS + TEST_REVIEW_COMMIT_MARGIN_MS + TEST_REVIEW_CALL_ESTIMATE_MAX_MS;
/** The longest one task's allowance lasts in a pass with no end known (a test, a host that gives none); a deployed pass's own end is always sooner. */
export const TEST_REVIEW_TASK_MAX_MS = 4 * 60_000;
/** One task's code host requests in one pass (the diff when none was kept, the files the reviewer reads at the head, the descriptions rewritten): its own, never another task's. */
export const TEST_REVIEW_TASK_MAX_REQUESTS = 64;

/**
 * Puts a task on its company's due list. A task already on it keeps its place (`dueAt`, `lastRunAt`); only `markedAt` moves, so a look that began before this mark never takes the row off the list (`settleRow`). Never throws:
 * a row that could not be written is put again by the merge job's next read of the task.
 */
export async function markTestReviewDue(store: Pick<DocumentStore, "update">, companyId: string, taskId: string, at: number): Promise<void> {
  const ops = [change.setIfAbsent("entityType", DUE_ROW.entityType), change.setIfAbsent("companyId", companyId), change.setIfAbsent("taskId", taskId), change.setIfAbsent("dueAt", at), change.setIfAbsent("lastRunAt", 0), change.set("markedAt", at)];
  await store.update({ key: testReviewDueKey(companyId, taskId), ops }).catch(() => undefined);
}

/** How long a task may sit on the due list with no progress from the pass (no look that moved it back, no wake) before the merge job says loudly that no pass runs. The pass runs every minute; its own waits (a busy company's turn) are minutes. */
export const TEST_REVIEW_STALL_MS = 15 * 60_000;

/**
 * How long a task on the due list has gone without the pass's progress: since the latest of when it was put on, when a look last moved it back (`lastRunAt`) and when the pass last woke its merge row (`wokeAt`); undefined when
 * it is not on the list. The same reading the tier pass's alarm makes of its own list (`tier_checks.not_running`). Never throws.
 */
export async function testReviewWaitedMs(store: Pick<DocumentStore, "get">, companyId: string, taskId: string, at: number): Promise<number | undefined> {
  const row = await store.get(testReviewDueKey(companyId, taskId)).catch(() => undefined);
  if (row === undefined) return undefined;
  const number = (field: string): number => (typeof row[field] === "number" ? row[field] : 0);
  return at - Math.max(number("dueAt"), number("lastRunAt"), number("wokeAt"));
}

/** What the pass needs from its host. */
export interface TestReviewPassPorts {
  /** The flow over the pass's own bounded store (reads). */
  flow: TaskFlowDeps;
  /** The store the pass is built on: a paid answer, the due list's bookkeeping and the wake are written there, so none is refused because the pass's reads used its allowance. */
  paidStore: DocumentStore;
  companyId: string;
  now: () => number;
  /** When the pass ends (ms since the epoch). */
  endsAt: number;
  /** One task's request allowance and time (`TEST_REVIEW_TASK_MAX_REQUESTS`). */
  readBudget: (limits: { requests: number; ms: number }) => { beforeRequest: () => void; stop: () => void };
  /** Wakes the task's merge row (the woken band, due now). */
  wake: (taskId: string) => Promise<void>;
  /** The pause a code host asked for (shared with the merge sweep), and keeping a new one. */
  pausedUntil: () => Promise<number | undefined>;
  pause: (until: number) => Promise<void>;
  log: (entry: Record<string, unknown>) => void;
}

/** `needTime`: looks whose review was not started because the time left could not cover its call (each such task has the first claim at the start of the next pass). */
export interface TestReviewPassReport { due: number; looked: number; reviewed: number; waiting: number; needTime: number; left: number; paused?: true }

interface DueTask { taskId: string; row: Record<string, unknown> }

const numberIn = (row: Record<string, unknown>, field: string): number => (typeof row[field] === "number" ? row[field] : 0);
/** Batch TR: the row of a task whose review the last look could not start for want of time (`startFirst`): it has the first claim at the start of the next pass. */
const startsFirst = (row: Record<string, unknown>): boolean => row["startFirst"] === true;

/**
 * The order the pass takes its due tasks in, the same on any instance: first every task whose review needed more time than a look late in a pass had (`startFirst`), oldest due first, so the first lanes of the pass, with the most
 * time, take them; then oldest look first (a new row has none), then oldest due, then by task.
 */
function dueOrder(left: DueTask, right: DueTask): number {
  const first = Number(startsFirst(right.row)) - Number(startsFirst(left.row));
  if (first !== 0) return first;
  const looked = startsFirst(left.row) ? 0 : numberIn(left.row, "lastRunAt") - numberIn(right.row, "lastRunAt");
  return looked || numberIn(left.row, "dueAt") - numberIn(right.row, "dueAt") || left.taskId.localeCompare(right.taskId);
}

/** The company's due tasks, in the pass's order (`dueOrder`). Rows not of this company are passed over. */
async function dueTasks(ports: TestReviewPassPorts): Promise<DueTask[]> {
  const rows = await queryAll(ports.flow.store, { pk: companyScoped(ports.companyId, TEST_REVIEWS_DUE), sk: { op: "beginsWith", prefix: "TASK#" }, filter: when.eq("companyId", ports.companyId) }).catch(() => []);
  return rows.flatMap((row) => (row["companyId"] === ports.companyId && typeof row["taskId"] === "string" && row["taskId"] !== "" ? [{ taskId: row["taskId"], row }] : [])).sort(dueOrder);
}

/** What a look did with the task's row. `gone`: nothing more is owed (or the task is not at a verified code: the merge job puts it back when it is). `front`: it keeps its place (it made progress, or its review waits for time and has its priority). `back`: its next look is after every other task's. */
type RowMove = "gone" | "front" | "back";
function rowMoveOf(outcome: TaskReviewsOutcome | undefined, waitedWithPriority: boolean): RowMove {
  if (outcome === "settled" || outcome === "not_verified") return "gone";
  if (outcome === "reviewed" || outcome === "ended" || (outcome === "waiting" && waitedWithPriority)) return "front";
  return "back";
}

/**
 * One pass over the company's due list. Several tasks at once (`TEST_REVIEW_TASKS_AT_ONCE`), each taken only while `TEST_REVIEW_TASK_MIN_MS` is left; a code host's pause stops it. A task whose review was kept, or whose owed
 * reviews were ended, has its merge row woken. Never throws.
 */
export async function runTestReviewPass(ports: TestReviewPassPorts): Promise<TestReviewPassReport> {
  const report: TestReviewPassReport = { due: 0, looked: 0, reviewed: 0, waiting: 0, needTime: 0, left: 0 };
  const paused = await ports.pausedUntil().catch(() => undefined);
  if (paused !== undefined && ports.now() < paused) return { ...report, paused: true };
  const due = await dueTasks(ports);
  report.due = due.length;
  let next = 0;
  let stopped = false;
  const lane = async (): Promise<void> => {
    while (!stopped && next < due.length && ports.endsAt - ports.now() >= TEST_REVIEW_TASK_MIN_MS) {
      const task = due[next]!;
      next += 1;
      const looked = await lookAt(ports, task);
      report.looked += 1;
      if (looked.outcome === "reviewed" || looked.outcome === "ended") report.reviewed += 1;
      if (looked.outcome === "waiting") report.waiting += 1;
      if (looked.neededTime) report.needTime += 1;
      if (looked.pauseUntil !== undefined) { stopped = true; await ports.pause(looked.pauseUntil).catch(() => undefined); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(TEST_REVIEW_TASKS_AT_ONCE, due.length) }, lane));
  report.left = due.length - report.looked;
  ports.log({ component: "test_review_pass", event: "test_review.pass", due: report.due, looked: report.looked, reviewed: report.reviewed, waiting: report.waiting, needTime: report.needTime, left: report.left });
  return stopped ? { ...report, paused: true } : report;
}

/** One task's look: read it (this company's, open), ask its owed reviews in its own allowance, then move its row and wake its merge row when an answer was kept. */
async function lookAt(ports: TestReviewPassPorts, due: DueTask): Promise<{ outcome?: TaskReviewsOutcome; pauseUntil?: number; neededTime: boolean }> {
  const { taskId } = due;
  // A read that fails (the pass's store allowance used up, a store that did not answer) says nothing about the task: the row stays (`failed`, after the others), never let go as if the task were not this company's.
  const record = await readTask(ports.flow, taskId).then((read) => ({ read }), () => undefined);
  const task = record?.read?.companyId === ports.companyId && record.read.closedAt === undefined ? record.read : undefined;
  const first: TaskReviewsOutcome | undefined = record === undefined ? "failed" : task === undefined ? "not_verified" : undefined;
  const asked = task === undefined ? { outcome: first, waitedWithPriority: false, neededTime: false } : await askTask(ports, task);
  const { outcome, waitedWithPriority, neededTime, pauseUntil } = asked;
  await settleRow(ports, due, rowMoveOf(outcome, waitedWithPriority), neededTime);
  await wakeMergeRow(ports, due, outcome);
  return { ...(outcome === undefined ? {} : { outcome }), ...(pauseUntil === undefined ? {} : { pauseUntil }), neededTime };
}

/**
 * One task's owed reviews, asked in the task's own request allowance. A code host's "slow down" is the only failure that reaches the caller as a pause; every other failure is the look's own `failed`. `neededTime`: a review was not
 * started because the time left could not cover its call (Batch TR).
 */
async function askTask(ports: TestReviewPassPorts, task: NonNullable<Awaited<ReturnType<typeof readTask>>>): Promise<{ outcome?: TaskReviewsOutcome | undefined; waitedWithPriority: boolean; neededTime: boolean; pauseUntil?: number | undefined }> {
  const { beforeRequest, stop } = ports.readBudget({ requests: TEST_REVIEW_TASK_MAX_REQUESTS, ms: Math.max(1, Math.min(TEST_REVIEW_TASK_MAX_MS, ports.endsAt - ports.now())) });
  const seen = { waitedWithPriority: false, neededTime: false };
  try {
    const outcome = await reviewOwedTestsOfTask(ports.flow, task, { paidStore: ports.paidStore, endsAt: ports.endsAt, beforeRequest, onReviewWaiting: () => { seen.waitedWithPriority = true; }, onReviewNeedsTime: () => { seen.neededTime = true; } });
    return { outcome, ...seen };
  } catch (error) {
    // Only a code host's "slow down" reaches here (every other failure is the look's own `failed`): every task waits for it.
    const pauseUntil = hostRateLimitRetryAt(error);
    if (pauseUntil === undefined) ports.log({ component: "test_review_pass", event: "test_review.look_failed", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" });
    return { ...seen, pauseUntil };
  } finally {
    stop();
  }
}

/** Wakes the task's merge row when the look calls for it (`wakesRow`), and notes the wake on the due row (not for a settled look, which woke only to make up a lost wake). */
async function wakeMergeRow(ports: TestReviewPassPorts, due: DueTask, outcome: TaskReviewsOutcome | undefined): Promise<void> {
  if (wakesRow(due, outcome) && await ports.wake(due.taskId).then(() => true, () => false) && outcome !== "settled") {
    await ports.paidStore.update({ key: testReviewDueKey(ports.companyId, due.taskId), ops: [change.set("wokeAt", ports.now())], condition: when.present() }).catch(() => undefined);
  }
}

/**
 * Whether a look wakes the task's merge row: an answer kept or the owed reviews ended; or the reviews found settled when the merge job read them unsettled after this pass last woke it (`markedAt` after `wokeAt`): another
 * asker kept them (the publication's own verify), or a pass kept them and was cut, or its wake failed, before it woke the row. Without it the card would wait for the row's next poll (up to its safety net).
 */
function wakesRow(due: DueTask, outcome: TaskReviewsOutcome | undefined): boolean {
  if (outcome === "reviewed" || outcome === "ended") return true;
  if (outcome !== "settled") return false;
  const { markedAt, wokeAt } = due.row;
  return !(typeof markedAt === "number" && typeof wokeAt === "number" && wokeAt >= markedAt);
}

/**
 * Writes a look's move on the task's row: gone, kept in place, or after every other task; and (Batch TR) whether it has the first claim at the start of the next pass (`startFirst`: its review was not started for want of time,
 * `neededTime`), cleared by the next look that did not put a review off for time. Best effort: a row left as it was is looked at again by the next pass.
 */
async function settleRow(ports: TestReviewPassPorts, due: DueTask, move: RowMove, neededTime: boolean): Promise<void> {
  const key = testReviewDueKey(ports.companyId, due.taskId);
  // Only while no mark came since this look read the row: a task the merge job put on the list meanwhile (a new code, say) stays on it.
  const markedAt = due.row["markedAt"];
  if (move === "gone") { await ports.paidStore.delete({ key, condition: typeof markedAt === "number" ? when.eq("markedAt", markedAt) : when.notExists("markedAt") }).catch(() => undefined); return; }
  const first = neededTime === startsFirst(due.row) ? [] : [neededTime ? change.set("startFirst", true) : change.remove("startFirst")];
  const ops = [...(move === "back" ? [change.set("lastRunAt", ports.now())] : []), ...first];
  if (ops.length > 0) await ports.paidStore.update({ key, ops, condition: when.present() }).catch(() => undefined);
}

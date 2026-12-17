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
import { TEST_REVIEW_START_MIN_MS } from "./test-review-run.js";

/** The entity of one task's row on its company's due list. */
export const TEST_REVIEWS_DUE = "TEST_REVIEWS_DUE";
/** What every row of the due list is (named here, as a record, for the company inventory). */
const DUE_ROW = { entityType: "TEST_REVIEWS_DUE" } as const;
/** One task's row on its company's due list: `ORG#<company>#TEST_REVIEWS_DUE`, `TASK#<task>` (companyScoped: the company purge removes it). */
export const testReviewDueKey = (companyId: string, taskId: string): { pk: string; sk: string } => ({ pk: companyScoped(companyId, TEST_REVIEWS_DUE), sk: `TASK#${taskId}` });

/** How many due tasks one pass looks at the same time: a review is a model call of several seconds (waiting on the network), so one task at a time asked two or three reviews a minute for the whole company. */
export const TEST_REVIEW_TASKS_AT_ONCE = 6;
/**
 * The time a task's look takes before its first review can start: the task, its verified code, its kept reviews, the proof's inputs and the diff. A task is taken only while this and a review's own least time
 * (`TEST_REVIEW_START_MIN_MS`) are left, so a task taken is never read only to find its review cannot start.
 */
export const TEST_REVIEW_READS_MS = 3_000;
export const TEST_REVIEW_TASK_MIN_MS = TEST_REVIEW_START_MIN_MS + TEST_REVIEW_READS_MS;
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

export interface TestReviewPassReport { due: number; looked: number; reviewed: number; waiting: number; left: number; paused?: true }

interface DueTask { taskId: string; row: Record<string, unknown> }

/** The company's due tasks, oldest look first (a new row has none), then oldest due, then by task: the same order on any instance. Rows not of this company are passed over. */
async function dueTasks(ports: TestReviewPassPorts): Promise<DueTask[]> {
  const rows = await queryAll(ports.flow.store, { pk: companyScoped(ports.companyId, TEST_REVIEWS_DUE), sk: { op: "beginsWith", prefix: "TASK#" }, filter: when.eq("companyId", ports.companyId) }).catch(() => []);
  const number = (row: Record<string, unknown>, field: string): number => (typeof row[field] === "number" ? row[field] : 0);
  return rows.flatMap((row) => (row["companyId"] === ports.companyId && typeof row["taskId"] === "string" && row["taskId"] !== "" ? [{ taskId: row["taskId"], row }] : []))
    .sort((left, right) => number(left.row, "lastRunAt") - number(right.row, "lastRunAt") || number(left.row, "dueAt") - number(right.row, "dueAt") || left.taskId.localeCompare(right.taskId));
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
  const report: TestReviewPassReport = { due: 0, looked: 0, reviewed: 0, waiting: 0, left: 0 };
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
      if (looked.pauseUntil !== undefined) { stopped = true; await ports.pause(looked.pauseUntil).catch(() => undefined); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(TEST_REVIEW_TASKS_AT_ONCE, due.length) }, lane));
  report.left = due.length - report.looked;
  ports.log({ component: "test_review_pass", event: "test_review.pass", due: report.due, looked: report.looked, reviewed: report.reviewed, waiting: report.waiting, left: report.left });
  return stopped ? { ...report, paused: true } : report;
}

/** One task's look: read it (this company's, open), ask its owed reviews in its own allowance, then move its row and wake its merge row when an answer was kept. */
async function lookAt(ports: TestReviewPassPorts, due: DueTask): Promise<{ outcome?: TaskReviewsOutcome; pauseUntil?: number }> {
  const { taskId } = due;
  // A read that fails (the pass's store allowance used up, a store that did not answer) says nothing about the task: the row stays (`failed`, after the others), never let go as if the task were not this company's.
  const record = await readTask(ports.flow, taskId).then((read) => ({ read }), () => undefined);
  const task = record?.read?.companyId === ports.companyId && record.read.closedAt === undefined ? record.read : undefined;
  const first: TaskReviewsOutcome | undefined = record === undefined ? "failed" : task === undefined ? "not_verified" : undefined;
  const asked = task === undefined ? { outcome: first, waitedWithPriority: false } : await askTask(ports, task);
  const { outcome, waitedWithPriority, pauseUntil } = asked;
  await settleRow(ports, due, rowMoveOf(outcome, waitedWithPriority));
  await wakeMergeRow(ports, due, outcome);
  return { ...(outcome === undefined ? {} : { outcome }), ...(pauseUntil === undefined ? {} : { pauseUntil }) };
}

/** One task's owed reviews, asked in the task's own request allowance. A code host's "slow down" is the only failure that reaches the caller as a pause; every other failure is the look's own `failed`. */
async function askTask(ports: TestReviewPassPorts, task: NonNullable<Awaited<ReturnType<typeof readTask>>>): Promise<{ outcome?: TaskReviewsOutcome | undefined; waitedWithPriority: boolean; pauseUntil?: number | undefined }> {
  const { beforeRequest, stop } = ports.readBudget({ requests: TEST_REVIEW_TASK_MAX_REQUESTS, ms: Math.max(1, Math.min(TEST_REVIEW_TASK_MAX_MS, ports.endsAt - ports.now())) });
  let waitedWithPriority = false;
  try {
    const outcome = await reviewOwedTestsOfTask(ports.flow, task, { paidStore: ports.paidStore, endsAt: ports.endsAt, beforeRequest, onReviewWaiting: () => { waitedWithPriority = true; } });
    return { outcome, waitedWithPriority };
  } catch (error) {
    // Only a code host's "slow down" reaches here (every other failure is the look's own `failed`): every task waits for it.
    const pauseUntil = hostRateLimitRetryAt(error);
    if (pauseUntil === undefined) ports.log({ component: "test_review_pass", event: "test_review.look_failed", taskId: task.taskId, error: error instanceof Error ? error.name : "unknown" });
    return { waitedWithPriority, pauseUntil };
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

/** Writes a look's move on the task's row: gone, kept in place, or after every other task. Best effort: a row left as it was is looked at again by the next pass. */
async function settleRow(ports: TestReviewPassPorts, due: DueTask, move: RowMove): Promise<void> {
  const key = testReviewDueKey(ports.companyId, due.taskId);
  // Only while no mark came since this look read the row: a task the merge job put on the list meanwhile (a new code, say) stays on it.
  const markedAt = due.row["markedAt"];
  if (move === "gone") { await ports.paidStore.delete({ key, condition: typeof markedAt === "number" ? when.eq("markedAt", markedAt) : when.notExists("markedAt") }).catch(() => undefined); return; }
  if (move === "back") await ports.paidStore.update({ key, ops: [change.set("lastRunAt", ports.now())], condition: when.present() }).catch(() => undefined);
}

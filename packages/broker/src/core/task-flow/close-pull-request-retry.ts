// The pull-request step of a close that asked for it (`closePullRequests`), made retryable. The step runs AFTER the task is closed, so a process that died between the two (or a code host that failed) left the pull request open for ever.
// Now a close that asks for it first writes one marker row for the task (`CLOSE_PR_PENDING`), and the step takes it away only when every pull request was closed or left on purpose. A marker that is still there is tried again by the
// next stale-wait pass (`retryPullRequestCloses`), up to `CLOSE_PR_MAX_ATTEMPTS` times, then given up with one log line. Idempotent: a pull request already closed is left (its row says so) and its comment is never posted twice.
import { companyScoped, when, type StoredDocument, type TransactItem } from "@agentx/contracts";
import { closeRovaraPullRequests, type ClosedPullRequests } from "./close-pull-requests.js";
import type { TaskFlowDeps } from "./deps.js";
import { readTask } from "./reads.js";
import type { TaskRecord } from "./records.js";
import { iso, log } from "./support.js";

export const CLOSE_PR_PENDING = "CLOSE_PR_PENDING";
export const CLOSE_PR_MAX_ATTEMPTS = 5;
/** A marker is not tried again sooner than this after its last try (the step that wrote it may still be running). */
const RETRY_AFTER_MS = 5 * 60_000;
/** A marker of a task that is still open after this long belongs to a close that never happened: it goes. */
const OPEN_TASK_GIVE_UP_MS = 60 * 60_000;
/** The most markers one pass looks at. */
const RETRY_READ_MAX = 20;

export const closePullRequestsPendingKey = (companyId: string, taskId: string): { pk: string; sk: string } => ({ pk: companyScoped(companyId, CLOSE_PR_PENDING), sk: taskId });

function markerItem(deps: TaskFlowDeps, task: TaskRecord, attempts: number): StoredDocument {
  return { ...closePullRequestsPendingKey(deps.companyId, task.taskId), entityType: CLOSE_PR_PENDING, orgId: deps.companyId, taskId: task.taskId, attempts, updatedAt: iso(deps) };
}

/** Before the close: the task's pull requests are still to close. Written only while absent (a retry keeps its count). Never throws. */
export async function markPullRequestsToClose(deps: TaskFlowDeps, task: TaskRecord): Promise<void> {
  await deps.store.put({ item: markerItem(deps, task, 0), condition: when.absent() }).catch(() => undefined);
}

/**
 * The marker as an item of the close's OWN transaction: it exists exactly when a close that asked for it committed. Written before the close (a separate put), a close that then failed left a marker that a later close which did
 * NOT ask would have acted on (the retry pass only sees "a marker, and a closed task"). Unconditional: a marker left by older code must never make the close itself fail.
 */
export function pullRequestsToCloseItems(deps: TaskFlowDeps, task: TaskRecord, wanted: boolean | undefined): TransactItem[] {
  return wanted === true && task.closedAt === undefined ? [{ kind: "put", item: markerItem(deps, task, 0) }] : [];
}

/** A close that did NOT ask for the pull requests: a marker some other try left behind is not this close's, and goes (best effort; the retry pass also drops a marker of a task closed without asking). */
export async function forgetPullRequestsToClose(deps: TaskFlowDeps, taskId: string): Promise<void> {
  await clearMarker(deps, taskId);
}

const clearMarker = async (deps: TaskFlowDeps, taskId: string): Promise<void> => {
  await deps.store.delete({ key: closePullRequestsPendingKey(deps.companyId, taskId) }).catch(() => undefined);
};

/** The step a close runs after the task is closed: nothing unless the close asked for it. The marker goes when nothing failed; otherwise it stays, with one more try counted. */
export async function closeRovaraPullRequestsWhen(deps: TaskFlowDeps, task: TaskRecord, wanted: boolean | undefined): Promise<void> {
  if (wanted === true) await closeTracked(deps, task);
}

/** The step with its marker: cleared on success, kept (and counted) on a failure. Never throws. */
export async function closeTracked(deps: TaskFlowDeps, task: TaskRecord): Promise<ClosedPullRequests> {
  let result: ClosedPullRequests;
  try {
    result = await closeRovaraPullRequests(deps, task);
  } catch (error) {
    log(deps, { event: "task_flow.close_pull_request_failed", taskId: task.taskId, step: "close", error: error instanceof Error ? error.name : "unknown" });
    result = { closed: 0, left: 0, failed: 1 };
  }
  if (result.failed === 0) { await clearMarker(deps, task.taskId); return result; }
  const marker = await deps.store.get(closePullRequestsPendingKey(deps.companyId, task.taskId)).catch(() => undefined);
  const attempts = typeof marker?.["attempts"] === "number" ? marker["attempts"] + 1 : 1;
  await deps.store.put({ item: markerItem(deps, task, attempts) }).catch(() => undefined);
  return result;
}

export interface PullRequestRetryCounts { tried: number; cleared: number; gaveUp: number }

/** The place the retry has reached in the markers (`CLOSE_PR_SCAN`): one row per company, holding the store's opaque query cursor, so a company with more markers than one pass reads is covered over several passes. */
const retryCursorKey = (companyId: string): { pk: string; sk: string } => ({ pk: companyScoped(companyId, "CLOSE_PR_SCAN"), sk: "CURSOR" });

/**
 * One pass over the markers a close left: each closed task's pull requests are tried again. Bounded (`RETRY_READ_MAX` markers a pass, the place kept so the markers past the first page are reached on the next passes, and a
 * marker that cannot be retried yet does not hold the ones behind it), never throws.
 */
export async function retryPullRequestCloses(deps: TaskFlowDeps, nowMs: number): Promise<PullRequestRetryCounts> {
  const counts: PullRequestRetryCounts = { tried: 0, cleared: 0, gaveUp: 0 };
  try {
    const page = await readRetryPage(deps);
    for (const row of page.items) {
      if (row["entityType"] !== CLOSE_PR_PENDING || row["orgId"] !== deps.companyId || typeof row["taskId"] !== "string") continue;
      await retryOne(deps, row["taskId"], typeof row["attempts"] === "number" ? row["attempts"] : 0, Date.parse(typeof row["updatedAt"] === "string" ? row["updatedAt"] : ""), nowMs, counts);
    }
    await keepRetryCursor(deps, page.cursor);
  } catch (error) {
    log(deps, { event: "task_flow.close_pull_request_retry_failed", error: error instanceof Error ? error.name : "unknown" });
  }
  return counts;
}

/** The next page of markers from the kept place. A place the store no longer knows is forgotten (the next pass starts from the top) and the error goes to the caller. */
async function readRetryPage(deps: TaskFlowDeps): Promise<Awaited<ReturnType<TaskFlowDeps["store"]["query"]>>> {
  const cursorKey = retryCursorKey(deps.companyId);
  const kept = await deps.store.get(cursorKey).catch(() => undefined);
  const cursor = kept?.["entityType"] === "CLOSE_PR_SCAN" && kept["orgId"] === deps.companyId && typeof kept["cursor"] === "string" ? kept["cursor"] : undefined;
  try {
    return await deps.store.query({ pk: companyScoped(deps.companyId, CLOSE_PR_PENDING), limit: RETRY_READ_MAX, ...(cursor === undefined ? {} : { cursor }) });
  } catch (error) {
    await deps.store.delete({ key: cursorKey }).catch(() => undefined);
    throw error;
  }
}

async function keepRetryCursor(deps: TaskFlowDeps, cursor: string | undefined): Promise<void> {
  const cursorKey = retryCursorKey(deps.companyId);
  if (cursor === undefined) await deps.store.delete({ key: cursorKey }).catch(() => undefined);
  else await deps.store.put({ item: { ...cursorKey, entityType: "CLOSE_PR_SCAN", orgId: deps.companyId, cursor, updatedAt: iso(deps) } }).catch(() => undefined);
}

async function retryOne(deps: TaskFlowDeps, taskId: string, attempts: number, updatedMs: number, nowMs: number, counts: PullRequestRetryCounts): Promise<void> {
  const age = Number.isFinite(updatedMs) ? nowMs - updatedMs : Number.POSITIVE_INFINITY;
  const task = await readTask(deps, taskId);
  if (task === undefined || task.companyId !== deps.companyId) { await clearMarker(deps, taskId); return; }
  // The close never happened (the marker was written first): after an hour it is not waiting for anything.
  if (task.closedAt === undefined) { if (age > OPEN_TASK_GIVE_UP_MS) await clearMarker(deps, taskId); return; }
  if (age < RETRY_AFTER_MS) return;
  if (attempts >= CLOSE_PR_MAX_ATTEMPTS) {
    log(deps, { event: "task_flow.close_pull_requests_gave_up", taskId, attempts });
    await clearMarker(deps, taskId);
    counts.gaveUp += 1;
    return;
  }
  counts.tried += 1;
  log(deps, { event: "task_flow.close_pull_requests_retried", taskId, attempt: attempts + 1 });
  if ((await closeTracked(deps, task)).failed === 0) counts.cleared += 1;
}

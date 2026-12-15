// Beta 2026-12-15 (E2E-1215c 5g): Slack said "Ready to merge" two minutes before the "Rovara" Check on the pull request turned green. The task view reads the pull request's readiness from the tracking item the moment a pass commits
// it; the Check is written by the same pass AFTER that commit (`syncSummaryCheck`), and a pass that runs out of its allowance there leaves the Check behind until the next pass. So for a short while the chat said "Ready" while GitHub said
// "Rovara is checking" (or "could not check").
//
// `readyRunsAheadOfCheck` is the one rule the notifier asks before it tells anyone a pull request is ready: a pull request that just became ready (its `readyAt`, within `READY_CHECK_HOLD_MS`) whose Check for the SAME head is still in
// progress, was not written for this head yet, or (for a view that says fully proven) finished as anything but green BEFORE the pull request became ready, is held. A grey Check the ready pass wrote itself says why on GitHub and holds nothing. The notice is owed and said once the Check has caught up, or once the hold's time is up (a Check that never
// catches up must not silence the notice for good). A pull request with no Check record (the Check is off, or the install refused the Checks permission) is never held.
import type { DocumentStore, MergeTrackingItem, OrgId, TaskView } from "@agentx/contracts";
import { readMergeTracking } from "./store.js";
import { summaryCheckKey, summaryCheckRecordOf, type SummaryCheckRecord } from "./summary-check.js";

/** The longest a ready notice waits for the Check to catch up after the pull request became ready. */
export const READY_CHECK_HOLD_MS = 10 * 60_000;

/**
 * Whether one pull request's Check lags behind what the view is about to say. A grey Check written AFTER the pull request became ready is the ready pass's own verdict (a Rovara problem, CI not readable, a full suite not run: GitHub says
 * why), never a lag: the notice is not held for it. Only a grey Check written before readiness (or by a record that predates `writtenAtMs`) is waited for.
 */
function checkLags(item: MergeTrackingItem & { readyAt: string }, record: SummaryCheckRecord | undefined, proven: boolean): boolean {
  // No Check at all for this pull request (off, or never written), or the install refused the permission: nothing to wait for.
  if (record === undefined || record.noPermissionAtMs !== undefined || record.runId === undefined) return false;
  // A Check of an older head: the one for this head is not written yet.
  if (record.headSha !== item.headSha) return true;
  if (record.status === "in_progress") return true;
  if (!proven || record.status !== "completed" || record.conclusion === "success") return false;
  return record.writtenAtMs === undefined || record.writtenAtMs < Date.parse(item.readyAt);
}

/**
 * Whether the view's "Ready to merge" (or "Review needed") would run ahead of the Rovara Check on GitHub now. Only a view that waits at the merge, only an open pull request whose readiness is recent, and only a Check that lags. A read that fails
 * holds nothing (the notice is never lost to a read).
 */
export async function readyRunsAheadOfCheck(store: Pick<DocumentStore, "get" | "query">, orgId: OrgId, taskId: string, view: Pick<TaskView, "wait" | "mergeAsk">, nowMs: number): Promise<boolean> {
  if (view.wait?.code !== "READY_TO_MERGE") return false;
  try {
    const proven = view.mergeAsk?.state === "proven";
    for (const item of await readMergeTracking(store, taskId, orgId)) {
      const readyAt = item.readyAt;
      if (item.state !== "open" || readyAt === undefined || !(nowMs - Date.parse(readyAt) <= READY_CHECK_HOLD_MS)) continue;
      const record = summaryCheckRecordOf(await store.get(summaryCheckKey(orgId, taskId, item.repositoryId, item.number)), orgId, taskId);
      if (checkLags({ ...item, readyAt }, record, proven)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

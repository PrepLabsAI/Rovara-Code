// The count of the background reviewer calls one task may make (beta 2026-11-30: one task paid for 813 of them in three days, $14.96 on a $1 estimate).
//
// WHAT WENT WRONG   The tier pass (`tier-checks.ts`) is asked again for an open pull request on every merge-tracking tick. It pays for the reviews first and writes their result into the task's record afterwards. When that write
//                   did not land (the record kept changing under it, or it was refused), nothing remembered that the reviews had been paid for, so the next tick paid for them again, without end: every call was inside the
//                   task's spending room (the only limit then was the install's $50 net), and nothing counted the calls themselves.
// WHAT THIS DOES    Each call is counted in a row of its own, BEFORE it is made and whether or not the pass can write its result: one counter for the head being reviewed, one for the whole task, both bumped in ONE atomic
//                   write that refuses once either is at its cap. The count only goes up (a cap is a count of calls asked for, so a repeat cannot lower it), the row is written by nothing else, and a row that cannot be
//                   read or written refuses the call (fail closed). The cap is of CALLS, so it holds however the loop came about; the task's spending room is still asked first, by the meter.
import { change, when, type OrgId } from "@agentx/contracts";
import type { TaskFlowDeps } from "../task-flow/deps.js";

/**
 * The most calls one head of a pull request is reviewed with. A head needs the floor's questions (1) or the grown tier's two reviews (2); a reviewer that is down is asked again at most `REVIEW_RUNS_MAX` (3) times, each
 * run asking two reviews with one retry before anything was sent: 2 + 3 x 4 = 14. A call that is refused before it is sent costs nothing, so the cap is above what an honest head can use.
 */
export const REVIEWER_CALLS_PER_HEAD_MAX = 16;
/** The most background reviewer calls one task makes in all (about fifteen heads' worth of honest reviews). A task that reaches it is not reviewed again by itself; a person decides. */
export const REVIEWER_CALLS_PER_TASK_MAX = 50;

/** `ok`: the call may be made and is counted. `head` / `task`: that cap is reached. `unreadable`: the count could not be read or written, so nothing is asked of the reviewer. */
export type ReviewerCallReservation = "ok" | "head" | "task" | "unreadable";

/** The partition of one task's reviewer-call counters (the company is in the key, and each row names its company and task). */
export const reviewerCallsPk = (companyId: OrgId  , taskId: string): string => `TIER_REVIEW_CALLS#${companyId}#${taskId}`;
const TASK_SK = "TASK";
const headSk = (head: string): string => `HEAD#${head}`;

/** What every row of the counter is (named here, as a record, for the company inventory). */
const ROW = { entityType: "TIER_REVIEW_CALLS" } as const;

const room = (max: number) => when.or(when.notExists("count"), when.lt("count", max));
const bump = (companyId: OrgId  , taskId: string, at: string) => [change.add("count", 1), change.setIfAbsent("entityType", ROW.entityType), change.setIfAbsent("companyId", String(companyId)), change.setIfAbsent("taskId", taskId), change.set("lastAt", at)];

/**
 * Counts one reviewer call for `head` of the task, atomically: the head's counter and the task's counter go up together, or neither does (and the answer says which cap was reached). Never throws.
 * `limits` are for tests only; the caps are the constants above.
 */
export async function reserveReviewerCall(deps: Pick<TaskFlowDeps, "store" | "companyId" | "now">, input: { taskId: string; head: string }, limits: { perHead?: number; perTask?: number } = {}): Promise<ReviewerCallReservation> {
  const perHead = limits.perHead ?? REVIEWER_CALLS_PER_HEAD_MAX;
  const perTask = limits.perTask ?? REVIEWER_CALLS_PER_TASK_MAX;
  const pk = reviewerCallsPk(deps.companyId, input.taskId);
  const at = (deps.now?.() ?? new Date()).toISOString();
  try {
    const written = await deps.store.transact([
      { kind: "update", key: { pk, sk: headSk(input.head) }, ops: [...bump(deps.companyId, input.taskId, at), change.setIfAbsent("head", input.head)], condition: room(perHead) },
      { kind: "update", key: { pk, sk: TASK_SK }, ops: bump(deps.companyId, input.taskId, at), condition: room(perTask) },
    ]);
    if (written.applied) return "ok";
    // The task's own cap is the wider fact: when both are reached the person is told about the task.
    return written.failed.includes(1) ? "task" : "head";
  } catch {
    return "unreadable";
  }
}

// PR-SYNC-1: when a PERSON last touched a pull request, kept as the `humanAt` field (ms, only grows) of the task's tracking row. A comment, a review, a push, or opening the task page counts; a bot never does.
// Written by: a GitHub delivery whose sender is a user (aws/github-core-webhooks.ts), the Merge press and the task page (services/merge-tracking.ts), and the tracking pass for a person's review it reads.
// Read by the pass for the 3-day idle pause (sync-rules.ts). A task with no touch recorded is seeded with "now" the first time the pass needs it, so nothing is paused the moment this ships.
import { change, when, type DocumentStore, type ReviewState } from "@agentx/contracts";
import { recoveryRowKey } from "../merge/store.js";

type Store = Pick<DocumentStore, "get" | "update">;

/**
 * Records a person's touch: `humanAt` (ms, only grows; ends the 3-day idle pause) and, for an ACTIVE touch (a comment, a review, a push, the Merge press, "Update now", a conflict go-ahead), `activeAt` too (PR-SYNC-3: the
 * only touch that starts the count of "the same files conflict again" afresh; opening the task page, a `page` touch, does not). Monotonic: an older time never replaces a newer one. Best effort: a store that fails leaves
 * the pull request looking as idle as it was.
 */
export async function touchHumanActivity(store: Store, taskId: string, at: number, kind: "active" | "page" = "active"): Promise<void> {
  await bumpTouch(store, taskId, "humanAt", at);
  if (kind === "active") await bumpTouch(store, taskId, "activeAt", at);
}

async function bumpTouch(store: Store, taskId: string, field: "humanAt" | "activeAt", at: number): Promise<void> {
  const key = recoveryRowKey(taskId);
  try {
    const row = await store.get(key);
    if (row === undefined || row["kind"] !== "tracking") return;
    const prior = typeof row[field] === "number" ? row[field] : undefined;
    if (prior !== undefined && prior >= at) return;
    await store.update({ key, ops: [change.set(field, at)], condition: when.and(when.present(), when.eq("kind", "tracking"), prior === undefined ? when.notExists(field) : when.eq(field, prior)) });
  } catch { /* best effort: the next touch or the pass's own seed fills it */ }
}

/**
 * A person asked for the branch to be brought up to date (the Merge press found it behind, or "Update now"): a touch, and a standing ask (`syncAskedAt`, only grows) that automatic waits do not hold and that "suggest" counts as
 * the go-ahead for a clean update (never for a paid conflict fix: that has its own ask and its own money check). Best effort for the press that found the branch behind; "Update now" reads the answer: TRUE only when the ask is
 * on the row after this (written now, or already there at or after `at`), FALSE when the row is not there, a write failed or lost its race twice.
 */
export async function askForSync(store: Store, taskId: string, at: number): Promise<boolean> {
  await touchHumanActivity(store, taskId, at);
  const key = recoveryRowKey(taskId);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const row = await store.get(key);
      if (row === undefined || row["kind"] !== "tracking") return false;
      const prior = typeof row["syncAskedAt"] === "number" ? row["syncAskedAt"] : undefined;
      if (prior !== undefined && prior >= at) return true;
      const result = await store.update({ key, ops: [change.set("syncAskedAt", at)], condition: when.and(when.present(), when.eq("kind", "tracking"), prior === undefined ? when.notExists("syncAskedAt") : when.eq("syncAskedAt", prior)) });
      if (result.applied) return true;
    } catch {
      return false;
    }
  }
  return false;
}

/** The reviews a pass has read, as far as a touch is judged by them. */
export type PersonReviews = ReadonlyArray<{ accountType: string; state: ReviewState; submittedAt: string }>;

/** The latest review a person (never a bot) submitted, in ms. A review that is only pending is not a touch. */
export function latestPersonReviewAt(reviews: PersonReviews): number | undefined {
  let latest: number | undefined;
  for (const review of reviews) {
    if (review.accountType !== "person" || review.state === "PENDING") continue;
    const at = Date.parse(review.submittedAt);
    if (Number.isFinite(at) && (latest === undefined || at > latest)) latest = at;
  }
  return latest;
}

/**
 * When a person last touched the pull request (`at`: the later of the row's record and a review the pass has read) and when one last asked for an update (`askedAt`). None recorded yet: the row is seeded with `now`
 * (a task seen for the first time counts as touched now, so it pauses 3 days after Rovara first looks, never at once; an older review does not make it idle). A row that is not there or a read that fails reads as not known
 * (undefined), which is never idle.
 */
export async function readHumanActivity(store: Store, taskId: string, reviews: PersonReviews, now: number): Promise<{ at: number | undefined; askedAt: number | undefined }> {
  let recorded: number | undefined;
  let askedAt: number | undefined;
  try {
    const row = await store.get(recoveryRowKey(taskId));
    // No tracking row (or a store that fails): there is nowhere to start a clock, so it is not known, which is never idle.
    if (row === undefined || row["kind"] !== "tracking") return { at: undefined, askedAt: undefined };
    recorded = typeof row["humanAt"] === "number" ? row["humanAt"] : undefined;
    askedAt = typeof row["syncAskedAt"] === "number" ? row["syncAskedAt"] : undefined;
  } catch {
    return { at: undefined, askedAt: undefined };
  }
  // Seeded at the first sight whatever the reviews say: a review from before this was looked at is not "a touch 3 days ago, so paused now" but old news; the clock starts when Rovara first needed it.
  if (recorded === undefined) {
    await touchHumanActivity(store, taskId, now, "page");
    recorded = now;
  }
  const reviewed = latestPersonReviewAt(reviews);
  if (reviewed === undefined || reviewed <= recorded) return { at: recorded, askedAt };
  await touchHumanActivity(store, taskId, reviewed);
  return { at: reviewed, askedAt };
}

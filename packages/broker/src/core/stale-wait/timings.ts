// A task that waits on a person for days (core/stale-wait): the timings, in one place. PURE.
//
//   after 1 day and after 3 days   a reminder to the task's owner, through the "needs you" notices
//   after 13 days                  the notice that it closes tomorrow (24 hours before the close)
//   after 14 days                  closed, with its open pull request, unless work in it is not published
//
// These are constants. A company setting for them would need a settings row this lane does not own; `StaleWaitPorts.timings` takes another set (a test, a later setting) without changing the sweep.
// Design review keeps its own timings (core/design-review/wait-clock.ts) and is never judged here.

const HOUR_MS = 60 * 60 * 1000;
export const STALE_WAIT_DAY_MS = 24 * HOUR_MS;

export interface StaleWaitTimings {
  /** Days of waiting at which a reminder is sent, in order. */
  remindAfterDays: readonly number[];
  /** Days of waiting at which the task is closed. */
  closeAfterDays: number;
  /** Hours before the close at which the notice goes; the close is never earlier than this long after the notice. */
  noticeBeforeCloseHours: number;
}

export const STALE_WAIT_REMIND_AFTER_DAYS = [1, 3] as const;
export const STALE_WAIT_CLOSE_AFTER_DAYS = 14;
export const STALE_WAIT_NOTICE_BEFORE_CLOSE_HOURS = 24;

export const STALE_WAIT_TIMINGS: StaleWaitTimings = {
  remindAfterDays: STALE_WAIT_REMIND_AFTER_DAYS,
  closeAfterDays: STALE_WAIT_CLOSE_AFTER_DAYS,
  noticeBeforeCloseHours: STALE_WAIT_NOTICE_BEFORE_CLOSE_HOURS,
};

/** The notices a wait sends, each once per task and wait revision: a reminder (`remind:<days>`), the notice that it closes tomorrow, and the last reminder of a task that was not closed. */
export type StaleWaitStep = "closing" | "final" | `remind:${number}`;

/** What is due for a wait that began `ageMs` ago. `noticeSentAtMs`: when the "closes tomorrow" notice went (absent: not yet). A reminder that came due while the sweep was down is not sent late behind a later one. */
export type StaleWaitDue =
  | { kind: "none" }
  | { kind: "remind"; days: number }
  | { kind: "notice" }
  | { kind: "close" };

export function staleWaitDue(ageMs: number, noticeSentAtMs: number | undefined, nowMs: number, timings: StaleWaitTimings = STALE_WAIT_TIMINGS): StaleWaitDue {
  if (!Number.isFinite(ageMs) || ageMs < 0) return { kind: "none" };
  const closeAt = timings.closeAfterDays * STALE_WAIT_DAY_MS;
  const noticeAt = closeAt - timings.noticeBeforeCloseHours * HOUR_MS;
  if (ageMs >= noticeAt) {
    if (noticeSentAtMs === undefined) return { kind: "notice" };
    // Never closed before the notice has stood for its full lead time, even when the sweep found the wait long past its end.
    return ageMs >= closeAt && nowMs - noticeSentAtMs >= timings.noticeBeforeCloseHours * HOUR_MS ? { kind: "close" } : { kind: "none" };
  }
  const days = [...timings.remindAfterDays].filter((day) => ageMs >= day * STALE_WAIT_DAY_MS).sort((a, b) => b - a)[0];
  return days === undefined ? { kind: "none" } : { kind: "remind", days };
}

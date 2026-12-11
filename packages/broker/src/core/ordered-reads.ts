// The one way a list reads its rows a few at a time (the task list, the inbox, the decision cards): a small group of rows is read at once and the outcomes are applied in index order, so the answer, its order
// and where a page ends are exactly what reading the rows one after another gives. Nothing here decides who may see a row: every row still goes through its own checks, and a row whose read failed reaches the caller as
// a failure, never as "nothing".
import { isCompanyReadLimit } from "../aws/company-check.js";
import { isMembershipReadFailure, membershipReadFailureCause } from "./membership-read.js";

/** How many rows one request examines at the same time. Their reads still draw on the request's one read budget. */
export const ROW_READ_CONCURRENCY = 8;

/**
 * Whether a list ran out of its read budget: the budget's own error, or a membership (grant) read that failed BECAUSE the budget ran out (`readingMembership` marks every failed membership read as the retryable 503,
 * the one rule everywhere else). Either way it says nothing about the person or the row: the list ends before the row, never a row left out and never a refusal.
 */
export const isListReadBudget = (error: unknown): boolean => isCompanyReadLimit(error) || (isMembershipReadFailure(error) && isCompanyReadLimit(membershipReadFailureCause(error)));

/**
 * How many rows the next group reads at the same time: never more than the list can still use (so it ends after the same rows as when they were read one by one). Until a request has fully examined one row it reads
 * one row alone, so the first row has the whole budget to itself and a budget that runs out still leaves something to resume from.
 */
export function rowGroupSize(input: { alone: boolean; room: number; remaining: number; /** A list whose rows are few and each short (the decision cards) reads more of them at once than `ROW_READ_CONCURRENCY`. */ most?: number }): number {
  return Math.max(1, Math.min(input.alone ? 1 : (input.most ?? ROW_READ_CONCURRENCY), input.room, input.remaining));
}

/**
 * Reads `rows` in groups (`rowGroupSize`; `alone` and `room` are asked again before each group) and hands every outcome to `apply` in index order. `apply` answers true to stop (the rows after it are not applied; a
 * group already read is not used, the next call reads them again). A read that threw reaches `apply` as a rejected outcome: it decides whether that ends the list or fails the request.
 */
export async function readRowsInOrder<Row, Result>(
  rows: readonly Row[],
  group: { alone: () => boolean; room: () => number; most?: number },
  read: (row: Row) => Promise<Result>,
  apply: (row: Row, outcome: PromiseSettledResult<Result>) => boolean | void,
): Promise<void> {
  let next = 0;
  while (next < rows.length) {
    const rowsNow = rows.slice(next, next + rowGroupSize({ alone: group.alone(), room: group.room(), remaining: rows.length - next, ...(group.most === undefined ? {} : { most: group.most }) }));
    const settled = await Promise.allSettled(rowsNow.map((row) => read(row)));
    for (const [offset, outcome] of settled.entries()) if (apply(rowsNow[offset] as Row, outcome) === true) return;
    next += rowsNow.length;
  }
}

/** How many rows the task list reads at the same time (a sliding window: a row that is read starts the next one at once, so a slow row holds up one place and not a whole group). */
export const LIST_ROW_WINDOW = 16;

/**
 * `readRowsInOrder` with a sliding window instead of groups: rows are started in index order, never more than `most` at once (and never more than the list can still use, so the list ends after the same rows as when they were read
 * one by one; until `alone` says otherwise the first row is read alone), and a row that has been read and applied makes room for the next at once. The outcomes are applied in index order exactly as `readRowsInOrder` applies them, a read that
 * threw reaches `apply` as a rejected outcome, and when the list stops (or `apply` throws) every read already started is waited for first, so nothing runs on after the answer.
 */
export async function readRowsInWindow<Row, Result>(
  rows: readonly Row[],
  group: { alone: () => boolean; room: () => number; most: number },
  read: (row: Row) => Promise<Result>,
  apply: (row: Row, outcome: PromiseSettledResult<Result>) => boolean | void,
): Promise<void> {
  const started = new Map<number, Promise<PromiseSettledResult<Result>>>();
  let nextStart = 0;
  let nextApply = 0;
  const settle = async (row: Row): Promise<PromiseSettledResult<Result>> => {
    try { return { status: "fulfilled", value: await read(row) }; } catch (reason) { return { status: "rejected", reason }; }
  };
  const fill = (): void => {
    while (nextStart < rows.length && nextStart - nextApply < rowGroupSize({ alone: group.alone(), room: group.room(), remaining: rows.length - nextApply, most: group.most })) {
      started.set(nextStart, settle(rows[nextStart] as Row));
      nextStart += 1;
    }
  };
  try {
    while (nextApply < rows.length) {
      fill();
      const outcome = await (started.get(nextApply) as Promise<PromiseSettledResult<Result>>);
      started.delete(nextApply);
      const row = rows[nextApply] as Row;
      nextApply += 1;
      if (apply(row, outcome) === true) return;
    }
  } finally {
    await Promise.all(started.values());
  }
}

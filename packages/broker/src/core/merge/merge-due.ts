// Batch C lane C2 (DEEP-CHECK-E2E-AB section 2.4, owner decision 1a): the per-company due index of merge tracking. Each task that tracks a pull request has ONE entry here, in its own company's partition, that says
// when its next merge job is due. It replaces the shared recovery index scan (`WORKFLOW_MERGE_RECOVERY`, one partition for every company, read 200 rows a pass with two ownership reads per row), so what a company's pass
// reads does not grow with any other company's open pull requests.
//
//   pk  ORG#<company>#MERGE_DUE
//   sk  <band>#<due time, ms, 15 digits>#<taskId>
//
// Four bands, each read oldest due first:
//   F  first read (Batch GH): a row no job has read yet (a new pull request). Read before the other two, with its own page, so a new pull request is never hidden behind older woken rows (E2E-C r7: the `firstRead` mark
//      on a woken entry was found only inside the woken band's first page, two entries in a throttled pass, and new pull requests waited 5 to 6 minutes for their first Check).
//   W  woken: something happened that the job must read (a webhook, a person's press, a wake of Rovara's own) or a time the last read named for its answer to change by itself (the end of "is there CI here").
//   T  timed: the wait after a failed or cut-off job, and the next read of a row whose last read changed something.
//   Q  quiet (Batch GH): the slow safety net of a row whose last read found nothing new (its quiet poll, the idle tiers). One turn in eight, after the news and the retries, whether or not GitHub's requests are short
//      (merge-tracking.ts `dueOrder`).
// A pass takes the due first reads, then the woken and timed bands in turn (three woken for each timed while GitHub's requests are short), then the quiet band one turn in eight; a pass too small for a whole cycle of
// turns moves the cycle on a place each minute, so no band starves another, whatever the page size (merge-tracking.ts `dueOrder`).
//
// The task's tracking row (`recoveryRowKey`) keeps the job's state (attempts, quiet, lastHintAt, ...) and names its one entry (`dueSk`) and its company (`companyId`). Every move of the entry is ONE transaction: the row's
// update (conditional on the entry it names), the old entry's delete and the new entry's put, so a row never names an entry that is not there and never has two.
import { change, companyScoped, when, type Condition, type TransactItem, type UpdateOp } from "@agentx/contracts";
import { recoveryRowKey } from "./store.js";

export const MERGE_DUE_ENTITY = "MERGE_DUE";
export type MergeDueBand = "F" | "W" | "T" | "Q";
/** Whether an entry of this band is due for news (a first read or a wake), not the slow safety net: a wake never moves such an entry later. */
export const isWokenBand = (band: MergeDueBand | undefined): boolean => band === "F" || band === "W";
const AT_DIGITS = 15;

export const mergeDuePk = (companyId: string): string => companyScoped(companyId, MERGE_DUE_ENTITY);
export const mergeDueSk = (band: MergeDueBand, atMs: number, taskId: string): string => `${band}#${String(Math.max(0, Math.floor(atMs))).padStart(AT_DIGITS, "0")}#${taskId}`;
/** The highest sort key of a band that is due at `atMs` (every task id sorts below it). */
export const mergeDueUpTo = (band: MergeDueBand, atMs: number): string => `${band}#${String(Math.max(0, Math.floor(atMs))).padStart(AT_DIGITS, "0")}#￿`;

export interface MergeDueEntry { sk: string; band: MergeDueBand; atMs: number; taskId: string }
export function mergeDueEntryOf(sk: unknown): MergeDueEntry | undefined {
  if (typeof sk !== "string") return undefined;
  const found = /^([FWTQ])#(\d{15})#(.+)$/u.exec(sk);
  return found === null ? undefined : { sk, band: found[1] as MergeDueBand, atMs: Number(found[2]), taskId: found[3]! };
}

const entryItem = (companyId: string, taskId: string, band: MergeDueBand, atMs: number): TransactItem => ({
  kind: "put", item: { pk: mergeDuePk(companyId), sk: mergeDueSk(band, atMs, taskId), entityType: MERGE_DUE_ENTITY, companyId, taskId, band, atMs: Math.max(0, Math.floor(atMs)), ...(band === "F" ? { firstRead: true } : {}) },
});
/** The band an entry goes to: a woken entry of a row no job has read yet is a first read (`F`). */
const bandOf = (band: MergeDueBand, firstRead: boolean): MergeDueBand => (band === "W" && firstRead ? "F" : band);

/**
 * What a new tracking row needs to be in its company's due index: the fields its put carries (`rowFields`) and the entry to put in the same transaction (`items`). A new pull request is due at once, in the first-read band
 * (nothing has read it yet). The publish step adds both to the commit that writes the row.
 */
export function mergeDueEnrolment(companyId: string, taskId: string, atMs: number): { rowFields: { companyId: string; dueSk: string }; items: TransactItem[] } {
  return { rowFields: { companyId, dueSk: mergeDueSk("F", atMs, taskId) }, items: [entryItem(companyId, taskId, "F", atMs)] };
}

/**
 * ONE move of a task's due entry, as transaction items: the row's update (its `ops`, the new `dueSk` and `companyId`, under `condition` AND the row still naming `fromSk`), the old entry's delete and the new entry's put.
 * `fromSk` undefined: the row names no entry yet (it is enrolled by this move). A move to the entry the row already names only updates the row. `firstRead`: a move to the woken band of a row no job has read yet goes to the
 * first-read band instead.
 */
export function mergeDueMoveItems(input: { companyId: string; taskId: string; fromSk: string | undefined; to: { band: MergeDueBand; atMs: number }; ops?: readonly UpdateOp[]; condition?: Condition; firstRead?: boolean }): { sk: string; items: TransactItem[] } {
  const band = bandOf(input.to.band, input.firstRead === true);
  const sk = mergeDueSk(band, input.to.atMs, input.taskId);
  const names = input.fromSk === undefined ? when.notExists("dueSk") : when.eq("dueSk", input.fromSk);
  const condition = input.condition === undefined ? when.and(when.present(), names) : when.and(input.condition, names);
  const row: TransactItem = { kind: "update", key: recoveryRowKey(input.taskId), ops: [...(input.ops ?? []), change.set("dueSk", sk), change.set("companyId", input.companyId)], condition };
  if (input.fromSk === sk) return { sk, items: [row] };
  return { sk, items: [row, ...(input.fromSk === undefined ? [] : [{ kind: "delete" as const, key: { pk: mergeDuePk(input.companyId), sk: input.fromSk } }]), entryItem(input.companyId, input.taskId, band, input.to.atMs)] };
}

/** The items that end a task's tracking: its row and the entry it names (any other entry of the task is a stray the next pass deletes when it finds it). */
export function mergeDueEndItems(companyId: string, taskId: string, dueSk: string | undefined): TransactItem[] {
  return [{ kind: "delete", key: recoveryRowKey(taskId), condition: when.present() }, ...(dueSk === undefined ? [] : [{ kind: "delete" as const, key: { pk: mergeDuePk(companyId), sk: dueSk } }])];
}

// Batch MR (E2E-C r6: the "Rovara" Check of a new pull request started 5 to 6 minutes after it opened, with 40 opened in one company): an entry of a row that no job has read yet is taken before every other entry of its pass,
// oldest first (merge-tracking.ts `dueEntries`). Batch GH: such an entry is in its own band (`F`, set by the enrolment and by a wake of a row with no `lastAttemptAt`), read with its own page, so the mark no longer depends
// on the woken band's first page. A row has such an entry only until its first job claims it (the claim moves it to the timed band), so the band holds at most the company's new pull requests and cannot keep the other
// rows waiting for long. An entry written by an older release (a woken entry with `firstRead`) is still taken first when its page finds it.

// The words of the notices a task that waits on a person gets (core/stale-wait): a reminder after a day and after three days, the notice a day before it is closed, and the last reminder of a task that was NOT closed because
// work in it is, or may be, not published. Fixed words, no model text. A reminder adds the wait to the task's own status sentence; the other two stand alone.

/** What a stale-wait row of the attention queue is: `remind:<days>` (a reminder after that many days), `closing` (it closes tomorrow) or `final` (not closed: unpublished work). */
export type StaleWaitNote = `remind:${number}` | "closing" | "final";

const NOTE = /^(?:remind:[1-9][0-9]{0,2}|closing|final)$/u;
/** The note a stored row names, or undefined for anything else (the row is then read as an ordinary one). */
export const staleWaitNoteOf = (value: unknown): StaleWaitNote | undefined => (typeof value === "string" && NOTE.test(value) ? value as StaleWaitNote : undefined);

const spanWords = (days: number): string => (days === 1 ? "a day" : `${String(days)} days`);

/** The status sentence of a stale-wait notice. `base` is the task's own status sentence (what it is waiting for); `closeAfterDays` is the wait that closes it. */
export function staleWaitStatus(note: StaleWaitNote, base: string, closeAfterDays: number): string {
  if (note === "closing") return `This task closes tomorrow because it will have waited ${String(closeAfterDays)} days. Answer it, approve it or retry it to keep it.`;
  if (note === "final") return `This task has waited about ${String(closeAfterDays)} days. Rovara will not close it, because it cannot be sure all its work is published. Open it to check, or close it yourself.`;
  const days = Number(note.slice("remind:".length));
  return `${base} It has waited ${spanWords(days)}.`;
}

/** The line left on a task's timeline when it is closed for waiting too long. The branch is mentioned only when the task has one (it published a pull request). */
export const staleWaitClosedWords = (closeAfterDays: number, hasBranch: boolean): string => `Closed because it waited ${String(closeAfterDays)} days for a person.${hasBranch ? " Its branch is kept, and a pull request can be reopened." : ""}`;

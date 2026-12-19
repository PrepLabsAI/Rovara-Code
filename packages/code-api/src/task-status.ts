// The status of a task as a CLIENT reads and says it: the states Code serves, the one word of each, the one line that says a status (`taskStatusText`) and the tolerant reader of the status Code serves (`statusView` on the task read and on a
// list row, `display` on a session view). Code computes the status (the one rule, `taskStandingFor`/`stateOf`) and says it with these words; a client draws THIS text and never keeps a table of its own. An unknown state (a newer Code's) reads
// "Status unavailable", never as a running or a finished task.
//
// This package imports nothing of Code's, so the states and words are written out below; `tests/contract/code-api-standing.test.ts` proves they equal the ones Code computes with, and Code's contracts re-export the functions from here, so there
// is one implementation of the line.
import { z } from "zod";

/** The states the status serves today (a newer Code may add one: read `state` as a string). */
export const TASK_STATUS_STATES = [
  "understanding", "planning", "reviewing_design", "building", "checking", "needs_you", "paused_budget", "ready_to_merge", "merged", "closed", "failed", "finished_run", "queued",
] as const;
export type TaskStatusState = (typeof TASK_STATUS_STATES)[number];

/** The one human word of each state. `needs_you` and `failed` are followed by ": <reason>" (`taskStatusText`). */
export const TASK_STATUS_WORDS: Readonly<Record<TaskStatusState, string>> = {
  understanding: "Understanding the request",
  planning: "Planning",
  reviewing_design: "Reviewing the design",
  building: "Building",
  checking: "Checking",
  needs_you: "Needs you",
  paused_budget: "Paused: needs more budget",
  ready_to_merge: "Ready to merge",
  merged: "Merged",
  closed: "Closed",
  failed: "Stopped",
  finished_run: "Finished its run",
  queued: "Queued",
};

export const TASK_STATUS_REASON_MAX = 200;
export const TASK_STATUS_NEXT_MAX = 400;

/** The status as a client reads it: a state kept as a plain string, an optional reason and next steps; unknown members pass through. Nothing is transformed. */
export const TaskStatusReaderSchema = z.object({
  state: z.string().min(1).max(40),
  reason: z.string().max(TASK_STATUS_REASON_MAX * 2).optional(),
  next: z.string().max(TASK_STATUS_NEXT_MAX * 2).optional(),
  nextOthers: z.string().max(TASK_STATUS_NEXT_MAX * 2).optional(),
}).passthrough();
export type TaskStatusReading = z.infer<typeof TaskStatusReaderSchema>;

const DEFAULT_REASON: Partial<Record<TaskStatusState, string>> = { needs_you: "a person needs to decide what happens next", failed: "it stopped with an error", queued: "starts when a place frees up" };
// Only a plain capitalised first word ("The plan is waiting") is lowered after the colon. A word with another capital or a digit in it ("GitHub", "CI", "PR", "S3") and the product names a reason may start with ("Rovara", "Slack",
// "Linear") keep their case: "Needs you: GitHub is holding this", never "gitHub".
const lowerFirst = (value: string): string => (/^(?!(?:Rovara|Slack|Linear)\b)[A-Z][a-z]+\b/u.test(value) ? value[0]!.toLowerCase() + value.slice(1) : value);
const noStop = (value: string): string => value.replace(/[.\s]+$/u, "");

/** "Needs you: the checks didn't pass", "Stopped: the repository would not clone", "Building", ... The one line every surface shows. A state this build does not know reads "Status unavailable". */
export function taskStatusText(status: { state: string; reason?: string | undefined }): string {
  const word = (TASK_STATUS_WORDS as Record<string, string>)[status.state];
  if (word === undefined) return "Status unavailable";
  if (status.state !== "needs_you" && status.state !== "failed" && status.state !== "queued") return word;
  const reason = status.reason ?? DEFAULT_REASON[status.state as TaskStatusState]!;
  return `${word}: ${lowerFirst(noStop(reason))}`;
}

/** The next step for one reader: the owner's words, or `nextOthers` for anyone else when it is set. */
export function taskStatusNext(status: { next?: string | undefined; nextOthers?: string | undefined }, owner: boolean): string | undefined {
  return owner ? status.next : status.nextOthers ?? status.next;
}

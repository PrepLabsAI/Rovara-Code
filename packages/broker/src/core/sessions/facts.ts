// What a session reads of the task it wraps (lane L6b, inventory B6). The task flow (lane L6a) owns the task record, the workspace and the runs; a session only shows where they stand. Everything the summary
// needs of them crosses this one seam as plain facts, so this lane does not import the task flow's code and the task flow can change how it keeps its records without touching sessions.
//
// The lane that owns the task record (L6a) fills the seam with a thin function over its records (about thirty lines: it already derives the run's status and the step words for its own task page). This lane
// ships no adapter of its own, because the run status is derived from operation records only the task flow knows. The tests use a fake source.
import type { TaskStatus } from "@agentx/contracts";

/** How the task's latest run stands, in the task flow's own derived words. */
export type TaskRunStatus = "STARTING" | "RUNNING" | "CANCELLED" | "FAILED" | "INTERRUPTED" | "SUCCEEDED" | "IDLE";

export interface SessionTaskFacts {
  companyId: string;
  taskId: string;
  project: string;
  /** The owner's person id as the session names them (64 hex), who a waiting task waits on. */
  ownerDeveloperId: string;
  /** The owner closed the task. */
  closedAt?: string | undefined;
  /** The task's workflow, as far as a summary reads it. A task with no workflow (a plain task) leaves it out. */
  workflow?: { stage: string; state: string; outcome?: string | undefined; blockReason?: string | undefined } | undefined;
  /** The latest run. */
  runStatus: TaskRunStatus;
  /** The category of the latest failure (`FAILURE_CAUSE_WORDS` names them). */
  failureCategory?: string | undefined;
  /** The workspace could not be prepared (the repository would not clone). */
  failedPrepare?: { at?: string | undefined } | undefined;
  /** A person pressed Stop and nothing has started the work again (the standing rule's own fact, `core/task-view`): the session reads stopped, not as a task that needs its owner. */
  stoppedByPerson?: boolean | undefined;
  /** The task waits for money (the Admission seam refused it, or the hosted product's budget paused it). */
  budgetPaused?: boolean | undefined;
  /** The one line that says what step the task is on ("Coding plan", "Waiting for approval"), from the task flow's own words. */
  step?: string | undefined;
  /** The newest readable line of the run's events (the caller has cut and redacted nothing; the summary does). */
  peek?: string | undefined;
  /** How many decisions wait (approvals, money requests). A plan waiting on its owner is not counted here: the owner is named in `needsPeople`. */
  pendingApprovals?: number | undefined;
  /** The extra people a waiting task names (the people who can decide). */
  waitingOn?: readonly string[] | undefined;
  runLimitUsd?: number | undefined;
  stopAtUsd?: number | undefined;
  /** The status model's words, when the task flow computes them (its own page words). Absent: readers use the plain status. */
  display?: TaskStatus | undefined;
  /** When the work ended or last changed, for an ended session's time. */
  endedAt?: string | undefined;
  updatedAt: string;
  /**
   * A cheap stamp of the task's own record, read BEFORE the rest of the facts (so a change made while the facts were read moves it past this one and is seen next time). The session sweep keeps it on the session's open-list row and
   * skips the session while the task's stamp is still the same (`TaskFactsSource.stamps`). Absent: the source keeps no stamp, so nothing is ever skipped.
   */
  stamp?: string | undefined;
  /**
   * Review SW-2296: the records the merge words ("Ready to merge", "Review needed") were computed from, each with the version it was read at (undefined: it had none), read BEFORE the rest of the facts. The summary is written only
   * while every one is still at that version (a condition check in the same transaction), so a refresh that read a standing which was then demoted cannot write "Ready to merge" over a newer read: it fails and reads again.
   */
  inputGuards?: readonly SessionInputGuard[] | undefined;
}

/** One record a summary was computed from and the version it was read at (undefined: the record had no version, or was not there). */
export interface SessionInputGuard { key: { pk: string; sk: string }; version: number | undefined }

/** The stamp of a task the source cannot read (it is not there, or it is another company's): equal reads of it are equal, and the task appearing moves it. */
export const TASK_STAMP_ABSENT = "absent";

export interface TaskFactsSource {
  /** The task's facts, or undefined when the task is not there or belongs to another company. */
  read(companyId: string, taskId: string): Promise<SessionTaskFacts | undefined>;
  /**
   * The current stamps of these tasks (at most 100), in the order asked, in ONE read of their own records and none of the rest of the facts. A task that is not there or not this company's reads `TASK_STAMP_ABSENT`. Optional: a source
   * without it is never skipped by the sweep. A stamp must move whenever the task's own record changes what `read` says; what only other records say (a run's events, the cost) is caught by the sweep's age limit instead.
   */
  stamps?(companyId: string, taskIds: readonly string[]): Promise<(string | undefined)[]>;
}

/** What the session shows as cost: the cost ledger's total for the task, in dollars. */
export interface SessionCostSource {
  costUsd(companyId: string, taskId: string): Promise<number>;
}

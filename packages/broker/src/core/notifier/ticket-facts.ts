// ONE-PLAN 1211: what the Linear sink's comment mode needs to know of a ticket besides the task's view: the project's level and statuses, the task log, the stop the workflow is blocked on, the lines of a queued task. Read once per
// notice run by the host (`aws/hosted-notifier.ts`), never by the render, which stays a pure function of the view and these facts.
import type { TaskLogEntry, TicketStatusMap, TicketUpdateLevel } from "@agentx/contracts";
import type { Blocked } from "../ticket-updates/stop-notice.js";

export interface TicketFacts {
  /** How much goes on the ticket (the project's choice, narrowed to what the tracker and the task allow). */
  level: TicketUpdateLevel;
  /** The project writes comments at all (off: only the status moves). */
  comments: boolean;
  /** The project moves the ticket's status, and to which names. */
  changeStatus: boolean;
  statuses: TicketStatusMap;
  /** A Linear agent session follows the task and tells it its activities: the ticket gets no comment of its own (one update per change), only the status moves. */
  quiet: boolean;
  /** Entries before this time are not put on the ticket (when the project chose its level). */
  since?: string | undefined;
  title: string;
  /** The task's page, a plain https address. */
  taskUrl?: string | undefined;
  entries: readonly TaskLogEntry[];
  /** The workflow as it is now: what a stop is read from. */
  workflow?: Blocked | undefined;
  /** The reason a queued task was stopped at the re-check (it never started), when it was. */
  queueStopped?: string | undefined;
  /** The setup warning (fixed words) for a task that reached Build while the project's setup needs repair, and its claim key (one per re-check). */
  setupWarning?: { text: string; key: string } | undefined;
  /** The setup's evidence line for the pull request comment, only when the check could not be made or finished. */
  trustLine?: string | undefined;
  /** The ready line's own facts at `status_only` (the pull request's verdict and the customer's eval line), from the milestone the merge code wrote. */
  ready?: { verdict?: string | undefined; evalLine?: string | undefined } | undefined;
}

// What of a project's level a tracker and a task allow (fail closed): anything not shown to be allowed is `status_only`.
import type { OrgId, Tracker, TicketUpdateLevel } from "@agentx/contracts";
import type { TicketUpdatesDependencies } from "./origin.js";

/** What of the project's level this tracker and this task allow. Fail closed: anything not shown to be allowed is `status_only`. */
export async function effectiveLevel(
  deps: Pick<TicketUpdatesDependencies, "taskShared">, input: { tracker: Tracker; orgId: OrgId; taskId: string; level: TicketUpdateLevel },
): Promise<TicketUpdateLevel> {
  if (input.level === "status_only") return "status_only";
  // An adapter without the thread methods (a comment that answers an id, an edit) stays on one-shot comments.
  if (input.tracker.comment === undefined || input.tracker.updateComment === undefined) return "status_only";
  const shared = deps.taskShared === undefined ? false : await deps.taskShared(input.orgId, input.taskId).then((answer) => answer === true, () => false);
  // A task only its owner can see writes above `status_only` only where the tracker can say "internal" (Jira Service Management): a Linear comment is seen by everyone who can see the ticket.
  if (!shared && input.tracker.capabilities.internalComments !== true) return "status_only";
  return input.level;
}

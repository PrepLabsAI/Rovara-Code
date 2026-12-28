// Who started a review run: Rovara itself (the review after the checks passed, or its one automatic retry) or a person (the Retry button, a review they ask for). The run's request id says it, and only these two functions write
// or read that id, so the writer (`startReview`) and the reader (`recordReviewed`) cannot drift apart. A person's own review is the last one Rovara asks of a silent reviewer: it is the person's decision to run it, so the
// way out of a silence (accept it, or send it back) is offered after it, not another retry.
import { workflowRequestId } from "@agentx/contracts";

const AUTOMATIC = "agentx-auto-review";
const PERSON = "agentx-person-review";

/** The request id of a review run: a manual start carries the person's own id; an automatic start and a person's retry each get a fixed id per workflow revision and candidate. */
export function reviewRequestId(input: { manualRequestId?: string | undefined; automatic: boolean; taskId: string; revisionAtStart: number; candidateDigest: string }): string {
  return input.manualRequestId ?? workflowRequestId(input.automatic ? AUTOMATIC : PERSON, input.taskId, input.revisionAtStart, input.candidateDigest);
}

/** Whether the review run with this request id was started by Rovara itself. `runningRevision` is the revision the workflow holds while the run is going (the revision at its start, plus one). */
export function reviewRunWasAutomatic(requestId: string, input: { taskId: string; runningRevision: number; candidateDigest: string }): boolean {
  return requestId === workflowRequestId(AUTOMATIC, input.taskId, input.runningRevision - 1, input.candidateDigest);
}

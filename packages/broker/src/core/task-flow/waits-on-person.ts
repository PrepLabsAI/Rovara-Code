// Whether a task waits on a person (see `parked-places.ts`).
import { designWaitOf } from "@agentx/contracts";
import type { TaskRecord } from "./records.js";

type Workflow = NonNullable<TaskRecord["workflow"]>;
/** What is read of a workflow: where it stands, and (for a design review's wait) the review and the facts its wait is read with. */
type WaitFacts = Pick<Workflow, "stage" | "state"> & Partial<Pick<Workflow, "revision" | "updatedAt" | "path" | "reviewPhase" | "designReview">>;

/**
 * Whether the workflow waits on a person and nothing runs for it: blocked (a failed step, the budget pause, a run limit), a plan or questions waiting for the owner, a pull request waiting for review or merge, and a design review
 * waiting for the owner's cost choice or for answers to its questions (`designWaitOf`: nothing runs for those either, and they can last for weeks).
 */
export function waitsOnPerson(workflow: WaitFacts | undefined): boolean {
  if (workflow === undefined) return false;
  if (workflow.state === "BLOCKED") return true;
  if (workflow.state === "WAITING" && (workflow.stage === "PLAN_REVIEW" || workflow.stage === "UNDERSTAND" || workflow.stage === "WAIT_FOR_MERGE")) return true;
  return workflow.designReview !== undefined && designWaitOf({ ...workflow, revision: workflow.revision ?? 0, updatedAt: workflow.updatedAt ?? "" }) !== undefined;
}

// Whether a task waits on a person (see `parked-places.ts`).
import type { TaskRecord } from "./records.js";

/** Whether the workflow waits on a person and nothing runs for it: blocked (a failed step, the budget pause, a run limit), a plan or questions waiting for the owner, a pull request waiting for review or merge. */
export function waitsOnPerson(workflow: Pick<NonNullable<TaskRecord["workflow"]>, "stage" | "state"> | undefined): boolean {
  if (workflow === undefined) return false;
  if (workflow.state === "BLOCKED") return true;
  return workflow.state === "WAITING" && (workflow.stage === "PLAN_REVIEW" || workflow.stage === "UNDERSTAND" || workflow.stage === "WAIT_FOR_MERGE");
}


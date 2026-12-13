// The ONE list of where a task waits on a person (see `parked-places.ts`). Every place that asks "does nothing run for this task until a person acts?" asks `waitsOnPerson`: parking, the resume check, and the list of tasks that hold a place.
import { designWaitOf, type WorkflowStage, type WorkflowState } from "@agentx/contracts";
import type { TaskRecord } from "./records.js";

type Workflow = NonNullable<TaskRecord["workflow"]>;
/** What is read of a workflow: where it stands, and (for a design review's wait) the review and the facts its wait is read with. */
type WaitFacts = Pick<Workflow, "stage" | "state"> & Partial<Pick<Workflow, "revision" | "updatedAt" | "path" | "reviewPhase" | "designReview">>;

/** What a task whose state is WAITING at a stage is waiting for. */
export type WaitingAt =
  /** A person: the owner's answer, plan decision, or the pull request's review and merge. */
  | "person"
  /** Nothing runs yet but a person is not what it waits for: the engine starts the next step by itself (a due dispatch row). The task keeps its place. */
  | "engine"
  /** Only a design review's own wait (`designWaitOf`) parks it, at the stages a design review waits in. */
  | "design-review"
  /** The stage is never WAITING. */
  | "never";

/**
 * Every stage, and what a task WAITING at it waits for. It is typed on `WorkflowStage`, so a new stage fails the compile here until someone says which it is, and the exhaustive test in `tests/unit/task-flow-waits-on-person.test.ts`
 * fails when a stage or a decision move is added without being classified. (BLOCKED waits on a person at EVERY stage and needs no row: `waitsOnPerson`.)
 */
export const WAITING_AT: Readonly<Record<WorkflowStage, WaitingAt>> = {
  UNDERSTAND: "person", // questions waiting for the owner's answers (`task.answer`)
  PLAN: "design-review", // the design review's questions for the owner
  PLAN_CRITIQUE: "design-review", // the design review's cost choice
  PLAN_REVIEW: "person", // a plan waiting for the owner (`plan.approve`, `plan.request-changes`, `plan.reject`)
  IMPLEMENT: "never",
  VERIFY: "engine", // the checks wait for their round to start
  REVIEW: "engine", // the reviews wait for their round to start
  PULL_REQUEST: "never", // READY while the pull request is opened by the engine; a stop is BLOCKED
  WAIT_FOR_MERGE: "person", // a pull request open for review and merge; its feedback decisions (`feedback.*`) wait here too
  MERGED: "never",
  CLOSED: "never",
};

/**
 * Every decision move of `DECISION_MOVES` (contracts task-words), and the (stage, state) a task is at when the move is offered. A move offered at a state `waitsOnPerson` does not hold is a task that waits on a person and keeps its
 * place: the exhaustive test fails then, and when a move is added to `DECISION_MOVES` without a row here.
 */
export const DECISION_MOVE_WAITS: Readonly<Record<string, { stage: WorkflowStage; state: WorkflowState }>> = {
  "plan.approve": { stage: "PLAN_REVIEW", state: "WAITING" },
  "plan.request-changes": { stage: "PLAN_REVIEW", state: "WAITING" },
  "plan.reject": { stage: "PLAN_REVIEW", state: "WAITING" },
  // Offered only while the plan check's lock stands, on the plan that waits for the owner: the same wait as Approve.
  "plan.approve-anyway": { stage: "PLAN_REVIEW", state: "WAITING" },
  // Offered while the login-bypass gate holds the build for a person (`holdOf`: the VERIFY stage, BLOCKED): a stop, which waits on a person at every stage.
  "hold.release": { stage: "VERIFY", state: "BLOCKED" },
  "task.answer": { stage: "UNDERSTAND", state: "WAITING" },
  "step.retry": { stage: "IMPLEMENT", state: "BLOCKED" },
  "task.review": { stage: "REVIEW", state: "BLOCKED" },
  "work.send-back": { stage: "REVIEW", state: "BLOCKED" },
  "findings.resolve": { stage: "REVIEW", state: "BLOCKED" },
  "feedback.fix": { stage: "WAIT_FOR_MERGE", state: "WAITING" },
  "feedback.dismiss": { stage: "WAIT_FOR_MERGE", state: "WAITING" },
  "feedback.answer": { stage: "WAIT_FOR_MERGE", state: "WAITING" },
  "feedback.retry-review": { stage: "WAIT_FOR_MERGE", state: "WAITING" },
  // A grown change's reviews that could not run (the pull request waits for review and merge: a pass over its open head asks them again).
  "task.retry-reviews": { stage: "WAIT_FOR_MERGE", state: "WAITING" },
  // Opening the pull request again is offered at a stop (BLOCKED) at the stage; while it is READY the engine opens it by itself.
  "pull-request.open": { stage: "PULL_REQUEST", state: "BLOCKED" },
};
/** What a task parked on a person waits for, in the words the park log line carries. */
export type PersonWait = "blocked" | "questions" | "plan_review" | "pull_request" | "design_review";
const PERSON_WAIT_OF_STAGE: Partial<Record<WorkflowStage, PersonWait>> = { UNDERSTAND: "questions", PLAN_REVIEW: "plan_review", WAIT_FOR_MERGE: "pull_request" };

/**
 * What the workflow waits on a person for, and nothing runs for it: blocked (a failed step, the budget pause, a run limit), a plan or questions waiting for the owner, a pull request waiting for review or merge, and a design review
 * waiting for the owner's cost choice or for answers to its questions (`designWaitOf`: nothing runs for those either, and they can last for weeks). Undefined when something runs, will run by itself, or the work ended.
 */
export function personWaitOf(workflow: WaitFacts | undefined): PersonWait | undefined {
  if (workflow === undefined) return undefined;
  if (workflow.state === "BLOCKED") return "blocked";
  if (workflow.state === "WAITING" && WAITING_AT[workflow.stage] === "person") return PERSON_WAIT_OF_STAGE[workflow.stage];
  return workflow.designReview !== undefined && designWaitOf({ ...workflow, revision: workflow.revision ?? 0, updatedAt: workflow.updatedAt ?? "" }) !== undefined ? "design_review" : undefined;
}

/** Whether the workflow waits on a person (see `personWaitOf`). The one question parking, the resume check and the list of place holders ask. */
export const waitsOnPerson = (workflow: WaitFacts | undefined): boolean => personWaitOf(workflow) !== undefined;

// The ONE list of where a task waits on a person (core/task-flow/waits-on-person.ts), held exhaustive: a stage added to the workflow, or a decision move added to the contract's list, fails here until it is classified.
import { describe, expect, it } from "vitest";
import { DECISION_MOVES, WorkflowStageSchema, WorkflowStateSchema, type WorkflowStage, type WorkflowState } from "@agentx/contracts";
import { DECISION_MOVE_WAITS, WAITING_AT, personWaitOf, waitsOnPerson } from "../../packages/broker/src/core/task-flow/waits-on-person.js";

const STAGES = WorkflowStageSchema.options as readonly WorkflowStage[];
const STATES = WorkflowStateSchema.options as readonly WorkflowState[];

describe("every stage and every decision move is classified", () => {
  it("the table names exactly the workflow's stages: a new stage fails here until someone says what waiting at it means", () => {
    expect(Object.keys(WAITING_AT).sort()).toEqual([...STAGES].sort());
  });

  it("every decision move of the contract has a row, and no row is for a move that is gone", () => {
    expect(Object.keys(DECISION_MOVE_WAITS).sort()).toEqual([...DECISION_MOVES].sort());
  });

  it("every decision move is offered at a state where the task waits on a person (so it is parked and holds no place)", () => {
    for (const [move, at] of Object.entries(DECISION_MOVE_WAITS)) {
      expect(STAGES, `${move} names a stage`).toContain(at.stage);
      expect(waitsOnPerson(at), `${move} at ${at.stage}/${at.state}`).toBe(true);
    }
  });

  it("every (stage, state) is answered: BLOCKED always waits on a person; WAITING follows the stage's row; READY, RUNNING and COMPLETE never do", () => {
    for (const stage of STAGES) {
      for (const state of STATES) {
        const expected = state === "BLOCKED" || (state === "WAITING" && WAITING_AT[stage] === "person");
        expect(waitsOnPerson({ stage, state }), `${stage}/${state}`).toBe(expected);
      }
    }
  });
});

describe("what a waiting task waits for", () => {
  it("names the wait: a stop, questions, a plan, a pull request", () => {
    expect(personWaitOf({ stage: "IMPLEMENT", state: "BLOCKED" })).toBe("blocked");
    expect(personWaitOf({ stage: "UNDERSTAND", state: "WAITING" })).toBe("questions");
    expect(personWaitOf({ stage: "PLAN_REVIEW", state: "WAITING" })).toBe("plan_review");
    expect(personWaitOf({ stage: "WAIT_FOR_MERGE", state: "WAITING" })).toBe("pull_request");
  });

  it("the checks and the reviews wait for the engine, not for a person, so those tasks keep their places", () => {
    expect(WAITING_AT.VERIFY).toBe("engine");
    expect(WAITING_AT.REVIEW).toBe("engine");
    expect(personWaitOf({ stage: "VERIFY", state: "WAITING" })).toBeUndefined();
    expect(personWaitOf({ stage: "REVIEW", state: "WAITING" })).toBeUndefined();
    expect(personWaitOf(undefined)).toBeUndefined();
  });

  it("a design review waits on the owner at the planning stages it asks questions or a cost choice in", () => {
    const review = { status: "waiting_answers", waiting: { since: "2026-12-09T10:00:00.000Z", revision: 3 } } as never;
    expect(personWaitOf({ stage: "PLAN", state: "WAITING", revision: 3, updatedAt: "2026-12-09T10:00:00.000Z", path: "FULL", reviewPhase: "DESIGN", designReview: review })).toBe("design_review");
    expect(personWaitOf({ stage: "PLAN", state: "RUNNING", revision: 3, updatedAt: "2026-12-09T10:00:00.000Z", path: "FULL", reviewPhase: "DESIGN", designReview: review })).toBeUndefined();
  });
});

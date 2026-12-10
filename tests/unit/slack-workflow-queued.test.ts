import { describe, expect, it } from "vitest";
import {
  WORKFLOW_QUEUED_NOTICE, finishChosenWorkflow, isChoiceRefusal, startChosenWorkflow, startWorkflowThroughBroker, workflowChoiceAnsweredMessage, workflowChosenNotice, workflowStartedNotice,
  type ChosenRequest, type ChosenWorkflowDependencies, type SlackWorkflowStartInput,
} from "../../packages/broker/src/aws/slack-workflow-choice.js";

// A Slack (or Linear) task made while every one of the person's open-task places is taken waits in line (Code 1.21): the thread is told "Queued. Starts as soon as a place frees up." (or, when the broker says why, "Queued (2nd in line). ...") and never that it started.
const THREAD: SlackWorkflowStartInput["thread"] = { teamId: "T1", channelId: "C1", threadTs: "1.1" };
const INPUT: SlackWorkflowStartInput = { thread: THREAD, userId: "U1", instructions: "fix the typo", workflowPath: "QUICK", requestId: "11111111-1111-4111-8111-111111111111" };
const reply = (body: unknown, statusCode = 201) => async () => ({ statusCode, body: JSON.stringify(body) });

describe("what a Slack thread is told when its task waits in line", () => {
  it("says Queued in the one sentence, in the start notice and in the answered question", () => {
    expect(WORKFLOW_QUEUED_NOTICE).toBe("Queued. Starts as soon as a place frees up.");
    expect(workflowStartedNotice("QUICK", true)).toBe(WORKFLOW_QUEUED_NOTICE);
    expect(workflowStartedNotice("QUICK")).not.toContain("Queued");
    expect(workflowChosenNotice("U1", "FULL", true)).toBe(`<@U1> chose Full. ${WORKFLOW_QUEUED_NOTICE}`);
    expect(workflowChosenNotice("U1", "FULL")).not.toContain("Queued");
    expect(workflowChoiceAnsweredMessage("U1", "QUICK", undefined, undefined, true).text).toContain(WORKFLOW_QUEUED_NOTICE);
    expect(workflowChoiceAnsweredMessage("U1", "QUICK").text).not.toContain("Queued");
  });

  it("reads queued from the broker's start answer, and anything else is a task that started", async () => {
    expect(await startWorkflowThroughBroker(reply({ task: { taskId: "t" }, queued: true }), INPUT)).toEqual({ queued: true });
    expect(await startWorkflowThroughBroker(reply({ task: { taskId: "t" } }), INPUT)).toEqual({ queued: false });
    expect(await startWorkflowThroughBroker(async () => ({ statusCode: 200, body: "not json" }), INPUT)).toEqual({ queued: false });
  });

  it("answers queued (not started) to a chosen path whose task waits, and edits the question with the queued words", async () => {
    const updates: string[] = [];
    const chosen: ChosenRequest = { choiceId: "c1", instructions: "fix the typo", requestId: INPUT.requestId, messageTs: "2.2" };
    const deps = (queued: boolean): ChosenWorkflowDependencies => ({
      store: { choose: async () => chosen, discard: async () => undefined, release: async () => undefined } as unknown as ChosenWorkflowDependencies["store"],
      startWorkflow: async () => ({ queued }),
      updateQuestion: async (update) => { updates.push(update.text); },
    });
    expect(await startChosenWorkflow(deps(true), { thread: THREAD, userId: "U1", workflowPath: "QUICK" })).toBe("queued");
    expect(updates.at(-1)).toContain(WORKFLOW_QUEUED_NOTICE);
    expect(await startChosenWorkflow(deps(false), { thread: THREAD, userId: "U1", workflowPath: "QUICK" })).toBe("started");
    expect(updates.at(-1)).not.toContain("Queued");
    expect(await finishChosenWorkflow({ ...deps(false), startWorkflow: async () => undefined }, { thread: THREAD, userId: "U1", workflowPath: "QUICK" }, chosen)).toEqual({ queued: false });
  });

  it("does not count a queued task as a refusal", () => {
    expect(isChoiceRefusal("queued")).toBe(false);
    expect(isChoiceRefusal("started")).toBe(false);
    for (const outcome of ["none", "not_requester", "other_path", "starting"] as const) expect(isChoiceRefusal(outcome)).toBe(true);
  });
});
